use super::*;
use crate::domain::ChatFailureKind;
use crate::runs::log::UsageSurface;
use crate::scheduled_tasks::allowance::{admit_world_attempt, Limits, WorldOrigin};
use crate::store::model_usage::{fixture_row, ModelUsageFailure, ModelUsageKind, ModelUsageStatus};

#[cfg(unix)]
#[test]
fn graph_allowance_reloads_an_in_place_limit_reduction() {
    use std::os::fd::AsRawFd;

    let (directory, store) = super::open();
    let path = directory.path().join("config.toml");
    let config = b"background_daily_requests = 40\nworld_chat_daily_requests = 48\n";
    std::fs::write(&path, config).unwrap();
    let file = std::fs::File::options()
        .read(true)
        .write(true)
        .open(path)
        .unwrap();
    // A second write to an already dirty mapped page can leave even ctime unchanged.
    // SAFETY: the private fixture file stays open at its original size while mapped.
    let mapping = unsafe {
        libc::mmap(
            std::ptr::null_mut(),
            config.len(),
            libc::PROT_READ | libc::PROT_WRITE,
            libc::MAP_SHARED,
            file.as_raw_fd(),
            0,
        )
    };
    assert_ne!(mapping, libc::MAP_FAILED);
    let expected = [(40, 48), (40, 40), (40, 64), (32, 40)];
    let observed = expected.map(|(background, world_chat)| {
        let edit = format!(
            "background_daily_requests = {background}\nworld_chat_daily_requests = {world_chat}\n"
        );
        assert_eq!(edit.len(), config.len());
        for (index, byte) in edit.bytes().enumerate() {
            // SAFETY: every offset is inside the live writable mapping.
            unsafe { mapping.cast::<u8>().add(index).write_volatile(byte) };
        }
        let limits = allowance_limits(&store.connection);
        (limits.background, limits.world_chat)
    });
    // SAFETY: all writes and reads have finished.
    assert_eq!(unsafe { libc::munmap(mapping, config.len()) }, 0);
    assert_eq!(observed, expected);
}

struct Case {
    #[allow(dead_code)]
    directory: tempfile::TempDir,
    store: KnowledgeStore,
    settings: GraphProcessingSettings,
    limits: Limits,
    now: i64,
    later: i64,
}

impl Case {
    fn open() -> Self {
        let now = crate::local_time::now().timestamp_millis();
        let (directory, store) = super::open();
        let mut settings = enabled();
        settings.helper_provider = Some("openai".into());
        let limits = allowance_limits(&store.connection);
        assert!(
            limits.world_chat >= 32,
            "chat allowance {}",
            limits.world_chat
        );
        assert!(limits.background / 2 >= 32, "background share");
        Self {
            directory,
            store,
            settings,
            limits,
            now,
            later: tomorrow_noon(now),
        }
    }

    fn retag(&self, job: &GraphJobView, origin: JobOrigin, user: bool, calls: u32) -> GraphJobView {
        self.store
            .transact(|write| {
                let current = get_job(write.tx, &job.loupist_id, &job.job_id)?;
                let mut document = current.document;
                document.origin = origin;
                document.user_attempt = user;
                document.extraction.max_llm_calls = calls;
                write_status(
                    write.tx,
                    &job.job_id,
                    &current.status,
                    &current.status,
                    &document,
                )?;
                Ok(())
            })
            .unwrap();
        self.reload(job)
    }

    fn reload(&self, job: &GraphJobView) -> GraphJobView {
        self.store.graph_job(&job.loupist_id, &job.job_id).unwrap()
    }

    fn usage(
        &self,
        at: i64,
        origin: Option<WorldOrigin>,
        requests: u64,
        provider: &str,
        failure: Option<ChatFailureKind>,
    ) {
        let mut row = fixture_row(at);
        row.finished_at_ms = at;
        row.data.kind = ModelUsageKind::World;
        row.data.surface = UsageSurface::World;
        row.data.world_origin = origin;
        row.data.provider = provider.into();
        row.data.model = "model".into();
        row.data.status = ModelUsageStatus::Ok;
        row.data.started_at_ms = at;
        row.data.measures.requests = Some(requests);
        row.data.failure_kind = failure.map(ModelUsageFailure::Chat);
        self.store
            .connection
            .put_model_usage(
                &format!(
                    "world-usage-{at}-{provider}-{requests}-{}",
                    origin.is_some()
                ),
                &row,
            )
            .unwrap();
    }

    fn state(&self, at: i64) -> crate::scheduled_tasks::allowance::AllowanceState {
        let admission =
            crate::scheduled_tasks::allowance::Admission::prepare(&self.store.connection, None)
                .unwrap();
        admission.state(None, self.limits, at).unwrap()
    }

    fn payload(&self, job_id: &str) -> serde_json::Value {
        let json: String = self
            .store
            .read(|read| {
                Ok(read.tx.query_row(
                    "SELECT payload_json FROM knowledge_graph_outbox WHERE job_id = ?1",
                    [job_id],
                    |row| row.get(0),
                )?)
            })
            .unwrap();
        serde_json::from_str(&json).unwrap()
    }
}

fn another(case: &Case, loupist: &str, world: &(String, String), bytes: &[u8]) -> GraphJobView {
    let source = source_module(&case.store, loupist);
    let (span, revision) = retain(&case.store, loupist, &source, None, bytes);
    add(
        &case.store,
        &case.settings,
        loupist,
        &world.0,
        &world.1,
        &source,
        &revision,
        &span,
    )
}

