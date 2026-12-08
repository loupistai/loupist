use super::*;
use crate::commands::tool_executor::StagedSource;
use crate::domain::{KnowledgeReference, MemoryUpdateChange};
use std::collections::BTreeSet;

#[derive(Default)]
pub(in crate::commands) struct SavedTurn {
    pub changes: Vec<MemoryUpdateChange>,
    pub retained: Vec<(String, crate::knowledge::RetainedSource)>,
}

#[cfg(any(test, feature = "e2e"))]
#[allow(clippy::too_many_arguments)]
pub(in crate::commands) fn persist_saved_turn(
    tx: &rusqlite::Transaction<'_>,
    blobs: &BlobStore,
    loupist_id: &str,
    chat_id: &str,
    turn_id: &str,
    at_ms: i64,
    pins: &[crate::commands::ChatKnowledgePin],
    save_learning: bool,
    sources: &[crate::commands::tool_executor::StagedSource],
    reads: &[crate::commands::tool_executor::StagedKnowledgeRead],
    research: Option<&crate::commands::tool_executor::StagedResearch>,
) -> Result<Vec<MemoryUpdateChange>, CommandError> {
    persist_saved_turn_sources(
        tx,
        blobs,
        loupist_id,
        chat_id,
        turn_id,
        at_ms,
        pins,
        save_learning,
        sources,
        reads,
        research,
    )
    .map(|saved| saved.changes)
}

#[cfg(any(test, feature = "e2e"))]
#[allow(clippy::too_many_arguments)]
pub(in crate::commands) fn persist_saved_turn_sources(
    tx: &rusqlite::Transaction<'_>,
    blobs: &BlobStore,
    loupist_id: &str,
    chat_id: &str,
    turn_id: &str,
    at_ms: i64,
    pins: &[crate::commands::ChatKnowledgePin],
    save_learning: bool,
    sources: &[crate::commands::tool_executor::StagedSource],
    reads: &[crate::commands::tool_executor::StagedKnowledgeRead],
    research: Option<&crate::commands::tool_executor::StagedResearch>,
) -> Result<SavedTurn, CommandError> {
    for (index, pin) in pins.iter().enumerate() {
        let pin_json =
            serde_json::to_string(pin).map_err(|error| CommandError::invalid(error.to_string()))?;
        tx.execute(
            "INSERT INTO knowledge_turn_pins (loupist_id, chat_id, turn_id, pin_index, pin_json)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![loupist_id, chat_id, turn_id, index as i64, pin_json],
        )
        .map_err(|error| CommandError::internal(error.to_string()))?;
    }
    if !save_learning {
        return Ok(SavedTurn::default());
    }
    let aliases = current_paste_saves(sources).map_err(map_knowledge)?;
    let mut saved = persist_source_group(
        tx,
        blobs,
        loupist_id,
        turn_id,
        at_ms,
        &aliases,
        &mut crate::knowledge::SourceEnqueueContext::default(),
    )?;
    saved.changes.extend(persist_research_group(
        tx,
        blobs,
        loupist_id,
        chat_id,
        turn_id,
        at_ms,
        &aliases,
        &saved.retained,
        reads,
        research,
    )?);
    Ok(saved)
}

pub(in crate::commands) fn persist_source_group(
    tx: &rusqlite::Transaction<'_>,
    blobs: &BlobStore,
    loupist_id: &str,
    turn_id: &str,
    at_ms: i64,
    sources: &[(&str, &StagedSource)],
    world: &mut crate::knowledge::SourceEnqueueContext,
) -> Result<SavedTurn, CommandError> {
    let write = crate::knowledge::KnowledgeWrite::bind(tx, blobs);
    let retained = retain_staged_sources(&write, loupist_id, turn_id, sources, at_ms)
        .map_err(map_knowledge)?;
    let settings = crate::knowledge::load_settings(tx, loupist_id).map_err(map_knowledge)?;
    for (_, saved) in &retained {
        write
            .enqueue_source_world_with_context(loupist_id, saved, &settings, at_ms, world)
            .map_err(map_knowledge)?;
    }
    let mut changes = Vec::new();
    let mut reported_sources = std::collections::BTreeSet::new();
    for ((_, source), (_, retained)) in sources.iter().zip(&retained) {
        if !reported_sources.insert(retained.source_id.clone()) {
            continue;
        }
        let processing = write
            .source_processing(loupist_id, &retained.record_id)
            .map_err(map_knowledge)?;
        changes.push(MemoryUpdateChange {
            user_provided: source.provided.is_some(),
            outcomes: Vec::new(),
            world_job_id: processing.job_id,
            world_status: Some(processing.status),
            record_id: retained.source_id.clone(),
            kind: "Source".into(),
            operation: "create".into(),
            title: source.title.clone(),
            lesson: "Retained the exact delivered material.".into(),
            basis: "Acknowledged Chat delivery".into(),
            future_use: "Read the retained Source in later research.".into(),
            knowledge: Some(KnowledgeReference {
                kind: "source".into(),
                record_id: retained.record_id.clone(),
                revision_id: retained.revision_id.clone(),
                object_id: retained.source_id.clone(),
                span_id: retained.span_id.clone(),
                receipt_id: None,
            }),
        });
    }
    Ok(SavedTurn { changes, retained })
}

