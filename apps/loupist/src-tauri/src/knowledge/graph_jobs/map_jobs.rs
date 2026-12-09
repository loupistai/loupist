//! A lane holds one ordered head and at most three paid Maps. Outbox balances are
//! moved inside the same allowance admission transaction that creates the claims.

use super::*;
use crate::knowledge::world_extract::{self, hints::FollowedInstrument};
use crate::scheduled_tasks::allowance::{self, Admission};
use std::collections::{HashMap, HashSet};

const MAX_MAPS: usize = 3;
const MAP_CALLS: u32 = 2;

pub(super) fn same_chain(a: &GraphJobView, b: &GraphJobView) -> bool {
    a.loupist_id == b.loupist_id
        && a.world_record_id == b.world_record_id
        && a.document.chain_generation() == b.document.chain_generation()
        && a.document
            .source_binding
            .as_ref()
            .zip(b.document.source_binding.as_ref())
            .is_some_and(|(a, b)| {
                a.source_record_id == b.source_record_id
                    && a.source_revision_id == b.source_revision_id
                    && a.span_id == b.span_id
            })
}

pub(in crate::knowledge) fn predecessor(
    tx: &Transaction<'_>,
    job: &GraphJobView,
) -> KnowledgeResult<Option<GraphJobView>> {
    let Some(key) = &job.document.previous_episode_key else {
        return Ok(None);
    };
    let mut stmt = tx.prepare_cached(
        "SELECT job_id, loupist_id, world_record_id, world_revision_id,
        status, payload_json, payload_digest, created_at_ms FROM knowledge_graph_outbox
        WHERE loupist_id=?1 AND world_record_id=?2 AND json_valid(payload_json)
        AND json_extract(payload_json,'$.episodeKey')=?3 ORDER BY created_at_ms DESC,job_id",
    )?;
    for found in stmt.query_map(
        params![job.loupist_id, job.world_record_id, key],
        row_to_job,
    )? {
        let found = found?;
        if same_chain(job, &found) {
            return Ok(Some(found));
        }
    }
    Ok(None)
}

#[derive(Clone, Copy)]
enum MapAncestry {
    Blocked,
    Unrelated,
    Head,
}

/// A single claim only changes ancestor status from queued to running (both
/// traversable) and debits the head. Episode keys and links stay fixed in this
/// write transaction. Cache the links and ancestry, and reload the head's grant
/// before each transfer.
#[derive(Default)]
struct ClaimAncestry {
    episodes: Option<HashMap<Vec<u8>, Vec<i64>>>,
    outcomes: HashMap<String, MapAncestry>,
}