fn tomorrow_noon(now_ms: i64) -> i64 {
    let now = crate::local_time::at_ms(now_ms).unwrap();
    let noon = now
        .date_naive()
        .succ_opt()
        .unwrap()
        .and_hms_opt(12, 0, 0)
        .unwrap();
    noon.and_local_timezone(*now.offset())
        .single()
        .unwrap()
        .timestamp_millis()
}

/// Daily allowance: a short job waits for midnight with the same call budget,
/// background work does not spend the chat bucket, the fourth claim yields to
/// background, a plan limit holds only background work, and a user attempt
/// runs past the allowance and is counted.
#[test]
fn world_allowance_claim_table() {
    let origin = Case::open();
    let publisher = queued(
        &origin.store,
        &origin.settings,
        "loupist-a",
        b"A publisher filing.",
    );
    assert_eq!(publisher.document.origin, JobOrigin::Background);
    let source = source_module(&origin.store, "loupist-a");
    let mut user_saved = source_request("loupist-a", &source, b"Notes the user kept.");
    user_saved.authorship = crate::knowledge::Authorship::User;
    let retained = origin.store.retain_source(user_saved).unwrap();
    let user_saved_job = origin
        .store
        .transact(|write| write.enqueue_source_world("loupist-a", &retained, &origin.settings, T))
        .unwrap()
        .unwrap();
    assert_eq!(user_saved_job.document.origin, JobOrigin::Chat);
    drop(origin);

    let wait = Case::open();
    let waiting = queued(
        &wait.store,
        &wait.settings,
        "loupist-wait",
        b"Needs more than today.",
    );
    let waiting = wait.retag(&waiting, JobOrigin::Chat, false, 32);
    wait.usage(
        wait.now,
        Some(WorldOrigin::Chat),
        u64::from(wait.limits.world_chat - 5),
        "openai",
        None,
    );
    let parked = claim(&wait.store, &wait.settings, &waiting.job_id, wait.now);
    assert_eq!(parked.status, JOB_QUEUED, "short of the chat allowance");
    assert_eq!(parked.document.extraction.max_llm_calls, 32);
    assert!(
        wait.payload(&waiting.job_id).get("hold").is_none(),
        "a hold is not stored"
    );
    assert!(
        queued_holds(&wait.store.connection, "loupist-wait", wait.now)
            .unwrap()
            .get(&waiting.job_id)
            .is_some_and(|hold| hold.cause == JobHoldCause::Allowance && hold.provider.is_none())
    );
    let started = claim(&wait.store, &wait.settings, &waiting.job_id, wait.later);
    assert_eq!(started.status, JOB_RUNNING, "the next local day admits it");
    assert_eq!(started.document.extraction.max_llm_calls, 32);
    drop(wait);

    let backlog = Case::open();
    let share = backlog.limits.background / 2;
    backlog.usage(
        backlog.now,
        Some(WorldOrigin::Background),
        u64::from(share - 10),
        "openai",
        None,
    );
    let today = backlog.state(backlog.now);
    assert!(
        admit_world_attempt(&today, WorldOrigin::Chat, 32, Some("openai")).is_ok(),
        "a background backlog does not spend the chat allowance"
    );
    assert!(
        admit_world_attempt(&today, WorldOrigin::Background, 32, Some("openai")).is_err(),
        "the backlog spends the background share"
    );
    let background = queued(
        &backlog.store,
        &backlog.settings,
        "loupist-bg",
        b"Background work.",
    );
    let background = backlog.retag(&background, JobOrigin::Background, false, 32);
    let running = claim(
        &backlog.store,
        &backlog.settings,
        &background.job_id,
        backlog.later,
    );
    assert_eq!(running.status, JOB_RUNNING);
    let chat = queued(
        &backlog.store,
        &backlog.settings,
        "loupist-chat",
        b"Chat work.",
    );
    let _chat = backlog.retag(&chat, JobOrigin::Chat, false, backlog.limits.world_chat);
    let beside = backlog.state(backlog.later);
    assert!(
        admit_world_attempt(
            &beside,
            WorldOrigin::Chat,
            backlog.limits.world_chat,
            Some("openai"),
        )
        .is_ok(),
        "a running background reservation stays out of the chat bucket"
    );
    drop(backlog);

    let order = Case::open();
    let order_world = world(&order.store, "loupist-order");
    let mut ranked = vec![another(
        &order,
        "loupist-order",
        &order_world,
        b"background first",
    )];
    for index in 0..4 {
        let job = another(
            &order,
            "loupist-order",
            &order_world,
            format!("chat {index}").as_bytes(),
        );
        ranked.push(order.retag(&job, JobOrigin::Chat, false, 8));
    }
    ranked[0] = order.reload(&ranked[0]);
    assert_eq!(ranked[0].document.origin, JobOrigin::Background);
    let mut streak = 0;
    let mut claimed = Vec::new();
    for _ in 0..4 {
        let picked = pick_claim(&ranked, streak).unwrap();
        claimed.push(if picked.document.origin == JobOrigin::Chat {
            "chat"
        } else {
            "background"
        });
        streak = note_claim_streak(streak, &picked.document);
        let id = picked.job_id.clone();
        ranked.retain(|job| job.job_id != id);
    }
    assert_eq!(claimed, ["chat", "chat", "chat", "background"]);
    drop(order);

    let plan = Case::open();
    plan.store
        .transact(|write| {
            store_settings(write.tx, "loupist-plan", &plan.settings)?;
            Ok(())
        })
        .unwrap();
    let plan_world = world(&plan.store, "loupist-plan");
    let limited = another(&plan, "loupist-plan", &plan_world, b"Background on openai.");
    let limited = plan.retag(&limited, JobOrigin::Background, false, 8);
    let chat_same = another(&plan, "loupist-plan", &plan_world, b"Chat on openai.");
    let chat_same = plan.retag(&chat_same, JobOrigin::Chat, false, 8);
    plan.usage(
        plan.now,
        Some(WorldOrigin::Background),
        1,
        "openai",
        Some(ChatFailureKind::PlanLimit),
    );
    let held = claim(&plan.store, &plan.settings, &limited.job_id, plan.now);
    assert_eq!(held.status, JOB_QUEUED);
    assert_eq!(held.document.extraction.max_llm_calls, 8);
    let hold = queued_holds(&plan.store.connection, "loupist-plan", plan.now)
        .unwrap()
        .remove(&limited.job_id)
        .unwrap();
    assert_eq!(hold.cause, JobHoldCause::PlanLimit);
    assert_eq!(hold.provider.as_deref(), Some("openai"));
    assert!(
        !queued_holds(&plan.store.connection, "loupist-plan", plan.now)
            .unwrap()
            .contains_key(&chat_same.job_id)
    );
    let chat_ran = claim(&plan.store, &plan.settings, &chat_same.job_id, plan.now);
    assert_eq!(
        chat_ran.status, JOB_RUNNING,
        "chat origin ignores the provider hold"
    );
    plan.store
        .transact(|write| {
            let job = get_job(write.tx, "loupist-plan", &chat_ran.job_id)?;
            write_status(
                write.tx,
                &job.job_id,
                JOB_RUNNING,
                JOB_COMPLETED,
                &job.document,
            )?;
            Ok(())
        })
        .unwrap();
    let next_day = claim(&plan.store, &plan.settings, &limited.job_id, plan.later);
    assert_eq!(
        next_day.status, JOB_RUNNING,
        "the provider hold ends at local midnight"
    );
    drop(plan);

    let user = Case::open();
    let user_world = world(&user.store, "loupist-user");
    let attempt = another(&user, "loupist-user", &user_world, b"Read now.");
    let attempt = user.retag(&attempt, JobOrigin::Chat, true, 32);
    assert!(attempt.document.user_attempt);
    let small = another(&user, "loupist-user", &user_world, b"Ordinary chat.");
    let _small = user.retag(&small, JobOrigin::Chat, false, 8);
    let left = 10;
    user.usage(
        user.now,
        Some(WorldOrigin::Chat),
        u64::from(user.limits.world_chat - left),
        "other",
        None,
    );
    let before = user.state(user.now);
    assert!(admit_world_attempt(&before, WorldOrigin::Chat, 8, Some("openai")).is_ok());
    assert!(admit_world_attempt(&before, WorldOrigin::Chat, 32, Some("openai")).is_err());
    let ran = claim(&user.store, &user.settings, &attempt.job_id, user.now);
    assert_eq!(ran.status, JOB_RUNNING, "a user attempt is not refused");
    assert_eq!(ran.document.extraction.max_llm_calls, 32);
    assert_eq!(ran.document.origin, JobOrigin::Chat);
    let reserved = user.state(user.now);
    assert!(
        admit_world_attempt(&reserved, WorldOrigin::Chat, 8, Some("openai")).is_err(),
        "the running user attempt is reserved as chat"
    );
    user.store
        .transact(|write| {
            let job = get_job(write.tx, "loupist-user", &attempt.job_id)?;
            write_status(
                write.tx,
                &job.job_id,
                JOB_RUNNING,
                JOB_COMPLETED,
                &job.document,
            )?;
            Ok(())
        })
        .unwrap();
    let released = user.state(user.now);
    assert!(
        admit_world_attempt(&released, WorldOrigin::Chat, 8, Some("openai")).is_ok(),
        "ending the attempt releases the reservation"
    );
    user.usage(user.now + 1, Some(WorldOrigin::Chat), 32, "other", None);
    let after = user.state(user.now);
    assert!(
        admit_world_attempt(&after, WorldOrigin::Chat, 8, Some("openai")).is_err(),
        "the user attempt's calls were counted in the chat bucket"
    );
    drop(user);
}

