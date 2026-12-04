use crate::knowledge::{KnowledgeResult, KnowledgeWrite};
use serde_json::Value;

use super::*;

/// A perspective page the user filed (one `beliefs` section), for tests that
/// need the standing perspective in context.
#[cfg(test)]
pub(in crate::commands) fn file_test_perspective(
    state: &AppState,
    loupist_id: &str,
    markdown: &str,
) -> String {
    with_loupist_knowledge(state, loupist_id, |tx, blobs| {
        crate::knowledge::KnowledgeWrite::bind(tx, blobs).file_section(
            loupist_id,
            crate::knowledge::lens_page::PageKind::Perspective,
            "Perspective",
            "beliefs",
            markdown,
            &crate::knowledge::test_support::user_origin(),
            crate::commands::now_ms(),
        )
    })
    .unwrap()
    .record_id
}

#[derive(Clone)]
pub(in crate::commands) struct HostMemoryEntry {
    pub id: String,
    pub title: String,
    pub kind: String,
    pub summary: String,
    pub as_of: String,
    /// Lens pages only: the page kind, section count and up to three map names.
    pub lens_kind: Option<crate::knowledge::lens_page::LensKind>,
    pub sections: usize,
    pub map_names: Vec<String>,
}

/// The Lens index shows at most this many pages.
pub(in crate::commands) const LENS_INDEX_LINES: usize = 60;
/// Pointers to pages anchored to named World nodes, then lexical matches.
const LENS_POINTERS: usize = 4;

pub(in crate::commands) struct HostMemoryContext {
    pub pin: crate::knowledge::call_read::CallReadPin,
    pub world_kinds: serde_json::Value,
    pub journal_context: serde_json::Value,
    pub revision: String,
    pub principles: Vec<crate::knowledge::Principle>,
    pub principle_receipts: Vec<crate::domain::LensReceipt>,
    pub principles_block: String,
    pub charter: Option<String>,
    pub charter_read_ref: Option<String>,
    /// Exact body admitted into this turn's prompt. Not a tool delivery.
    pub(in crate::commands) charter_delivery:
        Option<crate::commands::tool_executor::StagedKnowledgeRead>,
    pub entries: Vec<HostMemoryEntry>,
    pub relevant: Vec<crate::agent_harness::RelevantMemoryPointer>,
    pub lens_shown: usize,
    pub lens_total: usize,
    pub world_shown: usize,
    pub world_total: usize,
    /// What an as-of cutoff left out of this context.
    pub left_out: super::as_of::LeftOut,
    /// This turn's context carries a shared item accepted despite a scan
    /// finding (a principle, the perspective, a catalog entry or a pointer).
    pub shared_pauses: bool,
}

