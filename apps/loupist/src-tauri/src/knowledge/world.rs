use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use rusqlite::{params, OptionalExtension, Transaction};

use super::authority::{require_edit, require_record};
use super::canonical::{canonical_string, digest_json, from_json, to_value};
use super::error::{KnowledgeError, KnowledgeResult};
use super::growth::{WorldGrowthPublication, WorldGrowthSource};
use super::model::{
    mint_id, validate_knowledge_id, validate_loupist_id, validate_text, validate_time,
    validate_time_point, validate_token, ClaimStatus, DependencyRole, EvidenceRevision, GraphClaim,
    GraphCoverage, GraphEdge, GraphNode, IndexingState, Qualifier, QueryScan, RecordKind,
    SealWorld, WorldGraphQuery, WorldGraphView, WorldRevision, WorldSnapshotBody, WorldTemporal,
    CONFLICTS_WITH_CLAIM, END_BASIS, MAX_WORLD_CLAIMS, MAX_WORLD_NODES, REOPENED_BY_SPAN,
    SUPERSEDED_BY_CLAIM, SUPERSEDED_BY_SPAN,
};
use super::revision::{ensure_world_snapshot_fits, normalize_dependencies, publish_revision};
use super::world_episodes::WorldEpisode;
use super::world_filter::{filter as filter_world, WorldFilters};
use super::world_store::{self, Snapshot, Store, Tier};
use super::world_tables::Publication;
use crate::store::user_context::MapContextItem;

/// Qualifiers whose value is the span of a Source: checked as an id when a
/// World is sealed and, like evidence, visible to the owner.
const SPAN_QUALIFIERS: [&str; 2] = [SUPERSEDED_BY_SPAN, REOPENED_BY_SPAN];

pub(super) fn span_qualifiers(claim: &GraphClaim) -> impl Iterator<Item = &str> {
    SPAN_QUALIFIERS
        .into_iter()
        .filter_map(|key| claim.qualifier(key))
}

pub(crate) mod reads;

pub(super) fn seal_world(
    tx: &Transaction<'_>,
    request: SealWorld,
) -> KnowledgeResult<WorldRevision> {
    seal_world_with_actor(tx, request, "user", None, None, &[])
}

pub(super) use super::world_identity_log::{write as write_identity_decisions, IdentityDecision};

#[derive(Default)]
pub(super) struct PublicationOrigin<'a> {
    pub(super) entity_authority: Option<super::world_entity_corrections::Authorized>,
    pub(super) erased_items: Option<&'a super::shared_pack::ImportRefs>,
    pub(super) claim_correction: bool,
    pub(super) chat_id: Option<&'a str>,
    pub(super) message_id: Option<&'a str>,
    pub(super) source: Option<WorldGrowthSource>,
    pub(super) other: Option<serde_json::Value>,
    pub(super) episode: Option<WorldEpisode>,
    pub(super) reading: Option<super::world_episodes::AcceptedReading>,
    pub(super) temporal: Option<WorldTemporal>,
    pub(super) identity_decisions: &'a [IdentityDecision],
}

pub(super) fn seal_world_with_actor(
    tx: &Transaction<'_>,
    request: SealWorld,
    actor: &str,
    origin_chat_id: Option<&str>,
    origin_message_id: Option<&str>,
    followed: &[MapContextItem],
) -> KnowledgeResult<WorldRevision> {
    seal_world_with_origin(
        tx,
        request,
        actor,
        PublicationOrigin {
            chat_id: origin_chat_id,
            message_id: origin_message_id,
            ..PublicationOrigin::default()
        },
        followed,
    )
}

#[allow(clippy::too_many_arguments)]
pub(super) fn seal_world_from_source(
    tx: &Transaction<'_>,
    request: SealWorld,
    chat_id: Option<&str>,
    message_id: Option<&str>,
    source: Option<WorldGrowthSource>,
    followed: &[MapContextItem],
    episode: WorldEpisode,
    reading: Option<super::world_episodes::AcceptedReading>,
    temporal: Option<WorldTemporal>,
) -> KnowledgeResult<WorldRevision> {
    seal_world_with_origin(
        tx,
        request,
        "processing",
        PublicationOrigin {
            chat_id,
            message_id,
            source,
            episode: Some(episode),
            reading,
            temporal,
            ..PublicationOrigin::default()
        },
        followed,
    )
}

/// A publication without a Chat origin whose growth events carry `origin`
/// (a shared pack's import, for example).
pub(super) fn seal_world_with_provenance(
    tx: &Transaction<'_>,
    request: SealWorld,
    actor: &str,
    origin: Option<serde_json::Value>,
    temporal: Option<WorldTemporal>,
) -> KnowledgeResult<WorldRevision> {
    seal_world_with_origin(
        tx,
        request,
        actor,
        PublicationOrigin {
            other: origin,
            temporal,
            ..PublicationOrigin::default()
        },
        &[],
    )
}

