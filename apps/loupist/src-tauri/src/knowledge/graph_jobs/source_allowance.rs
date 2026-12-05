//! A one-time increase to the unspent tail of Sources frozen under the old defaults.
use super::*;

pub(super) fn upgrade_queued(tx: &Transaction<'_>, schema: &str) -> KnowledgeResult<()> {
    let mut statement = tx.prepare(&format!(
        "SELECT job_id, loupist_id, world_record_id, world_revision_id, status, payload_json,
                payload_digest, created_at_ms FROM {schema}.knowledge_graph_outbox
         WHERE status IN ('queued','paused_budget') AND json_valid(payload_json)
           AND json_extract(payload_json,'$.episodeKind') = 'source_span'
           AND json_extract(payload_json,'$.sourceAllowanceVersion') IS NULL
           AND EXISTS (SELECT 1 FROM {schema}.knowledge_record_heads h
             WHERE h.record_id=json_extract(payload_json,'$.sourceBinding.sourceRecordId')
               AND h.revision_id=json_extract(payload_json,'$.sourceBinding.sourceRevisionId'))
         ORDER BY loupist_id, created_at_ms, job_id"
    ))?;
    let jobs = readable_jobs(statement.query([])?, true)?;
    for head in &jobs {
        let doc = &head.document;
        if let Some(key) = &doc.previous_episode_key {
            // A completed predecessor keeps its receipt and transfers any unused calls
            // on the normal claim path. Never wake a tail behind a failed predecessor.
            let ready: bool = tx.query_row(&format!(
                "SELECT EXISTS(SELECT 1 FROM {schema}.knowledge_graph_outbox
                 WHERE loupist_id=?1 AND world_record_id=?2 AND status IN ('completed','reconciled_without_retry')
                 AND json_valid(payload_json) AND json_extract(payload_json,'$.episodeKey')=?3
                 AND coalesce(json_extract(payload_json,'$.chainGenerationId'),json_extract(payload_json,'$.generationId'))=?4
                 AND json_extract(payload_json,'$.sourceBinding.sourceRevisionId')=?5
                 AND json_extract(payload_json,'$.sourceBinding.spanId')=?6)"
            ), params![head.loupist_id, head.world_record_id, key, doc.chain_generation(),
                doc.source_binding.as_ref().map(|b| &b.source_revision_id), doc.source_binding.as_ref().map(|b| &b.span_id)], |r| r.get(0))?;
            if !ready {
                continue;
            }
        }
        let settings = load_settings_in(tx, &head.loupist_id, schema)?;
        let tail = source_episode_tail(&jobs, head)?;
        if tail.iter().any(|job| {
            let d = &job.document;
            has_unsettled_attempt(d)
                || d.pending_call.is_some()
                || d.user_attempt
                || d.failure.is_some()
                || d.reconciliation_cause.is_some()
                || (d.inference_attempted && job.job_id != head.job_id)
        }) {
            continue;
        }
        // The LLM grant was frozen separately. No reliable original ceiling exists
        // for an older per-chunk grant with no sourceGrant.
        let legacy_grant = match doc.source_grant {
            Some(PREVIOUS_LLM_CALLS) => Some(PREVIOUS_LLM_CALLS),
            Some(16)
                if tx.query_row(
                    &format!(
                        "SELECT EXISTS(SELECT 1 FROM {schema}.app_settings WHERE id=?1
                 AND json_type(data_json,'$.worldModelChoice') IS NULL
                 AND json_extract(data_json,'$.maxLlmCalls')=16)"
                    ),
                    [format!("world_processing:{}", head.loupist_id)],
                    |r| r.get::<_, bool>(0),
                )? =>
            {
                Some(16)
            }
            _ => None,
        };
        let model_delta = legacy_grant
            .filter(|old| {
                settings.max_llm_calls == DEFAULT_LLM_CALLS
                    && tail
                        .iter()
                        .all(|job| job.document.source_grant == Some(*old))
            })
            .map_or(0, |old| DEFAULT_LLM_CALLS - old);
        let embedding_delta = if settings.max_embedding_calls == DEFAULT_EMBEDDING_BATCHES
            && tail.iter().all(|job| {
                let d = &job.document;
                let count = d.chunk_count.unwrap_or(1).max(1) as usize;
                d.extraction.max_embedding_calls
                    <= share_budget(
                        PREVIOUS_EMBEDDING_BATCHES,
                        count,
                        d.chunk_index.unwrap_or(0) as usize,
                    )
            }) {
            DEFAULT_EMBEDDING_BATCHES - PREVIOUS_EMBEDDING_BATCHES
        } else {
            0
        };
        let daily = daily_recovery_minimum(head);
        let stopped_embedding = doc.extraction.max_embedding_calls == 0;
        let stopped_model = doc.extraction.max_llm_calls < 2;
        let resume = if head.status == JOB_QUEUED {
            true
        } else if let Some(minimum) = daily {
            doc.extraction.max_llm_calls.saturating_add(model_delta) >= minimum
        } else if stopped_embedding {
            embedding_delta > 0
                && (!stopped_model
                    || model_delta > 0
                    || (!doc.inference_attempted && doc.previous_episode_key.is_some()))
        } else if stopped_model {
            model_delta > 0
        } else {
            !doc.inference_attempted
        };
        for (index, job) in tail.iter().enumerate() {
            let mut d = job.document.clone();
            if model_delta != 0 {
                d.source_grant = Some(DEFAULT_LLM_CALLS);
                if index == 0 {
                    if d.previous_episode_key.is_some()
                        && d.extraction.max_llm_calls == 0
                        && d.map_funding.is_none()
                    {
                        d.map_funding = Some(MapFunding::Advance);
                    }
                    d.extraction.max_llm_calls =
                        d.extraction.max_llm_calls.saturating_add(model_delta);
                }
            }
            d.source_allowance_version = 1;
            d.extraction.max_embedding_calls += share_budget(embedding_delta, tail.len(), index);
            if index == 0 && resume && head.status == JOB_PAUSED {
                d.inference_attempted = false;
                d.daily_retry_min_calls = daily;
            }
            if index == 0
                && head.status == JOB_PAUSED
                && !resume
                && daily.is_none()
                && stopped_model != stopped_embedding
                && (doc.inference_attempted || doc.previous_episode_key.is_none())
            {
                // The legacy row recorded only the balance. Timestamp this observation.
                d.failure = Some(JobFailure {
                    kind: if stopped_embedding {
                        JobFailureKind::EmbeddingAllowance
                    } else {
                        JobFailureKind::ModelAllowance
                    },
                    at_ms: crate::local_time::now().timestamp_millis(),
                });
            }
            let status = if resume
                && settings.enrichment_enabled
                && !settings.paused
                && !settings.inactive_loupists.contains(&head.loupist_id)
                && !settings.quarantined_generations.contains(&d.generation_id)
            {
                JOB_QUEUED
            } else {
                &job.status
            };
            write_status_in(tx, &job.job_id, &job.status, status, &d, schema)?;
        }
    }
    Ok(())
}
