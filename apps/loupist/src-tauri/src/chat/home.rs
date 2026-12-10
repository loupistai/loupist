//! The Loupist's home Thread: one continuous, persisted conversation per Loupist
//! where the Loupist speaks first. Scheduled results arrive here as short host
//! messages; topic Chats never receive proactive messages.

use crate::domain::{TriggerDeliveryReason, TriggerDeliveryState};
use std::collections::HashSet;

use rusqlite::{params, Connection, OptionalExtension};
use uuid::Uuid;

use crate::{
    app::{AppState, CommandError},
    commands::{map_internal, map_store, new_id, now_ms},
    domain::{
        memory_refs_digest, ChatMessage, ChatMessageStatus, ChatRole, ChatSession, HomeAlert,
        HomeDelivery, HomeLink, HomeResultEvidence, MemoryPolicy, NumberCheckStatus,
    },
    runs::coordinator::{RunKind, RunTarget},
    scheduled_tasks::types::{Run, RunStatus},
    store::{StoreError, StoreResult},
};

/// Stored title; the renderer shows the localized "Thread" label instead.
pub(crate) const HOME_TITLE: &str = "Thread";
pub(crate) const HANDOFF_PREFIX: &str = "bot-handoff";
/// Recent runs considered for delivery on each pass.
const DELIVERY_SCAN: usize = 50;

/// One home Thread per Loupist, by construction: the id is derived from the Loupist.
pub(crate) fn home_thread_id(loupist_id: &str) -> String {
    format!("home-{loupist_id}")
}

pub(crate) fn is_home(chat: &ChatSession) -> bool {
    chat.id == home_thread_id(&chat.loupist_id)
}

/// Returns the Loupist's home Thread, creating it with the Loupist's Chat defaults.
pub(crate) fn ensure_home_thread(
    state: &AppState,
    loupist_id: &str,
) -> Result<ChatSession, CommandError> {
    ensure_home_thread_with_fallback(state, loupist_id, None)
}

fn ensure_home_thread_with_fallback(
    state: &AppState,
    loupist_id: &str,
    fallback: Option<MemoryPolicy>,
) -> Result<ChatSession, CommandError> {
    let id = home_thread_id(loupist_id);
    if let Some(chat) = state.store.get_chat(&id).map_err(map_store)? {
        return if chat.loupist_id == loupist_id {
            Ok(chat)
        } else {
            Err(CommandError::conflict(
                "home Thread belongs to another Loupist",
            ))
        };
    }
    let memory_policy = match crate::commands::loupist_configuration(state, loupist_id) {
        Ok(config) => MemoryPolicy {
            use_memory: config.chat.use_memory,
            update_memory: config.chat.update_memory,
        },
        Err(error)
            if matches!(
                error.code,
                crate::app::CommandErrorCode::InvalidConfiguration
                    | crate::app::CommandErrorCode::ConfigurationUnavailable
            ) =>
        {
            fallback.ok_or(error)?
        }
        Err(error) => return Err(error),
    };
    let timestamp = now_ms();
    let chat = ChatSession {
        id,
        loupist_id: loupist_id.to_owned(),
        pi_session_id: Uuid::new_v4().to_string(),
        pi_session_cache: None,
        title: HOME_TITLE.into(),
        title_provisional: false,
        memory_policy,
        messages: Vec::new(),
        set_aside_memory: Vec::new(),
        versions: Vec::new(),
        created_at_ms: timestamp,
        updated_at_ms: timestamp,
        bot_memory: Default::default(),
        control_receipts: Default::default(),
    };
    match state.store.create_chat(&chat) {
        Ok(()) => Ok(chat),
        // A concurrent first open created it; read the winner.
        Err(error) => state
            .store
            .get_chat(&chat.id)
            .map_err(map_store)?
            .ok_or_else(|| map_store(error)),
    }
}

/// A finished run is announced unless it was quiet or the user ended it
/// (Stop, Quit). A run recovery found unfinished, after a crash, is announced
/// as one that could not finish.
fn deliverable(run: &Run, home: &ChatSession, delivered: &HashSet<String>) -> bool {
    (matches!(run.status, RunStatus::Succeeded | RunStatus::Failed)
        || (run.status == RunStatus::Interrupted
            && run.error.as_deref() == Some(crate::scheduled_tasks::UNEXPECTED_INTERRUPTION)))
        && !(run.quiet && run.status == RunStatus::Succeeded)
        && run
            .finished_at_ms
            .is_some_and(|finished| finished >= home.created_at_ms)
        && run.thread_id.as_deref() != Some(home.id.as_str())
        && !delivered.contains(&run.run_id)
}