pub(super) fn seal_world_with_origin(
    tx: &Transaction<'_>,
    mut request: SealWorld,
    actor: &str,
    mut origin: PublicationOrigin<'_>,
    followed: &[MapContextItem],
) -> KnowledgeResult<WorldRevision> {
    validate_loupist_id(&request.loupist_id)?;
    validate_knowledge_id(&request.record_id, "rec")?;
    validate_time(request.at_ms)?;
    let module = require_record(tx, &request.loupist_id, &request.record_id)?;
    if module.kind != RecordKind::World {
        return Err(KnowledgeError::Invalid("record is not World"));
    }
    require_edit(&module, &request.loupist_id)?;
    match world_store::store(tx, &module.record_id)? {
        Store::Snapshot => {}
        Store::Tables => {
            return Err(KnowledgeError::Invalid(
                "table-backed World publication is unsupported",
            ))
        }
    }
    let history_origin = match origin
        .other
        .as_ref()
        .and_then(|value| value.get("kind"))
        .and_then(serde_json::Value::as_str)
    {
        Some("memory_reset") => "reset",
        Some("shared_pack_removed") => "pack_removal",
        Some("world_restore") => "restore",
        Some("repair" | "world_repair") => "repair",
        Some("correction" | "world_correction") => "correction",
        Some("split" | "world_split") => "split",
        _ if origin.claim_correction => "correction",
        _ => match actor {
            "processing" => "extraction",
            "import" => "pack",
            _ => "fixture",
        },
    };
    let previous_head = world_store::publication_head(tx, &module.record_id)?;
    if let Some(head) = &previous_head {
        super::world_followups::reconcile_effective_ends_at(
            tx,
            &request.loupist_id,
            &module.record_id,
            &head.revision.revision_id,
            head.revision.at_ms,
            &head.body,
            request.at_ms,
        )?;
    }
    // Keep the exact previous storage image for the table diff. Only the
    // authenticated copy may supply authority to the next publication.
    let stored_prior = previous_head.as_ref().map(|head| &head.body);
    let mut authenticated = stored_prior
        .filter(|body| {
            body.claims.iter().any(|c| {
                c.qualifiers
                    .iter()
                    .any(|q| super::model::is_user_correction_qualifier(&q.key))
            })
        })
        .cloned();
    if let Some(prior) = &mut authenticated {
        super::world_corrections::authenticate(tx, &request.loupist_id, &mut prior.claims)?;
        if history_origin == "restore" {
            let seq = origin
                .other
                .as_ref()
                .and_then(|v| v["checkpointSeq"].as_i64())
                .ok_or(KnowledgeError::Invalid("missing restore checkpoint"))?;
            let revision = module
                .head_revision_id
                .as_deref()
                .ok_or(KnowledgeError::NotFound)?;
            super::world_restore::restrict_standing(
                tx,
                &request.loupist_id,
                &module.record_id,
                revision,
                seq,
                prior,
            )?;
        }
    }
    let previous = authenticated.as_ref().or(stored_prior);
    if origin.entity_authority.is_none() {
        super::world_entity_corrections::prepare_seal(
            tx,
            &request.loupist_id,
            &module.record_id,
            previous,
            &mut request.nodes,
            matches!(history_origin, "reset" | "pack_removal"),
        )?;
        if let Some(erased) = origin.erased_items {
            super::world_entity_corrections::erase_absorbed(
                tx,
                &module.record_id,
                erased,
                &mut request.nodes,
            )?;
        }
        if history_origin == "restore" {
            let checkpoint = origin
                .other
                .as_ref()
                .and_then(|v| v["checkpointSeq"].as_i64())
                .ok_or(KnowledgeError::Invalid("missing restore checkpoint"))?;
            let revision = module
                .head_revision_id
                .as_deref()
                .ok_or(KnowledgeError::NotFound)?;
            super::world_entity_corrections::restrict_restored(
                tx,
                &request.loupist_id,
                &module.record_id,
                revision,
                checkpoint,
                &mut request.nodes,
            )?;
        }
    }
    let source_disputes = match (&origin.source, &origin.episode, authenticated.as_ref()) {
        (Some(source), Some(episode), Some(prior))
            if actor == "processing"
                && !episode.backfilled
                && episode.loupist_id == request.loupist_id
                && episode.world_record_id == request.record_id
                && source.record_id == episode.source_record_id
                && source.revision_id == episode.source_revision_id =>
        {
            super::world_corrections::new_source_disputes(
                tx,
                &request.loupist_id,
                prior,
                &request.claims,
            )?
        }
        _ => BTreeSet::new(),
    };
    if !origin.claim_correction {
        super::world_corrections::reserve(previous, &mut request.claims);
    }
    if actor == "import" {
        let prior: std::collections::BTreeMap<_, _> = previous
            .iter()
            .flat_map(|body| &body.claims)
            .map(|claim| (claim.id.as_str(), claim))
            .collect();
        for claim in &mut request.claims {
            let existing = prior.get(claim.id.as_str()).copied();
            let local_figure = existing
                .filter(|prior| {
                    prior.proposition == claim.proposition
                        && prior.relation == claim.relation
                        && prior.endpoints == claim.endpoints
                })
                .and_then(|prior| prior.qualifier(super::world_figures::FIGURE));
            claim.qualifiers.retain(|item| {
                if item.key == super::world_figures::FIGURE {
                    return Some(item.value.as_str()) == local_figure;
                }
                !super::model::is_temporal_qualifier(&item.key)
                    || existing.is_some_and(|prior| prior.qualifiers.contains(item))
            });
            if let Some(value) =
                local_figure.filter(|_| claim.qualifier(super::world_figures::FIGURE).is_none())
            {
                claim.qualifiers.push(Qualifier {
                    key: super::world_figures::FIGURE.into(),
                    value: value.to_owned(),
                });
            }
        }
    }
    let mut temporal = origin.temporal.take().unwrap_or_else(|| {
        previous
            .as_ref()
            .map(|previous| previous.temporal.clone())
            .unwrap_or_default()
    });
    let claim_ids: BTreeSet<&str> = request
        .claims
        .iter()
        .map(|claim| claim.id.as_str())
        .collect();
    temporal.links.retain(|link| {
        claim_ids.contains(link.left.as_str()) && claim_ids.contains(link.right.as_str())
    });
    temporal
        .assertions
        .retain(|id, _| claim_ids.contains(id.as_str()));
    let body = normalize_world(WorldSnapshotBody {
        nodes: request.nodes,
        claims: request.claims,
        annotations: request.annotations,
        relation_vocabulary: Vec::new(),
        temporal,
    })?;
    authorize_spans(tx, &request.loupist_id, &body)?;
    let dependencies = validate_world_dependencies(tx, &request.loupist_id, &request.dependencies)?;
    let payload = to_value(&body)?;
    let check_keeps = !origin.claim_correction
        && body
            .claims
            .iter()
            .any(|claim| super::world_corrections::keep_current(claim).is_some());
    let prior_capacity = match previous {
        Some(prior) if check_keeps => crate::commands::knowledge::as_of::unrepresentable_keeps(
            tx,
            &request.loupist_id,
            &module.record_id,
            prior,
        )?,
        _ => BTreeSet::new(),
    };
    #[cfg(feature = "eval-harness")]
    let revision_cost = crate::eval_harness::world::writer_cost::Stage::RevisionWrite.start();
    let published = publish_revision(
        tx,
        &module,
        &request.loupist_id,
        request.expected_revision_id.as_deref(),
        &payload,
        &dependencies,
        request.at_ms,
    )?;
    #[cfg(feature = "eval-harness")]
    drop(revision_cost);
    let mut event = super::growth::GrowthEvent::new(
        &request.loupist_id,
        &module.record_id,
        request.at_ms,
        "claim_added",
        actor,
        "World publication",
    );
    event.origin_chat_id = origin.chat_id.map(str::to_owned);
    event.origin_message_id = origin.message_id.map(str::to_owned);
    event.origin = origin.other;
    event.publication = Some(WorldGrowthPublication {
        revision_id: published.revision_id.clone(),
        source: origin.source,
        fact_subject_id: None,
    });
    let changes = super::growth::world_diff(tx, &event, previous, &body, &source_disputes)?;
    if let Some(mut episode) = origin.episode {
        episode.sealed_revision_id = published.revision_id.clone();
        episode.changes = changes;
        super::world_episodes::insert_reading(
            tx,
            &episode,
            origin.reading.as_ref().map(|r| (r, &body)),
        )?;
    }
    let snapshot_id = mint_id("snp");
    let snapshot_json = canonical_string(&payload);
    #[cfg(feature = "eval-harness")]
    let snapshot_cost = crate::eval_harness::world::writer_cost::Stage::SnapshotWrite.start();
    insert_snapshot(
        tx,
        &snapshot_id,
        &module.record_id,
        &published.revision_id,
        &published.revision_digest,
        &snapshot_json,
        request.at_ms,
    )?;
    #[cfg(feature = "eval-harness")]
    drop(snapshot_cost);
    super::world_followups::after_seal(
        tx,
        &request.loupist_id,
        previous,
        &body,
        followed,
        request.at_ms,
    )?;
    let revision = published.reference(request.at_ms);
    let dependency_json = world_store::encode(&dependencies)?;
    super::world_tables::after_publication(
        tx,
        Publication {
            world: &module.record_id,
            owner: &request.loupist_id,
            previous: previous_head.as_ref(),
            payload: &payload,
            body: &body,
            dependencies: &dependencies,
            next: Snapshot {
                revision: &revision,
                snapshot_json: &snapshot_json,
                dependency_json: &dependency_json,
            },
            origin: history_origin,
            identity_decisions: origin.identity_decisions,
        },
    )?;
    if check_keeps {
        let failures = crate::commands::knowledge::as_of::unrepresentable_keeps(
            tx,
            &request.loupist_id,
            &module.record_id,
            &body,
        )?;
        if !failures.is_subset(&prior_capacity) {
            return Err(KnowledgeError::Invalid("claim qualifiers are invalid"));
        }
    }
    if let Some(entity) = origin.entity_authority {
        entity.record(
            tx,
            &request.loupist_id,
            &module.record_id,
            &published.revision_id,
            request.at_ms,
        )?;
    }
    if matches!(history_origin, "reset" | "pack_removal") {
        super::world_extract::purge_index(tx, &request.loupist_id, Some(&module.record_id))?;
    }
    super::search_index::index_payload(
        tx,
        None,
        &module.record_id,
        &published.revision_id,
        RecordKind::World,
        &module.title,
        &payload,
    )?;
    Ok(WorldRevision {
        snapshot_id,
        record_id: module.record_id,
        revision_id: published.revision_id,
        revision_digest: published.revision_digest,
    })
}

pub(super) fn query_world(
    write: &super::KnowledgeWrite<'_>,
    query: WorldGraphQuery,
) -> KnowledgeResult<WorldGraphView> {
    let (node_limit, edge_limit, byte_limit) = query.limits()?;
    world_filters(&query).validate()?;
    let tx = write.tx;
    let pin = world_store::WorldPin::revision(
        tx,
        &query.loupist_id,
        &query.record_id,
        &query.revision_id,
    )?;
    if query.center_node_id.is_some() && query.center_claim_id.is_some() {
        return Err(KnowledgeError::Invalid(
            "choose a node or a relationship focus",
        ));
    }
    let (digest, mut body, scanned) = match (&query.center_node_id, &query.center_claim_id) {
        (Some(center), None)
            if query.as_of.is_none()
                && reads::mirrors(
                    tx,
                    reads::Reader::CentreNode,
                    &query.record_id,
                    &query.revision_id,
                )? =>
        {
            centre_neighbourhood(tx, &query.record_id, &query.revision_id, center)?
        }
        (None, Some(center_claim))
            if query.as_of.is_none()
                && reads::mirrors(
                    tx,
                    reads::Reader::WorldQuery,
                    &query.record_id,
                    &query.revision_id,
                )? =>
        {
            centre_claim_from_tables(tx, &query.record_id, &query.revision_id, center_claim)?
        }
        (None, None)
            if query.as_of.is_none()
                && reads::mirrors(
                    tx,
                    reads::Reader::WorldQuery,
                    &query.record_id,
                    &query.revision_id,
                )? =>
        {
            return query_world_tables(tx, &query, node_limit, edge_limit, byte_limit);
        }
        _ => {
            let digest = pin.validate(tx, &query.loupist_id)?.revision_digest;
            let body = if let Some(cutoff) =
                crate::commands::knowledge::as_of::Cutoff::parse(query.as_of.as_deref())
            {
                crate::commands::knowledge::as_of::world_as_of(
                    write,
                    &query.loupist_id,
                    &query.revision_id,
                    cutoff,
                )?
                .body
            } else if super::revision::current_head(tx, &query.record_id)?.as_deref()
                == Some(&pin.revision_id)
            {
                world_store::load_body(tx, &query.record_id, Tier::All)?.1
            } else {
                pin.document(tx, &query.loupist_id)?.0
            };
            let scanned = (body.nodes.len(), body.claims.len());
            (digest, body, scanned)
        }
    };
    if query.as_of.is_none() {
        super::world_corrections::authenticate(tx, &query.loupist_id, &mut body.claims)?;
    }
    if query.as_of.is_none() {
        super::world_entity_corrections::prepare_view(
            tx,
            &query.record_id,
            &query.revision_id,
            &mut body.nodes,
        )?;
    }
    let mode = if query.center_claim_id.is_some() {
        "claim"
    } else if query.center_node_id.is_some() {
        "center"
    } else {
        "browse"
    };
    let filter_hash = query_filter_hash(&query, mode)?;
    let after = match &query.cursor {
        None => None,
        Some(cursor) => Some(decode_cursor(
            cursor,
            &query.record_id,
            &query.revision_id,
            &filter_hash,
            mode,
        )?),
    };
    page_claims(
        &query,
        &body,
        scanned,
        &digest,
        &filter_hash,
        mode,
        after.as_deref(),
        node_limit,
        edge_limit,
        byte_limit,
    )
}

fn query_filter_hash(query: &WorldGraphQuery, mode: &str) -> KnowledgeResult<String> {
    let filter = serde_json::json!({
        "bindingRoles": query.binding_roles,
        "centerNodeId": query.center_node_id,
        "centerClaimId": query.center_claim_id,
        "kinds": query.kinds,
        "mode": mode,
        "relations": query.relations,
        "search": query.search,
        "statuses": query.statuses,
        "publicationTimes": query.publication_times,
        "asOf": query.as_of,
    });
    digest_json(&filter)
}

fn revision_digest_for_query(
    tx: &Transaction<'_>,
    record_id: &str,
    revision_id: &str,
) -> KnowledgeResult<String> {
    tx.query_row(
        "SELECT revision_digest FROM knowledge_record_revisions WHERE revision_id = ?1 AND record_id = ?2",
        params![revision_id, record_id],
        |row| row.get(0),
    )
    .optional()?
    .ok_or(KnowledgeError::NotFound)
}

