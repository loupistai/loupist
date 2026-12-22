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
            let mut statement=db.prepare(
                "SELECT seq,body,checksum,origin_taint_json,authority_rank FROM world_revision w
                 WHERE destination=? AND withdrawn=0 AND NOT EXISTS(
                   SELECT 1 FROM world_revision n WHERE n.destination=w.destination AND n.predecessor=w.revision)
                 ORDER BY seq DESC"
            )?;
            let mut rows = statement.query([d])?;
            while let Some(row) = rows.next()? {
                if !live() {
                    return Err(Error::Denied);
                }
                let stored =
                    Trust::stored(row.get::<_, Option<String>>(3)?.as_deref(), row.get(4)?);
                let (change, access) = access::read(
                    s,
                    d,
                    row.get(0)?,
                    &row.get::<_, String>(1)?,
                    &row.get::<_, String>(2)?,
                    stored,
                )?;
                if change["edit"]["available"] != true
                    || (chat && access.audience == Audience::Desktop)
                {
                    continue;
                }
                match s.verify_author_pin(&parse_pin(&change["pin"])?) {
                    Ok(()) => return Ok(Value::Bool(true)),
                    Err(Error::Denied | Error::Missing | Error::Unavailable) => continue,
                    Err(e) => return Err(e),
                }
            }
            return Ok(Value::Bool(false));
        }
        Operation::Receipt { request } => {
            if request.is_empty() || request.len() > 128 {
                return Err(Error::Invalid);
            }
            let found = db
                .query_row(
                    "SELECT r.fingerprint, w.revision
                     FROM world_receipt r
                     JOIN world_revision w ON w.destination=r.destination AND w.seq=r.seq
                     WHERE r.destination=? AND r.request=?",
                    params![d, request],
                    |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, String>(1)?)),
                )
                .optional()?;
            return Ok(match found {
                Some((fp, revision_id)) => json!({"fingerprint": fp, "revisionId": revision_id}),
                None => Value::Null,
            });
        }
        Operation::Deduplicate {
            generation: expected,
            stamp: checked,
            request,
            fingerprint,
            revision_id,
        } if view == "world" => {
            if request.is_empty()
                || request.len() > 128
                || fingerprint.len() != 64
                || revision_id.len() != 64
            {
                return Err(Error::Invalid);
            }
            let exists: Option<i64> = db
                .query_row(
                    "SELECT 1 FROM world_receipt WHERE destination=? AND request=?",
                    params![d, request],
                    |r| r.get(0),
                )
                .optional()?;
            if exists.is_some() {
                return Err(Error::RequestConflict);
            }
            if generation != expected || stamp(s)? != checked {
                return Err(Error::HeadConflict);
            }
            let row = db
                .query_row(
                    "SELECT seq,body,checksum,origin_taint_json,authority_rank
                     FROM world_revision w
                     WHERE destination=? AND revision=? AND withdrawn=0
                       AND NOT EXISTS (SELECT 1 FROM world_revision n WHERE n.destination=w.destination AND n.predecessor=w.revision)",
                    params![d, revision_id],
                    |r| {
                        Ok((
                            r.get::<_, i64>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, Option<String>>(3)?,
                            r.get::<_, i64>(4)?,
                        ))
                    },
                )
                .optional()?
                .ok_or(Error::HeadConflict)?;
            let (target_seq, body, checksum, taint, rank) = row;
            let stored = Trust::stored(taint.as_deref(), rank);
            let (change, access) = access::read(s, d, target_seq, &body, &checksum, stored)?;
            if change["edit"]["available"] != true {
                return Err(Error::Denied);
            }
            let pin = parse_pin(&change["pin"])?;
            s.verify_author_pin(&pin)?;
            if access.audience != Audience::Project {
                return Err(Error::Denied);
            }
            db.execute(
                "INSERT INTO world_receipt(destination,request,fingerprint,seq) VALUES(?,?,?,?)",
                params![d, request, fingerprint, target_seq],
            )
            .map_err(|_| Error::RequestConflict)?;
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
                 FROM world_revision WHERE destination=? AND seq>? ORDER BY seq LIMIT 512",
            )?;
            let mut rows = stmt.query(params![d, after])?;
            let mut changes = vec![];
            let mut origins = vec![];
            while let Some(row) = rows.next()? {
                let seq = row.get::<_, i64>(0)?;
                if seq != after + changes.len() as i64 + 1 {
                    return Err(Error::Storage);
                }
                let stored =
                    Trust::stored(row.get::<_, Option<String>>(3)?.as_deref(), row.get(4)?);
                let (mut change, access) = access::read(
                    s,
                    d,
                    seq,
                    &row.get::<_, String>(1)?,
                    &row.get::<_, String>(2)?,
                    stored,
                )?;
                if let Some(pin) = change.get("pin") {
                    s.verify_author_pin(&parse_pin(pin)?)?;
                }
                if let Some(o) = change.as_object_mut() {
                    o.insert("audience".into(), json!(access.audience));
                    if access.audience != Audience::Project {
                        o.remove("promoted");
                    }
                    o.remove("canReview");
                    if access.can_review {
                        o.insert("canReview".into(), json!(true));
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
                    if change.as_object().is_none_or(|fields| {
                        fields.keys().any(|k| {
                            !matches!(
                                k.as_str(),
                                "author"
                                    | "edit"
                                    | "recordedAt"
                                    | "trace"
                                    | "pin"
                                    | "importDigest"
                                    | "provenance"
                            )
                        })
                    }) {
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
            desktop,
            chat,
            request_id,
            input,
            approval,
        } if generation == expected && view == "world" => {
            let reader = Reader::new(desktop, chat)?;
            let trust = match input.connector.as_deref() {
                Some(id) if id.starts_with("mcp:") && id.len() > 4 => Trust::custom(input.rank)?,
                None if input.rank.is_none() => Trust::restricted(),
                _ => return Err(Error::Invalid),
            };
            if !desktop && input.connector.is_some() {
                return Err(Error::Invalid);
            }
            if let Some(req_id) = request_id.as_deref() {
                if req_id.is_empty() || req_id.len() > 128 {
                    return Err(Error::Invalid);
                }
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
                world_label(publisher)?;
            }
            if let Some(title) = &input.title {
                world_label(title)?;
            }
            let raw_digest = digest(input.raw.as_bytes());
            if let Some(req_id) = request_id.as_deref() {
                let prior = db
                    .query_row(
                        "SELECT fingerprint, seq FROM world_receipt WHERE destination=? AND request=?",
                        params![d, req_id],
                        |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<i64>>(1)?)),
                    )
                    .optional()?;
                match prior {
                    Some((Some(raw_fp), Some(_))) => {
                        let stored: BatchReceipt =
                            serde_json::from_str(&raw_fp).map_err(|_| Error::RequestConflict)?;
                        if stored.v != 1
                            || stored.intent != structured_intent(d, reader, &raw_digest, &input)?
                        {
                            return Err(Error::RequestConflict);
                        }
                        if approval.is_some() {
                            return Err(Error::HeadConflict);
                        }
                        if chat {
                            for id in &stored.revision_ids {
                                revision_trust(s, d, id, Some(&Audience::Project), false)?;
                            }
                        }
                        let mut existing_revisions: Vec<Option<&str>> =
                            vec![None; stored.revision_ids.len()];
                        for &idx in &stored.existing {
                            let slot = existing_revisions
                                .get_mut(idx)
                                .ok_or(Error::RequestConflict)?;
                            *slot = Some(stored.revision_ids[idx].as_str());
                        }
                        let mut reply = json!({
                            "replayed": true,
                            "digest": raw_digest,
                            "revisionIds": stored.revision_ids,
                            "conflicts": stored.conflicts,
                        });
                        if !stored.existing.is_empty() {
                            reply["existingRevisions"] = json!(existing_revisions);
                        }
                        return Ok(reply);
                    }
                    Some(_) => return Err(Error::RequestConflict),
                    None => (),
                }
            }
            let registry = source_claims(s, d, reader, live)?;
            let batch = crate::ingest::build(&input.raw, &trust, desktop.then_some(s), registry)?;
            let ConflictScan {
                conflicts,
                existing: existing_revisions,
            } = conflicts(s, d, &batch, &trust, reader, &input)?;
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
                        (desktop, chat),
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
                        (desktop, chat),
                        &batch,
                        &conflicts,
                    ),
                )?
            };
            let existing_ids: Vec<Option<&str>> = existing_revisions
                .iter()
                .map(|entry| entry.as_ref().map(|(_, rev)| rev.as_str()))
                .collect();
            let has_existing = chat && existing_ids.iter().any(Option::is_some);
            let Some(approval) = approval else {
                let mut preview = json!({"review":review,"batch":batch,"conflicts":conflicts});
                if has_existing {
                    preview["existingRevisions"] = json!(existing_ids);
                }
                return Ok(preview);
            };
            let pending_count = batch
                .figures
                .iter()
                .enumerate()
                .filter(|(i, _)| !chat || existing_revisions.get(*i).is_none_or(Option::is_none))
                .count();
            if approval.review != review
                || approval.changes.len() != pending_count
                || batch.figures.is_empty()
            {
                return Err(Error::ReviewConflict);
            }
            let mut changes_iter = approval.changes.into_iter();
            let mut first_seq = None;
            let mut saved_count = 0usize;
            let mut existing_indices = vec![];
            let mut final_revision_ids = Vec::with_capacity(batch.figures.len());
            for (idx, figure) in batch.figures.into_iter().enumerate() {
                if chat {
                    if let Some((existing_seq, existing_rev)) =
                        existing_revisions.get(idx).and_then(Option::as_ref)
                    {
                        first_seq.get_or_insert(*existing_seq);
                        existing_indices.push(idx);
                        final_revision_ids.push(existing_rev.clone());
                        continue;
                    }
                }
                let mut change = changes_iter.next().ok_or(Error::ReviewConflict)?;
                if !live() {
                    return Err(Error::Denied);
                }
                let source = &input.raw[figure.start..figure.end];
                let edit = &change["edit"];
                let expected_title = figure_title(&figure.title, input.title.as_deref());
                if invalid_author_fields(&change)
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
                let revision_id = pin.object.revision.clone();
                change
                    .as_object_mut()
                    .ok_or(Error::Invalid)?
                    .remove("object");
                change["pin"] = json!(pin);
                change["pin"]["grantEpoch"] = json!(pin.grant_epoch.to_string());
                change["figure"] = json!({"digest":batch.digest,"connector":input.connector,"record":figure,"review":review});
                if let Some(title) = &input.title {
                    change["figure"]["sourceTitle"] = json!(title);
                }
                if saved_count == 0 {
                    change["importSource"] = json!(input.raw)
                }
                reserve(s, d, &request, &review)?;
                seq += 1;
                append(s, d, view, seq, &change, Some((&review, chat)), None)?;
                first_seq.get_or_insert(seq);
                final_revision_ids.push(revision_id);
                saved_count += 1;
            }
            if let Some(req_id) = request_id.as_deref() {
                let anchor_seq = first_seq.ok_or(Error::Invalid)?;
                let receipt = BatchReceipt {
                    v: 1,
                    intent: structured_intent(d, reader, &raw_digest, &input)?,
                    revision_ids: final_revision_ids,
                    existing: existing_indices,
                    conflicts,
                };
                db.execute(
                    "INSERT INTO world_receipt(destination,request,fingerprint,seq) VALUES(?,?,?,?)",
                    params![d, req_id, json(&receipt)?, anchor_seq],
                )
                .map_err(|_| Error::RequestConflict)?;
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

// Rebind only original, still-enabled author routes inside the same writer transaction.
fn verify_transition(
    s: &Session<'_>,
    d: &str,
    seq: i64,
    epoch: i64,
    live: &impl Fn() -> bool,
) -> Result<()> {
    let mut stmt=s.db.prepare("SELECT r.seq,r.body,r.checksum,p.pin,r.origin_taint_json,r.authority_rank FROM world_revision r LEFT JOIN world_pin p USING(destination,seq) WHERE r.destination=? ORDER BY r.seq")?;
    let mut rows = stmt.query([d])?;
    let mut count = 0;
    while let Some(row) = rows.next()? {
        if !live() {
            return Err(Error::Denied);
        }
        count += 1;
        if row.get::<_, i64>(0)? != count {
            return Err(Error::Storage);
        }
        let trust = Trust::stored(row.get::<_, Option<String>>(4)?.as_deref(), row.get(5)?);
        let (change, _) = access::read(
            s,
            d,
            count,
            &row.get::<_, String>(1)?,
            &row.get::<_, String>(2)?,
            trust,
        )?;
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
fn promote_reviewed(
    s: &Session<'_>,
    d: &str,
    edit: &Value,
    capture: &Capture,
) -> Result<Option<Value>> {
    let id = field(edit, "previousRevisionId")?;
    let mut stmt = s.db.prepare(
        "SELECT body,checksum,origin_taint_json,authority_rank,seq FROM world_revision w
         WHERE destination=? AND revision=? AND withdrawn=0
         AND NOT EXISTS (SELECT 1 FROM world_revision n WHERE n.destination=w.destination AND n.predecessor=w.revision)"
    )?;
    let mut rows = stmt.query(params![d, id])?;
    let row = rows.next()?.ok_or(Error::Denied)?;
    let stored = Trust::stored(row.get::<_, Option<String>>(2)?.as_deref(), row.get(3)?);
    let (mut previous, access) = access::read(
        s,
        d,
        row.get(4)?,
        &row.get::<_, String>(0)?,
        &row.get::<_, String>(1)?,
        stored,
    )?;
    let pin = parse_pin(&previous["pin"])?;
    s.verify_author_pin(&pin)?;
    if !access.can_review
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
    required: Option<&Audience>,
    replacing: bool,
) -> Result<Trust> {
    let mut stmt = s.db.prepare(
        "SELECT origin_taint_json,authority_rank,body,checksum,seq FROM world_revision
         WHERE destination=? AND revision=? AND withdrawn=0",
    )?;
    let mut rows = stmt.query(params![d, id])?;
    let row = rows.next()?.ok_or(Error::Denied)?;
    let stored = Trust::stored(row.get::<_, Option<String>>(0)?.as_deref(), row.get(1)?)
        .ok_or(Error::Denied)?;
    let (previous, access) = access::read(
        s,
        d,
        row.get(4)?,
        &row.get::<_, String>(2)?,
        &row.get::<_, String>(3)?,
        Some(stored.clone()),
    )?;
    if replacing && previous.get("figure").is_some() {
        return Err(Error::Denied);
    }
    if let Some(required) = required {
        let pin = parse_pin(&previous["pin"])?;
        s.verify_author_pin(&pin)?;
        if access.audience != *required
            || stored.rank != Trust::restricted().rank
            || !stored.origins.contains(&TaintClass::CustomConnection)
        {
            return Err(Error::Denied);
        }
    }
    Ok(access.trust)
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
    intent: Option<(&str, bool)>,
    prior: Option<Trust>,
) -> Result<()> {
    let fingerprint = intent.map(|(id, _)| id);
    let project = intent.is_some_and(|(_, project)| project);
    if project && !matches!(s.ctx.scope.owner, crate::Owner::Project(_)) {
        return Err(Error::Denied);
    }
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
    let passage = if withdrawn {
        None
    } else {
        s.stored_trust(&parse_pin(&change["pin"])?.object)?
    };
    Projection {
        destination: d,
        seq,
        body: &body,
        checksum: &digest(body.as_bytes()),
        stored: Some(trust),
        passage,
    }
    .write(db, change, project)?;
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
    d: &str,
    row: &rusqlite::Row<'_>,
    reader: Reader,
) -> Result<Option<(Value, Trust)>> {
    let stored = Trust::stored(row.get::<_, Option<String>>(2)?.as_deref(), row.get(3)?);
    let (change, access) = access::read(
        s,
        d,
        row.get(4)?,
        &row.get::<_, String>(0)?,
        &row.get::<_, String>(1)?,
        stored,
    )?;
    let visible = match reader {
        Reader::Desktop => true,
        Reader::Chat => access.audience == Audience::Project,
        Reader::Public => access.audience == Audience::Public,
    };
    if change["edit"]["available"] != true || !visible {
        return Ok(None);
    }
    let pin = parse_pin(&change["pin"])?;
    match s.verify_author_pin(&pin) {
        Ok(()) => Ok(Some((change, access.trust))),
        Err(Error::Denied | Error::Missing | Error::Unavailable) => Ok(None),
        Err(e) => Err(e),
    }
}

fn source_claims(
    s: &Session<'_>,
    d: &str,
    reader: Reader,
    live: &impl Fn() -> bool,
) -> Result<crate::ingest::Registry> {
    let mut registry = crate::ingest::Registry::default();
    let mut stmt=s.db.prepare("SELECT body,checksum,origin_taint_json,authority_rank,seq FROM world_revision w
        WHERE destination=?
        AND json_type(body,'$.figure.record.subject.claim')='object'
        AND NOT EXISTS(SELECT 1 FROM world_revision n WHERE n.destination=w.destination AND n.predecessor=w.revision)
        ORDER BY seq")?;
    let mut rows = stmt.query([d])?;
    while let Some(row) = rows.next()? {
        if !live() {
            return Err(Error::Denied);
        }
        let Some((change, _)) = visible_figure(s, d, row, reader)? else {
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

fn world_label(value: &str) -> Result<()> {
    if value.trim().is_empty() || value.len() > 512 || value.chars().any(char::is_control) {
        return Err(Error::Invalid);
    }
    Ok(())
}

fn figure_title(base: &str, source_title: Option<&str>) -> String {
    let Some(extra) = source_title else {
        return base.to_owned();
    };
    let combined = format!("{base} · {extra}");
    let mut end = 0;
    for (idx, ch) in combined.char_indices() {
        if idx + ch.len_utf8() > 512 {
            break;
        }
        end = idx + ch.len_utf8();
    }
    combined[..end].trim_end().to_owned()
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BatchReceipt {
    v: u8,
    intent: String,
    revision_ids: Vec<String>,
    #[serde(default)]
    existing: Vec<usize>,
    conflicts: Vec<Option<crate::belief::Basis>>,
}

fn structured_intent(
    d: &str,
    reader: Reader,
    raw_digest: &str,
    input: &StructuredInput,
) -> Result<String> {
    crate::fingerprint(
        if reader == Reader::Public {
            "structured.request.public"
        } else {
            "structured.request"
        },
        (
            d,
            reader == Reader::Chat,
            &input.connector,
            input.rank,
            raw_digest,
            &input.url,
            &input.publisher,
            &input.title,
        ),
    )
}

fn norm_doc_text(s: &str) -> String {
    use caseless::Caseless;
    use unicode_normalization::UnicodeNormalization;
    s.nfkc()
        .default_case_fold()
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

struct ConflictScan {
    conflicts: Vec<Option<crate::belief::Basis>>,
    existing: Vec<Option<(i64, String)>>,
}

struct ExistingFigure {
    seq: i64,
    revision: String,
    url: Option<String>,
    title: String,
    source_title: Option<String>,
    publisher: Option<String>,
    claim: Option<crate::ingest::Claim>,
}

fn claim_covered_by(
    incoming: Option<&crate::ingest::Claim>,
    existing: Option<&crate::ingest::Claim>,
) -> bool {
    let Some(inc) = incoming else {
        return true;
    };
    let Some(ext) = existing else {
        return false;
    };
    [
        (&inc.entity, &ext.entity),
        (&inc.ticker, &ext.ticker),
        (&inc.venue, &ext.venue),
        (&inc.terms, &ext.terms),
        (&inc.quote_currency, &ext.quote_currency),
        (&inc.lei, &ext.lei),
        (&inc.isin, &ext.isin),
        (&inc.figi, &ext.figi),
        (&inc.figi_level, &ext.figi_level),
        (&inc.instrument, &ext.instrument),
        (&inc.network, &ext.network),
        (&inc.contract, &ext.contract),
    ]
    .into_iter()
    .all(|(i, e)| i.is_empty() || i == e)
}

fn urlless_title_matches(
    entry: &ExistingFigure,
    base_title: &str,
    raw_input_title: &str,
    norm_input_title: &str,
) -> bool {
    if let Some(ext_source) = entry.source_title.as_deref() {
        return norm_doc_text(ext_source) == norm_input_title;
    }
    let full_combined = format!("{base_title} · {raw_input_title}");
    if full_combined.len() > 256 || entry.title.len() > 252 {
        return false;
    }
    norm_doc_text(&entry.title) == norm_doc_text(&full_combined)
}

type ExistingFigures = std::collections::HashMap<(String, String), Vec<ExistingFigure>>;

fn is_tracking_param(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.strip_prefix("utm_").is_some_and(|rest| {
        !rest.is_empty()
            && rest
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
    }) || matches!(
        lower.as_str(),
        "fbclid" | "gclid" | "msclkid" | "mc_cid" | "mc_eid" | "igshid"
    )
}

fn form_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let hex = |b: u8| match b {
                    b'0'..=b'9' => Some(b - b'0'),
                    b'a'..=b'f' => Some(b - b'a' + 10),
                    b'A'..=b'F' => Some(b - b'A' + 10),
                    _ => None,
                };
                if let (Some(hi), Some(lo)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                    out.push((hi << 4) | lo);
                    i += 3;
                } else {
                    out.push(b'%');
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn form_encode(input: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        match b {
            b' ' => out.push('+'),
            b'*' | b'-' | b'.' | b'_' | b'0'..=b'9' | b'A'..=b'Z' | b'a'..=b'z' => {
                out.push(b as char);
            }
            _ => {
                out.push('%');
                out.push(HEX[(b >> 4) as usize] as char);
                out.push(HEX[(b & 0x0f) as usize] as char);
            }
        }
    }
    out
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
    if let Some(stripped) = host.strip_suffix('.') {
        host = stripped.to_owned();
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
            let (raw_k, raw_v) = pair.split_once('=').unwrap_or((pair, ""));
            let k = form_decode(raw_k);
            (!is_tracking_param(&k)).then(|| (k, form_decode(raw_v)))
        })
        .collect();
    params.sort_by(|a, b| {
        a.0.encode_utf16()
            .cmp(b.0.encode_utf16())
            .then_with(|| a.1.encode_utf16().cmp(b.1.encode_utf16()))
    });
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
            out.push_str(&form_encode(k));
            out.push('=');
            out.push_str(&form_encode(v));
        }
    }
    out
}

fn conflicts(
    s: &Session<'_>,
    d: &str,
    batch: &crate::ingest::Batch,
    trust: &Trust,
    reader: Reader,
    input: &StructuredInput,
) -> Result<ConflictScan> {
    use crate::belief::{evaluate, Regime, Witness};
    use std::collections::HashMap;
    let chat = reader == Reader::Chat;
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
    let mut stmt=s.db.prepare("SELECT body,checksum,origin_taint_json,authority_rank,seq,revision FROM world_revision w
        WHERE destination=? AND json_type(body,'$.figure')='object'
        AND NOT EXISTS(SELECT 1 FROM world_revision n WHERE n.destination=w.destination AND n.predecessor=w.revision)")?;
    let mut rows = stmt.query([d])?;
    while let Some(row) = rows.next()? {
        let seq: i64 = row.get(4)?;
        let revision: String = row.get(5)?;
        let Some((change, prior_trust)) = visible_figure(s, d, row, reader)? else {
            continue;
        };
        let record = &change["figure"]["record"]["observation"];
        let key = json(&record["measurement"])?;
        let amount = numeric(&record["value"])?;
        if chat {
            let claim: Option<crate::ingest::Claim> =
                serde_json::from_value(change["figure"]["record"]["subject"]["claim"].clone())
                    .map_err(|_| Error::Storage)?;
            existing
                .entry((key.clone(), amount.clone()))
                .or_default()
                .push(ExistingFigure {
                    seq,
                    revision,
                    url: change["edit"]["url"].as_str().map(str::to_owned),
                    title: change["edit"]["title"].as_str().unwrap_or("").to_owned(),
                    source_title: change["figure"]["sourceTitle"].as_str().map(str::to_owned),
                    publisher: change["edit"]["publisher"].as_str().map(str::to_owned),
                    claim,
                });
        }
        insert(key, amount, prior_trust);
    }
    let incoming_canonical = input.url.as_deref().map(canonical_source_url);
    let incoming_title = input
        .title
        .as_deref()
        .map(norm_doc_text)
        .filter(|s| !s.is_empty());
    let incoming_publisher = input
        .publisher
        .as_deref()
        .map(norm_doc_text)
        .filter(|s| !s.is_empty());
    let mut incoming = vec![];
    let mut matched_revisions = vec![];
    for figure in &batch.figures {
        let record = json!(figure.observation);
        let key = json(&record["measurement"])?;
        let value = numeric(&record["value"])?;
        let duplicate = if chat {
            existing
                .get(&(key.clone(), value.clone()))
                .and_then(|entries| {
                    if let Some(inc) = incoming_canonical.as_deref() {
                        entries
                            .iter()
                            .find(|entry| {
                                entry.url.as_deref().map(canonical_source_url).as_deref()
                                    == Some(inc)
                                    && claim_covered_by(
                                        figure.subject.claim.as_ref(),
                                        entry.claim.as_ref(),
                                    )
                            })
                            .map(|entry| (entry.seq, entry.revision.clone()))
                    } else if let (Some(raw_title), Some(norm_title), Some(expected_pub)) = (
                        input.title.as_deref(),
                        incoming_title.as_deref(),
                        incoming_publisher.as_deref(),
                    ) {
                        entries
                            .iter()
                            .find(|entry| {
                                entry.url.is_none()
                                    && entry.publisher.as_deref().map(norm_doc_text).as_deref()
                                        == Some(expected_pub)
                                    && urlless_title_matches(
                                        entry,
                                        &figure.title,
                                        raw_title,
                                        norm_title,
                                    )
                                    && claim_covered_by(
                                        figure.subject.claim.as_ref(),
                                        entry.claim.as_ref(),
                                    )
                            })
                            .map(|entry| (entry.seq, entry.revision.clone()))
                    } else {
                        None
                    }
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

struct CommitMode {
    desktop: bool,
    chat: bool,
    restricted: bool,
    promote: bool,
}
fn commit(
    s: &Session<'_>,
    d: &str,
    view: &str,
    seq: i64,
    CommitItem {
        mut change,
        fingerprint,
        capture,
    }: CommitItem,
    CommitMode {
        desktop,
        chat,
        restricted,
        promote,
    }: CommitMode,
) -> Result<()> {
    let db = s.db;
    let reader = Reader::new(desktop, chat)?;
    let edit = &change["edit"];
    let request = field(edit, "requestId")?;
    if !desktop && (!restricted || promote) {
        return Err(Error::Denied);
    }
    if fingerprint.len() != 64 || invalid_author_fields(&change) || change.get("object").is_some() {
        return Err(Error::Invalid);
    }
    if (chat || promote)
        && (view != "world" || !restricted || (edit["op"] != "remove" && !chat_save(&change)))
    {
        return Err(Error::Invalid);
    }
    let mut promoted_figure = None;
    let prior = if promote {
        if edit["op"] != "save" {
            return Err(Error::Denied);
        }
        promoted_figure = promote_reviewed(s, d, edit, capture.as_ref().ok_or(Error::Invalid)?)?;
        Some(Trust::restricted())
    } else if let Some(id) = predecessor(edit)? {
        let required = match reader {
            Reader::Desktop => restricted.then_some(Audience::Desktop),
            Reader::Chat => Some(Audience::Project),
            Reader::Public => return Err(Error::Denied),
        };
        Some(revision_trust(
            s,
            d,
            id,
            required.as_ref(),
            edit["op"] == "save",
        )?)
    } else {
        None
    };
    if let Some(capture) = capture {
        if edit["op"] != "save" {
            return Err(Error::Invalid);
        }
        // Pre-atomic receipts may already own evidence. Only the same intent can finish one.
        let pending = db
            .query_row(
                "SELECT fingerprint,seq FROM world_receipt WHERE destination=? AND request=?",
                params![d, request],
                |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<i64>>(1)?)),
            )
            .optional()?;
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
        if let Some(figure) = promoted_figure {
            change["figure"] = figure;
        }
    } else if edit["op"] != "remove" {
        return Err(Error::Invalid);
    }

    append(
        s,
        d,
        view,
        seq,
        &change,
        Some((&fingerprint, chat || promote)),
        prior,
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_source_url_matches_decoded_query_parity() {
        assert_eq!(
            canonical_source_url("https://example.org/doc?q=a+b"),
            "https://example.org/doc?q=a+b"
        );
        assert_eq!(
            canonical_source_url("https://example.org/doc?q=a%20b"),
            "https://example.org/doc?q=a+b"
        );
        assert_eq!(
            canonical_source_url("https://example.org/doc?q=a%2Bb&b=1&a=2"),
            "https://example.org/doc?a=2&b=1&q=a%2Bb"
        );
        assert_eq!(
            canonical_source_url("https://example.org/doc?utm_source=x&%75tm_medium=y&q=%EC%82%BC%EC%84%B1+%EC%A0%84%EC%9E%90"),
            "https://example.org/doc?q=%EC%82%BC%EC%84%B1+%EC%A0%84%EC%9E%90"
        );
        assert_eq!(
            canonical_source_url("https://example.org/doc?fbclid=1&gclid=2&utm_=keep&flag"),
            "https://example.org/doc?flag=&utm_=keep"
        );
        assert_eq!(
            canonical_source_url("https://www.Example.ORG:443/path///?q=%7Etest*_-.#frag"),
            "https://example.org/path?q=%7Etest*_-."
        );
        assert_eq!(
            canonical_source_url("https://example.org/doc?%F0%9F%94%A5=1&%EF%BC%A1=2"),
            "https://example.org/doc?%F0%9F%94%A5=1&%EF%BC%A1=2"
        );
    }
}
