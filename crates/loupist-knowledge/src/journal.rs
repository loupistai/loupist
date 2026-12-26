use crate::access::{self, chat_save, Audience, Projection, Reader};
use crate::belief::{TaintClass, Trust};
use crate::world::retrieval::{Cache, Request};
use crate::{digest, json, scope::Session, Context, Error, Pin, Result, Store};
use rusqlite::{
    params, OptionalExtension,
    TransactionBehavior::{Deferred, Immediate},
};
use serde::Deserialize;
use serde_json::{json, Value};

mod read;
mod structured;
mod write;
use write::{commit, predecessor, verify_transition, CommitMode};

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Operation {
    Manifest {},
    HasContent {
        chat: bool,
    },
    Transition {
        review: String,
    },
    ResolveBindings {
        request: Request,
        desktop: bool,
        chat: bool,
        terms: Vec<String>,
    },
    Query {
        request: Request,
        desktop: bool,
        #[serde(default)]
        chat: bool,
    },
    Receipt {
        request: String,
    },
    Deduplicate {
        generation: i64,
        stamp: String,
        request: String,
        fingerprint: String,
        revision_id: String,
    },
    Structured {
        generation: i64,
        desktop: bool,
        chat: bool,
        #[serde(default)]
        request_id: Option<String>,
        input: StructuredInput,
        approval: Option<Approval>,
    },
    Page {
        after: i64,
        generation: Option<i64>,
    },
    Create {},
    #[serde(skip_deserializing)]
    Import {
        source: String,
        digest: String,
    },
    CommitBatch {
        generation: i64,
        stamp: String,
        items: Vec<CommitItem>,
    },
    Commit {
        generation: i64,
        desktop: bool,
        chat: bool,
        stamp: String,
        change: Value,
        fingerprint: String,
        capture: Option<Capture>,
        #[serde(default)]
        restricted: bool,
        #[serde(default)]
        promote: bool,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CommitItem {
    pub change: Value,
    pub fingerprint: String,
    pub capture: Option<Capture>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Capture {
    pub object: crate::ObjectRef,
    pub selection: crate::Selection,
}

#[derive(Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub struct StructuredInput {
    pub raw: String,
    pub connector: Option<String>,
    pub rank: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub publisher: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Approval {
    pub review: String,
    pub changes: Vec<Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Journal {
    pub destination: String,
    pub view: String,
    pub operation: Operation,
}

fn field<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(Error::Invalid)
}

fn invalid_author_fields(change: &Value) -> bool {
    change.as_object().is_none_or(|fields| {
        fields.keys().any(|k| {
            !matches!(
                k.as_str(),
                "author" | "edit" | "recordedAt" | "trace" | "object"
            )
        })
    })
}

pub(crate) fn parse_pin(raw: &Value) -> Result<Pin> {
    let mut value = raw.clone();
    let epoch = field(raw, "grantEpoch")?
        .parse::<i64>()
        .map_err(|_| Error::Invalid)?;
    value["grantEpoch"] = json!(epoch);
    serde_json::from_value(value).map_err(|_| Error::Invalid)
}

impl Store {
    pub fn journal(
        &mut self,
        ctx: &Context,
        head: (i64, i64),
        request: Journal,
        live: impl Fn() -> bool,
    ) -> Result<Value> {
        let Journal {
            destination,
            view,
            operation,
        } = request;
        let d = destination.as_str();
        if d.len() != 64
            || !d.bytes().all(|b| b.is_ascii_hexdigit())
            || !matches!(view.as_str(), "world" | "lens")
        {
            return Err(Error::Invalid);
        }
        let mut cache = std::mem::take(&mut self.retrieval);
        let mode = match operation {
            Operation::Manifest {}
            | Operation::HasContent { .. }
            | Operation::Page { .. }
            | Operation::ResolveBindings { .. }
            | Operation::Query { .. }
            | Operation::Receipt { .. }
            | Operation::Structured { approval: None, .. } => Deferred,
            _ => Immediate,
        };
        let result = self.author_transaction(ctx, mode, Some(head), &live, |s, _| {
            transact(s, head, d, &view, operation, &live, &mut cache)
        });
        self.retrieval = cache;
        result
    }
}

// data_version fences other connections, total_changes fences writes through this handle.
fn stamp(s: &Session<'_>) -> Result<String> {
    let external: i64 =
        s.db.query_row("PRAGMA main.data_version", [], |r| r.get(0))?;
    Ok(format!("{external}.{}", s.db.total_changes()))
}

fn manifest(s: &Session<'_>, d: &str, generation: i64, seq: i64) -> Result<Value> {
    let (hash, bytes, imported): (String, Vec<u8>, i64) = s.db.query_row(
        "SELECT source_digest, source_body, imported_seq FROM journal_import
         WHERE destination=? AND length(source_body)<=524288",
        [d],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    if !(0..=seq).contains(&imported) || digest(&bytes) != hash {
        return Err(Error::Storage);
    }
    Ok(json!({"digest": hash, "generation": generation, "seq": seq, "stamp": stamp(s)?}))
}

fn transact(
    s: &Session<'_>,
    head: (i64, i64),
    d: &str,
    view: &str,
    operation: Operation,
    live: &impl Fn() -> bool,
    cache: &mut Cache,
) -> Result<Value> {
    let operation = match operation {
        Operation::Create {} => Operation::Import {
            source: String::new(),
            digest: digest(b""),
        },
        operation => operation,
    };
    let ctx = s.ctx;
    let db = s.db;
    let prior = db
        .query_row(
            "SELECT seq,generation,scope,viewer,view,epoch,config_revision
             FROM world_head WHERE destination=?",
            [d],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, i64>(5)?,
                    r.get::<_, i64>(6)?,
                ))
            },
        )
        .optional()?;
    let (mut seq, generation) = if let Some((
        seq,
        generation,
        scope,
        viewer,
        kind,
        epoch,
        revision,
    )) = prior
    {
        if scope != s.scope
            || viewer != ctx.viewer_id
            || kind != view
            || head.0 < epoch
            || head.1 < revision
        {
            return Err(Error::Denied);
        }
        if head != (epoch, revision) {
            let review = digest(json(&(d, generation, epoch, revision, head))?.as_bytes());
            match operation {
                Operation::Manifest {} => return Ok(json!({"review":review,"seq":seq})),
                Operation::Transition { review: accepted } if accepted == review => {
                    verify_transition(s, d, seq, epoch, live)?;
                    db.execute("UPDATE world_head SET epoch=?,config_revision=?,generation=generation+1 WHERE destination=?",params![head.0,head.1,d])?;
                    return Ok(json!(generation + 1));
                }
                _ => return Err(Error::Denied),
            }
        }
        (seq, generation)
    } else if matches!(operation, Operation::Import { .. }) {
        db.execute(
            "INSERT INTO world_head(destination,scope,viewer,view,epoch,config_revision)
             VALUES(?,?,?,?,?,?)",
            params![d, s.scope, ctx.viewer_id, view, head.0, head.1],
        )?;
        (0, 0)
    } else if matches!(
        operation,
        Operation::Manifest {}
            | Operation::Page {
                after: 0,
                generation: None
            }
    ) {
        return Ok(Value::Null);
    } else {
        return Err(Error::HeadConflict);
    };
    let committing = matches!(
        operation,
        Operation::Commit { .. } | Operation::CommitBatch { .. } | Operation::Deduplicate { .. }
    );
    match operation {
        Operation::Manifest {} => return manifest(s, d, generation, seq),
        Operation::HasContent { chat } if view == "world" => {
            return read::has_content(s, d, chat, live)
        }
        Operation::Receipt { request } => return read::receipt(s, d, &request),
        Operation::Deduplicate {
            generation: expected,
            stamp: checked,
            request,
            fingerprint,
            revision_id,
        } if view == "world" => {
            write::deduplicate(
                s,
                d,
                generation,
                (expected, &checked),
                &request,
                &fingerprint,
                &revision_id,
            )?;
        }
        Operation::ResolveBindings {
            mut request,
            desktop,
            chat,
            terms,
        } if view == "world" => {
            if terms.len() > 200_000 || terms.iter().any(|term| term.len() > 2048) {
                return Err(Error::Invalid);
            }
            request.binding_terms = Some(terms);
            return cache.query(
                s,
                d,
                (head, seq, generation),
                Reader::new(desktop, chat)?,
                request,
                live,
            );
        }
        Operation::Query {
            request,
            desktop,
            chat,
        } if view == "world" => {
            return cache.query(
                s,
                d,
                (head, seq, generation),
                Reader::new(desktop, chat)?,
                request,
                live,
            );
        }
        Operation::Page {
            after,
            generation: expected,
        } => return read::page(s, d, seq, generation, after, expected),
        Operation::Import {
            source,
            digest: hash,
        } => {
            if source.len() > 524288 || digest(source.as_bytes()) != hash {
                return Err(Error::Invalid);
            }
            if generation != 0 {
                let same: bool = db.query_row(
                    "SELECT source_digest=? AND source_body=? FROM journal_import WHERE destination=?",
                    params![hash, source.as_bytes(), d],
                    |r| r.get(0),
                )?;
                return if same {
                    Ok(json!(generation))
                } else {
                    Err(Error::RequestConflict)
                };
            }
            if !source.is_empty() {
                seq = write::adopt(s, d, view, head, seq, &source, live)?;
            }
            db.execute(
                "INSERT INTO journal_import VALUES(?,?,?,?)",
                params![d, hash, source.as_bytes(), seq],
            )?;
        }
        Operation::Structured {
            generation: expected,
            desktop,
            chat,
            request_id,
            input,
            approval,
        } if generation == expected && view == "world" => {
            let import = structured::Import {
                desktop,
                chat,
                request_id,
                input,
                approval,
            };
            match structured::run(s, d, head, generation, seq, import, live)? {
                structured::Outcome::Reply(reply) => return Ok(reply),
                structured::Outcome::Appended(end) => seq = end,
            }
        }
        Operation::Commit {
            generation: expected,
            desktop,
            chat,
            stamp: checked,
            change,
            fingerprint,
            capture,
            restricted,
            promote,
        } if generation == expected && stamp(s)? == checked => {
            commit(
                s,
                d,
                view,
                seq + 1,
                CommitItem {
                    change,
                    fingerprint,
                    capture,
                },
                CommitMode {
                    desktop,
                    chat,
                    restricted,
                    promote,
                },
            )?;
            seq += 1;
        }
        Operation::CommitBatch {
            generation: expected,
            stamp: checked,
            items,
        } if view == "world" && generation == expected && stamp(s)? == checked => {
            if items.is_empty() || items.len() > 512 {
                return Err(Error::Invalid);
            }
            for item in items {
                if !live() {
                    return Err(Error::Denied);
                }
                if item.change["edit"]["op"] != "save"
                    || predecessor(&item.change["edit"])?.is_some()
                {
                    return Err(Error::Invalid);
                }
                seq += 1;
                commit(
                    s,
                    d,
                    view,
                    seq,
                    item,
                    CommitMode {
                        desktop: false,
                        chat: true,
                        restricted: true,
                        promote: false,
                    },
                )?;
            }
        }
        _ => return Err(Error::HeadConflict),
    }
    db.execute(
        "UPDATE world_head SET seq=?, generation=generation+1 WHERE destination=?",
        params![seq, d],
    )?;
    if committing {
        return manifest(s, d, generation + 1, seq);
    }
    Ok(json!(generation + 1))
}

pub(crate) fn numeric(value: &Value) -> Result<String> {
    let raw = field(value, "value")?;
    let magnitude = raw.trim_start_matches('-').trim_start_matches('0');
    let magnitude = if magnitude.contains('.') {
        magnitude.trim_end_matches('0').trim_end_matches('.')
    } else {
        magnitude
    };
    Ok(if magnitude.is_empty() {
        "0".into()
    } else if raw.starts_with('-') {
        format!("-{magnitude}")
    } else {
        magnitude.into()
    })
}
