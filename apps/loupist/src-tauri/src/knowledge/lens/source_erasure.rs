use super::*;
use crate::knowledge::{canonical::revision_digest, revision, shared_pack::ImportRefs};

struct ErasedBasis<'a> {
    refs: &'a ImportRefs,
    claims: BTreeSet<String>,
    filing_windows: BTreeMap<String, std::ops::Range<i64>>,
}

impl ErasedBasis<'_> {
    fn cites_erased(&self, basis: &Basis, filed_at: Option<i64>) -> bool {
        basis.refs.iter().any(|reference| match reference {
            BasisRef::Claim { claim_id } => {
                self.claims.contains(claim_id)
                    || self
                        .filing_windows
                        .get(claim_id)
                        .is_some_and(|window| filed_at.is_some_and(|at| window.contains(&at)))
            }
            BasisRef::Span { record_id, .. } => self.refs.sources.contains(record_id),
            _ => false,
        })
    }

    fn json_cites_erased(&self, value: &Value, filed_at: Option<i64>) -> KnowledgeResult<bool> {
        let basis = value
            .get("basis")
            .cloned()
            .map(serde_json::from_value)
            .transpose()?;
        Ok(basis
            .as_ref()
            .is_some_and(|basis| self.cites_erased(basis, filed_at)))
    }

    fn redact(&self, body: &mut LensBody) -> Option<String> {
        let page = body.page_mut()?;
        let before = page.sections.len();
        page.sections
            .retain(|section| !self.cites_erased(&section.basis, Some(section.updated_at_ms)));
        if page.sections.len() == before {
            return None;
        }
        // Summaries have no individual citations and can repeat removed text.
        Some(std::mem::take(&mut page.summary))
    }
}

pub(in crate::knowledge) fn erase_source_basis(
    tx: &Transaction<'_>,
    owner: &str,
    refs: &ImportRefs,
    world: Option<(&str, &WorldSnapshotBody)>,
    at_ms: i64,
) -> KnowledgeResult<()> {
    if refs.sources.is_empty() && refs.claims.is_empty() {
        return Ok(());
    }
    let mut erased = ErasedBasis {
        refs,
        claims: refs.claims.clone(),
        filing_windows: BTreeMap::new(),
    };
    // A discarded World head may have left a cited claim only in a Lens
    // revision. Recover its backing from the retained Source episodes before
    // the World erasure, including subsequent episodes that supported it.
    let sources = serde_json::to_string(&refs.sources)?;
    let mut episodes = tx.prepare(
        "WITH support AS (
            SELECT e.source_record_id, c.value AS claim
            FROM knowledge_world_episodes e, json_each(e.changes_json, '$.created') c
            WHERE e.loupist_id=?1
            UNION ALL
            SELECT e.source_record_id, c.value
            FROM knowledge_world_episodes e, json_each(e.changes_json, '$.supported') c
            WHERE e.loupist_id=?1
         )
         SELECT claim FROM support GROUP BY claim
         HAVING MIN(source_record_id IN (SELECT value FROM json_each(?2)))=1",
    )?;
    for claim in episodes.query_map(params![owner, sources], |row| row.get::<_, String>(0))? {
        let claim = claim?;
        if world.is_none_or(|(_, body)| {
            body.claims
                .binary_search_by(|row| row.id.cmp(&claim))
                .is_err()
        }) {
            erased.claims.insert(claim);
        }
    }
    if let Some((world, body)) = world {
        erased.filing_windows = filing_windows(tx, owner, world, body, refs)?;
    }
    let mut heads = tx.prepare(
        "SELECT record_id FROM knowledge_lens_metadata WHERE loupist_id=?1 AND kind<>'principle'",
    )?;
    let records = heads
        .query_map([owner], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let removed = super::super::memory_controls::load(tx, owner)?.removed;
    for record in records.iter().filter(|record| !removed.contains(*record)) {
        erase_page(tx, owner, record, &erased, at_ms)?;
    }
    Ok(())
}