#[allow(clippy::too_many_arguments)]
pub(in crate::commands) fn persist_research_group(
    tx: &rusqlite::Transaction<'_>,
    blobs: &BlobStore,
    loupist_id: &str,
    chat_id: &str,
    turn_id: &str,
    at_ms: i64,
    sources: &[(&str, &StagedSource)],
    retained: &[(String, crate::knowledge::RetainedSource)],
    reads: &[crate::commands::tool_executor::StagedKnowledgeRead],
    research: Option<&crate::commands::tool_executor::StagedResearch>,
) -> Result<Vec<MemoryUpdateChange>, CommandError> {
    let write = crate::knowledge::KnowledgeWrite::bind(tx, blobs);
    let mut changes = Vec::new();
    let mut staged_journal = research.and_then(|item| item.journal.as_ref());
    let mut thesis_pair = research.and_then(|item| item.thesis_pair.as_ref());
    if thesis_pair.is_some_and(|journal| {
        journal
            .thesis
            .as_ref()
            .is_some_and(|(thesis, _)| thesis.role == crate::knowledge::assets::ThesisRole::Reason)
    }) {
        std::mem::swap(&mut staged_journal, &mut thesis_pair);
    }
    if staged_journal.is_none() && research.is_none() {
        return Ok(changes);
    }
    let (
        conclusion,
        rationale,
        _uncertainty,
        _alternatives,
        mut source_cites,
        mut world_cites,
        mut lens_cites,
    ) = if let Some(staged) = staged_journal {
        (
            staged.judgment.clone(),
            staged.reasoning.clone(),
            String::new(),
            String::new(),
            staged.source_reads.clone(),
            staged.world_reads.clone(),
            staged.lens_reads.clone(),
        )
    } else {
        (
            String::new(),
            String::new(),
            String::new(),
            String::new(),
            research
                .map(|item| item.source_reads.clone())
                .unwrap_or_default(),
            research
                .map(|item| item.world_reads.clone())
                .unwrap_or_default(),
            research
                .map(|item| item.lens_reads.clone())
                .unwrap_or_default(),
        )
    };
    if let Some(note) = research {
        for (all, extra) in [
            (&mut source_cites, &note.source_reads),
            (&mut world_cites, &note.world_reads),
            (&mut lens_cites, &note.lens_reads),
        ] {
            for reference in extra {
                if !all.contains(reference) {
                    all.push(reference.clone());
                }
            }
        }
    }
    let save_journal = staged_journal.is_some();
    if save_journal && conclusion.is_empty() {
        return Err(CommandError::invalid(
            "a saved journal needs the user judgment from this turn",
        ));
    }
    let earlier_cites = staged_journal.map(|item| item.earlier.len()).unwrap_or(0);
    // A reason or line is the user's own words about a followed asset; its asset
    // page is the context, so `journal_save` stages it without a read.
    if save_journal
        && staged_journal.is_some_and(|journal| {
            journal.thesis.is_none()
                && journal.source_reads.is_empty()
                && journal.world_reads.is_empty()
                && journal.lens_reads.is_empty()
        })
        && earlier_cites == 0
    {
        return Err(CommandError::invalid(
            "a saved journal must cite an acknowledged read from this turn",
        ));
    }
    write
        .open_turn(crate::knowledge::OpenTurn {
            loupist_id: loupist_id.to_string(),
            chat_session_id: chat_id.to_string(),
            turn_id: turn_id.to_string(),
            at_ms,
        })
        .map_err(map_knowledge)?;
    let mut receipt_ids = Vec::new();
    for cite in &source_cites {
        let receipt_id = if let Some((request_ref, saved)) =
            retained.iter().find(|(request_ref, _)| request_ref == cite)
        {
            let staged = sources
                .iter()
                .find_map(|(key, source)| (*key == request_ref).then_some(*source))
                .ok_or_else(|| CommandError::invalid("retained source was not staged"))?;
            let _ = request_ref;
            let publication = staged
                .publication_time
                .as_ref()
                .map(|time| serde_json::to_string(time).unwrap_or_default());
            write
                .record_acked_source(
                    loupist_id,
                    chat_id,
                    turn_id,
                    at_ms,
                    &saved.record_id,
                    saved.span_id.as_deref().ok_or_else(|| {
                        CommandError::invalid("retained source has no span to cite")
                    })?,
                    &saved.capture_id,
                    saved.representation_id.as_deref().unwrap_or(""),
                    saved.selected_digest.as_deref().unwrap_or(""),
                    &saved.revision_id,
                    &saved.revision_digest,
                    &staged.provider_identity,
                    &staged.coverage,
                    publication.as_deref(),
                    &staged.media_type,
                    &staged.bytes,
                )
                .map_err(map_knowledge)?
        } else if let Some(read) = reads
            .iter()
            .find(|read| read.scope == "source" && read.read_ref == *cite)
        {
            let crate::commands::tool_executor::AckedPayload::Source {
                revision_digest,
                capture_id,
                representation_id,
                bytes,
                media_type,
                selected_digest,
                coverage,
                attribution,
                publication_time,
                ..
            } = &read.payload
            else {
                return Err(CommandError::invalid(
                    "journal cited a source that was not delivered in this turn",
                ));
            };
            let publication = publication_time
                .as_ref()
                .map(|time| serde_json::to_string(time).unwrap_or_default());
            let span_id = read
                .span_id
                .as_deref()
                .ok_or_else(|| CommandError::invalid("acknowledged source has no span"))?;
            // The host captured these exact bytes before a concurrent edit.
            // Admission follows the owning record; old bodies are not retained.
            if write
                .owned_record(loupist_id, &read.record_id)
                .map_err(map_knowledge)?
                .kind
                != RecordKind::Source
            {
                return Err(CommandError::invalid("acknowledged record is not a Source"));
            }
            write
                .record_acked_source(
                    loupist_id,
                    chat_id,
                    turn_id,
                    at_ms,
                    &read.record_id,
                    span_id,
                    capture_id,
                    representation_id,
                    selected_digest,
                    &read.revision_id,
                    revision_digest,
                    attribution,
                    coverage,
                    publication.as_deref(),
                    media_type,
                    bytes,
                )
                .map_err(map_knowledge)?
        } else {
            return Err(CommandError::new(
                "conflicting_dependency_revision",
                "journal cited a source that was not delivered in this turn",
            ));
        };
        receipt_ids.push(receipt_id);
    }
    let mut world_ids = Vec::new();
    for cite in &world_cites {
        let read = reads
            .iter()
            .find(|read| read.scope == "world" && read.read_ref == *cite)
            .ok_or_else(|| {
                CommandError::invalid("journal cited a world view that was not delivered")
            })?;
        let crate::commands::tool_executor::AckedPayload::World {
            revision_digest,
            view_json,
            view_digest,
        } = &read.payload
        else {
            return Err(CommandError::invalid(
                "journal cited a world view that was not delivered",
            ));
        };
        if write
            .owned_record(loupist_id, &read.record_id)
            .map_err(map_knowledge)?
            .kind
            != RecordKind::World
        {
            return Err(CommandError::invalid("acknowledged record is not World"));
        }
        let delivery = write
            .record_acked_world(
                loupist_id,
                turn_id,
                at_ms,
                &read.record_id,
                &read.revision_id,
                revision_digest,
                view_json,
                view_digest,
            )
            .map_err(map_knowledge)?;
        world_ids.push(delivery);
    }
    let mut lenses = Vec::new();
    for cite in &lens_cites {
        let read = reads
            .iter()
            .find(|read| read.scope == "lens" && read.read_ref == *cite)
            .ok_or_else(|| CommandError::invalid("journal cited a lens that was not delivered"))?;
        let crate::commands::tool_executor::AckedPayload::Lens {
            revision_digest,
            document_json,
            body_digest,
            status,
        } = &read.payload
        else {
            return Err(CommandError::invalid(
                "journal cited a lens that was not delivered",
            ));
        };
        if write
            .owned_record(loupist_id, &read.record_id)
            .map_err(map_knowledge)?
            .kind
            != RecordKind::Lens
        {
            return Err(CommandError::invalid("acknowledged record is not Lens"));
        }
        let delivery = write
            .record_acked_lens(
                loupist_id,
                turn_id,
                at_ms,
                &read.record_id,
                &read.revision_id,
                revision_digest,
                document_json,
                body_digest,
            )
            .map_err(map_knowledge)?;
        let status = match status.as_str() {
            "considered" => crate::knowledge::LensUseStatus::Considered,
            "applied" => crate::knowledge::LensUseStatus::Applied,
            "adapted" => crate::knowledge::LensUseStatus::Adapted,
            "rejected" => crate::knowledge::LensUseStatus::Rejected,
            _ => {
                return Err(CommandError::invalid("lens use status is invalid"));
            }
        };
        lenses.push(crate::knowledge::LensAcknowledgement {
            delivery_id: delivery,
            status,
        });
    }
    let Some(research) = research else {
        return Ok(changes);
    };
    let earlier = match staged_journal {
        Some(staged) => staged
            .earlier
            .iter()
            .map(|item| {
                earlier_research(reads, item, |id| write.get_journal(loupist_id, id))
                    .map(|(earlier, _)| earlier)
            })
            .collect::<Result<Vec<_>, _>>()?,
        None => Vec::new(),
    };
    if let Some((_, Some(page))) = staged_journal.and_then(|journal| journal.thesis.as_ref()) {
        write
            .ensure_asset_page(loupist_id, page, at_ms)
            .map_err(map_knowledge)?;
    }
    let saved = write
        .save_research(crate::knowledge::SaveResearch {
            note_inputs: Some(crate::knowledge::NoteInputDraft {
                source_receipt_ids: receipt_ids.clone(),
                world_delivery_ids: world_ids.clone(),
                lenses: lenses.clone(),
                previous_note_ids: research.previous_note_ids.clone(),
            }),
            loupist_id: loupist_id.to_string(),
            turn_id: turn_id.to_string(),
            at_ms: staged_journal.map_or(at_ms, |journal| journal.at_ms),
            observations: research.observations.clone(),
            interpretation: research.interpretation.clone(),
            assumptions: research.assumptions.clone(),
            evaluation: research.evaluation.clone(),
            working_note: research.working_note.clone(),
            journal: staged_journal.map(|staged| crate::knowledge::JournalDraft {
                check: staged.check.clone(),
                thesis: staged.thesis.as_ref().map(|(thesis, _)| thesis.clone()),
                outcome: staged.outcome.clone(),
                judgment: conclusion,
                reasoning: rationale,

                source_receipt_ids: receipt_ids
                    .into_iter()
                    .zip(&source_cites)
                    .filter(|(_, reference)| staged.source_reads.contains(reference))
                    .map(|(id, _)| id)
                    .collect(),
                world_delivery_ids: world_ids
                    .into_iter()
                    .zip(&world_cites)
                    .filter(|(_, reference)| staged.world_reads.contains(reference))
                    .map(|(id, _)| id)
                    .collect(),
                lenses: lenses
                    .into_iter()
                    .zip(&lens_cites)
                    .filter(|(_, reference)| staged.lens_reads.contains(reference))
                    .map(|(lens, _)| lens)
                    .collect(),
                earlier,

                entities: staged.entities.clone(),
            }),
        })
        .map_err(map_knowledge)?;
    if let Some(pair) = thesis_pair {
        if let Some((_, Some(page))) = &pair.thesis {
            write
                .ensure_asset_page(loupist_id, page, at_ms)
                .map_err(map_knowledge)?;
        }
        let journal = crate::knowledge::journal::create(
            tx,
            loupist_id,
            crate::knowledge::journal::JournalInput {
                judgment: pair.judgment.clone(),
                reasoning: pair.reasoning.clone(),
                entities: pair.entities.clone(),
                check: pair.check.clone(),
                thesis: pair.thesis.as_ref().map(|(thesis, _)| thesis.clone()),
            },
            pair.at_ms,
        )
        .map_err(map_knowledge)?;
        changes.push(MemoryUpdateChange {
            user_provided: false,
            outcomes: Vec::new(),
            world_job_id: None,
            world_status: None,
            record_id: journal.journal_id.clone(),
            kind: "Journal".into(),
            operation: "create".into(),
            title: journal.judgment.clone(),
            lesson: "Saved the user’s stated line.".into(),
            basis: "Acknowledged research submission".into(),
            future_use: "Check the stated level against reported figures.".into(),
            knowledge: Some(KnowledgeReference {
                kind: "journal".into(),
                record_id: String::new(),
                revision_id: String::new(),
                object_id: journal.journal_id,
                span_id: None,
                receipt_id: None,
            }),
        });
    }
    if let Some(journal) = saved.journal {
        changes.push(MemoryUpdateChange {
            user_provided: false,
            outcomes: Vec::new(),
            world_job_id: None,
            world_status: None,
            record_id: journal.journal_id.clone(),
            kind: "Journal".into(),
            operation: if journal.outcome.is_some() {
                "revise"
            } else {
                "create"
            }
            .into(),
            title: journal.judgment.clone(),
            lesson: if journal.outcome.is_some() {
                "Recorded the observed outcome and its dated evidence."
            } else {
                "Saved the user’s judgment and its exact inputs."
            }
            .into(),
            basis: "Acknowledged research submission".into(),
            future_use: "Revisit this journal entry and its check.".into(),
            knowledge: Some(KnowledgeReference {
                kind: "journal".into(),
                record_id: String::new(),
                revision_id: String::new(),
                object_id: journal.journal_id,
                span_id: None,
                receipt_id: None,
            }),
        });
    } else {
        changes.push(MemoryUpdateChange {
            user_provided: false,
            outcomes: Vec::new(),
            world_job_id: None,
            world_status: None,
            record_id: saved.research_id,
            kind: "Research".into(),
            operation: "create".into(),
            title: research
                .working_note
                .as_ref()
                .map(|note| note.title.clone())
                .unwrap_or_else(|| "Saved work".into()),
            lesson: research
                .working_note
                .as_ref()
                .map(|note| note.change_summary.clone())
                .unwrap_or_else(|| "Saved useful work from this conversation.".into()),
            basis: "Acknowledged research submission".into(),
            future_use: "Resume this work with its goals, assumptions, and results.".into(),
            knowledge: None,
        });
    }
    Ok(changes)
}