#[test]
fn twenty_daily_calls_admit_chunk_zero_and_stop_dispatch_at_twenty() {
    let mut case = Case::open();
    case.settings.max_llm_calls = 32;
    let job = queued(
        &case.store,
        &case.settings,
        "loupist-a",
        b"One source episode.",
    );
    let job = case.retag(&job, JobOrigin::Chat, false, case.settings.max_llm_calls);
    assert_eq!(job.document.chunk_index, Some(0));
    case.usage(
        case.now,
        Some(WorldOrigin::Chat),
        u64::from(case.limits.world_chat - 20),
        "openai",
        None,
    );
    assert!(queued_holds(&case.store.connection, "loupist-a", case.now)
        .unwrap()
        .is_empty());
    let running = claim(&case.store, &case.settings, &job.job_id, case.now);
    assert_eq!(running.status, JOB_RUNNING);
    assert_eq!(
        running.document.extraction.max_llm_calls,
        case.settings.max_llm_calls
    );
    assert_eq!(running.document.daily_llm_calls, Some(20));
    let attempt = running.document.attempt_id.as_deref().unwrap();
    let mut log =
        crate::runs::log::RunLog::new("world", &running.loupist_id, &job.job_id, case.now);
    log.world_origin = Some(WorldOrigin::Chat);
    let account =
        crate::knowledge::graph_service::WorldAccount::new(case.store.connection.clone(), log);
    let model = ("openai".into(), "fixture".into());
    for _ in 0..20 {
        let call =
            crate::knowledge::world_extract::ModelCharge::new(attempt, model.clone(), case.now);
        account.account(&call, 1).unwrap();
        case.store
            .transact(|write| reserve_model_call(write.tx, &job.job_id, attempt))
            .unwrap();
    }
    assert!(case
        .store
        .transact(|write| reserve_model_call(write.tx, &job.job_id, attempt))
        .is_err());
    assert!(
        admit_world_attempt(&case.state(case.now), WorldOrigin::Chat, 1, Some("openai")).is_err()
    );
    let paused = case
        .store
        .transact(|write| {
            defer_daily_exhaustion(write.tx, &case.settings, &job.job_id, attempt, 20, case.now)
        })
        .unwrap();
    assert_eq!(paused.status, JOB_PAUSED);
    assert_eq!(paused.retryable, Some(true));
    assert_eq!(
        paused.document.extraction.max_llm_calls,
        case.settings.max_llm_calls - 20
    );
    assert_eq!(paused.document.daily_llm_calls, None);
}

