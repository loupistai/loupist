use super::*;
use crate::{app::AppState, commands::loupist::create_folder_loupist};

#[test]
fn definition_edits_preserve_pending_and_overdue_occurrences() {
    let store = fixture();
    for schedule in [
        Schedule::Interval { every_minutes: 5 },
        Schedule::Once { at_ms: 301_000 },
        Schedule::Daily {
            hour: 0,
            minute: 5,
            timezone: "UTC".into(),
        },
    ] {
        let task = store
            .scheduled_task_create(
                "loupist-a",
                TaskDraft {
                    schedule,
                    ..draft()
                },
                1_000,
            )
            .unwrap();
        let mut current = task.clone();
        for now in [241_000, 601_000] {
            let mut edited = current.draft();
            edited.title = format!("Renamed at {now}");
            edited.prompt = "Updated instructions".into();
            edited.use_memory = false;
            current = store
                .scheduled_task_update("loupist-a", &current.id, current.revision, edited, now)
                .unwrap();
            assert_eq!(current.next_run_at_ms, task.next_run_at_ms);
        }
        assert!(store
            .scheduled_tasks_due_for_loupists(601_000, 100, &["loupist-a".into()])
            .unwrap()
            .iter()
            .any(|due| due.id == task.id));
        let changed = TaskDraft {
            schedule: Schedule::Interval { every_minutes: 10 },
            ..current.draft()
        };
        current = store
            .scheduled_task_update("loupist-a", &current.id, current.revision, changed, 601_000)
            .unwrap();
        assert_eq!(current.next_run_at_ms, Some(1_201_000));
        current = store
            .scheduled_task_set_status(
                "loupist-a",
                &current.id,
                current.revision,
                TaskStatus::Paused,
                602_000,
            )
            .unwrap();
        assert_eq!(current.next_run_at_ms, None);
        current = store
            .scheduled_task_set_status(
                "loupist-a",
                &current.id,
                current.revision,
                TaskStatus::Active,
                700_000,
            )
            .unwrap();
        assert_eq!(current.next_run_at_ms, Some(1_300_000));
    }
}