impl ClaimAncestry {
    fn previous(
        &mut self,
        tx: &Transaction<'_>,
        job: &GraphJobView,
    ) -> KnowledgeResult<Option<GraphJobView>> {
        let Some(key) = &job.document.previous_episode_key else {
            return Ok(None);
        };
        if self.episodes.is_none() {
            // Use SQLite's key extraction, then decode only rows with a looked-up
            // key, in the same order as predecessor(). A damaged matching row
            // still raises the same decoding error, even if its binding differs.
            let mut stmt = tx.prepare_cached(
                "SELECT rowid, CAST(episode_key AS BLOB) FROM (
                    SELECT rowid, job_id, created_at_ms, CASE WHEN json_valid(payload_json)
                        THEN json_extract(payload_json,'$.episodeKey') END AS episode_key
                    FROM knowledge_graph_outbox WHERE loupist_id=?1 AND world_record_id=?2
                ) WHERE typeof(episode_key)='text'
                ORDER BY created_at_ms DESC,job_id",
            )?;
            let mut rows = stmt.query(params![job.loupist_id, job.world_record_id])?;
            let mut episodes = HashMap::<Vec<u8>, Vec<i64>>::new();
            while let Some(row) = rows.next()? {
                episodes.entry(row.get(1)?).or_default().push(row.get(0)?);
            }
            self.episodes = Some(episodes);
        }
        if let Some(ids) = self
            .episodes
            .as_ref()
            .and_then(|episodes| episodes.get(key.as_bytes()))
        {
            let mut stmt = tx.prepare_cached(
                "SELECT job_id, loupist_id, world_record_id, world_revision_id,
                status, payload_json, payload_digest, created_at_ms FROM knowledge_graph_outbox
                WHERE rowid=?1",
            )?;
            for id in ids {
                let previous = stmt.query_row([id], row_to_job)?;
                if same_chain(job, &previous) {
                    return Ok(Some(previous));
                }
            }
        }
        Ok(None)
    }

    fn resolve(
        &mut self,
        tx: &Transaction<'_>,
        head_id: &str,
        job: &GraphJobView,
    ) -> KnowledgeResult<MapAncestry> {
        let Some(mut previous) = self.previous(tx, job)? else {
            return Ok(if job.document.previous_episode_key.is_some() {
                MapAncestry::Blocked
            } else {
                MapAncestry::Unrelated
            });
        };
        let mut seen = HashSet::new();
        let outcome = loop {
            if let Some(&outcome) = self.outcomes.get(&previous.job_id) {
                break outcome;
            }
            if !seen.insert(previous.job_id.clone())
                || !matches!(
                    previous.status.as_str(),
                    JOB_RUNNING | JOB_COMPLETED | JOB_QUEUED | JOB_RECONCILED
                )
            {
                break MapAncestry::Blocked;
            }
            if previous.job_id == head_id {
                break MapAncestry::Head;
            }
            let Some(next) = self.previous(tx, &previous)? else {
                break MapAncestry::Unrelated;
            };
            previous = next;
        };
        self.outcomes
            .extend(seen.into_iter().map(|id| (id, outcome)));
        Ok(outcome)
    }
}

/// Pass 1 rebased queued tails without recording the original generation. On
/// opening such a folder, recover the chain only when an actual completed
/// reindex postdates the row and its exact bound predecessor links reach one root.
pub(super) fn recover_legacy_chains(tx: &Transaction<'_>, schema: &str) -> KnowledgeResult<()> {
    tx.execute(&format!(
        "WITH RECURSIVE rebuilds AS MATERIALIZED (
           SELECT loupist_id, world_record_id, json_extract(payload_json,'$.generationId') AS gen, max(rowid) AS cutoff
           FROM {schema}.knowledge_graph_outbox WHERE status='completed' AND json_valid(payload_json)
             AND json_extract(payload_json,'$.episodeKind')='world_recovery'
           GROUP BY loupist_id, world_record_id, gen
         ), ancestors(seed, id, owner, world, source, revision, span, prev, gen, cutoff) AS (
           SELECT q.job_id,q.job_id,q.loupist_id,q.world_record_id,
                  json_extract(q.payload_json,'$.sourceBinding.sourceRecordId'),
                  json_extract(q.payload_json,'$.sourceBinding.sourceRevisionId'),
                  json_extract(q.payload_json,'$.sourceBinding.spanId'),
                  json_extract(q.payload_json,'$.previousEpisodeKey'), r.gen, r.cutoff
           FROM {schema}.knowledge_graph_outbox q JOIN rebuilds r
             ON q.loupist_id=r.loupist_id AND q.world_record_id=r.world_record_id AND q.rowid<r.cutoff
           WHERE q.status IN ('queued','paused_budget','running') AND json_valid(q.payload_json)
             AND json_extract(q.payload_json,'$.generationId')=r.gen
             AND json_extract(q.payload_json,'$.previousEpisodeKey') IS NOT NULL
             AND json_extract(q.payload_json,'$.chainGenerationId') IS NULL
           UNION
           SELECT a.seed,p.job_id,a.owner,a.world,a.source,a.revision,a.span,
                  json_extract(p.payload_json,'$.previousEpisodeKey'),
                  coalesce(json_extract(p.payload_json,'$.chainGenerationId'),json_extract(p.payload_json,'$.generationId')),
                  a.cutoff
           FROM ancestors a JOIN {schema}.knowledge_graph_outbox p ON p.loupist_id=a.owner
             AND p.world_record_id=a.world AND p.rowid<a.cutoff AND json_valid(p.payload_json)
             AND json_extract(p.payload_json,'$.sourceBinding.sourceRecordId')=a.source
             AND json_extract(p.payload_json,'$.sourceBinding.sourceRevisionId')=a.revision
             AND json_extract(p.payload_json,'$.sourceBinding.spanId')=a.span
             AND json_extract(p.payload_json,'$.episodeKey')=a.prev
         ), roots AS (
           SELECT seed, min(gen) AS origin FROM ancestors WHERE prev IS NULL
           GROUP BY seed HAVING count(DISTINCT id)=1
         ), members AS (
           SELECT a.id, min(r.origin) AS origin FROM ancestors a JOIN roots r ON r.seed=a.seed
           GROUP BY a.id HAVING count(DISTINCT r.origin)=1
         )
         UPDATE {schema}.knowledge_graph_outbox AS job
         SET payload_json=json_set(job.payload_json,'$.chainGenerationId',members.origin)
         FROM members WHERE job.job_id=members.id AND json_extract(job.payload_json,'$.chainGenerationId') IS NULL
           AND EXISTS (SELECT 1 FROM rebuilds r WHERE r.loupist_id=job.loupist_id
             AND r.world_record_id=job.world_record_id AND r.gen=json_extract(job.payload_json,'$.generationId')
             AND job.rowid<r.cutoff)"
    ), [])?;
    Ok(())
}