fn recover_legacy_daily_stop(resume: bool) {
    let mut case = Case::open();
    let job = queued(
        &case.store,
        &case.settings,
        "loupist-a",
        "A".repeat(EPISODE_CHUNK_CHARS * 2).as_bytes(),
    );
    case.store
        .transact(|write| store_settings(write.tx, "loupist-a", &case.settings))
        .unwrap();
    let source = &job
        .document
        .source_binding
        .as_ref()
        .unwrap()
        .source_record_id;
    let job = case.retag(&job, JobOrigin::Chat, false, DEFAULT_LLM_CALLS);
    let spent = 20;
    let remaining = DEFAULT_LLM_CALLS - spent;
    case.usage(
        case.now,
        Some(WorldOrigin::Chat),
        u64::from(case.limits.world_chat - spent),
        "openai",
        None,
    );
    let running = claim(&case.store, &case.settings, &job.job_id, case.now);
    assert_eq!(running.document.daily_llm_calls, Some(spent));
    let attempt = running.document.attempt_id.as_deref().unwrap();
    let paused = case
        .store
        .transact(|write| {
            for _ in 0..spent {
                reserve_model_call(write.tx, &job.job_id, attempt)?;
            }
            // Earlier builds used the Source exhaustion transition here.
            let mut parked =
                pause_exhausted_attempt(write.tx, &job.job_id, attempt, false, case.now)?;
            parked.document.failure = None;
            write_status(
                write.tx,
                &job.job_id,
                JOB_PAUSED,
                JOB_PAUSED,
                &parked.document,
            )?;
            get_job(write.tx, "loupist-a", &job.job_id)
        })
        .unwrap();
    assert_eq!(paused.status, JOB_PAUSED);
    assert!(paused.document.inference_attempted);
    assert!(case
        .payload(&job.job_id)
        .get("dailyRetryMinCalls")
        .is_none());
    assert_eq!(paused.retryable, Some(true));
    let before = case.store.graph_jobs("loupist-a").unwrap();
    assert!(before.len() > 1);
    assert!(before.iter().all(|span| span.status == JOB_PAUSED));

    if resume {
        case.settings.paused = true;
        let count = case
            .store
            .transact(|write| resume_processing(write.tx, &mut case.settings, "loupist-a"))
            .unwrap();
        assert_eq!(count as usize, before.len());
        assert!(!case.settings.paused);
    } else {
        let retried =
            retry_admitted_source(&case.store.connection, "loupist-a", source, case.now).unwrap();
        assert_eq!(retried.job_id, job.job_id);
    }
    let after = case.store.graph_jobs("loupist-a").unwrap();
    assert!(after.iter().all(|span| span.status == JOB_QUEUED));
    assert_eq!(
        after
            .iter()
            .map(|span| span.document.extraction.max_llm_calls)
            .sum::<u32>(),
        remaining
    );
    let head = case.reload(&job);
    assert!(!head.document.inference_attempted);
    assert_eq!(head.document.user_attempt, !resume);
    let start_at = if resume { case.later } else { case.now };
    let running = claim(&case.store, &case.settings, &job.job_id, start_at);
    assert_eq!(running.status, JOB_RUNNING);
    assert_eq!(running.document.extraction.max_llm_calls, remaining);
    assert_eq!(
        running.document.daily_llm_calls,
        resume.then_some(remaining)
    );
}

#[test]
fn resume_recovers_an_unmarked_daily_exhaustion() {
    recover_legacy_daily_stop(true);
}

#[test]
fn try_again_recovers_an_unmarked_daily_exhaustion() {
    recover_legacy_daily_stop(false);
}

