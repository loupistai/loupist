use crate::{
    app::{AppState, CommandError},
    commands::{map_store, now_ms},
    runs::maintenance::MaintenanceActivityKind,
    scheduled_tasks::{
        service,
        types::{Run, RunStatus, SkippedTool, TaskKind},
    },
};
use serde::{Deserialize, Serialize};
use tauri::State;

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(optional_fields = nullable))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InboxRequest {
    pub loupist_id: String,
    pub cursor: Option<String>,
    pub limit: usize,
}
#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ReadRequest {
    pub loupist_id: String,
    pub run_ids: Vec<String>,
}
#[derive(Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct InboxItem {
    pub briefing_context: Option<super::BriefingContext>,
    pub error: Option<String>,
    pub run_id: String,
    pub task_id: String,
    pub kind: TaskKind,
    pub title: String,
    pub status: RunStatus,
    pub summary: String,
    pub started_at_ms: i64,
    pub finished_at_ms: Option<i64>,
    pub read_at_ms: Option<i64>,
    pub thread_id: Option<String>,
    pub message_id: Option<String>,
    pub skipped_tools: Vec<SkippedTool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub undo: Option<crate::knowledge::MessageUndo>,
}
impl From<Run> for InboxItem {
    fn from(r: Run) -> Self {
        Self {
            briefing_context: r.briefing_context,
            error: r.error,
            run_id: r.run_id,
            task_id: r.task_id,
            kind: r.kind,
            title: r.task_title,
            status: r.status,
            summary: r.summary,
            started_at_ms: r.started_at_ms,
            finished_at_ms: r.finished_at_ms,
            read_at_ms: r.read_at_ms,
            thread_id: r.thread_id,
            message_id: r.message_id,
            skipped_tools: r.skipped_tools,
            undo: r.undo,
        }
    }
}
#[derive(Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct InboxPage {
    pub items: Vec<InboxItem>,
    pub next_cursor: Option<String>,
}
#[derive(Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct UnreadCount {
    pub loupist_id: String,
    pub count: u64,
}

pub(crate) fn unread_counts(state: &AppState) -> Result<Vec<UnreadCount>, CommandError> {
    state
        .store
        .list_loupists()
        .map_err(map_store)?
        .into_iter()
        // A Loupist whose folder is offline has no readable inbox; it must
        // not hide every other Loupist's count.
        .map(|loupist| {
            Ok(UnreadCount {
                count: state.store.inbox_unread_count(&loupist.id).unwrap_or(0),
                loupist_id: loupist.id,
            })
        })
        .collect()
}

#[tauri::command(async)]
pub(crate) fn inbox_list(
    request: InboxRequest,
    state: State<'_, AppState>,
) -> Result<InboxPage, CommandError> {
    service::ensure_visible(&state, &request.loupist_id)?;
    let (runs, next_cursor) = state
        .store
        .inbox_page(
            &request.loupist_id,
            request.cursor.as_deref(),
            request.limit,
        )
        .map_err(map_store)?;
    Ok(InboxPage {
        items: runs.into_iter().map(Into::into).collect(),
        next_cursor,
    })
}
#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InboxRunRequest {
    loupist_id: String,
    run_id: String,
}

#[tauri::command(async)]
pub(crate) fn inbox_run_get(
    request: InboxRunRequest,
    state: State<'_, AppState>,
) -> Result<Option<InboxItem>, CommandError> {
    service::ensure_visible(&state, &request.loupist_id)?;
    state
        .store
        .inbox_run(&request.loupist_id, &request.run_id)
        .map(|run| run.map(Into::into))
        .map_err(map_store)
}

#[tauri::command(async)]
pub(crate) fn inbox_mark_read(
    request: ReadRequest,
    state: State<'_, AppState>,
) -> Result<(), CommandError> {
    let _activity = state
        .maintenance
        .admit_kind(MaintenanceActivityKind::ChatMutation)?;
    state.ensure_loupist_available(&request.loupist_id)?;
    state
        .store
        .inbox_mark_read(&request.loupist_id, &request.run_ids, now_ms())
        .map_err(map_store)?;
    state.scheduled.changed();
    super::desktop::changed(&request.loupist_id);
    Ok(())
}
#[tauri::command(async)]
pub(crate) fn inbox_unread_counts(
    state: State<'_, AppState>,
) -> Result<Vec<UnreadCount>, CommandError> {
    unread_counts(&state)
}