/// A cached Reduce never consumes a Map slot.
pub(super) fn map_slot_available(tx: &Transaction<'_>, owner: &str) -> KnowledgeResult<bool> {
    Ok(active_maps(tx, owner)? < MAX_MAPS)
}

fn active_maps(tx: &Transaction<'_>, owner: &str) -> KnowledgeResult<usize> {
    Ok(tx.query_row(
        "SELECT count(*) FROM knowledge_graph_outbox WHERE loupist_id=?1 AND status='running' AND json_valid(payload_json)
        AND json_extract(payload_json,'$.phase')='map'",
        [owner],
        |r| r.get::<_, u32>(0).map(|count| count as usize),
    )?)
}

fn latest(
    tx: &Transaction<'_>,
    job: &GraphJobView,
    fallback: &GraphProcessingSettings,
) -> KnowledgeResult<GraphProcessingSettings> {
    Ok(saved_settings(tx, &job.loupist_id)?.unwrap_or_else(|| fallback.clone()))
}

fn set_phase(tx: &Transaction<'_>, mut job: GraphJobView) -> KnowledgeResult<GraphJobView> {
    if job.document.episode_kind == EPISODE_SPAN {
        job.document.phase = Some(if job.document.map_cache.is_some() {
            AttemptPhase::Reduce
        } else {
            AttemptPhase::Map
        });
        write_status(tx, &job.job_id, JOB_RUNNING, JOB_RUNNING, &job.document)?;
    }
    Ok(job)
}

pub(in crate::knowledge) fn claim_lane_head(
    store: &KnowledgeStore,
    settings: &GraphProcessingSettings,
    job_id: &str,
    at: i64,
    followed: &[FollowedInstrument],
) -> KnowledgeResult<GraphJobClaim> {
    let limits = allowance_limits(&store.connection);
    let admission = Admission::prepare(&store.connection, store.loupist_id.as_deref())
        .map_err(|_| KnowledgeError::Invalid("could not read the daily allowance"))?;
    store.transact(|write| {
        let tx = write.tx;
        let mut job = load_job(tx, job_id)?;
        if job.status != JOB_QUEUED {
            return Ok(GraphJobClaim::Existing(job));
        }
        let current = latest(tx, &job, settings)?;
        if !ready_to_run(&current, &job)
            || super::super::graph_inference::controls_changed(&current, settings)
        {
            return Ok(GraphJobClaim::Existing(job));
        }
        if let Some(cache) = &job.document.map_cache {
            if world_extract::map_inputs(write, &current, &job, followed)?.digest
                != cache.input_digest
            {
                job.document.map_cache = None;
                write_status(tx, job_id, JOB_QUEUED, JOB_QUEUED, &job.document)?;
            }
        }
        let state = admission
            .state(Some(tx), limits, at)
            .map_err(|_| KnowledgeError::Invalid("could not read the daily allowance"))?;
        match claim_running_for(tx, &current, job_id, at, Some(&state), true)? {
            GraphJobClaim::Acquired(job) => set_phase(tx, job).map(GraphJobClaim::Acquired),
            other => Ok(other),
        }
    })
}

