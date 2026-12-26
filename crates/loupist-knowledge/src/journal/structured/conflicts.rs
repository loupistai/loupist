use super::source_url::canonical_source_url;
use super::*;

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

pub(super) struct ConflictScan {
    pub(super) conflicts: Vec<Option<crate::belief::Basis>>,
    pub(super) existing: Vec<Option<(i64, String)>>,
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

pub(super) fn conflicts(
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