pub(super) fn lens_catalog_preview(markdown: &str) -> String {
    let text = pulldown_cmark::Parser::new(markdown)
        .filter_map(|event| match event {
            pulldown_cmark::Event::Text(text) => Some(text.into_string()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join(" ");
    crate::util::shorten(&text.split_whitespace().collect::<Vec<_>>().join(" "), 180)
}

/// `set_aside` lists principle and method ids the user set aside for this
/// chat ("Not this time"); they are left out of the catalog, the relevant
/// methods and the principles block.
/// Under an as-of `cutoff`, methods and the perspective appear only when
/// their current version was written by then, and relevant notes only when
/// recorded by then; principles stay as they are today.
pub(in crate::commands) fn host_memory_context_for_turn(
    state: &AppState,
    loupist_id: &str,
    message: &str,
    use_memory: bool,
    set_aside: &[String],
    cutoff: Option<super::as_of::Cutoff>,
) -> Result<Option<HostMemoryContext>, CommandError> {
    if !use_memory {
        return Ok(None);
    }
    let mut context = host_memory_context_excluding(state, loupist_id, message, set_aside, cutoff)?;
    if let Some(cutoff) = cutoff {
        as_of_context(state, loupist_id, &mut context, cutoff)?;
    }
    let extension = with_loupist_knowledge(state, loupist_id, |tx, _| {
        crate::knowledge::visible_extension(tx, loupist_id, cutoff.map(|c| c.end_ms()))
    })?;
    context.world_kinds = crate::knowledge::world_kinds_block(&extension);
    let (journal, left) =
        super::working_notes::journal_context_for_turn(state, loupist_id, cutoff)?;
    context.journal_context = journal;
    context.left_out.merge(left);
    Ok(Some(context))
}

/// Leaves out of the automatic context what the Loupist learned after the cutoff.
fn as_of_context(
    state: &AppState,
    loupist_id: &str,
    context: &mut HostMemoryContext,
    cutoff: super::as_of::Cutoff,
) -> Result<(), CommandError> {
    let mut left = super::as_of::LeftOut::default();
    let mut later_lenses = std::collections::BTreeSet::new();
    for entry in context.entries.iter().filter(|entry| entry.kind == "lens") {
        if !super::as_of::lens_known(state, loupist_id, &entry.id, cutoff)? {
            later_lenses.insert(entry.id.clone());
        }
    }
    context
        .entries
        .retain(|entry| !later_lenses.contains(&entry.id));
    if let Some(record_id) = context
        .charter_delivery
        .as_ref()
        .map(|staged| staged.record_id.clone())
        .or_else(|| {
            context.charter.as_deref().and_then(|charter| {
                serde_json::from_str::<serde_json::Value>(charter)
                    .ok()?
                    .get("recordId")?
                    .as_str()
                    .map(str::to_owned)
            })
        })
    {
        if !super::as_of::lens_known(state, loupist_id, &record_id, cutoff)? {
            context.charter = None;
            context.charter_read_ref = None;
            context.charter_delivery = None;
            later_lenses.insert(record_id);
        }
    }
    let mut kept = Vec::new();
    for mut pointer in std::mem::take(&mut context.relevant) {
        // A pointer to a later note names what was learned after the cutoff.
        super::as_of::later_notes_known(&mut pointer.later_notes, cutoff);
        let record_id = pointer.read_args["recordId"].as_str().unwrap_or_default();
        let note_id = pointer.read_args["noteId"].as_str().unwrap_or_default();
        if later_lenses.contains(record_id) {
            continue;
        }
        if !record_id.is_empty() && !super::as_of::lens_known(state, loupist_id, record_id, cutoff)?
        {
            later_lenses.insert(record_id.to_owned());
            continue;
        }
        if !note_id.is_empty() {
            let note = read_working_context(state, loupist_id, note_id)?;
            if !cutoff.recorded(note.recorded_at_ms) {
                left.notes.insert(note_id.to_owned());
                continue;
            }
        }
        kept.push(pointer);
    }
    context.relevant = kept;
    context.lens_shown = context
        .entries
        .iter()
        .filter(|entry| entry.kind == "lens")
        .count();
    context.lens_total = context.lens_total.saturating_sub(later_lenses.len());
    left.methods.extend(later_lenses);
    context.left_out.merge(left);
    Ok(())
}

/// Tests read the whole context without a chat's set-aside list.
#[cfg(test)]
pub(in crate::commands) fn host_memory_context(
    state: &AppState,
    loupist_id: &str,
    message: &str,
) -> Result<HostMemoryContext, CommandError> {
    host_memory_context_excluding(state, loupist_id, message, &[], None)
}

fn host_memory_context_excluding(
    state: &AppState,
    loupist_id: &str,
    message: &str,
    set_aside: &[String],
    cutoff: Option<super::as_of::Cutoff>,
) -> Result<HostMemoryContext, CommandError> {
    admit(state, loupist_id)?;
    let (pin, controls) = with_loupist_knowledge(state, loupist_id, |tx, _| {
        Ok((
            crate::knowledge::call_read::CallReadPin::acquire(tx, loupist_id, cutoff.map(|d| d.0))?,
            crate::knowledge::memory_controls::load(tx, loupist_id)?,
        ))
    })?;
    let mut excluded = set_aside.to_vec();
    excluded.extend(controls.paused.iter().cloned());
    let set_aside = &excluded;
    let followed = state
        .store
        .map_context(loupist_id)
        .map_err(crate::commands::map_store)?;
    let (modules, perspective, mut entries, anchored) =
        with_loupist_knowledge(state, loupist_id, |tx, blobs| {
            let write = crate::knowledge::KnowledgeWrite::bind(tx, blobs);
            let modules = write.list_records(loupist_id)?;
            let mut entries = Vec::new();
            for module in &modules {
                if module.kind != RecordKind::World {
                    continue;
                }
                let revision = module
                    .revision_id
                    .as_deref()
                    .map(|id| {
                        crate::knowledge::world_changes::head_revision(tx, &module.record_id, id)
                    })
                    .transpose()?;
                entries.push(HostMemoryEntry {
                    id: module.record_id.clone(),
                    title: module.title.clone(),
                    kind: module.kind.as_str().to_string(),
                    summary: module.title.clone(),
                    as_of: revision
                        .map(|revision| recorded_at_rfc3339(revision.at_ms))
                        .unwrap_or_default(),
                    lens_kind: None,
                    sections: 0,
                    map_names: Vec::new(),
                });
            }
            // Reserve the first 20 index lines for methods. Within that group
            // and the remaining pages, followed names precede recency.
            // The index excludes principles (their own block) and the
            // perspective (delivered whole).
            let followed_nodes = followed_node_ids(&write, loupist_id, &followed)?;
            let mut pages = write.lens_index(loupist_id)?;
            pages.retain(|page| {
                !set_aside.contains(&page.record_id)
                    && !matches!(
                        page.kind,
                        crate::knowledge::lens_page::LensKind::Principle
                            | crate::knowledge::lens_page::LensKind::Perspective
                    )
            });
            pages.sort_by(|a, b| {
                let followed_a = a.node_ids.iter().any(|id| followed_nodes.contains(id));
                let followed_b = b.node_ids.iter().any(|id| followed_nodes.contains(id));
                followed_b
                    .cmp(&followed_a)
                    .then(b.updated_at_ms.cmp(&a.updated_at_ms))
                    .then(a.record_id.cmp(&b.record_id))
            });
            let methods: std::collections::BTreeSet<_> = pages
                .iter()
                .filter(|page| page.kind == crate::knowledge::lens_page::LensKind::Method)
                .take(20)
                .map(|page| page.record_id.clone())
                .collect();
            pages.sort_by_key(|page| !methods.contains(&page.record_id));
            let anchored = anchored_pages(&write, loupist_id, message, &pages)?;
            for (position, page) in pages.into_iter().enumerate() {
                let summary = if page.kind == crate::knowledge::lens_page::LensKind::Method {
                    if page.summary.trim().is_empty() && position < LENS_INDEX_LINES {
                        write
                            .read_page(loupist_id, &page.record_id)?
                            .body
                            .sections()
                            .iter()
                            .find(|section| section.key.as_str() == "use-when")
                            .map(|section| {
                                section
                                    .markdown
                                    .split_whitespace()
                                    .collect::<Vec<_>>()
                                    .join(" ")
                                    .chars()
                                    .take(160)
                                    .collect()
                            })
                            .unwrap_or_default()
                    } else {
                        page.summary.clone()
                    }
                } else {
                    page.summary.chars().take(120).collect()
                };
                entries.push(HostMemoryEntry {
                    id: page.record_id.clone(),
                    title: page.title.clone(),
                    kind: "lens".into(),
                    summary,
                    as_of: recorded_at_rfc3339(page.updated_at_ms),
                    lens_kind: Some(page.kind),
                    sections: page.section_count,
                    map_names: page.map_names.clone(),
                });
            }
            Ok((
                modules,
                write.active_perspective(loupist_id)?,
                entries,
                anchored,
            ))
        })?;
    let mut lines = modules
        .iter()
        .filter_map(|module| {
            module
                .revision_id
                .as_ref()
                .map(|revision| format!("{} {}", module.record_id, revision))
        })
        .collect::<Vec<_>>();
    lines.sort();
    let revision = if lines.is_empty() {
        "none".to_string()
    } else {
        crate::util::sha256(lines.join("\n").as_bytes())
    };
    let perspective = perspective.filter(|id| !set_aside.contains(id));
    let relevant = relevant_memory(state, loupist_id, message, &entries, &anchored)?;
    let lens_total = entries.iter().filter(|entry| entry.kind == "lens").count();
    let mut kept = entries
        .iter()
        .filter(|entry| entry.kind == "lens")
        .take(LENS_INDEX_LINES)
        .cloned()
        .collect::<Vec<_>>();
    let world_total = entries.iter().filter(|entry| entry.kind == "world").count();
    let mut worlds = entries
        .iter()
        .filter(|entry| entry.kind == "world")
        .cloned()
        .collect::<Vec<_>>();
    worlds.sort_by(|left, right| right.as_of.cmp(&left.as_of).then(left.id.cmp(&right.id)));
    worlds.truncate(24);
    let world_shown = worlds.len();
    let lens_shown = kept.len();
    kept.extend(worlds);
    entries = kept;
    let (charter, charter_read_ref, charter_delivery) = if let Some(record_id) = perspective {
        let prepared = host_prepare_read(
            state,
            loupist_id,
            &HostReadRequest {
                as_of: None,
                scope: "lens".into(),
                record_id,
                revision_id: None,
                span_id: None,
                search: String::new(),
                center_claim_id: None,
                center_node_id: None,
                kinds: Vec::new(),
                relations: Vec::new(),
                binding_roles: Vec::new(),
                statuses: Vec::new(),
                node_limit: None,
                edge_limit: None,
                byte_limit: None,
                lens_status: "considered".into(),
            },
        );
        match prepared {
            Ok((document, staged)) if document.len() <= 32 * 1024 => {
                (Some(document), Some(staged.read_ref.clone()), Some(staged))
            }
            Ok((_, staged)) => {
                // Never claim a full read when only an automatic preview fits the prompt.
                (Some(serde_json::json!({
                    "readRequired": true, "recordId": staged.record_id,
                    "revisionId": staged.revision_id, "title": staged.title,
                    "notice": "The perspective exceeds the automatic context budget. Call lens_read before applying or revising it; no read permission was issued."
                }).to_string()), None, None)
            }
            Err(error) => return Err(error),
        }
    } else {
        (None, None, None)
    };
    let mut all_principles = with_loupist_knowledge(state, loupist_id, |tx, _| {
        crate::knowledge::principles::principle_list(tx, loupist_id, false)
    })?;
    all_principles.retain(|principle| !set_aside.contains(&principle.record_id));
    let (principles_block, principles) =
        crate::knowledge::principles::principles_context(&all_principles);
    // Text from shared packs arrives inside its own delimiters. This per-turn
    // context pauses commands only for an item accepted despite a scan finding.
    let shared = crate::sharing::delivery::Shared::load(state, loupist_id);
    let (principles_block, mut shared_pauses) =
        shared.wrap_principles(principles_block, &principles);
    let charter_record = charter
        .as_ref()
        .and(charter_delivery.as_ref())
        .map(|staged| staged.record_id.clone());
    let charter = charter.map(|body| {
        let (body, pauses) = shared.wrap_charter(charter_record.as_deref(), body);
        shared_pauses |= pauses;
        body
    });
    for entry in entries.iter_mut().filter(|entry| entry.kind == "lens") {
        if let Some(title) = shared.wrap_lens_field(&entry.id, "title", &entry.title) {
            entry.title = title;
            shared_pauses |= shared.flagged(&entry.id);
        }
        if let Some(summary) = shared.wrap_lens_field(&entry.id, "summary", &entry.summary) {
            entry.summary = summary;
        }
    }
    let mut relevant = relevant;
    for pointer in &mut relevant {
        let Some(record_id) = pointer.read_args["recordId"].as_str().map(str::to_owned) else {
            continue;
        };
        if let Some(title) = shared.wrap_lens_field(&record_id, "title", &pointer.title) {
            pointer.title = title;
            shared_pauses |= shared.flagged(&record_id);
        }
        if let Some(snippet) = shared.wrap_lens_field(&record_id, "snippet", &pointer.snippet) {
            pointer.snippet = snippet;
        }
    }
    let revision = crate::util::sha256(format!("{revision}\n{principles_block}").as_bytes());
    let principle_receipts = with_loupist_knowledge(state, loupist_id, |tx, blobs| {
        let write = crate::knowledge::KnowledgeWrite::bind(tx, blobs);
        principles
            .iter()
            .map(|p| {
                Ok(crate::domain::LensReceipt {
                    record_id: p.record_id.clone(),
                    revision_id: p.revision_id.clone(),
                    revision_digest: write
                        .get_revision(loupist_id, &p.revision_id)?
                        .revision_digest,
                    kind: "principle".into(),
                    title: p.title.clone().unwrap_or_else(|| p.statement.clone()),
                    delivery: "context".into(),
                })
            })
            .collect::<Result<Vec<_>, KnowledgeError>>()
    })?;
    Ok(HostMemoryContext {
        pin,
        world_kinds: serde_json::Value::Null,
        journal_context: serde_json::Value::Null,
        principle_receipts,
        principles,
        principles_block,
        revision,
        charter,
        charter_read_ref,
        charter_delivery,
        entries,
        relevant,
        lens_shown,
        lens_total,
        world_shown,
        world_total,
        left_out: super::as_of::LeftOut::default(),
        shared_pauses,
    })
}

/// World node ids of what the user follows, through the World's names and symbols.
fn followed_node_ids(
    write: &crate::knowledge::KnowledgeWrite<'_>,
    loupist_id: &str,
    followed: &crate::store::user_context::MapContext,
) -> Result<std::collections::BTreeSet<String>, KnowledgeError> {
    let items = &followed.watchlist;
    if items.is_empty() {
        return Ok(Default::default());
    }
    let nodes = write.owned_world_nodes(loupist_id)?;
    Ok(crate::knowledge::match_items(items, &nodes).0)
}

/// Pages anchored to World nodes whose name or alias the request names.
fn anchored_pages(
    write: &crate::knowledge::KnowledgeWrite<'_>,
    loupist_id: &str,
    message: &str,
    pages: &[crate::knowledge::IndexEntry],
) -> Result<Vec<String>, KnowledgeError> {
    let folded = format!(" {} ", crate::knowledge::fold_lens_title(message));
    if folded.trim().is_empty() || pages.iter().all(|page| page.node_ids.is_empty()) {
        return Ok(Vec::new());
    }
    let Some(world) = write
        .list_records(loupist_id)?
        .into_iter()
        .find(|module| module.kind == RecordKind::World)
    else {
        return Ok(Vec::new());
    };
    if world.revision_id.is_none() {
        return Ok(Vec::new());
    }
    let nodes = crate::knowledge::world_store::nodes(
        write.transaction(),
        &world.record_id,
        pages
            .iter()
            .flat_map(|page| page.node_ids.iter().map(String::as_str)),
    )?;
    let named: std::collections::BTreeSet<&str> = nodes
        .values()
        .filter(|node| {
            crate::knowledge::identity::spellings(node).any(|name| {
                let name = crate::knowledge::fold_lens_title(name);
                name.chars().count() >= 2 && folded.contains(&format!(" {name} "))
            })
        })
        .map(|node| node.id.as_str())
        .collect();
    Ok(pages
        .iter()
        .filter(|page| page.node_ids.iter().any(|id| named.contains(id.as_str())))
        .map(|page| page.record_id.clone())
        .take(LENS_POINTERS)
        .collect())
}

// Automatic term selection keeps a conservative 200-byte budget. Drop
// tokens longer than 32 bytes so one hash cannot fill that budget.
fn memory_query_terms(message: &str) -> Vec<String> {
    const STOP: &[&str] = &[
        "a",
        "an",
        "and",
        "are",
        "as",
        "at",
        "be",
        "been",
        "but",
        "by",
        "can",
        "could",
        "did",
        "do",
        "does",
        "for",
        "from",
        "had",
        "has",
        "have",
        "how",
        "i",
        "if",
        "in",
        "is",
        "it",
        "its",
        "me",
        "my",
        "of",
        "on",
        "or",
        "our",
        "should",
        "so",
        "that",
        "the",
        "their",
        "them",
        "there",
        "these",
        "they",
        "this",
        "to",
        "us",
        "was",
        "we",
        "were",
        "what",
        "when",
        "which",
        "who",
        "why",
        "will",
        "with",
        "would",
        "you",
        "your",
        "please",
        "about",
        "using",
        "use",
        "apply",
        "check",
        "explain",
        "analyze",
        "analyse",
        "tell",
        "compare",
        "remember",
        "previous",
        "earlier",
        "saved",
        "message",
        "question",
        "method",
        "note",
        "notes",
        "following",
        "consider",
        "analysis",
        "관련",
        "대한",
        "분석해줘",
        "알려줘",
        "그리고",
        "해주세요",
    ];
    let tokens = memory_tokens(message);
    let mut selected: Vec<(usize, String)> = Vec::new();
    let mut seen = std::collections::BTreeSet::<String>::new();
    let mut bytes = 0usize;
    let keep = |term: &str| term.chars().count() >= 2 && term.len() <= 32 && !STOP.contains(&term);
    if let Some(clause_at) = final_clause_start(message) {
        for (offset, _, term) in tokens.iter().filter(|(offset, _, _)| *offset >= clause_at) {
            if keep(term) {
                take_memory_term(&mut selected, &mut seen, &mut bytes, *offset, term);
            }
        }
    }
    let mut counts = std::collections::BTreeMap::<String, (usize, usize, usize)>::new();
    for (offset, index, term) in &tokens {
        if keep(term) {
            counts.entry(term.clone()).or_insert((0, *index, *offset)).0 += 1;
        }
    }
    let mut terms: Vec<_> = counts.into_iter().collect();
    // Unique, longer terms are usually more distinctive than repeated preamble.
    // Cap length's influence so a pasted URL cannot outrank a shorter subject.
    terms.sort_by(|(a, (ac, ai, _)), (b, (bc, bi, _))| {
        ac.cmp(bc)
            .then_with(|| b.chars().count().min(12).cmp(&a.chars().count().min(12)))
            .then_with(|| ai.cmp(bi))
    });
    for (term, (_, _, offset)) in terms {
        take_memory_term(&mut selected, &mut seen, &mut bytes, offset, &term);
    }
    // Retain phrase order for the search engine's audited financial aliases.
    selected.sort_by_key(|(offset, _)| *offset);
    selected.into_iter().map(|(_, term)| term).collect()
}

fn memory_tokens(message: &str) -> Vec<(usize, usize, String)> {
    let mut tokens = Vec::new();
    let mut start = None;
    let mut index = 0usize;
    for (offset, ch) in message.char_indices() {
        if ch.is_alphanumeric() {
            if start.is_none() {
                start = Some(offset);
            }
            continue;
        }
        if let Some(from) = start.take() {
            tokens.push((from, index, message[from..offset].to_lowercase()));
            index += 1;
        }
    }
    if let Some(from) = start {
        tokens.push((from, index, message[from..].to_lowercase()));
    }
    tokens
}

/// Byte offset of the final clause, only when an earlier clause contains text.
fn final_clause_start(message: &str) -> Option<usize> {
    let mut previous = None;
    let mut last = None;
    for (offset, ch) in message.char_indices() {
        if matches!(ch, '.' | '?' | '!' | '\n' | '。' | '？') {
            previous = last;
            last = Some(offset + ch.len_utf8());
        }
    }
    let end = last?;
    let start = if message[end..].trim().is_empty() {
        previous?
    } else {
        end
    };
    message[..start]
        .chars()
        .any(|ch| ch.is_alphanumeric())
        .then_some(start)
}

fn take_memory_term(
    selected: &mut Vec<(usize, String)>,
    seen: &mut std::collections::BTreeSet<String>,
    bytes: &mut usize,
    offset: usize,
    term: &str,
) {
    if selected.len() >= 16 || seen.contains(term) {
        return;
    }
    let size = term.len() + usize::from(*bytes > 0);
    if *bytes + size > 200 {
        return;
    }
    *bytes += size;
    seen.insert(term.to_string());
    selected.push((offset, term.to_string()));
}

fn memory_term_matches(text: &str, term: &str) -> bool {
    text.match_indices(term).any(|(offset, _)| {
        !term.is_ascii()
            || (!text[..offset]
                .chars()
                .next_back()
                .is_some_and(|ch| ch.is_alphanumeric())
                && !text[offset + term.len()..]
                    .chars()
                    .next()
                    .is_some_and(|ch| ch.is_alphanumeric()))
    })
}

fn memory_snippet(text: &str, terms: &[String]) -> String {
    let line = text
        .lines()
        .max_by_key(|line| {
            let lower = line.to_lowercase();
            terms
                .iter()
                .filter(|term| memory_term_matches(&lower, term))
                .count()
        })
        .unwrap_or(text);
    lens_catalog_preview(line)
}

fn relevant_memory(
    state: &AppState,
    loupist_id: &str,
    message: &str,
    entries: &[HostMemoryEntry],
    anchored: &[String],
) -> Result<Vec<crate::agent_harness::RelevantMemoryPointer>, CommandError> {
    use crate::agent_harness::RelevantMemoryPointer;
    let terms = memory_query_terms(message);
    let mut relevant = Vec::new();
    let pointer = |entry: &HostMemoryEntry, snippet: String, revision: serde_json::Value| {
        RelevantMemoryPointer {
            later_notes: Vec::new(),
            kind: "Lens".into(),
            title: entry.title.clone(),
            as_of: entry.as_of.clone(),
            snippet,
            tool: "lens_read".into(),
            read_args: serde_json::json!({"recordId": entry.id, "revisionId": revision}),
        }
    };
    for id in anchored {
        if let Some(entry) = entries.iter().find(|entry| &entry.id == id) {
            relevant.push(pointer(
                entry,
                lens_catalog_preview(&entry.summary),
                serde_json::Value::Null,
            ));
        }
    }
    if terms.is_empty() {
        return Ok(relevant);
    }
    let query = terms.join(" ");
    let hits = host_search(state, loupist_id, &query, "lens")?;
    let groups = crate::knowledge::query_group_count(&query);
    for hit in hits.as_array().into_iter().flatten() {
        if relevant.len() >= LENS_POINTERS {
            break;
        }
        let Some(id) = hit["recordId"].as_str() else {
            continue;
        };
        // The untruncated index already excludes archived and paused pages.
        let Some(entry) = entries
            .iter()
            .find(|entry| entry.kind == "lens" && entry.id == id)
        else {
            continue;
        };
        let matched = hit["matched_terms"].as_array().map_or(0, Vec::len);
        // A whole financial concept can be one alias group (e.g. cash flow),
        // so a page that matches every group of the request also counts. A
        // title-only row is too weak alone. The rank-fused score says where a
        // page ranks, not how much of the request it matched, so it is not read.
        let strong_match = matched >= terms.len().min(2)
            || (matched > 0 && matched == groups && hit["coverage"] != "metadata_only");
        if !strong_match
            || relevant
                .iter()
                .any(|pointer: &RelevantMemoryPointer| pointer.read_args["recordId"] == id)
        {
            continue;
        }
        relevant.push(pointer(
            entry,
            memory_snippet(hit["snippet"].as_str().unwrap_or(&entry.summary), &terms),
            hit["revisionId"].clone(),
        ));
    }
    // Working notes only. Journals and legacy rows are not in this page, so
    // they cannot take one of the three note slots. Require overlap again
    // before promoting a note into the turn's small discovery list.
    let page = with_loupist_knowledge(state, loupist_id, |tx, blobs| {
        crate::knowledge::KnowledgeWrite::bind(tx, blobs).search_working_notes(
            loupist_id,
            &terms.join(" "),
            Some(20),
        )
    })?;
    let mut notes = Vec::new();
    for hit in &page.hits {
        if hit.journal_id.is_some() {
            continue;
        }
        let id = hit.research_id.as_str();
        // Point lookup supplies the date and full text. It does not stage a delivery.
        let Ok(note) = read_working_context(state, loupist_id, id) else {
            continue;
        };
        let title = note.title.to_lowercase();
        let body = note.markdown.to_lowercase();
        let overlap = terms
            .iter()
            .filter(|term| memory_term_matches(&title, term) || memory_term_matches(&body, term))
            .count();
        if overlap < terms.len().min(2) {
            continue;
        }
        let score = overlap
            + terms
                .iter()
                .filter(|term| memory_term_matches(&title, term))
                .count();
        notes.push((
            score,
            note.recorded_at_ms,
            RelevantMemoryPointer {
                later_notes: note.later_notes,
                kind: "WorkingNote".into(),
                title: note.title,
                as_of: recorded_at_rfc3339(note.recorded_at_ms),
                snippet: memory_snippet(&note.markdown, &terms),
                tool: "conversation_memory".into(),
                read_args: serde_json::json!({"action": "read", "noteId": id}),
            },
        ));
    }
    notes.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| a.2.title.cmp(&b.2.title))
    });
    relevant.extend(notes.into_iter().take(3).map(|(_, _, pointer)| pointer));
    Ok(relevant)
}