/// What a centre-node query reads of World, from the tables: the centre, the
/// claims with an endpoint at it and their endpoints. Every claim the query
/// can return touches the centre, and every filter decides a claim from it
/// and its endpoints, so the query pages this part as it pages the whole
/// snapshot. The scan counts are the whole World's.
fn centre_neighbourhood(
    tx: &Transaction<'_>,
    record_id: &str,
    revision_id: &str,
    center: &str,
) -> KnowledgeResult<(String, WorldSnapshotBody, (usize, usize))> {
    let digest = revision_digest_for_query(tx, record_id, revision_id)?;
    let claims = world_store::claims_of_node(tx, record_id, center)?;
    let ids: BTreeSet<&str> = std::iter::once(center)
        .chain(
            claims
                .iter()
                .flat_map(|claim| claim.endpoints.iter().map(|end| end.node_id.as_str())),
        )
        .collect();
    let nodes = world_store::nodes(tx, record_id, ids)?
        .into_values()
        .collect();
    let scanned = reads::counts(tx, record_id)?;
    let body = WorldSnapshotBody {
        nodes,
        claims,
        annotations: Vec::new(),
        relation_vocabulary: Vec::new(),
        temporal: WorldTemporal::default(),
    };
    Ok((digest, body, scanned))
}

/// Single-claim focus read from the tables: loads only that claim and its endpoints.
fn centre_claim_from_tables(
    tx: &Transaction<'_>,
    record_id: &str,
    revision_id: &str,
    center_claim: &str,
) -> KnowledgeResult<(String, WorldSnapshotBody, (usize, usize))> {
    validate_token(center_claim, 128, "claim id is invalid")?;
    let digest = revision_digest_for_query(tx, record_id, revision_id)?;
    let claims: Vec<GraphClaim> = world_store::claims(tx, record_id, [center_claim])?
        .into_values()
        .collect();
    let ids: BTreeSet<&str> = claims
        .iter()
        .flat_map(|claim| claim.endpoints.iter().map(|end| end.node_id.as_str()))
        .collect();
    let nodes = world_store::nodes(tx, record_id, ids)?
        .into_values()
        .collect();
    let scanned = reads::counts(tx, record_id)?;
    let body = WorldSnapshotBody {
        nodes,
        claims,
        annotations: Vec::new(),
        relation_vocabulary: Vec::new(),
        temporal: WorldTemporal::default(),
    };
    Ok((digest, body, scanned))
}

/// Exact incremental canonical-JSON byte length tracker for [`WorldGraphView`].
/// Avoids O(E²) full-view serialization on every candidate edge or node while
/// remaining byte-for-byte identical to `canonical_string(&to_value(&view)?).len()`.
struct ViewByteCounter {
    base_bytes: usize,
    node_count: usize,
    nodes_bytes: usize,
    edge_count: usize,
    edges_bytes: usize,
}

impl ViewByteCounter {
    fn new(query: &WorldGraphQuery, digest: &str, scan: &QueryScan) -> KnowledgeResult<Self> {
        let empty = assemble_view(query, digest, &BTreeMap::new(), &[], None, false, scan);
        Ok(Self {
            base_bytes: canonical_string(&to_value(&empty)?).len(),
            node_count: 0,
            nodes_bytes: 0,
            edge_count: 0,
            edges_bytes: 0,
        })
    }

    fn node_bytes(node: &GraphNode) -> KnowledgeResult<usize> {
        Ok(canonical_string(&to_value(
            &super::world_entity_corrections::GraphNodeView::from(node),
        )?)
        .len())
    }

    fn edge_bytes(edge: &GraphEdge) -> KnowledgeResult<usize> {
        Ok(canonical_string(&to_value(edge)?).len())
    }

    fn projected_bytes(
        &self,
        extra_nodes: usize,
        extra_nodes_bytes: usize,
        extra_edges: usize,
        extra_edges_bytes: usize,
        cursor: Option<&str>,
        truncated: bool,
    ) -> KnowledgeResult<usize> {
        let nc = self.node_count + extra_nodes;
        let ec = self.edge_count + extra_edges;
        let node_commas = nc.saturating_sub(1);
        let edge_commas = ec.saturating_sub(1);
        let cursor_delta: isize = match cursor {
            None => 0,
            Some(c) => {
                canonical_string(&serde_json::Value::String(c.to_owned())).len() as isize - 4
            }
        };
        let truncated_delta: isize = if truncated { -1 } else { 0 };
        let total = (self.base_bytes
            + self.nodes_bytes
            + extra_nodes_bytes
            + node_commas
            + self.edges_bytes
            + extra_edges_bytes
            + edge_commas) as isize
            + cursor_delta
            + truncated_delta;
        Ok(total.max(0) as usize)
    }

    fn commit(
        &mut self,
        extra_nodes: usize,
        extra_nodes_bytes: usize,
        extra_edges: usize,
        extra_edges_bytes: usize,
    ) {
        self.node_count += extra_nodes;
        self.nodes_bytes += extra_nodes_bytes;
        self.edge_count += extra_edges;
        self.edges_bytes += extra_edges_bytes;
    }
}

const QUERY_SQL_IN_CHUNK: usize = 400;

fn sql_placeholders(start: usize, count: usize) -> String {
    (start..start + count)
        .map(|index| format!("?{index}"))
        .collect::<Vec<_>>()
        .join(",")
}