pub(in crate::commands) fn earlier_research<'a>(
    reads: impl IntoIterator<Item = &'a crate::commands::tool_executor::StagedKnowledgeRead>,
    item: &crate::commands::tool_executor::StagedEarlierJournal,
    get_journal: impl FnOnce(&str) -> crate::knowledge::KnowledgeResult<crate::knowledge::JournalRecord>,
) -> Result<
    (
        crate::knowledge::EarlierResearch,
        crate::knowledge::JournalRecord,
    ),
    CommandError,
> {
    let relation = match item.relation.as_str() {
        "review" => crate::knowledge::EarlierRelation::Review,
        "supersedes" => crate::knowledge::EarlierRelation::Supersedes,
        "contradicts" => crate::knowledge::EarlierRelation::Contradicts,
        _ => return Err(CommandError::invalid("earlier journal relation is invalid")),
    };
    let read = reads
        .into_iter()
        .find(|read| read.scope == "research" && read.read_ref == item.read_ref)
        .ok_or_else(|| {
            CommandError::invalid("earlier journal must cite an acknowledged read from this turn")
        })?;
    let crate::commands::tool_executor::AckedPayload::Journal {
        journal_id,
        delivered_text,
        digest,
        coverage,
    } = &read.payload
    else {
        return Err(CommandError::invalid(
            "earlier journal read did not carry the delivered view",
        ));
    };
    if crate::util::sha256(delivered_text.as_bytes()) != *digest {
        return Err(CommandError::invalid(
            "earlier journal read digest does not match the delivered view",
        ));
    }
    let record = get_journal(journal_id).map_err(map_knowledge)?;
    Ok((
        crate::knowledge::EarlierResearch {
            research_id: record.research_id.clone(),
            journal_id: Some(journal_id.clone()),
            relation,
            delivered_text: delivered_text.clone(),
            delivered_digest: digest.clone(),
            coverage: coverage.clone(),
        },
        record,
    ))
}