pub(in crate::commands) fn host_module_count(state: &AppState, loupist_id: &str) -> usize {
    if admit(state, loupist_id).is_err() {
        return 0;
    }
    with_loupist_knowledge(state, loupist_id, |tx, blobs| {
        crate::knowledge::KnowledgeWrite::bind(tx, blobs)
            .list_records(loupist_id)
            .map(|modules| modules.len())
    })
    .unwrap_or(0)
}

pub(in crate::commands) fn host_search(
    state: &AppState,
    loupist_id: &str,
    query: &str,
    scope: &str,
) -> Result<serde_json::Value, CommandError> {
    host_search_with_options(
        state,
        loupist_id,
        query,
        scope,
        &crate::knowledge::SearchOptions {
            include_metadata: true,
            semantic_model: state.graph.semantic_model(),
            ..crate::knowledge::SearchOptions::default()
        },
    )
}

#[derive(Clone)]
pub(in crate::commands) struct SearchAdmission {
    pub pin: crate::knowledge::call_read::CallReadPin,
    pending: std::sync::Arc<std::collections::BTreeSet<String>>,
    research: std::sync::Arc<Vec<Value>>,
}

pub(in crate::commands) fn search_admission(
    state: &AppState,
    owner: &str,
    cutoff: Option<chrono::NaiveDate>,
    query: &str,
    scope: &str,
) -> Result<SearchAdmission, CommandError> {
    read_loupist_knowledge(state, owner, |tx, blobs| {
        let pin = crate::knowledge::call_read::CallReadPin::acquire(tx, owner, cutoff)?;
        let write = KnowledgeWrite::bind(tx, blobs);
        let pending = if scope == "source" || scope == "all" {
            write.sources_awaiting_world(owner)?
        } else {
            Default::default()
        };
        let mut research = Vec::new();
        if scope == "all" || scope == "research" {
            let page = write.research_history(
                owner,
                if query == "*" { "" } else { query },
                None,
                Some(20),
            )?;
            for hit in page.hits {
                research.push(serde_json::json!({
                "scope": "research",
                "journalId": hit.journal_id,
                "researchId": hit.research_id,
                "recordedAtMs": hit.recorded_at_ms,
                "laterNotes": hit.later_notes,
                "title": crate::util::shorten(hit.conclusion.lines().next().unwrap_or("Saved work"), 160),
                "snippet": crate::util::shorten(&hit.conclusion, 500),
                "coverage": "snippet",
            }));
            }
        }
        Ok(SearchAdmission {
            pin,
            pending: pending.into(),
            research: research.into(),
        })
    })
}

