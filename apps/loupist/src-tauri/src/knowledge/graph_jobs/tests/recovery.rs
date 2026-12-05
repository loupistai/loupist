use super::*;

const AT: i64 = 1_700_000_000_000;

fn queued_pair(store: &KnowledgeStore, loupist: &str) -> (GraphJobView, GraphJobView) {
    let settings = GraphProcessingSettings {
        max_llm_calls: 32,
        ..enabled()
    };
    store
        .transact(|write| store_settings(write.tx, loupist, &settings))
        .unwrap();
    let source = source_module(store, loupist);
    let (span_a, source_a) = retain(store, loupist, &source, None, b"First retained source");
    let (span_b, source_b) = retain(
        store,
        loupist,
        &source,
        Some(source_a.clone()),
        b"Second retained source",
    );
    let (world, revision) = world(store, loupist);
    (
        add(
            store, &settings, loupist, &world, &revision, &source, &source_b, &span_a,
        ),
        add(
            store, &settings, loupist, &world, &revision, &source, &source_b, &span_b,
        ),
    )
}

fn interrupt_paid(store: &KnowledgeStore, job: &GraphJobView) -> GraphJobView {
    let mut settings = enabled();
    let running = claim(store, &settings, &job.job_id, AT);
    let attempt = running.document.attempt_id.as_deref().unwrap();
    store.graph_note_inference(&job.job_id, attempt).unwrap();
    let interrupted = store
        .graph_finish(
            &mut settings,
            &job.job_id,
            attempt,
            JOB_RECONCILE,
            true,
            false,
            AT,
        )
        .unwrap();
    store
        .transact(|write| store_settings(write.tx, &job.loupist_id, &settings))
        .unwrap();
    interrupted
}

/// Use up the one retry so the generation is quarantined.
fn quarantine_by_interruptions(store: &KnowledgeStore, job: &GraphJobView) -> GraphJobView {
    assert_eq!(interrupt_paid(store, job).status, JOB_QUEUED);
    let interrupted = interrupt_paid(store, job);
    assert_eq!(interrupted.status, JOB_RECONCILE);
    interrupted
}

fn recover(store: &KnowledgeStore, loupist: &str, at_ms: i64) -> GraphJobView {
    store
        .transact(|write| recover_world(write.tx, write.blobs, loupist, at_ms))
        .unwrap()
}

fn settings_of(store: &KnowledgeStore, loupist: &str) -> GraphProcessingSettings {
    store
        .read(|write| load_settings(write.tx, loupist))
        .unwrap()
}

fn finish_recovery(store: &KnowledgeStore, job: &GraphJobView) -> KnowledgeResult<GraphJobView> {
    let mut settings = settings_of(store, &job.loupist_id);
    let running = claim(store, &settings, &job.job_id, AT + 100);
    store.transact(|write| {
        complete_reindex(
            write,
            &mut settings,
            job,
            running.document.attempt_id.as_deref().unwrap(),
            AT + 200,
        )
    })
}

fn status(store: &KnowledgeStore, job: &GraphJobView) -> String {
    store
        .graph_job(&job.loupist_id, &job.job_id)
        .unwrap()
        .status
}