/// Bounded SQL search and browse for live (`as_of.is_none()`) `knowledge_world_query`
/// without loading or deserializing the full World snapshot.
fn query_world_tables(
    tx: &Transaction<'_>,
    query: &WorldGraphQuery,
    node_limit: u32,
    edge_limit: u32,
    byte_limit: u32,
) -> KnowledgeResult<WorldGraphView> {
    let mode = "browse";
    let digest = revision_digest_for_query(tx, &query.record_id, &query.revision_id)?;
    let filter_hash = query_filter_hash(query, mode)?;
    let after = match &query.cursor {
        None => None,
        Some(cursor) => Some(decode_cursor(
            cursor,
            &query.record_id,
            &query.revision_id,
            &filter_hash,
            mode,
        )?),
    };
    let (nodes_scanned, claims_scanned) = reads::counts(tx, &query.record_id)?;
    let scan = QueryScan {
        strategy: "sealed_snapshot_json".to_string(),
        nodes_scanned: u32::try_from(nodes_scanned).unwrap_or(u32::MAX),
        claims_scanned: u32::try_from(claims_scanned).unwrap_or(u32::MAX),
    };
    let filters = world_filters(query);
    let search = filters.search.trim().to_lowercase();
    let record_id = query.record_id.as_str();
    let revision_id = query.revision_id.as_str();

    // Cache hydrated + authenticated + prepared nodes so each referenced node is read at most once.
    let mut node_cache: HashMap<String, Option<GraphNode>> = HashMap::new();
    let mut node_bytes_cache: HashMap<String, usize> = HashMap::new();
    let hydrate_node = |id: &str,
                        cache: &mut HashMap<String, Option<GraphNode>>|
     -> KnowledgeResult<bool> {
        if cache.contains_key(id) {
            return Ok(cache.get(id).and_then(|o| o.as_ref()).is_some());
        }
        let mut stmt = tx.prepare_cached(
            "SELECT body_json FROM knowledge_world_nodes WHERE world_record_id = ?1 AND node_id = ?2",
        )?;
        let raw: Option<String> = stmt
            .query_row(params![record_id, id], |r| r.get(0))
            .optional()?;
        let loaded = match raw {
            None => None,
            Some(json) => {
                let mut node: GraphNode = from_json(&json)?;
                super::world_entity_corrections::authenticate_world(
                    tx,
                    record_id,
                    std::slice::from_mut(&mut node),
                )?;
                super::world_entity_corrections::prepare_view(
                    tx,
                    record_id,
                    revision_id,
                    std::slice::from_mut(&mut node),
                )?;
                Some(node)
            }
        };
        let found = loaded.is_some();
        cache.insert(id.to_owned(), loaded);
        Ok(found)
    };

    // 1. Collect candidate matching node IDs from covering `knowledge_world_nodes_search` index.
    let search_node_ids: Vec<String> = if search.is_empty() {
        Vec::new()
    } else if filters.kinds.is_empty() {
        let mut stmt = tx.prepare_cached(
            "SELECT node_id FROM knowledge_world_nodes
             WHERE world_record_id = ?1 AND instr(search_text, ?2) > 0
             ORDER BY node_id",
        )?;
        let ids = stmt
            .query_map(params![record_id, &search], |r| r.get::<_, String>(0))?
            .collect::<Result<_, _>>()?;
        ids
    } else {
        let sql = format!(
            "SELECT node_id FROM knowledge_world_nodes
             WHERE world_record_id = ?1 AND instr(search_text, ?2) > 0 AND kind IN ({})
             ORDER BY node_id",
            sql_placeholders(3, filters.kinds.len())
        );
        let mut stmt = tx.prepare(&sql)?;
        let mut p: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(filters.kinds.len() + 2);
        p.push(&record_id);
        p.push(&search);
        for kind in filters.kinds {
            p.push(kind);
        }
        let ids = stmt
            .query_map(rusqlite::params_from_iter(p), |r| r.get::<_, String>(0))?
            .collect::<Result<_, _>>()?;
        ids
    };

    // 2. One-item lookahead pager matching `page_claims` byte-for-byte.
    let mut counter = ViewByteCounter::new(query, &digest, &scan)?;
    let mut chosen_node_ids = BTreeSet::<String>::new();
    let mut chosen_edges = Vec::<GraphEdge>::new();
    let mut pending: Option<GraphClaim> = None;
    let mut has_more_claims = false;

    let try_commit_claim = |claim: GraphClaim,
                            would_truncate: bool,
                            chosen_node_ids: &mut BTreeSet<String>,
                            chosen_edges: &mut Vec<GraphEdge>,
                            counter: &mut ViewByteCounter,
                            node_cache: &HashMap<String, Option<GraphNode>>,
                            node_bytes_cache: &mut HashMap<String, usize>|
     -> KnowledgeResult<bool> {
        if chosen_edges.len() as u32 >= edge_limit {
            return Ok(false);
        }
        let mut new_nodes = BTreeSet::<&str>::new();
        for endpoint in &claim.endpoints {
            if !chosen_node_ids.contains(endpoint.node_id.as_str()) {
                new_nodes.insert(endpoint.node_id.as_str());
            }
        }
        if (chosen_node_ids.len() + new_nodes.len()) as u32 > node_limit {
            if chosen_edges.is_empty() {
                return Err(KnowledgeError::ItemTooLarge);
            }
            return Ok(false);
        }
        let mut extra_nodes_bytes = 0usize;
        for id in &new_nodes {
            let len = if let Some(&cached) = node_bytes_cache.get(*id) {
                cached
            } else {
                let node = node_cache[*id].as_ref().expect("verified endpoint node");
                let len = ViewByteCounter::node_bytes(node)?;
                node_bytes_cache.insert((*id).to_owned(), len);
                len
            };
            extra_nodes_bytes += len;
        }
        let edge = edge_from_claim(&claim, false);
        let edge_bytes = ViewByteCounter::edge_bytes(&edge)?;
        let cursor = would_truncate.then(|| {
            encode_cursor(
                &query.record_id,
                &query.revision_id,
                &filter_hash,
                mode,
                &claim.id,
            )
        });
        let total_bytes = counter.projected_bytes(
            new_nodes.len(),
            extra_nodes_bytes,
            1,
            edge_bytes,
            cursor.as_deref(),
            would_truncate,
        )?;
        if total_bytes as u32 > byte_limit {
            if chosen_edges.is_empty() {
                return Err(KnowledgeError::ItemTooLarge);
            }
            return Ok(false);
        }
        for id in &new_nodes {
            chosen_node_ids.insert((*id).to_owned());
        }
        chosen_edges.push(edge);
        counter.commit(new_nodes.len(), extra_nodes_bytes, 1, edge_bytes);
        Ok(true)
    };

    let verify_and_feed = |body_json: &str,
                           node_cache: &mut HashMap<String, Option<GraphNode>>,
                           node_bytes_cache: &mut HashMap<String, usize>,
                           chosen_node_ids: &mut BTreeSet<String>,
                           chosen_edges: &mut Vec<GraphEdge>,
                           counter: &mut ViewByteCounter,
                           pending: &mut Option<GraphClaim>,
                           has_more_claims: &mut bool|
     -> KnowledgeResult<bool> {
        let mut claim: GraphClaim = from_json(body_json)?;
        super::world_corrections::authenticate(
            tx,
            &query.loupist_id,
            std::slice::from_mut(&mut claim),
        )?;
        if !super::world_filter::claim_matches(&claim, &filters) {
            return Ok(false);
        }
        for endpoint in &claim.endpoints {
            if !hydrate_node(&endpoint.node_id, node_cache)? {
                return Ok(false);
            }
            let node = node_cache[&endpoint.node_id].as_ref().expect("hydrated");
            if !filters.kinds.is_empty() && !filters.kinds.contains(&node.kind) {
                return Ok(false);
            }
        }
        if !search.is_empty()
            && !super::world_filter::claim_matches_search(&claim, &search)
            && !claim.endpoints.iter().any(|endpoint| {
                node_cache[&endpoint.node_id]
                    .as_ref()
                    .is_some_and(|node| super::world_filter::node_matches(node, &search))
            })
        {
            return Ok(false);
        }
        // `claim` passed all filters! Feed into 1-item lookahead pager.
        if let Some(prev) = pending.take() {
            if !try_commit_claim(
                prev,
                true,
                chosen_node_ids,
                chosen_edges,
                counter,
                node_cache,
                node_bytes_cache,
            )? {
                *has_more_claims = true;
                return Ok(true);
            }
            if chosen_edges.len() as u32 >= edge_limit {
                *has_more_claims = true;
                return Ok(true);
            }
        }
        *pending = Some(claim);
        Ok(false)
    };

    if !search.is_empty() && search_node_ids.len() <= 200 {
        // Targeted index path: touching claims of matched nodes + search-text matching claims.
        let mut candidate_claim_ids = BTreeSet::<String>::new();
        for chunk in search_node_ids.chunks(QUERY_SQL_IN_CHUNK) {
            let (sql, has_after) = if after.is_some() {
                (
                    format!(
                        "SELECT DISTINCT claim_id
                         FROM knowledge_world_claim_endpoints INDEXED BY knowledge_world_claim_endpoints_by_node
                         WHERE world_record_id = ?1 AND claim_id > ?2 AND node_id IN ({})",
                        sql_placeholders(3, chunk.len())
                    ),
                    true,
                )
            } else {
                (
                    format!(
                        "SELECT DISTINCT claim_id
                         FROM knowledge_world_claim_endpoints INDEXED BY knowledge_world_claim_endpoints_by_node
                         WHERE world_record_id = ?1 AND node_id IN ({})",
                        sql_placeholders(2, chunk.len())
                    ),
                    false,
                )
            };
            let mut stmt = tx.prepare(&sql)?;
            let mut p: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(chunk.len() + 2);
            p.push(&record_id);
            let after_str = after.as_deref().unwrap_or("");
            if has_after {
                p.push(&after_str);
            }
            for id in chunk {
                p.push(id);
            }
            let rows = stmt.query_map(rusqlite::params_from_iter(p), |r| r.get::<_, String>(0))?;
            for row in rows {
                candidate_claim_ids.insert(row?);
            }
        }
        {
            // Covering index scan on `knowledge_world_claims_search` (no `body_json` read).
            if let Some(last) = after.as_deref() {
                let mut stmt = tx.prepare_cached(
                    "SELECT claim_id FROM knowledge_world_claims
                     WHERE world_record_id = ?1 AND claim_id > ?2 AND instr(search_text, ?3) > 0",
                )?;
                let rows =
                    stmt.query_map(params![record_id, last, &search], |r| r.get::<_, String>(0))?;
                for row in rows {
                    candidate_claim_ids.insert(row?);
                }
            } else {
                let mut stmt = tx.prepare_cached(
                    "SELECT claim_id FROM knowledge_world_claims
                     WHERE world_record_id = ?1 AND instr(search_text, ?2) > 0",
                )?;
                let rows =
                    stmt.query_map(params![record_id, &search], |r| r.get::<_, String>(0))?;
                for row in rows {
                    candidate_claim_ids.insert(row?);
                }
            }
        }
        let mut claim_stmt = tx.prepare_cached(
            "SELECT relation, status, body_json FROM knowledge_world_claims
             WHERE world_record_id = ?1 AND claim_id = ?2",
        )?;
        for claim_id in &candidate_claim_ids {
            let Some((relation, status_str, body_json)) = claim_stmt
                .query_row(params![record_id, claim_id], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                })
                .optional()?
            else {
                continue;
            };
            if !filters.relations.is_empty() && !filters.relations.contains(&relation) {
                continue;
            }
            if !filters.statuses.is_empty()
                && !filters.statuses.contains(&ClaimStatus::parse(&status_str)?)
            {
                continue;
            }
            if verify_and_feed(
                &body_json,
                &mut node_cache,
                &mut node_bytes_cache,
                &mut chosen_node_ids,
                &mut chosen_edges,
                &mut counter,
                &mut pending,
                &mut has_more_claims,
            )? {
                break;
            }
        }
    } else {
        // Streaming PK-ordered path: browse (`search.is_empty()`) or broad search (> 200 node hits).
        let search_node_set: HashSet<&str> = search_node_ids.iter().map(String::as_str).collect();
        let (sql, has_after) = if after.is_some() {
            (
                "SELECT relation, status, source_node_id, target_node_id, endpoint_count, search_text, body_json
                 FROM knowledge_world_claims
                 WHERE world_record_id = ?1 AND claim_id > ?2
                 ORDER BY claim_id ASC",
                true,
            )
        } else {
            (
                "SELECT relation, status, source_node_id, target_node_id, endpoint_count, search_text, body_json
                 FROM knowledge_world_claims
                 WHERE world_record_id = ?1
                 ORDER BY claim_id ASC",
                false,
            )
        };
        let mut stmt = tx.prepare_cached(sql)?;
        let mut rows = if has_after {
            stmt.query(params![record_id, after.as_deref().unwrap_or("")])?
        } else {
            stmt.query([record_id])?
        };
        while let Some(row) = rows.next()? {
            let relation: String = row.get(0)?;
            if !filters.relations.is_empty() && !filters.relations.contains(&relation) {
                continue;
            }
            let status_str: String = row.get(1)?;
            if !filters.statuses.is_empty()
                && !filters.statuses.contains(&ClaimStatus::parse(&status_str)?)
            {
                continue;
            }
            if !search.is_empty() {
                let endpoint_count: i64 = row.get(4)?;
                let search_text: String = row.get(5)?;
                if endpoint_count <= 2 && !search_text.contains(&search) {
                    let src: Option<String> = row.get(2)?;
                    let dst: Option<String> = row.get(3)?;
                    let touches = src
                        .as_deref()
                        .is_some_and(|id| search_node_set.contains(id))
                        || dst
                            .as_deref()
                            .is_some_and(|id| search_node_set.contains(id));
                    if !touches {
                        continue;
                    }
                }
            }
            let body_json: String = row.get(6)?;
            if verify_and_feed(
                &body_json,
                &mut node_cache,
                &mut node_bytes_cache,
                &mut chosen_node_ids,
                &mut chosen_edges,
                &mut counter,
                &mut pending,
                &mut has_more_claims,
            )? {
                break;
            }
        }
    }

    if !has_more_claims {
        if let Some(last) = pending.take() {
            if !try_commit_claim(
                last,
                false,
                &mut chosen_node_ids,
                &mut chosen_edges,
                &mut counter,
                &node_cache,
                &mut node_bytes_cache,
            )? {
                has_more_claims = true;
            }
        }
    }

    // 3. Node fallback when 0 claims matched and search or kinds filter is present without claim filters.
    let mut node_cursor = None;
    let claim_filter = !filters.relations.is_empty()
        || !filters.binding_roles.is_empty()
        || !filters.statuses.is_empty()
        || !filters.publication_times.is_empty()
        || filters.published_by.is_some();
    if chosen_edges.is_empty() && !claim_filter && (!search.is_empty() || !query.kinds.is_empty()) {
        let candidate_node_ids: Vec<String> = if !search.is_empty() {
            search_node_ids
                .into_iter()
                .filter(|id| after.as_deref().is_none_or(|last| id.as_str() > last))
                .collect()
        } else if filters.kinds.is_empty() {
            Vec::new()
        } else {
            let (sql, has_after) = if after.is_some() {
                (
                    format!(
                        "SELECT node_id FROM knowledge_world_nodes
                         WHERE world_record_id = ?1 AND node_id > ?2 AND kind IN ({})
                         ORDER BY node_id",
                        sql_placeholders(3, filters.kinds.len())
                    ),
                    true,
                )
            } else {
                (
                    format!(
                        "SELECT node_id FROM knowledge_world_nodes
                         WHERE world_record_id = ?1 AND kind IN ({})
                         ORDER BY node_id",
                        sql_placeholders(2, filters.kinds.len())
                    ),
                    false,
                )
            };
            let mut stmt = tx.prepare(&sql)?;
            let mut p: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(filters.kinds.len() + 2);
            p.push(&record_id);
            let after_str = after.as_deref().unwrap_or("");
            if has_after {
                p.push(&after_str);
            }
            for kind in filters.kinds {
                p.push(kind);
            }
            let ids = stmt
                .query_map(rusqlite::params_from_iter(p), |r| r.get::<_, String>(0))?
                .collect::<Result<_, _>>()?;
            ids
        };
        let mut pending_node: Option<String> = None;
        let mut has_more_nodes = false;
        let try_commit_node = |id: String,
                               would_truncate: bool,
                               chosen_node_ids: &mut BTreeSet<String>,
                               counter: &mut ViewByteCounter,
                               node_cache: &HashMap<String, Option<GraphNode>>,
                               node_bytes_cache: &mut HashMap<String, usize>|
         -> KnowledgeResult<bool> {
            if chosen_node_ids.len() as u32 >= node_limit {
                return Ok(false);
            }
            let len = if let Some(&cached) = node_bytes_cache.get(&id) {
                cached
            } else {
                let node = node_cache[&id].as_ref().expect("verified node");
                let len = ViewByteCounter::node_bytes(node)?;
                node_bytes_cache.insert(id.clone(), len);
                len
            };
            let cursor = would_truncate.then(|| {
                encode_cursor(
                    &query.record_id,
                    &query.revision_id,
                    &filter_hash,
                    mode,
                    &id,
                )
            });
            let total = counter.projected_bytes(1, len, 0, 0, cursor.as_deref(), would_truncate)?;
            if total as u32 > byte_limit {
                if chosen_node_ids.is_empty() {
                    return Err(KnowledgeError::ItemTooLarge);
                }
                return Ok(false);
            }
            chosen_node_ids.insert(id);
            counter.commit(1, len, 0, 0);
            Ok(true)
        };
        for id in candidate_node_ids {
            if !hydrate_node(&id, &mut node_cache)? {
                continue;
            }
            let node = node_cache[&id].as_ref().expect("hydrated");
            if (!filters.kinds.is_empty() && !filters.kinds.contains(&node.kind))
                || (!search.is_empty() && !super::world_filter::node_matches(node, &search))
            {
                continue;
            }
            if let Some(prev) = pending_node.take() {
                if !try_commit_node(
                    prev,
                    true,
                    &mut chosen_node_ids,
                    &mut counter,
                    &node_cache,
                    &mut node_bytes_cache,
                )? {
                    has_more_nodes = true;
                    break;
                }
                if chosen_node_ids.len() as u32 >= node_limit {
                    has_more_nodes = true;
                    break;
                }
            }
            pending_node = Some(id);
        }
        if !has_more_nodes {
            if let Some(last) = pending_node.take() {
                if !try_commit_node(
                    last,
                    false,
                    &mut chosen_node_ids,
                    &mut counter,
                    &node_cache,
                    &mut node_bytes_cache,
                )? {
                    has_more_nodes = true;
                }
            }
        }
        if has_more_nodes {
            node_cursor = chosen_node_ids.iter().next_back().cloned();
        }
    }

    let truncated = has_more_claims || node_cursor.is_some();
    let next_cursor = if let Some(node_id) = node_cursor {
        Some(encode_cursor(
            &query.record_id,
            &query.revision_id,
            &filter_hash,
            mode,
            &node_id,
        ))
    } else if truncated {
        chosen_edges.last().map(|edge| {
            encode_cursor(
                &query.record_id,
                &query.revision_id,
                &filter_hash,
                mode,
                &edge.id,
            )
        })
    } else {
        None
    };
    let chosen_nodes: BTreeMap<&str, &GraphNode> = chosen_node_ids
        .iter()
        .filter_map(|id| Some((id.as_str(), node_cache.get(id)?.as_ref()?)))
        .collect();
    Ok(assemble_view(
        query,
        &digest,
        &chosen_nodes,
        &chosen_edges,
        next_cursor,
        truncated,
        &scan,
    ))
}

