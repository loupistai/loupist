//! World jobs in-process: the extraction pipeline runs on a blocking task, its
//! model calls go through the host's inference callback on the async side, and
//! the sealed World and the derived index commit in one transaction.
//!
//! Nothing outside SQLite is mutated, so a failed or interrupted job leaves no
//! partial index. A job that attempted paid
//! inference and did not complete is still quarantined for reconciliation, and
//! an uncertain call is never retried.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use futures_util::stream::{FuturesUnordered, StreamExt};
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, Semaphore};

use super::super::error::{KnowledgeError, KnowledgeResult};
use super::super::figure_check::{self, FigureVerdict};
use super::super::graph_inference::{self, InferenceDisposition, InferenceReply};
use super::super::graph_jobs::{
    self, DroppedFigure, GraphJobView, GraphProcessingSettings, JobDocument, ReconciliationCause,
    StoredSourceBinding, Unpublished,
};
use super::super::model::{
    AssertionLink, AssertionSources, AssertionWitness, GraphNode, PassageRange, StatedEnd,
    TimePoint, TimePrecision, WorldTemporal, CONFLICTS_WITH_CLAIM, END_BASIS, MAX_WORLD_CLAIMS,
    MAX_WORLD_NODES, MAX_WORLD_SNAPSHOT_BYTES, SUPERSEDED_BY_CLAIM, SUPERSEDED_BY_SPAN,
};
use super::super::world_episodes::{EndBasis, ReferenceBasis};
use super::super::world_identity_log::{ClaimMove, ResolutionOrigin, Resolved};
use super::super::world_store::Tier;
use super::super::KnowledgeStore;
use super::bridge::{
    Answered, Bridge, BridgeConfig, StageRecord, Stop, EMBEDDING_CALL_BUDGET, MODEL_CALL_BUDGET,
};
use super::hints::{extraction_hints, FollowedInstrument};
use super::ontology::{extraction_instructions, merged_schema, Hints, Schema};
use super::pipeline::{self, Edge, Episode, FigureDrops, Graph, Node, PreviousEpisode};
use super::projection::{self, Binding, Context};
use super::search::{ClaimIndex, StoredClaimText};
use super::{index, load_body, text};
use crate::util::sha256;

const LABEL: fn(&str) -> bool = |kind| {
    let mut chars = kind.chars();
    chars.next().is_some_and(|ch| ch.is_ascii_alphabetic())
        && kind.len() <= 64
        && chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
};

fn not_sent() -> InferenceReply {
    InferenceReply {
        disposition: InferenceDisposition::NotSent,
        body: json!({"status": "not_sent"}),
    }
}

/// Use the same database and blob directory on a blocking thread. Keep settings
/// mutations even when a transaction fails, for the caller's quarantine merge.
async fn blocking<T: Send + 'static>(
    store: &KnowledgeStore,
    settings: &mut GraphProcessingSettings,
    work: impl FnOnce(&KnowledgeStore, &mut GraphProcessingSettings) -> KnowledgeResult<T>
        + Send
        + 'static,
) -> KnowledgeResult<T> {
    let store = store.clone();
    let mut owned_settings = settings.clone();
    let (result, updated) = tokio::task::spawn_blocking(move || {
        let result = work(&store, &mut owned_settings);
        (result, owned_settings)
    })
    .await
    .map_err(|_| KnowledgeError::Invalid("World blocking task failed"))?;
    *settings = updated;
    result
}

/// Run one claimed World job without the graph worker.
// The job boundary takes explicit store, settings, authority and inference inputs.
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn drive_job<F, Fut>(
    store: &KnowledgeStore,
    settings: &mut GraphProcessingSettings,
    job_id: &str,
    auth_mode: &str,
    now_ms: i64,
    followed: &[FollowedInstrument],
    assets: &Path,
    mut on_inference: F,
) -> KnowledgeResult<GraphJobView>
where
    F: FnMut(Value) -> Fut,
    Fut: std::future::Future<Output = InferenceReply>,
{
    drive_job_with_account(
        store,
        settings,
        job_id,
        auth_mode,
        now_ms,
        followed,
        assets,
        None,
        None,
        |_, _| Ok(()),
        |request, _| {
            let timeout = Duration::from_millis(request["timeout_ms"].as_u64().unwrap());
            inference_timeout(timeout, on_inference(request))
        },
    )
    .await
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn drive_job_with_slots<F, Fut>(
    store: &KnowledgeStore,
    settings: &mut GraphProcessingSettings,
    job_id: &str,
    auth_mode: &str,
    now_ms: i64,
    followed: &[FollowedInstrument],
    assets: &Path,
    call_slots: Option<Arc<Semaphore>>,
    resolution: Option<ResolutionSlot>,
    mut on_inference: F,
) -> KnowledgeResult<GraphJobView>
where
    F: FnMut(Value) -> Fut,
    Fut: std::future::Future<Output = InferenceReply>,
{
    drive_job_with_account(
        store,
        settings,
        job_id,
        auth_mode,
        now_ms,
        followed,
        assets,
        call_slots,
        resolution,
        |_, _| Ok(()),
        |request, _| {
            let timeout = Duration::from_millis(request["timeout_ms"].as_u64().unwrap());
            inference_timeout(timeout, on_inference(request))
        },
    )
    .await
}

/// Identity and reservation time of a paid World call, reused on refund.
#[derive(Clone)]
pub(crate) struct ModelCharge {
    pub(in crate::knowledge) id: String,
    pub(in crate::knowledge) model: (String, String),
    pub(in crate::knowledge) at_ms: i64,
}

impl ModelCharge {
    pub(in crate::knowledge) fn new(attempt: &str, model: (String, String), at_ms: i64) -> Self {
        Self {
            id: format!(
                "world:{attempt}:{}",
                crate::knowledge::model::mint_id("call")
            ),
            model,
            at_ms,
        }
    }
}

/// `on_account` transfers one call between the daily ledger and the outbox
/// reservation under the allowance admission lock.
#[cfg(any(test, feature = "eval-harness"))]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn drive_job_with_account<F, Fut, A>(
    store: &KnowledgeStore,
    settings: &mut GraphProcessingSettings,
    job_id: &str,
    auth_mode: &str,
    now_ms: i64,
    followed: &[FollowedInstrument],
    assets: &Path,
    call_slots: Option<Arc<Semaphore>>,
    resolution: Option<ResolutionSlot>,
    on_account: A,
    on_inference: F,
) -> KnowledgeResult<GraphJobView>
where
    F: FnMut(Value, Option<ModelCharge>) -> Fut,
    Fut: std::future::Future<Output = InferenceReply>,
    A: Fn(&ModelCharge, i32) -> crate::store::StoreResult<()> + Send + Sync + 'static,
{
    drive_preclaimed(
        store,
        settings,
        job_id,
        auth_mode,
        now_ms,
        followed,
        assets,
        None,
        call_slots,
        resolution,
        on_account,
        on_inference,
    )
    .await
}