pub(in crate::commands) fn host_search_at(
    state: &AppState,
    owner: &str,
    query: &str,
    scope: &str,
    options: &crate::knowledge::SearchOptions,
    pin: &SearchAdmission,
) -> Result<Value, CommandError> {
    search_with_options(state, owner, query, scope, options, false, Some(pin))
}

pub(in crate::commands) fn host_search_with_options(
    state: &AppState,
    loupist_id: &str,
    query: &str,
    scope: &str,
    options: &crate::knowledge::SearchOptions,
) -> Result<serde_json::Value, CommandError> {
    search_with_options(state, loupist_id, query, scope, options, false, None)
}

/// The live graph index represents today's partition. Rank a World with
/// entity corrections against its dated partition before selecting results.
pub(in crate::commands) fn dated_entity_graph_search(
    state: &AppState,
    owner: &str,
    world: &str,
    revision: &str,
    search: &str,
    cutoff: super::as_of::Cutoff,
) -> Result<Option<Value>, CommandError> {
    super::read_loupist_knowledge(state, owner, |tx, blobs| {
        if !crate::knowledge::world_store::known::has_entity_actions(tx, owner, world)? {
            return Ok(None);
        }
        let write = crate::knowledge::KnowledgeWrite::bind(tx, blobs);
        let query = WorldGraphQuery {
            loupist_id: owner.into(),
            record_id: world.into(),
            revision_id: revision.into(),
            search: search.trim_matches('*').into(),
            center_node_id: None,
            center_claim_id: None,
            kinds: vec![],
            relations: vec![],
            binding_roles: vec![],
            statuses: vec![],
            publication_times: vec![],
            as_of: Some(cutoff.0.to_string()),
            cursor: None,
            node_limit: None,
            edge_limit: None,
            byte_limit: None,
        };
        Ok(Some(serde_json::to_value(write.query_world(query)?)?))
    })
}

pub(super) fn renderer_lens_search(
    state: &AppState,
    loupist_id: &str,
    query: &str,
) -> Result<serde_json::Value, CommandError> {
    search_with_options(
        state,
        loupist_id,
        query,
        "lens",
        &crate::knowledge::SearchOptions {
            include_metadata: true,
            semantic_model: state.graph.semantic_model(),
            ..crate::knowledge::SearchOptions::default()
        },
        true,
        None,
    )
}