// The sealed query binds its cursor digest and independent node, edge, and byte limits.
#[allow(clippy::too_many_arguments)]
fn page_claims(
    query: &WorldGraphQuery,
    body: &WorldSnapshotBody,
    (nodes_scanned, claims_scanned): (usize, usize),
    digest: &str,
    filter_hash: &str,
    mode: &str,
    after: Option<&str>,
    node_limit: u32,
    edge_limit: u32,
    byte_limit: u32,
) -> KnowledgeResult<WorldGraphView> {
    let scan = QueryScan {
        strategy: "sealed_snapshot_json".to_string(),
        nodes_scanned: u32::try_from(nodes_scanned).unwrap_or(u32::MAX),
        claims_scanned: u32::try_from(claims_scanned).unwrap_or(u32::MAX),
    };
    let filtered = filter_world(body, &world_filters(query));
    let (mut nodes_by_id, mut claims) = if let Some(center) = &query.center_claim_id {
        (
            body.nodes
                .iter()
                .map(|node| (node.id.as_str(), node))
                .collect(),
            body.claims
                .iter()
                .filter(|claim| &claim.id == center)
                .collect::<Vec<_>>(),
        )
    } else {
        (filtered.nodes, filtered.claims)
    };
    if let Some(center) = &query.center_node_id {
        validate_token(center, 128, "node id is invalid")?;
        if let Some(node) = body.nodes.iter().find(|node| &node.id == center) {
            nodes_by_id.insert(node.id.as_str(), node);
        } else if query.as_of.is_none() {
            return Err(KnowledgeError::NotFound);
        }
    }
    if let Some(center) = &query.center_claim_id {
        validate_token(center, 128, "claim id is invalid")?;
        if query.as_of.is_none() && !body.claims.iter().any(|claim| &claim.id == center) {
            return Err(KnowledgeError::NotFound);
        }
    }
    if let Some(center) = &query.center_node_id {
        claims.retain(|claim| {
            claim
                .endpoints
                .iter()
                .any(|endpoint| &endpoint.node_id == center)
        });
    }
    claims.sort_by(|left, right| left.id.cmp(&right.id));
    if let Some(last) = after {
        claims.retain(|claim| claim.id.as_str() > last);
    }
    let mut counter = ViewByteCounter::new(query, digest, &scan)?;
    let mut chosen_nodes = BTreeMap::new();
    if let Some(node) = query
        .center_node_id
        .as_deref()
        .and_then(|id| nodes_by_id.get(id))
    {
        chosen_nodes.insert(node.id.as_str(), *node);
        let len = ViewByteCounter::node_bytes(node)?;
        counter.commit(1, len, 0, 0);
    }
    let mut chosen_edges = Vec::new();
    for claim in &claims {
        if chosen_edges.len() as u32 >= edge_limit {
            break;
        }
        let mut new_nodes = BTreeMap::new();
        for endpoint in &claim.endpoints {
            let id = endpoint.node_id.as_str();
            if !chosen_nodes.contains_key(id) {
                new_nodes.entry(id).or_insert(nodes_by_id[id]);
            }
        }
        if (chosen_nodes.len() + new_nodes.len()) as u32 > node_limit {
            if chosen_edges.is_empty() && query.center_node_id.is_none() {
                return Err(KnowledgeError::ItemTooLarge);
            }
            break;
        }
        let mut extra_nodes_bytes = 0usize;
        for node in new_nodes.values() {
            extra_nodes_bytes += ViewByteCounter::node_bytes(node)?;
        }
        let edge = edge_from_claim(claim, query.as_of.is_some());
        let edge_bytes = ViewByteCounter::edge_bytes(&edge)?;
        let would_truncate = claims.len() > chosen_edges.len() + 1;
        let cursor = would_truncate.then(|| {
            encode_cursor(
                &query.record_id,
                &query.revision_id,
                filter_hash,
                mode,
                &claim.id,
            )
        });
        let total_bytes = counter.projected_bytes(
            new_nodes.len(),
            extra_nodes_bytes,
            1,
            edge_bytes,
            cursor.as_deref(),
            would_truncate,
        )?;
        if total_bytes as u32 > byte_limit {
            if chosen_edges.is_empty() {
                return Err(KnowledgeError::ItemTooLarge);
            }
            break;
        }
        chosen_nodes.extend(new_nodes);
        chosen_edges.push(edge);
        counter.commit(
            chosen_nodes.len() - counter.node_count,
            extra_nodes_bytes,
            1,
            edge_bytes,
        );
    }
    let mut node_cursor = None;
    if chosen_edges.is_empty()
        && query.center_node_id.is_none()
        && query.center_claim_id.is_none()
        && (!query.search.trim().is_empty() || !query.kinds.is_empty())
    {
        let mut ids: Vec<_> = nodes_by_id.keys().copied().collect();
        if let Some(last) = after {
            ids.retain(|id| *id > last);
        }
        let available = ids.len();
        for id in ids {
            if chosen_nodes.len() as u32 >= node_limit {
                break;
            }
            let node = nodes_by_id[id];
            let node_bytes = ViewByteCounter::node_bytes(node)?;
            let would_truncate = chosen_nodes.len() + 1 < available;
            let cursor = would_truncate.then(|| {
                encode_cursor(&query.record_id, &query.revision_id, filter_hash, mode, id)
            });
            let total_bytes =
                counter.projected_bytes(1, node_bytes, 0, 0, cursor.as_deref(), would_truncate)?;
            if total_bytes as u32 > byte_limit {
                if chosen_nodes.is_empty() {
                    return Err(KnowledgeError::ItemTooLarge);
                }
                break;
            }
            chosen_nodes.insert(id, node);
            counter.commit(1, node_bytes, 0, 0);
        }
        if chosen_nodes.len() < available {
            node_cursor = chosen_nodes.keys().next_back().map(|id| id.to_string());
        }
    }
    if chosen_edges.is_empty() && query.center_node_id.is_some() {
        let total_bytes = counter.projected_bytes(0, 0, 0, 0, None, false)?;
        if total_bytes as u32 > byte_limit {
            return Err(KnowledgeError::ItemTooLarge);
        }
    }
    let truncated = chosen_edges.len() < claims.len() || node_cursor.is_some();
    let next_cursor = if let Some(node_id) = node_cursor {
        Some(encode_cursor(
            &query.record_id,
            &query.revision_id,
            filter_hash,
            mode,
            &node_id,
        ))
    } else if truncated {
        chosen_edges.last().map(|edge| {
            encode_cursor(
                &query.record_id,
                &query.revision_id,
                filter_hash,
                mode,
                &edge.id,
            )
        })
    } else {
        None
    };
    Ok(assemble_view(
        query,
        digest,
        &chosen_nodes,
        &chosen_edges,
        next_cursor,
        truncated,
        &scan,
    ))
}