/// The Thread message for one finished run: its first paragraph and where it
/// came from. Built from the run record and its task definition.
pub(crate) fn delivery_message(state: &AppState, run: &Run) -> Result<ChatMessage, CommandError> {
    let task = state
        .store
        .scheduled_task_get(&run.loupist_id, &run.task_id)
        .map_err(map_store)?;
    let trigger_card = if let Some(trigger) = &run.trigger {
        let mut details = state
            .store
            .scheduled_run_trigger_evaluation(run)
            .map_err(map_store)?
            .as_ref()
            .map(trigger_details)
            .unwrap_or_else(|| crate::domain::HomeTrigger {
                state: None,
                reason_code: None,
                has_explanation_run: None,
                scheduled_for_ms: Some(run.scheduled_for_ms),
                reading: trigger.reading.clone(),
                as_of: trigger.as_of.clone(),
                sources: Vec::new(),
                checked_at_ms: run.started_at_ms,
                explained: false,
                reason: None,
                coalesced: false,
            });
        set_explanation_state(&mut details, run);
        Some(details)
    } else {
        None
    };
    let finished = run.finished_at_ms.unwrap_or(run.started_at_ms);
    let skipped_saved_keys = run
        .skipped_tools
        .iter()
        .filter(|tool| tool.reason == crate::scheduled_tasks::types::SAVED_KEY_PERMISSION_SKIP)
        .map(|tool| tool.name.clone())
        .collect::<Vec<_>>();
    let evidence = if run.status == RunStatus::Succeeded {
        run.thread_id.as_ref().and_then(|thread| {
            state
                .store
                .get_chat(thread)
                .ok()
                .flatten()
                .and_then(|chat| run_answer(&chat, run).map(result_evidence))
        })
    } else {
        None
    };
    Ok(ChatMessage {
        deep: None,
        tool_refusals: Vec::new(),
        feedback: None,
        id: new_id("delivery"),
        role: ChatRole::Assistant,
        status: ChatMessageStatus::Complete,
        content: run.summary.clone(),
        created_at_ms: finished,
        lens_receipts: Vec::new(),
        memory_refs: Vec::new(),
        observed_exact_count: 0,
        refs_truncated: false,
        refs_digest: memory_refs_digest(&[]).map_err(map_internal)?,
        memory_update: None,
        memory_revision: None,
        execution_model: None,
        agent_harness: None,
        attachments: Vec::new(),
        artifact_refs: Vec::new(),
        evidence_refs: Vec::new(),
        retry_context: None,
        historical_selections: Vec::new(),
        continued_from: None,
        learning_question: None,
        schedule_receipts: Vec::new(),
        progress: None,
        performance: None,
        tool_trace: None,
        failure_kind: None,
        host_composed: true,
        steer: false,
        steering: None,
        delivered_instructions: None,
        steering_offsets: None,
        retry_after_seconds: None,
        replaced_model: None,
        delivery: Some(HomeDelivery {
            first_run: run.first_run,
            evidence,
            failure_streak: run.failure_streak.clone(),
            run_id: run.run_id.clone(),
            task_id: run.task_id.clone(),
            task_title: run.task_title.clone(),
            task_kind: run.kind.clone(),
            schedule: task.map(|task| task.schedule),
            run_thread_id: run.thread_id.clone(),
            status: run.status,
            memory_save_skip: run.memory_save_skip,
            discarded_memory_items: run.discarded_memory_items.clone(),
            finished_at_ms: finished,
            skipped_saved_keys: (!skipped_saved_keys.is_empty()).then_some(skipped_saved_keys),
            learned: run
                .message_id
                .as_ref()
                .filter(|_| run.memory_save_skip.is_none())
                .and_then(|id| super::handoff::card_learned(state, &run.loupist_id, id)),
            trigger: trigger_card,
        }),
        as_of: None,
        number_checks: Vec::new(),
        checks_overflow: false,
        as_of_report: None,
        alert: None,

        vocabulary: None,
        handoff: None,
        research_session_id: None,
        research_sessions: Vec::new(),
        handoff_note: None,
        handoff_action: None,
        scheduled: None,
        link: None,
        offers: Vec::new(),
        ask: None,
    })
}

/// The run's answer in its Thread, the one `retain_run_result` recorded.
fn run_answer<'a>(chat: &'a ChatSession, run: &Run) -> Option<&'a ChatMessage> {
    let id = run.message_id.as_ref()?;
    all_messages(chat).find(|answer| &answer.id == id)
}