#[test]
fn a_held_fast_provider_falls_back_without_blocking_background_world_jobs() {
    use crate::providers::status::{
        background_hold, transition, BackgroundHold, CredentialKind, Trigger, PROBE_WINDOW_MS,
    };

    let mut case = Case::open();
    case.settings.helper_provider = Some("openai".into());
    case.settings.helper_model = Some("gpt-6-luna".into());
    case.settings.helper_model_profile_id = Some("openai/gpt-6-luna".into());
    case.settings.fast_model = Some("anthropic/fast".into());
    let owner = "loupist-a";
    let job = queued(&case.store, &case.settings, owner, b"A background filing.");
    let job = case.retag(&job, JobOrigin::Background, false, DEFAULT_LLM_CALLS);
    case.store
        .transact(|write| store_settings(write.tx, owner, &case.settings))
        .unwrap();
    // This window is near local noon so a due probe is still on the day of the failure.
    let limited_at = case.later - 2 * PROBE_WINDOW_MS;
    let probe_at = limited_at + PROBE_WINDOW_MS;
    let connected = transition(
        None,
        "anthropic",
        Trigger::Connected(CredentialKind::Plan),
        limited_at,
    );
    let limited = transition(
        connected,
        "anthropic",
        Trigger::Failure(ChatFailureKind::PlanLimit),
        limited_at,
    )
    .unwrap();
    case.store
        .connection
        .provider_status_transition("anthropic", |_| Some((&limited).into()))
        .unwrap();
    case.usage(
        limited_at,
        Some(WorldOrigin::Chat),
        1,
        "anthropic",
        Some(ChatFailureKind::PlanLimit),
    );
    assert_eq!(
        background_hold(&case.store.connection, "anthropic", probe_at),
        BackgroundHold::ProbeDue
    );

    // Small helper calls fall back to main `openai` when `anthropic` is held,
    // so the background job is NOT blocked by `fast_model`'s provider hold.
    assert!(queued_holds(&case.store.connection, owner, probe_at)
        .unwrap()
        .is_empty());
    assert_eq!(
        claim(&case.store, &case.settings, &job.job_id, probe_at).status,
        JOB_RUNNING
    );
}

#[test]
fn a_limited_main_provider_admits_one_recovery_job_and_releases_the_same_day_hold() {
    use crate::providers::status::{
        record_in, transition, CredentialKind, Trigger, PROBE_WINDOW_MS,
    };
    let mut case = Case::open();
    // Leave room for both filings after the account recovers.
    case.settings.max_llm_calls = 8;
    let owner = "loupist-a";
    let main_job = queued(&case.store, &case.settings, owner, b"First filing.");
    let second = queued(&case.store, &case.settings, "loupist-b", b"Second filing.");
    case.store
        .transact(|write| store_settings(write.tx, owner, &case.settings))
        .unwrap();
    let limited_at = case.now - PROBE_WINDOW_MS;
    let probe_at = case.now;
    let main_connected = transition(
        None,
        "openai",
        Trigger::Connected(CredentialKind::Plan),
        limited_at,
    );
    let main_limited = transition(
        main_connected,
        "openai",
        Trigger::Failure(ChatFailureKind::PlanLimit),
        limited_at,
    )
    .unwrap();
    case.store
        .connection
        .provider_status_transition("openai", |_| Some((&main_limited).into()))
        .unwrap();
    case.usage(
        limited_at,
        Some(WorldOrigin::Chat),
        1,
        "openai",
        Some(ChatFailureKind::PlanLimit),
    );
    let before = probe_at - 1;
    let holds = queued_holds(&case.store.connection, owner, before).unwrap();
    assert_eq!(holds[&main_job.job_id].cause, JobHoldCause::PlanLimit);
    assert_eq!(
        claim(&case.store, &case.settings, &main_job.job_id, before).status,
        JOB_QUEUED
    );
    assert_eq!(
        claim(&case.store, &case.settings, &main_job.job_id, probe_at).status,
        JOB_RUNNING
    );
    assert_eq!(
        claim(&case.store, &case.settings, &second.job_id, probe_at).status,
        JOB_QUEUED
    );
    for user_attempt in [false, true] {
        case.retag(
            &second,
            JobOrigin::Chat,
            user_attempt,
            case.settings.max_llm_calls,
        );
        assert_eq!(
            claim(&case.store, &case.settings, &second.job_id, probe_at).status,
            JOB_QUEUED
        );
    }
    case.retag(
        &second,
        JobOrigin::Background,
        false,
        case.settings.max_llm_calls,
    );
    assert!(record_in(
        &case.store.connection,
        case.directory.path(),
        case.directory.path(),
        "openai",
        Trigger::Success
    )
    .unwrap());
    assert_eq!(
        claim(&case.store, &case.settings, &second.job_id, probe_at + 1).status,
        JOB_RUNNING
    );
}

#[test]
fn read_now_promotes_a_held_queued_source_without_refilling_it() {
    let case = Case::open();
    let job = queued(&case.store, &case.settings, "loupist-a", b"Held source");
    let source = job
        .document
        .source_binding
        .as_ref()
        .unwrap()
        .source_record_id
        .clone();
    let calls = job.document.extraction.max_llm_calls;
    let admitted = case.state(case.now);
    let refused = case
        .store
        .transact(|write| {
            retry_source_with_allowance(
                write.tx,
                &case.settings,
                "loupist-a",
                &source,
                Some(&admitted),
            )
        })
        .unwrap_err();
    assert!(matches!(refused, KnowledgeError::Invalid(_)));
    let waiting = case.store.graph_job("loupist-a", &job.job_id).unwrap();
    assert!(!waiting.document.user_attempt);
    assert_eq!(waiting.document.extraction.max_llm_calls, calls);

    case.retag(&waiting, JobOrigin::Chat, false, calls);
    case.usage(
        case.now,
        Some(WorldOrigin::Chat),
        u64::from(case.limits.world_chat),
        "openai",
        None,
    );
    let held = case.state(case.now);
    let promoted = case
        .store
        .transact(|write| {
            retry_source_with_allowance(write.tx, &case.settings, "loupist-a", &source, Some(&held))
        })
        .unwrap();
    assert!(promoted.document.user_attempt);
    assert_eq!(promoted.document.origin, JobOrigin::Chat);
    assert_eq!(promoted.status, JOB_QUEUED);
    assert_eq!(promoted.document.extraction.max_llm_calls, calls);
}