fn edge_from_claim(claim: &GraphClaim, projected: bool) -> GraphEdge {
    let (ended, end) = if projected {
        crate::commands::knowledge::as_of::projected_end_fields(claim)
    } else {
        let (ended, end) = super::world_changes::ended_fields(claim);
        (ended.then_some(true), end)
    };
    let marks = super::world_corrections::ViewMarks::of(claim);
    let mut visible = claim.clone();
    visible
        .qualifiers
        .retain(|q| !super::model::is_user_correction_qualifier(&q.key));
    GraphEdge {
        id: claim.id.clone(),
        relation: claim.relation.clone(),
        endpoints: claim.endpoints.clone(),
        status: claim.status,
        claim: visible,
        user_dispute: marks.dispute,
        user_keep_current: marks.keep_current,
        ended,
        end,
    }
}

fn assemble_view(
    query: &WorldGraphQuery,
    digest: &str,
    nodes: &std::collections::BTreeMap<&str, &GraphNode>,
    edges: &[GraphEdge],
    next_cursor: Option<String>,
    truncated: bool,
    scan: &QueryScan,
) -> WorldGraphView {
    WorldGraphView {
        source_targets: Default::default(),
        record_id: query.record_id.clone(),
        revision_id: query.revision_id.clone(),
        revision_digest: digest.to_string(),
        nodes: nodes
            .values()
            .map(|node| super::world_entity_corrections::GraphNodeView::from(*node))
            .collect(),
        edges: edges.to_vec(),
        next_cursor,
        coverage: GraphCoverage::SealedSnapshot,
        indexing_state: IndexingState::SnapshotOnly,
        truncated,
        scan: scan.clone(),
    }
}

pub(super) fn normalize_world(mut body: WorldSnapshotBody) -> KnowledgeResult<WorldSnapshotBody> {
    if body.nodes.len() > MAX_WORLD_NODES || body.claims.len() > MAX_WORLD_CLAIMS {
        return Err(KnowledgeError::Invalid("world snapshot is too large"));
    }
    if body.annotations.len() > 500 {
        return Err(KnowledgeError::Invalid("world snapshot is too large"));
    }
    let mut node_ids = BTreeSet::new();
    for node in &mut body.nodes {
        validate_token(&node.id, 128, "node id is invalid")?;
        if !node_ids.insert(node.id.clone()) {
            return Err(KnowledgeError::Invalid("node id is duplicated"));
        }
        validate_text(&node.name, 200, false, "node name is invalid")?;
        validate_text(
            &node.description,
            4_000,
            true,
            "node description is invalid",
        )?;
        validate_token(&node.kind, 128, "node kind is invalid")?;
        validate_token(&node.source_role, 64, "source role is invalid")?;
        if node.aliases.len() > 16 {
            return Err(KnowledgeError::Invalid("node aliases are invalid"));
        }
        for alias in &node.aliases {
            validate_text(alias, 200, false, "node alias is invalid")?;
        }
        node.aliases.sort();
        node.aliases.dedup();
        if node.properties.len() > 32 {
            return Err(KnowledgeError::Invalid("node properties are invalid"));
        }
        for (key, value) in &mut node.properties {
            validate_token(key, 64, "property key is invalid")?;
            *value = canonical_property(value)?;
        }
    }
    let mut claim_ids = BTreeSet::new();
    for claim in &mut body.claims {
        validate_token(&claim.id, 128, "claim id is invalid")?;
        if !claim_ids.insert(claim.id.clone()) {
            return Err(KnowledgeError::Invalid("claim id is duplicated"));
        }
        validate_text(
            &claim.proposition,
            8_000,
            false,
            "claim proposition is invalid",
        )?;
        validate_text(
            &claim.attribution,
            500,
            false,
            "claim attribution is invalid",
        )?;
        validate_token(&claim.relation, 64, "relation is invalid")?;
        if claim.endpoints.is_empty() || claim.endpoints.len() > 16 {
            return Err(KnowledgeError::Invalid("claim endpoints are invalid"));
        }
        let mut seen_endpoints = BTreeSet::new();
        for endpoint in &claim.endpoints {
            validate_token(&endpoint.role, 64, "endpoint role is invalid")?;
            if !node_ids.contains(&endpoint.node_id) {
                return Err(KnowledgeError::Invalid("claim endpoint is unknown"));
            }
            if !seen_endpoints.insert((endpoint.node_id.clone(), endpoint.role.clone())) {
                return Err(KnowledgeError::Invalid("claim endpoint is duplicated"));
            }
        }
        if claim.qualifiers.len() > 16 || claim.evidence.len() > 32 {
            return Err(KnowledgeError::Invalid("claim qualifiers are invalid"));
        }
        let mut qualifier_keys = BTreeSet::new();
        let mut conflicts = BTreeSet::new();
        for qualifier in &claim.qualifiers {
            validate_token(&qualifier.key, 64, "qualifier key is invalid")?;
            let max_bytes = if qualifier.key == super::world_figures::FIGURE {
                super::world_figures::FIGURE_QUALIFIER_MAX_BYTES
            } else {
                512
            };
            validate_text(
                &qualifier.value,
                max_bytes,
                true,
                "qualifier value is invalid",
            )?;
            if qualifier.key == super::world_figures::FIGURE
                && super::world_figures::Figure::from_qualifier(&qualifier.value).is_none()
            {
                return Err(KnowledgeError::Invalid("figure qualifier is invalid"));
            }
            match qualifier.key.as_str() {
                CONFLICTS_WITH_CLAIM => {
                    validate_token(&qualifier.value, 128, "conflicting claim is invalid")?;
                    if qualifier.value == claim.id
                        || !conflicts.insert(qualifier.value.as_str())
                        || conflicts.len() > 4
                    {
                        return Err(KnowledgeError::Invalid(
                            "conflicting claim is duplicated or exceeds the limit",
                        ));
                    }
                    continue;
                }
                key if SPAN_QUALIFIERS.contains(&key) => {
                    validate_knowledge_id(&qualifier.value, "spn")?
                }
                SUPERSEDED_BY_CLAIM => {
                    validate_token(&qualifier.value, 128, "ending claim is invalid")?
                }
                END_BASIS if !matches!(qualifier.value.as_str(), "reference" | "stated") => {
                    return Err(KnowledgeError::Invalid("claim ending basis is invalid"));
                }
                _ => {}
            }
            if !qualifier_keys.insert(qualifier.key.as_str()) {
                return Err(KnowledgeError::Invalid("qualifier key is duplicated"));
            }
        }
        for evidence in &claim.evidence {
            validate_knowledge_id(&evidence.span_id, "spn")?;
            validate_text(
                &evidence.attribution,
                500,
                false,
                "evidence attribution is invalid",
            )?;
        }
        if let Some(recorded) = claim.recorded_at_ms {
            validate_time(recorded)?;
        }
        if let Some(time) = &mut claim.publication_time {
            *time = validate_time_point(time)?;
        }
        if let Some(time) = &mut claim.effective_time {
            *time = validate_time_point(time)?;
        }
        if let Some(time) = &mut claim.valid_at {
            *time = validate_time_point(time)?;
        }
        if let Some(time) = &mut claim.invalid_at {
            *time = validate_time_point(time)?;
        }
        if let Some(time) = &mut claim.expired_at {
            *time = validate_time_point(time)?;
        }
    }
    let mut topics = BTreeSet::new();
    for annotation in &mut body.annotations {
        validate_token(&annotation.topic_id, 128, "topic id is invalid")?;
        if !topics.insert(annotation.topic_id.clone()) {
            return Err(KnowledgeError::Invalid("topic id is duplicated"));
        }
        validate_text(&annotation.markdown, 100_000, true, "annotation is invalid")?;
        if annotation.source_span_ids.len() > 32 {
            return Err(KnowledgeError::Invalid("annotation spans are invalid"));
        }
        for span_id in &annotation.source_span_ids {
            validate_knowledge_id(span_id, "spn")?;
        }
        annotation.source_span_ids.sort();
        annotation.source_span_ids.dedup();
    }
    body.nodes.sort_by(|left, right| left.id.cmp(&right.id));
    body.claims.sort_by(|left, right| left.id.cmp(&right.id));
    body.annotations
        .sort_by(|left, right| left.topic_id.cmp(&right.topic_id));
    body.relation_vocabulary = relation_vocabulary(&body.claims);
    Ok(body)
}