#[cfg_attr(not(test), allow(dead_code))]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn drive_preclaimed<F, Fut, A>(
    store: &KnowledgeStore,
    settings: &mut GraphProcessingSettings,
    job_id: &str,
    auth_mode: &str,
    now_ms: i64,
    followed: &[FollowedInstrument],
    assets: &Path,
    preclaimed: Option<GraphJobView>,
    call_slots: Option<Arc<Semaphore>>,
    resolution: Option<ResolutionSlot>,
    on_account: A,
    on_inference: F,
) -> KnowledgeResult<GraphJobView>
where
    F: FnMut(Value, Option<ModelCharge>) -> Fut,
    Fut: std::future::Future<Output = InferenceReply>,
    A: Fn(&ModelCharge, i32) -> crate::store::StoreResult<()> + Send + Sync + 'static,
{
    drive_preclaimed_with_fast(
        store,
        settings,
        job_id,
        auth_mode,
        now_ms,
        followed,
        assets,
        preclaimed,
        true,
        call_slots,
        resolution,
        on_account,
        on_inference,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn drive_preclaimed_with_fast<F, Fut, A>(
    store: &KnowledgeStore,
    settings: &mut GraphProcessingSettings,
    job_id: &str,
    auth_mode: &str,
    now_ms: i64,
    followed: &[FollowedInstrument],
    assets: &Path,
    preclaimed: Option<GraphJobView>,
    fast_available: bool,
    call_slots: Option<Arc<Semaphore>>,
    resolution: Option<ResolutionSlot>,
    on_account: A,
    on_inference: F,
) -> KnowledgeResult<GraphJobView>
where
    F: FnMut(Value, Option<ModelCharge>) -> Fut,
    Fut: std::future::Future<Output = InferenceReply>,
    A: Fn(&ModelCharge, i32) -> crate::store::StoreResult<()> + Send + Sync + 'static,
{
    let opened_at = SystemTime::now();
    let owned_id = job_id.to_owned();
    let job = if let Some(job) = preclaimed {
        job
    } else {
        match blocking(store, settings, move |store, settings| {
            store.graph_claim_running(settings, &owned_id, now_ms)
        })
        .await?
        {
            graph_jobs::GraphJobClaim::Acquired(job) => job,
            graph_jobs::GraphJobClaim::Existing(job) => return Ok(job),
        }
    };
    let result = drive_claimed(
        store,
        settings,
        &job,
        auth_mode,
        now_ms,
        followed,
        assets,
        fast_available,
        call_slots,
        resolution,
        on_inference,
        on_account,
        opened_at,
    )
    .await;
    match result {
        Ok(view) => Ok(view),
        Err(_) => {
            let owned_job = job.clone();
            // Any error after claiming must release ownership. A stale attempt
            // cannot settle a replacement, because finish checks its identity.
            blocking(store, settings, move |store, settings| {
                finish(
                    store,
                    settings,
                    &owned_job,
                    owned_job.document.attempt_id.as_deref().unwrap_or_default(),
                    owned_job.document.inference_attempted,
                    now_ms,
                )
            })
            .await
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn drive_claimed<F, Fut, A>(
    store: &KnowledgeStore,
    settings: &mut GraphProcessingSettings,
    job: &GraphJobView,
    auth_mode: &str,
    now_ms: i64,
    followed: &[FollowedInstrument],
    assets: &Path,
    fast_available: bool,
    call_slots: Option<Arc<Semaphore>>,
    resolution: Option<ResolutionSlot>,
    mut on_inference: F,
    on_account: A,
    opened_at: SystemTime,
) -> KnowledgeResult<GraphJobView>
where
    F: FnMut(Value, Option<ModelCharge>) -> Fut,
    Fut: std::future::Future<Output = InferenceReply>,
    A: Fn(&ModelCharge, i32) -> crate::store::StoreResult<()> + Send + Sync + 'static,
{
    let job_id = job.job_id.as_str();
    #[cfg(feature = "eval-harness")]
    let attempt_started_us = publication_tick();
    let attempt_id = job.document.attempt_id.clone().unwrap_or_default();
    let opened = job.document.clone();
    if matches!(
        opened.episode_kind.as_str(),
        "sealed_snapshot" | "world_recovery"
    ) {
        let owned_job = job.clone();
        let assets = assets.to_path_buf();
        return match blocking(store, settings, move |store, settings| {
            reindex_and_complete(
                store,
                settings,
                &owned_job,
                owned_job.document.attempt_id.as_deref().unwrap_or_default(),
                &assets,
                now_ms,
            )
        })
        .await
        {
            Ok(view) => Ok(view),
            Err(_) => finish(store, settings, job, &attempt_id, false, now_ms),
        };
    }
    let provider = settings.helper_provider.as_deref().unwrap_or("");
    if graph_inference::admit_helper(provider, auth_mode).is_err() {
        // The provider went away after selection; nothing was sent.
        return store.graph_finish_unpublished(
            settings,
            &job.job_id,
            &attempt_id,
            Unpublished::default(),
            now_ms,
        );
    }
    let world = job.world_record_id.clone();
    let owner = job.loupist_id.clone();
    let full = match blocking(store, settings, move |store, _| {
        store.read(|read| {
            let (nodes, claims, snapshot_bytes) =
                crate::knowledge::world_store::live_size(read.tx, &owner, &world)?;
            Ok(world_is_full(nodes, claims, snapshot_bytes))
        })
    })
    .await
    {
        Ok(full) => full,
        Err(_) => return finish(store, settings, job, &attempt_id, false, now_ms),
    };
    if full {
        return store
            .transact(|write| graph_jobs::pause_world_full(write.tx, job_id, &attempt_id, now_ms));
    }
    let owned_job = job.clone();
    let owned_followed = followed.to_vec();
    let owned_assets = assets.to_path_buf();
    #[cfg(feature = "eval-harness")]
    let prepare_started_us = publication_tick();
    let prepared = match blocking(store, settings, move |store, settings| {
        if owned_job.document.phase == Some(graph_jobs::AttemptPhase::Map) {
            store
                .read(|read| map_inputs(read, settings, &owned_job, &owned_followed))
                .map(Box::new)
                .map(PhaseWork::Map)
        } else {
            prepare(store, settings, &owned_job, &owned_followed, &owned_assets)
                .map(Box::new)
                .map(PhaseWork::Reduce)
        }
    })
    .await
    {
        Ok(prepared) => prepared,
        Err(_) => return finish(store, settings, job, &attempt_id, false, now_ms),
    };
    let started = Instant::now();
    #[cfg(feature = "eval-harness")]
    let pipeline_started_us = publication_tick();
    let wall_started = SystemTime::now();
    let call_timeout = Duration::from_millis(opened.extraction.timeout_ms);
    let (requests, mut incoming) = mpsc::channel::<(Value, oneshot::Sender<Answered>)>(1);
    let phase_digest = match &prepared {
        PhaseWork::Map(map) => Some(map.digest.clone()),
        PhaseWork::Reduce(_) => opened.map_cache.as_ref().map(|m| m.input_digest.clone()),
    };
    let source_head = std::sync::OnceLock::new();
    let frozen = settings.clone();
    let config = BridgeConfig {
        scope: json!({
            "loupist_id": job.loupist_id,
            "world_record_id": job.world_record_id,
            "generation_id": opened.generation_id,
        }),
        operation_id: job.job_id.clone(),
        profile: opened.extraction.model_profile.clone(),
        fast_profile: if fast_available {
            match &prepared {
                PhaseWork::Map(map) => map.hints.fast_model.clone(),
                PhaseWork::Reduce(episode) => episode.hints.fast_model.clone(),
            }
        } else {
            String::new()
        },
        timeout_ms: opened.extraction.timeout_ms,
        max_llm_calls: opened
            .daily_llm_calls
            .unwrap_or(opened.extraction.max_llm_calls),
        max_embedding_calls: opened.extraction.max_embedding_calls,
    };
    let task = tokio::task::spawn_blocking(move || run_pipeline(prepared, config, requests));
    let on_account = Arc::new(on_account);
    let current_ms = || {
        now_ms.saturating_add(
            i64::try_from(opened_at.elapsed().unwrap_or_default().as_millis()).unwrap_or(i64::MAX),
        )
    };
    tokio::pin!(task);
    let mut uncertain = false;
    let mut timed_out = false;
    let mut embedding_calls = 0;
    let mut blocked = false;
    let mut settings_changed = false;
    #[cfg(feature = "eval-harness")]
    let paid_permit_wait_us = std::sync::atomic::AtomicU64::new(0);
    let mut account_refused = false;
    // Calls the pipeline sends together are in flight together; each one's
    // reply goes back on its own channel, so the pipeline reads them in order.
    let mut in_flight = FuturesUnordered::new();
    let joined = loop {
        tokio::select! {
            joined = &mut task => break joined,
            request = incoming.recv() => {
                let Some((request, reply)) = request else { continue };
                let model = request["kind"] == "llm";
                let owned_id = job_id.to_owned();
                let attempt = attempt_id.clone();
                if blocked {
                    let _ = reply.send(Answered { reply: not_sent(), elapsed: Duration::ZERO });
                    continue;
                }
                let charge = model.then(|| ModelCharge::new(&attempt_id, graph_inference::dispatch_provider_checked(settings, &request, fast_available), current_ms()));
                let account = on_account.clone();
                let reservation = charge.clone();
                let admitted = if let Some(reservation) = reservation {
                    blocking(store, settings, move |store, _| {
                        graph_jobs::account_model_call(store, &owned_id, &attempt, &reservation.id, || account(&reservation, 1))
                    }).await
                } else {
                    // The bridge enforces the local chunk balance in memory. Only
                    // provider dispatch needs a transfer to the daily usage ledger.
                    Ok(true)
                };
                if !matches!(admitted, Ok(true)) {
                    blocked |= admitted.is_err();
                    let _ = reply.send(Answered { reply: not_sent(), elapsed: Duration::ZERO });
                    continue;
                }
                let received = Instant::now();
                let call = on_inference(request, charge.clone());
                let slots = call_slots.clone();
                let digest = phase_digest.as_deref();
                let frozen = &frozen;
                let source_head = &source_head;
                #[cfg(feature = "eval-harness")]
                let paid_permit_wait_us = &paid_permit_wait_us;
                in_flight.push(async move {
                    #[cfg(feature = "eval-harness")]
                    let waiting_since = publication_tick();
                    let call = async move {
                        if model {
                            #[cfg(feature = "eval-harness")]
                            paid_permit_wait_us.fetch_add(
                                publication_tick() - waiting_since,
                                std::sync::atomic::Ordering::Relaxed,
                            );
                            if let Some(digest) = digest {
                                if !phase_dispatch_allowed(store, job, frozen, digest, source_head)
                                    .unwrap_or(false) {
                                    return graph_inference::settings_changed_reply();
                                }
                            }
                            // Pi owns the paid call's deadline after checkout.
                            call.await
                        } else {
                            inference_timeout(call_timeout, call).await
                        }
                    };
                    let outcome = call_after_permit(slots, model, call).await;
                    (outcome, reply, received, charge)
                });
            }
            Some((response, reply, received, charge)) = in_flight.next(), if !in_flight.is_empty() => {
                let paid_request = charge.is_some();
                match (charge, &response.disposition) {
                    (
                        Some(charge),
                        InferenceDisposition::NotSent | InferenceDisposition::AccountRefused,
                    ) => {
                        account_refused |=
                            response.disposition == InferenceDisposition::AccountRefused;
                        let owned_id = job_id.to_owned();
                        let attempt = attempt_id.clone();
                        let account = on_account.clone();
                        blocking(store, settings, move |store, _| {
                            graph_jobs::refund_accounted_model_call(store, &owned_id, &attempt, &charge.id, || {
                                account(&charge, -1)
                            })
                        }).await?;
                    }
                    (None, disposition)
                        if !matches!(
                            disposition,
                            InferenceDisposition::NotSent | InferenceDisposition::AccountRefused
                        ) =>
                    {
                        embedding_calls += 1;
                    }
                    _ => {}
                }
                if paid_request && response.disposition == InferenceDisposition::Uncertain
                    && graph_inference::model_output_failure(&response).is_none()
                {
                    uncertain = true;
                    timed_out |= response.body["status"] == "timed_out";
                }
                settings_changed |= graph_inference::refused_for_settings(&response);
                let _ = reply.send(Answered { reply: response, elapsed: received.elapsed() });
            }
        }
    };
    let now_ms = current_ms();
    if embedding_calls > 0 {
        store.transact(|w| {
            graph_jobs::settle_embedding_batches(w.tx, job_id, &attempt_id, embedding_calls)
        })?;
    }
    let Ok(ran) = joined else {
        return finish(store, settings, job, &attempt_id, true, now_ms);
    };
    #[cfg(feature = "eval-harness")]
    if std::env::var_os("LOUPIST_WORLD_STAGE_LOG").is_some() {
        append_stage_log(&[json!({
            "kind": "publication",
            "stage": "attempt",
            "job": job_id,
            "attempt": attempt_id,
            "episode": opened.episode_key,
            "phase": opened.phase,
            "map_cache_hit": opened.map_cache.is_some(),
            "attempt_started_us": attempt_started_us,
            "prepare_started_us": prepare_started_us,
            "pipeline_started_us": pipeline_started_us,
            "pipeline_finished_us": publication_tick(),
            "paid_permit_wait_sum_us": paid_permit_wait_us.load(std::sync::atomic::Ordering::Relaxed),
            "model_stage_count": ran.stages.iter().filter(|stage| stage.kind == "llm").count(),
            "embedding_batch_count": embedding_calls,
            "attempt_model_call_limit": opened.daily_llm_calls.unwrap_or(opened.extraction.max_llm_calls),
            "pipeline_succeeded": ran.result.is_ok(),
        })]);
    }
    if opened.phase == Some(graph_jobs::AttemptPhase::Map) {
        if let Some(stopped) =
            store.transact(|w| graph_jobs::settle_superseded_map(w.tx, job, settings))?
        {
            return Ok(stopped);
        }
    }
    write_stage_log(job_id, &ran.stages, started.elapsed(), &ran.result);
    if let (Some(slot), Ok(PhaseResult::Reduced(extracted))) = (&resolution, &ran.result) {
        *slot.lock().unwrap_or_else(|error| error.into_inner()) = Some(extracted.resolution);
    }
    let uncertain = uncertain || ran.uncertain;
    if let Err(Stop::ModelOutput(kind)) = &ran.result {
        return store.transact(|write| {
            graph_jobs::fail_model_output(write.tx, job_id, &attempt_id, kind, now_ms)
        });
    }
    if blocked {
        return finish(store, settings, job, &attempt_id, true, now_ms);
    }
    if timed_out
        && !suspended(wall_started, started)
        && !settings_moved(store, job, settings, settings_changed)
    {
        let settled = store.transact(|write| {
            graph_jobs::settle_timed_out_chunk(write, settings, job_id, &attempt_id, now_ms)
        });
        if let Ok(Some(settled)) = settled {
            write_timeout_log(job_id, &opened, &settled, started.elapsed());
            return Ok(settled.job);
        }
    }
    if !uncertain && matches!(ran.result, Err(Stop::BudgetExceeded(MODEL_CALL_BUDGET))) {
        if let Some(granted_calls) = opened
            .daily_llm_calls
            .filter(|calls| *calls < opened.extraction.max_llm_calls)
        {
            return store.transact(|write| {
                graph_jobs::defer_daily_exhaustion(
                    write.tx,
                    settings,
                    job_id,
                    &attempt_id,
                    granted_calls,
                    now_ms,
                )
            });
        }
    }
    let extracted = match ran.result {
        Ok(PhaseResult::Map(digest, mapped)) => {
            let current = current_followed(store, job)?;
            let cache = graph_jobs::MapCache {
                input_digest: digest,
                previous_episode_key: opened.previous_episode_key.clone(),
                calls_spent: ran.stages.len() as u32,
                stage_ms: ran
                    .stages
                    .into_iter()
                    .map(|s| (s.stage.to_owned(), s.ms))
                    .collect(),
                mapped,
            };
            return store
                .transact(|write| graph_jobs::finish_map(write, settings, job, cache, &current));
        }
        Ok(PhaseResult::Reduced(extracted)) => *extracted,
        Err(Stop::BudgetExceeded(budget)) if !uncertain => {
            return store.transact(|write| {
                graph_jobs::pause_exhausted_attempt(
                    write.tx,
                    job_id,
                    &attempt_id,
                    budget == EMBEDDING_CALL_BUDGET,
                    now_ms,
                )
            });
        }
        Err(err) => {
            let end = Unpublished {
                uncertain,
                paid: ran.paid,
                suspended: suspended(wall_started, started),
                settings_changed: settings_moved(store, job, settings, settings_changed),
                account_refused: account_refused || matches!(err, Stop::AccountRefused),
                cause: timed_out.then_some(ReconciliationCause::TimedOut),
            };
            return store.graph_finish_unpublished(settings, job_id, &attempt_id, end, now_ms);
        }
    };
    let spans: Vec<String> = extracted
        .claims
        .iter()
        .filter_map(|claim| claim["evidence"].as_array())
        .flatten()
        .filter_map(|item| item["span_id"].as_str().map(str::to_string))
        .collect();
    let empty_extraction = opened.source_binding.is_some() && extracted.claims.is_empty();
    let _ = store.transact(|write| {
        graph_jobs::note_dropped(
            write.tx,
            job_id,
            &attempt_id,
            extracted.dropped_attributes,
            extracted.dropped_edges,
            extracted.figure_mismatch,
            extracted.dropped_figures.clone(),
        )
    });
    let validated = graph_jobs::binding_matches(&opened, &spans) || empty_extraction;
    if !validated || (empty_extraction && !artifact_has_bound_episode(&opened, &extracted.artifact))
    {
        return store.graph_finish(
            settings,
            job_id,
            &attempt_id,
            graph_jobs::JOB_COMPLETED,
            uncertain,
            false,
            now_ms,
        );
    }
    let extraction_hints = if opened.phase.is_some() {
        current_followed(store, job)?
    } else {
        followed.to_owned()
    };
    let vectors = extracted.vectors;
    let owned_job = job.clone();
    let attempt = attempt_id.clone();
    let assets = assets.to_path_buf();
    let committed = blocking(store, settings, move |store, settings| {
        let followed = store.followed_items(&owned_job.loupist_id);
        #[cfg(feature = "eval-harness")]
        let mut trace = WriterProbe::start();
        #[cfg(feature = "eval-harness")]
        let measuring = trace.requested_us.is_some();
        let publish = |write: &crate::knowledge::KnowledgeWrite<'_>| {
            #[cfg(feature = "eval-harness")]
            trace.mark(|probe| &mut probe.entered_us);
            if let Some(cache) = &owned_job.document.map_cache {
                // A conflicting head is reconciled by the ordinary publication path.
                // With the same head, require the exact prompt and scope at settlement.
                let world = crate::knowledge::authority::require_record(
                    write.tx,
                    &owned_job.loupist_id,
                    &owned_job.world_record_id,
                )?;
                let current = graph_jobs::saved_settings(write.tx, &owned_job.loupist_id)?
                    .unwrap_or_else(|| settings.clone());
                if world.head_revision_id.as_deref() == Some(&owned_job.world_revision_id)
                    && !graph_jobs::active_phase_inputs(
                        write,
                        &owned_job,
                        &current,
                        &extraction_hints,
                        &cache.input_digest,
                        None,
                    )?
                {
                    return graph_jobs::finish_unpublished(
                        write.tx,
                        settings,
                        &owned_job.job_id,
                        &attempt,
                        Unpublished {
                            settings_changed: true,
                            ..Default::default()
                        },
                        now_ms,
                    );
                }
            }
            #[cfg(feature = "eval-harness")]
            trace.mark(|probe| &mut probe.publish_started_us);
            let finished = graph_jobs::publish_host_extraction_with_resolutions(
                write,
                settings,
                &owned_job.job_id,
                &attempt,
                &extracted.artifact,
                &extracted.digest,
                now_ms,
                uncertain,
                &followed,
                extracted.reading,
                extracted.resolutions,
            )?;
            #[cfg(feature = "eval-harness")]
            trace.mark(|probe| &mut probe.publish_finished_us);
            if finished.status == graph_jobs::JOB_COMPLETED {
                let last = publish_empty_successors(
                    write,
                    settings,
                    &finished,
                    now_ms,
                    &extraction_hints,
                    &followed,
                )?;
                #[cfg(feature = "eval-harness")]
                trace.mark(|probe| &mut probe.empty_successors_finished_us);
                if let Some(revision) = last.document.sealed_revision_id.as_deref() {
                    let _index_counts = index_revision(
                        write,
                        &last.loupist_id,
                        &last.world_record_id,
                        revision,
                        &assets,
                        vectors,
                    )?;
                    #[cfg(feature = "eval-harness")]
                    {
                        trace.index_reused_texts = Some(_index_counts.0);
                        trace.index_embedded_texts = Some(_index_counts.1);
                    }
                }
            }
            #[cfg(feature = "eval-harness")]
            trace.mark(|probe| &mut probe.body_finished_us);
            Ok(finished)
        };
        #[cfg(feature = "eval-harness")]
        {
            let (result, costs) = writer_cost::measure(measuring, || store.transact(publish));
            trace.record(&owned_job, extracted.artifact.len(), &result, costs);
            result
        }
        #[cfg(not(feature = "eval-harness"))]
        store.transact(publish)
    })
    .await;
    match committed {
        Ok(view) => Ok(view),
        Err(_) => finish(store, settings, job, &attempt_id, uncertain, now_ms),
    }
}

/// Every episode has its own real publication and receipts. A ready empty
/// successor needs no provider response and can be reduced against that
/// admitted head inside the same transaction. A paid Reduce starts only after
/// the preceding prefix is durable.
fn publish_empty_successors(
    write: &crate::knowledge::KnowledgeWrite<'_>,
    settings: &mut GraphProcessingSettings,
    first: &GraphJobView,
    at: i64,
    hints: &[FollowedInstrument],
    followed: &[crate::store::user_context::MapContextItem],
) -> KnowledgeResult<GraphJobView> {
    const MAX_COALESCED_CHUNKS: usize = 8;
    let mut last = first.clone();
    for _ in 1..MAX_COALESCED_CHUNKS {
        // A refused or malformed successor cannot roll back an already-paid
        // prefix. Its queued row survives with its real predecessor committed.
        write.tx.execute_batch("SAVEPOINT empty_successor")?;
        let successor = (|| -> KnowledgeResult<Option<GraphJobView>> {
            let Some(job) = graph_jobs::claim_empty_successor(write, settings, &last, at, hints)?
            else {
                return Ok(None);
            };
            let prepared = prepare_in(write, settings, &job, hints, None)?;
            let output = pipeline::Output {
                links: prepared.graph.links.clone(),
                ..Default::default()
            };
            let extracted = project_output(&prepared, output, None)
                .map_err(|_| KnowledgeError::Invalid("empty World projection failed"))?;
            if !extracted.claims.is_empty()
                || !artifact_has_bound_episode(&job.document, &extracted.artifact)
            {
                return Err(KnowledgeError::Invalid("invalid empty World episode"));
            }
            let next = graph_jobs::publish_host_extraction_with_resolutions(
                write,
                settings,
                &job.job_id,
                job.document.attempt_id.as_deref().unwrap_or_default(),
                &extracted.artifact,
                &extracted.digest,
                at,
                false,
                followed,
                extracted.reading,
                extracted.resolutions,
            )?;
            Ok(Some(next))
        })();
        match successor {
            Ok(result) => {
                write.tx.execute_batch("RELEASE empty_successor")?;
                let Some(next) = result.filter(|job| job.status == graph_jobs::JOB_COMPLETED)
                else {
                    break;
                };
                last = next;
            }
            Err(_) => {
                write
                    .tx
                    .execute_batch("ROLLBACK TO empty_successor; RELEASE empty_successor")?;
                break;
            }
        }
    }
    Ok(last)
}

/// Wait for a shared paid-call slot before polling the provider future.
async fn call_after_permit(
    slots: Option<Arc<Semaphore>>,
    paid: bool,
    call: impl std::future::Future<Output = InferenceReply>,
) -> InferenceReply {
    let _permit = if let Some(slots) = slots.filter(|_| paid) {
        match slots.acquire_owned().await {
            Ok(permit) => Some(permit),
            Err(_) => return not_sent(),
        }
    } else {
        None
    };
    call.await
}

async fn inference_timeout(
    timeout: Duration,
    call: impl std::future::Future<Output = InferenceReply>,
) -> InferenceReply {
    tokio::time::timeout(timeout, call)
        .await
        .unwrap_or_else(|_| InferenceReply {
            disposition: InferenceDisposition::Uncertain,
            body: json!({"status": "timed_out"}),
        })
}

/// Whether the World settings changed under the attempt. A refused call says
/// so; a change that landed while the last call was in flight shows only in
/// the saved row.
fn settings_moved(
    store: &KnowledgeStore,
    job: &GraphJobView,
    settings: &GraphProcessingSettings,
    refused: bool,
) -> bool {
    refused
        || store
            .read(|read| graph_jobs::saved_settings(read.tx, &job.loupist_id))
            .ok()
            .flatten()
            .is_some_and(|saved| graph_inference::controls_changed(&saved, settings))
}

/// Sleep longer than this during an attempt marks it cut short by the host.
const SUSPEND_GAP: Duration = Duration::from_secs(30);

/// Whether the Mac slept while the attempt ran: the wall clock moved on while
/// the monotonic clock, which stops during sleep on macOS and Linux, did not.
fn suspended(wall_started: SystemTime, started: Instant) -> bool {
    let wall = SystemTime::now()
        .duration_since(wall_started)
        .unwrap_or_default();
    wall.saturating_sub(started.elapsed()) > SUSPEND_GAP
}

/// The head already holds at least 95% of the node, claim, or snapshot-byte limit.
pub(crate) fn world_is_full(nodes: usize, claims: usize, snapshot_bytes: usize) -> bool {
    fn reached(count: usize, limit: usize) -> bool {
        count.saturating_mul(100) >= limit.saturating_mul(95)
    }
    reached(nodes, MAX_WORLD_NODES)
        || reached(claims, MAX_WORLD_CLAIMS)
        || reached(snapshot_bytes, MAX_WORLD_SNAPSHOT_BYTES)
}

/// End an attempt that did not publish. With no paid attempt it can run again;
/// an attempted or uncertain call quarantines the generation as before.
fn finish(
    store: &KnowledgeStore,
    settings: &mut GraphProcessingSettings,
    job: &GraphJobView,
    attempt_id: &str,
    uncertain: bool,
    now_ms: i64,
) -> KnowledgeResult<GraphJobView> {
    store.graph_finish(
        settings,
        &job.job_id,
        attempt_id,
        graph_jobs::JOB_FAILED_BEFORE,
        uncertain,
        false,
        now_ms,
    )
}

/// Recovery, reload and sealed-World indexing: rebuild the derived index from
/// the confirmed revision and complete the job in the same transaction.
fn reindex_and_complete(
    store: &KnowledgeStore,
    settings: &mut GraphProcessingSettings,
    job: &GraphJobView,
    attempt_id: &str,
    assets: &Path,
    now_ms: i64,
) -> KnowledgeResult<GraphJobView> {
    let vectors = precompute(store, job, &job.world_revision_id, assets)?;
    store.transact(|write| {
        let finished = graph_jobs::complete_reindex(write, settings, job, attempt_id, now_ms)?;
        if finished.status == graph_jobs::JOB_COMPLETED {
            index_revision(
                write,
                &job.loupist_id,
                &job.world_record_id,
                &job.world_revision_id,
                assets,
                vectors,
            )?;
        }
        Ok(finished)
    })
}

#[derive(Default)]
struct PreparedVectors {
    model: Option<String>,
    by_text: HashMap<String, Vec<f32>>,
}

impl PreparedVectors {
    // A changed model rebuilds every missing text with the handle used for the new stamp.
    fn for_model(self, model: &str) -> HashMap<String, Vec<f32>> {
        if self.model.as_deref() == Some(model) {
            self.by_text
        } else {
            HashMap::new()
        }
    }
}

/// Vectors the index would need for `revision`, computed outside any lock.
fn precompute(
    store: &KnowledgeStore,
    job: &GraphJobView,
    revision: &str,
    assets: &Path,
) -> KnowledgeResult<PreparedVectors> {
    let handle = index::load_model(assets)?;
    let model = index::stamp_for(handle.fingerprint());
    let texts = store.read(|read| {
        let body = load_body(read.tx, revision, Tier::All)?;
        index::missing_texts(
            read.tx,
            &job.loupist_id,
            &job.world_record_id,
            &body,
            &model,
        )
    })?;
    let vectors = index::embed_with(&handle, &texts)?;
    Ok(PreparedVectors {
        model: Some(model),
        by_text: texts.into_iter().zip(vectors).collect(),
    })
}

/// Sync the index to `revision` inside the caller's transaction.
fn index_revision(
    write: &super::super::KnowledgeWrite<'_>,
    owner: &str,
    world: &str,
    revision: &str,
    assets: &Path,
    prepared: PreparedVectors,
) -> KnowledgeResult<(usize, usize)> {
    #[cfg(feature = "eval-harness")]
    let load_cost = writer_cost::Stage::IndexLoad.start();
    let handle = index::load_model(assets)?;
    let model = index::stamp_for(handle.fingerprint());
    let mut vectors = prepared.for_model(&model);
    let body = load_body(write.tx, revision, Tier::All)?;
    #[cfg(feature = "eval-harness")]
    drop(load_cost);
    #[cfg(feature = "eval-harness")]
    let plan_cost = writer_cost::Stage::IndexPlan.start();
    let mut missing = index::missing_texts(write.tx, owner, world, &body, &model)?;
    let needed = missing.len();
    missing.retain(|text| !vectors.contains_key(text));
    #[cfg(feature = "eval-harness")]
    drop(plan_cost);
    #[cfg(feature = "eval-harness")]
    let embed_cost = (!missing.is_empty()).then(|| writer_cost::Stage::IndexEmbed.start());
    let embedded = index::embed_with(&handle, &missing)?;
    #[cfg(feature = "eval-harness")]
    drop(embed_cost);
    for (text, vector) in missing.iter().zip(embedded) {
        vectors.insert(text.clone(), vector);
    }
    #[cfg(feature = "eval-harness")]
    let _sync_cost = writer_cost::Stage::IndexSync.start();
    index::sync(write.tx, owner, world, revision, &body, &model, &vectors)?;
    Ok((needed - missing.len(), missing.len()))
}

/// Bring the stored index to `revision` when it is the World head. A newer
/// head, or a concurrent writer that got there first, leaves it untouched.
pub(crate) fn ensure_index(
    store: &KnowledgeStore,
    loupist_id: &str,
    world_record_id: &str,
    revision: &str,
    assets: &Path,
    wait_for_writer: bool,
) -> KnowledgeResult<bool> {
    let handle = index::load_model(assets)?;
    let model = index::stamp_for(handle.fingerprint());
    let texts = store.read(|read| {
        if index::current(read.tx, loupist_id, world_record_id, revision, &model)? {
            return Ok(None);
        }
        let (head, body) =
            super::super::world_store::load_body(read.tx, world_record_id, Tier::All)?;
        if head.revision_id != revision {
            return Err(KnowledgeError::NotFound);
        }
        index::missing_texts(read.tx, loupist_id, world_record_id, &body, &model).map(Some)
    })?;
    let Some(texts) = texts else { return Ok(true) };
    let encoded = index::embed_with(&handle, &texts)?;
    let vectors = PreparedVectors {
        model: Some(model),
        by_text: texts.into_iter().zip(encoded).collect(),
    };
    let rebuild = |write: &super::super::KnowledgeWrite<'_>| {
        let head = super::super::authority::require_record(write.tx, loupist_id, world_record_id)?
            .head_revision_id;
        if head.as_deref() != Some(revision) {
            return Ok(false);
        }
        index_revision(
            write,
            loupist_id,
            world_record_id,
            revision,
            assets,
            vectors,
        )?;
        Ok(true)
    };
    if wait_for_writer {
        store.transact(rebuild)
    } else {
        Ok(store.try_transact(rebuild)?.unwrap_or(false))
    }
}

/// Everything the blocking task needs, owned.
pub(in crate::knowledge) fn current_followed(
    store: &KnowledgeStore,
    job: &GraphJobView,
) -> KnowledgeResult<Vec<FollowedInstrument>> {
    Ok(store
        .connection
        .map_context(&job.loupist_id)
        .map_err(|_| KnowledgeError::Invalid("could not read followed instruments"))?
        .watchlist
        .into_iter()
        .map(|item| {
            let symbol = item.symbol;
            let name = item
                .display_name
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| symbol.clone());
            FollowedInstrument { name, symbol }
        })
        .collect())
}

fn phase_dispatch_allowed(
    store: &KnowledgeStore,
    job: &GraphJobView,
    frozen: &GraphProcessingSettings,
    digest: &str,
    source_head: &std::sync::OnceLock<String>,
) -> KnowledgeResult<bool> {
    let followed = current_followed(store, job)?;
    store.connection.with_cached_inference_settings(
        &job.loupist_id,
        store.folder_generation,
        |cached| {
            store.read(|read| {
                let saved;
                let current = match cached {
                    Some(settings) => settings,
                    None => {
                        saved = graph_jobs::saved_settings(read.tx, &job.loupist_id)?;
                        saved.as_ref().unwrap_or(frozen)
                    }
                };
                graph_jobs::active_phase_inputs(
                    read,
                    job,
                    current,
                    &followed,
                    digest,
                    Some(source_head),
                )
            })
        },
    )
}

pub(in crate::knowledge) struct MapInputs {
    pub(in crate::knowledge) digest: String,
    hints: Hints,
    schema: Schema,
    instructions: String,
    episode: Episode,
    previous: Vec<PreviousEpisode>,
}

/// Freeze only data that enters the two paid extraction prompts. Changes to an
/// unrelated World fact leave an already-paid Map usable.
pub(in crate::knowledge) fn map_inputs(
    write: &crate::knowledge::KnowledgeWrite<'_>,
    settings: &GraphProcessingSettings,
    job: &GraphJobView,
    followed: &[FollowedInstrument],
) -> KnowledgeResult<MapInputs> {
    map_inputs_with_scope(write, settings, job, followed, None)
}

pub(in crate::knowledge) fn map_inputs_with_scope(
    write: &crate::knowledge::KnowledgeWrite<'_>,
    settings: &GraphProcessingSettings,
    job: &GraphJobView,
    followed: &[FollowedInstrument],
    verified_head: Option<&std::sync::OnceLock<String>>,
) -> KnowledgeResult<MapInputs> {
    let tx = write.tx;
    let document = &job.document;
    let binding = document
        .source_binding
        .as_ref()
        .ok_or(KnowledgeError::Invalid(
            "graph episode has no source binding",
        ))?;
    let world =
        crate::knowledge::authority::require_record(tx, &job.loupist_id, &job.world_record_id)?;
    crate::knowledge::authority::require_edit(&world, &job.loupist_id)?;
    crate::knowledge::source::require_job_binding(tx, &job.loupist_id, binding, verified_head)?;
    if binding.payload_digest != sha256(document.body.as_bytes()) {
        return Err(KnowledgeError::DigestMismatch);
    }
    let previous = graph_jobs::predecessor(tx, job)?;
    let previous = match previous {
        Some(p)
            if matches!(
                p.status.as_str(),
                graph_jobs::JOB_QUEUED | graph_jobs::JOB_RUNNING | graph_jobs::JOB_COMPLETED
            ) =>
        {
            Some(p.document)
        }
        Some(p)
            if p.status == graph_jobs::JOB_RECONCILED || p.status == graph_jobs::JOB_CANCELLED =>
        {
            None
        }
        Some(_) => {
            return Err(KnowledgeError::Invalid(
                "graph predecessor is not available",
            ))
        }
        None if document.previous_episode_key.is_some() => {
            return Err(KnowledgeError::Invalid("graph predecessor is missing"))
        }
        None => None,
    };
    let observed = crate::knowledge::world_store::observed_relations(
        tx,
        &job.loupist_id,
        &job.world_record_id,
    )?;
    let hint_data = extraction_hints(settings, &document.body, &observed, followed);
    let hints = Hints::from_value(&hint_data);
    let schema = merged_schema(&hints.extension);
    let instructions = extraction_instructions(&hints);
    let digest = crate::knowledge::canonical::digest_json(&json!({
        "version":1, "prompts":super::prompts::map_prompt_digest(), "owner":job.loupist_id, "world":job.world_record_id,
        "generation":document.generation_id,"key":document.episode_key,
        "binding":binding,"range":[document.char_start,document.char_end],
        "body":document.body,"reference":document.reference_time,"basis":document.reference_basis(),
        "previousKey":document.previous_episode_key,
        "previous": previous.as_ref().map(|p|json!([p.source_binding,p.char_start,p.char_end,p.body,p.reference_time])),
        "schema":schema,"instructions":instructions,"hints":hint_data,
        "provider":settings.helper_provider,"model":settings.helper_model,
        "profile":settings.helper_model_profile_id,"thinking":settings.thinking_level,
        "options":settings.run_options,"timeout":settings.timeout_ms,
    }))?;
    let episode = Episode {
        key: document.episode_key.clone(),
        content: document.body.clone(),
        valid_at: text::from_isoformat(&document.reference_time)
            .ok_or(KnowledgeError::Invalid("graph reference time is invalid"))?,
        source: Some(pipeline::EpisodeSource {
            source_id: binding.source_record_id.clone(),
            witness: AssertionWitness {
                span: binding.span_id.clone(),
                publication: document
                    .publication_time
                    .clone()
                    .filter(|_| document.reference_basis() == ReferenceBasis::Published)
                    .and_then(|t| stored_time(Some(&t))),
            },
            basis: document.reference_basis(),
        }),
    };
    let previous = previous
        .into_iter()
        .map(|p| PreviousEpisode {
            content: p.body,
            valid_at: text::from_isoformat(&p.reference_time),
        })
        .collect();
    Ok(MapInputs {
        digest,
        hints,
        schema,
        instructions,
        episode,
        previous,
    })
}

enum PhaseWork {
    Map(Box<MapInputs>),
    Reduce(Box<Prepared>),
}
enum PhaseResult {
    Map(String, pipeline::MappedEpisode),
    Reduced(Box<Extracted>),
}
struct Prepared {
    text_index: Option<ClaimIndex>,
    hints: Hints,
    schema: Schema,
    instructions: String,
    episode: Episode,
    previous: Vec<PreviousEpisode>,
    graph: Graph,
    prior_nodes: HashMap<String, Value>,
    prior_claims: HashMap<String, Value>,
    annotations: Value,
    scope: Value,
    document: JobDocument,
    binding: StoredSourceBinding,
    /// The whole Source when this job is one of several chunks.
    source_text: Option<String>,
}

struct Extracted {
    claims: Vec<Value>,
    reading: crate::knowledge::world_episodes::AcceptedReading,
    resolutions: Vec<Resolved>,
    artifact: String,
    digest: String,
    vectors: PreparedVectors,
    resolution: pipeline::ResolutionTally,
    dropped_attributes: u32,
    dropped_edges: u32,
    figure_mismatch: u32,
    dropped_figures: Vec<DroppedFigure>,
}

/// Where a job's entity-resolution counts go for its run log.
pub(crate) type ResolutionSlot = Arc<std::sync::Mutex<Option<pipeline::ResolutionTally>>>;

struct Ran {
    result: Result<PhaseResult, Stop>,
    uncertain: bool,
    /// A paid model call went out (completed or uncertain).
    paid: bool,
    stages: Vec<StageRecord>,
}

fn prepare(
    store: &KnowledgeStore,
    settings: &GraphProcessingSettings,
    job: &GraphJobView,
    followed: &[FollowedInstrument],
    assets: &Path,
) -> KnowledgeResult<Prepared> {
    let nonempty = job
        .document
        .map_cache
        .as_ref()
        .is_none_or(|cache| !cache.mapped.is_empty());
    let text_index = if nonempty {
        ensure_index(
            store,
            &job.loupist_id,
            &job.world_record_id,
            &job.world_revision_id,
            assets,
            true,
        )?;
        Some(ClaimIndex {
            store: store.clone(),
            owner: job.loupist_id.clone(),
            world: job.world_record_id.clone(),
            revision: job.world_revision_id.clone(),
            model: index::model_stamp(assets)?,
        })
    } else {
        None
    };
    store.read(|read| prepare_in(read, settings, job, followed, text_index))
}

fn prepare_in(
    read: &crate::knowledge::KnowledgeWrite<'_>,
    settings: &GraphProcessingSettings,
    job: &GraphJobView,
    followed: &[FollowedInstrument],
    text_index: Option<ClaimIndex>,
) -> KnowledgeResult<Prepared> {
    let document = job.document.clone();
    let binding = document
        .source_binding
        .clone()
        .ok_or(KnowledgeError::Invalid(
            "graph episode has no source binding",
        ))?;
    let source_text = if document.chunk_count.is_some_and(|count| count > 1) {
        let material = super::super::source::load_job_span(read, &job.loupist_id, &binding)?;
        String::from_utf8(material.bytes).ok()
    } else {
        None
    };
    let mut body = load_body(read.tx, &job.world_revision_id, Tier::Live)?;
    super::super::world_corrections::authenticate(read.tx, &job.loupist_id, &mut body.claims)?;
    for claim in &mut body.claims {
        if let Some(status) =
            super::super::world_corrections::reading_status(read.tx, &job.loupist_id, claim)?
        {
            claim.status = status;
        }
    }
    let mut span_sources = HashMap::new();
    for claim in &body.claims {
        if body.temporal.assertions.contains_key(&claim.id) {
            continue;
        }
        for span in claim
            .evidence
            .iter()
            .map(|binding| binding.span_id.as_str())
            .chain(claim.qualifier(SUPERSEDED_BY_SPAN))
        {
            if !span_sources.contains_key(span) {
                span_sources.insert(
                    span.to_owned(),
                    stored_witness(read.tx, &job.loupist_id, span)?,
                );
            }
        }
    }
    let observed = super::super::world_store::observed_relations(
        read.tx,
        &job.loupist_id,
        &job.world_record_id,
    )?;
    let hints = Hints::from_value(&extraction_hints(
        settings,
        &document.body,
        &observed,
        followed,
    ));
    let schema = merged_schema(&hints.extension);
    let instructions = extraction_instructions(&hints);
    let valid_at = text::from_isoformat(&document.reference_time)
        .ok_or(KnowledgeError::Invalid("graph reference time is invalid"))?;
    let vectors = if text_index.is_some() {
        index::load_vectors(read.tx, &job.loupist_id, &job.world_record_id)?
    } else {
        Default::default()
    };
    let previous = graph_jobs::predecessor(read.tx, job)?
        .filter(|p| p.status == graph_jobs::JOB_COMPLETED)
        .map(|p| PreviousEpisode {
            content: p.document.body,
            valid_at: text::from_isoformat(&p.document.reference_time),
        })
        .into_iter()
        .collect();
    let mut graph = Graph {
        separations: crate::knowledge::world_entity_corrections::Separations::from_nodes(
            &body.nodes,
        ),
        links: body.temporal.links.clone(),
        ..Graph::default()
    };
    for node in &body.nodes {
        graph
            .nodes
            .push(stored_node(node, &schema, vectors.nodes.get(&node.id)));
    }
    // ensure_anchors: aliases and identifiers join an existing same-name node's summary.
    for anchor in &hints.anchors {
        let name = anchor.name.trim();
        let addition = text::prefix_chars(
            &anchor
                .aliases
                .iter()
                .chain(&anchor.identifiers)
                .filter(|item| !item.trim().is_empty())
                .cloned()
                .collect::<Vec<_>>()
                .join(" "),
            2000,
        );
        if addition.is_empty() {
            continue;
        }
        for node in graph.nodes.iter_mut().filter(|node| node.name == name) {
            if node.summary.is_empty() {
                node.summary = addition.clone();
            } else if !node.summary.contains(&addition) {
                node.summary = format!("{} {addition}", node.summary);
            }
        }
    }
    for claim in &body.claims {
        if claim.endpoints.len() != 2 {
            continue;
        }
        let mut episodes: Vec<String> = Vec::new();
        for evidence in &claim.evidence {
            if !episodes.contains(&evidence.span_id) {
                episodes.push(evidence.span_id.clone());
            }
        }
        let mut assertions = body
            .temporal
            .assertions
            .get(&claim.id)
            .cloned()
            .unwrap_or_else(|| {
                let mut assertions = AssertionSources::default();
                for span in &episodes {
                    if let Some(Some((source, witness))) = span_sources.get(span) {
                        assertions.source_ids.insert(source.clone());
                        if assertions.witness.as_ref().is_none_or(|old| {
                            super::super::model::witness_order(witness, old).is_lt()
                        }) {
                            assertions.witness = Some(witness.clone());
                        }
                    }
                }
                if let Some(time) = &claim.invalid_at {
                    if claim.qualifier(SUPERSEDED_BY_CLAIM).is_none() {
                        let witness = claim
                            .qualifier(SUPERSEDED_BY_SPAN)
                            .and_then(|span| {
                                span_sources
                                    .get(span)
                                    .and_then(Option::as_ref)
                                    .map(|(_, witness)| witness.clone())
                            })
                            .or_else(|| assertions.witness.clone());
                        if let Some(witness) = witness {
                            assertions.stated = Some(StatedEnd {
                                time: time.clone(),
                                witness,
                            });
                        }
                    }
                }
                assertions
            });
        assertions.kept_current =
            super::super::world_corrections::keep_current(claim).map(|mark| mark.pair);
        let ending = claim
            .invalid_at
            .as_ref()
            .zip(claim.qualifier(SUPERSEDED_BY_SPAN))
            .map(|(time, span)| pipeline::Ending {
                time: time.clone(),
                by: claim.qualifier(SUPERSEDED_BY_CLAIM).map(str::to_owned),
                span: span.to_owned(),
                basis: if claim.qualifier(END_BASIS) == Some("reference") {
                    EndBasis::Reference
                } else {
                    EndBasis::Stated
                },
                ender_open: false,
            });
        graph.edges.push(Edge {
            uuid: claim.id.clone(),
            source: claim.endpoints[0].node_id.clone(),
            target: claim.endpoints[1].node_id.clone(),
            name: claim.relation.clone(),
            fact: claim.proposition.clone(),
            episodes,
            valid_at: stored_time(claim.valid_at.as_ref()),
            invalid_at: claim.invalid_at.clone(),
            expired_at: stored_time(claim.expired_at.as_ref()),
            fact_embedding: vectors.claims.get(&claim.id).cloned(),
            assertions,
            ending,
            conflicts: claim
                .qualifiers
                .iter()
                .filter(|qualifier| qualifier.key == CONFLICTS_WITH_CLAIM)
                .map(|qualifier| qualifier.value.clone())
                .collect(),
            // A stored claim keeps its figure qualifier through projection.
            figure: None,
        });
    }
    let mut prior_nodes = HashMap::new();
    for node in &body.nodes {
        prior_nodes.insert(
            node.id.clone(),
            super::super::graph_projection::worker_node(node)?,
        );
    }
    let mut prior_claims = HashMap::new();
    for claim in &body.claims {
        prior_claims.insert(
            claim.id.clone(),
            super::super::graph_projection::worker_claim(claim)?,
        );
    }
    Ok(Prepared {
        text_index,
        hints,
        schema,
        instructions,
        episode: Episode {
            key: document.episode_key.clone(),
            content: document.body.clone(),
            valid_at,
            source: Some(pipeline::EpisodeSource {
                source_id: binding.source_record_id.clone(),
                witness: AssertionWitness {
                    span: binding.span_id.clone(),
                    publication: (document.reference_basis() == ReferenceBasis::Published)
                        .then(|| stored_time(document.publication_time.as_ref()))
                        .flatten(),
                },
                basis: document.reference_basis(),
            }),
        },
        previous,
        graph,
        prior_nodes,
        prior_claims,
        annotations: Value::Array(super::super::graph_projection::worker_annotations(&body)),
        scope: json!({
            "generation_id": document.generation_id,
            "loupist_id": job.loupist_id,
            "world_record_id": job.world_record_id,
        }),
        document,
        binding,
        source_text,
    })
}

/// A stored node as Graphiti read it back from the index.
pub(crate) fn stored_node(node: &GraphNode, schema: &Schema, vector: Option<&Vec<f32>>) -> Node {
    let labels = if node.kind == "Entity" || !LABEL(&node.kind) {
        vec!["Entity".to_string()]
    } else {
        vec!["Entity".to_string(), node.kind.clone()]
    };
    let mut attributes: Vec<(String, Value)> = schema
        .entity_type(&node.kind)
        .map(|entity| {
            entity
                .fields
                .iter()
                .filter_map(|(name, _)| match node.properties.get(name) {
                    Some(Value::String(text)) => Some((name.clone(), Value::String(text.clone()))),
                    _ => None,
                })
                .collect()
        })
        .unwrap_or_default();
    for key in [
        "ticker",
        "tickers",
        "symbol",
        "symbols",
        "ticker_symbol",
        "exchange",
        "exchanges",
        "market",
        "isin",
        "figi",
        "lei",
        "cik",
        "corp_code",
        "dart_corp_code",
        "identifier",
        "identifiers",
    ] {
        if attributes.iter().any(|(name, _)| name == key) {
            continue;
        }
        if let Some(value) = node.properties.get(key) {
            if matches!(value, Value::String(_) | Value::Number(_) | Value::Array(_)) {
                attributes.push((key.to_string(), value.clone()));
            }
        }
    }
    let mut spellings = Vec::new();
    let mut keep_spelling = |spelling: &str| {
        let spelling = spelling.trim();
        if spelling.is_empty()
            || spelling == node.name
            || spellings.iter().any(|kept: &String| kept == spelling)
        {
            return;
        }
        spellings.push(spelling.to_string());
    };
    for alias in crate::knowledge::identity::spellings(node).skip(1) {
        keep_spelling(alias);
    }
    if let Some(original) = node.properties.get("original_name").and_then(Value::as_str) {
        keep_spelling(original);
    }
    Node {
        uuid: node.id.clone(),
        name: node.name.clone(),
        labels,
        summary: node.description.clone(),
        attributes,
        name_embedding: vector.cloned(),
        spellings,
    }
}

fn stored_witness(
    tx: &rusqlite::Transaction<'_>,
    owner: &str,
    span: &str,
) -> KnowledgeResult<Option<(String, AssertionWitness)>> {
    let visible = match super::super::source::require_any_visible_span(tx, owner, span) {
        Ok(visible) => visible,
        Err(KnowledgeError::Unauthorized(_) | KnowledgeError::NotFound) => return Ok(None),
        Err(error) => return Err(error),
    };
    let publication: Option<String> = tx.query_row(
        "SELECT publication_time_json FROM knowledge_source_captures WHERE record_id = ?1 AND capture_id = ?2",
        rusqlite::params![visible.record_id, visible.capture_id],
        |row| row.get(0),
    )?;
    let publication = publication
        .as_deref()
        .map(serde_json::from_str)
        .transpose()?;
    Ok(Some((
        visible.record_id,
        AssertionWitness {
            span: span.to_owned(),
            publication: stored_time(publication.as_ref()),
        },
    )))
}

fn stored_time(time: Option<&TimePoint>) -> Option<pipeline::Time> {
    time.filter(|time| time.precision != TimePrecision::Unknown)
        .cloned()
}

fn wire_time(time: Option<&TimePoint>) -> KnowledgeResult<Option<Value>> {
    match time {
        None => Ok(None),
        Some(time) => {
            let time = super::super::time::normalize_time_point(time)?;
            Ok(Some(json!({
                "precision": time.precision.as_str(),
                "value": time.value,
                "approximate": time.approximate,
            })))
        }
    }
}

fn run_pipeline(
    prepared: PhaseWork,
    config: BridgeConfig,
    requests: mpsc::Sender<(Value, oneshot::Sender<Answered>)>,
) -> Ran {
    let mut infer = |batch: Vec<Value>| -> Vec<Answered> {
        // Send every request before waiting on any reply.
        let waiting: Vec<_> = batch
            .into_iter()
            .map(|request| {
                let (reply, response) = oneshot::channel();
                requests
                    .blocking_send((request, reply))
                    .is_ok()
                    .then_some(response)
            })
            .collect();
        waiting
            .into_iter()
            .map(|response| {
                response
                    .and_then(|response| response.blocking_recv().ok())
                    .unwrap_or_else(|| Answered {
                        reply: not_sent(),
                        elapsed: Duration::ZERO,
                    })
            })
            .collect()
    };
    let mut bridge = Bridge::concurrent(config, &mut infer);
    let result = match prepared {
        PhaseWork::Map(map) => pipeline::extract_map(
            pipeline::MapInput {
                episode: &map.episode,
                previous: &map.previous,
                schema: &map.schema,
                instructions: &map.instructions,
            },
            &mut bridge,
        )
        .map(|output| PhaseResult::Map(map.digest, output)),
        PhaseWork::Reduce(prepared) => extract(&prepared, &mut bridge)
            .map(Box::new)
            .map(PhaseResult::Reduced),
    };
    Ran {
        result,
        uncertain: bridge.uncertain,
        paid: bridge.llm_calls > 0,
        stages: std::mem::take(&mut bridge.stages),
    }
}

fn extract(prepared: &Prepared, bridge: &mut Bridge<'_>) -> Result<Extracted, Stop> {
    bridge.index_model = prepared
        .text_index
        .as_ref()
        .map(|index| index.model.clone());
    let text = StoredClaimText::new(prepared.text_index.as_ref(), &prepared.graph.edges);
    // The whole Source is scanned once for this chunk's figures, however many facts it has.
    let source = prepared
        .source_text
        .as_deref()
        .map(crate::knowledge::numbers::FigurePassage::new);
    let input = pipeline::Input {
        episode: prepared.episode.clone(),
        previous: prepared.previous.clone(),
        schema: &prepared.schema,
        instructions: prepared.instructions.clone(),
        graph: prepared.graph.clone(),
        text: &text,
        source: source
            .as_ref()
            .map(|source| source as &dyn figure_check::Passage),
    };
    let output = match &prepared.document.map_cache {
        Some(cache) => pipeline::reduce_episode(input, &cache.mapped, bridge)?,
        None => pipeline::add_episode(input, bridge)?,
    };
    #[cfg(feature = "eval-harness")]
    let projection_started_us = publication_probe_enabled().then(publication_tick);
    let mut extracted = project_output(prepared, output, source.as_ref())?;
    #[cfg(feature = "eval-harness")]
    if let Some(started_us) = projection_started_us {
        append_stage_log(&[json!({
            "kind": "publication",
            "stage": "projection",
            "attempt": prepared.document.attempt_id,
            "episode": prepared.document.episode_key,
            "started_us": started_us,
            "finished_us": publication_tick(),
            "artifact_bytes": extracted.artifact.len(),
            "chunk_bytes": prepared.document.body.len(),
            "full_source_bytes": prepared.source_text.as_ref().map(String::len),
        })]);
    }
    if let Some((model, by_text)) = bridge.take_index_vectors() {
        // Only this Reduce's exact texts and their verified model can enter the index.
        extracted.vectors = PreparedVectors {
            model: Some(model),
            by_text,
        };
    }
    Ok(extracted)
}

fn project_output(
    prepared: &Prepared,
    mut output: pipeline::Output,
    source: Option<&crate::knowledge::numbers::FigurePassage<'_>>,
) -> Result<Extracted, Stop> {
    // A user spelling was searchable input. Promote it to a machine alias only if
    // this reading independently supplied that spelling.
    for node in &mut output.nodes {
        node.spellings.retain(|spelling| {
            !prepared.graph.separations.user_only(&node.uuid, spelling)
                || output
                    .resolutions
                    .iter()
                    .any(|r| r.survivor_uuid == node.uuid && r.mention.name == *spelling)
        });
    }
    let document = &prepared.document;
    let publication = wire_time(document.publication_time.as_ref())
        .map_err(|_| Stop::Rejected("publication time is invalid"))?
        .unwrap_or_else(|| json!({"precision": "unknown", "value": null, "approximate": false}));
    let effective = wire_time(document.effective_time.as_ref())
        .map_err(|_| Stop::Rejected("effective time is invalid"))?;
    let recorded_at_ms = recorded_now_ms();
    let binding = &prepared.binding;
    let projected = projection::project_extraction(
        &Context {
            source_role: if binding.binding_role == "analysis" {
                "analysis"
            } else {
                "source"
            },
            binding: Binding {
                span_id: &binding.span_id,
                binding_role: &binding.binding_role,
                attribution: &binding.attribution,
            },
            effective_time: effective.as_ref(),
            recorded_at_ms,
            prior_nodes: &prepared.prior_nodes,
            prior_claims: &prepared.prior_claims,
            episode_runtime: &prepared.episode.key,
        },
        &output.nodes,
        &output.edges,
    );
    let mut projected = projected;
    let mut figures = output.figures.clone();
    let chunk = crate::knowledge::numbers::FigurePassage::new(&prepared.episode.content);
    let mut passages: Vec<&dyn figure_check::Passage> = vec![&chunk];
    passages.extend(source.map(|s| s as &dyn figure_check::Passage));
    check_support(
        &mut projected.claims,
        &prepared.prior_claims,
        &binding.span_id,
        &passages,
        chunk_passage(document),
        &mut figures,
        &mut projected.asserted,
    );
    let resolutions = project_resolutions(prepared, output.resolutions, &projected);
    // _merge_graph: stored rows, then this episode's projection by id.
    let mut nodes: HashMap<String, Value> = prepared.prior_nodes.clone();
    for node in &projected.nodes {
        if let Some(id) = node["adapter_id"].as_str() {
            nodes.insert(id.to_string(), node.clone());
        }
    }
    let mut claims: HashMap<String, Value> = prepared.prior_claims.clone();
    for claim in &projected.claims {
        if let Some(id) = claim["adapter_id"].as_str() {
            claims.insert(id.to_string(), claim.clone());
        }
    }
    if nodes.len() > MAX_WORLD_NODES || claims.len() > MAX_WORLD_CLAIMS {
        return Err(Stop::Rejected("World export exceeds its bounds"));
    }
    let mut node_rows: Vec<Value> = nodes.into_values().collect();
    node_rows.sort_by(|left, right| {
        left["adapter_id"]
            .as_str()
            .cmp(&right["adapter_id"].as_str())
    });
    let mut claim_rows: Vec<Value> = claims.into_values().collect();
    claim_rows.sort_by(|left, right| {
        left["adapter_id"]
            .as_str()
            .cmp(&right["adapter_id"].as_str())
    });
    let episode = json!({
        "episode_key": document.episode_key,
        "name": document.name,
        "body": document.body,
        "source_label": if document.source_label.trim().is_empty() {
            "retained source"
        } else {
            document.source_label.as_str()
        },
        "reference_time": document.reference_time,
        "publication_time": publication,
        "effective_time": effective,
        "source_binding": wire_binding(binding),
        "created_at": text::isoformat(
            &text::instant(chrono::DateTime::from_timestamp_millis(recorded_at_ms)
                .unwrap_or_default()
                .fixed_offset())
        ),
    });
    let to_claim = |id: &str| projection::claim_id(&prepared.prior_claims, id);
    let mut temporal = WorldTemporal::default();
    for link in output.links {
        let mut ids = [to_claim(&link.left), to_claim(&link.right)];
        ids.sort();
        let [left, right] = ids;
        temporal.links.push(AssertionLink {
            left,
            right,
            same_assertion: link.same_assertion,
            selected_by: link.selected_by,
            same_assertion_by: link.same_assertion_by,
            reaffirmed_by: link.reaffirmed_by,
        });
    }
    temporal
        .links
        .sort_unstable_by(|a, b| (&a.left, &a.right).cmp(&(&b.left, &b.right)));
    for edge in prepared.graph.edges.iter().chain(&output.edges) {
        temporal
            .assertions
            .insert(to_claim(&edge.uuid), edge.assertions.clone());
    }
    let snapshot = json!({
        "annotations": prepared.annotations,
        "claims": claim_rows,
        "episodes": [episode],
        "format": "loupist.world_graph_snapshot",
        "format_version": 1,
        "nodes": node_rows,
        "scope": prepared.scope,
        "temporal": temporal,
    });
    let artifact = super::super::canonical::canonical_string(&snapshot);
    let digest = sha256(artifact.as_bytes());
    Ok(Extracted {
        reading: crate::knowledge::world_episodes::AcceptedReading {
            projected_at_ms: recorded_at_ms,
            claims: projected.asserted,
            inherited_figures: projected.inherited_figures,
        },
        resolutions,
        claims: projected.claims,
        artifact,
        digest,
        vectors: PreparedVectors::default(),
        resolution: output.resolution,
        dropped_attributes: output.dropped.attributes,
        dropped_edges: output.dropped.edges,
        figure_mismatch: figures.count,
        dropped_figures: figures
            .examples
            .into_iter()
            .map(|example| DroppedFigure {
                proposition: example.proposition,
                stated: example.stated,
                passage: chunk_passage(document),
            })
            .collect(),
    })
}

fn project_resolutions(
    prepared: &Prepared,
    resolutions: Vec<pipeline::Resolution>,
    projected: &projection::Projection,
) -> Vec<Resolved> {
    if resolutions.is_empty() {
        return Vec::new();
    }
    let [nodes, claims] = [&projected.nodes, &projected.claims].map(|rows| {
        rows.iter()
            .filter_map(|row| row["adapter_id"].as_str().map(|id| (id, row)))
            .collect::<HashMap<_, _>>()
    });
    let mut attributed_aliases = std::collections::HashSet::new();
    resolutions
        .into_iter()
        .filter_map(|resolution| {
            let prior_node = prepared.prior_nodes.get(&resolution.survivor_uuid);
            let survivor_node_id = prior_node
                .and_then(|node| node["adapter_id"].as_str())
                .map(str::to_owned)
                .unwrap_or_else(|| projection::adapter_id("nod_", &resolution.survivor_uuid));
            let node = nodes.get(survivor_node_id.as_str())?;
            let added_aliases = if resolution.origin == ResolutionOrigin::Resolver {
                projection::cap_aliases(std::slice::from_ref(&resolution.mention.name))
                    .into_iter()
                    .filter(|alias| {
                        let has_alias = |node: &Value| {
                            node["aliases"].as_array().is_some_and(|aliases| {
                                aliases
                                    .iter()
                                    .any(|stored| stored.as_str() == Some(alias.as_str()))
                            })
                        };
                        has_alias(node)
                            && !prior_node.is_some_and(has_alias)
                            && attributed_aliases.insert((survivor_node_id.clone(), alias.clone()))
                    })
                    .collect()
            } else {
                Vec::new()
            };
            let endpoints = resolution
                .claims
                .into_iter()
                .filter_map(|(runtime, position)| {
                    if prepared.prior_claims.contains_key(&runtime) {
                        return None;
                    }
                    let claim_id = projection::adapter_id("clm_", &runtime);
                    let claim = claims.get(claim_id.as_str())?;
                    let carried = if matches!(
                        prepared.binding.binding_role.as_str(),
                        "supports" | "extracted_from"
                    ) {
                        projected.asserted.contains(&claim_id)
                    } else {
                        claim["evidence"].as_array()?.iter().any(|evidence| {
                            evidence["span_id"].as_str() == Some(prepared.binding.span_id.as_str())
                        })
                    };
                    let endpoint = &claim["endpoints"][position];
                    if !carried || endpoint["node_id"].as_str() != Some(survivor_node_id.as_str()) {
                        return None;
                    }
                    Some(ClaimMove {
                        claim_id,
                        role: endpoint["role"].as_str()?.to_owned(),
                    })
                })
                .collect();
            Some(Resolved {
                origin: resolution.origin,
                mention: resolution.mention,
                survivor_node_id,
                added_aliases,
                endpoints,
            })
        })
        .collect()
}

/// The chunk of its Source a job extracts from, when the job records it.
fn chunk_passage(document: &JobDocument) -> Option<PassageRange> {
    Some(PassageRange {
        chunk_index: document.chunk_index?,
        char_start: document.char_start?,
        char_end: document.char_end?,
    })
}

/// Checks the figures of each claim this chunk newly supports against the
/// chunk, then the whole Source, and stores the verdict and the chunk's range
/// on that support. Support whose figure differs is left out, as extraction
/// leaves out such a fact; a claim it would have been the only support of keeps it.
fn check_support(
    claims: &mut [Value],
    prior: &HashMap<String, Value>,
    span: &str,
    passages: &[&dyn figure_check::Passage],
    passage: Option<PassageRange>,
    drops: &mut FigureDrops,
    asserted: &mut std::collections::BTreeSet<String>,
) {
    let known = |claim: &Value, item: &Value| {
        claim["adapter_id"]
            .as_str()
            .and_then(|id| prior.get(id))
            .and_then(|prior| prior["evidence"].as_array())
            .is_some_and(|evidence| {
                evidence
                    .iter()
                    .any(|old| old["span_id"] == item["span_id"] && old["role"] == item["role"])
            })
    };
    for claim in claims {
        let Some(evidence) = claim["evidence"].as_array() else {
            continue;
        };
        let added: Vec<usize> = evidence
            .iter()
            .enumerate()
            .filter(|(_, item)| item["span_id"] == span && !known(claim, item))
            .map(|(index, _)| index)
            .collect();
        let id = claim["adapter_id"].as_str().unwrap_or_default().to_owned();
        if added.is_empty() && !asserted.contains(&id) {
            continue;
        }
        let proposition = claim["proposition"].as_str().unwrap_or_default().to_owned();
        let check = figure_check::check_in(&proposition, passages);
        let evidence = claim["evidence"]
            .as_array_mut()
            .expect("evidence was an array");
        if check.verdict == FigureVerdict::Differs {
            if evidence.len() > added.len() {
                asserted.remove(&id);
                for index in added.into_iter().rev() {
                    evidence.remove(index);
                }
                drops.note(&proposition, &check);
            }
            continue;
        }
        let stored = check.verdict.stored();
        for index in added {
            let item = &mut evidence[index];
            if let Some(stored) = stored {
                item["figure_check"] = json!(stored.as_str());
            }
            if let Some(range) = passage {
                item["passage"] = json!({
                    "chunk_index": range.chunk_index,
                    "char_start": range.char_start,
                    "char_end": range.char_end,
                });
            }
        }
    }
}

fn wire_binding(binding: &StoredSourceBinding) -> Value {
    json!({
        "source_id": binding.source_id,
        "capture_id": binding.capture_id,
        "representation_id": binding.representation_id,
        "span_id": binding.span_id,
        "payload_digest": binding.payload_digest,
        "binding_role": binding.binding_role,
        "attribution": binding.attribution,
    })
}

/// The confirmed artifact must hold the exact frozen Source episode once.
fn artifact_has_bound_episode(document: &JobDocument, artifact: &str) -> bool {
    let Some(binding) = document.source_binding.as_ref() else {
        return false;
    };
    let Ok(snapshot) = serde_json::from_str::<Value>(artifact) else {
        return false;
    };
    if sha256(document.body.as_bytes()) != binding.payload_digest {
        return false;
    }
    let episodes = snapshot["episodes"].as_array().cloned().unwrap_or_default();
    let matching: Vec<&Value> = episodes
        .iter()
        .filter(|episode| episode["episode_key"].as_str() == Some(document.episode_key.as_str()))
        .collect();
    matching.len() == 1
        && matching[0]["body"].as_str() == Some(document.body.as_str())
        && matching[0]["source_binding"] == wire_binding(binding)
}

#[cfg(feature = "eval-harness")]
use crate::eval_harness::world::{publication_tick, writer_cost};

#[cfg(feature = "eval-harness")]
fn publication_probe_enabled() -> bool {
    std::env::var_os("LOUPIST_WORLD_STAGE_LOG").is_some()
}

/// The transaction's body interval and its acknowledged commit. Record only
/// after the transaction has released its connection.
#[cfg(feature = "eval-harness")]
#[derive(serde::Serialize, Default)]
struct WriterProbe {
    requested_us: Option<u64>,
    entered_us: Option<u64>,
    publish_started_us: Option<u64>,
    publish_finished_us: Option<u64>,
    empty_successors_finished_us: Option<u64>,
    body_finished_us: Option<u64>,
    index_reused_texts: Option<usize>,
    index_embedded_texts: Option<usize>,
}

#[cfg(feature = "eval-harness")]
impl WriterProbe {
    fn start() -> Self {
        Self {
            requested_us: publication_probe_enabled().then(publication_tick),
            ..Self::default()
        }
    }

    fn mark(&mut self, field: impl FnOnce(&mut Self) -> &mut Option<u64>) {
        if self.requested_us.is_some() {
            *field(self) = Some(publication_tick());
        }
    }

    fn record(
        self,
        job: &GraphJobView,
        artifact_bytes: usize,
        result: &KnowledgeResult<GraphJobView>,
        costs: Option<writer_cost::Timings>,
    ) {
        if self.requested_us.is_none() {
            return;
        }
        append_stage_log(&[json!({
            "kind": "publication",
            "stage": "writer",
            "job": job.job_id,
            "attempt": job.document.attempt_id,
            "episode": job.document.episode_key,
            "times": self,
            "stage_costs": costs,
            "committed_us": result.is_ok().then(publication_tick),
            "status": result.as_ref().map(|view| view.status.as_str()).unwrap_or("failed"),
            "artifact_bytes": artifact_bytes,
        })]);
    }
}

/// Per-call stage names for evaluation (no prompt or provider text).
fn write_stage_log(
    job_id: &str,
    stages: &[StageRecord],
    elapsed: Duration,
    result: &Result<PhaseResult, Stop>,
) {
    #[cfg(any(debug_assertions, feature = "eval-harness"))]
    {
        let mut records: Vec<Value> = stages
            .iter()
            .map(|stage| {
                let mut record = json!({
                    "job": job_id,
                    "kind": stage.kind,
                    "stage": stage.stage,
                    "ms": stage.ms,
                    "usage": stage.usage,
                });
                if stage.kind == "embedding" {
                    record["texts"] = json!(stage.texts);
                }
                if stage.timed_out {
                    record["outcome"] = json!("timed_out");
                }
                record
            })
            .collect();
        let mut done = json!({
            "job": job_id,
            "kind": "episode",
            "stage": if result.is_ok() { "done" } else { "failed" },
            "ms": elapsed.as_millis() as u64,
            "engine": "rust",
        });
        if let Ok(PhaseResult::Reduced(extracted)) = result {
            done["claims"] = json!(extracted.claims.len());
        }
        records.push(done);
        append_stage_log(&records);
    }
    #[cfg(not(any(debug_assertions, feature = "eval-harness")))]
    {
        let _ = (job_id, stages, elapsed, result);
    }
}

/// What became of a chunk whose call timed out: its index and character
/// range, the table rows and columns it held, the attempt's time, and whether
/// it was split (with the halves' ranges) or left out.
fn write_timeout_log(
    job_id: &str,
    document: &JobDocument,
    settled: &graph_jobs::TimedOutChunk,
    elapsed: Duration,
) {
    #[cfg(any(debug_assertions, feature = "eval-harness"))]
    {
        let split = &settled.split;
        let mut record = json!({
            "job": job_id,
            "kind": "chunk",
            "stage": "timed_out",
            "outcome": if split.halves.is_some() { "split" } else { "left_out" },
            "chunk": document.chunk_index,
            "chars": [document.char_start, document.char_end],
            "rows": split.rows,
            "columns": split.columns,
            "ms": elapsed.as_millis() as u64,
        });
        if let Some(halves) = &split.halves {
            record["halves"] = json!(halves
                .iter()
                .map(|half| [half.chars.start, half.chars.end])
                .collect::<Vec<_>>());
        }
        append_stage_log(&[record]);
    }
    #[cfg(not(any(debug_assertions, feature = "eval-harness")))]
    {
        let _ = (job_id, document, settled, elapsed);
    }
}

/// Append records to the evaluation stage log `LOUPIST_WORLD_STAGE_LOG`,
/// one JSON object a line.
#[cfg(any(debug_assertions, feature = "eval-harness"))]
fn append_stage_log(records: &[Value]) {
    use std::io::Write;
    let Some(path) = std::env::var_os("LOUPIST_WORLD_STAGE_LOG") else {
        return;
    };
    let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    else {
        return;
    };
    // One write a line, so lines of jobs running together never interleave.
    for record in records {
        let _ = file.write_all(format!("{record}\n").as_bytes());
    }
}

/// When an extraction is recorded: now, or an evaluation's installed clock,
/// so a fixture can record a publication on the day it states.
fn recorded_now_ms() -> i64 {
    #[cfg(feature = "eval-harness")]
    if let Some(now) = crate::eval_harness::clock::local_now() {
        return now.timestamp_millis();
    }
    chrono::Utc::now().timestamp_millis()
}

#[cfg(test)]
impl KnowledgeStore {
    /// A real extraction and publication with a scripted bridge and in-memory candidate vectors.
    pub(in crate::knowledge) fn scripted_identity_publication(
        &self,
        settings: &mut GraphProcessingSettings,
        job: &GraphJobView,
        reasserted_id: &str,
        same_chunk: bool,
        at_ms: i64,
    ) -> KnowledgeResult<GraphJobView> {
        use crate::knowledge::graph_projection::{worker_claim, worker_node};
        let body = self.read(|read| load_body(read.tx, &job.world_revision_id, Tier::Live))?;
        let old = body
            .claims
            .iter()
            .find(|claim| claim.id == reasserted_id)
            .unwrap();
        let target = body
            .nodes
            .iter()
            .find(|node| node.id == old.endpoints[1].node_id)
            .unwrap();
        let aliases = "Redwood Automotive";
        let novel_fact = "Redwood Automotive inspects Tailspin Works.";
        let mut mentions = vec![
            json!({"name": aliases, "entity_type_id": 0}),
            json!({"name": target.name, "entity_type_id": 0}),
        ];
        if same_chunk {
            mentions.insert(
                1,
                json!({"name": "Redwood Automotive Corporation", "entity_type_id": 0}),
            );
        }
        let mut infer = |request: Value| {
            let body = if request["kind"] == "embedding" {
                let vectors: Vec<_> = request["inputs"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|input| {
                        if input == target.name.as_str() {
                            [0.0, 1.0]
                        } else {
                            [1.0, 0.0]
                        }
                    })
                    .collect();
                json!({"status": "ok", "vectors": vectors})
            } else {
                let reply = match request["stage"].as_str().unwrap() {
                    "extract_nodes" => json!({"extracted_entities": mentions}),
                    "dedupe_nodes" => json!({"entity_resolutions": [
                        {"id": 0, "name": aliases, "duplicate_candidate_id": 0},
                        {"id": 1, "name": target.name, "duplicate_candidate_id": 1}
                    ]}),
                    "extract_edges" => json!({"edges": [
                        {"source_entity_name": aliases, "target_entity_name": target.name,
                         "relation_type": old.relation, "fact": old.proposition},
                        {"source_entity_name": aliases, "target_entity_name": target.name,
                         "relation_type": "INSPECTS", "fact": novel_fact}
                    ]}),
                    "resolve_edges" => json!({"duplicate_facts": [], "contradicted_facts": []}),
                    stage => panic!("unexpected stage {stage}"),
                };
                json!({"status": "ok", "json_object": reply})
            };
            InferenceReply {
                disposition: InferenceDisposition::Completed,
                body,
            }
        };
        let schema = Schema {
            entity_types: vec![],
            edge_types: vec![],
            edge_map: vec![],
        };
        let vector = vec![1.0, 0.0];
        let target_vector = vec![0.0, 1.0];
        let binding = job.document.source_binding.clone().unwrap();
        let prepared = Prepared {
            text_index: None,
            hints: Hints::from_value(&json!({})),
            graph: Graph {
                separations: Default::default(),
                nodes: body
                    .nodes
                    .iter()
                    .map(|node| {
                        let embedding = if node.id == target.id {
                            Some(&target_vector)
                        } else {
                            (node.id == old.endpoints[0].node_id).then_some(&vector)
                        };
                        stored_node(node, &schema, embedding)
                    })
                    .collect(),
                edges: vec![Edge {
                    uuid: old.id.clone(),
                    source: old.endpoints[0].node_id.clone(),
                    target: target.id.clone(),
                    name: old.relation.clone(),
                    fact: old.proposition.clone(),
                    episodes: Vec::new(),
                    valid_at: None,
                    invalid_at: None,
                    expired_at: None,
                    fact_embedding: Some(vector.clone()),
                    assertions: AssertionSources::default(),
                    ending: None,
                    conflicts: Vec::new(),
                    figure: None,
                }],
                links: Vec::new(),
            },
            schema,
            instructions: String::new(),
            episode: Episode {
                key: job.document.episode_key.clone(),
                content: job.document.body.clone(),
                valid_at: TimePoint::from_unix_ms(at_ms),
                source: Some(pipeline::EpisodeSource {
                    source_id: binding.source_id.clone(),
                    witness: AssertionWitness {
                        span: binding.span_id.clone(),
                        publication: job.document.publication_time.clone(),
                    },
                    basis: job.document.reference_basis(),
                }),
            },
            previous: Vec::new(),
            prior_nodes: body
                .nodes
                .iter()
                .map(|node| Ok((node.id.clone(), worker_node(node)?)))
                .collect::<KnowledgeResult<_>>()?,
            prior_claims: body
                .claims
                .iter()
                .map(|claim| Ok((claim.id.clone(), worker_claim(claim)?)))
                .collect::<KnowledgeResult<_>>()?,
            annotations: json!([]),
            scope: json!({}),
            document: job.document.clone(),
            binding,
            source_text: None,
        };
        let mut bridge = Bridge::new(
            BridgeConfig {
                scope: json!({}),
                operation_id: job.job_id.clone(),
                profile: "fixture".into(),
                fast_profile: String::new(),
                timeout_ms: 10_000,
                max_llm_calls: 16,
                max_embedding_calls: 16,
            },
            &mut infer,
        );
        let result = extract(&prepared, &mut bridge).unwrap();
        assert_eq!(result.resolutions.len(), 1 + usize::from(same_chunk));
        assert!(
            result.reading.claims.contains(reasserted_id),
            "the old claim was reasserted"
        );
        for resolution in &result.resolutions {
            assert_eq!(resolution.endpoints.len(), 1);
            assert!(resolution
                .endpoints
                .iter()
                .all(|endpoint| endpoint.claim_id != reasserted_id));
        }
        let attempt = self
            .graph_mark_running(settings, &job.job_id, at_ms)?
            .document
            .attempt_id
            .expect("scripted attempt started");
        self.graph_note_inference(&job.job_id, &attempt)?;
        self.transact(|write| {
            graph_jobs::publish_host_extraction_with_resolutions(
                write,
                settings,
                &job.job_id,
                &attempt,
                &result.artifact,
                &result.digest,
                at_ms,
                false,
                &[],
                result.reading,
                result.resolutions,
            )
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn a_queued_call_gets_its_full_timeout_after_the_permit() {
        let slots = Arc::new(Semaphore::new(0));
        let call = inference_timeout(Duration::from_secs(1), async {
            tokio::time::sleep(Duration::from_millis(900)).await;
            InferenceReply {
                disposition: InferenceDisposition::Completed,
                body: json!({}),
            }
        });
        let future = call_after_permit(Some(slots.clone()), true, call);
        tokio::pin!(future);
        tokio::select! {
            _ = &mut future => panic!("the call cannot start without a slot"),
            _ = tokio::time::sleep(Duration::from_secs(10)) => {}
        }
        slots.add_permits(1);
        assert_eq!(future.await.disposition, InferenceDisposition::Completed);
    }

    #[tokio::test(start_paused = true)]
    async fn a_started_call_still_times_out_and_a_closed_queue_sends_nothing() {
        let reply = call_after_permit(
            Some(Arc::new(Semaphore::new(1))),
            true,
            inference_timeout(Duration::from_secs(1), std::future::pending()),
        )
        .await;
        assert_eq!(reply.disposition, InferenceDisposition::Uncertain);
        assert_eq!(reply.body["status"], "timed_out");
        let slots = Arc::new(Semaphore::new(0));
        slots.close();
        let reply = call_after_permit(Some(slots), true, async {
            panic!("a closed queue cannot poll the provider")
        })
        .await;
        assert_eq!(reply.disposition, InferenceDisposition::NotSent);
    }

    const SOURCE: &str = "한빛소재의 2025년 매출액은 1,234억 원이고 영업이익은 98억 원이다.";

    fn edge(fact: &str) -> Edge {
        Edge {
            uuid: fact.into(),
            source: "hanbit".into(),
            target: "hanbit".into(),
            name: "REPORTS".into(),
            fact: fact.into(),
            episodes: vec!["ep_current".into()],
            valid_at: None,
            invalid_at: None,
            expired_at: None,
            fact_embedding: None,
            assertions: AssertionSources::default(),
            ending: None,
            conflicts: Vec::new(),
            figure: None,
        }
    }

    #[test]
    fn extraction_leaves_out_nine_differing_facts_and_keeps_eight_examples() {
        let mut facts: Vec<String> = [-3, -2, -1, 1, 2, 3, 4, 5, 6]
            .iter()
            .map(|power: &i32| {
                format!(
                    "Revenue was KRW {} won.",
                    1_234u64 * 10u64.pow((8 + power) as u32)
                )
            })
            .collect();
        facts.push("Revenue was KRW 123.4 billion.".into());
        facts.push("The operating margin was 7.9%.".into());
        let edges: Vec<Edge> = facts.iter().map(|fact| edge(fact)).collect();
        let mut extracted: Vec<usize> = (0..edges.len()).collect();
        let drops = pipeline::drop_mismatched_figures(
            &edges,
            &mut extracted,
            &[&crate::knowledge::numbers::FigurePassage::new(SOURCE)
                as &dyn figure_check::Passage],
        );
        assert_eq!(extracted, vec![9, 10]);
        assert_eq!(drops.count, 9);
        assert_eq!(drops.examples.len(), pipeline::FIGURE_EXAMPLES);
        assert_eq!(drops.examples[0].proposition, facts[0]);
        assert_eq!(drops.examples[0].stated, "123400000 won");
    }

    fn claim(id: &str, proposition: &str, spans: &[&str]) -> Value {
        json!({
            "adapter_id": id,
            "proposition": proposition,
            "evidence": spans.iter().map(|span| json!({
                "span_id": span, "role": "supports", "attribution": "publisher"
            })).collect::<Vec<_>>(),
        })
    }

    #[test]
    fn repeated_chunk_checks_its_own_assertion_even_with_an_existing_binding() {
        let mut claims = vec![
            claim("same", "Revenue was KRW 123.4 billion.", &["span"]),
            claim("different", "Revenue was KRW 12.34 billion.", &["span"]),
        ];
        let prior: HashMap<_, _> = claims
            .iter()
            .map(|c| (c["adapter_id"].as_str().unwrap().to_owned(), c.clone()))
            .collect();
        let before = claims.clone();
        let mut accepted = ["same", "different"].map(str::to_owned).into();
        check_support(
            &mut claims,
            &prior,
            "span",
            &[&crate::knowledge::numbers::FigurePassage::new(SOURCE)],
            Some(PassageRange {
                chunk_index: 2,
                char_start: 100,
                char_end: 150,
            }),
            &mut FigureDrops::default(),
            &mut accepted,
        );
        assert_eq!(accepted, ["same".to_owned()].into());
        assert_eq!(claims, before);
    }

    #[test]
    fn new_support_stores_its_verdict_and_chunk_and_differing_support_is_not_added() {
        let prior = HashMap::from([
            (
                "clm_kept".to_string(),
                claim("clm_kept", "Revenue was KRW 12.34 billion.", &["spn_old"]),
            ),
            (
                "clm_margin".to_string(),
                claim("clm_margin", "The margin was 7.9%.", &["spn_old"]),
            ),
        ]);
        let mut claims = vec![
            // Resolution matched this chunk's fact with a claim whose figure differs.
            claim(
                "clm_kept",
                "Revenue was KRW 12.34 billion.",
                &["spn_old", "spn_new"],
            ),
            claim(
                "clm_margin",
                "The margin was 7.9%.",
                &["spn_old", "spn_new"],
            ),
            claim("clm_new", "Revenue was KRW 123.4 billion.", &["spn_new"]),
            claim(
                "clm_plain",
                "Hanbit Materials supplies Northwind Rail.",
                &["spn_new"],
            ),
        ];
        let range = PassageRange {
            chunk_index: 1,
            char_start: 120,
            char_end: 160,
        };
        let mut drops = FigureDrops::default();
        let mut accepted = claims
            .iter()
            .map(|claim| claim["adapter_id"].as_str().unwrap().to_owned())
            .collect();
        check_support(
            &mut claims,
            &prior,
            "spn_new",
            &[&crate::knowledge::numbers::FigurePassage::new(SOURCE)
                as &dyn figure_check::Passage],
            Some(range),
            &mut drops,
            &mut accepted,
        );
        assert_eq!(
            accepted,
            ["clm_margin", "clm_new", "clm_plain"]
                .map(str::to_owned)
                .into()
        );
        assert_eq!(drops.count, 1);
        assert_eq!(claims[0]["evidence"], prior["clm_kept"]["evidence"]);
        let passage = json!({"chunk_index": 1, "char_start": 120, "char_end": 160});
        assert_eq!(claims[1]["evidence"][0].get("figure_check"), None);
        assert_eq!(claims[1]["evidence"][1]["figure_check"], "not_found");
        assert_eq!(claims[2]["evidence"][0]["figure_check"], "matched");
        assert_eq!(claims[2]["evidence"][0]["passage"], passage);
        // No figure: nothing checked, the range is still known.
        assert_eq!(claims[3]["evidence"][0].get("figure_check"), None);
        assert_eq!(claims[3]["evidence"][0]["passage"], passage);
        // The stored claim keeps both fields through a later job's round trip.
        let stored = super::super::super::worker::adapt_worker_claim(&json!({
            "adapter_id": "clm_new", "proposition": "Revenue was KRW 123.4 billion.",
            "attribution": "publisher", "relation": "REPORTS",
            "endpoints": [{"node_id": "nod_a", "role": "source"}, {"node_id": "nod_a", "role": "target"}],
            "evidence": claims[2]["evidence"], "status": "active", "qualifiers": [],
        }))
        .unwrap();
        assert_eq!(
            stored.evidence[0].figure_check,
            Some(super::super::super::EvidenceFigure::Matched)
        );
        assert_eq!(stored.evidence[0].passage, Some(range));
        let again = super::super::super::graph_projection::worker_claim(&stored).unwrap();
        assert_eq!(again["evidence"], claims[2]["evidence"]);
    }
}