/// A surviving World claim can have acquired independent evidence after a
/// Lens section cited it. Recover the interval where only erased evidence
/// backed the claim, using the original Source publications before World reset.
fn filing_windows(
    tx: &Transaction<'_>,
    owner: &str,
    world: &str,
    body: &WorldSnapshotBody,
    refs: &ImportRefs,
) -> KnowledgeResult<BTreeMap<String, std::ops::Range<i64>>> {
    use crate::knowledge::world_episodes::assertion_passages;

    let mut windows = BTreeMap::new();
    let previously_removed = super::super::memory_controls::load(tx, owner)?.removed;
    let mut captured = tx.prepare_cached(
        "SELECT created_at_ms FROM knowledge_records WHERE record_id=?1 AND owner_loupist_id=?2",
    )?;
    for claim in &body.claims {
        let Some(assertion) = body.temporal.assertions.get(&claim.id) else {
            continue;
        };
        if assertion.source_ids.is_disjoint(&refs.sources)
            || assertion.source_ids.is_subset(&refs.sources)
        {
            continue;
        }
        let sources = assertion
            .source_ids
            .difference(&previously_removed)
            .cloned()
            .collect();
        let passages =
            assertion_passages(tx, owner, world, (claim, assertion), &sources, &[], true)?;
        let Some(start) = passages
            .iter()
            .filter(|p| refs.sources.contains(&p.source) && !p.possible_only)
            .filter_map(|p| p.recorded)
            .min()
        else {
            continue;
        };
        let mut end = i64::MAX;
        for source in sources.difference(&refs.sources) {
            // An incomplete receipt cannot prove when the first reading happened.
            // The Source's creation time still bounds when it could have happened.
            let readings: Vec<_> = passages.iter().filter(|p| &p.source == source).collect();
            let first = if readings
                .iter()
                .any(|p| p.possible_only || p.recorded.is_none())
            {
                None
            } else {
                readings.iter().filter_map(|p| p.recorded).min()
            };
            let possible = match first {
                Some(at) => at,
                None => captured
                    .query_row(params![source, owner], |row| row.get::<_, i64>(0))
                    .optional()?
                    .unwrap_or(0),
            };
            end = end.min(possible);
        }
        if start < end && end != i64::MAX {
            windows.insert(claim.id.clone(), start..end);
        }
    }
    Ok(windows)
}