pub(super) fn relation_vocabulary(claims: &[GraphClaim]) -> Vec<super::model::RelationCount> {
    use std::collections::BTreeMap;
    let mut counts: BTreeMap<&str, super::model::RelationCount> = BTreeMap::new();
    for claim in claims.iter().filter(|claim| claim.connects_names()) {
        let entry =
            counts
                .entry(claim.relation.as_str())
                .or_insert_with(|| super::model::RelationCount {
                    relation: claim.relation.clone(),
                    claims: 0,
                    last_recorded_at_ms: None,
                });
        entry.claims += 1;
        if claim.recorded_at_ms > entry.last_recorded_at_ms {
            entry.last_recorded_at_ms = claim.recorded_at_ms;
        }
    }
    let mut rows: Vec<_> = counts.into_values().collect();
    rows.sort_by(|left, right| {
        right
            .claims
            .cmp(&left.claims)
            .then(left.relation.cmp(&right.relation))
    });
    rows
}

pub(super) fn validate_world_dependencies(
    tx: &Transaction<'_>,
    loupist_id: &str,
    dependencies: &[EvidenceRevision],
) -> KnowledgeResult<Vec<EvidenceRevision>> {
    let dependencies = normalize_dependencies(dependencies, RecordKind::World)?;
    for dependency in &dependencies {
        let module = require_record(tx, loupist_id, &dependency.record_id)?;
        let head = module
            .head_revision_id
            .as_deref()
            .ok_or(KnowledgeError::NotFound)?;
        let revision = super::revision::load_revision(tx, head)?;
        if revision.revision_digest != dependency.revision_digest {
            return Err(KnowledgeError::NotFound);
        }
        let matches = matches!(
            (dependency.role, revision.kind),
            (DependencyRole::WorldSource, RecordKind::Source)
                | (DependencyRole::ComposedWorld, RecordKind::World)
        );
        if !matches {
            return Err(KnowledgeError::Invalid(
                "world dependency target is invalid",
            ));
        }
    }
    Ok(dependencies)
}

pub(super) fn insert_snapshot(
    tx: &Transaction<'_>,
    snapshot_id: &str,
    record_id: &str,
    revision_id: &str,
    revision_digest: &str,
    snapshot_json: &str,
    at_ms: i64,
) -> KnowledgeResult<()> {
    ensure_world_snapshot_fits(
        tx,
        snapshot_json.len(),
        &[
            snapshot_id.len(),
            record_id.len(),
            revision_id.len(),
            revision_digest.len(),
        ],
    )?;
    tx.execute(
        "INSERT INTO knowledge_world_snapshots (
            snapshot_id, record_id, revision_id, revision_digest, snapshot_json, created_at_ms
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            snapshot_id,
            record_id,
            revision_id,
            revision_digest,
            snapshot_json,
            at_ms
        ],
    )?;
    Ok(())
}

pub(super) fn authorize_spans(
    tx: &Transaction<'_>,
    loupist_id: &str,
    body: &WorldSnapshotBody,
) -> KnowledgeResult<()> {
    let mut authorized = BTreeSet::new();
    for claim in &body.claims {
        for span in claim
            .evidence
            .iter()
            .map(|item| item.span_id.as_str())
            .chain(span_qualifiers(claim))
        {
            if authorized.insert(span) {
                super::source::require_any_visible_span(tx, loupist_id, span)?;
            }
        }
    }
    for annotation in &body.annotations {
        for span_id in &annotation.source_span_ids {
            if authorized.insert(span_id.as_str()) {
                super::source::require_any_visible_span(tx, loupist_id, span_id)?;
            }
        }
    }
    Ok(())
}

fn world_filters(query: &WorldGraphQuery) -> WorldFilters<'_> {
    WorldFilters {
        search: &query.search,
        kinds: &query.kinds,
        relations: &query.relations,
        binding_roles: &query.binding_roles,
        statuses: &query.statuses,
        publication_times: &query.publication_times,
        published_by: query.as_of.as_deref(),
    }
}

fn encode_cursor(
    record_id: &str,
    revision_id: &str,
    filter_hash: &str,
    mode: &str,
    last_claim_id: &str,
) -> String {
    format!("v1|{record_id}|{revision_id}|{filter_hash}|{mode}|{last_claim_id}")
}

fn decode_cursor(
    cursor: &str,
    record_id: &str,
    revision_id: &str,
    filter_hash: &str,
    mode: &str,
) -> KnowledgeResult<String> {
    let mut parts = cursor.splitn(6, '|');
    match (
        parts.next(),
        parts.next(),
        parts.next(),
        parts.next(),
        parts.next(),
        parts.next(),
    ) {
        (
            Some("v1"),
            Some(cursor_module),
            Some(cursor_revision),
            Some(cursor_filter),
            Some(cursor_mode),
            Some(last),
        ) if cursor_module == record_id
            && cursor_revision == revision_id
            && cursor_filter == filter_hash
            && cursor_mode == mode
            && !last.is_empty() =>
        {
            Ok(last.to_string())
        }
        _ => Err(KnowledgeError::CursorStale),
    }
}

fn canonical_property(value: &serde_json::Value) -> KnowledgeResult<serde_json::Value> {
    let canonical = super::canonical::canonicalize_json_text(&canonical_string(value))?;
    if canonical.len() > 4_096 {
        return Err(KnowledgeError::Invalid("node properties are invalid"));
    }
    from_json(&canonical)
}

#[cfg(test)]
mod span_qualifier_tests {
    use super::super::*;

    const AT: i64 = 1_700_000_000_000;

    fn claim(qualifiers: Vec<Qualifier>) -> GraphClaim {
        GraphClaim {
            id: "x".into(),
            proposition: "Aurelia Tecnologia reports Q1 revenue".into(),
            attribution: "filing".into(),
            relation: "reports".into(),
            endpoints: vec![ClaimEndpoint {
                node_id: "firm".into(),
                role: "subject".into(),
            }],
            qualifiers,
            evidence: Vec::new(),
            status: ClaimStatus::Active,
            recorded_at_ms: Some(AT),
            publication_time: None,
            effective_time: None,
            valid_at: None,
            invalid_at: None,
            expired_at: None,
        }
    }

    fn seal(store: &KnowledgeStore, record: &str, span: &str) -> KnowledgeResult<WorldRevision> {
        store.seal_world(SealWorld {
            loupist_id: "loupist-a".into(),
            record_id: record.into(),
            expected_revision_id: None,
            at_ms: AT,
            nodes: vec![GraphNode {
                id: "firm".into(),
                name: "Aurelia Tecnologia".into(),
                aliases: Vec::new(),
                description: String::new(),
                kind: "company".into(),
                source_role: "subject".into(),
                properties: Default::default(),
            }],
            claims: vec![claim(vec![
                Qualifier {
                    key: REOPENED_AT.into(),
                    value: "2026-03-16".into(),
                },
                Qualifier {
                    key: REOPENED_BY_SPAN.into(),
                    value: span.into(),
                },
            ])],
            annotations: Vec::new(),
            dependencies: Vec::new(),
        })
    }

    #[test]
    fn a_world_seal_keeps_a_long_korean_and_japanese_figure() {
        use super::super::world_figures::{
            self, Basis, FigureProposal, FigureUnit, PeriodKind, Scope,
        };

        let metric = "연결기준영업이익".repeat(10);
        let period = "通期連結決算対象期間".repeat(8);
        let proposition = format!("{metric} was EUR 1.5 million.");
        let proposal = FigureProposal {
            index: 0,
            metric,
            period,
            period_kind: PeriodKind::FiscalYear,
            period_end: Some("2025".into()),
            basis: Basis::Actual,
            scope: Scope::Consolidated,
            value: 1.5,
            scale: 1_000_000.0,
            unit: FigureUnit::Amount,
            currency: Some("EUR".into()),
        };
        let figure = world_figures::keep(&proposition, &proposition, &proposal).unwrap();
        let value = figure.to_qualifier();
        assert!(value.len() > 512, "{} bytes", value.len());

        let directory = tempfile::tempdir().unwrap();
        let store = KnowledgeStore::open(directory.path().join("knowledge.sqlite")).unwrap();
        let record = store
            .create_record(CreateRecord {
                loupist_id: "loupist-a".into(),
                kind: RecordKind::World,
                title: "World".into(),
                at_ms: AT,
            })
            .unwrap();
        let mut report = claim(vec![Qualifier {
            key: world_figures::FIGURE.into(),
            value: value.clone(),
        }]);
        report.proposition = proposition;
        store
            .seal_world(SealWorld {
                loupist_id: "loupist-a".into(),
                record_id: record.record_id,
                expected_revision_id: None,
                at_ms: AT,
                nodes: vec![GraphNode {
                    id: "firm".into(),
                    name: "Aurelia Tecnologia".into(),
                    aliases: Vec::new(),
                    description: String::new(),
                    kind: "company".into(),
                    source_role: "subject".into(),
                    properties: Default::default(),
                }],
                claims: vec![report],
                annotations: Vec::new(),
                dependencies: Vec::new(),
            })
            .unwrap();
    }