fn search_with_options(
    state: &AppState,
    loupist_id: &str,
    query: &str,
    scope: &str,
    options: &crate::knowledge::SearchOptions,
    include_paused: bool,
    selected: Option<&SearchAdmission>,
) -> Result<serde_json::Value, CommandError> {
    admit(state, loupist_id)?;
    let query = query.trim();
    if query.chars().count() > crate::knowledge::RESEARCH_QUERY_MAX_CHARS {
        return Err(CommandError::invalid("knowledge query is too long"));
    }
    if !matches!(scope, "all" | "source" | "lens" | "world" | "research") {
        return Err(CommandError::invalid("unknown search scope"));
    }
    // Ranking runs outside the database transaction. A reconnected copy may
    // reuse all the old record and revision ids while carrying different text.
    let binding = if state.store.is_folder_catalog() {
        let _lease = state
            .store
            .lock_loupist_read(loupist_id)
            .map_err(map_knowledge_store)?;
        Some(state.store.folder_generation(loupist_id))
    } else {
        None
    };
    let structured_filters = !options.companies.is_empty()
        || !options.periods.is_empty()
        || !options.source_types.is_empty();
    let browse =
        (query.is_empty() || query == "*") && !structured_filters && options.record_ids.is_empty();
    let acquired;
    let admission = if let Some(pin) = selected {
        pin
    } else {
        acquired = search_admission(state, loupist_id, None, query, scope)?;
        &acquired
    };
    let pin = &admission.pin;
    let excluded = read_loupist_knowledge(state, loupist_id, |tx, _| {
        pin.validate(tx, loupist_id, pin.cutoff)?;
        let mut ids = super::removed_pack_sources(tx, loupist_id)?;
        let controls = crate::knowledge::memory_controls::load(tx, loupist_id)?;
        ids.extend(controls.removed);
        if !include_paused {
            ids.extend(controls.paused);
        }
        Ok(ids)
    })?;
    let mut hits = if browse {
        browse_at(state, loupist_id, scope, pin, &excluded)?
            .as_array()
            .cloned()
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    if scope != "research" && !browse {
        let (prepared, cache_key, current) =
            read_loupist_knowledge(state, loupist_id, |tx, blobs| {
                let write = crate::knowledge::KnowledgeWrite::bind(tx, blobs);
                let mut prepared = write.prepare_search_at(
                    loupist_id,
                    scope,
                    if query.is_empty() { "*" } else { query },
                    crate::knowledge::SEARCH_WINDOW_LIMIT,
                    options,
                    pin,
                )?;
                prepared.exclude(&excluded);
                // The private cache is scoped to both this Loupist and its actual folder.
                // Registering a copied folder cannot alias another library's entries.
                let cache_key = crate::util::sha256(
                    format!("{}\n{loupist_id}", blobs.root().display()).as_bytes(),
                );
                Ok((
                    prepared,
                    cache_key,
                    write.visible_search_revisions(loupist_id)?,
                ))
            })?;
        let cache_path = state
            .artifacts
            .app_data_dir
            .join("search-embeddings")
            .join(format!("{cache_key}.sqlite3"));
        let mut ranked = prepared.rank(Some(&cache_path));
        admit(state, loupist_id)?;
        let world_hits = read_loupist_knowledge(state, loupist_id, |tx, _| {
            pin.validate(tx, loupist_id, pin.cutoff)?;
            let mut objects =
                std::collections::BTreeMap::<&str, std::collections::BTreeSet<&str>>::new();
            for document in ranked
                .documents
                .iter()
                .filter(|document| document.kind == "world")
            {
                objects
                    .entry(document.revision_id.as_str())
                    .or_default()
                    .insert(document.object_id.as_str());
            }
            // Each hit's claim of its World revision, and its ending.
            let mut world_hits = std::collections::BTreeMap::new();
            for (revision_id, object_ids) in objects {
                world_hits.insert(
                    revision_id.to_owned(),
                    crate::knowledge::world_changes::pinned_hit_claims(
                        tx,
                        loupist_id,
                        pin.world
                            .as_ref()
                            .ok_or(crate::knowledge::world_store::EXPIRED)?,
                        revision_id,
                        &object_ids,
                    )?,
                );
            }
            Ok(world_hits)
        })?;
        ranked.prune_cache(&current);
        for document in ranked.documents {
            let mut hit = serde_json::json!({
                "scope": document.kind,
                "recordId": document.record_id,
                "revisionId": document.revision_id,
                "spanId": document.span_id,
                "objectId": document.object_id,
                "title": document.title,
                "coverage": document.coverage,
                "snippet": document.snippet,
                "score": document.score,
                "matched_terms": document.matched_terms,
                "retrieval": document.retrieval,
            });
            let hit_claim = world_hits
                .get(&document.revision_id)
                .and_then(|claims| claims.get(&document.object_id));
            if let Some(mark) = hit_claim.and_then(Option::as_ref) {
                hit["ended"] = serde_json::json!(true);
                hit["end"] = mark["end"].clone();
            }
            // A Source still in the World queue: its relationships are not on
            // the Map yet, so an empty World result says nothing about them.
            if document.kind == "source" && admission.pending.contains(&document.record_id) {
                hit["mapPending"] = serde_json::json!(true);
            }
            // Claim identifiers are open tokens, not a reliable type prefix.
            // Bind the discovered object to this exact canonical revision so
            // following its read hint cannot land on an unrelated browse page.
            if hit_claim.is_some() {
                hit["readArgs"] = serde_json::json!({
                    "scope": "world",
                    "recordId": document.record_id,
                    "revisionId": document.revision_id,
                    "centerClaimId": document.object_id,
                });
            }
            hits.push(hit);
        }
    }
    if (scope == "all" || scope == "research")
        && !structured_filters
        && options.record_ids.is_empty()
    {
        hits.extend(admission.research.iter().cloned());
    }
    if !options.record_ids.is_empty() {
        hits.retain(|hit| {
            hit.get("recordId")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|id| options.record_ids.iter().any(|module| module == id))
        });
    }
    read_loupist_knowledge(state, loupist_id, |tx, _| {
        pin.validate_materialized(tx, loupist_id, pin.cutoff)
    })?;
    if binding.is_some_and(|generation| !state.store.is_current_folder(loupist_id, generation)) {
        return Err(CommandError::conflict(
            "Loupist folder changed during search",
        ));
    }
    Ok(serde_json::Value::Array(hits))
}

fn browse_at(
    state: &AppState,
    loupist_id: &str,
    scope: &str,
    pin: &crate::knowledge::call_read::CallReadPin,
    excluded: &std::collections::BTreeSet<String>,
) -> Result<Value, CommandError> {
    read_loupist_knowledge(state, loupist_id, |tx, blobs| {
        let write = crate::knowledge::KnowledgeWrite::bind(tx, blobs);
        let mut hits = Vec::new();
        for mut record in write
            .list_records(loupist_id)?
            .into_iter()
            .filter(|record| scope == "all" || record.kind.as_str() == scope)
        {
            if excluded.contains(&record.record_id) {
                continue;
            }
            let revision = match pin.record(tx, loupist_id, &record.record_id) {
                Ok(revision) => revision,
                Err(KnowledgeError::NotFound) => continue,
                Err(err) => return Err(err),
            };
            if record.kind == RecordKind::Lens && record.revision_id.as_ref() != Some(&revision) {
                record.title = write
                    .read_page_revision(loupist_id, &record.record_id, &revision)?
                    .title;
            }
            record.revision_id = Some(revision);
            if record.kind == RecordKind::Source {
                if let Some(revision_id) = &record.revision_id {
                    let revision = write.get_revision(loupist_id, revision_id)?;
                    let payload: SourceRecordPayload = serde_json::from_value(revision.payload)?;
                    let source = payload.source;
                    for capture in source.captures {
                        for representation in capture.representations {
                            for span in representation.spans {
                                hits.push(serde_json::json!({"scope":"source", "recordId":record.record_id,
                                        "revisionId":revision_id,"objectId":source.source_id,"spanId":span.span_id,
                                        "title":source.title,"coverage":"metadata_only","snippet":source.title}));
                                if hits.len() >= crate::knowledge::SEARCH_WINDOW_LIMIT {
                                    return Ok(serde_json::Value::Array(hits));
                                }
                            }
                        }
                    }
                }
            } else {
                hits.push(serde_json::json!({"scope":record.kind.as_str(), "recordId":record.record_id,
                    "title":record.title,"revisionId":record.revision_id,"coverage":"metadata_only","snippet":record.title}));
            }
            if hits.len() >= crate::knowledge::SEARCH_WINDOW_LIMIT {
                break;
            }
        }
        Ok(serde_json::Value::Array(hits))
    })
}

#[cfg(test)]
pub(in crate::commands) fn host_prepare_journal_read(
    state: &AppState,
    loupist_id: &str,
    journal_id: &str,
) -> Result<(String, crate::commands::tool_executor::StagedKnowledgeRead), CommandError> {
    host_prepare_journal_read_as_of(state, loupist_id, journal_id, None)
        .map(|read| read.expect("no cutoff hides an entry"))
}

/// The exact Journal read; under a cutoff an entry written later is `None`
/// and an outcome observed later is left out (the check reads as pending).
pub(in crate::commands) fn host_prepare_journal_read_as_of(
    state: &AppState,
    loupist_id: &str,
    journal_id: &str,
    cutoff: Option<super::as_of::Cutoff>,
) -> Result<Option<(String, crate::commands::tool_executor::StagedKnowledgeRead)>, CommandError> {
    let record = journal_read(
        state,
        KnowledgeJournalReadRequest {
            loupist_id: loupist_id.to_string(),
            journal_id: journal_id.to_string(),
        },
    )?;
    let record = match cutoff {
        None => record,
        Some(cutoff) => match super::as_of::journal_known(record, cutoff) {
            Some(record) => record,
            None => return Ok(None),
        },
    };
    // Keep the citation preview recognizable, then deliver the complete prediction
    // before a potentially long thesis/rationale consumes the read budget.
    let mut full = format!(
        "Journal: {}\n\nCheck: {}\n\n",
        record.judgment.chars().take(160).collect::<String>(),
        serde_json::to_string(&record.check).map_err(|e| CommandError::internal(e.to_string()))?
    );
    if let Some(outcome) = &record.outcome {
        full.push_str(&format!(
            "Outcome: {}\n\n",
            serde_json::to_string(outcome).map_err(|e| CommandError::internal(e.to_string()))?
        ));
    }
    full.push_str(&format!("{}\n\n{}", record.judgment, record.reasoning));
    let mut text = full.clone();
    let mut end = 8_000.min(text.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text.truncate(end);
    let coverage = if text == full {
        "included_full"
    } else {
        "included_excerpt"
    };
    let digest = crate::util::sha256(text.as_bytes());
    let read_ref = format!("rdg_{}", uuid::Uuid::new_v4().simple());
    let title = record
        .judgment
        .lines()
        .find(|line| !line.trim().is_empty())
        .unwrap_or("Private Journal")
        .chars()
        .take(120)
        .collect();
    Ok(Some((
        text.clone(),
        crate::commands::tool_executor::StagedKnowledgeRead {
            read_ref,
            scope: "research".into(),
            record_id: String::new(),
            span_id: None,
            revision_id: String::new(),
            object_id: record.journal_id.clone(),
            title,
            evidence_origin: None,
            payload: crate::commands::tool_executor::AckedPayload::Journal {
                journal_id: record.journal_id,
                delivered_text: text,
                digest,
                coverage: coverage.into(),
            },
        },
    )))
}

pub(in crate::commands) fn host_prepare_read(
    state: &AppState,
    loupist_id: &str,
    request: &HostReadRequest,
) -> Result<(String, crate::commands::tool_executor::StagedKnowledgeRead), CommandError> {
    admit(state, loupist_id)?;
    with_loupist_knowledge(state, loupist_id, |tx, blobs| {
        let pin = crate::knowledge::call_read::CallReadPin::acquire(tx, loupist_id, request.as_of)?;
        prepare_read_in(&KnowledgeWrite::bind(tx, blobs), loupist_id, request, &pin)
    })
}

impl HostReadRequest {
    /// A fresh Source call has authority for exactly its admitted head. World
    /// and Lens apply their own historical revision checks when reading.
    pub(in crate::commands) fn revision_at<'a>(
        &'a self,
        head: Option<&'a str>,
    ) -> KnowledgeResult<&'a str> {
        let selected = self
            .revision_id
            .as_deref()
            .filter(|id| !id.is_empty())
            .or(head)
            .ok_or(KnowledgeError::NotFound)?;
        if self.scope == "source" && Some(selected) != head {
            return Err(KnowledgeError::NotFound);
        }
        Ok(selected)
    }
}

