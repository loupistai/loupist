use super::write::{append, reserve, revision_trust};
use super::*;
mod conflicts;
mod source_url;
use conflicts::{conflicts, ConflictScan};

pub(super) struct Import {
    pub desktop: bool,
    pub chat: bool,
    pub request_id: Option<String>,
    pub input: StructuredInput,
    pub approval: Option<Approval>,
}

pub(super) enum Outcome {
    Reply(Value),
    Appended(i64),
}

pub(super) fn run(
    s: &Session<'_>,
    d: &str,
    head: (i64, i64),
    generation: i64,
    mut seq: i64,
    Import {
        desktop,
        chat,
        request_id,
        input,
        approval,
    }: Import,
    live: &impl Fn() -> bool,
) -> Result<Outcome> {
    let db = s.db;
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
                return Ok(Outcome::Reply(reply));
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
    let has_meta = input.url.is_some() || input.publisher.is_some() || input.title.is_some();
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
        return Ok(Outcome::Reply(preview));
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
        let object = serde_json::from_value(change["object"].take()).map_err(|_| Error::Invalid)?;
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
        append(s, d, "world", seq, &change, Some((&review, chat)), None)?;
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

    Ok(Outcome::Appended(seq))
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
