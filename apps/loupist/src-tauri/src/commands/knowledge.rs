pub(crate) mod as_of;
mod chat_reads;
pub(crate) mod entity_figures;
mod evidence_origin;
pub(in crate::commands) use evidence_origin::{
    project_artifact_memory, project_chat_memory, retained_web_payload, saved_source_text,
};
pub(crate) mod followed;
pub(crate) mod journal;
pub(crate) mod lens_archive;
pub(crate) mod lens_edit;
pub(crate) mod memory_controls;
pub(crate) mod memory_usage;
pub(crate) mod method_learning;
pub(crate) mod principles;
pub(crate) mod world_restore;
pub(crate) mod world_schema;
pub(crate) mod world_setup;
pub(crate) mod world_storage;
pub(crate) use followed::{sync_followed_assets, FollowedSync};
pub(crate) use world_setup::{
    follow_recommended_world_model, follow_recommended_world_models,
    follow_recommended_world_models_quietly, initialize_new_world, release_unknown_world_models,
};
#[cfg(test)]
pub(crate) use world_setup::{set_world_model_for_test, world_model_for_test};
pub(crate) mod source_export;
mod source_presentation;
pub(crate) mod source_selection;
pub(super) use chat_reads::*;
mod selected_references;
#[cfg(test)]
pub(in crate::commands) use selected_references::selected_reference_hints;
pub(super) use selected_references::{
    attach_selected_references, resolve_handoff_pins, selected_references_for_turn,
    validate_selected_references,
};
mod learning;
pub(super) use learning::*;
pub(crate) mod inspector_as_of;
pub(crate) mod working_notes;
use serde::{Deserialize, Serialize};
use tauri::State;
pub(super) use working_notes::{
    attach_working_context, current_working_context, read_working_context,
    validate_working_note_revision,
};

use crate::app::{AppState, CommandError};
use crate::knowledge::{
    present_world, BindingRole, BlobStore, ClaimStatus, Coverage, KnowledgeError, OwnedRecord,
    ReadinessNote, RecordKind, SourceRecordPayload, WorldGraphQuery, WorldGraphView, JOB_QUEUED,
};
use crate::runs::maintenance::{ActivityLease, MaintenanceActivityKind};

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnowledgeCatalogRequest {
    pub loupist_id: String,
}

/// Row count and the first and last period of a table Source. Absent unless
/// the object's leading column is a date or a fiscal period. Nothing here is stored.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeTablePreviewDto {
    pub rows: usize,
    pub first: String,
    pub last: String,
}

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeObjectRefDto {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub origin: Option<crate::custom_connections::taint::CustomOrigin>,
    /// A table Source's row count and the span of its leading period column.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub table: Option<KnowledgeTablePreviewDto>,
    pub summary: Option<String>,
    pub origin_label: Option<String>,
    pub acquired_at: Option<crate::knowledge::TimePoint>,
    pub publication_time: Option<crate::knowledge::TimePoint>,
    pub processing: Option<crate::knowledge::SourceProcessing>,
    pub id: String,
    pub title: String,
    /// A Source the host wrote keeps an English title; the interface shows this key.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub title_key: Option<&'static str>,
    /// Material the user pasted into a Chat (`SourceClass::UserProvided`).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub user_provided: bool,
}

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeRecordSummaryDto {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub title_key: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub summary: Option<String>,
    pub lens_kind: Option<crate::knowledge::lens_page::LensKind>,
    pub record_id: String,
    pub kind: RecordKind,
    pub title: String,
    pub revision_id: String,
    pub revision_digest: String,
    pub learned: bool,
    pub read_only: bool,
    pub indexing_state: String,
    pub objects: Vec<KnowledgeObjectRefDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub updated_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub archived: bool,
}