pub(in crate::commands) fn prepare_read_in(
    write: &KnowledgeWrite<'_>,
    loupist_id: &str,
    request: &HostReadRequest,
    pin: &crate::knowledge::call_read::CallReadPin,
) -> KnowledgeResult<(String, crate::commands::tool_executor::StagedKnowledgeRead)> {
    let read_ref = format!("rdg_{}", uuid::Uuid::new_v4().simple());
    let ((text, revision_id, span_id, object_id, title, payload), evidence_origin) = {
        let tx = write.transaction();
        let module = write.owned_record(loupist_id, &request.record_id)?;
        let head = if request.scope == "source" {
            if request.as_of != pin.cutoff {
                return Err(crate::knowledge::call_read::EXPIRED);
            }
            Some(pin.record(tx, loupist_id, &request.record_id)?)
        } else {
            module.revision_id
        };
        let revision_id = request.revision_at(head.as_deref())?;
        let revision = if module.kind == RecordKind::World {
            let head = crate::knowledge::world_changes::visible_head_revision(
                tx,
                loupist_id,
                &request.record_id,
                revision_id,
                KnowledgeError::Invalid("revision belongs to another record"),
            )?;
            // The evidence origin adapter uses revision metadata for World.
            crate::knowledge::RecordRevision {
                record_id: module.record_id.clone(),
                kind: module.kind,
                revision_id: head.revision_id,
                revision_digest: head.revision_digest,
                created_at_ms: head.at_ms,
                dependencies: Vec::new(),
                payload: Value::Null,
            }
        } else {
            match write.get_revision(loupist_id, revision_id) {
                Err(KnowledgeError::NotFound)
                    if request.scope == "lens" && request.as_of.is_some() =>
                {
                    return Err(crate::knowledge::call_read::EXPIRED)
                }
                result => result?,
            }
        };
        if revision.record_id != request.record_id {
            return Err(KnowledgeError::Invalid(
                "revision belongs to another record",
            ));
        }
        let delivery = match request.scope.as_str() {
            "source"
                if super::removed_pack_sources(tx, loupist_id)?.contains(&request.record_id) =>
            {
                Err(crate::knowledge::KnowledgeError::NotFound)
            }
            "source" => capture_source_read(write, request, &revision),
            "world" => {
                if module.kind != RecordKind::World {
                    return Err(KnowledgeError::Invalid("record is not World"));
                }
                let (text, revision_id, span_id, payload) =
                    capture_world_read(write, loupist_id, request, &revision)?;
                Ok((
                    text,
                    revision_id,
                    span_id,
                    module.record_id,
                    module.title,
                    payload,
                ))
            }
            "lens" => {
                crate::knowledge::memory_controls::require_delivery(
                    tx,
                    loupist_id,
                    &request.record_id,
                )?;
                let (text, revision_id, span_id, payload) =
                    capture_lens_read(write, loupist_id, request, &revision)?;
                Ok((
                    text,
                    revision_id,
                    span_id,
                    module.record_id,
                    module.title,
                    payload,
                ))
            }
            _ => Err(crate::knowledge::KnowledgeError::Invalid(
                "knowledge scope is invalid",
            )),
        }?;
        let world_text = match &delivery.5 {
            crate::commands::tool_executor::AckedPayload::World { view_json, .. } => {
                Some(view_json.as_str())
            }
            _ => None,
        };
        let origin = super::evidence_origin::exact_read(
            write,
            loupist_id,
            &revision,
            delivery.2.as_deref(),
            world_text,
        );
        (delivery, origin)
    };
    Ok((
        text,
        crate::commands::tool_executor::StagedKnowledgeRead {
            read_ref,
            scope: request.scope.clone(),
            record_id: request.record_id.clone(),
            span_id,
            revision_id,
            object_id,
            title,
            payload,
            evidence_origin: Some(evidence_origin),
        },
    ))
}

pub(in crate::commands) fn capture_source_read(
    write: &crate::knowledge::KnowledgeWrite<'_>,
    request: &HostReadRequest,
    revision: &crate::knowledge::RecordRevision,
) -> crate::knowledge::KnowledgeResult<(
    String,
    String,
    Option<String>,
    String,
    String,
    crate::commands::tool_executor::AckedPayload,
)> {
    let span_id = request
        .span_id
        .clone()
        .ok_or(crate::knowledge::KnowledgeError::Invalid(
            "source read needs a span",
        ))?;
    let Some(overlay) = source_overlay(&revision.payload, &span_id) else {
        return Err(crate::knowledge::KnowledgeError::NotFound);
    };
    let (bytes, media_type) =
        write.read_revision_span_bytes(&request.record_id, &span_id, &overlay.selected_digest)?;
    let text = String::from_utf8_lossy(&bytes).into_owned();
    Ok((
        text,
        revision.revision_id.clone(),
        Some(span_id),
        overlay.source_id,
        overlay.title,
        crate::commands::tool_executor::AckedPayload::Source {
            revision_digest: revision.revision_digest.clone(),
            capture_id: overlay.capture_id,
            representation_id: overlay.representation_id,
            bytes: bytes.into(),
            media_type,
            selected_digest: overlay.selected_digest,
            coverage: overlay.coverage,
            attribution: overlay.attribution,
            publication_time: overlay.publication_time,
            provided: overlay.provided.map(Box::new),
        },
    ))
}

struct SourceOverlay {
    source_id: String,
    title: String,
    capture_id: String,
    representation_id: String,
    selected_digest: String,
    coverage: String,
    attribution: String,
    publication_time: Option<crate::knowledge::TimePoint>,
    provided: Option<crate::knowledge::ProvidedOrigin>,
}

/// Who authored the retained material behind one Source span, as its
/// revision records it, for the untrusted-text tier
/// (`tool_executor/returning.rs`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::commands) struct SpanAuthorship {
    pub authorship: crate::knowledge::Authorship,
    /// Saved from a custom connection's result.
    pub custom_connection: bool,
    /// Material the user pasted into a Chat (`SourceClass::UserProvided`).
    /// The user handed it over, but someone else wrote it.
    pub user_provided: bool,
    pub title: String,
    pub origin_locator: Option<String>,
    /// The dataset a saved provider payload names (`/dataset_ref/dataset_id`),
    /// read only for publisher JSON payloads.
    pub dataset_id: Option<String>,
}

impl SpanAuthorship {
    pub(in crate::commands) fn untrusted(&self, state: &AppState, loupist_id: &str) -> bool {
        if self.user_provided {
            return true;
        }
        match self.authorship {
            crate::knowledge::Authorship::User | crate::knowledge::Authorship::Analysis => {
                self.custom_connection
            }
            crate::knowledge::Authorship::ImportedContributor => false, // shared delivery owns this class
            crate::knowledge::Authorship::Publisher | crate::knowledge::Authorship::Tool => {
                self.custom_connection
                    || !self
                        .dataset_id
                        .as_deref()
                        .and_then(|id| {
                            state
                                .store
                                .dataset_current_metadata(loupist_id, id)
                                .ok()
                                .flatten()
                        })
                        .is_some_and(|metadata| {
                            crate::custom_connections::taint::retained_trusted(&metadata)
                        })
            }
        }
    }
}

/// Resolve the evidence behind a delivered World view or lexical claim hit.
/// The canonical revision, not extraction text or a Source URL, owns this binding.
/// The evidence a delivered edge shows: its claim's (`claim.evidence`) or a
/// graph view's own (`evidence`). `None` when the edge carries neither.
fn delivered_edge_spans(edge: &serde_json::Value) -> Option<Vec<String>> {
    let evidence = edge
        .pointer("/claim/evidence")
        .or_else(|| edge.get("evidence"))
        .and_then(serde_json::Value::as_array)?;
    Some(
        evidence
            .iter()
            .filter_map(|binding| {
                binding
                    .get("spanId")
                    .or_else(|| binding.get("span_id"))
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned)
            })
            .collect(),
    )
}

