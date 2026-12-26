use super::*;

pub(super) fn has_content(
    s: &Session<'_>,
    d: &str,
    chat: bool,
    live: &impl Fn() -> bool,
) -> Result<Value> {
    let db = s.db;
    let mut statement = db.prepare(
        "SELECT seq,body,checksum,origin_taint_json,authority_rank FROM world_revision w
         WHERE destination=? AND withdrawn=0 AND NOT EXISTS(
           SELECT 1 FROM world_revision n WHERE n.destination=w.destination AND n.predecessor=w.revision)
         ORDER BY seq DESC",
    )?;
    let mut rows = statement.query([d])?;
    while let Some(row) = rows.next()? {
        if !live() {
            return Err(Error::Denied);
        }
        let stored = Trust::stored(row.get::<_, Option<String>>(3)?.as_deref(), row.get(4)?);
        let (change, access) = access::read(
            s,
            d,
            row.get(0)?,
            &row.get::<_, String>(1)?,
            &row.get::<_, String>(2)?,
            stored,
        )?;
        if change["edit"]["available"] != true || (chat && access.audience == Audience::Desktop) {
            continue;
        }
        match s.verify_author_pin(&parse_pin(&change["pin"])?) {
            Ok(()) => return Ok(Value::Bool(true)),
            Err(Error::Denied | Error::Missing | Error::Unavailable) => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(Value::Bool(false))
}

pub(super) fn receipt(s: &Session<'_>, d: &str, request: &str) -> Result<Value> {
    let db = s.db;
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
    Ok(match found {
        Some((fp, revision_id)) => json!({"fingerprint": fp, "revisionId": revision_id}),
        None => Value::Null,
    })
}

pub(super) fn page(
    s: &Session<'_>,
    d: &str,
    seq: i64,
    generation: i64,
    after: i64,
    expected: Option<i64>,
) -> Result<Value> {
    let db = s.db;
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
        let stored = Trust::stored(row.get::<_, Option<String>>(3)?.as_deref(), row.get(4)?);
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
            pending.push(
                json!({"requestId":row.get::<_,String>(0)?,"fingerprint":row.get::<_,String>(1)?}),
            );
        }
    }
    let source_digest: String = db.query_row(
        "SELECT source_digest FROM journal_import WHERE destination=?",
        [d],
        |r| r.get(0),
    )?;
    Ok(json!({
        "seq": seq, "generation": generation, "changes": changes,
        "pending": pending, "origins": origins, "sourceDigest": source_digest
    }))
}