/// Keep every saveRef usable in the turn, with the final attribution for a repeated paste.
pub(in crate::commands) fn current_paste_saves(
    sources: &[StagedSource],
) -> crate::knowledge::KnowledgeResult<Vec<(&str, &StagedSource)>> {
    let mut latest = std::collections::HashMap::new();
    let mut saves = Vec::with_capacity(sources.len());
    for staged in sources.iter().rev() {
        let source = if staged.provided.is_some()
            && Coverage::parse(&staged.coverage).is_ok_and(|coverage| coverage.retains_bytes())
        {
            *latest
                .entry((&staged.coverage, &staged.bytes))
                .or_insert(staged)
        } else {
            staged
        };
        saves.push((staged.request_ref.as_str(), source));
    }
    saves.reverse();
    Ok(saves)
}

fn retain_staged_sources(
    write: &crate::knowledge::KnowledgeWrite<'_>,
    loupist_id: &str,
    origin_message_id: &str,
    sources: &[(&str, &StagedSource)],
    at_ms: i64,
) -> crate::knowledge::KnowledgeResult<Vec<(String, crate::knowledge::RetainedSource)>> {
    let mut retained = Vec::new();
    for &(save_ref, source) in sources {
        let coverage = Coverage::parse(&source.coverage)?;
        let role = match source.material_role.as_str() {
            "excerpt" => crate::knowledge::RepresentationRole::Excerpt,
            "original" => crate::knowledge::RepresentationRole::Original,
            "provider_payload" => crate::knowledge::RepresentationRole::ProviderPayload,
            _ => {
                return Err(crate::knowledge::KnowledgeError::Invalid(
                    "representation role is invalid",
                ))
            }
        };
        if (coverage == Coverage::IncludedExcerpt
            && role != crate::knowledge::RepresentationRole::Excerpt)
            || (coverage == Coverage::IncludedFull
                && role == crate::knowledge::RepresentationRole::Excerpt)
        {
            return Err(crate::knowledge::KnowledgeError::Invalid(
                "excerpt coverage cannot be stored as a full original",
            ));
        }
        let context_note = match role {
            crate::knowledge::RepresentationRole::Excerpt => "Delivered excerpt",
            crate::knowledge::RepresentationRole::Original => "Exact delivered original",
            crate::knowledge::RepresentationRole::ProviderPayload => {
                "Exact delivered provider payload"
            }
            _ => "Exact delivered tool result",
        };
        let material = if coverage.retains_bytes() {
            Some(crate::knowledge::RetainMaterial {
                media_type: source.media_type.clone(),
                role,
                document_id: source.document_id.clone(),
                parser_version: None,
                parent_representation_id: None,
                input_span_ids: Vec::new(),
                bytes: source.bytes.to_vec(),
                selector: crate::knowledge::Selector::ByteRange {
                    start: 0,
                    end: source.bytes.len() as u64,
                },
                context_note: context_note.to_string(),
            })
        } else {
            None
        };
        let saved = write.retain_new_source_with_origin(
            crate::knowledge::RetainNewSource {
                origin: source.custom_origin.clone(),
                loupist_id: loupist_id.to_string(),
                at_ms,
                title: source.title.clone(),
                source_class: source.source_class,
                origin_locator: source.origin.clone(),
                provider_identity: source.provider_identity.clone(),
                authorship: source.authorship,
                coverage,
                origin_chat_id: Some(source.chat_id.clone()),
                request_ref: Some(source.result_ref.clone()),
                declared_digest: None,
                publication_time: source.publication_time.clone(),
                material,
            },
            origin_message_id,
            source.admitted,
            source.provided.as_ref(),
        )?;
        retained.push((save_ref.to_owned(), saved));
    }
    Ok(retained)
}