/// The Sources whose text a World result shows, for its label. A delivered
/// view names its own (projected) evidence; a bare claim hit uses the claim
/// as the cutoff projects it. Figures also carry their backing claims and
/// displayed replacements, even when the prose view omits those claims.
pub(in crate::commands) fn returning_world_sources(
    state: &AppState,
    loupist_id: &str,
    result: &serde_json::Value,
    view: Option<&serde_json::Value>,
    cutoff: Option<as_of::Cutoff>,
) -> Result<(Vec<crate::knowledge::WorldSourceTarget>, bool), CommandError> {
    with_loupist_knowledge(state, loupist_id, |tx, blobs| {
        let write = crate::knowledge::KnowledgeWrite::bind(tx, blobs);
        let record_id = result["recordId"]
            .as_str()
            .ok_or(KnowledgeError::Invalid("World record missing"))?;
        let revision_id = result["revisionId"]
            .as_str()
            .ok_or(KnowledgeError::Invalid("World revision missing"))?;
        crate::knowledge::world_changes::visible_head_revision(
            tx,
            loupist_id,
            record_id,
            revision_id,
            KnowledgeError::Unauthorized("World revision mismatch"),
        )?;
        let figure_cutoff =
            as_of::Cutoff::parse(result.pointer("/figures/asOf").and_then(Value::as_str));
        let view = view.map(|value| value.get("view").unwrap_or(value));
        let edges = view
            .and_then(|value| value.get("edges"))
            .and_then(serde_json::Value::as_array);
        let object_id = result.get("objectId").and_then(serde_json::Value::as_str);
        let mut spans = std::collections::BTreeSet::new();
        let mut wanted = std::collections::BTreeSet::new();
        if let Some(edges) = edges {
            for edge in edges {
                if let Some(shown) = delivered_edge_spans(edge) {
                    spans.extend(shown);
                } else if let Some(id) = edge
                    .pointer("/claim/id")
                    // Indexed hits carry the canonical claim id as adapter_id.
                    .or_else(|| edge.get("adapter_id"))
                    .and_then(Value::as_str)
                {
                    wanted.insert(id);
                }
            }
        } else {
            wanted.extend(object_id);
        }
        let cells = result
            .pointer("/figures/rows")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|row| row["cells"].as_array())
            .flatten();
        let mut unresolved = false;
        let mut figure_claims = std::collections::BTreeSet::new();
        for cell in cells {
            unresolved |= cell["passage"].is_null();
            if let Some(id) = cell["claimId"].as_str() {
                figure_claims.insert(id);
            } else {
                unresolved = true;
            }
            if let Some(id) = cell
                .pointer("/ended/replacedBy/claimId")
                .and_then(Value::as_str)
            {
                figure_claims.insert(id);
            }
        }
        use crate::knowledge::world_store::{self, Tier};
        let whole = edges.is_none() && object_id.is_none();
        let claims = if let Some(cutoff) = figure_cutoff.or(cutoff) {
            as_of::world_claims_as_of(&write, loupist_id, revision_id, cutoff)?
                .into_values()
                .collect()
        } else if whole {
            world_store::load_body(tx, record_id, Tier::All)?.1.claims
        } else if wanted.is_empty() && figure_claims.is_empty() {
            Vec::new()
        } else {
            world_store::claims(tx, record_id, wanted.union(&figure_claims).copied())?
                .into_values()
                .collect()
        };
        for claim in claims {
            let figure = figure_claims.remove(claim.id.as_str());
            if figure {
                unresolved |= claim.evidence.is_empty();
            }
            if figure || whole || wanted.contains(claim.id.as_str()) {
                spans.extend(claim.evidence.into_iter().map(|evidence| evidence.span_id));
            }
        }
        unresolved |= !figure_claims.is_empty();
        let spans = spans.into_iter().collect::<Vec<_>>();
        let mut targets = Vec::new();
        for chunk in spans.chunks(256) {
            targets.extend(
                write
                    .world_source_targets(loupist_id, record_id, revision_id, chunk)?
                    .into_values(),
            );
        }
        unresolved |= targets.len() < spans.len();
        Ok((targets, unresolved))
    })
}

/// The authorship of one Source span at a revision (the current one when
/// `revision_id` is None), or of every span when `span_id` is empty (a hit on
/// the Source's title). Empty when the revision holds no such span.
pub(in crate::commands) fn source_span_authorship(
    state: &AppState,
    loupist_id: &str,
    record_id: &str,
    revision_id: Option<&str>,
    span_id: &str,
) -> Result<Vec<SpanAuthorship>, CommandError> {
    with_loupist_knowledge(state, loupist_id, |tx, blobs| {
        let write = crate::knowledge::KnowledgeWrite::bind(tx, blobs);
        let revision_id = match revision_id.filter(|id| !id.is_empty()) {
            Some(id) => id.to_owned(),
            None => match write.owned_record(loupist_id, record_id)?.revision_id {
                Some(id) => id,
                None => return Ok(Vec::new()),
            },
        };
        let revision = write.get_revision(loupist_id, &revision_id)?;
        if revision.record_id != record_id {
            return Ok(Vec::new());
        }
        let Ok(parsed) = serde_json::from_value::<SourceRecordPayload>(revision.payload) else {
            return Ok(Vec::new());
        };
        let source = parsed.source;
        let user_provided = source.source_class == crate::knowledge::SourceClass::UserProvided;
        let mut found = Vec::new();
        for capture in &source.captures {
            let before = found.len();
            for representation in &capture.representations {
                let spans = representation
                    .spans
                    .iter()
                    .filter(|span| span_id.is_empty() || span.span_id == span_id);
                for span in spans {
                    let payload = capture.authorship == crate::knowledge::Authorship::Publisher
                        && representation.role
                            == crate::knowledge::RepresentationRole::ProviderPayload
                        && representation.media_type == "application/json";
                    let dataset_id = if payload {
                        let (bytes, _) = write.read_revision_span_bytes(
                            record_id,
                            &span.span_id,
                            &span.selected_digest,
                        )?;
                        serde_json::from_slice::<serde_json::Value>(&bytes)
                            .ok()
                            .and_then(|value| {
                                value
                                    .pointer("/dataset_ref/dataset_id")
                                    .and_then(serde_json::Value::as_str)
                                    .map(str::to_owned)
                            })
                    } else {
                        None
                    };
                    found.push(SpanAuthorship {
                        authorship: capture.authorship,
                        custom_connection: source.origin.is_some(),
                        user_provided,
                        title: source.title.clone(),
                        origin_locator: source.origin_locator.clone(),
                        dataset_id,
                    });
                }
            }
            // A metadata-only capture has no span; a title hit still names it.
            if span_id.is_empty() && found.len() == before {
                found.push(SpanAuthorship {
                    authorship: capture.authorship,
                    custom_connection: source.origin.is_some(),
                    user_provided,
                    title: source.title.clone(),
                    origin_locator: source.origin_locator.clone(),
                    dataset_id: None,
                });
            }
        }
        Ok(found)
    })
}

/// Where a Source was saved from: the page or file it was read at, else the
/// provider that returned it.
fn source_origin(source: &crate::knowledge::PublishedSource) -> String {
    source
        .origin_locator
        .as_deref()
        .filter(|origin| !origin.trim().is_empty())
        .and_then(crate::chat::local_files::origin_label)
        .unwrap_or_else(|| source.provider_identity.clone())
}

/// Source hits of `world_search`, as the model receives them. A Source's
/// title is indexed on its own as well as with each span. Prefer ranked span
/// hits of the same revision. A remaining title hit can open a span from its
/// exact revision. Each Source hit names where it was saved
/// from and its class, so a saved copy of another site's page reads apart
/// from the publisher's own document or a connection's read.
pub(in crate::commands) fn describe_source_hits(
    state: &AppState,
    loupist_id: &str,
    hits: &mut Vec<serde_json::Value>,
    cutoff: Option<super::as_of::Cutoff>,
) -> Result<(), CommandError> {
    let is_source = |hit: &serde_json::Value| hit["scope"] == "source";
    let has_span =
        |hit: &serde_json::Value| hit["spanId"].as_str().is_some_and(|id| !id.is_empty());
    let spanned: std::collections::BTreeSet<String> = hits
        .iter()
        .filter(|hit| is_source(hit) && has_span(hit))
        .filter_map(|hit| hit["revisionId"].as_str().map(str::to_owned))
        .collect();
    hits.retain(|hit| {
        !is_source(hit)
            || has_span(hit)
            || hit["revisionId"]
                .as_str()
                .is_none_or(|id| !spanned.contains(id))
    });
    let revisions: std::collections::BTreeSet<String> = hits
        .iter()
        .filter(|hit| is_source(hit))
        .filter_map(|hit| hit["revisionId"].as_str().map(str::to_owned))
        .collect();
    if revisions.is_empty() {
        return Ok(());
    }
    let described = read_loupist_knowledge(state, loupist_id, |tx, blobs| {
        let write = crate::knowledge::KnowledgeWrite::bind(tx, blobs);
        let mut described = std::collections::BTreeMap::new();
        for revision_id in revisions {
            let revision = write.get_revision(loupist_id, &revision_id)?;
            let source = serde_json::from_value::<SourceRecordPayload>(revision.payload)?.source;
            let span = if spanned.contains(&revision_id) {
                None
            } else {
                source
                    .captures
                    .iter()
                    .filter(|capture| {
                        cutoff.is_none_or(|day| super::as_of::capture_known(capture, day))
                    })
                    .flat_map(|capture| &capture.representations)
                    .flat_map(|representation| &representation.spans)
                    .next()
                    .map(|span| span.span_id.clone())
            };
            described.insert(
                revision_id,
                (source_origin(&source), source.source_class.as_str(), span),
            );
        }
        Ok(described)
    })?;
    for hit in hits.iter_mut().filter(|hit| is_source(hit)) {
        if let Some((origin, class, span)) = hit["revisionId"]
            .as_str()
            .and_then(|revision| described.get(revision))
        {
            hit["origin"] = serde_json::json!(origin);
            hit["sourceClass"] = serde_json::json!(class);
            if let Some(span) = span.as_ref().filter(|_| !has_span(hit)) {
                hit["spanId"] = serde_json::json!(span);
            }
        }
    }
    Ok(())
}