/// Each speculative shard receives its own explicit advance. Only ancestors of
/// this exact Source span can fund it, and the ordered head keeps its floor.
pub(in crate::knowledge) fn claim_speculative_maps(
    store: &KnowledgeStore,
    settings: &GraphProcessingSettings,
    head: &GraphJobView,
    at: i64,
) -> KnowledgeResult<Vec<GraphJobView>> {
    if head.document.episode_kind != EPISODE_SPAN {
        return Ok(Vec::new());
    }
    let allowance = Admission::prepare(&store.connection, store.loupist_id.as_deref())
        .map_err(|_| KnowledgeError::Invalid("could not read the daily allowance"))?;
    let limits = allowance_limits(&store.connection);
    store.transact(|write| claim_maps_in(write.tx, &allowance, limits, settings, head, at))
}

fn claim_maps_in(
    tx: &Transaction<'_>,
    allowance: &Admission<'_>,
    limits: allowance::Limits,
    settings: &GraphProcessingSettings,
    head: &GraphJobView,
    at: i64,
) -> KnowledgeResult<Vec<GraphJobView>> {
    let active = active_attempt(
        tx,
        &head.job_id,
        head.document.attempt_id.as_deref().unwrap_or_default(),
    )?;
    let current = latest(tx, &active, settings)?;
    if !ready_to_run(&current, &active)
        || super::super::graph_inference::controls_changed(&current, settings)
    {
        return Ok(Vec::new());
    }
    let max = MAX_MAPS.saturating_sub(active_maps(tx, &head.loupist_id)?);
    if max == 0 {
        return Ok(Vec::new());
    }
    let mut queued = list_jobs_with_status(tx, &head.loupist_id, JOB_QUEUED)?;
    if queued.iter().any(|j| {
        matches!(
            j.document.episode_kind.as_str(),
            EPISODE_SEALED | EPISODE_RECOVERY
        )
    }) {
        return Ok(Vec::new());
    }
    queued.retain(|j| {
        j.world_record_id == head.world_record_id
            && j.document.episode_kind == EPISODE_SPAN
            && j.document.map_cache.is_none()
            && j.document.daily_retry_min_calls.is_none()
            && j.document.host_interruptions == 0
            && j.document.interrupted_attempts == 0
            && j.document.unsent_attempts == 0
            && !j.document.inference_attempted
            && !j.document.mutation_sent
            && !j.document.usage_uncertain
            && j.document.generation_id == head.document.generation_id
    });
    queued.sort_by_key(|j| (claim_class(&j.document), j.created_at_ms, j.job_id.clone()));
    let mut maps = Vec::new();
    let mut ancestry = ClaimAncestry::default();
    for mut job in queued {
        if maps.len() >= max {
            break;
        }
        let borrow = job.document.extraction.max_llm_calls == 0
            && job.document.map_funding != Some(MapFunding::Independent);
        let donor = match ancestry.resolve(tx, &head.job_id, &job)? {
            MapAncestry::Blocked => continue,
            MapAncestry::Head if borrow => Some(load_job(tx, &head.job_id)?),
            MapAncestry::Head | MapAncestry::Unrelated => None,
        };
        let transfer = donor
            .as_ref()
            .filter(|_| borrow)
            .is_some_and(|d| d.document.extraction.max_llm_calls >= MIN_EPISODE_CALLS + MAP_CALLS);
        if borrow && !transfer {
            continue;
        }
        let grant = if borrow {
            MAP_CALLS
        } else {
            job.document.extraction.max_llm_calls.min(MAP_CALLS)
        };
        if grant == 0 || job.document.extraction.max_embedding_calls == 0 {
            continue;
        }
        let state = allowance
            .state(Some(tx), limits, at)
            .map_err(|_| KnowledgeError::Invalid("could not read the daily allowance"))?;
        let origin = allowance_origin(&job.document);
        let daily_transfer = if transfer {
            donor
                .as_ref()
                .filter(|d| allowance_origin(&d.document) == origin)
                .and_then(|d| d.document.daily_llm_calls)
                .unwrap_or(0)
                .saturating_sub(MIN_EPISODE_CALLS)
                .min(grant)
        } else {
            0
        };
        let daily = if job.document.user_attempt {
            None
        } else {
            let Ok(available) =
                allowance::world_remaining(&state, origin, current.helper_provider.as_deref())
            else {
                continue;
            };
            if available.saturating_add(daily_transfer) < grant
                || (origin == allowance::WorldOrigin::Background
                    && current
                        .fast_model_route()
                        .is_some_and(|(p, _)| state.provider_holds.contains_key(p)))
            {
                continue;
            }
            Some(grant)
        };
        require_world_write(
            tx,
            &job.loupist_id,
            &job.world_record_id,
            &head.world_revision_id,
        )?;
        if let Some(mut donor) = donor.filter(|_| transfer) {
            donor.document.extraction.max_llm_calls -= grant;
            if let Some(daily) = &mut donor.document.daily_llm_calls {
                *daily = (*daily - daily_transfer).min(donor.document.extraction.max_llm_calls);
            }
            write_status(tx, &donor.job_id, JOB_RUNNING, JOB_RUNNING, &donor.document)?;
            job.document.extraction.max_llm_calls = grant;
            job.document.map_funding = Some(MapFunding::Advance);
        } else if job.document.previous_episode_key.is_some() && job.document.map_funding.is_none()
        {
            job.document.map_funding = Some(MapFunding::Independent);
        }
        let controls = budget(&current);
        job.document.extraction.model_profile = controls.model_profile;
        job.document.extraction.thinking_level = controls.thinking_level;
        job.document.extraction.run_options = controls.run_options;
        job.document.extraction.timeout_ms = controls.timeout_ms;
        job.document.phase = Some(AttemptPhase::Map);
        job.document.daily_llm_calls = daily;
        job.document.attempt_id = Some(mint_id("atm"));
        job.document.lease_expires_at_ms =
            Some(at.saturating_add(attempt_budget_ms(controls.timeout_ms) as i64));
        job.world_revision_id = head.world_revision_id.clone();
        tx.execute("UPDATE knowledge_graph_outbox SET world_revision_id=?2 WHERE job_id=?1 AND status='queued'",
                params![job.job_id,job.world_revision_id])?;
        if write_status(tx, &job.job_id, JOB_QUEUED, JOB_RUNNING, &job.document)? {
            maps.push(load_job(tx, &job.job_id)?);
        }
    }
    Ok(maps)
}