    /// `reopened_by_span` names a Source span as `superseded_by_span` does: a
    /// malformed id and a span the owner cannot see are refused.
    #[test]
    fn a_reopening_span_is_checked_as_the_other_span_references_are() {
        let directory = tempfile::tempdir().unwrap();
        let store = KnowledgeStore::open(directory.path().join("knowledge.sqlite")).unwrap();
        let record = store
            .create_record(CreateRecord {
                loupist_id: "loupist-a".into(),
                kind: RecordKind::World,
                title: "World".into(),
                at_ms: AT,
            })
            .unwrap();
        assert!(matches!(
            seal(&store, &record.record_id, "not a span"),
            Err(KnowledgeError::Invalid(_))
        ));
        let unknown = mint_id("spn");
        assert!(seal(&store, &record.record_id, &unknown).is_err());
        let source = store
            .retain_new_source(RetainNewSource {
                origin: None,
                loupist_id: "loupist-a".into(),
                at_ms: AT,
                title: "Relatório trimestral".into(),
                source_class: SourceClass::PublisherDocument,
                origin_locator: "https://filings.example.test/q1".into(),
                provider_identity: "fixture".into(),
                authorship: Authorship::Publisher,
                coverage: Coverage::IncludedFull,
                origin_chat_id: None,
                request_ref: None,
                declared_digest: None,
                publication_time: None,
                material: Some(RetainMaterial {
                    media_type: "text/plain".into(),
                    role: RepresentationRole::Original,
                    document_id: "q1".into(),
                    parser_version: None,
                    parent_representation_id: None,
                    input_span_ids: Vec::new(),
                    bytes: b"Receita do 1T".to_vec(),
                    selector: Selector::ByteRange { start: 0, end: 13 },
                    context_note: "range".into(),
                }),
            })
            .unwrap();
        let span = source.span_id.unwrap();
        seal(&store, &record.record_id, &span).expect("a visible span is kept");
    }

    #[test]
    fn view_byte_counter_matches_full_canonical_serialization_and_pages_100_edges_fast() {
        use super::{
            assemble_view, canonical_string, edge_from_claim, encode_cursor, page_claims, to_value,
            ViewByteCounter,
        };
        use crate::knowledge::ClaimEndpoint;
        use std::collections::BTreeMap;

        let nodes: Vec<GraphNode> = (0..120)
            .map(|i| GraphNode {
                id: format!("n-{i:04}"),
                name: format!("Company \"{i}\" 한울"),
                aliases: vec![format!("T{i}"), format!("별칭-{i}")],
                description: format!("Supplier description {i} with \"quotes\" and unicode"),
                kind: "Organization".into(),
                source_role: "entity".into(),
                properties: Default::default(),
            })
            .collect();
        let claims: Vec<GraphClaim> = (0..120)
            .map(|i| GraphClaim {
                id: format!("c-{i:04}"),
                proposition: format!("Company {i} supplies Company {} in Q4", (i + 1) % 120),
                attribution: "Annual filing".into(),
                relation: "SUPPLIES".into(),
                endpoints: vec![
                    ClaimEndpoint {
                        node_id: format!("n-{:04}", i % 120),
                        role: "subject".into(),
                    },
                    ClaimEndpoint {
                        node_id: format!("n-{:04}", (i + 1) % 120),
                        role: "object".into(),
                    },
                ],
                qualifiers: Vec::new(),
                evidence: Vec::new(),
                status: ClaimStatus::Active,
                recorded_at_ms: Some(1_700_000_000_000 + i as i64),
                publication_time: None,
                effective_time: None,
                valid_at: None,
                invalid_at: None,
                expired_at: None,
            })
            .collect();
        let body = WorldSnapshotBody {
            nodes,
            claims,
            annotations: Vec::new(),
            relation_vocabulary: Vec::new(),
            temporal: WorldTemporal::default(),
        };
        let query = WorldGraphQuery {
            loupist_id: "loupist-a".into(),
            record_id: "rec_world".into(),
            revision_id: "rev_head".into(),
            center_node_id: None,
            center_claim_id: None,
            search: String::new(),
            kinds: Vec::new(),
            relations: Vec::new(),
            binding_roles: Vec::new(),
            statuses: Vec::new(),
            publication_times: Vec::new(),
            as_of: None,
            cursor: None,
            node_limit: Some(250),
            edge_limit: Some(100),
            byte_limit: Some(500_000),
        };
        let scan = QueryScan {
            strategy: "sealed_snapshot_json".into(),
            nodes_scanned: body.nodes.len() as u32,
            claims_scanned: body.claims.len() as u32,
        };
        let mut counter = ViewByteCounter::new(&query, "digest", &scan).unwrap();
        let mut chosen_nodes = BTreeMap::new();
        let mut chosen_edges = Vec::new();
        for (idx, claim) in body.claims.iter().take(15).enumerate() {
            let mut new_nodes = BTreeMap::new();
            for ep in &claim.endpoints {
                if !chosen_nodes.contains_key(ep.node_id.as_str()) {
                    let node = body.nodes.iter().find(|n| n.id == ep.node_id).unwrap();
                    new_nodes.entry(ep.node_id.as_str()).or_insert(node);
                }
            }
            let extra_nb: usize = new_nodes
                .values()
                .map(|n| ViewByteCounter::node_bytes(n).unwrap())
                .sum();
            let edge = edge_from_claim(claim, false);
            let eb = ViewByteCounter::edge_bytes(&edge).unwrap();
            for truncated in [false, true] {
                let cursor = truncated
                    .then(|| encode_cursor("rec_world", "rev_head", "hash", "browse", &claim.id));
                let predicted = counter
                    .projected_bytes(
                        new_nodes.len(),
                        extra_nb,
                        1,
                        eb,
                        cursor.as_deref(),
                        truncated,
                    )
                    .unwrap();
                let mut trial_nodes = chosen_nodes.clone();
                trial_nodes.extend(new_nodes.iter().map(|(k, v)| (*k, *v)));
                let mut trial_edges = chosen_edges.clone();
                trial_edges.push(edge.clone());
                let view = assemble_view(
                    &query,
                    "digest",
                    &trial_nodes,
                    &trial_edges,
                    cursor,
                    truncated,
                    &scan,
                );
                let actual = canonical_string(&to_value(&view).unwrap()).len();
                assert_eq!(
                    predicted, actual,
                    "mismatch at step {idx}, truncated={truncated}"
                );
            }
            chosen_nodes.extend(new_nodes);
            chosen_edges.push(edge);
            counter.commit(chosen_nodes.len() - counter.node_count, extra_nb, 1, eb);
        }

        // Measure 100-edge page latency (target < 20 ms).
        let started = std::time::Instant::now();
        let view = page_claims(
            &query,
            &body,
            (body.nodes.len(), body.claims.len()),
            "digest",
            "filter-hash",
            "browse",
            None,
            250,
            100,
            500_000,
        )
        .unwrap();
        let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(view.edges.len(), 100);
        assert!(view.truncated);
        assert!(view.next_cursor.is_some());
        let cap_ms = if cfg!(debug_assertions) { 200.0 } else { 20.0 };
        assert!(
            elapsed_ms < cap_ms,
            "page_claims(100 edges) took {elapsed_ms:.2} ms (budget < {cap_ms} ms)"
        );
    }

    #[test]
    fn whitespace_only_search_matches_snapshot_and_tables_on_claimless_world() {
        use crate::knowledge::world::reads::{test_switch, Reader};

        let dir = tempfile::tempdir().unwrap();
        let store =
            crate::knowledge::KnowledgeStore::open(dir.path().join("knowledge.sqlite")).unwrap();
        let created = store
            .create_record(crate::knowledge::CreateRecord {
                loupist_id: "loupist-a".into(),
                kind: crate::knowledge::RecordKind::World,
                title: "Claimless World".into(),
                at_ms: 1_000,
            })
            .unwrap();
        let body: WorldSnapshotBody = serde_json::from_value(serde_json::json!({
            "nodes": [
                {
                    "id": "n-alpha",
                    "name": "Alpha Corp",
                    "aliases": [],
                    "description": "",
                    "kind": "company",
                    "sourceRole": "entity",
                    "properties": {}
                },
                {
                    "id": "n-beta",
                    "name": "Beta Person",
                    "aliases": [],
                    "description": "",
                    "kind": "person",
                    "sourceRole": "entity",
                    "properties": {}
                }
            ],
            "claims": [],
            "annotations": []
        }))
        .unwrap();
        let sealed = store
            .seal_world(crate::knowledge::SealWorld {
                loupist_id: "loupist-a".into(),
                record_id: created.record_id.clone(),
                expected_revision_id: None,
                nodes: body.nodes,
                claims: body.claims,
                annotations: body.annotations,
                dependencies: Vec::new(),
                at_ms: 1_000,
            })
            .unwrap();

        store
            .read(|read| {
                for (search, kinds, expected_ids) in [
                    ("", vec![], vec![]),
                    (" ", vec![], vec![]),
                    (" \t\n ", vec![], vec![]),
                    (" ", vec!["company".to_string()], vec!["n-alpha"]),
                    (" alpha ", vec![], vec!["n-alpha"]),
                ] {
                    let q = WorldGraphQuery {
                        loupist_id: "loupist-a".into(),
                        record_id: created.record_id.clone(),
                        revision_id: sealed.revision_id.clone(),
                        center_node_id: None,
                        center_claim_id: None,
                        search: search.into(),
                        kinds,
                        relations: Vec::new(),
                        binding_roles: Vec::new(),
                        statuses: Vec::new(),
                        publication_times: Vec::new(),
                        as_of: None,
                        cursor: None,
                        node_limit: Some(50),
                        edge_limit: Some(50),
                        byte_limit: Some(256_000),
                    };
                    let (snap_view, snap_decisions) =
                        test_switch::decisions(&created.record_id, || {
                            test_switch::on_snapshot(&created.record_id, || {
                                read.query_world(q.clone()).unwrap()
                            })
                        });
                    let (sql_view, sql_decisions) =
                        test_switch::decisions(&created.record_id, || read.query_world(q).unwrap());
                    assert_eq!(snap_decisions, vec![(Reader::WorldQuery, false)]);
                    assert_eq!(sql_decisions, vec![(Reader::WorldQuery, true)]);
                    assert_eq!(
                        serde_json::to_vec(&sql_view).unwrap(),
                        serde_json::to_vec(&snap_view).unwrap(),
                        "parity mismatch for search={search:?}"
                    );
                    let actual_ids: Vec<&str> =
                        sql_view.nodes.iter().map(|n| n.id.as_str()).collect();
                    assert_eq!(actual_ids, expected_ids, "search={search:?}");
                }
                Ok(())
            })
            .unwrap();
    }
}