#[test]
fn startup_recovers_future_leases_and_persists_each_loupists_pause_and_quarantine() {
    let (_dir, store) = open();
    let mut cases = Vec::new();
    for (loupist, paused, uncertain) in [
        ("loupist-safe", false, false),
        ("loupist-paused", true, false),
        ("loupist-uncertain", false, true),
    ] {
        let (job, _) = queued_pair(&store, loupist);
        let mut document = claim(&store, &enabled(), &job.job_id, AT).document;
        document.lease_expires_at_ms = Some(9_000_000_000_000);
        document.inference_attempted = uncertain;
        document.usage_uncertain = uncertain;
        // Its host allowance and one retry are already spent, so the
        // uncertain call quarantines.
        document.interrupted_attempts = u8::from(uncertain);
        document.host_interruptions = if uncertain {
            HOST_INTERRUPTION_RETRIES
        } else {
            0
        };
        let settings = GraphProcessingSettings {
            paused,
            ..enabled()
        };
        store
            .transact(|write| {
                store_settings(write.tx, loupist, &settings)?;
                assert!(write_status(
                    write.tx,
                    &job.job_id,
                    JOB_RUNNING,
                    JOB_RUNNING,
                    &document
                )?);
                Ok(())
            })
            .unwrap();
        cases.push((job, paused, uncertain));
    }
    // A running row with JSON in an unknown shape must stay untouched.
    // It cannot supply a lease or establish that a paid call is safe to retry.
    store
        .transact(|write| {
            write.tx.execute(
                "INSERT INTO knowledge_graph_outbox VALUES
             ('broken-running', 'loupist-broken', 'world', 'rev', 'running', '{}', 'digest', 1)",
                [],
            )?;
            Ok(())
        })
        .unwrap();
    let recover_all = || {
        store
            .transact(|write| recover_interrupted(write.tx))
            .unwrap()
    };
    assert_eq!(recover_all(), 3);
    assert_eq!(recover_all(), 0);
    assert!(store
        .read(|write| Ok(write.tx.query_row(
            "SELECT status = 'running' AND payload_json = '{}' FROM knowledge_graph_outbox
         WHERE job_id = 'broken-running'",
            [],
            |r| r.get::<_, bool>(0),
        )?))
        .unwrap());
    for (job, paused, uncertain) in cases {
        let recovered = store.graph_job(&job.loupist_id, &job.job_id).unwrap();
        let expected = if uncertain {
            JOB_RECONCILE
        } else if paused {
            JOB_PAUSED
        } else {
            JOB_QUEUED
        };
        assert_eq!(recovered.status, expected);
        assert!(recovered.document.attempt_id.is_none());
        assert!(recovered.document.lease_expires_at_ms.is_none());
        let saved = settings_of(&store, &job.loupist_id);
        assert_eq!(saved.paused, paused);
        assert_eq!(
            saved
                .quarantined_generations
                .contains(&job.document.generation_id),
            uncertain
        );
    }
    let candidates = store
        .read(|write| queued_loupist_heads(write.tx, &[]))
        .unwrap();
    assert!(!candidates
        .iter()
        .any(|job| job.loupist_id == "loupist-uncertain"));
    let safe = candidates
        .iter()
        .find(|job| job.loupist_id == "loupist-safe")
        .unwrap();
    assert_eq!(
        claim(&store, &enabled(), &safe.job_id, AT + 1).status,
        JOB_RUNNING
    );
}

#[test]
fn empty_world_recovery_retires_uncertain_work_without_paid_replay_and_unblocks_queue() {
    let (_dir, store) = open();
    let loupist = "loupist-recover";
    let (first, second) = queued_pair(&store, loupist);
    let status_of = |loupist: &str| {
        store
            .read(|write| recovery_status(write.tx, loupist))
            .unwrap()
    };
    assert_eq!(status_of(loupist), None);
    let interrupted = quarantine_by_interruptions(&store, &first);
    assert_eq!(status_of(loupist), Some("reconciliation_required"));
    assert_eq!(status_of("loupist-other"), None);
    assert!(heads(&store).is_empty());
    let job = recover(&store, loupist, AT + 1);
    assert_eq!(status_of(loupist), Some("recovering"));
    assert_ne!(job.document.generation_id, first.document.generation_id);
    assert_eq!(job.document.extraction.max_llm_calls, 0);
    assert_eq!(heads(&store), std::slice::from_ref(&job.job_id));
    assert_eq!(recover(&store, loupist, AT + 2).job_id, job.job_id);
    assert_eq!(finish_recovery(&store, &job).unwrap().status, JOB_COMPLETED);
    assert_eq!(status_of(loupist), None);
    let retired = store.graph_job(loupist, &first.job_id).unwrap();
    assert_eq!(retired.status, JOB_RECONCILED);
    assert_eq!(retired.document, interrupted.document);
    let processing = store
        .read(|read| get_processing_job(read.tx, loupist, &first.job_id))
        .unwrap();
    assert_eq!(processing.status, "usage_uncertain");
    let rebased = store.graph_job(loupist, &second.job_id).unwrap();
    assert_eq!(rebased.status, JOB_QUEUED);
    assert_eq!(rebased.document.generation_id, job.document.generation_id);
    assert_eq!(
        head(&store, loupist, &first.world_record_id),
        first.world_revision_id
    );
    let settings = settings_of(&store, loupist);
    assert!(settings.quarantined_generations.is_empty());
    assert!(store
        .transact(|write| write.enqueue_existing_sources(loupist, &settings, AT + 300))
        .unwrap()
        .is_empty());
    assert_eq!(heads(&store), std::slice::from_ref(&second.job_id));
    assert_eq!(
        claim(&store, &settings, &second.job_id, AT + 301).status,
        JOB_RUNNING
    );
}