/// The citations of the run's answer, for the card that shows its explanation.
fn run_answer_evidence_in(
    connection: &Connection,
    run: &Run,
) -> StoreResult<Vec<crate::domain::ChatEvidenceRef>> {
    let Some(thread) = &run.thread_id else {
        return Ok(Vec::new());
    };
    let json: Option<String> = connection
        .query_row(
            "SELECT data_json FROM chat_sessions WHERE id=?1 AND loupist_id=?2",
            params![thread, run.loupist_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(chat) = json
        .map(|data| serde_json::from_str::<ChatSession>(&data))
        .transpose()?
    else {
        return Ok(Vec::new());
    };
    Ok(run_answer(&chat, run)
        .map(|answer| answer.evidence_refs.clone())
        .unwrap_or_default())
}

fn result_evidence(answer: &ChatMessage) -> HomeResultEvidence {
    let checked = answer
        .number_checks
        .iter()
        .filter(|check| {
            matches!(
                check.status,
                NumberCheckStatus::Matched | NumberCheckStatus::Rounded
            )
        })
        .count() as u32;
    let sources = answer
        .evidence_refs
        .iter()
        .filter(|source| !source.user_provided && source.calc_operation.is_none())
        .map(|source| {
            (
                &source.tool_name,
                source.url.as_ref().unwrap_or(&source.content_sha256),
            )
        })
        .collect::<HashSet<_>>()
        .len() as u32;
    HomeResultEvidence {
        figures_checked: checked,
        figures_unmatched: answer.number_checks.len() as u32 - checked,
        sources,
    }
}

fn trim_number(value: f64) -> String {
    let text = format!("{value}");
    text.strip_suffix(".0").map(str::to_owned).unwrap_or(text)
}

/// The Thread message for a crossed line. Rust writes the facts; the renderer
/// shows its own localized sentence from the asset page's dated observation.
pub(crate) fn alert_message(
    alert: &crate::knowledge::assets::LineAlert,
) -> Result<ChatMessage, CommandError> {
    let unit = alert.line.unit.as_deref().unwrap_or_default();
    let value = if unit.is_empty() || unit == "%" {
        format!("{}{unit}", trim_number(alert.line.observed))
    } else {
        format!("{} {unit}", trim_number(alert.line.observed))
    };
    let set_on = crate::local_time::date_at_ms(alert.line.set_at_ms)
        .map(|date| date.to_string())
        .unwrap_or_default();
    let source = alert.evidence.first();
    Ok(ChatMessage {
        deep: None,
        tool_refusals: Vec::new(),
        feedback: None,
        id: new_id("alert"),
        role: ChatRole::Assistant,
        status: ChatMessageStatus::Complete,
        // Model-readable through Chat history.
        content: format!(
            "{} crossed the line you set on {set_on}: {} — {value} ({}). Thesis marked Broken.",
            alert.name, alert.line.claim, alert.fact_date
        ),
        created_at_ms: alert.at_ms,
        lens_receipts: Vec::new(),
        memory_refs: Vec::new(),
        observed_exact_count: 0,
        refs_truncated: false,
        refs_digest: memory_refs_digest(&[]).map_err(map_internal)?,
        memory_update: None,
        memory_revision: None,
        execution_model: None,
        agent_harness: None,
        attachments: Vec::new(),
        artifact_refs: Vec::new(),
        evidence_refs: Vec::new(),
        retry_context: None,
        historical_selections: Vec::new(),
        continued_from: None,
        learning_question: None,
        schedule_receipts: Vec::new(),
        progress: None,
        performance: None,
        tool_trace: None,
        failure_kind: None,
        replaced_model: None,
        host_composed: true,
        steer: false,
        steering: None,
        delivered_instructions: None,
        steering_offsets: None,
        retry_after_seconds: None,
        delivery: None,
        as_of: None,
        number_checks: Vec::new(),
        checks_overflow: false,
        as_of_report: None,
        alert: Some(HomeAlert {
            asset_id: alert.asset_id.clone(),
            move_id: alert.move_id.clone(),
            name: alert.name.clone(),
            symbol: alert.symbol.clone(),
            market: alert.market.clone(),
            claim: alert.line.claim.clone(),
            value,
            set_at_ms: alert.line.set_at_ms,
            fact_date: alert.fact_date.clone(),
            source_url: source.and_then(|evidence| evidence.url.clone()),
            source_title: source
                .map(|evidence| evidence.title.clone())
                .unwrap_or_default(),
        }),

        vocabulary: None,
        handoff: None,
        research_session_id: None,
        research_sessions: Vec::new(),
        handoff_note: None,
        handoff_action: None,
        scheduled: None,
        link: None,
        offers: Vec::new(),
        ask: None,
    })
}

/// A host message with nothing but its text; the caller sets its record.
pub(crate) fn host_message(
    prefix: &str,
    content: String,
    created_at_ms: i64,
) -> Result<ChatMessage, CommandError> {
    Ok(ChatMessage {
        deep: None,
        tool_refusals: Vec::new(),
        feedback: None,
        id: new_id(prefix),
        role: ChatRole::Assistant,
        status: ChatMessageStatus::Complete,
        content,
        created_at_ms,
        lens_receipts: Vec::new(),
        memory_refs: Vec::new(),
        observed_exact_count: 0,
        refs_truncated: false,
        refs_digest: memory_refs_digest(&[]).map_err(map_internal)?,
        memory_update: None,
        memory_revision: None,
        execution_model: None,
        agent_harness: None,
        attachments: Vec::new(),
        artifact_refs: Vec::new(),
        evidence_refs: Vec::new(),
        retry_context: None,
        historical_selections: Vec::new(),
        continued_from: None,
        learning_question: None,
        schedule_receipts: Vec::new(),
        progress: None,
        performance: None,
        tool_trace: None,
        failure_kind: None,
        replaced_model: None,
        host_composed: true,
        steer: false,
        steering: None,
        delivered_instructions: None,
        steering_offsets: None,
        retry_after_seconds: None,
        delivery: None,
        as_of: None,
        number_checks: Vec::new(),
        checks_overflow: false,
        as_of_report: None,
        alert: None,

        vocabulary: None,
        handoff: None,
        research_session_id: None,
        research_sessions: Vec::new(),
        handoff_note: None,
        handoff_action: None,
        scheduled: None,
        link: None,
        offers: Vec::new(),
        ask: None,
    })
}

/// One plain sentence per alert for Chat history (the renderer words its own).
pub(crate) fn vocabulary_message(
    change: &crate::knowledge::SchemaChange,
) -> Result<ChatMessage, CommandError> {
    let kinds = crate::knowledge::added_labels(change);
    let labels: Vec<String> = kinds.iter().map(|kind| kind.labels.en.clone()).collect();
    let korean: Vec<String> = kinds
        .iter()
        .filter_map(|kind| kind.labels.ko.clone())
        .collect();
    let mut message = host_message(
        "vocabulary",
        format!("Your World now also tracks {}.", labels.join(", ")),
        change.created_at_ms,
    )?;
    message.vocabulary = Some(crate::domain::HomeVocabulary {
        change_id: change.change_id.clone(),
        producer: change.producer.as_str().into(),
        labels_ko: if korean.len() == labels.len() {
            korean
        } else {
            Vec::new()
        },
        labels,
    });
    Ok(message)
}

pub(crate) fn link_message(
    view: &crate::knowledge::ConnectionView,
    at_ms: i64,
) -> Result<ChatMessage, CommandError> {
    let through: Vec<&str> = view
        .path
        .iter()
        .take(view.path.len().saturating_sub(1))
        .map(|hop| hop.name.as_str())
        .collect();
    let mut message = host_message(
        "link",
        format!(
            "New link: {} ↔ {} through {}.",
            view.seed_name,
            view.far_name,
            through.join(", ")
        ),
        at_ms,
    )?;
    message.link = Some(HomeLink::from(view));
    Ok(message)
}

fn pending_links(
    state: &AppState,
    loupist_id: &str,
) -> Result<Vec<crate::knowledge::ConnectionView>, CommandError> {
    let at = now_ms();
    crate::commands::assets::with_assets(state, loupist_id, false, |tx| {
        crate::knowledge::connections_to_show(tx, loupist_id, at)
    })
}

fn pending_vocabulary(
    state: &AppState,
    loupist_id: &str,
    home: &ChatSession,
) -> Result<Vec<crate::knowledge::SchemaChange>, CommandError> {
    let posted: HashSet<&str> = all_messages(home)
        .filter_map(|message| message.vocabulary.as_ref())
        .map(|record| record.change_id.as_str())
        .collect();
    let mut changes = crate::commands::assets::with_assets(state, loupist_id, false, |tx| {
        crate::knowledge::recent_changes(tx, loupist_id, 20)
    })?;
    // Creation presets stay in Settings; chat changes stay on their reply's receipt.
    changes.retain(|change| {
        change.producer == crate::knowledge::Producer::Review
            && change.origin.is_none()
            && !posted.contains(change.change_id.as_str())
            && !crate::knowledge::added_labels(change).is_empty()
    });
    changes.reverse();
    Ok(changes)
}

/// Host deliveries belong to the conversation even when an edit hides its tail.
fn all_messages(chat: &ChatSession) -> impl Iterator<Item = &ChatMessage> {
    chat.messages.iter().chain(
        chat.versions
            .iter()
            .flat_map(|version| version.messages.iter()),
    )
}

/// Crossed lines since the Thread began that it has not announced yet.
fn pending_alerts(
    state: &AppState,
    loupist_id: &str,
    home: &ChatSession,
) -> Result<Vec<crate::knowledge::assets::LineAlert>, CommandError> {
    let posted: HashSet<String> = all_messages(home)
        .filter_map(|message| message.alert.as_ref().map(|alert| alert.move_id.clone()))
        .collect();
    Ok(
        crate::commands::assets::with_assets(state, loupist_id, false, |tx| {
            crate::knowledge::assets::line_alerts(tx, loupist_id, home.created_at_ms)
        })?
        .into_iter()
        .filter(|alert| !posted.contains(&alert.move_id))
        .collect(),
    )
}

fn ensure_price_setup_replies(db: &rusqlite::Connection) -> StoreResult<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS bot_price_setup_replies (
            loupist_id TEXT NOT NULL REFERENCES loupist_profiles(id) ON DELETE CASCADE,
            run_id TEXT NOT NULL,
            content TEXT NOT NULL,
            finished_at_ms INTEGER NOT NULL,
            PRIMARY KEY (loupist_id, run_id)
        ) STRICT;",
    )?;
    Ok(())
}