fn setup_summary(
    setup: &[crate::domain::SetupChange],
    locale: crate::agent_harness::interface::InterfaceLocale,
) -> String {
    use crate::agent_harness::interface::InterfaceLocale;
    use crate::domain::SetupChange;
    if setup.len() > 1 {
        let followed_labels = setup
            .iter()
            .map(|change| match change {
                SetupChange::Followed { symbol, name, .. } => {
                    Some(name.as_deref().unwrap_or(symbol))
                }
                _ => None,
            })
            .collect::<Option<Vec<_>>>();
        if let Some(names) = followed_labels.filter(|names| names.len() <= 3) {
            return match locale {
                InterfaceLocale::English => format!("Following {}.", names.join(", ")),
                InterfaceLocale::Korean => format!("{} 팔로우를 시작했습니다.", names.join(", ")),
            };
        }
        return match locale {
            InterfaceLocale::English => format!("Updated {} settings.", setup.len()),
            InterfaceLocale::Korean => format!("설정 {}건을 업데이트했습니다.", setup.len()),
        };
    }
    match &setup[0] {
        SetupChange::Followed { symbol, name, .. } => {
            let label = name.as_deref().unwrap_or(symbol);
            match locale {
                InterfaceLocale::English => format!("Following {label}."),
                InterfaceLocale::Korean => format!("{label} 팔로우를 시작했습니다."),
            }
        }
        SetupChange::Unfollowed { symbol, .. } => match locale {
            InterfaceLocale::English => format!("Stopped following {symbol}."),
            InterfaceLocale::Korean => format!("{symbol} 팔로우를 해제했습니다."),
        },
        SetupChange::Focus { focus } => match locale {
            InterfaceLocale::English => format!("Updated focus: {focus}."),
            InterfaceLocale::Korean => format!("관심 분야를 업데이트했습니다: {focus}."),
        },
        SetupChange::Tracks { kinds } => {
            let labels = kinds
                .iter()
                .map(|kind| match locale {
                    InterfaceLocale::English => kind.label.as_str(),
                    InterfaceLocale::Korean => kind.label_ko.as_deref().unwrap_or(&kind.label),
                })
                .collect::<Vec<_>>()
                .join(", ");
            match locale {
                InterfaceLocale::English => format!("World now also tracks {labels}."),
                InterfaceLocale::Korean => format!("World에 {labels} 추적을 추가했습니다."),
            }
        }
    }
}