#[test]
fn recovery_preserves_the_observed_cause_for_status_reads() {
    for (index, cause, expected) in [
        (0, Some(ReconciliationCause::TimedOut), "timed_out"),
        (1, Some(ReconciliationCause::Interrupted), "interrupted"),
        (2, None, JOB_RECONCILED),
    ] {
        let (_dir, store) = open();
        let loupist = format!("loupist-cause-{index}");
        let (job, _) = queued_pair(&store, &loupist);
        let mut settings = enabled();
        for expected in [JOB_QUEUED, JOB_RECONCILE] {
            let running = claim(&store, &settings, &job.job_id, AT);
            let attempt = running.document.attempt_id.as_deref().unwrap();
            store.graph_note_inference(&job.job_id, attempt).unwrap();
            let finished = store
                .graph_finish_unpublished(
                    &mut settings,
                    &job.job_id,
                    attempt,
                    Unpublished {
                        paid: true,
                        uncertain: cause.is_some(),
                        cause,
                        ..Unpublished::default()
                    },
                    AT,
                )
                .unwrap();
            assert_eq!(finished.status, expected);
        }
        store
            .transact(|write| store_settings(write.tx, &loupist, &settings))
            .unwrap();
        let rebuild = recover(&store, &loupist, AT + 1);
        finish_recovery(&store, &rebuild).unwrap();
        let receipt = store
            .read(|read| get_processing_job(read.tx, &loupist, &job.job_id))
            .unwrap();
        assert_eq!(receipt.status, expected);
        assert!(!receipt.host_may_redrive);
    }
}

#[test]
fn failed_recovery_uses_a_new_generation_and_preserves_disabled_paused_preferences() {
    let (_dir, store) = open();
    let loupist = "loupist-retry";
    let (first, _) = queued_pair(&store, loupist);
    quarantine_by_interruptions(&store, &first);
    let settings = GraphProcessingSettings {
        paused: true,
        enrichment_enabled: false,
        helper_provider: None,
        helper_model: None,
        ..settings_of(&store, loupist)
    };
    store
        .transact(|write| store_settings(write.tx, loupist, &settings))
        .unwrap();
    let failed = recover(&store, loupist, AT + 1);
    let running = claim(&store, &settings, &failed.job_id, AT + 2);
    assert_eq!(running.status, JOB_RUNNING);
    store
        .transact(|write| fail_recovery(write.tx, &failed.job_id))
        .unwrap();
    assert_eq!(status(&store, &failed), JOB_FAILED_BEFORE);
    let retry = recover(&store, loupist, AT + 3);
    assert_ne!(retry.document.generation_id, failed.document.generation_id);
    finish_recovery(&store, &retry).unwrap();
    let saved = settings_of(&store, loupist);
    assert!(saved.paused && !saved.enrichment_enabled && saved.helper_model.is_none());
    assert_eq!(status(&store, &first), JOB_RECONCILED);
    // The local rebuild made no inference attempt; its failure stays a failure.
    assert_eq!(status(&store, &failed), JOB_FAILED_BEFORE);
    assert!(heads(&store).is_empty());
}