#[test]
fn read_now_returns_the_promoted_source_and_frees_admission() {
    let case = Case::open();
    let job = queued(&case.store, &case.settings, "loupist-a", b"Held source");
    let source = job
        .document
        .source_binding
        .as_ref()
        .unwrap()
        .source_record_id
        .clone();
    let calls = job.document.extraction.max_llm_calls;
    case.retag(&job, JobOrigin::Chat, false, calls);
    case.usage(
        case.now,
        Some(WorldOrigin::Chat),
        u64::from(case.limits.world_chat),
        "openai",
        None,
    );
    let promoted = retry_admitted_source(&case.store.connection, "loupist-a", &source, case.now)
        .expect("Read now returns");
    assert!(promoted.document.user_attempt);
    assert_eq!(promoted.document.origin, JobOrigin::Chat);
    assert_eq!(promoted.status, JOB_QUEUED);
    assert_eq!(promoted.document.extraction.max_llm_calls, calls);
    assert!(promoted.hold.is_none());
    drop(
        crate::scheduled_tasks::allowance::Admission::prepare(
            &case.store.connection,
            Some("loupist-a"),
        )
        .expect("admission is free after Read now"),
    );
}

#[test]
fn a_successful_source_retry_frees_admission() {
    let case = Case::open();
    let job = queued(&case.store, &case.settings, "loupist-a", b"Stopped source");
    let source = job
        .document
        .source_binding
        .as_ref()
        .unwrap()
        .source_record_id
        .clone();
    let mut document = job.document.clone();
    document.inference_attempted = true;
    document.failure = Some(JobFailure {
        kind: JobFailureKind::InvalidJson,
        at_ms: case.now,
    });
    case.store
        .transact(|write| {
            store_settings(write.tx, "loupist-a", &case.settings)?;
            write_status(
                write.tx,
                &job.job_id,
                JOB_QUEUED,
                JOB_FAILED_EXTRACTION,
                &document,
            )
        })
        .unwrap();
    let retried = retry_admitted_source(&case.store.connection, "loupist-a", &source, case.now)
        .expect("Try again returns");
    assert_eq!(retried.status, JOB_QUEUED);
    assert!(retried.document.user_attempt);
    assert_eq!(
        retried.document.extraction.max_llm_calls,
        case.settings.max_llm_calls
    );
    drop(
        crate::scheduled_tasks::allowance::Admission::prepare(
            &case.store.connection,
            Some("loupist-a"),
        )
        .expect("admission is free after a successful retry"),
    );
}

/// A Source saved by a Chat turn stores the origin admitted for that turn,
/// and World reads it back whatever the Chat id or its runs say. A capture
/// stored without one reads as background unless the user saved it.
#[test]
fn a_source_save_keeps_the_origin_admitted_for_its_turn() {
    let case = Case::open();
    let enqueue = |retained: &crate::knowledge::RetainedSource| {
        case.store
            .transact(|write| write.enqueue_source_world("loupist-a", retained, &case.settings, T))
            .unwrap()
            .unwrap()
            .document
            .origin
    };
    for (index, (chat, authorship, admitted)) in [
        (
            "scheduled-chat-run-1",
            Authorship::Publisher,
            JobOrigin::Chat,
        ),
        ("chat-existing", Authorship::User, JobOrigin::Background),
        ("chat-existing", Authorship::Publisher, JobOrigin::Chat),
    ]
    .into_iter()
    .enumerate()
    {
        let request = source_request("loupist-a", "", format!("Turn {index}.").as_bytes());
        let retained = case
            .store
            .transact(|write| {
                write.retain_new_source_with_origin(
                    crate::knowledge::RetainNewSource {
                        origin: request.origin.clone(),
                        loupist_id: request.loupist_id.clone(),
                        at_ms: request.at_ms,
                        title: request.title.clone(),
                        source_class: request.source_class,
                        origin_locator: format!("{}-{index}", request.origin_locator),
                        provider_identity: request.provider_identity.clone(),
                        authorship,
                        coverage: request.coverage,
                        origin_chat_id: Some(chat.into()),
                        request_ref: request.request_ref.clone(),
                        declared_digest: request.declared_digest.clone(),
                        material: request.material.clone(),
                        publication_time: request.publication_time.clone(),
                    },
                    &format!("answer-{index}"),
                    admitted,
                    None,
                )
            })
            .unwrap();
        assert_eq!(enqueue(&retained), admitted, "{chat} {authorship:?}");
    }
    // Captures stored without an origin: a Chat id alone no longer makes one chat.
    for (index, authorship, expected) in [
        (0, Authorship::Publisher, JobOrigin::Background),
        (1, Authorship::User, JobOrigin::Chat),
    ] {
        let module = source_module(&case.store, "loupist-a");
        let mut request = source_request(
            "loupist-a",
            &module,
            format!("Unmarked {index}.").as_bytes(),
        );
        request.authorship = authorship;
        request.origin_chat_id = Some("chat-1".into());
        let retained = case.store.retain_source(request).unwrap();
        assert_eq!(enqueue(&retained), expected, "{authorship:?}");
    }
}

#[test]
fn a_failed_hold_lookup_still_returns_the_committed_retry() {
    let case = Case::open();
    let job = queued(&case.store, &case.settings, "loupist-a", b"Saved retry");
    let returned = committed_retry(
        job.clone(),
        Err(KnowledgeError::Invalid("hold lookup failed")),
    );
    assert_eq!(returned.job_id, job.job_id);
    assert_eq!(returned.status, job.status);
    assert!(returned.hold.is_none());
}