fn compose_host_outcome_summary(
    changes: &[MemoryUpdateChange],
    setup: &[crate::domain::SetupChange],
    newly_followed_assets: &BTreeSet<String>,
    discarded_count: usize,
    locale: crate::agent_harness::interface::InterfaceLocale,
) -> String {
    use crate::agent_harness::interface::InterfaceLocale;
    use crate::domain::PRICE_READ_CHANGE_KIND;

    let (proposals, saved): (Vec<_>, Vec<_>) = changes
        .iter()
        .filter(|change| {
            !(change.kind == PRICE_READ_CHANGE_KIND
                && newly_followed_assets.contains(&change.record_id))
        })
        .partition(|change| change.operation == "proposed");

    let changes_part = match (saved.len(), proposals.len()) {
        (0, 0) => None,
        (1, 0) if saved[0].kind == PRICE_READ_CHANGE_KIND => Some(match locale {
            InterfaceLocale::English => {
                format!("Updated price tracking for {}.", saved[0].title)
            }
            InterfaceLocale::Korean => {
                format!("{} 시세 조회 설정을 저장했습니다.", saved[0].title)
            }
        }),
        (1, 0) => Some(match locale {
            InterfaceLocale::English => format!("Saved \"{}\".", saved[0].title),
            InterfaceLocale::Korean => format!("\"{}\" 항목을 저장했습니다.", saved[0].title),
        }),
        (0, 1) => Some(match locale {
            InterfaceLocale::English => {
                format!("Proposed \"{}\" for your review.", proposals[0].title)
            }
            InterfaceLocale::Korean => {
                format!(
                    "\"{}\" 제안을 검토 대기 상태로 남겼습니다.",
                    proposals[0].title
                )
            }
        }),
        (saved_count, 0) => Some(match locale {
            InterfaceLocale::English => format!("Saved {saved_count} items."),
            InterfaceLocale::Korean => format!("{saved_count}개 항목을 저장했습니다."),
        }),
        (0, proposal_count) => Some(match locale {
            InterfaceLocale::English => {
                format!("Prepared {proposal_count} proposals for your review.")
            }
            InterfaceLocale::Korean => {
                format!("검토 대기 중인 제안 {proposal_count}건을 준비했습니다.")
            }
        }),
        (saved_count, proposal_count) => Some(match locale {
            InterfaceLocale::English => format!(
                "Saved {saved_count} {} and prepared {proposal_count} {} for your review.",
                if saved_count == 1 { "item" } else { "items" },
                if proposal_count == 1 {
                    "proposal"
                } else {
                    "proposals"
                }
            ),
            InterfaceLocale::Korean => {
                format!("{saved_count}개 항목을 저장하고 검토 대기 제안 {proposal_count}건을 준비했습니다.")
            }
        }),
    };

    let mut parts = Vec::new();
    if !setup.is_empty() {
        parts.push(setup_summary(setup, locale));
    }
    if let Some(changes_part) = changes_part {
        parts.push(changes_part);
    }
    if discarded_count > 0 {
        parts.push(match locale {
            InterfaceLocale::English => format!(
                "{discarded_count} {} could not be saved.",
                if discarded_count == 1 {
                    "item"
                } else {
                    "items"
                }
            ),
            InterfaceLocale::Korean => {
                format!("{discarded_count}개 항목은 저장하지 못했습니다.")
            }
        });
    }
    parts.join(" ")
}