#[test]
fn moved_world_head_and_stale_attempt_cannot_retire_uncertainty() {
    let (_dir, store) = open();
    let loupist = "loupist-fenced";
    let (first, _) = queued_pair(&store, loupist);
    quarantine_by_interruptions(&store, &first);
    let job = recover(&store, loupist, AT + 1);
    let mut settings = settings_of(&store, loupist);
    let running = claim(&store, &settings, &job.job_id, AT + 2);
    let attempt = running.document.attempt_id.as_deref().unwrap();
    assert!(store
        .transact(|write| complete_reindex(write, &mut settings, &job, "stale_attempt", AT + 3))
        .is_err());
    assert_eq!(status(&store, &first), JOB_RECONCILE);
    let advanced = store
        .seal_world(crate::knowledge::SealWorld {
            loupist_id: loupist.into(),
            record_id: first.world_record_id.clone(),
            expected_revision_id: Some(first.world_revision_id.clone()),
            at_ms: AT + 4,
            nodes: vec![],
            claims: vec![],
            annotations: vec![],
            dependencies: vec![],
        })
        .unwrap();
    assert!(store
        .transact(|write| complete_reindex(write, &mut settings, &job, attempt, AT + 5))
        .is_err());
    assert_eq!(status(&store, &first), JOB_RECONCILE);
    assert_eq!(status(&store, &job), JOB_RUNNING);
    store
        .transact(|write| fail_recovery(write.tx, &job.job_id))
        .unwrap();
    let replacement = recover(&store, loupist, AT + 6);
    assert_eq!(replacement.world_revision_id, advanced.revision_id);
    assert_ne!(
        replacement.document.generation_id,
        job.document.generation_id
    );
}

#[test]
fn a_quarantined_world_rebuilds_without_the_user_and_a_failed_rebuild_waits_for_them() {
    let (_dir, store) = open();
    let loupist = "loupist-unattended";
    let (first, second) = queued_pair(&store, loupist);
    let unattended = |at_ms: i64| {
        store
            .transact(|write| recover_world_unattended(write.tx, write.blobs, loupist, at_ms))
            .unwrap()
    };
    assert!(unattended(AT).is_none(), "nothing needs recovery");
    quarantine_by_interruptions(&store, &first);
    let rebuild = unattended(AT + 1).expect("a quarantined World queues its rebuild");
    assert_eq!(rebuild.document.extraction.max_llm_calls, 0);
    assert!(unattended(AT + 2).is_none(), "one rebuild at a time");
    let settings = settings_of(&store, loupist);
    claim(&store, &settings, &rebuild.job_id, AT + 3);
    store
        .transact(|write| fail_recovery(write.tx, &rebuild.job_id))
        .unwrap();
    assert!(
        unattended(AT + 4).is_none(),
        "a failed rebuild waits for the explicit action"
    );
    let explicit = recover(&store, loupist, AT + 5);
    finish_recovery(&store, &explicit).unwrap();
    assert_eq!(status(&store, &first), JOB_RECONCILED);
    assert_eq!(heads(&store), std::slice::from_ref(&second.job_id));
    quarantine_by_interruptions(&store, &second);
    assert!(
        unattended(AT + 7).is_some(),
        "after a completed rebuild, the next interruption rebuilds unattended again"
    );
}

#[test]
fn an_interrupted_paid_attempt_runs_once_more_and_a_second_quarantines() {
    let (_dir, store) = open();
    let loupist = "loupist-retry-once";
    let (first, _) = queued_pair(&store, loupist);
    let retried = interrupt_paid(&store, &first);
    assert_eq!(retried.status, JOB_QUEUED, "nothing reached the World");
    assert_eq!(retried.document.interrupted_attempts, 1);
    assert!(!retried.document.inference_attempted && !retried.document.usage_uncertain);
    assert!(settings_of(&store, loupist)
        .quarantined_generations
        .is_empty());
    assert_eq!(
        store
            .read(|write| recovery_status(write.tx, loupist))
            .unwrap(),
        None
    );
    assert_eq!(interrupt_paid(&store, &first).status, JOB_RECONCILE);
    assert!(settings_of(&store, loupist)
        .quarantined_generations
        .contains(&first.document.generation_id));
}