#[test]
fn an_allowance_held_world_job_keeps_its_hold_and_budget_across_restart() {
    let now = crate::local_time::now().timestamp_millis();
    let (directory, store) = super::open();
    let path = directory.path().join("knowledge.sqlite");
    let mut settings = enabled();
    settings.helper_provider = Some("openai".into());
    let limits = allowance_limits(&store.connection);
    let waiting = queued(&store, &settings, "loupist-held", b"Needs more than today.");
    let job_id = waiting.job_id.clone();
    let waiting = {
        store
            .transact(|write| {
                let current = get_job(write.tx, "loupist-held", &job_id)?;
                let mut document = current.document;
                document.origin = JobOrigin::Chat;
                document.extraction.max_llm_calls = 32;
                write_status(
                    write.tx,
                    &job_id,
                    &current.status,
                    &current.status,
                    &document,
                )?;
                Ok(())
            })
            .unwrap();
        store.graph_job("loupist-held", &job_id).unwrap()
    };
    let mut row = fixture_row(now);
    row.finished_at_ms = now;
    row.data.kind = ModelUsageKind::World;
    row.data.surface = UsageSurface::World;
    row.data.world_origin = Some(WorldOrigin::Chat);
    row.data.provider = "openai".into();
    row.data.model = "model".into();
    row.data.status = ModelUsageStatus::Ok;
    row.data.started_at_ms = now;
    row.data.measures.requests = Some(u64::from(limits.world_chat - 5));
    store
        .connection
        .put_model_usage("held-world-budget", &row)
        .unwrap();
    let parked = claim(&store, &settings, &waiting.job_id, now);
    assert_eq!(parked.status, JOB_QUEUED);
    assert_eq!(parked.document.extraction.max_llm_calls, 32);
    assert_eq!(
        queued_holds(&store.connection, "loupist-held", now)
            .unwrap()
            .get(&job_id)
            .map(|hold| hold.cause),
        Some(JobHoldCause::Allowance)
    );
    drop(store);

    let store = KnowledgeStore::open(&path).unwrap();
    let reloaded = store.graph_job("loupist-held", &job_id).unwrap();
    assert_eq!(reloaded.status, JOB_QUEUED);
    assert_eq!(reloaded.document.extraction.max_llm_calls, 32);
    assert_eq!(
        queued_holds(&store.connection, "loupist-held", now)
            .unwrap()
            .get(&job_id)
            .map(|hold| hold.cause),
        Some(JobHoldCause::Allowance)
    );
}

#[test]
fn cross_folder_admission_and_refund_see_one_complete_accounting_state() {
    use crate::fs::loupist_root::BoundLoupistRoot;
    use crate::runs::log::RunLog;
    use crate::scheduled_tasks::allowance::{world_remaining, Admission};
    use std::{sync::mpsc, time::Duration};

    let directory = tempfile::tempdir().unwrap();
    let store = std::sync::Arc::new(
        crate::store::SqliteStore::open_catalog(directory.path().join("catalog.sqlite")).unwrap(),
    );
    let owner = "loupist-refund";
    let target = "loupist-admit";
    for id in [owner, target] {
        let path = directory.path().join(id);
        std::fs::create_dir(&path).unwrap();
        let root = BoundLoupistRoot::open_unbound(path.canonicalize().unwrap()).unwrap();
        let mut profile = crate::test_fixtures::loupist_profile(id);
        profile.workspace_root = root.path().to_str().unwrap().into();
        profile.root_filesystem_identity = root.identity();
        store.create_loupist(&profile).unwrap();
    }
    let knowledge = KnowledgeStore::for_loupist(store.clone(), owner).unwrap();
    let settings = enabled();
    let job = queued(&knowledge, &settings, owner, b"Shared daily allowance.");
    let now = crate::local_time::now().timestamp_millis();
    let running = claim(&knowledge, &settings, &job.job_id, now);
    let origin = allowance_origin(&running.document);
    let attempt = running.document.attempt_id.unwrap();
    let mut log = RunLog::new("world", owner, &job.job_id, now);
    log.world_origin = Some(origin);
    let account = crate::knowledge::graph_service::WorldAccount::new(store.clone(), log);
    let model = ("fixture".into(), "fixture-local".into());
    let call = crate::knowledge::world_extract::ModelCharge::new(&attempt, model, now);
    assert!(
        account_model_call(&knowledge, &job.job_id, &attempt, &call.id, || account
            .account(&call, 1))
        .unwrap()
    );
    assert!(
        !account_model_call(&knowledge, &job.job_id, &attempt, &call.id, || panic!(
            "duplicate debit"
        ))
        .unwrap()
    );

    // A different folder has already read the running reservation and will
    // read the shared ledger only after opening its own transaction.
    std::thread::scope(|scope| {
        let admission = Admission::prepare(&store, Some(target)).unwrap();
        let (started, wait_started) = mpsc::channel();
        let (refunded, wait_refunded) = mpsc::channel();
        let refund = scope.spawn(move || {
            started.send(()).unwrap();
            refund_accounted_model_call(&knowledge, &job.job_id, &attempt, &call.id, || {
                account.account(&call, -1)
            })
            .unwrap();
            refund_accounted_model_call(&knowledge, &job.job_id, &attempt, &call.id, || {
                panic!("duplicate refund")
            })
            .unwrap();
            refunded.send(()).unwrap();
        });
        wait_started.recv().unwrap();
        let early_refund = wait_refunded.recv_timeout(Duration::from_millis(50));
        let limits = Limits::default();
        let remaining = |admission: &Admission<'_>| {
            let connection = store.lock_loupist(target).unwrap();
            let state = admission.state(Some(&connection), limits, now).unwrap();
            world_remaining(&state, origin, None).unwrap()
        };
        let during = remaining(&admission);
        drop(admission);
        refund.join().unwrap();
        let after = remaining(&Admission::prepare(&store, Some(target)).unwrap());
        assert_eq!(early_refund, Err(mpsc::RecvTimeoutError::Timeout));
        assert_eq!(during, limits.background / 2 - DEFAULT_LLM_CALLS);
        assert_eq!(during, after);
    });
}