#[test]
fn scheduled_activity_retains_latest_terminal_receipts_with_loupist_scope() {
    let store = fixture();
    let task = store
        .scheduled_task_create("loupist-a", draft(), 1_000)
        .unwrap();
    let other = store
        .scheduled_task_create("loupist-b", draft(), 1_000)
        .unwrap();
    claim_task(&store, "loupist-b", &other.id, 2_000, true)
        .unwrap()
        .unwrap();
    let first = claim_task(&store, "loupist-a", &task.id, 2_000, true)
        .unwrap()
        .unwrap()
        .run;
    assert_eq!(
        store.scheduled_tasks_activity("loupist-a").unwrap(),
        vec![first.clone()]
    );
    store
        .scheduled_task_finish(
            "loupist-a",
            &first.run_id,
            RunStatus::Succeeded,
            None,
            2_000,
        )
        .unwrap();
    let second = claim_task(&store, "loupist-a", &task.id, 2_000, true)
        .unwrap()
        .unwrap()
        .run;
    store
        .scheduled_task_finish(
            "loupist-a",
            &second.run_id,
            RunStatus::Succeeded,
            None,
            2_001,
        )
        .unwrap();
    let activity = store.scheduled_tasks_activity("loupist-a").unwrap();
    assert_eq!(activity.len(), 1);
    assert_eq!(activity[0].run_id, second.run_id);
    assert_eq!(activity[0].status, RunStatus::Succeeded);
    assert_eq!(
        store.scheduled_tasks_activity("loupist-b").unwrap()[0].status,
        RunStatus::Running
    );
    let current = store
        .scheduled_task_get("loupist-a", &task.id)
        .unwrap()
        .unwrap();
    store
        .scheduled_task_delete("loupist-a", &task.id, current.revision)
        .unwrap();
    assert!(store
        .scheduled_tasks_activity("loupist-a")
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn returning_folder_recovers_orphans_without_interrupting_live_runs() {
    let temp = tempfile::tempdir().unwrap();
    let folder = temp.path().join("research");
    std::fs::create_dir(&folder).unwrap();
    let app = temp.path().join("app");
    let state = AppState::for_folder_test(app.clone());
    let loupist = create_folder_loupist(&state, &folder).await.unwrap();
    // Keep the next occurrence in the future so the poll exercises recovery
    // without also dispatching a catch-up run.
    let started = crate::commands::now_ms();
    let task = state
        .store
        .scheduled_task_create(&loupist.id, draft(), started)
        .unwrap();
    let orphan = claim_task(&state.store, &loupist.id, &task.id, started, true)
        .unwrap()
        .unwrap()
        .run;
    state.close_for_restart_test();
    let unavailable = temp.path().join("unmounted");
    std::fs::rename(&folder, &unavailable).unwrap();
    let state = AppState::for_folder_test(app);
    state.scheduled.poll(&state).await.unwrap();
    std::fs::rename(&unavailable, &folder).unwrap();
    let live_task = state
        .store
        .scheduled_task_create(&loupist.id, draft(), started)
        .unwrap();
    let live = claim_task(&state.store, &loupist.id, &live_task.id, started, true)
        .unwrap()
        .unwrap()
        .run;
    state.scheduled.inner.live.lock().unwrap().insert(
        live.run_id.clone(),
        super::super::LiveRun {
            run: live.clone(),
            baseline: None,
            replay: Default::default(),
            subscriber: None,
        },
    );
    // Update installation must block recovery writes as well as new starts.
    let maintenance = state.maintenance.begin_update().unwrap();
    assert_eq!(
        state.scheduled.poll(&state).await.unwrap_err().code,
        "maintenance_active"
    );
    assert_eq!(
        state
            .store
            .scheduled_task_run_get(&loupist.id, &orphan.run_id)
            .unwrap()
            .unwrap()
            .status,
        RunStatus::Running
    );
    drop(maintenance);
    state.scheduled.poll(&state).await.unwrap();
    assert_eq!(
        state
            .store
            .scheduled_task_run_get(&loupist.id, &orphan.run_id)
            .unwrap()
            .unwrap()
            .status,
        RunStatus::Interrupted
    );
    assert_eq!(
        state
            .store
            .scheduled_task_run_get(&loupist.id, &live.run_id)
            .unwrap()
            .unwrap()
            .status,
        RunStatus::Running
    );
    let recovered = state
        .store
        .scheduled_task_get(&loupist.id, &task.id)
        .unwrap()
        .unwrap();
    assert_eq!(recovered.status, TaskStatus::Active);
    assert_eq!(recovered.next_run_at_ms, task.next_run_at_ms);
    state
        .store
        .scheduled_task_delete(&loupist.id, &task.id, recovered.revision)
        .unwrap();
    // A terminal callback may have disappeared while the folder was absent.
    state
        .scheduled
        .inner
        .live
        .lock()
        .unwrap()
        .remove(&live.run_id);
    state.scheduled.poll(&state).await.unwrap();
    assert_eq!(
        state
            .store
            .scheduled_task_run_get(&loupist.id, &live.run_id)
            .unwrap()
            .unwrap()
            .status,
        RunStatus::Interrupted
    );
}

#[tokio::test]
async fn unavailable_loupist_backlog_does_not_starve_healthy_schedules() {
    let temp = tempfile::tempdir().unwrap();
    let state = AppState::for_folder_test(temp.path().join("app"));
    let blocked_folder = temp.path().join("blocked");
    let healthy_folder = temp.path().join("healthy");
    std::fs::create_dir(&blocked_folder).unwrap();
    std::fs::create_dir(&healthy_folder).unwrap();
    let blocked = create_folder_loupist(&state, &blocked_folder)
        .await
        .unwrap();
    let healthy = create_folder_loupist(&state, &healthy_folder)
        .await
        .unwrap();
    for _ in 0..MAX_TASKS_PER_LOUPIST {
        state
            .store
            .scheduled_task_create(&blocked.id, draft(), 1_000)
            .unwrap();
    }
    let task = state
        .store
        .scheduled_task_create(&healthy.id, draft(), 2_000)
        .unwrap();
    state.quarantine_loupist(
        &blocked.id,
        crate::app::QuarantineSource::Deletion,
        "pending deletion",
    );
    state.scheduled.poll(&state).await.unwrap();
    // No configured model: a durable failure proves this Loupist reached admission.
    let runs = state
        .store
        .scheduled_task_runs(&healthy.id, &task.id)
        .unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].status, RunStatus::Failed);
    assert!(state
        .store
        .scheduled_tasks_activity(&blocked.id)
        .unwrap()
        .is_empty());
    state.scheduled.poll(&state).await.unwrap();
    assert_eq!(
        state
            .store
            .scheduled_task_runs(&healthy.id, &task.id)
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn undecodable_running_receipt_does_not_block_other_loupists() {
    let temp = tempfile::tempdir().unwrap();
    let state = AppState::for_folder_test(temp.path().join("app"));
    let mut loupists = Vec::new();
    for name in ["broken", "healthy"] {
        let folder = temp.path().join(name);
        std::fs::create_dir(&folder).unwrap();
        loupists.push(create_folder_loupist(&state, &folder).await.unwrap());
    }
    let mut runs = Vec::new();
    for loupist in &loupists {
        let task = state
            .store
            .scheduled_task_create(&loupist.id, draft(), 1_000)
            .unwrap();
        runs.push(
            claim_task(&state.store, &loupist.id, &task.id, 2_000, true)
                .unwrap()
                .unwrap()
                .run,
        );
    }
    state
        .store
        .lock_loupist(&loupists[0].id)
        .unwrap()
        .execute(
            "UPDATE scheduled_task_runs SET data_json='{}' WHERE id=?1",
            [&runs[0].id],
        )
        .unwrap();
    let local_task = state
        .store
        .scheduled_task_create(&loupists[0].id, draft(), 1_000)
        .unwrap();
    let local_orphan = claim_task(&state.store, &loupists[0].id, &local_task.id, 2_000, true)
        .unwrap()
        .unwrap()
        .run;
    let due = state
        .store
        .scheduled_task_create(&loupists[1].id, draft(), 1_000)
        .unwrap();

    state.scheduled.poll(&state).await.unwrap();
    assert_eq!(
        state
            .store
            .scheduled_task_run_get(&loupists[0].id, &local_orphan.run_id)
            .unwrap()
            .unwrap()
            .status,
        RunStatus::Interrupted
    );
    assert_eq!(
        state
            .store
            .scheduled_task_run_get(&loupists[1].id, &runs[1].run_id)
            .unwrap()
            .unwrap()
            .status,
        RunStatus::Interrupted
    );
    // Admission reaches the healthy task, whose unconfigured model fails locally.
    let receipts = state
        .store
        .scheduled_task_runs(&loupists[1].id, &due.id)
        .unwrap();
    assert_eq!(receipts.len(), 1);
    assert_eq!(receipts[0].status, RunStatus::Failed);
    state.scheduled.poll(&state).await.unwrap();
    let status: String = state
        .store
        .lock_loupist(&loupists[0].id)
        .unwrap()
        .query_row(
            "SELECT status FROM scheduled_task_runs WHERE id=?1",
            [&runs[0].id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(status, "running");
}

#[test]
fn recovery_without_orphans_does_not_need_write_access() {
    let store = fixture();
    store
        .lock()
        .unwrap()
        .execute_batch("PRAGMA query_only=ON")
        .unwrap();
    assert_eq!(store.scheduled_tasks_recover_running(3_000).unwrap(), 0);
    store
        .lock()
        .unwrap()
        .execute_batch("PRAGMA query_only=OFF")
        .unwrap();
    let task = store
        .scheduled_task_create("loupist-a", draft(), 1_000)
        .unwrap();
    let live = claim_task(&store, "loupist-a", &task.id, 2_000, true)
        .unwrap()
        .unwrap()
        .run;
    store
        .lock()
        .unwrap()
        .execute_batch("PRAGMA query_only=ON")
        .unwrap();
    assert_eq!(
        store
            .scheduled_tasks_recover_running_except(
                3_000,
                &std::collections::HashSet::from([live.run_id])
            )
            .unwrap(),
        0
    );
}

#[test]
fn repeated_recovery_warnings_report_each_skipped_run_only_once() {
    let warnings = super::super::store::RecoveryWarnings::default();
    let mut reported = Vec::new();
    for id in [
        "bad-run-a",
        "bad-run-a",
        "bad-run-b",
        "bad-run-a",
        "bad-run-b",
    ] {
        warnings.report_once(id, || reported.push(id));
    }
    assert_eq!(reported, ["bad-run-a", "bad-run-b"]);
}

#[test]
fn scheduler_sleep_tracks_due_time_and_bounds_idle_and_blocked_retries() {
    use crate::scheduled_tasks::{poll_delay, MAX_POLL_SLEEP, RETRY_POLL_SLEEP};
    use std::time::Duration;
    assert_eq!(poll_delay(None, 1_000), MAX_POLL_SLEEP);
    assert_eq!(poll_delay(Some(i64::MAX), 1_000), MAX_POLL_SLEEP);
    assert_eq!(poll_delay(Some(1_250), 1_000), Duration::from_millis(250));
    assert_eq!(poll_delay(Some(1_000), 1_000), RETRY_POLL_SLEEP);
    assert_eq!(poll_delay(Some(0), 1_000), RETRY_POLL_SLEEP);
    let store = fixture();
    let task = store
        .scheduled_task_create("loupist-a", draft(), 1_000)
        .unwrap();
    assert_eq!(
        store.scheduled_tasks_next_due().unwrap(),
        task.next_run_at_ms
    );
    let claim = claim_task(&store, "loupist-a", &task.id, 2_000, true)
        .unwrap()
        .unwrap();
    assert_eq!(store.scheduled_tasks_next_due().unwrap(), None);
    store
        .scheduled_task_finish(
            "loupist-a",
            &claim.run.run_id,
            RunStatus::Succeeded,
            None,
            3_000,
        )
        .unwrap();
    assert!(store.scheduled_tasks_next_due().unwrap().is_some());
}

#[tokio::test]
async fn schedule_change_wakes_a_waiter_and_retains_an_early_notification() {
    use std::future::Future;
    let supervisor = crate::scheduled_tasks::ScheduledSupervisor::default();
    supervisor.changed();
    // A stored permit proves an edit between the due lookup and wait is not lost.
    let early = supervisor.inner.changed.notified();
    tokio::pin!(early);
    assert!(matches!(
        std::future::poll_fn(|cx| std::task::Poll::Ready(early.as_mut().poll(cx))).await,
        std::task::Poll::Ready(())
    ));
    let wait = supervisor.inner.changed.notified();
    tokio::pin!(wait);
    assert!(matches!(
        std::future::poll_fn(|cx| std::task::Poll::Ready(wait.as_mut().poll(cx))).await,
        std::task::Poll::Pending
    ));
    supervisor.changed();
    assert!(matches!(
        std::future::poll_fn(|cx| std::task::Poll::Ready(wait.as_mut().poll(cx))).await,
        std::task::Poll::Ready(())
    ));
}

#[test]
fn batched_lists_preserve_missing_and_foreign_chat_rejection() {
    for status in [TaskStatus::Active, TaskStatus::Paused] {
        for owner in [Some("loupist-a"), Some("loupist-b"), None] {
            let store = fixture();
            store
                .create_chat(&crate::test_fixtures::chat_session("target", "loupist-a"))
                .unwrap();
            let task = store
                .scheduled_task_create(
                    "loupist-a",
                    TaskDraft {
                        target: TaskTarget::ExistingChat {
                            thread_id: "target".into(),
                        },
                        status,
                        ..draft()
                    },
                    1_000,
                )
                .unwrap();
            match owner {
                Some(owner) => {
                    store
                        .lock()
                        .unwrap()
                        .execute(
                            "UPDATE chat_sessions SET loupist_id=?1 WHERE id='target'",
                            [owner],
                        )
                        .unwrap();
                }
                None => {
                    store
                        .lock()
                        .unwrap()
                        .execute("DELETE FROM chat_sessions WHERE id='target'", [])
                        .unwrap();
                }
            }
            let readable =
                owner == Some("loupist-a") || (owner.is_none() && status != TaskStatus::Active);
            assert_eq!(
                store.scheduled_task_get("loupist-a", &task.id).is_ok(),
                readable
            );
            assert_eq!(
                store.scheduled_tasks_list("loupist-a").unwrap().len(),
                usize::from(readable)
            );
            let listed = store.scheduled_tasks_list_with_latest("loupist-a").unwrap();
            assert_eq!(listed.len(), 1);
            assert_eq!(listed[0].task.id, task.id);
            assert_eq!(listed[0].task.is_unreadable_list_item(), !readable);
            assert_eq!(
                listed[0].task.target,
                if readable {
                    task.target
                } else {
                    TaskTarget::NewChat
                }
            );
        }
    }
}

#[test]
fn task_lists_batch_reference_queries_independently_of_task_count() {
    use std::{ffi::c_void, sync::atomic::AtomicUsize};

    // Trace the real SQLite connection. The callback borrows a stable boxed
    // counter, and the guard unregisters it before freeing that counter.
    struct QueryCounter<'a> {
        store: &'a SqliteStore,
        statements: Box<AtomicUsize>,
    }
    unsafe extern "C" fn count_statement(
        _: u32,
        context: *mut c_void,
        _: *mut c_void,
        _: *mut c_void,
    ) -> i32 {
        // SAFETY: QueryCounter keeps this box alive until the trace is removed.
        unsafe { &*context.cast::<AtomicUsize>() }.fetch_add(1, Ordering::SeqCst);
        0
    }
    impl<'a> QueryCounter<'a> {
        fn new(store: &'a SqliteStore) -> Self {
            let mut counter = Self {
                store,
                statements: Box::default(),
            };
            let connection = store.lock().unwrap();
            // SAFETY: the connection is locked and the boxed callback context
            // stays at this address until Drop unregisters the callback.
            let result = unsafe {
                rusqlite::ffi::sqlite3_trace_v2(
                    connection.handle(),
                    rusqlite::ffi::SQLITE_TRACE_STMT,
                    Some(count_statement),
                    (&mut *counter.statements as *mut AtomicUsize).cast(),
                )
            };
            assert_eq!(result, rusqlite::ffi::SQLITE_OK);
            counter
        }
        fn take(&self) -> usize {
            self.statements.swap(0, Ordering::SeqCst)
        }
    }
    impl Drop for QueryCounter<'_> {
        fn drop(&mut self) {
            let connection = self.store.lock().unwrap();
            // SAFETY: the connection is locked; no callback retains the box
            // after sqlite3_trace_v2 removes this registration.
            unsafe {
                rusqlite::ffi::sqlite3_trace_v2(connection.handle(), 0, None, std::ptr::null_mut())
            };
        }
    }
    let store = fixture();
    for index in 0..12 {
        let thread_id = format!("batch-target-{index}");
        store
            .create_chat(&crate::test_fixtures::chat_session(&thread_id, "loupist-a"))
            .unwrap();
        let task = store
            .scheduled_task_create(
                "loupist-a",
                TaskDraft {
                    target: TaskTarget::ExistingChat { thread_id },
                    ..draft()
                },
                1_000,
            )
            .unwrap();
        let run = claim_task(&store, "loupist-a", &task.id, 2_000, true)
            .unwrap()
            .unwrap()
            .run;
        store
            .scheduled_task_finish("loupist-a", &run.run_id, RunStatus::Succeeded, None, 3_000)
            .unwrap();
    }
    let queries = QueryCounter::new(&store);
    assert_eq!(store.scheduled_tasks_list("loupist-a").unwrap().len(), 12);
    assert!(
        queries.take() <= 4,
        "task list issued per-row reference queries"
    );
    assert_eq!(
        store
            .scheduled_tasks_list_with_latest("loupist-a")
            .unwrap()
            .len(),
        12
    );
    assert!(
        queries.take() <= 4,
        "latest-run list issued per-row reference queries"
    );
}

#[test]
fn recurring_failures_retry_until_three_consecutive_non_successes_and_success_resets() {
    for statuses in [
        vec![RunStatus::Failed, RunStatus::Interrupted, RunStatus::Failed],
        vec![
            RunStatus::Failed,
            RunStatus::Failed,
            RunStatus::Succeeded,
            RunStatus::Failed,
            RunStatus::Failed,
            RunStatus::Failed,
        ],
    ] {
        let store = fixture();
        let task = store
            .scheduled_task_create("loupist-a", draft(), 1_000)
            .unwrap();
        let mut consecutive = 0;
        for (index, status) in statuses.into_iter().enumerate() {
            let now = 2_000 + index as i64 * 1_000;
            let run = claim_task(&store, "loupist-a", &task.id, now, true)
                .unwrap()
                .unwrap()
                .run;
            store
                .scheduled_task_finish(
                    "loupist-a",
                    &run.run_id,
                    status,
                    Some("Temporary network outage"),
                    now + 1,
                )
                .unwrap();
            consecutive = if status == RunStatus::Succeeded {
                0
            } else {
                consecutive + 1
            };
            let saved = store
                .scheduled_task_get("loupist-a", &task.id)
                .unwrap()
                .unwrap();
            assert_eq!(saved.status == TaskStatus::Paused, consecutive >= 3);
            if saved.status == TaskStatus::Active {
                assert!(saved.next_run_at_ms.unwrap() > now);
            }
            if status == RunStatus::Succeeded {
                assert!(saved.last_error.is_none());
            }
        }
    }
}

#[test]
fn model_or_credential_setup_pauses_immediately_but_transient_text_does_not() {
    let old_hint = "Connect an AI account in Settings › Models & providers before chatting.";
    for (code, message, paused) in [
        (
            "provider_unavailable",
            "Account instructions in different words.",
            true,
        ),
        ("provider_unavailable", old_hint, true),
        ("internal", old_hint, false),
        ("internal", "Temporary network outage", false),
        ("internal", "The model response was malformed", false),
        (
            "internal",
            "Credential lookup service is temporarily unavailable",
            false,
        ),
        ("internal", crate::pi::provider_failure::RATE_LIMITED, false),
        ("internal", crate::pi::provider_failure::UNAVAILABLE, false),
    ] {
        let store = fixture();
        let task = store
            .scheduled_task_create("loupist-a", draft(), 1_000)
            .unwrap();
        let run = claim_task(&store, "loupist-a", &task.id, 2_000, true)
            .unwrap()
            .unwrap()
            .run;
        let error = crate::app::CommandError::new(code, message);
        store
            .scheduled_task_failed_to_start("loupist-a", &run.run_id, &error, 3_000)
            .unwrap();
        let saved = store
            .scheduled_task_get("loupist-a", &task.id)
            .unwrap()
            .unwrap();
        assert_eq!(
            saved.status == TaskStatus::Paused,
            paused,
            "{code} {message}"
        );
        assert_eq!(saved.last_error.as_deref(), Some(message));
        let receipt = store
            .scheduled_task_run_get("loupist-a", &run.run_id)
            .unwrap()
            .unwrap();
        assert_eq!(receipt.status, RunStatus::Failed);
        assert_eq!(receipt.error.as_deref(), Some(message));
    }
    let store = fixture();
    let task = store
        .scheduled_task_create(
            "loupist-a",
            TaskDraft {
                status: TaskStatus::Paused,
                ..draft()
            },
            1_000,
        )
        .unwrap();
    let run = claim_task(&store, "loupist-a", &task.id, 2_000, true)
        .unwrap()
        .unwrap()
        .run;
    store
        .scheduled_task_finish(
            "loupist-a",
            &run.run_id,
            RunStatus::Failed,
            Some("Temporary"),
            3_000,
        )
        .unwrap();
    assert_eq!(
        store
            .scheduled_task_get("loupist-a", &task.id)
            .unwrap()
            .unwrap()
            .status,
        TaskStatus::Paused
    );
}

fn finish_occurrence(
    store: &SqliteStore,
    task_id: &str,
    status: RunStatus,
    error: &str,
    now: i64,
) -> Task {
    let run = claim_task(store, "loupist-a", task_id, now, true)
        .unwrap()
        .unwrap()
        .run;
    store
        .scheduled_task_finish("loupist-a", &run.run_id, status, Some(error), now + 1)
        .unwrap();
    store
        .scheduled_task_get("loupist-a", task_id)
        .unwrap()
        .unwrap()
}

#[test]
fn resume_and_every_edit_start_a_new_failure_streak_even_in_the_same_millisecond() {
    for edit in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("streak.sqlite3");
        let store = SqliteStore::open(&path).unwrap();
        store.create_loupist(&loupist("loupist-a")).unwrap();
        let task = store
            .scheduled_task_create("loupist-a", draft(), 1_000)
            .unwrap();
        for index in 0..3 {
            let saved = finish_occurrence(
                &store,
                &task.id,
                RunStatus::Failed,
                "Temporary outage",
                2_000,
            );
            assert_eq!(saved.status == TaskStatus::Paused, index == 2);
        }
        let paused = store
            .scheduled_task_get("loupist-a", &task.id)
            .unwrap()
            .unwrap();
        let reset = if edit {
            let mut changed = paused.draft();
            changed.title = "Corrected instructions".into();
            changed.status = TaskStatus::Active;
            store
                .scheduled_task_update("loupist-a", &task.id, paused.revision, changed, 2_000)
                .unwrap()
        } else {
            store
                .scheduled_task_set_status(
                    "loupist-a",
                    &task.id,
                    paused.revision,
                    TaskStatus::Active,
                    2_000,
                )
                .unwrap()
        };
        let (since, revision): (i64, i64) = store.lock_loupist("loupist-a").unwrap().query_row(
            "SELECT json_extract(data_json,'$.failure_streak_started_at_ms'),json_extract(data_json,'$.failure_streak_started_revision') FROM scheduled_tasks WHERE id=?1",
            [&task.id], |row| Ok((row.get(0)?,row.get(1)?)),
        ).unwrap();
        assert_eq!(since, 2_000);
        assert_eq!(revision, reset.revision as i64);
        // Internal persistence metadata does not expand the public Task response.
        assert!(serde_json::to_value(&reset)
            .unwrap()
            .get("failure_streak_started_at_ms")
            .is_none());
        drop(store);
        let store = SqliteStore::open(&path).unwrap();
        for index in 0..3 {
            let saved = finish_occurrence(
                &store,
                &task.id,
                RunStatus::Failed,
                "Temporary outage",
                2_000,
            );
            assert_eq!(
                saved.status == TaskStatus::Paused,
                index == 2,
                "edit={edit}, failure={index}"
            );
        }
    }
    // Editing an active definition also breaks the streak without changing its schedule.
    let store = fixture();
    let task = store
        .scheduled_task_create("loupist-a", draft(), 1_000)
        .unwrap();
    finish_occurrence(
        &store,
        &task.id,
        RunStatus::Failed,
        "Temporary outage",
        2_000,
    );
    let twice = finish_occurrence(
        &store,
        &task.id,
        RunStatus::Failed,
        "Temporary outage",
        3_000,
    );
    let mut changed = twice.draft();
    changed.prompt = "Use the corrected report.".into();
    store
        .scheduled_task_update("loupist-a", &task.id, twice.revision, changed, 4_000)
        .unwrap();
    assert_eq!(
        finish_occurrence(
            &store,
            &task.id,
            RunStatus::Failed,
            "Temporary outage",
            5_000
        )
        .status,
        TaskStatus::Active
    );
}

#[test]
fn deliberate_stops_and_quits_do_not_count_or_reset_real_failures() {
    let store = fixture();
    let task = store
        .scheduled_task_create("loupist-a", draft(), 1_000)
        .unwrap();
    for (index, status, error) in [
        (0, RunStatus::Failed, "Temporary outage"),
        (1, RunStatus::Interrupted, super::super::USER_STOPPED),
        (2, RunStatus::Interrupted, super::super::APP_QUIT),
        (3, RunStatus::Interrupted, super::super::LEGACY_INTERRUPTED),
        (4, RunStatus::Interrupted, "Unexpected worker loss"),
        (5, RunStatus::Interrupted, super::super::USER_STOPPED),
        (6, RunStatus::Failed, "Temporary outage"),
    ] {
        let saved = finish_occurrence(&store, &task.id, status, error, 2_000 + index * 1_000);
        assert_eq!(saved.status == TaskStatus::Paused, index == 6, "{error}");
    }
}

#[test]
fn unexpected_restart_recoveries_still_count_toward_the_failure_limit() {
    let store = fixture();
    let task = store
        .scheduled_task_create("loupist-a", draft(), 1_000)
        .unwrap();
    for index in 0..3 {
        let now = 2_000 + index * 1_000;
        claim_task(&store, "loupist-a", &task.id, now, true)
            .unwrap()
            .unwrap();
        assert_eq!(store.scheduled_tasks_recover_running(now + 1).unwrap(), 1);
        let saved = store
            .scheduled_task_get("loupist-a", &task.id)
            .unwrap()
            .unwrap();
        assert_eq!(saved.status == TaskStatus::Paused, index == 2);
        assert!(saved.last_error.unwrap().contains("unexpectedly"));
    }
}

#[test]
fn quit_and_offline_keep_a_distinct_overdue_successor_without_replaying_the_run() {
    use super::super::{APP_QUIT, UNREACHABLE, USER_STOPPED};

    let owner = "loupist-a";
    let due = 301_000;
    let finished = 701_000;
    for (status, error, manual, expected_next) in [
        (RunStatus::Interrupted, APP_QUIT, false, 611_000),
        (RunStatus::Failed, UNREACHABLE, false, 611_000),
        (RunStatus::Interrupted, USER_STOPPED, false, 1_001_000),
        // A manual run can start at the exact pending slot. Its receipt
        // cannot distinguish that time from an automatic claim.
        (RunStatus::Failed, UNREACHABLE, true, 1_001_000),
    ] {
        let store = fixture();
        let task = store.scheduled_task_create(owner, draft(), 1_000).unwrap();
        let started = if manual { due } else { due + 10_000 };
        let run = claim_task(&store, owner, &task.id, started, manual)
            .unwrap()
            .unwrap()
            .run;
        assert_eq!(run.scheduled_for_ms, due);
        assert!(claim_task(&store, owner, &task.id, finished, false)
            .unwrap()
            .is_none());
        let receipt = store
            .scheduled_task_finish(owner, &run.run_id, status, Some(error), finished)
            .unwrap();
        assert_eq!(receipt.status, status);
        assert_eq!(receipt.error.as_deref(), Some(error));
        assert_eq!(
            store.scheduled_tasks_next_due().unwrap(),
            Some(expected_next)
        );
        if expected_next <= finished {
            assert_eq!(
                super::super::poll_delay(Some(expected_next), finished),
                std::time::Duration::from_secs(5)
            );
        } else {
            assert!(claim_task(&store, owner, &task.id, finished, false)
                .unwrap()
                .is_none());
        }
        let claim_time = finished.max(expected_next);
        let successor = claim_task(&store, owner, &task.id, claim_time, false)
            .unwrap()
            .unwrap()
            .run;
        assert_eq!(successor.scheduled_for_ms, expected_next);
        assert_ne!(successor.run_id, run.run_id);
        assert_eq!(
            store
                .scheduled_task_finish(owner, &run.run_id, status, Some(error), claim_time)
                .unwrap(),
            receipt
        );
        assert!(claim_task(&store, owner, &task.id, claim_time, false)
            .unwrap()
            .is_none());
        assert_eq!(store.scheduled_task_runs(owner, &task.id).unwrap().len(), 2);
    }
}