fn source_overlay(payload: &serde_json::Value, span_id: &str) -> Option<SourceOverlay> {
    let parsed = serde_json::from_value::<SourceRecordPayload>(payload.clone()).ok()?;
    let source = parsed.source;
    let source_id = source.source_id.clone();
    let title = source.title.clone();
    let origin = source_origin(&source);
    let attribution = if origin == source.provider_identity {
        format!("{} — {}", source.title, origin)
    } else {
        format!(
            "{} — {} ({})",
            source.title, origin, source.provider_identity
        )
    };
    for capture in source.captures {
        for representation in capture.representations {
            let Some(span) = representation
                .spans
                .into_iter()
                .find(|span| span.span_id == span_id)
            else {
                continue;
            };
            return Some(SourceOverlay {
                source_id,
                title,
                capture_id: capture.capture_id,
                representation_id: representation.representation_id,
                selected_digest: span.selected_digest,
                coverage: capture.coverage.as_str().to_string(),
                attribution,
                publication_time: capture.publication_time,
                provided: capture.provided,
            });
        }
    }

    None
}

pub(in crate::commands) fn capture_world_read(
    write: &crate::knowledge::KnowledgeWrite<'_>,
    loupist_id: &str,
    request: &HostReadRequest,
    revision: &crate::knowledge::RecordRevision,
) -> crate::knowledge::KnowledgeResult<(
    String,
    String,
    Option<String>,
    crate::commands::tool_executor::AckedPayload,
)> {
    let binding_roles = request
        .binding_roles
        .iter()
        .map(|role| BindingRole::parse(role))
        .collect::<Result<Vec<_>, _>>()?;
    let statuses = request
        .statuses
        .iter()
        .map(|status| ClaimStatus::parse(status))
        .collect::<Result<Vec<_>, _>>()?;
    let mut query = WorldGraphQuery {
        loupist_id: loupist_id.to_string(),
        record_id: request.record_id.clone(),
        revision_id: revision.revision_id.clone(),
        search: request.search.clone(),
        center_claim_id: request.center_claim_id.clone(),
        center_node_id: request.center_node_id.clone(),
        kinds: request.kinds.clone(),
        relations: request.relations.clone(),
        binding_roles,
        statuses,
        publication_times: Vec::new(),
        as_of: request.as_of.map(|cutoff| cutoff.to_string()),
        cursor: None,
        node_limit: request.node_limit,
        edge_limit: request.edge_limit,
        byte_limit: request.byte_limit,
    };
    let (_, _, response_limit) = query.limits()?;
    let mut delivered = None;
    for _ in 0..16 {
        let view = world_view_with_sources(write, query.clone())?;
        let mut body = serde_json::to_value(&view.view)?;
        for (span_id, target) in &view.view.source_targets {
            body["sourceTargets"][span_id]["readArgs"] = serde_json::json!({
                "scope": "source",
                "recordId": target.record_id,
                "revisionId": target.revision_id,
                "spanId": target.span_id,
            });
        }
        let encoded = serde_json::to_string(&body)?;
        let response_bytes = serde_json::to_vec(&serde_json::json!({
            "status": "delivered_for_this_turn", "scope": "world",
            "recordId": request.record_id, "revisionId": revision.revision_id,
            "readRef": "rdg_00000000000000000000000000000000", "text": encoded,
        }))?
        .len() as u32;
        if response_bytes <= response_limit {
            delivered = Some(encoded);
            break;
        }
        let budget = query.byte_limit.unwrap_or(response_limit);
        query.byte_limit = Some(
            budget
                .checked_sub(response_bytes - response_limit)
                .filter(|limit| *limit > 0)
                .ok_or(KnowledgeError::ItemTooLarge)?,
        );
    }
    let view_json = delivered.ok_or(KnowledgeError::ItemTooLarge)?;
    let text = view_json.clone();
    let view_digest = crate::util::sha256(view_json.as_bytes());
    Ok((
        text,
        revision.revision_id.clone(),
        None,
        crate::commands::tool_executor::AckedPayload::World {
            revision_digest: revision.revision_digest.clone(),
            view_json,
            view_digest,
        },
    ))
}

pub(in crate::commands) fn capture_lens_read(
    write: &crate::knowledge::KnowledgeWrite<'_>,
    loupist_id: &str,
    request: &HostReadRequest,
    revision: &crate::knowledge::RecordRevision,
) -> crate::knowledge::KnowledgeResult<(
    String,
    String,
    Option<String>,
    crate::commands::tool_executor::AckedPayload,
)> {
    if revision.kind != RecordKind::Lens {
        return Err(crate::knowledge::KnowledgeError::Invalid(
            "record is not a Lens",
        ));
    }
    if !matches!(
        request.lens_status.as_str(),
        "considered" | "applied" | "adapted" | "rejected"
    ) {
        return Err(crate::knowledge::KnowledgeError::Invalid(
            "lens use status is invalid",
        ));
    }
    let mut page = if let Some(cutoff) = request.as_of.map(super::as_of::Cutoff) {
        write.require_active_lens(loupist_id, &request.record_id)?;
        // After a reading the cutoff does not know, section states come from
        // the replay, as the feed's Lens rows do.
        let tx = write.transaction();
        let replayed = match crate::knowledge::world_changes::world_head_revision(tx, loupist_id)? {
            Some(revision_id) => {
                super::as_of::episodes_as_of(write, tx, loupist_id, &revision_id, cutoff)?
                    .1
                    .lens
            }
            None => None,
        };
        write.read_dated_lens_revision(
            loupist_id,
            &request.record_id,
            &revision.revision_id,
            cutoff.end_ms(),
            replayed.as_ref(),
        )?
    } else {
        write.read_page_revision(loupist_id, &request.record_id, &revision.revision_id)?
    };
    if page.revision_id != revision.revision_id {
        return Err(crate::knowledge::KnowledgeError::NotFound);
    }
    if let Some(cutoff) = request.as_of.map(super::as_of::Cutoff) {
        // The page existed by then (`as_of::lens_created_by`) and reads as it
        // stood; what surrounds it keeps to the cutoff too.
        page.history
            .retain(|entry| cutoff.recorded(entry.created_at_ms));
        let mut backlinks = Vec::with_capacity(page.backlinks.len());
        for link in std::mem::take(&mut page.backlinks) {
            if super::as_of::lens_visible(write, loupist_id, &link.record_id, cutoff)? {
                backlinks.push(link);
            }
        }
        page.backlinks = backlinks;
    }
    let document_json = page.delivery_text()?;
    let body_digest = crate::util::sha256(document_json.as_bytes());
    let text = document_json.clone();
    // Record host metadata beside the exact delivered page. Its body digest
    // remains the digest of the model-facing document.
    let mut recorded: serde_json::Value = serde_json::from_str(&document_json)?;
    recorded["lensKind"] = serde_json::json!(page.kind);
    if page.kind == crate::knowledge::lens_page::LensKind::Principle {
        recorded["receiptTitle"] = serde_json::json!(page.body.summary());
    }
    let document_json = serde_json::to_string(&recorded)?;
    Ok((
        text,
        revision.revision_id.clone(),
        None,
        crate::commands::tool_executor::AckedPayload::Lens {
            revision_digest: revision.revision_digest.clone(),
            document_json,
            body_digest,
            status: request.lens_status.clone(),
        },
    ))
}

pub(in crate::commands) fn host_world_job(
    state: &AppState,
    loupist_id: &str,
    job_id: &str,
) -> Result<serde_json::Value, CommandError> {
    admit(state, loupist_id)?;
    let job = with_loupist_knowledge(state, loupist_id, |tx, _| {
        crate::knowledge::get_job(tx, loupist_id, job_id)
    })?;
    serde_json::to_value(job).map_err(|error| CommandError::internal(error.to_string()))
}

#[cfg(test)]
mod tests;