pub(crate) fn queue_price_setup_reply(
    state: &AppState,
    loupist_id: &str,
    run_id: &str,
    content: &str,
) -> Result<(), CommandError> {
    {
        let db = state.store.lock_loupist(loupist_id).map_err(map_store)?;
        ensure_price_setup_replies(&db).map_err(map_store)?;
        db.execute(
            "INSERT OR IGNORE INTO bot_price_setup_replies VALUES (?1,?2,?3,?4)",
            params![loupist_id, run_id, content, now_ms()],
        )
        .map_err(map_internal)?;
    }
    // Reporting a configuration failure can be the first message on this Bot.
    // Creating its transcript here grants no Memory use or writes.
    let home = ensure_home_thread_with_fallback(
        state,
        loupist_id,
        Some(MemoryPolicy {
            use_memory: false,
            update_memory: false,
        }),
    )?;
    deliver_to_home(state, loupist_id, home, false)?;
    Ok(())
}

fn pending_price_setup_replies(
    state: &AppState,
    loupist_id: &str,
) -> StoreResult<Vec<(String, String, i64)>> {
    let db = state.store.lock_loupist(loupist_id)?;
    ensure_price_setup_replies(&db)?;
    let mut select = db.prepare(
        "SELECT run_id, content, finished_at_ms FROM bot_price_setup_replies WHERE loupist_id=?1",
    )?;
    let rows = select.query_map([loupist_id], |row| {
        Ok((row.get(0)?, row.get(1)?, row.get(2)?))
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// Posts pending deliveries into the home Thread, oldest first. A reply
/// running in the Thread owns it, so delivery waits for the next completion
/// or workspace load. Every write tells the renderer. Returns how many
/// messages were posted or updated.
pub(crate) fn deliver_finished_runs(
    state: &AppState,
    loupist_id: &str,
) -> Result<usize, CommandError> {
    let home = ensure_home_thread(state, loupist_id)?;
    deliver_to_home(state, loupist_id, home, false)
}

/// The caller owns the Home target through its Chat admission lease.
pub(super) fn deliver_before_bot_claim(
    state: &AppState,
    owner: &str,
) -> Result<usize, CommandError> {
    let home = ensure_home_thread(state, owner)?;
    deliver_to_home(state, owner, home, true)
}

fn deliver_to_home(
    state: &AppState,
    loupist_id: &str,
    home: ChatSession,
    owns_home_target: bool,
) -> Result<usize, CommandError> {
    let delivered_in = |chat: &ChatSession| -> HashSet<String> {
        all_messages(chat)
            .filter_map(|message| message.delivery.as_ref().map(|d| d.run_id.clone()))
            .collect()
    };
    let runs = state
        .store
        .inbox_runs(loupist_id, None, DELIVERY_SCAN)
        .map_err(map_store)?;
    let questions = crate::scheduled_tasks::questions::pending(state, loupist_id)?;
    let handoffs = state
        .store
        .scheduled_tasks_list(loupist_id)
        .map_err(map_store)?
        .into_iter()
        .filter(|task| task.id.starts_with(HANDOFF_PREFIX))
        .collect::<Vec<_>>();
    let delivered = delivered_in(&home);
    let research = super::handoff::for_delivery(state, loupist_id)?;
    let research_changes = |chat: &ChatSession,
                            research: &[super::handoff::Handoff]|
     -> Vec<(super::handoff::Handoff, Option<usize>)> {
        research
            .iter()
            .filter_map(|handoff| {
                let posted = chat.messages.iter().position(|message| {
                    message
                        .handoff
                        .as_ref()
                        .is_some_and(|record| record.handoff_id == handoff.id)
                });
                match posted {
                    Some(index)
                        if chat.messages[index].handoff.as_ref().is_some_and(|record| {
                            record.status == handoff.status
                                && (handoff.message_id.is_none()
                                    || !(record.answer_unavailable || record.digest_unavailable))
                                && record.connection_id.as_deref() == handoff.link_connection_id()
                                && record.stop_reason == handoff.stop_reason
                                && record.memory_save_skip == handoff.memory_save_skip
                                && record.discarded_memory_items == handoff.discarded_memory_items
                        }) =>
                    {
                        None
                    }
                    None if chat
                        .versions
                        .iter()
                        .flat_map(|version| &version.messages)
                        .any(|message| {
                            message
                                .handoff
                                .as_ref()
                                .is_some_and(|record| record.handoff_id == handoff.id)
                        }) =>
                    {
                        None
                    }
                    posted => Some((handoff.clone(), posted)),
                }
            })
            .collect()
    };
    if !runs.iter().any(|run| deliverable(run, &home, &delivered))
        && handoffs
            .iter()
            .all(|task| all_messages(&home).any(|m| m.id == task.id))
        && questions
            .iter()
            .all(|q| all_messages(&home).any(|m| m.id == q.receipt.task_id))
        && research_changes(&home, &research).is_empty()
        && pending_alerts(state, loupist_id, &home)?.is_empty()
        && pending_vocabulary(state, loupist_id, &home)?.is_empty()
        && pending_links(state, loupist_id)?.is_empty()
        && pending_price_setup_replies(state, loupist_id)
            .map_err(map_store)?
            .is_empty()
    {
        return Ok(0);
    }
    let _mutation = if owns_home_target {
        None
    } else {
        let Ok(lease) = state.register_run(
            new_id("thread-delivery"),
            loupist_id.to_owned(),
            RunKind::ChatMutation,
            RunTarget::ChatThread(home.id.clone()),
        ) else {
            return Ok(0);
        };
        Some(lease)
    };
    crate::commands::chat_runtime::saves::retry_chat_cas(|| {
        let expected = state
            .store
            .get_chat(&home.id)
            .map_err(map_store)?
            .ok_or_else(|| CommandError::not_found("home Thread"))?;
        let delivered = delivered_in(&expected);
        let mut pending = runs
            .iter()
            .filter(|run| deliverable(run, &expected, &delivered))
            .collect::<Vec<_>>();
        pending.sort_by_key(|run| (run.finished_at_ms, run.run_id.clone()));
        let mut posted = Vec::new();
        for q in &questions {
            if !all_messages(&expected).any(|m| m.id == q.receipt.task_id) {
                let mut m = host_message(
                    "bot-question",
                    q.learning_question.as_ref().map_or_else(
                        || format!("{}\n\n{}", q.prompt, q.receipt.question),
                        |question| question.request.clone(),
                    ),
                    q.created_at_ms,
                )?;
                m.id = q.receipt.task_id.clone();
                m.learning_question.clone_from(&q.learning_question);
                posted.push(m);
            }
        }
        for task in &handoffs {
            if all_messages(&expected).any(|message| message.id == task.id) {
                continue;
            }
            let mut message = host_message("bot-handoff", task.title.clone(), task.created_at_ms)?;
            message.id = task.id.clone();
            message.schedule_receipts.push(
                crate::scheduled_tasks::types::ScheduleReceipt::from_task(
                    task,
                    crate::scheduled_tasks::types::ScheduleAction::Created,
                ),
            );
            posted.push(message);
        }
        let mut chat = expected.clone();
        let mut changed = 0;
        for run in &pending {
            let mut message = delivery_message(state, run)?;
            let prior = run.failure_streak.as_ref().and_then(|streak| {
                chat.messages.iter().position(|message| {
                    message
                        .delivery
                        .as_ref()
                        .and_then(|post| post.failure_streak.as_ref())
                        .is_some_and(|existing| existing.id == streak.id)
                })
            });
            if let Some(index) = prior {
                message.id.clone_from(&chat.messages[index].id);
                message.created_at_ms = chat.messages[index].created_at_ms;
                chat.messages[index] = message;
                changed += 1;
            } else {
                posted.push(message);
            }
        }
        let price_setup_replies =
            pending_price_setup_replies(state, loupist_id).map_err(map_store)?;
        for (_, content, at) in &price_setup_replies {
            let mut message = host_message("price-setup-reply", content.clone(), *at)?;
            message.host_composed = false;
            posted.push(message);
        }
        let research = super::handoff::for_delivery(state, loupist_id)?;
        for (handoff, index) in research_changes(&expected, &research) {
            let message =
                super::handoff::message(state, &handoff, index.map(|i| &expected.messages[i]))?;
            match index {
                Some(index) if chat.messages[index] == message => (),
                Some(index) => {
                    chat.messages[index] = message;
                    changed += 1;
                }
                None => posted.push(message),
            }
        }
        let alerts = pending_alerts(state, loupist_id, &expected)?;
        for alert in &alerts {
            posted.push(alert_message(alert)?);
        }
        for change in pending_vocabulary(state, loupist_id, &expected)? {
            posted.push(vocabulary_message(&change)?);
        }
        let links = pending_links(state, loupist_id)?;
        let link_ids: Vec<String> = links
            .iter()
            .map(|link| link.connection_id.clone())
            .collect();
        for link in &links {
            posted.push(link_message(link, now_ms())?);
        }
        if posted.is_empty() && changed == 0 {
            return Ok(0);
        }
        posted.sort_by_key(|message| message.created_at_ms);
        let count = posted.len() + changed;
        chat.messages.extend(posted);
        // The Pi transcript no longer matches; the next turn starts cold and can
        // read these messages through Chat history.
        chat.pi_session_cache = None;
        chat.updated_at_ms = now_ms().max(expected.updated_at_ms.saturating_add(1));
        let at = now_ms();
        #[cfg(test)]
        bot_inbox_delivery_tests::before_chat_write();
        state
            .store
            .replace_chat_with(&expected, &chat, |tx| {
                for (run_id, _, _) in &price_setup_replies {
                    tx.execute(
                        "DELETE FROM bot_price_setup_replies WHERE loupist_id=?1 AND run_id=?2",
                        params![loupist_id, run_id],
                    )?;
                }
                if !link_ids.is_empty() {
                    crate::knowledge::connections_mark_shown(tx, loupist_id, &link_ids, at)
                        .map_err(|error| crate::store::StoreError::Invalid(error.to_string()))?;
                }
                Ok(())
            })
            .map_err(map_store)?;
        for alert in &alerts {
            crate::briefings::desktop::queue_crossing(
                state,
                loupist_id,
                &alert.name,
                &alert.line.claim,
            );
        }
        crate::briefings::desktop::changed(loupist_id);
        Ok(count)
    })
}

fn trigger_card_id(task_id: &str, scheduled_for_ms: i64) -> String {
    let occurrence = format!("{task_id}:{scheduled_for_ms}");
    format!("trigger-{}", crate::util::sha256(occurrence.as_bytes()))
}

/// One card per schedule slot, carrying the evaluation that met the check.
pub(crate) fn trigger_card(
    task: &crate::scheduled_tasks::types::Task,
    evaluation: &crate::scheduled_tasks::types::TriggerEvaluation,
    reason: Option<TriggerDeliveryReason>,
) -> Result<ChatMessage, CommandError> {
    let mut message = host_message("trigger", String::new(), evaluation.at_ms)?;
    message.id = trigger_card_id(&task.id, evaluation.scheduled_for_ms);
    let mut details = trigger_details(evaluation);
    details.state = Some(TriggerDeliveryState::NoExplanation);
    details.reason_code = reason;
    details.has_explanation_run = Some(false);
    message.delivery = Some(HomeDelivery {
        first_run: false,
        evidence: None,
        failure_streak: None,
        run_id: format!("check-{}", message.id),
        task_id: task.id.clone(),
        task_title: task.title.clone(),
        task_kind: task.kind.clone(),
        schedule: Some(task.schedule.clone()),
        run_thread_id: None,
        status: RunStatus::Succeeded,
        memory_save_skip: None,
        discarded_memory_items: None,
        finished_at_ms: evaluation.at_ms,
        skipped_saved_keys: None,
        learned: None,
        trigger: Some(details),
    });
    Ok(message)
}

fn trigger_details(
    evaluation: &crate::scheduled_tasks::types::TriggerEvaluation,
) -> crate::domain::HomeTrigger {
    crate::domain::HomeTrigger {
        state: None,
        reason_code: None,
        has_explanation_run: None,
        scheduled_for_ms: Some(evaluation.scheduled_for_ms),
        reading: evaluation.reading.clone(),
        as_of: evaluation.as_of.clone().unwrap_or_default(),
        sources: crate::scheduled_tasks::trigger::successful_read_sources(&evaluation.ledger),
        checked_at_ms: evaluation.at_ms,
        explained: false,
        reason: None,
        coalesced: evaluation.coalesced,
    }
}

fn set_explanation_state(check: &mut crate::domain::HomeTrigger, run: &Run) {
    check.has_explanation_run = Some(true);
    check.scheduled_for_ms = Some(run.scheduled_for_ms);
    check.explained = run.status == RunStatus::Succeeded && !run.quiet;
    check.reason = None;
    let (state, reason) = match run.status {
        RunStatus::Running => (TriggerDeliveryState::Running, None),
        RunStatus::Succeeded if run.quiet => (
            TriggerDeliveryState::NoExplanation,
            Some(TriggerDeliveryReason::Quiet),
        ),
        RunStatus::Succeeded => (TriggerDeliveryState::Succeeded, None),
        RunStatus::Failed | RunStatus::Interrupted => (
            TriggerDeliveryState::Failed,
            Some(TriggerDeliveryReason::Unfinished),
        ),
    };
    check.state = Some(state);
    check.reason_code = reason;
}

fn home_in(connection: &Connection, loupist_id: &str) -> StoreResult<Option<ChatSession>> {
    let json: Option<String> = connection
        .query_row(
            "SELECT data_json FROM chat_sessions WHERE id=?1 AND loupist_id=?2",
            params![home_thread_id(loupist_id), loupist_id],
            |row| row.get(0),
        )
        .optional()?;
    json.map(|data| Ok(serde_json::from_str(&data)?))
        .transpose()
}

fn save_home_in(connection: &Connection, mut home: ChatSession, now: i64) -> StoreResult<()> {
    home.pi_session_cache = None;
    home.updated_at_ms = now.max(home.updated_at_ms.saturating_add(1));
    home.validate()
        .map_err(|error| StoreError::Invalid(error.to_string()))?;
    connection.execute(
        "UPDATE chat_sessions SET updated_at_ms=?2,data_json=?3 WHERE id=?1 AND loupist_id=?4",
        params![
            home.id,
            home.updated_at_ms,
            serde_json::to_string(&home)?,
            home.loupist_id
        ],
    )?;
    Ok(())
}

pub(crate) fn insert_trigger_card_in(
    connection: &Connection,
    loupist_id: &str,
    mut card: ChatMessage,
    run: Option<&Run>,
    reason: Option<TriggerDeliveryReason>,
    now: i64,
) -> StoreResult<()> {
    let mut home =
        home_in(connection, loupist_id)?.ok_or(StoreError::Conflict("home Thread is missing"))?;
    if all_messages(&home).any(|message| message.id == card.id) {
        return Err(StoreError::Conflict("trigger occurrence already delivered"));
    }
    let delivery = card.delivery.as_mut().expect("trigger card delivery");
    let check = delivery.trigger.as_mut().expect("trigger card reading");
    if let Some(run) = run {
        delivery.run_id.clone_from(&run.run_id);
        delivery.run_thread_id.clone_from(&run.thread_id);
        delivery.status = RunStatus::Running;
        check.state = Some(TriggerDeliveryState::Running);
        check.has_explanation_run = Some(true);
        check.reason_code = None;
    } else if reason.is_some() {
        check.reason_code = reason;
    }
    home.messages.push(card);
    save_home_in(connection, home, now)
}

/// Settle the card in the same transaction as the terminal run, including crash recovery.
pub(crate) fn finish_trigger_card_in(
    connection: &Connection,
    run: &Run,
    explanation: &str,
    now: i64,
) -> StoreResult<()> {
    let Some(mut home) = home_in(connection, &run.loupist_id)? else {
        return Ok(());
    };
    let id = trigger_card_id(&run.task_id, run.scheduled_for_ms);
    let explained = run.status == RunStatus::Succeeded && !run.quiet;
    // The explanation's citations open what met the check.
    let evidence_refs = if explained {
        run_answer_evidence_in(connection, run)?
    } else {
        Vec::new()
    };
    let mut changed = false;
    for message in home
        .messages
        .iter_mut()
        .chain(
            home.versions
                .iter_mut()
                .flat_map(|version| version.messages.iter_mut()),
        )
        .filter(|message| message.id == id)
    {
        let Some(delivery) = message
            .delivery
            .as_mut()
            .filter(|delivery| delivery.run_id == run.run_id)
        else {
            continue;
        };
        let Some(check) = delivery.trigger.as_mut() else {
            continue;
        };
        delivery.status = run.status;
        delivery.finished_at_ms = run.finished_at_ms.unwrap_or(now);
        set_explanation_state(check, run);
        message.content = if explained {
            explanation.to_owned()
        } else {
            run.summary.clone()
        };
        message.evidence_refs.clone_from(&evidence_refs);
        changed = true;
    }
    if changed {
        save_home_in(connection, home, now)?;
    }
    Ok(())
}

#[cfg(test)]
mod bot_inbox_delivery_tests {
    use super::*;
    use crate::{
        commands::chat_runtime::ChatAdmission,
        test_fixtures::{chat_message, create_folder_loupist},
    };
    use std::cell::Cell;

    thread_local! {
        static BEFORE_CHAT_WRITE: Cell<Option<Box<dyn FnOnce()>>> = const { Cell::new(None) };
    }

    pub(super) fn before_chat_write() {
        if let Some(write) = BEFORE_CHAT_WRITE.take() {
            write();
        }
    }

    #[test]
    fn bot_inbox_delivery_retries_the_cas_after_a_released_save_updates_the_chat() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_folder_test(root.path().join("app"));
        let owner = "delivery-race";
        create_folder_loupist(&state.store, owner, &root.path().join("workspace"));
        let home = ensure_home_thread(&state, owner).unwrap();
        let mut checkpoint = home.clone();
        checkpoint.messages.push(chat_message(
            "prior-user",
            ChatRole::User,
            "Check the report",
        ));
        checkpoint.messages.push(chat_message(
            "prior-answer",
            ChatRole::Assistant,
            "Margins rose",
        ));
        state.store.replace_chat(&home, &checkpoint).unwrap();

        let _admission = ChatAdmission::new(&state, "next-turn", owner, &home.id).unwrap();
        queue_price_setup_reply(&state, owner, "pending-delivery", "Price setup finished").unwrap();
        let store = state.store.clone();
        BEFORE_CHAT_WRITE.set(Some(Box::new(move || {
            // A released save can persist its receipt while the new turn owns Home.
            std::thread::spawn(move || {
                let mut settled = checkpoint.clone();
                settled.updated_at_ms += 1;
                settled.messages[1].memory_update = Some(crate::domain::MemoryUpdateResult {
                    status: crate::domain::MemoryUpdateStatus::NoChange,
                    skip_reason: Some(crate::domain::MemorySaveSkipReason::Deadline),
                    commit_id: None,
                    changes: Vec::new(),
                    skipped_kinds: Vec::new(),
                    setup: Vec::new(),
                    discarded_memory_items: None,
                });
                store.replace_chat(&checkpoint, &settled).unwrap();
            })
            .join()
            .unwrap();
        })));

        assert_eq!(deliver_before_bot_claim(&state, owner).unwrap(), 1);
        assert_eq!(deliver_before_bot_claim(&state, owner).unwrap(), 0);
        let stored = state.store.get_chat(&home.id).unwrap().unwrap();
        assert_eq!(stored.messages.len(), 3);
        assert_eq!(
            stored.messages[1]
                .memory_update
                .as_ref()
                .unwrap()
                .skip_reason,
            Some(crate::domain::MemorySaveSkipReason::Deadline)
        );
        assert_eq!(stored.messages[2].content, "Price setup finished");
    }
}

#[cfg(test)]
mod trigger_card_tests {
    use super::*;
    use crate::domain::{ChatEvidenceKind, ChatEvidenceRef};
    use crate::scheduled_tasks::types::TaskKind;

    const LOUPIST: &str = "loupist-a";

    fn citation() -> ChatEvidenceRef {
        ChatEvidenceRef {
            id: format!("ev_{:032x}", 7),
            title: "Bilan semestriel".into(),
            kind: ChatEvidenceKind::Original,
            url: Some("https://filings.example.test/h1".into()),
            provider: None,
            tool_name: "world_read".into(),
            user_provided: false,
            calc_operation: None,
            read_ref: None,
            retrieved_at: "2026-03-17T00:00:00Z".into(),
            published_at: Some("2026-03-16".into()),
            as_of: None,
            coverage: None,
            excerpt: "Le chiffre d'affaires est revu à la hausse.".into(),
            excerpt_match: None,
            excerpt_truncated: false,
            content_sha256: "a".repeat(64),
            warnings: Vec::new(),
            dataset_ref: None,
            model_delivery: None,
            upstream_evidence_ids: Vec::new(),
        }
    }

    fn run(status: RunStatus, quiet: bool) -> Run {
        Run {
            usage: None,
            budget: None,
            failure_streak: None,
            first_run: false,
            discarded_memory_items: None,
            memory_save_skip: None,
            briefing_context: None,
            kind: TaskKind::Custom,
            read_at_ms: None,
            summary: "Guidance is current again.".into(),
            quiet,
            message_id: Some("answer".into()),
            skipped_tools: Vec::new(),
            undo: None,
            id: "row".into(),
            task_id: "task".into(),
            loupist_id: LOUPIST.into(),
            task_revision: 1,
            task_title: "World change".into(),
            thread_id: Some("run-thread".into()),
            run_id: "run".into(),
            scheduled_for_ms: 1_000,
            started_at_ms: 1_000,
            finished_at_ms: Some(2_000),
            status,
            error: None,
            trigger: None,
            provider: None,
        }
    }

    /// The home card of the run's occurrence after `finish_trigger_card_in`.
    fn finished_card(run: &Run) -> ChatMessage {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_test(root.path().join("app"));
        crate::test_fixtures::create_folder_loupist(&state.store, LOUPIST, root.path());
        state
            .store
            .create_chat(&crate::test_fixtures::chat_session(
                &home_thread_id(LOUPIST),
                LOUPIST,
            ))
            .unwrap();
        let mut thread = crate::test_fixtures::chat_session("run-thread", LOUPIST);
        thread.messages.push(ChatMessage {
            evidence_refs: vec![citation()],
            ..crate::test_fixtures::chat_message(
                "answer",
                ChatRole::Assistant,
                "Guidance is current again [1](#evidence-ev_00000000000000000000000000000007).",
            )
        });
        state.store.create_chat(&thread).unwrap();
        let mut card = host_message("trigger", "Reopened: guidance".into(), 1_000).unwrap();
        card.id = trigger_card_id(&run.task_id, run.scheduled_for_ms);
        card.delivery = Some(HomeDelivery {
            first_run: false,
            evidence: None,
            failure_streak: None,
            run_id: run.run_id.clone(),
            task_id: run.task_id.clone(),
            task_title: run.task_title.clone(),
            task_kind: run.kind.clone(),
            schedule: None,
            run_thread_id: run.thread_id.clone(),
            status: RunStatus::Running,
            memory_save_skip: None,
            discarded_memory_items: None,
            finished_at_ms: 1_000,
            skipped_saved_keys: None,
            learned: None,
            trigger: Some(crate::domain::HomeTrigger {
                state: None,
                reason_code: None,
                has_explanation_run: None,
                scheduled_for_ms: None,
                reading: "Reopened: guidance".into(),
                as_of: "2026-03-20".into(),
                sources: Vec::new(),
                checked_at_ms: 1_000,
                explained: false,
                reason: None,
                coalesced: false,
            }),
        });
        let connection = state.store.lock_loupist(LOUPIST).unwrap();
        insert_trigger_card_in(&connection, LOUPIST, card.clone(), Some(run), None, 1_500).unwrap();
        let home = home_in(&connection, LOUPIST).unwrap().unwrap();
        let live = home
            .messages
            .last()
            .unwrap()
            .delivery
            .as_ref()
            .unwrap()
            .trigger
            .as_ref()
            .unwrap();
        assert_eq!(live.state, Some(TriggerDeliveryState::Running));
        assert_eq!(live.has_explanation_run, Some(true));
        assert_eq!(live.reason_code, None);
        finish_trigger_card_in(&connection, run, "Guidance is current again.", 2_000).unwrap();
        let home = home_in(&connection, LOUPIST).unwrap().unwrap();
        home.messages
            .into_iter()
            .find(|message| message.id == card.id)
            .unwrap()
    }

    #[test]
    fn an_empty_successful_summary_stays_empty() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_test(root.path().join("app"));
        crate::test_fixtures::create_folder_loupist(&state.store, LOUPIST, root.path());
        let mut run = run(RunStatus::Succeeded, false);
        run.summary.clear();
        let card = delivery_message(&state, &run).unwrap();
        assert!(card.content.is_empty());
        assert_eq!(card.delivery.unwrap().status, RunStatus::Succeeded);
        run.summary = "The reported estimate is unchanged.".to_owned();
        assert_eq!(delivery_message(&state, &run).unwrap().content, run.summary);
    }

    #[test]
    fn an_explained_card_carries_the_answer_citations() {
        let card = finished_card(&run(RunStatus::Succeeded, false));
        let check = card.delivery.unwrap().trigger.unwrap();
        assert!(check.explained);
        assert_eq!(check.state, Some(TriggerDeliveryState::Succeeded));
        assert_eq!(card.content, "Guidance is current again.");
        assert_eq!(card.evidence_refs, vec![citation()]);
    }

    #[test]
    fn a_card_that_was_not_explained_carries_no_citation() {
        let mut run = run(RunStatus::Failed, false);
        run.summary.clear();
        let card = finished_card(&run);
        let check = card.delivery.unwrap().trigger.unwrap();
        assert!(!check.explained);
        assert_eq!(check.state, Some(TriggerDeliveryState::Failed));
        assert_eq!(check.reason_code, Some(TriggerDeliveryReason::Unfinished));
        assert!(check.reason.is_none());
        assert!(card.content.is_empty());
        assert!(card.evidence_refs.is_empty());
    }

    #[test]
    fn legacy_trigger_cards_project_whether_an_explanation_run_exists() {
        let run = run(RunStatus::Failed, false);
        let failed = finished_card(&run);
        let mut synthetic = failed.clone();
        let delivery = synthetic.delivery.as_mut().unwrap();
        delivery.run_id = format!("check-{}", synthetic.id);
        delivery.run_thread_id = None;
        delivery.status = RunStatus::Succeeded;
        let no_explanation = delivery.run_id.clone();
        for (card, run_id, expected) in [
            (synthetic, no_explanation, false),
            (failed, run.run_id, true),
        ] {
            let mut stored = serde_json::to_value(card).unwrap();
            let trigger = stored["delivery"]["trigger"].as_object_mut().unwrap();
            for field in [
                "state",
                "reason_code",
                "has_explanation_run",
                "scheduled_for_ms",
            ] {
                trigger.remove(field);
            }
            let card: ChatMessage = serde_json::from_value(stored).unwrap();
            let mut home = crate::test_fixtures::chat_session(&home_thread_id(LOUPIST), LOUPIST);
            home.messages.push(card);

            let dto = crate::commands::types::chat_dto(&home).unwrap();
            let delivery = dto.messages[0].delivery.as_ref().unwrap();
            assert_eq!(delivery.run_id, run_id);
            assert_eq!(delivery.task_id, run.task_id);
            let trigger = delivery.trigger.as_ref().unwrap();
            assert!(!trigger.explained);
            assert_eq!(trigger.has_explanation_run, Some(expected));
        }
    }
}
