use super::*;

// Rebind only original, still-enabled author routes inside the same writer transaction.
pub(super) fn verify_transition(
    s: &Session<'_>,
    d: &str,
    seq: i64,
    epoch: i64,
    live: &impl Fn() -> bool,
) -> Result<()> {
    let mut stmt = s.db.prepare(
        "SELECT r.seq,r.body,r.checksum,p.pin,r.origin_taint_json,r.authority_rank
         FROM world_revision r LEFT JOIN world_pin p USING(destination,seq)
         WHERE r.destination=? ORDER BY r.seq",
    )?;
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

pub(super) fn reserve(s: &Session<'_>, d: &str, id: &str, hash: &str) -> Result<()> {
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

pub(super) fn revision_trust(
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

pub(super) fn predecessor(edit: &Value) -> Result<Option<&str>> {
    if edit["op"] == "remove" {
        Ok(Some(field(edit, "revisionId")?))
    } else {
        Ok(edit["previousRevisionId"].as_str())
    }
}

pub(super) fn append(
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

pub(super) struct CommitMode {
    pub(super) desktop: bool,
    pub(super) chat: bool,
    pub(super) restricted: bool,
    pub(super) promote: bool,
}
pub(super) fn commit(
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

pub(super) fn deduplicate(
    s: &Session<'_>,
    d: &str,
    generation: i64,
    (expected, checked): (i64, &str),
    request: &str,
    fingerprint: &str,
    revision_id: &str,
) -> Result<()> {
    let db = s.db;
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

    Ok(())
}

pub(super) fn adopt(
    s: &Session<'_>,
    d: &str,
    view: &str,
    head: (i64, i64),
    mut seq: i64,
    source: &str,
    live: &impl Fn() -> bool,
) -> Result<i64> {
    let data: Value = serde_json::from_str(source).map_err(|_| Error::Invalid)?;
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

    Ok(seq)
}
