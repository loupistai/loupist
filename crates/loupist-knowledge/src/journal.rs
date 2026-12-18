use crate::belief::{TaintClass, Trust};
use crate::world::retrieval::{Cache, Request};
use crate::{digest, json, scope::Session, Context, Error, Pin, Result, Store};
use rusqlite::{
    params, OptionalExtension,
    TransactionBehavior::{Deferred, Immediate},
};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Operation {
    Manifest {},
    Transition {
        review: String,
    },
    Query {
        request: Request,
        desktop: bool,
        #[serde(default)]
        chat: bool,
    },
    Structured {
        generation: i64,
        #[serde(default)]
        chat: bool,
        input: StructuredInput,
        approval: Option<Approval>,
    },
    Page {
        after: i64,
        generation: Option<i64>,
    },
    Import {
        source: String,
        digest: String,
    },
    Commit {
        generation: i64,
        #[serde(default)]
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

fn legacy_chat_scope(scope: &str) -> bool {
    scope.len() == 64
        && scope
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn chat_save(change: &Value) -> bool {
    let edit = &change["edit"];
    edit["op"] == "save"
        && edit["available"] == true
        && edit.get("lens").is_none()
        && change.get("trace").is_none()
        && change.get("importDigest").is_none()
}

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Visibility {
    Public,
    ChatAuthored,
    Private,
}

pub(crate) struct RevisionAccess {
    pub trust: Trust,
    pub visibility: Visibility,
    pub legacy_private: bool,
}

fn marked(value: &Value) -> bool {
    value.get("chatScope").is_some() || value.get("chatAuthored").is_some()
}

fn chat_marker(value: &Value) -> bool {
    match (value.get("chatAuthored"), value.get("chatScope")) {
        (Some(Value::Bool(true)), None) => true,
        (None, Some(Value::String(scope))) => legacy_chat_scope(scope),
        _ => false,
    }
}

// Missing trust falls back to rank 10, but can never authorize reuse or promotion.
pub(crate) fn revision_access(
    change: &Value,
    stored: Option<Trust>,
    passage: Option<Trust>,
) -> RevisionAccess {
    let figure = &change["figure"];
    let restricted = Trust::restricted();
    let direct = change.get("figure").is_none() && change.get("importSource").is_none();
    let structured = figure["record"].is_object()
        && figure["connector"].is_null()
        && figure["record"]["subject"]["reference"] != "local"
        && !marked(change);
    let eligible = chat_save(change)
        && (direct || structured)
        && stored.as_ref() == Some(&restricted)
        && passage.as_ref() == Some(&restricted);
    if marked(change) || marked(figure) {
        let authored = eligible && chat_marker(if direct { change } else { figure });
        return RevisionAccess {
            trust: restricted,
            visibility: if authored {
                Visibility::ChatAuthored
            } else {
                Visibility::Private
            },
            legacy_private: false,
        };
    }
    let mut trust = stored.unwrap_or_else(Trust::restricted);
    trust.include(&passage.unwrap_or_else(Trust::restricted));
    let visibility = if trust.origins.contains(&TaintClass::CustomConnection) {
        Visibility::Private
    } else {
        Visibility::Public
    };
    RevisionAccess {
        trust,
        visibility,
        legacy_private: eligible,
    }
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
            | Operation::Page { .. }
            | Operation::Query { .. }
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
    let committing = matches!(operation, Operation::Commit { .. });
    match operation {
        Operation::Manifest {} => return manifest(s, d, generation, seq),
        Operation::Query {
            request,
            desktop,
            chat,
        } if view == "world" => {
            if desktop && chat {
                return Err(Error::Invalid);
            }
            return cache.query(
                s,
                d,
                (head, seq, generation),
                (desktop, chat),
                request,
                live,
            );
        }
        Operation::Page {
            after,
            generation: expected,
        } => {
            if after < 0
                || after > seq
                || expected.is_some_and(|g| g != generation)
                || (after > 0 && expected.is_none())
            {
                return Err(Error::HeadConflict);
            }
            let mut stmt = db.prepare(
                "SELECT seq,body,checksum,origin_taint_json,authority_rank
                 FROM world_revision WHERE destination=? AND seq>? ORDER BY seq LIMIT 16",
            )?;
            let mut rows = stmt.query(params![d, after])?;
            let mut changes = vec![];
            let mut origins = vec![];
            while let Some(row) = rows.next()? {
                let body: String = row.get(1)?;
                if row.get::<_, i64>(0)? != after + changes.len() as i64 + 1
                    || digest(body.as_bytes()) != row.get::<_, String>(2)?
                {
                    return Err(Error::Storage);
                }
                let mut change: Value = serde_json::from_str(&body).map_err(|_| Error::Storage)?;
                let pin = change.get("pin").map(parse_pin).transpose()?;
                if let Some(pin) = &pin {
                    s.verify_author_pin(pin)?;
                }
                let stored =
                    Trust::stored(row.get::<_, Option<String>>(3)?.as_deref(), row.get(4)?);
                let passage = match pin {
                    Some(pin) => s.stored_trust(&pin.object)?,
                    None => None,
                };
                let access = revision_access(&change, stored, passage);
                if let Some(o) = change.as_object_mut() {
                    o.remove("chatScope");
                    o.remove("chatAuthored");
                    o.remove("legacyPrivate");
                    if access.visibility == Visibility::ChatAuthored {
                        o.insert("chatAuthored".into(), json!(true));
                    } else if access.legacy_private {
                        o.insert("legacyPrivate".into(), json!(true));
                    }
                    o.remove("importSource");
                    if let Some(figure) = o.remove("figure") {
                        o.insert("importDigest".into(), figure["digest"].clone());
                    }
                }
                changes.push(change);
                origins.push(access.trust.origins);
            }
            if after < seq && changes.is_empty() {
                return Err(Error::Storage);
            }
            let mut pending = vec![];
            if after == 0 {
                let mut stmt = db.prepare(
                    "SELECT request,fingerprint FROM world_receipt
                     WHERE destination=? AND seq IS NULL ORDER BY request",
                )?;
                let mut rows = stmt.query([d])?;
                while let Some(row) = rows.next()? {
                    pending.push(json!({"requestId":row.get::<_,String>(0)?,"fingerprint":row.get::<_,String>(1)?}));
                }
            }
            let source_digest: String = db.query_row(
                "SELECT source_digest FROM journal_import WHERE destination=?",
                [d],
                |r| r.get(0),
            )?;
            return Ok(json!({
                "seq": seq, "generation": generation, "changes": changes,
                "pending": pending, "origins": origins, "sourceDigest": source_digest
            }));
        }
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
                let data: Value = serde_json::from_str(&source).map_err(|_| Error::Invalid)?;
                if data["schema"] != 1
                    || data["destination"] != d
                    || data["config"]
                        != json!({"scopeEpoch":head.0.to_string(),"configRevision":head.1.to_string()})
                {
                    return Err(Error::Invalid);
                }
                for row in data["pending"].as_array().ok_or(Error::Invalid)? {
                    reserve(s, d, field(row, "requestId")?, field(row, "fingerprint")?)?;
                }
                for change in data["changes"].as_array().ok_or(Error::Invalid)? {
                    if marked(change)
                        || marked(&change["figure"])
                        || change.get("promoted").is_some()
                        || change["figure"]["record"]["subject"].get("claim").is_some()
                    {
                        return Err(Error::Invalid);
                    }
                    if !live() {
                        return Err(Error::Denied);
                    }
                    seq += 1;
                    append(s, d, view, seq, change, None, None)?;
                }
            }
            db.execute(
                "INSERT INTO journal_import VALUES(?,?,?,?)",
                params![d, hash, source.as_bytes(), seq],
            )?;
        }
        Operation::Structured {
            generation: expected,
            chat,
            input,
            approval,
        } if generation == expected && view == "world" => {
            let trust = match input.connector.as_deref() {
                Some(id) if id.starts_with("mcp:") && id.len() > 4 => Trust::custom(input.rank)?,
                None if input.rank.is_none() => Trust::restricted(),
                _ => return Err(Error::Invalid),
            };
            if chat && input.connector.is_some() {
                return Err(Error::Invalid);
            }
            if let Some(url) = &input.url {
                if url.is_empty()
                    || url.trim() != url
                    || url.len() > 2048
                    || (!url.starts_with("http://") && !url.starts_with("https://"))
                    || url.chars().any(char::is_control)
                {
                    return Err(Error::Invalid);
                }
            }
            if let Some(publisher) = &input.publisher {
                crate::records::text(publisher)?;
            }
            if let Some(title) = &input.title {
                crate::records::text(title)?;
            }
            let registry = source_claims(s, d, chat, live)?;
            let batch = crate::ingest::build(&input.raw, &trust, (!chat).then_some(s), registry)?;
            let ConflictScan {
                conflicts,
                existing: existing_revisions,
            } = conflicts(s, d, &batch, &trust, chat, input.url.as_deref())?;
            let has_meta =
                input.url.is_some() || input.publisher.is_some() || input.title.is_some();
            let review = if has_meta {
                crate::fingerprint(
                    "structured",
                    (
                        d,
                        head,
                        generation,
                        &input.connector,
                        chat.then_some(true),
                        &input.url,
                        &input.publisher,
                        &input.title,
                        &batch,
                        &conflicts,
                    ),
                )?
            } else {
                crate::fingerprint(
                    "structured",
                    (
                        d,
                        head,
                        generation,
                        &input.connector,
                        chat.then_some(true),
                        &batch,
                        &conflicts,
                    ),
                )?
            };
            let has_existing = chat && existing_revisions.iter().any(Option::is_some);
            let Some(approval) = approval else {
                let mut preview = json!({"review":review,"batch":batch,"conflicts":conflicts});
                if has_existing {
                    preview["existingRevisions"] = json!(existing_revisions);
                }
                return Ok(preview);
            };
            let pending_figures: Vec<_> = batch
                .figures
                .into_iter()
                .enumerate()
                .filter(|(i, _)| !chat || existing_revisions.get(*i).is_none_or(Option::is_none))
                .map(|(_, f)| f)
                .collect();
            if approval.review != review
                || approval.changes.len() != pending_figures.len()
                || (!has_existing && pending_figures.is_empty())
            {
                return Err(Error::ReviewConflict);
            }
            if pending_figures.is_empty() {
                return Ok(json!(generation));
            }
            for (i, (mut change, figure)) in approval
                .changes
                .into_iter()
                .zip(pending_figures)
                .enumerate()
            {
                if !live() {
                    return Err(Error::Denied);
                }
                let source = &input.raw[figure.start..figure.end];
                let edit = &change["edit"];
                let expected_title = figure_title(&figure.title, input.title.as_deref());
                if marked(&change)
                    || change.get("promoted").is_some()
                    || field(edit, "source")? != source
                    || edit["start"] != 0
                    || edit["end"] != source.len()
                    || field(edit, "from")?
                        != figure
                            .subject
                            .symbol
                            .as_ref()
                            .unwrap_or(&figure.subject.name)
                    || field(edit, "to")? != figure.amount
                    || field(edit, "title")? != expected_title
                    || edit["url"].as_str() != input.url.as_deref()
                    || edit["publisher"].as_str() != input.publisher.as_deref()
                    || field(edit, "relation")? != figure.observation.measurement.metric
                    || edit["available"] != true
                    || edit.get("previousRevisionId").is_some()
                {
                    return Err(Error::Divergent);
                }
                let request = field(edit, "requestId")?.to_string();
                let object =
                    serde_json::from_value(change["object"].take()).map_err(|_| Error::Invalid)?;
                let pin = s.retain_author(
                    object,
                    source,
                    crate::Selection {
                        start: 0,
                        end: source.len() as u32,
                    },
                    &trust,
                )?;
                change
                    .as_object_mut()
                    .ok_or(Error::Invalid)?
                    .remove("object");
                change["pin"] = json!(pin);
                change["pin"]["grantEpoch"] = json!(pin.grant_epoch.to_string());
                change["figure"] = json!({"digest":batch.digest,"connector":input.connector,"record":figure,"review":review});
                if chat {
                    change["figure"]["chatAuthored"] = json!(true);
                }
                if i == 0 {
                    change["importSource"] = json!(input.raw)
                }
                reserve(s, d, &request, &review)?;
                seq += 1;
                append(s, d, view, seq, &change, Some(&review), None)?;
            }
        }
        Operation::Commit {
            generation: expected,
            chat,
            stamp: checked,
            mut change,
            fingerprint,
            capture,
            restricted,
            promote,
        } if generation == expected && stamp(s)? == checked => {
            let edit = &change["edit"];
            let request = field(edit, "requestId")?;
            if fingerprint.len() != 64
                || marked(&change)
                || change.get("promoted").is_some()
                || change.get("pin").is_some()
                || change.get("figure").is_some()
                || change.get("importSource").is_some()
            {
                return Err(Error::Invalid);
            }
            if (chat || promote)
                && (view != "world"
                    || !restricted
                    || (edit["op"] != "remove" && !chat_save(&change)))
            {
                return Err(Error::Invalid);
            }
            let required = restricted.then_some(if chat {
                Visibility::ChatAuthored
            } else {
                Visibility::Private
            });
            let mut promoted_figure = None;
            let prior = if promote {
                if chat || edit["op"] != "save" {
                    return Err(Error::Denied);
                }
                promoted_figure =
                    promote_legacy(s, d, edit, capture.as_ref().ok_or(Error::Invalid)?)?;
                Some(Trust::restricted())
            } else {
                predecessor(edit)?
                    .map(|id| revision_trust(s, d, id, required.as_ref(), edit["op"] == "save"))
                    .transpose()?
            };
            if let Some(capture) = capture {
                if edit["op"] != "save" {
                    return Err(Error::Invalid);
                }
                // Pre-atomic receipts may already own evidence. Only the same intent can finish one.
                let pending = db.query_row(
                    "SELECT fingerprint,seq FROM world_receipt WHERE destination=? AND request=?",
                    params![d,request], |r| Ok((r.get::<_,Option<String>>(0)?,r.get::<_,Option<i64>>(1)?))).optional()?;
                match pending {
                    Some((Some(hash), None)) if hash == fingerprint => (),
                    Some(_) => return Err(Error::RequestConflict),
                    None => reserve(s, d, request, &fingerprint)?,
                }
                let trust = if restricted {
                    Trust::restricted()
                } else {
                    Trust::paste()
                };
                let pin = s.retain_author(
                    capture.object,
                    field(edit, "source")?,
                    capture.selection,
                    &trust,
                )?;
                change["pin"] = json!(pin);
                change["pin"]["grantEpoch"] = json!(pin.grant_epoch.to_string());
                if promote {
                    change["promoted"] = json!(true);
                }
                if let Some(mut figure) = promoted_figure {
                    figure["chatAuthored"] = json!(true);
                    change["figure"] = figure;
                } else if chat || promote {
                    change["chatAuthored"] = json!(true);
                }
            } else if edit["op"] != "remove" {
                return Err(Error::Invalid);
            }
            seq += 1;
            append(s, d, view, seq, &change, Some(&fingerprint), prior)?;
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

// Rebind only original, still-enabled author routes inside the same writer transaction.
fn verify_transition(
    s: &Session<'_>,
    d: &str,
    seq: i64,
    epoch: i64,
    live: &impl Fn() -> bool,
) -> Result<()> {
    let mut stmt=s.db.prepare("SELECT r.seq,r.body,r.checksum,p.pin FROM world_revision r LEFT JOIN world_pin p USING(destination,seq) WHERE r.destination=? ORDER BY r.seq")?;
    let mut rows = stmt.query([d])?;
    let mut count = 0;
    while let Some(row) = rows.next()? {
        if !live() {
            return Err(Error::Denied);
        }
        count += 1;
        let body: String = row.get(1)?;
        if row.get::<_, i64>(0)? != count || digest(body.as_bytes()) != row.get::<_, String>(2)? {
            return Err(Error::Storage);
        }
        let change: Value = serde_json::from_str(&body).map_err(|_| Error::Storage)?;
        let stored = row.get::<_, Option<String>>(3)?;
        if change["edit"]["op"] == "remove" && stored.is_none() && change.get("pin").is_none() {
            continue;
        }
        let pin = parse_pin(&change["pin"])?;
        if stored != Some(json(&change["pin"])?)
            || pin.digest != digest(field(&change["edit"], "source")?.as_bytes())
        {
            return Err(Error::Storage);
        }
        if s.epoch != epoch {
            s.db.execute("UPDATE route_access SET scope_epoch=? WHERE scope=? AND viewer=? AND route=? AND scope_epoch=? AND epoch=1 AND generation=1 AND enabled=1",params![s.epoch,s.scope,s.ctx.viewer_id,pin.route_id,epoch])?;
        }
        s.verify_author_pin(&pin)?;
    }
    if count != seq {
        return Err(Error::Storage);
    }
    Ok(())
}

fn reserve(s: &Session<'_>, d: &str, id: &str, hash: &str) -> Result<()> {
    if id.is_empty() || hash.len() != 64 {
        return Err(Error::Invalid);
    }
    s.db.execute(
        "INSERT INTO world_receipt(destination,request,fingerprint) VALUES(?,?,?)",
        params![d, id, hash],
    )?;
    Ok(())
}

// The desktop may republish only the exact selected head, never an edited assertion or a raw batch.
fn promote_legacy(
    s: &Session<'_>,
    d: &str,
    edit: &Value,
    capture: &Capture,
) -> Result<Option<Value>> {
    let id = field(edit, "previousRevisionId")?;
    let mut stmt = s.db.prepare(
        "SELECT body,checksum,origin_taint_json,authority_rank FROM world_revision w
         WHERE destination=? AND revision=? AND withdrawn=0
         AND NOT EXISTS (SELECT 1 FROM world_revision n WHERE n.destination=w.destination AND n.predecessor=w.revision)"
    )?;
    let mut rows = stmt.query(params![d, id])?;
    let row = rows.next()?.ok_or(Error::Denied)?;
    let body: String = row.get(0)?;
    if digest(body.as_bytes()) != row.get::<_, String>(1)? {
        return Err(Error::Storage);
    }
    let mut previous: Value = serde_json::from_str(&body).map_err(|_| Error::Storage)?;
    let pin = parse_pin(&previous["pin"])?;
    s.verify_author_pin(&pin)?;
    let stored = Trust::stored(row.get::<_, Option<String>>(2)?.as_deref(), row.get(3)?);
    let access = revision_access(&previous, stored, s.stored_trust(&pin.object)?);
    if !access.legacy_private
        || previous["author"] != s.ctx.viewer_id
        || pin.object.revision != id
        || pin.selection != capture.selection
    {
        return Err(Error::Denied);
    }
    previous["edit"]["requestId"] = edit["requestId"].clone();
    previous["edit"]["previousRevisionId"] = json!(id);
    if &previous["edit"] != edit {
        return Err(Error::Divergent);
    }
    Ok(previous.get("figure").cloned())
}

fn revision_trust(
    s: &Session<'_>,
    d: &str,
    id: &str,
    required: Option<&Visibility>,
    replacing: bool,
) -> Result<Trust> {
    let mut stmt = s.db.prepare(
        "SELECT origin_taint_json,authority_rank,body,checksum FROM world_revision
         WHERE destination=? AND revision=? AND withdrawn=0",
    )?;
    let mut rows = stmt.query(params![d, id])?;
    let row = rows.next()?.ok_or(Error::Denied)?;
    let stored = Trust::stored(row.get::<_, Option<String>>(0)?.as_deref(), row.get(1)?)
        .ok_or(Error::Denied)?;
    if required.is_some() || replacing {
        let body: String = row.get(2)?;
        if digest(body.as_bytes()) != row.get::<_, String>(3)? {
            return Err(Error::Storage);
        }
        let previous: Value = serde_json::from_str(&body).map_err(|_| Error::Storage)?;
        if replacing && previous.get("figure").is_some() {
            return Err(Error::Denied);
        }
        if let Some(required) = required {
            let pin = parse_pin(&previous["pin"])?;
            s.verify_author_pin(&pin)?;
            let access = revision_access(
                &previous,
                Some(stored.clone()),
                s.stored_trust(&pin.object)?,
            );
            if access.visibility != *required
                || stored.rank != Trust::restricted().rank
                || !stored.origins.contains(&TaintClass::CustomConnection)
            {
                return Err(Error::Denied);
            }
        }
    }
    Ok(stored)
}

fn predecessor(edit: &Value) -> Result<Option<&str>> {
    if edit["op"] == "remove" {
        Ok(Some(field(edit, "revisionId")?))
    } else {
        Ok(edit["previousRevisionId"].as_str())
    }
}

fn append(
    s: &Session<'_>,
    d: &str,
    view: &str,
    seq: i64,
    change: &Value,
    fingerprint: Option<&str>,
    prior: Option<Trust>,
) -> Result<()> {
    let db = s.db;
    let edit = &change["edit"];
    let request = field(edit, "requestId")?;
    if field(change, "author")? != s.ctx.viewer_id {
        return Err(Error::Denied);
    }
    let withdrawn = field(edit, "op")? == "remove";
    let mut trust = Trust::restricted();
    let previous = predecessor(edit)?;
    let revision = if withdrawn {
        request
    } else {
        if edit["op"] != "save"
            || edit["reviewed"] != true
            || (view == "lens") != edit.get("lens").is_some()
        {
            return Err(Error::Invalid);
        }
        let pin = parse_pin(&change["pin"])?;
        s.verify_author_pin(&pin)?;
        if pin.digest != digest(field(edit, "source")?.as_bytes()) {
            return Err(Error::Divergent);
        }
        trust = s.trust(&pin.object)?;
        if fingerprint.is_none() {
            trust.include(&Trust::restricted());
        }
        field(&change["pin"]["object"], "revision")?
    };
    let mut parents = vec![];
    if view == "lens" && !withdrawn {
        for parent in edit["lens"]["requires"].as_array().ok_or(Error::Invalid)? {
            parents.push(parent.as_str().ok_or(Error::Invalid)?);
        }
    }
    if let Some(id) = previous {
        let inherited = match prior {
            Some(prior) => prior,
            None => revision_trust(s, d, id, None, false)?,
        };
        trust.include(&inherited);
    }
    for id in &parents {
        trust.include(&revision_trust(s, d, id, None, false)?);
    }
    let origins = json(&trust.origins)?;
    let rank = trust.rank as u8;
    let body = json(change)?;
    db.execute(
        "INSERT INTO world_revision VALUES(?,?,?,?,?,?,?,?,?)",
        params![
            d,
            seq,
            revision,
            previous,
            withdrawn,
            body,
            digest(body.as_bytes()),
            origins,
            rank
        ],
    )?;
    if !withdrawn {
        for (endpoint, name) in ["from", "to"].iter().enumerate() {
            db.execute(
                "INSERT INTO world_node VALUES(?,?,?,?)",
                params![d, seq, endpoint as i64, field(edit, name)?],
            )?;
        }
        db.execute(
            "INSERT INTO world_edge VALUES(?,?,?,?,?)",
            params![d, seq, field(edit, "relation")?, origins, rank],
        )?;
        db.execute(
            "INSERT INTO world_pin VALUES(?,?,?)",
            params![d, seq, json(&change["pin"])?],
        )?;
        for id in parents {
            db.execute("INSERT INTO lens_parent VALUES(?,?,?)", params![d, seq, id])?;
        }
    }
    if !withdrawn && fingerprint.is_some() {
        let changed = db.execute(
            "UPDATE world_receipt SET seq=?
             WHERE destination=? AND request=? AND fingerprint=? AND seq IS NULL",
            params![seq, d, request, fingerprint],
        )?;
        if changed != 1 {
            return Err(Error::RequestConflict);
        }
    } else {
        db.execute(
            "INSERT INTO world_receipt VALUES(?,?,?,?)",
            params![d, request, fingerprint, seq],
        )?;
    }
    db.execute(
        "INSERT INTO world_event(destination,seq) VALUES(?,?)",
        params![d, seq],
    )?;
    Ok(())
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

fn visible_figure(
    s: &Session<'_>,
    row: &rusqlite::Row<'_>,
    chat: bool,
) -> Result<Option<(Value, Trust)>> {
    let body: String = row.get(0)?;
    if digest(body.as_bytes()) != row.get::<_, String>(1)? {
        return Err(Error::Storage);
    }
    let change: Value = serde_json::from_str(&body).map_err(|_| Error::Storage)?;
    if change["author"] != s.ctx.viewer_id
        || change["edit"]["available"] != true
        || marked(&change["figure"]) != chat
    {
        return Ok(None);
    }
    let pin = parse_pin(&change["pin"])?;
    match s.verify_author_pin(&pin) {
        Ok(()) => (),
        Err(Error::Denied | Error::Missing | Error::Unavailable) => return Ok(None),
        Err(e) => return Err(e),
    }
    let stored = Trust::stored(row.get::<_, Option<String>>(2)?.as_deref(), row.get(3)?);
    let access = revision_access(&change, stored, s.stored_trust(&pin.object)?);
    Ok((!chat || access.visibility == Visibility::ChatAuthored).then_some((change, access.trust)))
}

fn source_claims(
    s: &Session<'_>,
    d: &str,
    chat: bool,
    live: &impl Fn() -> bool,
) -> Result<crate::ingest::Registry> {
    let mut registry = crate::ingest::Registry::default();
    let mut stmt=s.db.prepare("SELECT body,checksum,origin_taint_json,authority_rank FROM world_revision w
        WHERE destination=?
        AND json_type(body,'$.figure.record.subject.claim')='object'
        AND NOT EXISTS(SELECT 1 FROM world_revision n WHERE n.destination=w.destination AND n.predecessor=w.revision)
        ORDER BY seq")?;
    let mut rows = stmt.query([d])?;
    while let Some(row) = rows.next()? {
        if !live() {
            return Err(Error::Denied);
        }
        let Some((change, _)) = visible_figure(s, row, chat)? else {
            continue;
        };
        let subject = &change["figure"]["record"]["subject"];
        registry.remember(
            field(subject, "assetId")?,
            serde_json::from_value(subject["claim"].clone()).map_err(|_| Error::Storage)?,
        );
    }
    Ok(registry)
}

fn figure_title(base: &str, source_title: Option<&str>) -> String {
    let Some(extra) = source_title else {
        return base.to_owned();
    };
    let combined = format!("{base} · {extra}");
    let mut end = 0;
    for (idx, ch) in combined.char_indices() {
        if idx + ch.len_utf8() > 256 {
            break;
        }
        end = idx + ch.len_utf8();
    }
    combined[..end].trim_end().to_owned()
}

struct ConflictScan {
    conflicts: Vec<Option<crate::belief::Basis>>,
    existing: Vec<Option<String>>,
}

type ExistingFigures = std::collections::HashMap<(String, String), Vec<(Option<String>, String)>>;

fn is_tracking_param(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.starts_with("utm_")
        || matches!(
            lower.as_str(),
            "fbclid" | "gclid" | "msclkid" | "mc_cid" | "mc_eid" | "igshid"
        )
}

fn canonical_source_url(raw: &str) -> String {
    let trimmed = raw.trim();
    let no_hash = trimmed.split('#').next().unwrap_or(trimmed);
    let Some((scheme, rest)) = no_hash.split_once("://") else {
        return trimmed.to_owned();
    };
    let scheme = scheme.to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return trimmed.to_owned();
    }
    let (before_q, query) = match rest.split_once('?') {
        Some((b, q)) => (b, Some(q)),
        None => (rest, None),
    };
    let (authority, raw_path) = match before_q.split_once('/') {
        Some((a, p)) => (a, format!("/{p}")),
        None => (before_q, "/".to_owned()),
    };
    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p)) if !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()) => (h, Some(p)),
        _ => (authority, None),
    };
    let mut host = host.to_ascii_lowercase();
    if let Some(stripped) = host.strip_prefix("www.") {
        host = stripped.to_owned();
    }
    while host.ends_with('.') {
        host.pop();
    }
    let port = match (scheme.as_str(), port) {
        ("http", Some("80")) | ("https", Some("443")) => None,
        (_, other) => other,
    };
    let path = if raw_path.len() > 1 {
        let stripped = raw_path.trim_end_matches('/');
        if stripped.is_empty() {
            "/"
        } else {
            stripped
        }
    } else {
        "/"
    };
    let mut params: Vec<(String, String)> = query
        .into_iter()
        .flat_map(|q| q.split('&'))
        .filter(|pair| !pair.is_empty())
        .filter_map(|pair| {
            let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
            (!is_tracking_param(k)).then(|| (k.to_owned(), v.to_owned()))
        })
        .collect();
    params.sort();
    let mut out = format!("{scheme}://{host}");
    if let Some(p) = port {
        out.push(':');
        out.push_str(p);
    }
    out.push_str(path);
    if !params.is_empty() {
        out.push('?');
        for (i, (k, v)) in params.iter().enumerate() {
            if i > 0 {
                out.push('&');
            }
            out.push_str(k);
            out.push('=');
            out.push_str(v);
        }
    }
    out
}

fn conflicts(
    s: &Session<'_>,
    d: &str,
    batch: &crate::ingest::Batch,
    trust: &Trust,
    chat: bool,
    incoming_url: Option<&str>,
) -> Result<ConflictScan> {
    use crate::belief::{evaluate, Regime, Witness};
    use std::collections::HashMap;
    let mut values: HashMap<String, HashMap<String, Trust>> = HashMap::new();
    let mut existing: ExistingFigures = HashMap::new();
    let mut insert = |key: String, amount: String, prior: Trust| {
        let current = values
            .entry(key)
            .or_default()
            .entry(amount)
            .or_insert_with(|| prior.clone());
        if current.rank < prior.rank {
            *current = prior
        }
    };
    if batch.figures.is_empty() {
        return Ok(ConflictScan {
            conflicts: vec![],
            existing: vec![],
        });
    }
    let mut stmt=s.db.prepare("SELECT revision,body,checksum,origin_taint_json,authority_rank FROM world_revision w
        WHERE destination=? AND json_type(body,'$.figure')='object'
        AND NOT EXISTS(SELECT 1 FROM world_revision n WHERE n.destination=w.destination AND n.predecessor=w.revision)")?;
    let mut rows = stmt.query([d])?;
    while let Some(row) = rows.next()? {
        let revision: String = row.get(0)?;
        let body: String = row.get(1)?;
        if digest(body.as_bytes()) != row.get::<_, String>(2)? {
            return Err(Error::Storage);
        }
        let change: Value = serde_json::from_str(&body).map_err(|_| Error::Storage)?;
        if change["author"] != s.ctx.viewer_id
            || change["edit"]["available"] != true
            || marked(&change["figure"]) != chat
        {
            continue;
        }
        let pin = parse_pin(&change["pin"])?;
        match s.verify_author_pin(&pin) {
            Ok(()) => (),
            Err(Error::Denied | Error::Missing | Error::Unavailable) => continue,
            Err(e) => return Err(e),
        }
        let stored = Trust::stored(row.get::<_, Option<String>>(3)?.as_deref(), row.get(4)?);
        let access = revision_access(&change, stored, s.stored_trust(&pin.object)?);
        if chat && access.visibility != Visibility::ChatAuthored {
            continue;
        }
        let record = &change["figure"]["record"]["observation"];
        let key = json(&record["measurement"])?;
        let amount = numeric(&record["value"])?;
        if chat {
            existing
                .entry((key.clone(), amount.clone()))
                .or_default()
                .push((change["edit"]["url"].as_str().map(str::to_owned), revision));
        }
        insert(key, amount, access.trust);
    }
    let mut incoming = vec![];
    let mut matched_revisions = vec![];
    for figure in &batch.figures {
        let record = json!(figure.observation);
        let key = json(&record["measurement"])?;
        let value = numeric(&record["value"])?;
        let incoming_canonical = incoming_url.map(canonical_source_url);
        let duplicate = if chat {
            existing
                .get(&(key.clone(), value.clone()))
                .and_then(|entries| {
                    entries
                        .iter()
                        .find(|(url, _)| match incoming_canonical.as_deref() {
                            None => url.is_none(),
                            Some(inc) => {
                                url.as_deref().map(canonical_source_url).as_deref() == Some(inc)
                            }
                        })
                        .map(|(_, rev)| rev.clone())
                })
        } else {
            None
        };
        matched_revisions.push(duplicate);
        insert(key.clone(), value.clone(), trust.clone());
        incoming.push((key, value));
    }
    let mut out = vec![];
    for (key, value) in incoming {
        let group = &values[&key];
        let prior = group
            .iter()
            .filter(|(k, _)| **k != value)
            .max_by_key(|(_, t)| t.rank);
        let decision = if let Some((_, prior)) = prior {
            let pair = evaluate(
                Regime::Observation,
                &[
                    Witness {
                        id: "incoming",
                        trust: trust.clone(),
                        published: None,
                    },
                    Witness {
                        id: "prior",
                        trust: prior.clone(),
                        published: None,
                    },
                ],
            )?;
            pair.pairs.get(&("incoming", "prior")).copied()
        } else {
            None
        };
        out.push(decision);
    }
    Ok(ConflictScan {
        conflicts: out,
        existing: matched_revisions,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chat_visibility_requires_positive_trust_and_a_connectorless_source() {
        let access =
            |change: &Value, passage| revision_access(change, Some(Trust::restricted()), passage);
        let mut change =
            json!({"edit":{"op":"save","available":true},"figure":{"record":{},"connector":null}});
        let private = access(&change, Some(Trust::restricted()));
        assert!(private.legacy_private && private.visibility == Visibility::Private);
        change["figure"]["chatScope"] = json!("a".repeat(64));
        assert!(access(&change, Some(Trust::restricted())).visibility == Visibility::ChatAuthored);
        change["figure"]
            .as_object_mut()
            .unwrap()
            .remove("chatScope");
        change["figure"]["chatAuthored"] = json!(true);
        assert!(access(&change, Some(Trust::restricted())).visibility == Visibility::ChatAuthored);
        assert!(access(&change, None).visibility == Visibility::Private);
        assert!(
            revision_access(&change, None, Some(Trust::restricted())).visibility
                == Visibility::Private
        );
        change["figure"]["connector"] = json!("mcp:test");
        assert!(access(&change, Some(Trust::restricted())).visibility == Visibility::Private);
        change["figure"]
            .as_object_mut()
            .unwrap()
            .remove("chatAuthored");
        assert!(!access(&change, Some(Trust::restricted())).legacy_private);
    }
}