pub(in crate::knowledge) fn finish_map(
    write: &super::super::KnowledgeWrite<'_>,
    settings: &GraphProcessingSettings,
    job: &GraphJobView,
    cache: MapCache,
    followed: &[FollowedInstrument],
) -> KnowledgeResult<GraphJobView> {
    let tx = write.tx;
    let mut live = active_attempt(
        tx,
        &job.job_id,
        job.document.attempt_id.as_deref().unwrap_or_default(),
    )?;
    if live.document.phase != Some(AttemptPhase::Map) {
        return Err(KnowledgeError::Invalid("graph job phase changed"));
    }
    let current = latest(tx, &live, settings)?;
    if let Some(view) = settle_superseded_map(tx, &live, &current)? {
        return Ok(view);
    }
    if current.enrichment_enabled
        && !current.inactive_loupists.contains(&live.loupist_id)
        && !current
            .quarantined_generations
            .contains(&live.document.generation_id)
        && !generation_needs_reconcile(
            tx,
            &live.loupist_id,
            &live.world_record_id,
            &live.document.generation_id,
        )?
        && world_extract::map_inputs(write, &current, &live, followed)?.digest == cache.input_digest
    {
        live.document.map_cache = Some(cache);
        live.document.unsent_attempts = 0;
        live.document.host_interruptions = 0;
        live.document.interrupted_attempts = 0;
    }
    live.document.inference_attempted = false;
    clear_lease(&mut live.document);
    let status = requeued(&current, &live.document);
    write_status(tx, &live.job_id, JOB_RUNNING, status, &live.document)?;
    load_job(tx, &live.job_id)
}