fn is_false(value: &bool) -> bool {
    !value
}

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeCatalogDto {
    pub loupist_id: String,
    /// Opaque token for the expensive Map projection, apart from queue status.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub map_content_version: Option<String>,
    pub worlds: Vec<KnowledgeRecordSummaryDto>,
    pub lenses: Vec<KnowledgeRecordSummaryDto>,
    pub sources: Vec<KnowledgeRecordSummaryDto>,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(optional_fields = nullable))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnowledgeSourceReadRequest {
    pub loupist_id: String,
    pub record_id: String,
    pub revision_id: String,
    pub source_id: Option<String>,
    pub span_id: Option<String>,
    pub purpose: String,
    pub world_record_id: Option<String>,
    pub world_revision_id: Option<String>,
    pub figure: Option<SourceFigureRequest>,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceFigureRequest {
    pub thread_id: String,
    pub message_id: String,
    pub evidence_id: String,
    /// Zero-based index among the answer's evidence links.
    pub link_index: u32,
}

#[derive(Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum SourceFigureFailure {
    AnswerUnavailable,
    EvidenceMismatch,
    MarkUnavailable,
}

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SourceSpanViewDto {
    pub span_id: String,
    pub selector: String,
    pub context_note: String,
    pub media_type: String,
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub presentation: Option<source_presentation::SourcePresentationDto>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SourceDetailDto {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub figure_failure: Option<SourceFigureFailure>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub origin: Option<crate::custom_connections::taint::CustomOrigin>,
    pub related_claims: Vec<crate::knowledge::SourceWorldClaim>,
    pub processing: Option<crate::knowledge::SourceProcessing>,
    pub source_id: String,
    pub record_id: String,
    pub revision_id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub title_key: Option<&'static str>,
    pub source_class: String,
    pub origin_label: String,
    pub coverage: String,
    pub material: String,
    pub verification: String,
    pub derivation: Option<String>,
    pub spans: Vec<SourceSpanViewDto>,
    pub selected_span_id: Option<String>,
    pub publication_time: Option<crate::knowledge::TimePoint>,
    pub acquired_at: Option<crate::knowledge::TimePoint>,
    /// Where a user-provided Source was pasted and what the user stated about it.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub provided: Option<crate::knowledge::ProvidedOrigin>,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(optional_fields = nullable))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnowledgeLensReadRequest {
    pub loupist_id: String,
    pub record_id: String,
    #[serde(default)]
    pub revision_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnowledgeLensPagesForNodeRequest {
    pub loupist_id: String,
    pub node_id: String,
    /// The notes as they stood at the end of this day (`YYYY-MM-DD`), as the
    /// World query's `asOf` reads World; a later day fails with `as_of_future`.
    #[serde(default)]
    #[cfg_attr(test, ts(optional))]
    pub as_of: Option<String>,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnowledgeConnectionRequest {
    pub loupist_id: String,
    pub connection_id: String,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemorySectionForgetRequest {
    pub loupist_id: String,
    pub record_id: String,
    pub key: String,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryOpUndoRequest {
    pub loupist_id: String,
    pub op_id: String,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryMessageUndoRequest {
    pub loupist_id: String,
    pub message_id: String,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryLearnedRequest {
    pub loupist_id: String,
    pub message_ids: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(optional_fields = nullable))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnowledgeResearchSearchRequest {
    pub loupist_id: String,
    pub query: Option<String>,
    pub claim_id: Option<String>,
    pub notes_only: Option<bool>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct KnowledgePinDto {
    pub kind: String,
    pub loupist_id: String,
    pub record_id: Option<String>,
    pub revision_id: Option<String>,
    pub object_id: String,
    pub span_id: Option<String>,
    pub label: String,
}

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ResearchRecordDto {
    pub id: String,
    pub chat_id: Option<String>,
    pub title: String,
    pub summary: Option<String>,
    pub recorded_at: String,
    pub journal: Option<ResearchJournalDto>,
    pub inputs: Vec<KnowledgePinDto>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ResearchJournalDto {
    pub section_id: String,
    pub conclusion: String,
    pub uncertainty: Option<String>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeResearchPageDto {
    pub loupist_id: String,
    pub records: Vec<ResearchRecordDto>,
}

#[derive(Debug, Clone)]
pub(super) struct HostReadRequest {
    pub scope: String,
    pub record_id: String,
    pub revision_id: Option<String>,
    pub span_id: Option<String>,
    pub search: String,
    pub center_node_id: Option<String>,
    pub center_claim_id: Option<String>,
    pub kinds: Vec<String>,
    pub relations: Vec<String>,
    pub binding_roles: Vec<String>,
    pub statuses: Vec<String>,
    pub node_limit: Option<u32>,
    pub edge_limit: Option<u32>,
    pub byte_limit: Option<u32>,
    pub lens_status: String,
    /// An as-of cutoff: a World view keeps only relationships published by then.
    pub as_of: Option<chrono::NaiveDate>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct WorldQueryDto {
    #[serde(flatten)]
    pub view: WorldGraphView,
    pub origin_label: String,
    pub applied_cursor: Option<String>,
    /// What the query's `asOf` left out; absent without one.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub as_of_report: Option<crate::knowledge::WorldAsOfReport>,
}

#[tauri::command(async)]
pub fn knowledge_catalog(
    request: KnowledgeCatalogRequest,
    state: State<'_, AppState>,
) -> Result<KnowledgeCatalogDto, CommandError> {
    catalog(state.inner(), request)
}

#[tauri::command(async)]
pub fn knowledge_growth_events(
    request: crate::knowledge::GrowthEventsQuery,
    state: State<'_, AppState>,
) -> Result<crate::knowledge::GrowthEventsPage, CommandError> {
    admit(state.inner(), &request.loupist_id)?;
    with_loupist_knowledge(state.inner(), &request.loupist_id, |tx, blobs| {
        crate::knowledge::KnowledgeWrite::bind(tx, blobs).growth_events(&request)
    })
}

/// Where method learning stands for a Loupist and why it waits.
#[tauri::command(async)]
pub fn knowledge_learning_state(
    request: KnowledgeCatalogRequest,
    state: State<'_, AppState>,
) -> Result<crate::knowledge::learning::LearningState, CommandError> {
    admit(state.inner(), &request.loupist_id)?;
    crate::knowledge::learning::read_state(
        &state.store,
        &request.loupist_id,
        crate::commands::now_ms(),
    )
    .map_err(map_knowledge)
}

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LearningPublicationRequest {
    loupist_id: String,
    record_id: String,
}

/// The current successful publication of one owned Lens method.
#[tauri::command(async)]
pub fn knowledge_learning_publication(
    request: LearningPublicationRequest,
    state: State<'_, AppState>,
) -> Result<Option<crate::knowledge::learning::LearningPublication>, CommandError> {
    admit(state.inner(), &request.loupist_id)?;
    with_loupist_knowledge(&state, &request.loupist_id, |tx, _| {
        crate::knowledge::learning::latest_publication(
            tx,
            &request.loupist_id,
            &request.record_id,
            None,
        )
    })
}

#[tauri::command(async)]
pub fn knowledge_world_query(
    request: WorldGraphQuery,
    state: State<'_, AppState>,
) -> Result<WorldQueryDto, CommandError> {
    world_query(state.inner(), request)
}

#[tauri::command(async)]
pub fn knowledge_map(
    request: crate::knowledge::KnowledgeMapQuery,
    state: State<'_, AppState>,
) -> Result<crate::knowledge::KnowledgeMap, CommandError> {
    map(state.inner(), request)
}

pub(crate) fn map(
    state: &AppState,
    request: crate::knowledge::KnowledgeMapQuery,
) -> Result<crate::knowledge::KnowledgeMap, CommandError> {
    admit(state, &request.loupist_id)?;
    let cutoff = as_of::Cutoff::requested(request.as_of.as_deref())?;
    let context = state
        .store
        .map_context(&request.loupist_id)
        .map_err(super::map_store)?;
    read_loupist_knowledge(state, &request.loupist_id, |tx, blobs| {
        let write = crate::knowledge::KnowledgeWrite::bind(tx, blobs);
        let Some(cutoff) = cutoff else {
            return write.map(&request, &context, None);
        };
        // The unchanged map code, on World as the one cutoff projection
        // leaves it; Lens, Journal and learning follow the recorded rule.
        let projected =
            crate::knowledge::world_changes::world_head_revision(tx, &request.loupist_id)?
                .map(|revision| as_of::world_as_of(&write, &request.loupist_id, &revision, cutoff))
                .transpose()?;
        let recorded = |at: i64| cutoff.recorded(at);
        let (world, report) = match projected {
            Some(projected) => (Some(projected.body), projected.report),
            None => (
                None,
                crate::knowledge::WorldAsOfReport {
                    facts: 0,
                    sources: 0,
                },
            ),
        };
        let mut map = write.map(
            &request,
            &context,
            Some(crate::knowledge::MapAsOf {
                world: world.unwrap_or_else(empty_world),
                recorded: &recorded,
                recorded_through_ms: crate::local_time::end_of_local_day_ms(cutoff.0),
            }),
        )?;
        map.as_of_report = Some(report);
        Ok(map)
    })
}

fn empty_world() -> crate::knowledge::WorldSnapshotBody {
    crate::knowledge::WorldSnapshotBody {
        nodes: Vec::new(),
        claims: Vec::new(),
        annotations: Vec::new(),
        relation_vocabulary: Vec::new(),
        temporal: Default::default(),
    }
}

#[tauri::command(async)]
pub fn knowledge_source_read(
    request: KnowledgeSourceReadRequest,
    state: State<'_, AppState>,
) -> Result<SourceDetailDto, CommandError> {
    source_read(state.inner(), request)
}

#[tauri::command(async)]
pub fn knowledge_lens_read(
    request: KnowledgeLensReadRequest,
    state: State<'_, AppState>,
) -> Result<crate::knowledge::PageRead, CommandError> {
    lens_read(state.inner(), request)
}

#[tauri::command(async)]
pub fn knowledge_lens_pages_for_node(
    request: KnowledgeLensPagesForNodeRequest,
    state: State<'_, AppState>,
) -> Result<Vec<crate::knowledge::PageSummary>, CommandError> {
    inspector_as_of::lens_pages_for_node(state.inner(), request)
}

fn connection_set_status(
    state: &AppState,
    request: &KnowledgeConnectionRequest,
    status: crate::knowledge::ConnectionStatus,
) -> Result<crate::knowledge::ConnectionView, CommandError> {
    let _activity = admit_mutation(state, &request.loupist_id)?;
    with_loupist_knowledge(state, &request.loupist_id, |tx, blobs| {
        crate::knowledge::KnowledgeWrite::bind(tx, blobs).connection_set_status(
            &request.loupist_id,
            &request.connection_id,
            status,
            crate::commands::now_ms(),
        )
    })
}

#[tauri::command(async)]
pub fn knowledge_connection_dismiss(
    request: KnowledgeConnectionRequest,
    state: State<'_, AppState>,
) -> Result<crate::knowledge::ConnectionView, CommandError> {
    connection_set_status(
        &state,
        &request,
        crate::knowledge::ConnectionStatus::Dismissed,
    )
}

#[tauri::command(async)]
pub fn memory_section_forget(
    request: MemorySectionForgetRequest,
    state: State<'_, AppState>,
) -> Result<crate::knowledge::PageRead, CommandError> {
    let _activity = admit_mutation(&state, &request.loupist_id)?;
    with_loupist_knowledge(&state, &request.loupist_id.clone(), |tx, blobs| {
        crate::knowledge::KnowledgeWrite::bind(tx, blobs).forget_section(
            &request.loupist_id,
            &request.record_id,
            &request.key,
            crate::commands::now_ms(),
        )
    })
}

#[tauri::command(async)]
pub fn memory_message_undo(
    request: MemoryMessageUndoRequest,
    state: State<'_, AppState>,
) -> Result<crate::knowledge::MessageUndo, CommandError> {
    let _activity = admit_mutation(&state, &request.loupist_id)?;
    with_loupist_knowledge(&state, &request.loupist_id.clone(), |tx, blobs| {
        crate::knowledge::KnowledgeWrite::bind(tx, blobs).undo_message(
            &request.loupist_id,
            &request.message_id,
            crate::commands::now_ms(),
        )
    })
}

#[tauri::command(async)]
pub fn memory_op_undo(
    request: MemoryOpUndoRequest,
    state: State<'_, AppState>,
) -> Result<crate::knowledge::PageRead, CommandError> {
    let _activity = admit_mutation(&state, &request.loupist_id)?;
    with_loupist_knowledge(&state, &request.loupist_id.clone(), |tx, blobs| {
        crate::knowledge::KnowledgeWrite::bind(tx, blobs).undo_op(
            &request.loupist_id,
            &request.op_id,
            crate::commands::now_ms(),
        )
    })
}

#[tauri::command(async)]
pub fn memory_learned(
    request: MemoryLearnedRequest,
    state: State<'_, AppState>,
) -> Result<Vec<crate::knowledge::LearnedDigest>, CommandError> {
    if request.message_ids.len() > 64 {
        return Err(CommandError::invalid("at most 64 messages per request"));
    }
    learned_digests(&state, &request.loupist_id, &request.message_ids)
}

pub(crate) fn learned_digests(
    state: &AppState,
    loupist_id: &str,
    message_ids: &[String],
) -> Result<Vec<crate::knowledge::LearnedDigest>, CommandError> {
    admit(state, loupist_id)?;
    with_loupist_knowledge(state, loupist_id, |tx, blobs| {
        crate::knowledge::KnowledgeWrite::bind(tx, blobs).learned_digest(loupist_id, message_ids)
    })
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnowledgeLensSearchRequest {
    pub loupist_id: String,
    pub query: String,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub kinds: Vec<crate::knowledge::lens_page::LensKind>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LensSearchHitDto {
    pub record_id: String,
    pub revision_id: String,
    pub kind: crate::knowledge::lens_page::LensKind,
    pub title: String,
    pub summary: String,
    pub snippet: String,
}

#[tauri::command(async)]
pub fn knowledge_lens_search(
    request: KnowledgeLensSearchRequest,
    state: State<'_, AppState>,
) -> Result<Vec<LensSearchHitDto>, CommandError> {
    lens_search(state.inner(), request)
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnowledgeJournalReadRequest {
    pub loupist_id: String,
    pub journal_id: String,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnowledgeJournalSourceReadRequest {
    pub loupist_id: String,
    pub journal_id: String,
    pub receipt_id: String,
}

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct JournalSourceReadDto {
    pub media_type: String,
    pub byte_length: usize,
    pub text: Option<String>,
    pub pinned: crate::knowledge::JournalSourceInput,
}

#[tauri::command(async)]
pub fn knowledge_journal_read(
    request: KnowledgeJournalReadRequest,
    state: State<'_, AppState>,
) -> Result<crate::knowledge::JournalRecord, CommandError> {
    journal_read(state.inner(), request)
}

pub(crate) fn journal_read(
    state: &AppState,
    request: KnowledgeJournalReadRequest,
) -> Result<crate::knowledge::JournalRecord, CommandError> {
    admit(state, &request.loupist_id)?;
    with_loupist_knowledge(state, &request.loupist_id.clone(), |tx, blobs| {
        crate::knowledge::KnowledgeWrite::bind(tx, blobs)
            .get_journal(&request.loupist_id, &request.journal_id)
    })
}

#[tauri::command(async)]
pub fn knowledge_journal_source_read(
    request: KnowledgeJournalSourceReadRequest,
    state: State<'_, AppState>,
) -> Result<JournalSourceReadDto, CommandError> {
    journal_source_read(state.inner(), request)
}

pub(crate) fn journal_source_read(
    state: &AppState,
    request: KnowledgeJournalSourceReadRequest,
) -> Result<JournalSourceReadDto, CommandError> {
    admit(state, &request.loupist_id)?;
    let (bytes, media_type, pinned) =
        with_loupist_knowledge(state, &request.loupist_id.clone(), |tx, blobs| {
            crate::knowledge::KnowledgeWrite::bind(tx, blobs).read_journal_source(
                &request.loupist_id,
                &request.journal_id,
                &request.receipt_id,
            )
        })?;
    if bytes.len() > 1_000_000 {
        return Err(CommandError::invalid("journal source is too large"));
    }
    let byte_length = bytes.len();
    let text = String::from_utf8(bytes).ok();
    Ok(JournalSourceReadDto {
        media_type,
        byte_length,
        text,
        pinned,
    })
}

#[tauri::command(async)]
pub fn knowledge_research_search(
    request: KnowledgeResearchSearchRequest,
    state: State<'_, AppState>,
) -> Result<KnowledgeResearchPageDto, CommandError> {
    research_search(state.inner(), request)
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(optional_fields = nullable))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnowledgeSourceRetainRequest {
    pub loupist_id: String,
    pub title: String,
    pub origin_locator: String,
    pub coverage: String,
    pub publication_time: Option<crate::knowledge::TimePoint>,
    pub text: String,
    #[serde(default)]
    pub file: Option<KnowledgeSourceFile>,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnowledgeSourceFile {
    pub media_type: String,
    pub file_name: String,
    pub bytes_base64: String,
}

fn acceptable_media_type(value: &str) -> bool {
    (3..=128).contains(&value.len())
        && value.contains('/')
        && value
            .bytes()
            .all(|byte| byte.is_ascii_graphic() && byte != b' ')
}

fn source_retain_request(
    request: KnowledgeSourceRetainRequest,
    at_ms: i64,
) -> Result<crate::knowledge::RetainNewSource, CommandError> {
    let coverage = match request.coverage.as_str() {
        "included_full" => Coverage::IncludedFull,
        "included_excerpt" => Coverage::IncludedExcerpt,
        "metadata_only" => Coverage::MetadataOnly,
        _ => return Err(CommandError::invalid("coverage is invalid")),
    };
    let (bytes, media_type, document_id, context_note, source_class) =
        if let Some(file) = request.file {
            if !request.text.is_empty() {
                return Err(CommandError::invalid(
                    "send pasted text or one original file, not both",
                ));
            }
            if !coverage.retains_bytes() {
                return Err(CommandError::invalid(
                    "an original file needs included coverage",
                ));
            }
            let decoded = base64::Engine::decode(
                &base64::engine::general_purpose::STANDARD,
                file.bytes_base64.trim(),
            )
            .map_err(|_| CommandError::invalid("file bytes are invalid"))?;
            if decoded.is_empty() || decoded.len() > crate::knowledge::MAX_BLOB_BYTES {
                return Err(CommandError::invalid("file is outside the retain limit"));
            }
            let media_type = file.media_type.trim().to_string();
            if !acceptable_media_type(&media_type) {
                return Err(CommandError::invalid("file media type is invalid"));
            }
            let document_id = format!("file-{}", crate::util::sha256(file.file_name.as_bytes()));
            (
                decoded,
                media_type,
                document_id,
                "Original file bytes".to_string(),
                crate::knowledge::SourceClass::UserFile,
            )
        } else {
            (
                request.text.into_bytes(),
                "text/plain".to_string(),
                "imported-text".to_string(),
                "Exact imported text".to_string(),
                crate::knowledge::SourceClass::UserStatement,
            )
        };
    let material = if coverage.retains_bytes() {
        Some(crate::knowledge::RetainMaterial {
            media_type,
            role: if coverage == Coverage::IncludedExcerpt {
                crate::knowledge::RepresentationRole::Excerpt
            } else {
                crate::knowledge::RepresentationRole::Original
            },
            document_id,
            parser_version: None,
            parent_representation_id: None,
            input_span_ids: Vec::new(),
            selector: crate::knowledge::Selector::ByteRange {
                start: 0,
                end: bytes.len() as u64,
            },
            context_note,
            bytes,
        })
    } else {
        None
    };
    Ok(crate::knowledge::RetainNewSource {
        origin: None,
        loupist_id: request.loupist_id,
        at_ms,
        title: request.title,
        source_class,
        origin_locator: request.origin_locator,
        provider_identity: "user".to_string(),
        authorship: crate::knowledge::Authorship::User,
        coverage,
        origin_chat_id: None,
        request_ref: None,
        declared_digest: None,
        publication_time: request.publication_time,
        material,
    })
}

#[tauri::command(async)]
pub fn knowledge_source_retain(
    request: KnowledgeSourceRetainRequest,
    state: State<'_, AppState>,
) -> Result<crate::knowledge::RetainedSource, CommandError> {
    let _activity = admit_mutation(state.inner(), &request.loupist_id)?;
    let retain = source_retain_request(request, crate::commands::now_ms())?;
    let saved = with_loupist_knowledge(state.inner(), &retain.loupist_id.clone(), |tx, blobs| {
        let write = crate::knowledge::KnowledgeWrite::bind(tx, blobs);
        let loupist_id = retain.loupist_id.clone();
        let settings = crate::knowledge::load_settings(tx, &loupist_id)?;
        let saved = write.retain_new_source(retain)?;
        write.enqueue_source_world(&loupist_id, &saved, &settings, crate::commands::now_ms())?;
        Ok(saved)
    })?;
    state.graph.wake();
    Ok(saved)
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnowledgeGraphJobRequest {
    pub loupist_id: String,
    pub job_id: String,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnowledgeGraphRetrySourceRequest {
    pub loupist_id: String,
    pub record_id: String,
}

/// "Continue all": the Sources the user's confirmation counted and the
/// request allowance it named for each.
#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnowledgeGraphRetrySourcesRequest {
    pub loupist_id: String,
    pub record_ids: Vec<String>,
    pub max_llm_calls: u32,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnowledgeGraphLoupistRequest {
    pub loupist_id: String,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnowledgeGraphPauseRequest {
    pub loupist_id: String,
    pub paused: bool,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnowledgeGraphSettingsRequest {
    pub loupist_id: String,
    pub settings: crate::knowledge::GraphPublicSettings,
}

fn load_graph_settings(
    state: &AppState,
    loupist_id: &str,
) -> Result<crate::knowledge::GraphProcessingSettings, CommandError> {
    read_loupist_knowledge(state, loupist_id, |tx, _| {
        crate::knowledge::load_settings(tx, loupist_id)
    })
}

fn graph_settings_view(
    state: &AppState,
    loupist_id: &str,
    settings: &crate::knowledge::GraphProcessingSettings,
) -> Result<crate::knowledge::GraphProcessingView, CommandError> {
    let model = settings
        .helper_model_profile_id
        .as_deref()
        .and_then(|id| state.full_model_catalog().ok()?.resolve(id).ok());
    let resolved_recommended = crate::providers::world_defaults::WorldModels::load(state)
        .ok()
        .map(|models| models.resolve_recommended(Some(loupist_id)));
    let recommended = resolved_recommended
        .as_ref()
        .and_then(|res| res.model.clone());
    let follows_list =
        settings.world_model_choice == crate::knowledge::WorldModelChoice::Recommended;
    let unsupported_isolation = model.as_ref().is_some_and(|model| {
        !crate::providers::inference::supports_isolated_inference(&model.provider)
    });
    let ready = model.as_ref().and_then(|model| {
        crate::providers::inference::ProviderInferenceService::from_state(state)
            .ok()?
            .readiness(&model.provider, &model.model)
            .ok()
    });
    let (fast_model_status, fast_model_note) = if let Some((fast_provider, fast_model)) =
        settings.fast_model_route()
    {
        let fast_catalog = state
            .full_model_catalog()
            .ok()
            .and_then(|c| c.resolve(&format!("{fast_provider}/{fast_model}")).ok());
        let fast_ready = crate::providers::inference::ProviderInferenceService::from_state(state)
            .ok()
            .and_then(|svc| svc.readiness(fast_provider, fast_model).ok());
        let hold = crate::providers::status::background_hold(
            &state.store,
            fast_provider,
            crate::commands::now_ms(),
        );
        if fast_catalog.is_some()
            && crate::providers::inference::supports_isolated_inference(fast_provider)
            && fast_ready.as_ref().is_some_and(|r| r.available)
            && hold == crate::providers::status::BackgroundHold::Clear
        {
            (Some("ready".into()), None)
        } else {
            let note = if fast_catalog.is_none()
                || !crate::providers::inference::supports_isolated_inference(fast_provider)
            {
                Some(ReadinessNote::ModelUnavailable)
            } else {
                fast_ready
                    .as_ref()
                    .and_then(|r| r.reason)
                    .map(ReadinessNote::Provider)
                    .or(Some(ReadinessNote::Provider(
                        crate::providers::inference::UnreadyReason::AccountWaiting,
                    )))
            };
            (Some("falling_back_to_main".into()), note)
        }
    } else {
        (None, None)
    };
    let recovery = read_loupist_knowledge(state, loupist_id, |tx, _| {
        crate::knowledge::recovery_status(tx, loupist_id)
    })?;
    let status = if let Some(recovery) = recovery {
        recovery
    } else if !settings.enrichment_enabled {
        "disabled"
    } else if settings.paused {
        "paused"
    } else if settings.helper_model_profile_id.is_none() {
        "model_required"
    } else if model.is_none() || unsupported_isolation {
        "model_unavailable"
    } else if !state.graph.runtime_available() {
        "runtime_unavailable"
    } else if ready.as_ref().is_none_or(|ready| !ready.available) {
        "provider_disconnected"
    } else {
        "ready"
    };
    // With no AI account at all, World waits for one, not for another model.
    // A Recommended model waiting for an account already says it waits for one.
    let no_account = matches!(
        status,
        "model_required" | "model_unavailable" | "provider_disconnected"
    ) && !(status == "model_required" && follows_list)
        && state
            .selection_catalog()
            .is_ok_and(|snapshot| !snapshot.any_account_connected());
    Ok(crate::knowledge::GraphProcessingView {
        helper_provider: settings.helper_provider.clone(),
        settings: settings.public_settings(),
        readiness: crate::knowledge::GraphReadiness {
            status: status.into(),
            note: match status {
                _ if no_account => Some(ReadinessNote::NoAccount),
                "reconciliation_required" => Some(ReadinessNote::RecoveryRequired),
                "recovering" => Some(ReadinessNote::Recovering),
                "runtime_unavailable" => Some(ReadinessNote::RuntimeUnavailable),
                "model_required" if follows_list => Some(ReadinessNote::AwaitingProvider),
                "model_required" => Some(ReadinessNote::ChooseModel),
                "model_unavailable" if unsupported_isolation => Some(ReadinessNote::Provider(
                    crate::providers::inference::UnreadyReason::IsolationUnsupported,
                )),
                "model_unavailable" => Some(ReadinessNote::ModelUnavailable),
                "provider_disconnected" => Some(
                    ready
                        .as_ref()
                        .and_then(|ready| ready.reason)
                        .map_or(ReadinessNote::ConnectProvider, ReadinessNote::Provider),
                ),
                _ => None,
            },
            provider_name: ready
                .as_ref()
                .and_then(|ready| ready.provider_label.clone()),
            model_name: model.as_ref().map(|model| model.name.clone()),
            auth_kind: ready.and_then(|ready| ready.auth_kind),
            fallback_from_provider: follows_list
                .then(|| {
                    resolved_recommended
                        .as_ref()
                        .and_then(|r| r.fallback_from_provider.clone())
                })
                .flatten(),
            fallback_from_label: follows_list
                .then(|| {
                    resolved_recommended
                        .as_ref()
                        .and_then(|r| r.fallback_from_label.clone())
                })
                .flatten(),
            fast_model_status,
            fast_model_note,
        },
        recommended: recommended.map(|model| crate::knowledge::RecommendedWorldModel {
            model_profile_id: model.profile_id,
            thinking_level: model.thinking_level,
            run_options: model.run_options,
        }),
    })
}

#[tauri::command(async)]
pub fn knowledge_graph_job(
    request: KnowledgeGraphJobRequest,
    state: State<'_, AppState>,
) -> Result<crate::knowledge::GraphJobView, CommandError> {
    admit(state.inner(), &request.loupist_id)?;
    let mut job = read_loupist_knowledge(state.inner(), &request.loupist_id, |tx, _| {
        crate::knowledge::get_processing_job(tx, &request.loupist_id, &request.job_id)
    })?;
    if job.status == JOB_QUEUED {
        job.hold = queued_holds(state.inner(), &request.loupist_id).remove(&job.job_id);
    }
    Ok(job)
}

pub(crate) fn host_world_jobs(
    state: &AppState,
    loupist_id: &str,
) -> Result<serde_json::Value, CommandError> {
    admit(state, loupist_id)?;
    let mut jobs = read_loupist_knowledge(state, loupist_id, |tx, _| {
        crate::knowledge::list_jobs(tx, loupist_id)
    })?;
    let mut queued = jobs
        .iter_mut()
        .filter(|job| job.status == JOB_QUEUED)
        .peekable();
    if queued.peek().is_some() {
        let holds = queued_holds(state, loupist_id);
        for job in queued {
            job.hold = holds.get(&job.job_id).cloned();
        }
    }
    serde_json::to_value(jobs).map_err(|error| CommandError::internal(error.to_string()))
}

#[tauri::command(async)]
pub fn knowledge_graph_recover(
    request: KnowledgeGraphLoupistRequest,
    state: State<'_, AppState>,
) -> Result<crate::knowledge::GraphProcessingView, CommandError> {
    let _activity = admit_mutation(state.inner(), &request.loupist_id)?;
    if !state.graph.runtime_available() {
        return Err(CommandError::invalid(
            "World processing is unavailable. Update or reinstall the app to restore it.",
        ));
    }
    with_loupist_knowledge(state.inner(), &request.loupist_id.clone(), |tx, blobs| {
        crate::knowledge::recover_world(tx, blobs, &request.loupist_id, crate::commands::now_ms())
    })?;
    state.graph.wake();
    graph_settings_view(
        state.inner(),
        &request.loupist_id,
        &load_graph_settings(state.inner(), &request.loupist_id)?,
    )
}

fn world_worker_unavailable() -> CommandError {
    CommandError::new(crate::app::CommandErrorCode::WorldWorkerUnavailable, "")
}

#[tauri::command(async)]
pub fn knowledge_graph_retry_source(
    request: KnowledgeGraphRetrySourceRequest,
    state: State<'_, AppState>,
) -> Result<crate::knowledge::GraphJobView, CommandError> {
    let _activity = admit_mutation(state.inner(), &request.loupist_id)?;
    if !state.graph.runtime_available() {
        return Err(world_worker_unavailable());
    }
    let job = crate::knowledge::retry_admitted_source(
        state.inner().store.as_ref(),
        &request.loupist_id,
        &request.record_id,
        crate::commands::now_ms(),
    )
    .map_err(map_knowledge)?;
    state.graph.wake();
    Ok(job)
}

/// One confirmed step for every Source paused at the request limit: the same
/// retry as each Source's Try again ([`crate::knowledge::retry_sources_processing`]).
#[tauri::command(async)]
pub fn knowledge_graph_retry_sources(
    request: KnowledgeGraphRetrySourcesRequest,
    state: State<'_, AppState>,
) -> Result<crate::knowledge::SourcesRetried, CommandError> {
    let _activity = admit_mutation(state.inner(), &request.loupist_id)?;
    if !state.graph.runtime_available() {
        return Err(world_worker_unavailable());
    }
    let retried = with_loupist_knowledge(state.inner(), &request.loupist_id.clone(), |tx, _| {
        let settings = crate::knowledge::load_settings(tx, &request.loupist_id)?;
        crate::knowledge::retry_sources_processing(
            tx,
            &settings,
            &request.loupist_id,
            &request.record_ids,
            request.max_llm_calls,
        )
    })?;
    if retried.continued > 0 {
        state.graph.wake();
    }
    Ok(retried)
}

#[tauri::command(async)]
pub fn knowledge_graph_pause(
    request: KnowledgeGraphPauseRequest,
    state: State<'_, AppState>,
) -> Result<crate::knowledge::GraphProcessingView, CommandError> {
    let _activity = admit_mutation(state.inner(), &request.loupist_id)?;
    let settings =
        with_loupist_knowledge(state.inner(), &request.loupist_id.clone(), |tx, blobs| {
            let mut settings = crate::knowledge::load_settings(tx, &request.loupist_id)?;
            if request.paused {
                crate::knowledge::pause_processing(tx, &mut settings, &request.loupist_id)?;
            } else {
                crate::knowledge::resume_processing(tx, &mut settings, &request.loupist_id)?;
                crate::knowledge::KnowledgeWrite::bind(tx, blobs).enqueue_existing_sources(
                    &request.loupist_id,
                    &settings,
                    crate::commands::now_ms(),
                )?;
            }
            crate::knowledge::store_settings(tx, &request.loupist_id, &settings)?;
            Ok(settings)
        })?;
    if !request.paused {
        state.graph.wake();
    }
    graph_settings_view(state.inner(), &request.loupist_id, &settings)
}

#[tauri::command(async)]
pub fn knowledge_graph_settings_get(
    request: KnowledgeGraphLoupistRequest,
    state: State<'_, AppState>,
) -> Result<crate::knowledge::GraphProcessingView, CommandError> {
    graph_settings(state.inner(), &request.loupist_id)
}

pub(crate) fn graph_settings(
    state: &AppState,
    loupist_id: &str,
) -> Result<crate::knowledge::GraphProcessingView, CommandError> {
    admit(state, loupist_id)?;
    // What the status names is the model the next job uses.
    if follow_recommended_world_model(state, loupist_id).is_err() {
        eprintln!("Could not update the recommended World model for {loupist_id}");
    }
    graph_settings_view(state, loupist_id, &load_graph_settings(state, loupist_id)?)
}

#[tauri::command(async)]
pub fn knowledge_graph_settings_set(
    request: KnowledgeGraphSettingsRequest,
    state: State<'_, AppState>,
) -> Result<crate::knowledge::GraphProcessingView, CommandError> {
    set_graph_settings(state.inner(), request)
}

pub(crate) fn set_graph_settings(
    state: &AppState,
    request: KnowledgeGraphSettingsRequest,
) -> Result<crate::knowledge::GraphProcessingView, CommandError> {
    let _activity = admit_mutation(state, &request.loupist_id)?;
    let model = match request.settings.world_model_choice {
        crate::knowledge::WorldModelChoice::Chosen => {
            let id = request
                .settings
                .helper_model_profile_id
                .as_deref()
                .ok_or_else(|| CommandError::invalid("Choose a World model"))?;
            let model = state.full_model_catalog()?.resolve(id)?;
            model.validate_thinking_level(&request.settings.thinking_level)?;
            model.validate_run_options(&request.settings.run_options)?;
            Some(crate::knowledge::WorldModel {
                profile_id: model.id,
                provider: model.provider,
                model: model.model,
                thinking_level: request.settings.thinking_level.clone(),
                run_options: request.settings.run_options.clone(),
            })
        }
        crate::knowledge::WorldModelChoice::Recommended => {
            crate::providers::world_defaults::WorldModels::load(state)?
                .recommend(Some(&request.loupist_id))
        }
    };
    let current = with_loupist_knowledge(state, &request.loupist_id.clone(), |tx, blobs| {
        let mut current = crate::knowledge::load_settings(tx, &request.loupist_id)?;
        let was_paused = current.paused;
        current.apply_public(&request.settings, model.as_ref());
        current.validate()?;
        if current.paused && !was_paused {
            crate::knowledge::pause_processing(tx, &mut current, &request.loupist_id)?;
        }
        if !current.paused && was_paused {
            crate::knowledge::resume_processing(tx, &mut current, &request.loupist_id)?;
        }
        crate::knowledge::store_settings(tx, &request.loupist_id, &current)?;
        crate::knowledge::KnowledgeWrite::bind(tx, blobs).enqueue_existing_sources(
            &request.loupist_id,
            &current,
            crate::commands::now_ms(),
        )?;
        Ok(current)
    })?;
    state.graph.wake();
    graph_settings_view(state, &request.loupist_id, &current)
}

/// A removed pack loses access to its reference Sources. A capture retained
/// by the user's research, or an acknowledged Chat read saved with that Chat,
/// independently keeps the Source available.
fn removed_pack_sources(
    tx: &rusqlite::Transaction<'_>,
    loupist_id: &str,
) -> crate::knowledge::KnowledgeResult<std::collections::BTreeSet<String>> {
    let mut removed = crate::sharing::store::removed_sources(tx, loupist_id)?;
    if removed.is_empty() {
        return Ok(removed);
    }
    let mut statement = tx.prepare("SELECT r.record_id FROM knowledge_records r
        WHERE r.owner_loupist_id=?1 AND r.record_id IN (SELECT value FROM json_each(?2)) AND r.kind='source' AND (
            EXISTS(SELECT 1 FROM knowledge_source_captures c WHERE c.record_id=r.record_id AND c.authorship<>'imported_contributor')
            OR EXISTS(SELECT 1 FROM knowledge_read_receipts p WHERE p.loupist_id=?1 AND p.record_id=r.record_id AND p.purpose='chat_turn'))")?;
    for record in statement.query_map(
        rusqlite::params![loupist_id, serde_json::to_string(&removed)?],
        |row| row.get::<_, String>(0),
    )? {
        removed.remove(&record?);
    }
    Ok(removed)
}

fn queued_holds(
    state: &AppState,
    loupist_id: &str,
) -> std::collections::BTreeMap<String, crate::knowledge::JobHold> {
    crate::knowledge::queued_holds(&state.store, loupist_id, crate::commands::now_ms())
        .unwrap_or_default()
}

fn apply_processing_hold(
    holds: &std::collections::BTreeMap<String, crate::knowledge::JobHold>,
    processing: &mut crate::knowledge::SourceProcessing,
) {
    processing.hold = processing
        .job_id
        .as_ref()
        .and_then(|job_id| holds.get(job_id).cloned());
}

pub(crate) fn catalog(
    state: &AppState,
    request: KnowledgeCatalogRequest,
) -> Result<KnowledgeCatalogDto, CommandError> {
    admit(state, &request.loupist_id)?;
    let context = state
        .store
        .is_folder_catalog()
        .then(|| state.store.map_context(&request.loupist_id).ok())
        .flatten();
    let (mut connection, blobs) = knowledge_connection(state, &request.loupist_id, true)?;
    let before = connection.map_content_stamp();
    let tx = connection
        .transaction()
        .map_err(|error| map_knowledge_store(error.into()))?;
    let read_page = || -> crate::knowledge::KnowledgeResult<_> {
        let write = crate::knowledge::KnowledgeWrite::bind(&tx, &blobs);
        let mut worlds = Vec::new();
        let mut lenses = Vec::new();
        let mut sources = Vec::new();
        // Reference Sources of a removed shared pack stay hidden.
        let removed = removed_pack_sources(&tx, &request.loupist_id)?;
        for module in write.list_records(&request.loupist_id)? {
            if removed.contains(&module.record_id) {
                continue;
            }
            let summary = summarize(&write, &request.loupist_id, module)?;
            match summary.kind {
                RecordKind::World => worlds.push(summary),
                RecordKind::Lens => lenses.push(summary),
                RecordKind::Source => sources.push(summary),
            }
        }
        Ok(KnowledgeCatalogDto {
            loupist_id: request.loupist_id,
            map_content_version: None,
            worlds,
            lenses,
            sources,
        })
    };
    let mut page = read_page().map_err(map_knowledge)?;
    tx.commit()
        .map_err(|error| map_knowledge_store(error.into()))?;
    if let (Some(context), Some(before)) = (context, before) {
        if connection.map_content_stamp() == Some(before) {
            page.map_content_version =
                serde_json::to_vec(&(before, context.updated_at_ms, context.watchlist))
                    .ok()
                    .map(|bytes| crate::util::sha256(&bytes));
        }
    }
    drop(connection);
    let mut queued = page
        .sources
        .iter_mut()
        .flat_map(|source| &mut source.objects)
        .filter_map(|object| object.processing.as_mut())
        .filter(|processing| processing.status == JOB_QUEUED)
        .peekable();
    if queued.peek().is_some() {
        let holds = queued_holds(state, &page.loupist_id);
        for processing in queued {
            apply_processing_hold(&holds, processing);
        }
    }
    Ok(page)
}

pub(crate) fn world_query(
    state: &AppState,
    mut request: WorldGraphQuery,
) -> Result<WorldQueryDto, CommandError> {
    admit(state, &request.loupist_id)?;
    let cutoff = as_of::Cutoff::requested(request.as_of.as_deref())?;
    read_loupist_knowledge(state, &request.loupist_id.clone(), |tx, blobs| {
        let write = crate::knowledge::KnowledgeWrite::bind(tx, blobs);
        // The renderer browses the live World. A continuation still belongs to
        // the exact snapshot that issued its cursor, as do model reads.
        if request.cursor.is_none() {
            request.revision_id =
                current_world_revision(&write, &request.loupist_id, &request.record_id)?;
        }
        let revision_id = request.revision_id.clone();
        let mut result = world_view_with_sources(&write, request.clone())?;
        if let Some(cutoff) = cutoff {
            result.as_of_report = Some(as_of::world_as_of_report(
                &write,
                &request.loupist_id,
                &revision_id,
                cutoff,
            )?);
        }
        Ok(result)
    })
}

fn current_world_revision(
    write: &crate::knowledge::KnowledgeWrite<'_>,
    loupist_id: &str,
    record_id: &str,
) -> crate::knowledge::KnowledgeResult<String> {
    let record = write.owned_record(loupist_id, record_id)?;
    if record.kind != RecordKind::World {
        return Err(KnowledgeError::Unauthorized("record is not World"));
    }
    record.revision_id.ok_or(KnowledgeError::NotFound)
}

fn world_view_with_sources(
    write: &crate::knowledge::KnowledgeWrite<'_>,
    mut query: WorldGraphQuery,
) -> crate::knowledge::KnowledgeResult<WorldQueryDto> {
    let (_, _, byte_limit) = query.limits()?;
    for _ in 0..16 {
        let mut view = write.query_world(query.clone())?;
        let spans = view
            .edges
            .iter()
            .flat_map(|edge| {
                edge.claim
                    .evidence
                    .iter()
                    .map(|evidence| evidence.span_id.as_str())
                    .chain(edge.claim.qualifier(crate::knowledge::SUPERSEDED_BY_SPAN))
            })
            .map(str::to_owned)
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .collect::<Vec<_>>();
        if spans.len() > 256 {
            if view.edges.len() <= 1 {
                return Err(KnowledgeError::ItemTooLarge);
            }
            query.edge_limit = Some((view.edges.len() / 2) as u32);
            continue;
        }
        view.source_targets = write.world_source_targets(
            &query.loupist_id,
            &view.record_id,
            &view.revision_id,
            &spans,
        )?;
        let presented = present_world(view, query.cursor.clone());
        let result = WorldQueryDto {
            applied_cursor: presented.applied_cursor,
            origin_label: presented.origin_label,
            view: presented.body,
            as_of_report: None,
        };
        let size = serde_json::to_vec(&result)?.len() as u32;
        if size <= byte_limit {
            return Ok(result);
        }
        let inner_limit = query.byte_limit.unwrap_or(byte_limit);
        query.byte_limit = Some(
            inner_limit
                .checked_sub(size - byte_limit)
                .filter(|limit| *limit > 0)
                .ok_or(KnowledgeError::ItemTooLarge)?,
        );
    }
    Err(KnowledgeError::ItemTooLarge)
}

#[cfg(test)]
mod world_cutoff_tests {
    use super::*;
    use crate::knowledge::{
        CreateRecord, DependencyRole, EvidenceRevision, KnowledgeWrite, RetainNewSource,
        RetainedSource, SealWorld, SUPERSEDED_BY_SPAN,
    };
    use serde_json::json;

    #[test]
    fn world_cutoff_uses_establishing_evidence_and_links_only_visible_ending_witnesses() {
        let directory = tempfile::tempdir().unwrap();
        let state = AppState::for_test(directory.path().join("app"));
        let loupist = "loupist-a";
        state
            .store
            .create_loupist(&crate::test_fixtures::loupist_profile(loupist))
            .unwrap();
        with_loupist_knowledge(&state, loupist, |tx, blobs| {
            let write = KnowledgeWrite::bind(tx, blobs);
            let retain = |title: &str, day: &str| -> crate::knowledge::KnowledgeResult<RetainedSource> {
                let source: RetainNewSource = serde_json::from_value(json!({
                    "loupistId": loupist, "atMs": 1, "title": title,
                    "sourceClass": "publisher_document", "authorship": "publisher",
                    "originLocator": format!("https://example.test/{day}"),
                    "providerIdentity": "publisher", "coverage": "included_full",
                    "publicationTime": {"precision": "date", "value": day},
                    "material": {
                        "mediaType": "text/plain", "role": "original", "documentId": day,
                        "inputSpanIds": [], "bytes": title.as_bytes(),
                        "selector": {"kind": "byte_range", "start": 0, "end": title.len()},
                        "contextNote": "A dated filing",
                    },
                }))?;
                write.retain_new_source(source)
            };
            let evidence = retain("Original appointment", "2026-02-20")?;
            let notice = retain("Departure notice", "2026-04-15")?;
            let evidence_span = evidence.span_id.as_deref().unwrap();
            let witness_span = notice.span_id.as_deref().unwrap();
            let world = write.create_record(CreateRecord {
                loupist_id: loupist.into(),
                kind: RecordKind::World,
                title: "Appointments".into(),
                at_ms: 1,
            })?;
            let dependencies = [&evidence, &notice].map(|source| EvidenceRevision {
                record_id: source.record_id.clone(),
                revision_digest: source.revision_digest.clone(),
                role: DependencyRole::WorldSource,
            });
            let snapshot: SealWorld = serde_json::from_value(json!({
                "loupistId": loupist, "recordId": world.record_id, "atMs": 2,
                "nodes": [{
                    "id": "kim", "name": "Kim", "aliases": [], "description": "",
                    "kind": "Person", "sourceRole": "source", "properties": {},
                }],
                "claims": [{
                    "id": "cfo", "proposition": "Kim serves as CFO", "attribution": "publisher",
                    "relation": "holds", "endpoints": [{"nodeId": "kim", "role": "subject"}],
                    "qualifiers": [{"key": SUPERSEDED_BY_SPAN, "value": witness_span}],
                    "evidence": [{"spanId": evidence_span, "role": "supports", "attribution": "publisher"}],
                    "status": "active",
                    "publicationTime": {"precision": "date", "value": "2026-05-01"},
                    "invalidAt": {"precision": "date", "value": "2026-03-15"},
                }],
                "annotations": [],
                "dependencies": dependencies,
            }))?;
            let revision = write.seal_world(snapshot)?;
            let read = |day: &str| {
                let query = serde_json::from_value(json!({
                    "loupistId": loupist, "recordId": world.record_id,
                    "revisionId": revision.revision_id, "asOf": day,
                }))?;
                world_view_with_sources(&write, query)
            };

            let early = read("2026-03-30")?.view;
            assert_eq!(early.edges.len(), 1);
            assert!(early.edges[0].claim.invalid_at.is_none());
            assert!(early.source_targets.contains_key(evidence_span));
            assert!(!early.source_targets.contains_key(witness_span));

            let known = read("2026-04-16")?.view;
            assert!(known.edges[0].claim.invalid_at.is_some());
            assert_eq!(known.edges[0].claim.evidence.len(), 1);
            assert_eq!(known.source_targets[witness_span].record_id, notice.record_id);
            assert_eq!(known.source_targets[witness_span].span_id, witness_span);
            Ok(())
        })
        .unwrap();
    }
}

pub(crate) fn source_read(
    state: &AppState,
    request: KnowledgeSourceReadRequest,
) -> Result<SourceDetailDto, CommandError> {
    admit(state, &request.loupist_id)?;
    if request.purpose != "renderer_inspection" {
        return Err(CommandError::invalid(
            "source reads from the renderer are inspection only",
        ));
    }
    let loupist_id = request.loupist_id.clone();
    let mut detail = with_loupist_knowledge(state, &request.loupist_id.clone(), |tx, blobs| {
        if removed_pack_sources(tx, &request.loupist_id)?.contains(&request.record_id) {
            return Err(KnowledgeError::NotFound);
        }
        let write = crate::knowledge::KnowledgeWrite::bind(tx, blobs);
        let revision = match (&request.world_record_id, &request.world_revision_id) {
            (Some(world_module), Some(_)) => {
                let span = request
                    .span_id
                    .as_deref()
                    .ok_or(KnowledgeError::Invalid("World inspection requires a span"))?;
                // Re-authorize the exact selected span against the live World.
                let world_revision =
                    current_world_revision(&write, &request.loupist_id, world_module)?;
                let (target, revision) = write.world_source_revision(
                    &request.loupist_id,
                    world_module,
                    &world_revision,
                    span,
                )?;
                if target.record_id != request.record_id
                    || target.revision_id != request.revision_id
                    || request
                        .source_id
                        .as_ref()
                        .is_some_and(|source| source != &target.source_id)
                {
                    return Err(KnowledgeError::Unauthorized(
                        "Source target does not match the selected World",
                    ));
                }
                revision
            }
            (None, None) => write.get_revision(&request.loupist_id, &request.revision_id)?,
            _ => {
                return Err(KnowledgeError::Invalid(
                    "World inspection context is incomplete",
                ))
            }
        };
        if revision.record_id != request.record_id || revision.kind != RecordKind::Source {
            return Err(KnowledgeError::Unauthorized(
                "revision belongs to another record",
            ));
        }
        let payload: crate::knowledge::SourceRecordPayload =
            serde_json::from_value(revision.payload).map_err(KnowledgeError::from)?;
        let source = payload.source;
        if !(request
            .source_id
            .as_ref()
            .is_none_or(|id| id == &source.source_id)
            && request.span_id.as_ref().is_none_or(|span_id| {
                source.captures.iter().any(|capture| {
                    capture.representations.iter().any(|representation| {
                        representation
                            .spans
                            .iter()
                            .any(|span| &span.span_id == span_id)
                    })
                })
            }))
        {
            return Err(KnowledgeError::NotFound);
        }
        let mut spans = Vec::new();
        let mut figure_failure = None;
        let mut figure_found = false;
        let mut publication_time = None;
        let mut acquired_at = None;
        let mut coverage = String::new();
        let mut material = String::new();
        let mut verification = "unresolved".to_string();
        let mut derivation = None;
        let mut provided = None;
        for capture in &source.captures {
            let selected_capture = request.span_id.as_ref().is_none_or(|span_id| {
                capture.representations.iter().any(|representation| {
                    representation
                        .spans
                        .iter()
                        .any(|span| &span.span_id == span_id)
                })
            });
            if selected_capture {
                publication_time = capture.publication_time.clone();
                acquired_at =
                    chrono::DateTime::from_timestamp_millis(capture.received_at_ms).map(|time| {
                        crate::knowledge::TimePoint {
                            precision: crate::knowledge::TimePrecision::Instant,
                            value: Some(time.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)),
                            approximate: false,
                        }
                    });
                coverage = capture.coverage.as_str().to_string();
                provided = capture.provided.clone();
                verification = if capture.coverage == Coverage::MetadataOnly {
                    "declared_digest".to_string()
                } else if capture.material_digest.is_some() {
                    "verified_bytes".to_string()
                } else {
                    "unresolved".to_string()
                };
            }
            for representation in &capture.representations {
                if selected_capture
                    && request.span_id.as_ref().is_none_or(|span_id| {
                        representation
                            .spans
                            .iter()
                            .any(|span| &span.span_id == span_id)
                    })
                {
                    material = representation.role.as_str().to_string();
                    derivation = (representation.role
                        == crate::knowledge::RepresentationRole::Derived)
                        .then(|| "derived".to_string());
                }
                for span in &representation.spans {
                    let selected = request.span_id.as_ref() == Some(&span.span_id);
                    let inspect = request.span_id.is_none() || selected;
                    let read = if inspect && capture.coverage.retains_bytes() {
                        Some(write.read_revision_span_bytes(
                            &request.record_id,
                            &span.span_id,
                            &span.selected_digest,
                        )?)
                    } else {
                        None
                    };
                    let media_type = read
                        .as_ref()
                        .map(|item| item.1.clone())
                        .unwrap_or_else(|| representation.media_type.clone());
                    let text = read.and_then(|item| {
                        if media_type.starts_with("text/")
                            || media_type == "application/json"
                            || media_type.ends_with("+json")
                        {
                            String::from_utf8(item.0).ok()
                        } else {
                            None
                        }
                    });
                    let mut presentation = text.as_deref().and_then(|text| {
                        source_presentation::source_presentation(
                            source.source_class,
                            representation.role,
                            &media_type,
                            text,
                        )
                    });
                    if let (Some(view), Some(exact_text)) = (&mut presentation, text.as_deref()) {
                        let failure = source_presentation::for_capture(
                            tx,
                            source_presentation::CitationScope {
                                request: &request,
                                source_id: &source.source_id,
                                capture,
                                span,
                                revision_created_at: revision.created_at_ms,
                                exact_text,
                            },
                            view,
                        )?;
                        figure_failure = figure_failure.max(failure);
                        figure_found |= view.focused_mark.is_some()
                            || view
                                .table
                                .as_ref()
                                .is_some_and(|table| table.focused_cell.is_some());
                    }
                    spans.push(SourceSpanViewDto {
                        span_id: span.span_id.clone(),
                        selector: serde_json::to_string(&span.selector)
                            .unwrap_or_else(|_| "{}".to_string()),
                        context_note: span.context_note.clone(),
                        media_type,
                        text,
                        presentation,
                    });
                }
            }
        }
        Ok(SourceDetailDto {
            figure_failure: (request.figure.is_some() && !figure_found)
                .then(|| figure_failure.unwrap_or(SourceFigureFailure::MarkUnavailable)),
            origin: source.origin.clone(),
            related_claims: write.source_related_claims(
                &request.loupist_id,
                &request.record_id,
                &request.revision_id,
                &source.source_id,
            )?,
            processing: Some(write.source_processing(&request.loupist_id, &request.record_id)?),
            title_key: crate::knowledge::title_key(&source.provider_identity),
            source_id: source.source_id,
            record_id: request.record_id.clone(),
            revision_id: request.revision_id.clone(),
            title: source.title,
            source_class: source.source_class.as_str().to_string(),
            origin_label: source
                .origin_locator
                .as_deref()
                .and_then(crate::chat::local_files::origin_label)
                .unwrap_or_default(),
            coverage,
            material,
            verification,
            derivation,
            selected_span_id: request.span_id.clone(),
            spans,
            publication_time,
            acquired_at,
            provided,
        })
    })?;
    if let Some(processing) = detail
        .processing
        .as_mut()
        .filter(|job| job.status == JOB_QUEUED)
    {
        let holds = queued_holds(state, &loupist_id);
        apply_processing_hold(&holds, processing);
    }
    Ok(detail)
}

pub(crate) fn lens_read(
    state: &AppState,
    request: KnowledgeLensReadRequest,
) -> Result<crate::knowledge::PageRead, CommandError> {
    admit(state, &request.loupist_id)?;
    with_loupist_knowledge(state, &request.loupist_id.clone(), |tx, blobs| {
        let write = crate::knowledge::KnowledgeWrite::bind(tx, blobs);
        let page = write.read_page(&request.loupist_id, &request.record_id)?;
        if request
            .revision_id
            .as_ref()
            .is_some_and(|id| id != &page.revision_id)
        {
            return Err(KnowledgeError::NotFound);
        }
        Ok(page)
    })
}

/// What the Lens writer would make of each delta now, for `lens_file` staging.
pub(in crate::commands) fn screen_filing(
    state: &AppState,
    loupist_id: &str,
    deltas: &[crate::knowledge::lens_page::PageDelta],
) -> Result<Vec<crate::knowledge::Screen>, CommandError> {
    with_loupist_knowledge(state, loupist_id, |tx, blobs| {
        let write = crate::knowledge::KnowledgeWrite::bind(tx, blobs);
        deltas
            .iter()
            .map(|delta| write.screen_delta(loupist_id, delta))
            .collect()
    })
}

pub(crate) fn lens_search(
    state: &AppState,
    request: KnowledgeLensSearchRequest,
) -> Result<Vec<LensSearchHitDto>, CommandError> {
    let hits = chat_reads::renderer_lens_search(state, &request.loupist_id, &request.query)?;
    let rows = hits.as_array().cloned().unwrap_or_default();
    with_loupist_knowledge(state, &request.loupist_id.clone(), |tx, blobs| {
        let write = crate::knowledge::KnowledgeWrite::bind(tx, blobs);
        let mut found: Vec<LensSearchHitDto> = Vec::new();
        for hit in rows {
            let Some(record_id) = hit.get("recordId").and_then(|v| v.as_str()) else {
                continue;
            };
            if found.iter().any(|seen| seen.record_id == record_id) {
                continue;
            }
            let Ok(kind) = write.lens_kind(&request.loupist_id, record_id) else {
                continue;
            };
            if !request.kinds.is_empty() && !request.kinds.contains(&kind) {
                continue;
            }
            let summary = write
                .read_page(&request.loupist_id, record_id)
                .map(|page| crate::util::shorten(page.body.summary(), 240))
                .unwrap_or_default();
            found.push(LensSearchHitDto {
                record_id: record_id.to_string(),
                revision_id: hit
                    .get("revisionId")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
                kind,
                title: hit
                    .get("title")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Lens")
                    .to_string(),
                summary,
                snippet: crate::util::shorten(
                    hit.get("snippet")
                        .and_then(|value| value.as_str())
                        .unwrap_or(""),
                    240,
                ),
            });
        }
        Ok(found)
    })
}

pub(crate) fn research_search(
    state: &AppState,
    request: KnowledgeResearchSearchRequest,
) -> Result<KnowledgeResearchPageDto, CommandError> {
    admit(state, &request.loupist_id)?;
    let query = request.query.unwrap_or_default();
    let claim_id = request.claim_id.filter(|claim| !claim.trim().is_empty());
    let notes_only = request.notes_only.unwrap_or_default();
    let page = with_loupist_knowledge(state, &request.loupist_id.clone(), |tx, blobs| {
        crate::knowledge::KnowledgeWrite::bind(tx, blobs).research_history_without_later_notes(
            &request.loupist_id,
            &query,
            claim_id.as_deref(),
            Some(40),
            notes_only,
        )
    })?;
    let loupist_id = page.loupist_id.clone();
    Ok(KnowledgeResearchPageDto {
        loupist_id: loupist_id.clone(),
        records: page
            .hits
            .into_iter()
            .map(|hit| {
                let conclusion = hit.conclusion.clone();
                let uncertainty = (!hit.uncertainty.trim().is_empty()).then_some(hit.uncertainty);
                ResearchRecordDto {
                    id: hit.journal_id.clone().unwrap_or(hit.research_id),
                    chat_id: hit.chat_id,
                    title: crate::util::shorten(conclusion.lines().next().unwrap_or(""), 160),
                    summary: hit.journal_id.is_none().then_some(conclusion.clone()),
                    recorded_at: recorded_at_rfc3339(hit.recorded_at_ms),
                    journal: hit.journal_id.map(|id| ResearchJournalDto {
                        section_id: id,
                        conclusion: conclusion.clone(),
                        uncertainty,
                    }),
                    inputs: hit
                        .claims
                        .into_iter()
                        .map(|claim| KnowledgePinDto {
                            kind: "world_claim".to_string(),
                            loupist_id: loupist_id.clone(),
                            record_id: Some(claim.record_id),
                            revision_id: Some(claim.revision_id),
                            object_id: claim.claim_id,
                            span_id: None,
                            label: claim.label,
                        })
                        .collect(),
                }
            })
            .collect(),
    })
}

fn recorded_at_rfc3339(at_ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(at_ms)
        .map(|time| time.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
        .unwrap_or_default()
}

fn admit(state: &AppState, loupist_id: &str) -> Result<(), CommandError> {
    state.ensure_loupist_available(loupist_id)?;
    state
        .store
        .get_loupist(loupist_id)
        .map_err(|error| CommandError::internal(error.to_string()))?
        .ok_or_else(|| CommandError::not_found("Loupist"))?;
    Ok(())
}

pub(crate) fn admit_mutation(
    state: &AppState,
    loupist_id: &str,
) -> Result<ActivityLease, CommandError> {
    admit(state, loupist_id)?;
    state
        .maintenance
        .admit_kind(MaintenanceActivityKind::MemoryMutation)
}

/// The leading column when it is a date or a fiscal period: row count, first
/// cell, last cell. A name or a figure in that column is not a period.
fn table_period(table: &impl serde::Serialize) -> Option<KnowledgeTablePreviewDto> {
    let value = serde_json::to_value(table).ok()?;
    let rows_n = value.get("totalRows").and_then(serde_json::Value::as_u64)? as usize;
    let header = value
        .get("columns")
        .and_then(serde_json::Value::as_array)
        .and_then(|columns| columns.first())
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    let rows = value.get("rows").and_then(serde_json::Value::as_array)?;
    let cells = rows
        .iter()
        .filter_map(|row| row.as_array()?.first())
        .filter_map(cell_text)
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>();
    let period =
        period_header(header) || (!cells.is_empty() && cells.iter().all(|cell| period_value(cell)));
    if !period || rows_n == 0 {
        return None;
    }
    Some(KnowledgeTablePreviewDto {
        rows: rows_n,
        first: cells.first()?.clone(),
        last: cells.last()?.clone(),
    })
}

fn cell_text(cell: &serde_json::Value) -> Option<String> {
    match cell.get("kind").and_then(serde_json::Value::as_str) {
        Some("text" | "number") => cell
            .get("value")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_owned),
        _ => None,
    }
}

fn period_header(name: &str) -> bool {
    let folded: String = name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect();
    matches!(
        folded.as_str(),
        "date"
            | "datetime"
            | "timestamp"
            | "time"
            | "period"
            | "year"
            | "fiscalyear"
            | "fiscalquarter"
            | "quarter"
            | "fy"
            | "asof"
            | "asofdate"
    ) || matches!(name.trim(), "날짜" | "일자" | "기간" | "분기")
}

fn period_value(text: &str) -> bool {
    looks_like_date(text) || looks_like_quarter(text)
}

fn looks_like_date(text: &str) -> bool {
    let text = text.trim();
    let head = text.get(..10).unwrap_or(text);
    let bytes = head.as_bytes();
    let ymd = |mark: u8| {
        bytes.len() == 10
            && bytes[4] == mark
            && bytes[7] == mark
            && bytes
                .iter()
                .enumerate()
                .all(|(index, byte)| matches!(index, 4 | 7) || byte.is_ascii_digit())
    };
    let dated = ymd(b'-') || ymd(b'/');
    dated
        && (text.len() == 10
            || text
                .as_bytes()
                .get(10)
                .is_some_and(|byte| matches!(byte, b'T' | b' ')))
        || (bytes.len() == 8 && bytes.iter().all(u8::is_ascii_digit) && text.len() == 8)
        || (bytes.len() == 7
            && bytes[4] == b'-'
            && bytes
                .iter()
                .enumerate()
                .all(|(index, byte)| index == 4 || byte.is_ascii_digit())
            && text.len() == 7)
}

fn looks_like_quarter(text: &str) -> bool {
    let folded: String = text
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .flat_map(|c| c.to_uppercase())
        .collect();
    let Some(at) = folded.find('Q') else {
        return false;
    };
    if !matches!(
        folded.as_bytes().get(at + 1),
        Some(b'1' | b'2' | b'3' | b'4')
    ) {
        return false;
    }
    let year = |token: &str| {
        let digits = token.strip_prefix("FY").unwrap_or(token);
        digits.len() == 4
            && digits.bytes().all(|byte| byte.is_ascii_digit())
            && (token == digits || token.starts_with("FY"))
    };
    let before = &folded[..at];
    let after = &folded[at + 2..];
    (year(before) && after.is_empty()) || (before.is_empty() && year(after))
}

fn summarize(
    write: &crate::knowledge::KnowledgeWrite<'_>,
    loupist_id: &str,
    module: OwnedRecord,
) -> crate::knowledge::KnowledgeResult<KnowledgeRecordSummaryDto> {
    write.record_permissions(loupist_id, &module.record_id)?;
    let read_only = false;
    let revision_id = module.revision_id.clone().unwrap_or_default();
    let (revision_digest, source) = if revision_id.is_empty() {
        (String::new(), None)
    } else if module.kind == RecordKind::World {
        (
            crate::knowledge::world_changes::head_revision(
                write.transaction(),
                &module.record_id,
                &revision_id,
            )?
            .revision_digest,
            None,
        )
    } else {
        let revision = write.get_revision(loupist_id, &revision_id)?;
        let source = (module.kind == RecordKind::Source)
            .then(|| serde_json::from_value::<SourceRecordPayload>(revision.payload))
            .transpose()?
            .map(|payload| payload.source);
        (revision.revision_digest, source)
    };
    let objects = if let Some(source) = source {
        let capture = source.captures.last();
        let mut table_preview = None;
        let summary = capture.and_then(|capture| {
            capture.representations.iter().find_map(|rep| {
                if !rep.media_type.starts_with("text/") && rep.media_type != "application/json" {
                    return None;
                }
                let span = rep.spans.first()?;
                let text = write
                    .source_catalog_text(loupist_id, &module.record_id, &revision_id, &span.span_id)
                    .ok()??;
                if crate::knowledge::title_key(&source.provider_identity) == Some("followed") {
                    // Following previews list the assets in this immutable addition.
                    let assets = text
                        .lines()
                        .filter(|line| line.starts_with("- "))
                        .collect::<Vec<_>>()
                        .join("\n");
                    return Some(crate::util::shorten(&assets, 240));
                }
                if let Some(web) = source_presentation::source_presentation(
                    source.source_class,
                    rep.role,
                    &rep.media_type,
                    &text,
                ) {
                    if let Some(table) = web.table.as_ref() {
                        table_preview = table_period(table);
                        return Some(crate::util::shorten(&table.columns.join(" · "), 240));
                    }
                    source_presentation::catalog_preview(
                        &web.text,
                        web.content_offset > 0,
                        web.next_offset.is_some() || web.extraction_truncated,
                    )
                } else {
                    use crate::knowledge::Selector;
                    let start = match span.selector {
                        Selector::ByteRange { start, .. } | Selector::Part { start, .. } => start,
                        _ => 0,
                    };
                    let truncated_end = start.saturating_add(text.len() as u64) < rep.byte_length;
                    source_presentation::catalog_preview(&text, start > 0, truncated_end)
                }
            })
        });
        vec![KnowledgeObjectRefDto {
            table: table_preview,
            user_provided: source.source_class == crate::knowledge::SourceClass::UserProvided,
            origin: source.origin.clone(),
            title_key: crate::knowledge::title_key(&source.provider_identity),
            id: source.source_id,
            title: source.title,
            summary,
            origin_label: source
                .origin_locator
                .as_deref()
                .and_then(crate::chat::local_files::origin_label),
            acquired_at: capture.map(|capture| crate::knowledge::TimePoint {
                precision: crate::knowledge::TimePrecision::Instant,
                value: Some(recorded_at_rfc3339(capture.received_at_ms)),
                approximate: false,
            }),
            publication_time: capture.and_then(|capture| capture.publication_time.clone()),
            processing: Some(write.source_processing(loupist_id, &module.record_id)?),
        }]
    } else {
        Vec::new()
    };
    let (lens_kind, summary, updated_at_ms, archived, learned) = if module.kind == RecordKind::Lens
    {
        let kind = write.lens_kind(loupist_id, &module.record_id)?;
        let summary = write
            .read_page(loupist_id, &module.record_id)
            .map(|page| lens_catalog_preview(page.body.summary()))
            .unwrap_or_default();
        let (updated_at_ms, archived, learned) =
            write.lens_listing(loupist_id, &module.record_id)?;
        (
            Some(kind),
            Some(summary),
            Some(updated_at_ms),
            archived,
            learned,
        )
    } else {
        (None, None, None, false, false)
    };
    Ok(KnowledgeRecordSummaryDto {
        title_key: objects.first().and_then(|object| object.title_key),
        summary,
        lens_kind,
        read_only,
        indexing_state: "snapshot_only".to_string(),
        updated_at_ms,
        archived,
        learned,
        record_id: module.record_id,
        kind: module.kind,
        title: module.title,
        revision_id,
        revision_digest,
        objects,
    })
}

pub(crate) fn is_loupist_lens_record(
    state: &AppState,
    loupist_id: &str,
    record_id: &str,
) -> Result<bool, CommandError> {
    with_loupist_knowledge(state, loupist_id, |tx, _| {
        Ok(tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM knowledge_records WHERE owner_loupist_id=?1 AND record_id=?2 AND kind='lens')",
            rusqlite::params![loupist_id, record_id],
            |row| row.get::<_, bool>(0),
        )?)
    })
}

pub(crate) fn with_loupist_knowledge<T>(
    state: &AppState,
    loupist_id: &str,
    body: impl FnOnce(&rusqlite::Transaction<'_>, &BlobStore) -> crate::knowledge::KnowledgeResult<T>,
) -> Result<T, CommandError> {
    with_knowledge_connection(state, loupist_id, false, body)
}

pub(in crate::commands) fn read_loupist_knowledge<T>(
    state: &AppState,
    loupist_id: &str,
    body: impl FnOnce(&rusqlite::Transaction<'_>, &BlobStore) -> crate::knowledge::KnowledgeResult<T>,
) -> Result<T, CommandError> {
    with_knowledge_connection(state, loupist_id, true, body)
}

fn with_knowledge_connection<T>(
    state: &AppState,
    loupist_id: &str,
    read_only: bool,
    body: impl FnOnce(&rusqlite::Transaction<'_>, &BlobStore) -> crate::knowledge::KnowledgeResult<T>,
) -> Result<T, CommandError> {
    let (mut connection, blobs) = knowledge_connection(state, loupist_id, read_only)?;
    let transaction = connection
        .transaction()
        .map_err(|error| map_knowledge_store(error.into()))?;
    let value = body(&transaction, &blobs).map_err(map_knowledge)?;
    transaction
        .commit()
        .map_err(|error| map_knowledge_store(error.into()))?;
    Ok(value)
}

fn knowledge_connection<'a>(
    state: &'a AppState,
    loupist_id: &str,
    read_only: bool,
) -> Result<(crate::store::StoreConnection<'a>, BlobStore), CommandError> {
    let connection = if read_only {
        state.store.lock_loupist_read(loupist_id)
    } else {
        state.store.lock_loupist(loupist_id)
    }
    .map_err(map_knowledge_store)?;
    let blobs = if state.store.is_folder_catalog() {
        let directory = connection
            .path()
            .and_then(|path| std::path::Path::new(path).parent())
            .ok_or_else(|| CommandError::internal("Loupist folder unavailable"))?;
        BlobStore::open(directory.join("knowledge-blobs")).map_err(map_knowledge)?
    } else {
        knowledge_blobs(state)?
    };
    Ok((connection, blobs))
}

pub(crate) fn knowledge_blobs_for_loupist(
    state: &AppState,
    loupist_id: &str,
) -> Result<BlobStore, CommandError> {
    if !state.store.is_folder_catalog() {
        return knowledge_blobs(state);
    }
    let root = state
        .store
        .loupist_data_dir(loupist_id)
        .map_err(super::map_store)?;
    BlobStore::open(root.join("knowledge-blobs")).map_err(map_knowledge)
}
pub(crate) fn knowledge_blobs(state: &AppState) -> Result<BlobStore, CommandError> {
    let root = state
        .store
        .database_path()
        .and_then(|path| path.parent().map(|parent| parent.join("knowledge-blobs")))
        .unwrap_or_else(|| state.artifacts.app_data_dir.join("knowledge-blobs"));
    BlobStore::open(root).map_err(map_knowledge)
}

pub(crate) fn sqlite_is_busy(error: &rusqlite::Error) -> bool {
    matches!(
        error,
        rusqlite::Error::SqliteFailure(code, _)
            if matches!(code.code, rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
    )
}

fn map_knowledge_store(error: crate::store::StoreError) -> CommandError {
    match error {
        crate::store::StoreError::Sqlite(error) if sqlite_is_busy(&error) => {
            map_knowledge(KnowledgeError::Sqlite(error))
        }
        other => super::map_store(other),
    }
}

fn map_knowledge(error: KnowledgeError) -> CommandError {
    if let Some(message) = outdated_memory_message(&error) {
        return CommandError::new("schema_mismatch", message);
    }
    if matches!(error, KnowledgeError::Invalid("world processing is busy"))
        || matches!(&error, KnowledgeError::Sqlite(error) if sqlite_is_busy(error))
    {
        return CommandError::new(
            "world_busy",
            "World is being updated. Try again in a minute.",
        );
    }
    if matches!(error, KnowledgeError::AllowanceChanged) {
        return CommandError::new(crate::app::CommandErrorCode::AllowanceChanged, "");
    }
    if let Some(refusal) = world_restore::refusal(&error) {
        return refusal;
    }
    let code = error.code();
    match code {
        "not_found" => CommandError::not_found("knowledge record"),
        "unauthorized" => CommandError::new("unauthorized", error.to_string()),
        "revision_conflict" => CommandError::conflict(error.to_string()),
        "cursor_stale" => CommandError::conflict(error.to_string()),
        "sqlite" => CommandError::internal("Could not read saved Memory."),
        _ => CommandError::new(code, error.to_string()),
    }
}

fn outdated_memory_message(error: &KnowledgeError) -> Option<&'static str> {
    let outdated = "This Loupist’s Memory is from an older version of the app. Create a new folder to use Lens and World.";
    match error {
        KnowledgeError::Sqlite(cause) => {
            let detail = cause.to_string();
            (detail.contains("no such table") || detail.contains("no such column"))
                .then_some(outdated)
        }
        _ => None,
    }
}

#[cfg(test)]
mod memory_error_tests {
    use super::*;

    #[test]
    fn growth_events_refuse_a_loupist_quarantined_for_deletion() {
        use tauri::Manager;
        let temp = tempfile::tempdir().unwrap();
        let state = AppState::for_test(temp.path().join("app"));
        crate::commands::tests::seed_profile(
            state.store.as_ref(),
            &crate::commands::tests::profile("loupist-a", &temp.path().join("workspace"), 1),
        );
        state.quarantine_loupist(
            "loupist-a",
            crate::app::QuarantineSource::Deletion,
            "pending deletion",
        );
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        app.manage(state);
        let error = knowledge_growth_events(
            crate::knowledge::GrowthEventsQuery {
                loupist_id: "loupist-a".into(),
                since_ms: None,
                until_ms: None,
                world_revision_id: None,
                limit: None,
                cursor: None,
                newest_first: None,
            },
            app.state(),
        )
        .unwrap_err();
        assert_eq!(error.code, "loupist_storage_unavailable");
    }

    #[test]
    fn memory_transaction_errors_do_not_expose_sqlite_details() {
        let temp = tempfile::tempdir().unwrap();
        let state = AppState::for_test(temp.path().join("app"));
        crate::commands::tests::seed_profile(
            state.store.as_ref(),
            &crate::commands::tests::profile("loupist-a", &temp.path().join("workspace"), 1),
        );
        state
            .store
            .lock_loupist("loupist-a")
            .unwrap()
            .execute_batch("BEGIN")
            .unwrap();
        let error = with_loupist_knowledge(&state, "loupist-a", |_, _| Ok(())).unwrap_err();
        state
            .store
            .lock_loupist("loupist-a")
            .unwrap()
            .execute_batch("ROLLBACK")
            .unwrap();
        assert_eq!(error.code, "internal");
        assert_eq!(error.message, "Could not access saved data.");
    }

    #[test]
    fn a_missing_memory_table_does_not_name_the_database_object() {
        let connection = rusqlite::Connection::open_in_memory().unwrap();
        let error = connection
            .execute("SELECT * FROM knowledge_lens_metadata", [])
            .expect_err("missing table");
        let mapped = map_knowledge(KnowledgeError::from(error));
        assert_eq!(mapped.code, "schema_mismatch");
        assert!(!mapped.message.to_ascii_lowercase().contains("sqlite"));
        assert!(!mapped.message.contains("knowledge_lens_metadata"));
    }
}

pub(crate) mod world_changes;
pub(crate) mod world_corrections;
pub(crate) mod world_entity_corrections;
pub(in crate::commands) use world_changes::{read_between, read_changes_scoped, since_read_block};

#[cfg(test)]
mod table_preview_tests {
    use super::table_period;
    use serde_json::json;

    fn parsed(header: &str, cells: &[&str], rows: usize) -> serde_json::Value {
        json!({
            "columns": [header, "Value"],
            "rows": cells.iter().map(|cell| json!([{"kind": "text", "value": cell}, {"kind": "number", "value": "1"}])).collect::<Vec<_>>(),
            "rowOffset": 0,
            "totalRows": rows,
        })
    }

    #[test]
    fn a_table_preview_is_the_leading_period_and_absent_otherwise() {
        let cases = [
            (
                Some(parsed(
                    "Date",
                    &["2024-01-31", "2024-02-29", "2024-03-31"],
                    3,
                )),
                Some(("2024-01-31", "2024-03-31", 3usize)),
            ),
            (
                Some(parsed("Period", &["2024Q1", "Q2 FY2024", "FY2024 Q4"], 4)),
                Some(("2024Q1", "FY2024 Q4", 4)),
            ),
            (Some(parsed("Symbol", &["AAPL", "MSFT"], 2)), None),
            (None, None),
        ];
        for (table, expected) in cases {
            let preview = table.as_ref().and_then(table_period);
            match expected {
                Some((first, last, rows)) => {
                    let preview = preview.expect("period table");
                    assert_eq!(preview.first, first);
                    assert_eq!(preview.last, last);
                    assert_eq!(preview.rows, rows);
                }
                None => assert!(preview.is_none(), "{table:?}"),
            }
        }
    }
}

#[cfg(feature = "e2e")]
pub(crate) mod e2e_fixture;
#[cfg(feature = "e2e")]
pub(crate) use e2e_fixture::seed_e2e_knowledge_fixture;

#[cfg(test)]
pub(crate) mod as_of_oracle;
#[cfg(test)]
mod memory_tests;
#[cfg(test)]
mod research_search_tests;
#[cfg(test)]
mod save_order_oracle;
#[cfg(test)]
mod selected_reference_tests;

#[cfg(test)]
mod world_tables_oracle;

#[cfg(test)]
mod world_store_reader_tests {
    use super::as_of_oracle::{build, normalize, run_tool, Spec, LOUPIST, SEARCH_WORD};
    use super::*;
    use crate::broker::ToolMethod;
    use serde_json::{json, Value};

    fn switch_to_tables(
        tx: &rusqlite::Transaction<'_>,
        world: &str,
    ) -> crate::knowledge::KnowledgeResult<()> {
        tx.execute_batch("UPDATE knowledge_erasure SET armed = 1 WHERE id = 1")?;
        assert_eq!(
            tx.execute(
                "DELETE FROM knowledge_world_snapshots WHERE record_id = ?1",
                [world]
            )?,
            1
        );
        tx.execute_batch("UPDATE knowledge_erasure SET armed = 0 WHERE id = 1")?;
        assert_eq!(
            tx.execute(
                "UPDATE knowledge_world_tables_state SET store = 'tables' WHERE world_record_id = ?1",
                [world],
            )?,
            1
        );
        Ok(())
    }

    #[test]
    fn readers_return_the_same_answers_without_a_world_snapshot() {
        let spec = Spec::generate(0);
        let built = build(&spec, &spec.plan());
        let revision = with_loupist_knowledge(&built.state, LOUPIST, |tx, _| {
            Ok(tx.query_row(
                "SELECT revision_id FROM knowledge_record_heads WHERE record_id = ?1",
                [&built.world],
                |row| row.get::<_, String>(0),
            )?)
        })
        .unwrap();
        let pin = crate::commands::ChatKnowledgePin {
            kind: "world_node".into(),
            record_id: Some(built.world.clone()),
            revision_id: Some(revision),
            object_id: "node-c0".into(),
            span_id: None,
            label: String::new(),
            selection: None,
        };
        let read_views = || {
            let catalog = catalog(
                &built.state,
                KnowledgeCatalogRequest {
                    loupist_id: LOUPIST.into(),
                },
            )
            .unwrap();
            let map = map(
                &built.state,
                crate::knowledge::KnowledgeMapQuery {
                    loupist_id: LOUPIST.into(),
                    max_nodes: None,
                    as_of: None,
                },
            )
            .unwrap();
            let selected =
                selected_reference_hints(&built.state, LOUPIST, std::slice::from_ref(&pin))
                    .unwrap()
                    .expect("the World node must resolve");
            let filtered = host_search_with_options(
                &built.state,
                LOUPIST,
                "*",
                "world",
                &crate::knowledge::SearchOptions {
                    companies: spec
                        .nodes
                        .iter()
                        .filter(|node| node.kind == "company")
                        .map(|node| node.name.clone())
                        .collect(),
                    ..Default::default()
                },
            )
            .unwrap();
            assert!(filtered.as_array().is_some_and(|hits| !hits.is_empty()));
            json!({"catalog": catalog, "map": map, "selected": selected, "filtered": filtered})
        };
        let read_tools =
            || {
                let tools: Vec<_> = [
                (
                    ToolMethod::WorldRead,
                    json!({"scope": "world", "recordId": built.world, "centerNodeId": "node-c0"}),
                ),
                (ToolMethod::WorldSearch, json!({"query": SEARCH_WORD, "scope": "world"})),
                (
                    ToolMethod::WorldChanges,
                    json!({"since": "2025-12-01", "axis": "recorded", "limit": 50}),
                ),
            ]
            .into_iter()
            .map(|(method, params)| {
                let answer = run_tool(&built, None, method, params);
                assert!(answer.result.get("error").is_none(), "{}", answer.result);
                json!({"result": answer.result, "receipts": answer.receipts})
            })
            .collect();
                normalize(&json!(tools), &built.names)
            };
        let expected = (read_views(), read_tools());
        with_loupist_knowledge(&built.state, LOUPIST, |tx, _| {
            switch_to_tables(tx, &built.world)
        })
        .unwrap();
        let actual = (read_views(), read_tools());
        assert_eq!(actual, expected);
        with_loupist_knowledge(&built.state, LOUPIST, |tx, _| {
            tx.execute_batch("DROP TRIGGER knowledge_record_revisions_no_update")?;
            tx.execute(
                "UPDATE knowledge_record_revisions SET payload_json = '{}' WHERE record_id = ?1",
                [&built.world],
            )?;
            tx.execute_batch(
                "CREATE TRIGGER knowledge_record_revisions_no_update BEFORE UPDATE ON knowledge_record_revisions
                 BEGIN SELECT RAISE(ABORT, 'immutable'); END;",
            )?;
            Ok(())
        }).unwrap();
        let views: Value = read_views();
        assert_eq!(views, expected.0);
    }

    #[test]
    fn shared_pack_import_reads_dependencies_from_the_table_store() {
        use crate::knowledge::{shared_pack, world_store};

        let mut spec = Spec::generate(0);
        spec.recaptures.clear();
        spec.reset = None;
        let built = build(&spec, &spec.plan());
        with_loupist_knowledge(&built.state, LOUPIST, |tx, blobs| {
            let dependencies = world_store::dependencies(tx, &built.world)?;
            assert!(!dependencies.is_empty());
            let (head, _) = world_store::load_body(tx, &built.world, world_store::Tier::All)?;
            // Release A exercises table-backed reads. A withdrawal for a
            // missing claim reads the body and dependencies without sealing.
            let import = || shared_pack::import_world(
                tx,
                blobs,
                LOUPIST,
                &shared_pack::WorldImport {
                    import_id: "r1-fixture",
                    pack_id: "r1-fixture",
                    pack_name: "Reader parity",
                    author: None,
                    license: "CC0-1.0",
                    entities: &[],
                    claims: &[],
                    sources: &[],
                    at_ms: head.at_ms + 1_000,
                    known_spans: &Default::default(),
                    withdraw: &std::collections::BTreeSet::from(["claim-not-in-world".into()]),
                    version: None,
                },
            );
            let expected = import()?;
            assert_eq!(expected, shared_pack::WorldImported::default());
            switch_to_tables(tx, &built.world)?;
            tx.execute_batch("DROP TRIGGER knowledge_record_revisions_no_update")?;
            tx.execute(
                "UPDATE knowledge_record_revisions SET payload_json = '{}', dependency_json = '{}'
                 WHERE record_id = ?1",
                [&built.world],
            )?;
            tx.execute_batch(
                "CREATE TRIGGER knowledge_record_revisions_no_update BEFORE UPDATE ON knowledge_record_revisions
                 BEGIN SELECT RAISE(ABORT, 'immutable'); END;",
            )?;
            assert_eq!(import()?, expected);
            assert_eq!(world_store::dependencies(tx, &built.world)?, dependencies);
            Ok(())
        }).unwrap();
    }

    #[test]
    fn shared_pack_removal_purges_a_source_left_only_in_world_history() {
        use super::as_of_oracle::{claim, source};
        use crate::knowledge::{shared_pack, world_store, Authorship, KnowledgeWrite, SealWorld};
        use rusqlite::params;

        const CANARY: &str = "removed-pack-history-canary";
        let spec = Spec::manual(
            vec![source(
                "pack-source",
                Authorship::Publisher,
                Some("2026-04-05"),
                "2026-04-05",
            )],
            vec![claim(CANARY, [0, 1], &[0])],
        );
        let built = build(&spec, &spec.plan());
        let source = &built.sources[&0];
        with_loupist_knowledge(&built.state, LOUPIST, |tx, blobs| {
            let world = &built.world;
            let (head, body) = world_store::load_body(tx, world, world_store::Tier::All)?;
            assert!(body.claims.iter().any(|claim| claim.id == CANARY));
            assert_eq!(
                tx.execute(
                    "INSERT OR REPLACE INTO knowledge_world_checkpoints (
                       world_record_id, seq, revision_id, revision_digest, taken_at_ms, reason,
                       counts_json, dependency_json, snapshot_json
                     )
                     SELECT t.world_record_id, t.seq, r.revision_id, r.revision_digest,
                            r.created_at_ms, 'periodic', t.counts_json, r.dependency_json, s.snapshot_json
                     FROM knowledge_world_tables_state t
                     JOIN knowledge_record_revisions r ON r.revision_id = t.revision_id
                     JOIN knowledge_world_snapshots s ON s.revision_id = r.revision_id
                     WHERE t.world_record_id = ?1",
                    [world],
                )?,
                1
            );
            let write = KnowledgeWrite::bind(tx, blobs);
            let clean = write.seal_world(SealWorld {
                loupist_id: LOUPIST.into(),
                record_id: world.clone(),
                expected_revision_id: Some(head.revision_id),
                at_ms: head.at_ms + 1,
                nodes: body.nodes,
                claims: Vec::new(),
                annotations: Vec::new(),
                dependencies: Vec::new(),
            })?;
            let (_, clean_body) = world_store::load_body(tx, world, world_store::Tier::All)?;
            assert!(clean_body.claims.is_empty());
            assert!(world_store::dependencies(tx, world)?.is_empty());
            assert!(tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM knowledge_world_checkpoints
                     WHERE world_record_id = ?1 AND instr(snapshot_json, ?2) > 0
                       AND instr(dependency_json, ?3) > 0)
                     AND EXISTS(SELECT 1 FROM knowledge_world_row_log
                     WHERE world_record_id = ?1 AND instr(before_json, ?2) > 0)",
                params![world, CANARY, source.record_id],
                |row| row.get::<_, bool>(0),
            )?);
            let refs = shared_pack::ImportRefs {
                claims: [CANARY.into()].into(),
                spans: [source.span_id.clone().unwrap()].into(),
                sources: [source.record_id.clone()].into(),
                ..Default::default()
            };
            assert_eq!(
                shared_pack::remove_world(
                    tx, blobs, LOUPIST, "pack", "Pack", &refs, head.at_ms + 2,
                )?,
                (0, 0)
            );
            let (new_head, new_body) = world_store::load_body(tx, world, world_store::Tier::All)?;
            assert_ne!(new_head.revision_id, clean.revision_id);
            assert_eq!(new_body, clean_body);
            assert!(tx.query_row(
                "SELECT count(*) = 1
                        AND max(revision_id = ?2 AND reason = 'after_reset'
                            AND instr(snapshot_json, ?3) = 0 AND instr(dependency_json, ?4) = 0)
                 FROM knowledge_world_checkpoints WHERE world_record_id = ?1",
                params![world, new_head.revision_id, CANARY, source.record_id],
                |row| row.get::<_, bool>(0),
            )?);
            assert!(!tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM knowledge_world_row_log WHERE world_record_id = ?1)",
                [world],
                |row| row.get::<_, bool>(0),
            )?);
            Ok(())
        })
        .unwrap();
    }
}

#[cfg(test)]
#[test]
fn wave0b_source_retry_refusals_expose_codes_without_host_copy() {
    use crate::app::CommandErrorCode;
    for (error, code) in [
        (
            world_worker_unavailable(),
            CommandErrorCode::WorldWorkerUnavailable,
        ),
        (
            map_knowledge(KnowledgeError::AllowanceChanged),
            CommandErrorCode::AllowanceChanged,
        ),
    ] {
        assert_eq!(error.code, code);
        assert!(error.message.is_empty());
    }
}