/// Quitting, a crash or lost power cut the attempt: it runs again within the
/// host allowance, then once more on the one retry, then quarantines.
#[test]
fn startup_reruns_a_cut_paid_attempt_within_its_host_allowance_then_retries_once() {
    let (_dir, store) = open();
    for (loupist, host, earlier, expected, host_after, retries_after) in [
        ("loupist-first-cut", 0, 0, JOB_QUEUED, 1, 0),
        (
            "loupist-host-spent",
            HOST_INTERRUPTION_RETRIES,
            0,
            JOB_QUEUED,
            HOST_INTERRUPTION_RETRIES,
            1,
        ),
        (
            "loupist-all-spent",
            HOST_INTERRUPTION_RETRIES,
            1,
            JOB_RECONCILE,
            HOST_INTERRUPTION_RETRIES,
            1,
        ),
    ] {
        let (job, _) = queued_pair(&store, loupist);
        let mut document = claim(&store, &enabled(), &job.job_id, AT).document;
        document.inference_attempted = true;
        document.host_interruptions = host;
        document.interrupted_attempts = earlier;
        store
            .transact(|write| {
                assert!(write_status(
                    write.tx,
                    &job.job_id,
                    JOB_RUNNING,
                    JOB_RUNNING,
                    &document
                )?);
                Ok(())
            })
            .unwrap();
        store
            .transact(|write| recover_interrupted(write.tx))
            .unwrap();
        let recovered = store.graph_job(loupist, &job.job_id).unwrap();
        assert_eq!(recovered.status, expected, "{loupist}");
        assert_eq!(
            recovered.document.host_interruptions, host_after,
            "{loupist}"
        );
        assert_eq!(
            recovered.document.interrupted_attempts, retries_after,
            "{loupist}"
        );
        if expected == JOB_QUEUED {
            assert!(!recovered.document.inference_attempted, "{loupist}");
        }
        assert_eq!(
            settings_of(&store, loupist)
                .quarantined_generations
                .contains(&job.document.generation_id),
            expected == JOB_RECONCILE,
            "{loupist}"
        );
    }
}

#[test]
fn pausing_source_processing_leaves_recovery_runnable() {
    let (_dir, store) = open();
    let (first, _) = queued_pair(&store, "loupist-a");
    quarantine_by_interruptions(&store, &first);
    let recovery = recover(&store, "loupist-a", AT + 1);
    let mut settings = settings_of(&store, "loupist-a");
    store
        .transact(|write| pause_processing(write.tx, &mut settings, "loupist-a"))
        .unwrap();
    assert_eq!(status(&store, &recovery), JOB_QUEUED);
    assert_eq!(
        claim(&store, &settings, &recovery.job_id, AT + 2).status,
        JOB_RUNNING
    );
}

#[test]
fn world_lookup_keeps_loupist_scope_and_removed_world_visibility() {
    let (_dir, store) = open();
    let (record, _) = world(&store, "loupist-a");
    for _ in 0..20 {
        source_module(&store, "loupist-a");
    }
    assert!(store
        .read(|read| super::super::super::catalog::world_record(read.tx, "loupist-b"))
        .unwrap()
        .is_none());
    assert_eq!(
        store
            .read(|read| super::super::super::catalog::world_record(read.tx, "loupist-a"))
            .unwrap()
            .unwrap()
            .record_id,
        record
    );
    store
        .transact(|write| {
            let mut settings = enabled();
            settings.memory_controls.removed.insert(record.clone());
            store_settings(write.tx, "loupist-a", &settings)
        })
        .unwrap();
    assert!(store
        .read(|read| super::super::super::catalog::world_record(read.tx, "loupist-a"))
        .unwrap()
        .is_none());
    assert!(store
        .transact(|write| reload_world(write.tx, write.blobs, "loupist-a", AT + 1))
        .unwrap()
        .is_none());
}