pub(in crate::knowledge) fn claim_empty_successor(
    write: &super::super::KnowledgeWrite<'_>,
    settings: &GraphProcessingSettings,
    finished: &GraphJobView,
    at: i64,
    followed: &[FollowedInstrument],
) -> KnowledgeResult<Option<GraphJobView>> {
    let tx = write.tx;
    let mut stmt = tx.prepare_cached("SELECT job_id,loupist_id,world_record_id,world_revision_id,status,payload_json,payload_digest,created_at_ms
        FROM knowledge_graph_outbox WHERE loupist_id=?1 AND world_record_id=?2 AND status='queued' AND json_valid(payload_json)
        AND json_extract(payload_json,'$.previousEpisodeKey')=?3 AND json_type(payload_json,'$.mapCache')='object' ORDER BY created_at_ms,job_id")?;
    for row in stmt.query_map(
        params![
            finished.loupist_id,
            finished.world_record_id,
            finished.document.episode_key
        ],
        row_to_job,
    )? {
        let job = row?;
        let cache = job.document.map_cache.as_ref().expect("filtered");
        if job.document.generation_id != finished.document.generation_id
            || !same_chain(&job, finished)
            || !cache.mapped.is_empty()
        {
            continue;
        }
        let current = latest(tx, &job, settings)?;
        if !ready_to_run(&current, &job)
            || world_extract::map_inputs(write, &current, &job, followed)?.digest
                != cache.input_digest
        {
            return Ok(None);
        }
        let Some(head) = &finished.document.sealed_revision_id else {
            return Ok(None);
        };
        require_world_write(tx, &job.loupist_id, &job.world_record_id, head)?;
        let (nodes, claims, snapshot_bytes) =
            world_store::live_size(tx, &job.loupist_id, &job.world_record_id)?;
        if world_extract::world_is_full(nodes, claims, snapshot_bytes) {
            return Ok(None);
        }
        if let GraphJobClaim::Acquired(job) =
            claim_running_for(tx, &current, &job.job_id, at, None, true)?
        {
            return set_phase(tx, job).map(Some);
        }
    }
    Ok(None)
}

/// Fence a child immediately, retaining its running attempt until any paid call
/// transfer or explicit NotSent refund has settled.
pub(super) fn park_followers(
    tx: &Transaction<'_>,
    parent: &GraphJobView,
    only_unfunded: bool,
) -> KnowledgeResult<()> {
    let Some(binding) = &parent.document.source_binding else {
        return Ok(());
    };
    let mut stmt = tx.prepare_cached(
        "WITH RECURSIVE members(job_id,key,prev) AS MATERIALIZED (
           SELECT job_id,json_extract(payload_json,'$.episodeKey'),json_extract(payload_json,'$.previousEpisodeKey')
           FROM knowledge_graph_outbox WHERE loupist_id=?1 AND world_record_id=?2 AND json_valid(payload_json)
             AND coalesce(json_extract(payload_json,'$.chainGenerationId'),json_extract(payload_json,'$.generationId'))=?3
             AND json_extract(payload_json,'$.sourceBinding.sourceRecordId')=?4
             AND json_extract(payload_json,'$.sourceBinding.sourceRevisionId')=?5
             AND json_extract(payload_json,'$.sourceBinding.spanId')=?6
         ), tail(job_id,key) AS (
           SELECT job_id,key FROM members WHERE job_id=?7
           UNION SELECT m.job_id,m.key FROM members m JOIN tail ON m.prev=tail.key
         )
         SELECT job_id,loupist_id,world_record_id,world_revision_id,status,payload_json,payload_digest,created_at_ms
         FROM knowledge_graph_outbox WHERE job_id IN (SELECT job_id FROM tail) AND job_id<>?7
           AND status IN ('running','queued')",
    )?;
    let tail = stmt
        .query_map(
            params![
                parent.loupist_id,
                parent.world_record_id,
                parent.document.chain_generation(),
                binding.source_record_id,
                binding.source_revision_id,
                binding.span_id,
                parent.job_id
            ],
            row_to_job,
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for mut job in tail {
        let doc = &mut job.document;
        if job.status == JOB_RUNNING && doc.phase == Some(AttemptPhase::Map) {
            doc.superseded_map = Some(SupersededMap::Park);
            write_status(tx, &job.job_id, JOB_RUNNING, JOB_RUNNING, doc)?;
        } else if job.status == JOB_QUEUED
            && !doc.mutation_sent
            && !doc.inference_attempted
            && !doc.usage_uncertain
            && doc.attempt_id.is_none()
            && doc.lease_expires_at_ms.is_none()
            && (!only_unfunded
                || doc.map_cache.is_some()
                || doc.map_funding.is_some()
                || doc.extraction.max_llm_calls < 2
                || doc.extraction.max_embedding_calls == 0)
        {
            write_status(tx, &job.job_id, JOB_QUEUED, JOB_PAUSED, doc)?;
        }
    }
    Ok(())
}

pub(in crate::knowledge) fn settle_superseded_map(
    tx: &Transaction<'_>,
    job: &GraphJobView,
    settings: &GraphProcessingSettings,
) -> KnowledgeResult<Option<GraphJobView>> {
    if job.document.phase != Some(AttemptPhase::Map) {
        return Ok(None);
    }
    let live = active_attempt(
        tx,
        &job.job_id,
        job.document.attempt_id.as_deref().unwrap_or_default(),
    )?;
    let Some(disposition) = live.document.superseded_map else {
        return Ok(None);
    };
    if live.document.pending_call.is_some() {
        return Err(KnowledgeError::Invalid("World call transfer is pending"));
    }
    let mut doc = live.document;
    doc.map_cache = None;
    doc.inference_attempted = false;
    clear_lease(&mut doc);
    let status = if disposition == SupersededMap::Park {
        JOB_PAUSED
    } else {
        requeued(settings, &doc)
    };
    write_status(tx, &live.job_id, JOB_RUNNING, status, &doc)?;
    load_job(tx, &live.job_id).map(Some)
}

pub(in crate::knowledge) fn active_phase_inputs(
    write: &super::super::KnowledgeWrite<'_>,
    job: &GraphJobView,
    current: &GraphProcessingSettings,
    followed: &[FollowedInstrument],
    digest: &str,
    verified_head: Option<&std::sync::OnceLock<String>>,
) -> KnowledgeResult<bool> {
    let tx = write.tx;
    let live = active_attempt(
        tx,
        &job.job_id,
        job.document.attempt_id.as_deref().unwrap_or_default(),
    )?;
    if !ready_to_run(current, &live)
        || current
            .quarantined_generations
            .contains(&live.document.generation_id)
        || live.document.source_binding != job.document.source_binding
        || live.document.phase != job.document.phase
        || live.document.superseded_map.is_some()
        || generation_needs_reconcile(
            tx,
            &live.loupist_id,
            &live.world_record_id,
            &live.document.generation_id,
        )?
    {
        return Ok(false);
    }
    let world =
        super::super::authority::require_record(tx, &live.loupist_id, &live.world_record_id)?;
    if live.document.phase == Some(AttemptPhase::Reduce)
        && (world.head_revision_id.as_deref() != Some(&live.world_revision_id)
            || live
                .document
                .map_cache
                .as_ref()
                .is_none_or(|cache| cache.input_digest != digest))
    {
        return Ok(false);
    }
    if world.head_revision_id.as_deref() != Some(&live.world_revision_id) {
        let (nodes, claims, snapshot_bytes) =
            world_store::live_size(tx, &live.loupist_id, &live.world_record_id)?;
        if world_extract::world_is_full(nodes, claims, snapshot_bytes) {
            return Ok(false);
        }
    }
    Ok(
        world_extract::map_inputs_with_scope(write, current, &live, followed, verified_head)?
            .digest
            == digest,
    )
}