/// Replace the just-written provisional Chat with finalized, canonical targets
/// before the surrounding Chat/Knowledge transaction commits.
#[allow(clippy::too_many_arguments)]
pub(in crate::commands) fn write_chat_learning_report(
    tx: &rusqlite::Transaction<'_>,
    provisional: &crate::domain::ChatSession,
    turn_id: &str,
    save_learning: bool,
    changes: Vec<MemoryUpdateChange>,
    skipped_kinds: Vec<crate::domain::MapKind>,
    discarded_memory_items: Vec<crate::domain::DiscardedMemoryItem>,
    setup: Vec<crate::domain::SetupChange>,
    newly_followed_assets: &BTreeSet<String>,
    performance: Option<crate::domain::ChatPerformance>,
    // Run-log entries the commit itself produced (an asset read it could not save).
    trace_notes: Vec<crate::domain::ChatToolTraceEntry>,
    quiet_request: Option<(&str, i64)>,
    research_sessions: Vec<crate::domain::ResearchSessionRef>,
    locale: crate::agent_harness::interface::InterfaceLocale,
) -> crate::store::StoreResult<crate::domain::ChatMessage> {
    let mut chat = provisional.clone();
    if let Some((run_id, previous)) = quiet_request {
        // Delivery is optional. The reply and its Memory still commit if this
        // occurrence was interrupted or no longer satisfies the quiet guard.
        if crate::scheduled_tasks::store::mark_quiet(tx, &chat.loupist_id, run_id).is_ok() {
            chat.updated_at_ms = previous;
        }
    }
    let message = chat
        .messages
        .iter_mut()
        .find(|message| message.id == turn_id)
        .ok_or(crate::store::StoreError::Conflict(
            "finalized Chat turn is missing",
        ))?;
    if !trace_notes.is_empty() {
        let trace = message.tool_trace.get_or_insert_with(Default::default);
        for note in trace_notes {
            trace.push(note);
        }
    }
    let changed = !changes.is_empty() || !setup.is_empty();
    let discarded_count = discarded_memory_items.len();
    message.memory_update = save_learning.then(|| crate::domain::MemoryUpdateResult {
        discarded_memory_items: crate::commands::tool_executor::bounded_discarded_memory(
            discarded_memory_items,
        ),
        skip_reason: None,
        status: if changed {
            crate::domain::MemoryUpdateStatus::Applied
        } else {
            crate::domain::MemoryUpdateStatus::NoChange
        },
        commit_id: changed.then(|| turn_id.to_string()),
        changes,
        skipped_kinds,
        setup,
    });
    if message.host_composed {
        // Only receipts in this same atomic transaction can supply this answer.
        let (changes, setup) = message
            .memory_update
            .as_ref()
            .map(|update| (update.changes.as_slice(), update.setup.as_slice()))
            .unwrap_or((&[], &[]));
        if changes.is_empty() && setup.is_empty() {
            return Err(crate::store::StoreError::Invalid(
                "No committed receipts for an empty answer".into(),
            ));
        }
        message.content = compose_host_outcome_summary(
            changes,
            setup,
            newly_followed_assets,
            discarded_count,
            locale,
        );
    }
    if let Some(activity) = message
        .progress
        .as_mut()
        .and_then(|progress| progress.save_activity.as_mut())
    {
        activity.finished_at_ms = Some(crate::commands::now_ms().max(activity.started_at_ms));
    }
    message.performance = performance;
    message.research_sessions = research_sessions;
    let completed = message.clone();
    chat.validate()
        .map_err(|error| crate::store::StoreError::Invalid(error.to_string()))?;
    let changed = tx.execute(
        "UPDATE chat_sessions SET data_json = ?1, updated_at_ms = ?5 WHERE id = ?2 AND loupist_id = ?3 AND data_json = ?4",
        rusqlite::params![
            serde_json::to_string(&chat)?,
            chat.id,
            chat.loupist_id,
            serde_json::to_string(provisional)?,
            chat.updated_at_ms,
        ],
    )?;
    if changed != 1 {
        return Err(crate::store::StoreError::Conflict(
            "finalized Chat compare-and-swap",
        ));
    }
    Ok(completed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_harness::interface::InterfaceLocale;
    use crate::domain::{MapKind, SetupChange, PRICE_READ_CHANGE_KIND};

    fn change(kind: &str, operation: &str, title: &str) -> MemoryUpdateChange {
        MemoryUpdateChange {
            world_job_id: None,
            world_status: None,
            knowledge: None,
            record_id: format!("id-{title}"),
            kind: kind.into(),
            operation: operation.into(),
            title: title.into(),
            lesson: "Saved item.".into(),
            basis: "Test basis".into(),
            future_use: "Future reference".into(),
            outcomes: Vec::new(),
            user_provided: false,
        }
    }

    #[test]
    fn host_outcome_summary_is_concise_single_line_and_locale_aware() {
        let follow = vec![SetupChange::Followed {
            symbol: "HAESOL".into(),
            market: Some("KRX".into()),
            name: Some("Haesol".into()),
        }];
        let follow_with_price = vec![change(PRICE_READ_CHANGE_KIND, "create", "Haesol")];
        let followed = BTreeSet::from([follow_with_price[0].record_id.clone()]);
        assert_eq!(
            compose_host_outcome_summary(
                &follow_with_price,
                &follow,
                &followed,
                0,
                InterfaceLocale::English
            ),
            "Following Haesol."
        );
        assert_eq!(
            compose_host_outcome_summary(
                &follow_with_price,
                &follow,
                &followed,
                0,
                InterfaceLocale::Korean
            ),
            "Haesol 팔로우를 시작했습니다."
        );

        let summary = |changes: &[MemoryUpdateChange], setup: &[SetupChange], count, locale| {
            compose_host_outcome_summary(changes, setup, &BTreeSet::new(), count, locale)
        };
        let tracks = vec![SetupChange::Tracks {
            kinds: vec![MapKind {
                name: "Supplier".into(),
                label: "Supplier".into(),
                label_ko: Some("공급사".into()),
            }],
        }];
        assert_eq!(
            summary(&[], &tracks, 0, InterfaceLocale::English),
            "World now also tracks Supplier."
        );
        assert_eq!(
            summary(&[], &tracks, 0, InterfaceLocale::Korean),
            "World에 공급사 추적을 추가했습니다."
        );

        let single_saved = vec![change("Source", "create", "FY2025 Filing")];
        let en_single = summary(&single_saved, &[], 0, InterfaceLocale::English);
        assert_eq!(en_single, "Saved \"FY2025 Filing\".");
        assert!(!en_single.contains("Saved Source:"));
        assert_eq!(
            summary(&single_saved, &[], 0, InterfaceLocale::Korean),
            "\"FY2025 Filing\" 항목을 저장했습니다."
        );

        let single_proposal = vec![change("Principle", "proposed", "Cash conversion rule")];
        assert_eq!(
            summary(&single_proposal, &[], 0, InterfaceLocale::English),
            "Proposed \"Cash conversion rule\" for your review."
        );
        assert_eq!(
            summary(&single_proposal, &[], 0, InterfaceLocale::Korean),
            "\"Cash conversion rule\" 제안을 검토 대기 상태로 남겼습니다."
        );

        let many = vec![
            change("Source", "create", "Doc A"),
            change("Lens", "create", "Page B"),
        ];
        assert_eq!(
            summary(&many, &[], 0, InterfaceLocale::English),
            "Saved 2 items."
        );
        assert_eq!(
            summary(&many, &[], 0, InterfaceLocale::Korean),
            "2개 항목을 저장했습니다."
        );

        let mixed = vec![
            change("Source", "create", "Doc A"),
            change("Lens", "proposed", "Page B"),
            change("Lens", "proposed", "Page C"),
        ];
        let mixed_en = summary(&mixed, &[], 1, InterfaceLocale::English);
        assert_eq!(
            mixed_en,
            "Saved 1 item and prepared 2 proposals for your review. 1 item could not be saved."
        );
        assert!(!mixed_en.contains('\n'));
        let mixed_ko = summary(&mixed, &[], 1, InterfaceLocale::Korean);
        assert_eq!(
            mixed_ko,
            "1개 항목을 저장하고 검토 대기 제안 2건을 준비했습니다. 1개 항목은 저장하지 못했습니다."
        );
        assert!(!mixed_ko.contains('\n'));
    }

    #[test]
    fn write_chat_learning_report_rejects_empty_host_composed_without_receipts_and_summarizes_when_committed(
    ) {
        let temp = tempfile::tempdir().unwrap();
        let state = AppState::for_test(temp.path().join("app"));
        let owner = crate::test_fixtures::loupist_profile("loupist-host");
        state.store.create_loupist(&owner).unwrap();
        let mut chat = crate::commands::tests::chat("chat-host", &owner.id, 1);
        state.store.create_chat(&chat).unwrap();

        let mut host_msg = crate::test_fixtures::chat_message(
            "reply-host",
            crate::domain::ChatRole::Assistant,
            "Finalizing saved Memory.",
        );
        host_msg.host_composed = true;
        host_msg.execution_model = None;
        chat.messages.push(host_msg);
        chat.updated_at_ms = 20;

        let empty_err = state.store.replace_chat_with(
            &crate::commands::tests::chat("chat-host", &owner.id, 1),
            &chat,
            |tx| {
                write_chat_learning_report(
                    tx,
                    &chat,
                    "reply-host",
                    true,
                    Vec::new(),
                    Vec::new(),
                    Vec::new(),
                    Vec::new(),
                    &BTreeSet::new(),
                    None,
                    Vec::new(),
                    None,
                    Vec::new(),
                    InterfaceLocale::Korean,
                )?;
                Ok(())
            },
        );
        assert!(matches!(
            empty_err,
            Err(crate::store::StoreError::Invalid(_))
        ));

        let mut committed = None;
        state
            .store
            .replace_chat_with(
                &crate::commands::tests::chat("chat-host", &owner.id, 1),
                &chat,
                |tx| {
                    committed = Some(write_chat_learning_report(
                        tx,
                        &chat,
                        "reply-host",
                        true,
                        vec![change("Lens", "create", "Margin Note")],
                        Vec::new(),
                        Vec::new(),
                        Vec::new(),
                        &BTreeSet::new(),
                        None,
                        Vec::new(),
                        None,
                        Vec::new(),
                        InterfaceLocale::Korean,
                    )?);
                    Ok(())
                },
            )
            .unwrap();
        let completed = committed.unwrap();
        assert!(completed.host_composed);
        assert_eq!(completed.content, "\"Margin Note\" 항목을 저장했습니다.");
        assert_eq!(completed.memory_update.as_ref().unwrap().changes.len(), 1);
    }
}