fn erase_page(
    tx: &Transaction<'_>,
    owner: &str,
    record: &str,
    erased: &ErasedBasis<'_>,
    at_ms: i64,
) -> KnowledgeResult<()> {
    let loaded = load(tx, owner, record)?;
    let mut body = loaded.body.clone();
    let mut erased_summaries = BTreeSet::new();
    if let Some(summary) = erased.redact(&mut body) {
        erased_summaries.insert(summary);
        let payload = body.to_payload()?;
        let updated = dated_update_time(tx, record, at_ms, None, i64::MAX)?;
        let new = publish_revision(
            tx,
            &loaded.record,
            owner,
            loaded.record.head_revision_id.as_deref(),
            &payload,
            &[],
            at_ms,
        )?;
        if let Some(updated) = updated {
            stamp_dated_update(tx, record, &new.revision_id, updated)?;
        }
        replace_links(tx, owner, record, &body, at_ms)?;
        index(tx, record, &new.revision_id, &loaded.record.title, &payload)?;
    }
    let mut history = tx.prepare(
        "SELECT revision_id, lens_projection FROM knowledge_revision_intervals
         WHERE record_id=?1 AND end_generation IS NOT NULL ORDER BY first_generation",
    )?;
    let revisions = history
        .query_map([record], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (id, projection) in revisions {
        let old = load_revision(tx, &id)?.to_model()?;
        let mut safe = LensBody::from_payload(loaded.kind, old.payload.clone())?;
        if let Some(summary) = erased.redact(&mut safe) {
            erased_summaries.insert(summary);
            replace_retained(tx, &old, projection, &safe, &loaded.record.title)?;
        }
    }
    erased_summaries.remove("");
    erase_filing_log(tx, record, erased, &erased_summaries)?;
    erase_deliveries(tx, owner, record, erased)
}

fn erase_deliveries(
    tx: &Transaction<'_>,
    owner: &str,
    record: &str,
    erased: &ErasedBasis<'_>,
) -> KnowledgeResult<()> {
    // A delivery can outlive its revision and can be copied into a new Journal.
    let mut statement = tx.prepare(
        "SELECT delivery_id, section.value FROM knowledge_lens_deliveries,
             json_each(document_json, '$.body.sections') section
         WHERE loupist_id=?1 AND record_id=?2",
    )?;
    let mut rows = statement.query(params![owner, record])?;
    let mut deliveries = BTreeSet::new();
    while let Some(row) = rows.next()? {
        let section: Value = from_json(&row.get::<_, String>(1)?)?;
        if erased.json_cites_erased(&section, section["updatedAtMs"].as_i64())? {
            deliveries.insert(row.get::<_, String>(0)?);
        }
    }
    if deliveries.is_empty() {
        return Ok(());
    }
    let armed: bool = tx.query_row("SELECT armed FROM knowledge_erasure WHERE id=1", [], |r| {
        r.get(0)
    })?;
    tx.execute("UPDATE knowledge_erasure SET armed=1 WHERE id=1", [])?;
    tx.execute(
        "DELETE FROM knowledge_lens_deliveries WHERE delivery_id IN (SELECT value FROM json_each(?1))",
        [serde_json::to_string(&deliveries)?],
    )?;
    tx.execute("UPDATE knowledge_erasure SET armed=?1 WHERE id=1", [armed])?;
    Ok(())
}

fn replace_retained(
    tx: &Transaction<'_>,
    old: &super::super::RecordRevision,
    projection: Option<String>,
    body: &LensBody,
    title: &str,
) -> KnowledgeResult<()> {
    let id = mint_id("rev");
    let payload = body.to_payload()?;
    let digest = revision_digest(RecordKind::Lens, &payload, &old.dependencies)?;
    let projection = projection
        .as_deref()
        .map(|value| redact_projection(value, body, &id, &digest))
        .transpose()?;
    tx.execute(
        "INSERT INTO knowledge_record_revisions
         (revision_id,record_id,revision_digest,payload_json,dependency_json,created_at_ms)
         SELECT ?2,record_id,?3,?4,dependency_json,created_at_ms
         FROM knowledge_record_revisions WHERE revision_id=?1",
        params![old.revision_id, id, digest, canonical_string(&payload)],
    )?;
    tx.execute(
        "UPDATE knowledge_revision_intervals SET revision_id=?2,lens_projection=?3
         WHERE revision_id=?1 AND end_generation IS NOT NULL",
        params![old.revision_id, id, projection],
    )?;
    revision::delete_retained(tx, std::slice::from_ref(&old.revision_id))?;
    index(tx, &old.record_id, &id, title, &payload)
}

fn redact_projection(
    value: &str,
    body: &LensBody,
    id: &str,
    digest: &str,
) -> KnowledgeResult<String> {
    let mut metadata: Value = from_json(value)?;
    let (lens, world) = links(body);
    metadata["revisionId"] = json!(id);
    metadata["revisionDigest"] = json!(digest);
    if let Some(links) = metadata["links"].as_array_mut() {
        links.retain(|link| {
            link["recordId"]
                .as_str()
                .is_some_and(|id| lens.contains(id))
        });
    }
    let times: Option<Vec<i64>> = metadata
        .get("anchorTimes")
        .cloned()
        .map(serde_json::from_value)
        .transpose()?;
    if let Some(anchors) = metadata["anchors"].as_array_mut() {
        let mut kept_times = Vec::new();
        let mut position = 0;
        anchors.retain(|anchor| {
            let keep = anchor["role"] != "mention"
                || anchor["nodeId"]
                    .as_str()
                    .is_some_and(|id| world.contains(id));
            if keep {
                kept_times.extend(
                    times
                        .as_ref()
                        .and_then(|times| times.get(position))
                        .copied(),
                );
            }
            position += 1;
            keep
        });
        if times.is_some() {
            metadata["anchorTimes"] = json!(kept_times);
        }
    }
    if let Some(marks) = metadata["sectionMarks"].as_object_mut() {
        let page = body.page().ok_or(super::super::call_read::EXPIRED)?;
        marks.retain(|key, _| {
            page.sections
                .iter()
                .any(|section| section.key.as_str() == key)
        });
    }
    Ok(canonical_string(&metadata))
}

fn index(
    tx: &Transaction<'_>,
    record: &str,
    revision: &str,
    title: &str,
    payload: &Value,
) -> KnowledgeResult<()> {
    super::super::search_index::index_payload(
        tx,
        None,
        record,
        revision,
        RecordKind::Lens,
        title,
        payload,
    )
}

fn erase_filing_log(
    tx: &Transaction<'_>,
    record: &str,
    erased: &ErasedBasis<'_>,
    erased_summaries: &BTreeSet<String>,
) -> KnowledgeResult<()> {
    let mut statement = tx.prepare(
        "SELECT rowid, op_json, before_json, created_at_ms FROM knowledge_lens_log
         WHERE record_id=?1 AND (section_key IS NOT NULL OR op_json->>'$.op'='summary')",
    )?;
    let mut rows = statement.query([record])?;
    let mut updates = Vec::new();
    let erased_summary = |value: &Value| {
        value
            .as_str()
            .is_some_and(|text| erased_summaries.contains(text))
    };
    while let Some(row) = rows.next()? {
        let rowid: i64 = row.get(0)?;
        let op: Value = from_json(&row.get::<_, String>(1)?)?;
        let before: Option<String> = row.get(2)?;
        let before: Value = before
            .as_deref()
            .map(from_json)
            .transpose()?
            .unwrap_or(Value::Null);
        let (erase_op, erase_before) = if op["op"] == "summary" {
            (
                erased_summary(&op["text"]),
                erased_summary(&before["summary"]),
            )
        } else {
            let erase_before = erased.json_cites_erased(&before, before["updatedAtMs"].as_i64())?;
            (
                erased.json_cites_erased(&op, Some(row.get(3)?))?
                    || (erase_before && op["op"] == "retire"),
                erase_before,
            )
        };
        if erase_before || erase_op {
            updates.push((rowid, erase_op, erase_before));
        }
    }
    drop(rows);
    drop(statement);
    if updates.is_empty() {
        return Ok(());
    }
    let armed: bool = tx.query_row("SELECT armed FROM knowledge_erasure WHERE id=1", [], |r| {
        r.get(0)
    })?;
    tx.execute("UPDATE knowledge_erasure SET armed=1 WHERE id=1", [])?;
    for (rowid, erase_op, erase_before) in updates {
        redact_log_row(tx, rowid, erase_op, erase_before)?;
    }
    tx.execute("UPDATE knowledge_erasure SET armed=?1 WHERE id=1", [armed])?;
    Ok(())
}

fn redact_log_row(
    tx: &Transaction<'_>,
    rowid: i64,
    erase_op: bool,
    erase_before: bool,
) -> KnowledgeResult<()> {
    // Keep the log position used by historical publications. A redacted op
    // is a retire boundary for legacy replay and cannot be undone.
    let mut fields = tx.query_row(
        "DELETE FROM knowledge_lens_log WHERE rowid=?1 RETURNING
         op_id,loupist_id,record_id,op_json,outcome,section_key,before_digest,
         after_digest,before_json,origin,chat_id,message_id,created_at_ms,undoes_op_id",
        [rowid],
        |row| {
            (0..14)
                .map(|index| row.get::<_, rusqlite::types::Value>(index))
                .collect::<rusqlite::Result<Vec<_>>>()
        },
    )?;
    if erase_op {
        let key = match &fields[5] {
            rusqlite::types::Value::Text(key) => Some(key),
            _ => None,
        };
        let op = match key {
            Some(key) => json!({"op":"retire","key":key,"expected":"","why":"Source removed"}),
            None => json!({"op":"summary","text":""}),
        };
        fields[3] = op.to_string().into();
        fields[4] = "erased".to_string().into();
        fields[7] = rusqlite::types::Value::Null;
    }
    if erase_before {
        fields[6] = rusqlite::types::Value::Null;
        fields[8] = rusqlite::types::Value::Null;
    }
    fields.insert(0, rowid.into());
    tx.execute(
        "INSERT INTO knowledge_lens_log
         (rowid,op_id,loupist_id,record_id,op_json,outcome,section_key,before_digest,
          after_digest,before_json,origin,chat_id,message_id,created_at_ms,undoes_op_id)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15)",
        rusqlite::params_from_iter(fields),
    )?;
    Ok(())
}