#[test]
fn startup_does_not_decode_terminal_job_receipts() {
    let (_dir, store) = open();
    let (running, terminal) = queued_pair(&store, "loupist-a");
    claim(&store, &enabled(), &running.job_id, AT);
    store.transact(|write| {
        // Terminal receipts are unrelated to startup attempt recovery.
        write.tx.execute("UPDATE knowledge_graph_outbox SET status = ?1, payload_json = '{}' WHERE job_id = ?2", params![JOB_COMPLETED, terminal.job_id])?;
        assert_eq!(recover_interrupted(write.tx)?, 1);
        Ok(())
    }).unwrap();
    assert_eq!(status(&store, &running), JOB_QUEUED);
}

#[test]
fn an_expired_lease_recovers_without_restart_and_fences_the_old_attempt() {
    let (_dir, store) = open();
    let (job, _) = queued_pair(&store, "loupist-a");
    let settings = enabled();
    let running = claim(&store, &settings, &job.job_id, AT);
    let old_attempt = running.document.attempt_id.as_deref().unwrap();
    let expiry = running.document.lease_expires_at_ms.unwrap();
    let recover = |at, live: &std::collections::HashSet<String>| {
        store
            .transact(|write| recover_expired(None, write.tx, at, live))
            .unwrap()
            .len()
    };
    assert_eq!(recover(expiry - 1, &Default::default()), 0);
    assert_eq!(
        recover(
            expiry,
            &std::collections::HashSet::from([old_attempt.to_owned()])
        ),
        0
    );
    assert_eq!(recover(expiry, &Default::default()), 1);
    let retried = claim(&store, &settings, &job.job_id, expiry + 1);
    assert_eq!(retried.status, JOB_RUNNING);
    assert_ne!(retried.document.attempt_id, running.document.attempt_id);
    assert!(store
        .graph_note_inference(&job.job_id, old_attempt)
        .is_err());
    let artifact = r#"{"nodes":[],"claims":[]}"#;
    assert!(store
        .graph_publish_and_complete(
            &mut enabled(),
            &job.job_id,
            old_attempt,
            artifact,
            &sha256(artifact.as_bytes()),
            expiry + 2,
            false
        )
        .is_err());
    assert_eq!(store.graph_job("loupist-a", &job.job_id).unwrap(), retried);
}

#[test]
fn expired_paid_attempts_use_the_existing_retry_then_persist_quarantine() {
    let (_dir, store) = open();
    let (job, _) = queued_pair(&store, "loupist-a");
    let mut at = AT;
    for expected in [JOB_QUEUED, JOB_RECONCILE] {
        let settings = settings_of(&store, "loupist-a");
        let running = claim(&store, &settings, &job.job_id, at);
        store
            .graph_note_inference(&job.job_id, running.document.attempt_id.as_deref().unwrap())
            .unwrap();
        at = running.document.lease_expires_at_ms.unwrap();
        assert_eq!(
            store
                .transact(|write| recover_expired(None, write.tx, at, &Default::default()))
                .unwrap()
                .len(),
            1
        );
        assert_eq!(status(&store, &job), expected);
    }
    assert!(settings_of(&store, "loupist-a")
        .quarantined_generations
        .contains(&job.document.generation_id));
}

#[test]
fn an_old_running_document_without_lease_identity_can_be_reclaimed() {
    let (_dir, store) = open();
    let (job, _) = queued_pair(&store, "loupist-a");
    store.transact(|write| {
        let mut old = serde_json::to_value(&job.document)?;
        old.as_object_mut().unwrap().remove("attemptId");
        old["leaseExpiresAtMs"] = serde_json::Value::Null;
        old["obsoleteWorkerState"] = json!({"pid": 123});
        write.tx.execute("UPDATE knowledge_graph_outbox SET status = 'running', payload_json = ?1 WHERE job_id = ?2",
            params![serde_json::to_string(&old)?, job.job_id])?;
        Ok(())
    }).unwrap();
    assert_eq!(
        store
            .transact(|write| recover_expired(None, write.tx, AT, &Default::default()))
            .unwrap(),
        std::slice::from_ref(&job.job_id)
    );
    let recovered = store.graph_job("loupist-a", &job.job_id).unwrap();
    assert_eq!(recovered.status, JOB_QUEUED);
    assert!(recovered.document.attempt_id.is_none());
}