#[test]
fn paid_call_transfer_survives_process_kill() {
    use crate::fs::loupist_root::BoundLoupistRoot;
    use crate::knowledge::{graph_service::WorldAccount, world_extract::ModelCharge};
    use crate::runs::log::RunLog;
    use crate::store::SqliteStore;
    use std::{
        io::{BufRead, BufReader, Write},
        process::{Command, Stdio},
        sync::Arc,
    };

    let now = crate::local_time::now().timestamp_millis();
    const OWNER: &str = "loupist-crash";
    const POINT: &str = "LOUPIST_TEST_CALL_TRANSFER_POINT";
    let open = |dir: &std::path::Path| {
        Arc::new(SqliteStore::open_catalog(dir.join("catalog.sqlite")).unwrap())
    };
    if let Ok(point) = std::env::var(POINT) {
        let directory =
            std::path::PathBuf::from(std::env::var_os("LOUPIST_TEST_TRANSFER_ROOT").unwrap());
        let id = std::env::var("LOUPIST_TEST_TRANSFER_JOB").unwrap();
        let store = open(&directory);
        let knowledge = KnowledgeStore::for_loupist(store.clone(), OWNER).unwrap();
        let running = claim(&knowledge, &enabled(), &id, now);
        let attempt = running.document.attempt_id.unwrap();
        let call = ModelCharge::new(&attempt, ("fixture".into(), "model".into()), now);
        let account = WorldAccount::new(store, RunLog::new("world", OWNER, &attempt, now));
        let boundary = |name| {
            if point == name {
                println!("READY_FOR_PROCESS_KILL");
                std::io::stdout().flush().unwrap();
                loop {
                    std::thread::park();
                }
            }
        };
        account_model_call(&knowledge, &id, &attempt, &call.id, || {
            boundary("intent");
            account.account(&call, 1)?;
            boundary("ledger");
            Ok(())
        })
        .unwrap();
        boundary("debit");
        refund_accounted_model_call(&knowledge, &id, &attempt, &call.id, || {
            boundary("refund_intent");
            account.account(&call, -1)?;
            boundary("refund_ledger");
            Ok(())
        })
        .unwrap();
        panic!("unknown transfer crash point");
    }
    for point in [
        "intent",
        "ledger",
        "debit",
        "refund_intent",
        "refund_ledger",
    ] {
        let directory = tempfile::tempdir().unwrap();
        let id = {
            let store = open(directory.path());
            let folder = directory.path().join("workspace");
            std::fs::create_dir(&folder).unwrap();
            let root = BoundLoupistRoot::open_unbound(folder.canonicalize().unwrap()).unwrap();
            let mut profile = crate::test_fixtures::loupist_profile(OWNER);
            profile.workspace_root = root.path().to_str().unwrap().into();
            profile.root_filesystem_identity = root.identity();
            store.create_loupist(&profile).unwrap();
            let knowledge = KnowledgeStore::for_loupist(store, OWNER).unwrap();
            queued(&knowledge, &enabled(), OWNER, b"call identity").job_id
        };
        let test = std::thread::current().name().unwrap().to_owned();
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", &test, "--nocapture"])
            .env(POINT, point)
            .env("LOUPIST_TEST_TRANSFER_ROOT", directory.path())
            .env("LOUPIST_TEST_TRANSFER_JOB", &id)
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let pipe = child.stdout.take().unwrap();
        let (sender, receiver) = std::sync::mpsc::channel();
        let progress = std::thread::spawn(move || {
            let ready = BufReader::new(pipe)
                .lines()
                .map_while(Result::ok)
                .any(|line| line.contains("READY_FOR_PROCESS_KILL"));
            let _ = sender.send(ready);
        });
        if receiver.recv_timeout(std::time::Duration::from_secs(45)) != Ok(true) {
            let _ = child.kill();
            let _ = child.wait();
            progress.join().unwrap();
            panic!("child failed before {point}");
        }
        child.kill().unwrap();
        assert!(!child.wait().unwrap().success());
        progress.join().unwrap();
        let store = open(directory.path());
        let knowledge = KnowledgeStore::for_loupist(store.clone(), OWNER).unwrap();
        for _ in 0..2 {
            // Recovery can itself be retried after the folder commit.
            knowledge
                .transact(|w| recover_with_usage(&store, w.tx))
                .unwrap();
            let job = knowledge.graph_job(OWNER, &id).unwrap();
            let spent = u32::from(matches!(point, "ledger" | "debit"));
            assert_eq!(
                job.document.extraction.max_llm_calls,
                DEFAULT_LLM_CALLS - spent,
                "{point}"
            );
            assert!(job.document.pending_call.is_none());
            assert_eq!(
                job.document.host_interruptions,
                u8::try_from(spent).unwrap()
            );
            let total: u64 = store
                .model_usage_in_range(
                    now - 60_000,
                    crate::local_time::now().timestamp_millis() + 1,
                )
                .unwrap()
                .iter()
                .filter_map(|row| row.data.measures.requests)
                .sum();
            assert_eq!(total, u64::from(spent), "{point}");
        }
    }
}
