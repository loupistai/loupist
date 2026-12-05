//! The six extraction stages of Graphiti 0.30.1 `add_episode`, with the worker's
//! hooks: names are never merged without the resolver, temporal bounds come only
//! from full-source extraction, one attribute call per episode, and edge
//! resolutions are batched.
//!
//! 1. extract entities (`extract_nodes.extract_text`)
//! 2. resolve entities (name-vector candidates, `dedupe_nodes.nodes`), where
//!    the host's identifying codes overrule the model ([`entity_codes`])
//! 3. extract relations (`extract_edges.edge`)
//! 4. resolve relations (same-endpoint duplicates, hybrid invalidation
//!    candidates, `dedupe_edges.resolve_edge`, temporal rules)
//! 5. attributes (the worker's batch prompt)
//! 6. summaries (Graphiti's fact-append rule, `extract_summaries_batch`)
//!
//! Searches read the World as it stood before the episode, as Graphiti's did
//! against Neo4j; nothing here writes. Node and edge values are an arena so a
//! resolved candidate is one shared object, as in Graphiti.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::bridge::{
    Bridge, LlmCall, Stop, StopResult, DEFAULT_MAX_TOKENS, EXTRACT_EDGES_MAX_TOKENS,
};
use super::ontology::{Schema, REFERENCE_BASIS_LABEL};
use super::projection::normalize_relation;
use super::prompts::{self, Message, ATTRIBUTE_INSTRUCTIONS, EDGE_BATCH_INSTRUCTIONS};
use super::pyjson::Py;
use super::schema;
use super::search;
use super::text::{
    isoformat, new_node_labels, normalize_exact, prefix_chars, python_str, to_utc,
    truncate_at_sentence,
};
use crate::knowledge::entity_codes::{self, Codes};
use crate::knowledge::figure_check::{self, FigureVerdict, Passage};
use crate::knowledge::identity;
use crate::knowledge::lens::fold_lens_title;
pub(crate) use crate::knowledge::model::Ending;
use crate::knowledge::model::{
    decide_pair, ending_order, witness_order, Assertion, AssertionLink, AssertionSources,
    AssertionWitness, PairEffects, PairSelection, StatedEnd,
};
use crate::knowledge::numbers::FigurePassage;
use crate::knowledge::world_episodes::{EndBasis, ReferenceBasis};
use crate::knowledge::world_figures::{self, MAX_FACTS_PER_CALL};
use crate::knowledge::world_identity_log::{Mention, ResolutionOrigin};

const ENTITY_TYPE_DESCRIPTION: &str = "A specific, identifiable entity that does not fit any of the other listed types. Must still be a concrete, meaningful thing — specific enough to be uniquely identifiable. GOOD: a named entity not covered by the other types. BAD: \"luck\", \"ideas\", \"tomorrow\", \"things\", \"them\", \"everybody\", \"a sense of wonder\", \"great times\". When in doubt, do not extract the entity.";
const NODE_DEDUP_CANDIDATE_LIMIT: usize = 15;
pub(crate) const SIM_MIN_SCORE: f64 = 0.6;
pub(crate) const SEARCH_LIMIT: usize = 10;
const MAX_SUMMARY_CHARS: usize = 1000;
const MAX_SUMMARY_NODES: usize = 30;
const ATTRIBUTE_MAX_LENGTH: usize = 250;
const MAX_CASE_BYTES: usize = 96 * 1024;
const MAX_CASES: usize = 16;
const MAX_ATTRIBUTE_ENTITIES: usize = 24;

pub(crate) type Time = crate::knowledge::TimePoint;

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Node {
    /// Runtime identity: the snapshot id for an existing node, a new UUID otherwise.
    pub uuid: String,
    pub name: String,
    pub labels: Vec<String>,
    pub summary: String,
    /// Attribute values in insertion order.
    pub attributes: Vec<(String, Value)>,
    pub name_embedding: Option<Vec<f32>>,
    /// Extracted spellings the resolver found to be this existing node, this
    /// episode. Projection keeps each as an alias, so a Lens anchor filed
    /// under that spelling can resolve exactly.
    pub spellings: Vec<String>,
}

impl Node {
    pub(crate) fn kind(&self) -> Option<&str> {
        self.labels
            .iter()
            .map(String::as_str)
            .find(|label| *label != "Entity")
    }

    /// The identifying codes its name, attributes and spellings state: the
    /// names merged into a stored node count, so a merge veto sees every code
    /// the node already holds.
    pub(crate) fn codes(
        &self,
        identities: &crate::knowledge::world_entity_corrections::Separations,
    ) -> Codes {
        let mut codes = Codes::of_node(
            &self.name,
            self.kind().unwrap_or("Entity"),
            self.attributes
                .iter()
                .map(|(key, value)| (key.as_str(), value)),
        );
        let spellings = self.spellings.iter().map(String::as_str);
        codes.add_spellings(
            spellings
                .clone()
                .filter(|alias| !identities.user_only(&self.uuid, alias)),
        );
        codes.add_names(spellings.filter(|alias| {
            identities.user_only(&self.uuid, alias) && !identities.ambiguous(alias)
        }));
        codes
    }

    fn attribute(&self, key: &str) -> Option<&Value> {
        self.attributes
            .iter()
            .find(|(name, _)| name == key)
            .map(|(_, value)| value)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Edge {
    pub uuid: String,
    pub source: String,
    pub target: String,
    pub name: String,
    pub fact: String,
    /// Episode identities that support this edge (span ids for stored claims).
    pub episodes: Vec<String>,
    pub valid_at: Option<Time>,
    pub invalid_at: Option<Time>,
    pub expired_at: Option<Time>,
    pub fact_embedding: Option<Vec<f32>>,
    pub assertions: AssertionSources,
    pub ending: Option<Ending>,
    pub conflicts: Vec<String>,
    /// The structure the figure stage kept for a new fact (design 9.8).
    pub figure: Option<crate::knowledge::world_figures::Figure>,
}

impl Edge {
    pub(crate) fn publication(&self) -> Option<Time> {
        self.assertions
            .first_publication(self.assertions.publication().cloned(), None)
    }

    fn observe(&mut self, new: &Self) {
        self.assertions
            .source_ids
            .extend(new.assertions.source_ids.iter().cloned());
        if let Some(witness) = &new.assertions.witness {
            if self
                .assertions
                .witness
                .as_ref()
                .is_none_or(|old| witness_order(witness, old).is_lt())
            {
                self.assertions.witness = Some(witness.clone());
            }
        }
        if let Some(stated) = &new.assertions.stated {
            if self.assertions.stated.as_ref().is_none_or(|old| {
                stated.time == old.time && witness_order(&stated.witness, &old.witness).is_lt()
            }) {
                self.assertions.stated = Some(stated.clone());
            }
        }
    }

    fn assertion<'a>(&'a self, relation: &'a str) -> Assertion<'a> {
        Assertion {
            relation,
            endpoints: [&self.source, &self.target],
            valid_at: self.valid_at.as_ref(),
            assertions: &self.assertions,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Episode {
    /// The current episode's identity on edges (its episode key).
    pub key: String,
    pub content: String,
    pub valid_at: Time,
    pub source: Option<EpisodeSource>,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct EpisodeSource {
    pub source_id: String,
    pub witness: AssertionWitness,
    pub basis: ReferenceBasis,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct PreviousEpisode {
    pub content: String,
    pub valid_at: Option<Time>,
}

/// The World before this episode, as the derived index holds it.
#[derive(Debug, Clone, Default)]
pub(crate) struct Graph {
    pub separations: crate::knowledge::world_entity_corrections::Separations,
    pub nodes: Vec<Node>,
    pub edges: Vec<Edge>,
    pub links: Vec<AssertionLink>,
}

/// BM25 over stored claim text (FTS5 in the derived index).
pub(crate) trait ClaimText {
    /// Claim ids matching `query`, best first, among `allowed` when given.
    fn bm25(
        &self,
        query: &str,
        allowed: Option<&HashSet<String>>,
        limit: usize,
    ) -> rusqlite::Result<Vec<String>>;
}

pub(crate) struct Input<'a> {
    pub episode: Episode,
    pub previous: Vec<PreviousEpisode>,
    pub schema: &'a Schema,
    pub instructions: String,
    pub graph: Graph,
    pub text: &'a dyn ClaimText,
    /// The whole Source when the episode is one chunk of it: a figure the
    /// chunk does not print is looked for there. Scanned once per chunk job.
    pub source: Option<&'a dyn Passage>,
}

/// Graphiti's add_episode result: hydrated nodes and resolved plus invalidated edges.
#[derive(Debug, Clone, Default)]
pub(crate) struct Output {
    pub nodes: Vec<Node>,
    pub edges: Vec<Edge>,
    pub links: Vec<AssertionLink>,
    pub resolutions: Vec<Resolution>,
    pub resolution: ResolutionTally,
    pub dropped: DroppedRows,
    pub figures: FigureDrops,
}

#[derive(Debug, Clone)]
pub(crate) struct Resolution {
    pub origin: ResolutionOrigin,
    pub mention: Mention,
    pub survivor_uuid: String,
    /// Resolved edge UUID and endpoint position in the projected claim.
    pub claims: std::collections::BTreeSet<(String, usize)>,
}

impl From<&Node> for Mention {
    fn from(node: &Node) -> Self {
        Self {
            name: node.name.clone(),
            kind: node.kind().unwrap_or("Entity").to_owned(),
            aliases: node.spellings.clone(),
        }
    }
}

/// Facts left out because a figure differs from the passage: how many, and
/// the first [`FIGURE_EXAMPLES`] of them.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct FigureDrops {
    pub count: u32,
    pub examples: Vec<FigureMismatch>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FigureMismatch {
    pub proposition: String,
    /// The figure as the proposition states it.
    pub stated: String,
}

pub(crate) const FIGURE_EXAMPLES: usize = 8;

impl FigureDrops {
    pub(crate) fn note(
        &mut self,
        proposition: &str,
        check: &crate::knowledge::figure_check::FactCheck,
    ) {
        self.count = self.count.saturating_add(1);
        if self.examples.len() < FIGURE_EXAMPLES {
            let stated = check
                .figures
                .iter()
                .find(|figure| figure.verdict == FigureVerdict::Differs)
                .map(|figure| figure.stated.clone())
                .unwrap_or_default();
            self.examples.push(FigureMismatch {
                proposition: proposition.chars().take(240).collect(),
                stated,
            });
        }
    }
}

/// Leave out each extracted fact whose figure differs from its passages (the
/// chunk, then the whole Source), before resolution: it neither becomes a
/// claim nor adds support to one, and no other claim changes because of it.
pub(super) fn drop_mismatched_figures(
    edges: &[Edge],
    extracted: &mut Vec<usize>,
    passages: &[&dyn Passage],
) -> FigureDrops {
    let mut drops = FigureDrops::default();
    extracted.retain(|index| {
        let fact = &edges[*index].fact;
        let check = figure_check::check_in(fact, passages);
        if check.verdict != FigureVerdict::Differs {
            return true;
        }
        drops.note(fact, &check);
        false
    });
    drops
}

/// Bad rows removed from an attribute or relation-resolution batch.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct DroppedRows {
    pub attributes: u32,
    pub edges: u32,
}

/// Text embedded for name candidates: the name, its spellings and its codes.
pub(crate) fn candidate_search_text(name: &str, spellings: &[String], codes: &[String]) -> String {
    let mut parts = Vec::new();
    let mut push = |text: &str| {
        let text = text.replace('\n', " ");
        let text = text.trim();
        if text.is_empty() || parts.iter().any(|part: &String| part == text) {
            return;
        }
        parts.push(text.to_string());
    };
    push(name);
    for spelling in spellings {
        push(spelling);
    }
    for code in codes {
        push(code);
    }
    parts.join(" ")
}

fn shares_name_key(left: &str, right: &str) -> bool {
    let left_keys = identity::entity_name_keys(left);
    let right_keys = identity::entity_name_keys(right);
    if left_keys.is_empty() || right_keys.is_empty() {
        return normalize_exact(left) == normalize_exact(right);
    }
    left_keys.intersection(&right_keys).next().is_some()
}

/// Tickers that differ inside one market, read from the names themselves.
/// The shared issuer key must not collapse those spellings before repair or
/// the resolver can see both.
fn names_market_split(left: &str, right: &str) -> bool {
    Codes::of_name(left, "Entity").market_split(&Codes::of_name(right, "Entity"))
}

/// The name a group of one chunk's names keeps: the more specific type, then
/// the longer name, then the first in code-point order, so the choice does not
/// depend on the order the model listed them.
fn kept_rank(node: &Node) -> (usize, usize, std::cmp::Reverse<&str>) {
    let specific = node
        .labels
        .iter()
        .filter(|label| *label != "Entity")
        .count();
    (
        specific,
        node.name.trim().chars().count(),
        std::cmp::Reverse(node.name.as_str()),
    )
}

fn entity_by_name(nodes: &[Node], extracted: &[usize], name: &str) -> Option<usize> {
    if let Some(index) = extracted
        .iter()
        .copied()
        .rev()
        .find(|index| nodes[*index].name == name)
    {
        return Some(index);
    }
    let wanted = identity::entity_name_keys(name);
    if wanted.is_empty() {
        return None;
    }
    let mut best_shared = 0usize;
    let mut winners = Vec::new();
    for index in extracted {
        let node_name = nodes[*index].name.as_str();
        if names_market_split(name, node_name) {
            continue;
        }
        let shared = identity::entity_name_keys(node_name)
            .intersection(&wanted)
            .count();
        if shared == 0 {
            continue;
        }
        if shared > best_shared {
            best_shared = shared;
            winners.clear();
            winners.push(*index);
        } else if shared == best_shared {
            winners.push(*index);
        }
    }
    (winners.len() == 1).then(|| winners[0])
}

/// How entity resolution went, by count only: what the model proposed and
/// what the host's identifying codes changed.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct ResolutionTally {
    /// Extracted names the model resolved to an existing node.
    pub proposed: u32,
    /// Of those, merges the host refused: the two names carry different codes.
    pub refused: u32,
    /// Names the host joined to the existing node whose code is equal, where
    /// the model had not.
    pub by_code: u32,
}

struct Run<'a, 'b> {
    bridge: &'a mut Bridge<'b>,
    schema: &'a Schema,
    episode: Episode,
    previous: Vec<PreviousEpisode>,
    instructions: String,
    graph: Graph,
    text: &'a dyn ClaimText,
    source: Option<&'a dyn Passage>,
    /// Arena of every node object this episode touches.
    nodes: Vec<Node>,
    edges: Vec<Edge>,
    identity: IdentityResolutions,
    response_models: HashMap<Vec<(String, Fields)>, Fields>,
    /// The stored nodes' codes and the stored nodes carrying each code value,
    /// computed when an extracted name first carries a code.
    graph_codes: Option<GraphCodes>,
    tally: ResolutionTally,
    dropped: DroppedRows,
}

#[derive(Default)]
struct IdentityResolutions {
    decisions: Vec<Resolution>,
    pending_mentions: HashMap<usize, Vec<Mention>>,
    same_chunk: HashMap<usize, Vec<usize>>,
    resolver: HashMap<usize, usize>,
    edge_routes: HashMap<usize, [Vec<usize>; 2]>,
}

impl IdentityResolutions {
    fn resolve_mentions(&mut self, index: usize, extracted: &Node, winner: &Node) {
        let mut known: HashSet<_> = std::iter::once(&winner.name)
            .chain(&winner.spellings)
            .map(|name| fold_lens_title(name))
            .collect();
        if known.insert(fold_lens_title(&extracted.name)) {
            let decision = self.record(ResolutionOrigin::Resolver, extracted.into(), winner);
            self.resolver.insert(index, decision);
        }
        for mention in self.pending_mentions.remove(&index).into_iter().flatten() {
            if known.insert(fold_lens_title(&mention.name)) {
                let decision = self.record(ResolutionOrigin::SameChunk, mention, winner);
                self.same_chunk.entry(index).or_default().push(decision);
            }
        }
    }

    fn record(&mut self, origin: ResolutionOrigin, mention: Mention, winner: &Node) -> usize {
        let index = self.decisions.len();
        self.decisions.push(Resolution {
            origin,
            mention,
            survivor_uuid: winner.uuid.clone(),
            claims: Default::default(),
        });
        index
    }

    fn routes(&self, node: usize, spelling: &str, kept_name: &str) -> Vec<usize> {
        let mut decisions: Vec<_> = self.resolver.get(&node).copied().into_iter().collect();
        if let Some(group) = self.same_chunk.get(&node) {
            let fold = fold_lens_title(spelling);
            if fold != fold_lens_title(kept_name) {
                decisions.extend(group.iter().copied().filter(|decision| {
                    fold_lens_title(&self.decisions[*decision].mention.name) == fold
                }));
            }
        }
        decisions
    }

    fn attach_claim(&mut self, extracted: usize, resolved: &str) {
        if let Some(routes) = self.edge_routes.remove(&extracted) {
            for (endpoint, decisions) in routes.into_iter().enumerate() {
                for decision in decisions {
                    self.decisions[decision]
                        .claims
                        .insert((resolved.to_owned(), endpoint));
                }
            }
        }
    }
}

struct GraphCodes {
    codes: Vec<Codes>,
    by_value: HashMap<String, Vec<usize>>,
}

/// Attribute fields as (name, description), in declaration order.
type Fields = Vec<(String, String)>;
/// A node's attributes after one attribute call.
type Assigned = Vec<(usize, Vec<(String, Value)>)>;
/// Stated attribute values per batch row.
type Rows = HashMap<usize, Vec<(String, Option<String>)>>;

/// The entity resolution call and what its reply indexes into.
struct NodeResolution {
    /// Positions in the extracted list that have candidates.
    unresolved: Vec<usize>,
    /// Arena indices of the candidates, by candidate id.
    pool: Vec<usize>,
    call: Planned,
}

/// Relation resolution before its model replies.
struct EdgePlan {
    extracted: Vec<usize>,
    related_lists: Vec<Vec<usize>>,
    other_lists: Vec<Vec<usize>>,
    /// Decisions the candidates already settle.
    decisions: Vec<Option<Decision>>,
    batches: Vec<EdgeBatch>,
}

struct EdgeBatch {
    positions: Vec<usize>,
    /// One case asked on its own, with the single-case schema.
    single: bool,
    call: Planned,
}

struct AttributeBatch {
    batch: Vec<(usize, String)>,
    fields: Fields,
    call: Planned,
}

/// A model call built before it is sent; it owns its prompt and schema so that
/// calls whose inputs do not depend on each other can go out together.
struct Planned {
    stage: &'static str,
    messages: Vec<Message>,
    schema: Py,
    max_tokens: u32,
    small: bool,
    attribute_extraction: bool,
}

impl Planned {
    fn call(&self) -> LlmCall<'_> {
        LlmCall {
            stage: self.stage,
            messages: self.messages.clone(),
            schema: Some(&self.schema),
            max_tokens: self.max_tokens,
            small: self.small,
            attribute_extraction: self.attribute_extraction,
        }
    }
}

/// The next reply of a [`Bridge::llm_many`] wave, in call order.
fn next_reply(replies: &mut impl Iterator<Item = StopResult<Value>>) -> StopResult<Value> {
    replies.next().unwrap_or(Err(Stop::NotSent))
}

/// Validated stateless output. Pending spellings survive the phase boundary
/// so that Reduce can attribute each identity decision to its actual claims.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(in crate::knowledge) struct MappedEpisode {
    nodes: Vec<MappedNode>,
    edges: Vec<MappedEdge>,
}

impl MappedEpisode {
    pub(in crate::knowledge) fn is_empty(&self) -> bool {
        self.nodes.is_empty()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct MappedNode {
    name: String,
    labels: Vec<String>,
    mentions: Vec<Mention>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct MappedEdge {
    source: String,
    target: String,
    relation: String,
    fact: String,
    valid_at: Option<String>,
    invalid_at: Option<String>,
}

fn start_run<'a, 'b>(input: Input<'a>, bridge: &'a mut Bridge<'b>) -> Run<'a, 'b> {
    Run {
        bridge,
        schema: input.schema,
        episode: input.episode,
        previous: input.previous,
        instructions: input.instructions,
        graph: input.graph,
        text: input.text,
        source: input.source,
        nodes: Vec::new(),
        edges: Vec::new(),
        identity: IdentityResolutions::default(),
        response_models: HashMap::new(),
        graph_codes: None,
        tally: ResolutionTally::default(),
        dropped: DroppedRows::default(),
    }
}

pub(crate) struct MapInput<'a> {
    pub episode: &'a Episode,
    pub previous: &'a [PreviousEpisode],
    pub schema: &'a Schema,
    pub instructions: &'a str,
}

pub(crate) fn extract_map(
    input: MapInput<'_>,
    bridge: &mut Bridge<'_>,
) -> StopResult<MappedEpisode> {
    struct NoClaims;
    impl ClaimText for NoClaims {
        fn bm25(
            &self,
            _: &str,
            _: Option<&HashSet<String>>,
            _: usize,
        ) -> rusqlite::Result<Vec<String>> {
            Ok(Vec::new())
        }
    }
    let mut run = start_run(
        Input {
            episode: input.episode.clone(),
            previous: input.previous.to_vec(),
            schema: input.schema,
            instructions: input.instructions.to_string(),
            graph: Graph::default(),
            text: &NoClaims,
            source: None,
        },
        bridge,
    );
    let extracted = run.extract_nodes()?;
    let edges = if extracted.is_empty() {
        Vec::new()
    } else {
        let plan = run.plan_extract_edges(&extracted);
        parse_mapped_edges(run.bridge.llm(plan.call())?)?
    };
    let nodes = extracted
        .into_iter()
        .map(|i| MappedNode {
            name: run.nodes[i].name.clone(),
            labels: run.nodes[i].labels.clone(),
            mentions: run.identity.pending_mentions.remove(&i).unwrap_or_default(),
        })
        .collect();
    Ok(MappedEpisode { nodes, edges })
}

pub(crate) fn add_episode(input: Input<'_>, bridge: &mut Bridge<'_>) -> StopResult<Output> {
    let mapped = extract_map(
        MapInput {
            episode: &input.episode,
            previous: &input.previous,
            schema: input.schema,
            instructions: &input.instructions,
        },
        bridge,
    )?;
    reduce_episode(input, &mapped, bridge)
}

pub(crate) fn reduce_episode(
    input: Input<'_>,
    mapped: &MappedEpisode,
    bridge: &mut Bridge<'_>,
) -> StopResult<Output> {
    let mut run = start_run(input, bridge);
    if mapped.is_empty() {
        return Ok(Output {
            links: run.graph.links,
            ..Output::default()
        });
    }
    let mut extracted = Vec::with_capacity(mapped.nodes.len());
    for node in &mapped.nodes {
        let index = run.push_node(Node {
            uuid: new_uuid(),
            name: node.name.clone(),
            labels: node.labels.clone(),
            summary: String::new(),
            attributes: Vec::new(),
            name_embedding: None,
            spellings: Vec::new(),
        });
        if !node.mentions.is_empty() {
            run.identity
                .pending_mentions
                .insert(index, node.mentions.clone());
        }
        extracted.push(index);
    }
    let candidates = run.node_candidates(&extracted)?;
    let resolution = run.plan_resolution(&extracted, candidates);
    let response = resolution
        .as_ref()
        .map(|plan| run.bridge.llm(plan.call.call()))
        .transpose()?;
    let (resolved, uuid_map) = run.apply_resolution(&extracted, resolution, response)?;
    let mut extracted_edges = run.apply_mapped_edges(&extracted, &mapped.edges)?;
    for index in &extracted_edges {
        let edge = &mut run.edges[*index];
        if let Some(mapped) = uuid_map.get(&edge.source) {
            edge.source = mapped.clone();
        }
        if let Some(mapped) = uuid_map.get(&edge.target) {
            edge.target = mapped.clone();
        }
    }
    // Resolution can merge both ends into one node ("KRW-BTC" into Bitcoin): that is no
    // relationship either, and resolving it would spend calls on a claim publication drops.
    extracted_edges.retain(|index| {
        let edge = &run.edges[*index];
        if edge.name == "REPORTS" {
            edge.source == edge.target
        } else {
            edge.source != edge.target
        }
    });
    let chunk_text = run.episode.content.clone();
    let chunk = FigurePassage::new(&chunk_text);
    let mut passages: Vec<&dyn Passage> = vec![&chunk];
    passages.extend(run.source);
    let mut figures = drop_mismatched_figures(&run.edges, &mut extracted_edges, &passages);
    let decisions = run.plan_edge_resolution(&mut extracted_edges)?;
    let attributes = run.plan_attributes(&resolved);
    let mut calls = Vec::new();
    if let Some(plan) = &decisions {
        calls.extend(plan.batches.iter().map(|batch| batch.call.call()));
    }
    calls.extend(attributes.iter().map(|batch| batch.call.call()));
    let mut replies = run.bridge.llm_many(calls).into_iter();
    let (resolved_edges, invalidated, new_edges) = match decisions {
        Some(plan) => run.apply_edge_resolution(plan, &mut replies, &passages, &mut figures)?,
        None => (Vec::new(), Vec::new(), Vec::new()),
    };
    run.apply_attributes(attributes, &mut replies)?;
    run.summarize_and_structure(&resolved, &new_edges)?;
    Ok(Output {
        nodes: resolved
            .iter()
            .map(|index| run.nodes[*index].clone())
            .collect(),
        edges: resolved_edges
            .iter()
            .chain(&invalidated)
            .map(|index| run.edges[*index].clone())
            .collect(),
        links: run.graph.links,
        resolutions: run.identity.decisions,
        resolution: run.tally,
        dropped: run.dropped,
        figures,
    })
}

fn parse_mapped_edges(response: Value) -> StopResult<Vec<MappedEdge>> {
    let mut parsed = Vec::new();
    for item in schema::objects(schema::field(&response, "edges")?)? {
        let source = schema::lax_str(schema::field(item, "source_entity_name")?)?;
        let target = schema::lax_str(schema::field(item, "target_entity_name")?)?;
        let relation = schema::lax_str(schema::field(item, "relation_type")?)?;
        let fact = schema::lax_str(schema::field(item, "fact")?)?;
        let optional = |key: &str| -> Result<Option<String>, schema::Invalid> {
            match item.get(key) {
                None | Some(Value::Null) => Ok(None),
                Some(value) => schema::lax_str(value).map(Some),
            }
        };
        let valid_at = optional("valid_at")?;
        let invalid_at = optional("invalid_at")?;
        if let Some(indices) = item.get("episode_indices") {
            schema::lax_int_list(indices)?;
        }
        parsed.push(MappedEdge {
            source,
            target,
            relation,
            fact,
            valid_at,
            invalid_at,
        });
    }
    Ok(parsed)
}

fn previous_context(previous: &[PreviousEpisode]) -> Py {
    Py::List(
        previous
            .iter()
            .map(|episode| {
                Py::dict([
                    ("content", Py::str(episode.content.as_str())),
                    (
                        "timestamp",
                        episode
                            .valid_at
                            .as_ref()
                            .map_or(Py::None, |time| Py::str(isoformat(time))),
                    ),
                ])
            })
            .collect(),
    )
}

fn labels_py(labels: &[String]) -> Py {
    Py::strings(labels.iter())
}

fn has_end(edge: &Edge) -> bool {
    edge.invalid_at.is_some()
}

/// Validity context is needed to distinguish an open relationship described in
/// the past tense from a separate historical event. Ordinary resolution keeps
/// its existing fact-only input.
fn resolution_fact(edge: &Edge, idx: Option<usize>, with_validity: bool) -> Py {
    let mut fields = Vec::new();
    if let Some(idx) = idx {
        fields.push(("idx", Py::Int(idx as i64)));
    }
    fields.push(("fact", Py::str(edge.fact.as_str())));
    if with_validity {
        fields.extend([
            ("relation_type", Py::str(edge.name.as_str())),
            ("source_id", Py::str(edge.source.as_str())),
            ("target_id", Py::str(edge.target.as_str())),
            (
                "valid_at",
                edge.valid_at
                    .as_ref()
                    .map_or(Py::None, |t| Py::str(isoformat(t))),
            ),
            (
                "invalid_at",
                edge.invalid_at
                    .as_ref()
                    .map_or(Py::None, |t| Py::str(isoformat(t))),
            ),
            (
                "expired_at",
                edge.expired_at
                    .as_ref()
                    .map_or(Py::None, |t| Py::str(isoformat(t))),
            ),
        ]);
    }
    Py::dict(fields)
}

fn attributes_py(attributes: &[(String, Value)]) -> Vec<(String, Py)> {
    attributes
        .iter()
        .map(|(key, value)| (key.clone(), Py::from_value(value)))
        .collect()
}

/// Neo4j's `vector.similarity.cosine`: `(1 + cos) / 2`.
pub(crate) fn similarity(query: &[f32], vector: &[f32]) -> Option<f64> {
    if vector.is_empty() || vector.len() != query.len() {
        return None;
    }
    let mut dot = 0.0_f64;
    let mut query_norm = 0.0_f64;
    let mut vector_norm = 0.0_f64;
    for (a, b) in query.iter().zip(vector) {
        let (a, b) = (f64::from(*a), f64::from(*b));
        dot += a * b;
        query_norm += a * a;
        vector_norm += b * b;
    }
    let query_norm = if query_norm == 0.0 {
        1.0
    } else {
        query_norm.sqrt()
    };
    let vector_norm = if vector_norm == 0.0 {
        1.0
    } else {
        vector_norm.sqrt()
    };
    Some((1.0 + dot / (query_norm * vector_norm)) / 2.0)
}

/// Keys whose similarity exceeds 0.6, best first, ties in stored order.
pub(crate) fn ranked_by_similarity<'k>(
    query: &[f32],
    rows: impl Iterator<Item = (&'k str, &'k [f32])>,
    limit: usize,
) -> Vec<String> {
    let mut scored: Vec<(&str, f64)> = rows
        .filter_map(|(key, vector)| similarity(query, vector).map(|score| (key, score)))
        .filter(|(_, score)| *score > SIM_MIN_SCORE)
        .collect();
    scored.sort_by(|left, right| {
        right
            .1
            .partial_cmp(&left.1)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    scored
        .into_iter()
        .take(limit)
        .map(|(key, _)| key.to_string())
        .collect()
}

fn new_uuid() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn now() -> Time {
    super::text::instant(Utc::now().fixed_offset())
}

/// Graphiti's datetime parse of a model-returned timestamp, in UTC.
fn parse_model_time(value: Option<&str>) -> Option<Time> {
    let value = value.filter(|value| !value.is_empty())?;
    super::text::from_isoformat(&value.replace('Z', "+00:00")).map(to_utc)
}

impl Run<'_, '_> {
    fn push_node(&mut self, node: Node) -> usize {
        self.nodes.push(node);
        self.nodes.len() - 1
    }

    fn push_edge(&mut self, edge: Edge) -> usize {
        if let Some(index) = self
            .edges
            .iter()
            .position(|stored| stored.uuid == edge.uuid)
        {
            return index;
        }
        self.edges.push(edge);
        self.edges.len() - 1
    }

    fn types_context(&self) -> Vec<(i64, String, String)> {
        let mut context = vec![(0, "Entity".to_string(), ENTITY_TYPE_DESCRIPTION.to_string())];
        for (index, item) in self.schema.entity_types.iter().enumerate() {
            context.push((index as i64 + 1, item.name.clone(), item.doc.clone()));
        }
        context
    }

    // --- 1. Entities ---------------------------------------------------------

    fn extract_nodes(&mut self) -> StopResult<Vec<usize>> {
        let types = self.types_context();
        let types_py = Py::List(
            types
                .iter()
                .map(|(id, name, doc)| {
                    Py::dict([
                        ("entity_type_id", Py::Int(*id)),
                        ("entity_type_name", Py::str(name.as_str())),
                        ("entity_type_description", Py::str(doc.as_str())),
                    ])
                })
                .collect(),
        );
        let schema_py = schema::extracted_entities();
        let response = self.bridge.llm(LlmCall {
            stage: "extract_nodes",
            messages: prompts::extract_text(&types_py, &self.episode.content, &self.instructions),
            schema: Some(&schema_py),
            max_tokens: DEFAULT_MAX_TOKENS,
            small: false,
            attribute_extraction: false,
        })?;
        let mut extracted = Vec::new();
        for item in schema::objects(schema::field(&response, "extracted_entities")?)? {
            let name = schema::lax_str(schema::field(item, "name")?)?;
            let type_id = schema::lax_int(schema::field(item, "entity_type_id")?)?;
            if let Some(indices) = item.get("episode_indices") {
                schema::lax_int_list(indices)?;
            }
            if name.trim().is_empty() {
                continue;
            }
            let type_name = usize::try_from(type_id)
                .ok()
                .and_then(|index| types.get(index))
                .map_or("Entity", |(_, name, _)| name.as_str())
                .to_string();
            if !crate::knowledge::entity_name::admits_entity_name(&name, &type_name) {
                continue;
            }
            extracted.push(Node {
                uuid: new_uuid(),
                name,
                labels: new_node_labels(&type_name),
                summary: String::new(),
                attributes: Vec::new(),
                name_embedding: None,
                spellings: Vec::new(),
            });
        }
        // Names in one chunk that share a name key, or a code the host joins
        // by, are one entity unless their codes keep them apart; a code they
        // share joins them only as [`Codes::may_join_unasked`] says. One
        // grouping whatever the order.
        let codes: Vec<Codes> = extracted
            .iter()
            .map(|node| node.codes(&self.graph.separations))
            .collect();
        let groups = entity_codes::partition(
            extracted.len(),
            |left, right| {
                (shares_name_key(&extracted[left].name, &extracted[right].name)
                    || codes[left].joins(&codes[right]))
                    && codes[left].may_join_unasked(&codes[right])
            },
            |left, right| {
                codes[left].keeps_apart(&codes[right])
                    || self.graph.separations.ambiguous(&extracted[right].name)
                    || self.graph.separations.veto(
                        &extracted[left].name,
                        &extracted[right].name,
                        None,
                    )
            },
        );
        let mut slots: Vec<Option<Node>> = extracted.into_iter().map(Some).collect();
        let mut out = Vec::with_capacity(groups.len());
        for group in groups {
            let kept = *group
                .iter()
                .max_by(|left, right| {
                    let (left, right) = (slots[**left].as_ref(), slots[**right].as_ref());
                    kept_rank(left.expect("unused")).cmp(&kept_rank(right.expect("unused")))
                })
                .expect("a non-empty group");
            let winner = self.push_node(slots[kept].take().expect("kept once"));
            for other in group.into_iter().filter(|index| *index != kept) {
                let mention = slots[other].take().expect("grouped once");
                self.identity
                    .pending_mentions
                    .entry(winner)
                    .or_default()
                    .push((&mention).into());
            }
            out.push(winner);
        }
        Ok(out)
    }

    // --- 2. Entity resolution ------------------------------------------------

    /// Name-vector candidates among the stored nodes for each extracted node.
    fn node_candidates(&mut self, extracted: &[usize]) -> StopResult<Vec<Vec<Node>>> {
        let queries: Vec<String> = extracted
            .iter()
            .map(|index| {
                let node = &self.nodes[*index];
                let codes: Vec<String> = node
                    .codes(&self.graph.separations)
                    .values()
                    .map(str::to_string)
                    .collect();
                candidate_search_text(&node.name, &node.spellings, &codes)
            })
            .collect();
        let vectors = self.bridge.embed(&queries)?;
        let candidates: Vec<Vec<String>> = vectors
            .iter()
            .map(|vector| {
                ranked_by_similarity(
                    vector,
                    self.graph.nodes.iter().filter_map(|node| {
                        node.name_embedding
                            .as_deref()
                            .map(|embedding| (node.uuid.as_str(), embedding))
                    }),
                    NODE_DEDUP_CANDIDATE_LIMIT,
                )
            })
            .collect();
        let mut lists: Vec<Vec<Node>> = candidates
            .iter()
            .map(|uuids| {
                uuids
                    .iter()
                    .filter_map(|uuid| {
                        self.graph
                            .nodes
                            .iter()
                            .find(|node| node.uuid == *uuid)
                            .cloned()
                    })
                    .collect()
            })
            .collect();
        for (position, index) in extracted.iter().enumerate() {
            let wanted: std::collections::BTreeSet<String> = self.nodes[*index]
                .codes(&self.graph.separations)
                .values()
                .map(str::to_string)
                .collect();
            if wanted.is_empty() {
                continue;
            }
            for stored in &self.graph.nodes {
                if lists[position].iter().any(|node| node.uuid == stored.uuid) {
                    continue;
                }
                if stored
                    .codes(&self.graph.separations)
                    .values()
                    .any(|value| wanted.contains(value))
                {
                    lists[position].push(stored.clone());
                }
            }
        }
        Ok(lists)
    }

    /// Graphiti's `_resolve_with_llm` over each extracted node's candidates.
    #[cfg(test)]
    pub(super) fn resolve_with_candidates(
        &mut self,
        extracted: &[usize],
        candidates: Vec<Vec<Node>>,
    ) -> StopResult<(Vec<usize>, HashMap<String, String>)> {
        let plan = self.plan_resolution(extracted, candidates);
        let response = match &plan {
            Some(plan) => Some(self.bridge.llm(plan.call.call())?),
            None => None,
        };
        self.apply_resolution(extracted, plan, response)
    }

    /// The resolution call for the extracted nodes that have candidates, or
    /// none when no node has one.
    fn plan_resolution(
        &mut self,
        extracted: &[usize],
        candidates: Vec<Vec<Node>>,
    ) -> Option<NodeResolution> {
        let unresolved: Vec<usize> = (0..extracted.len())
            .filter(|index| !candidates[*index].is_empty())
            .collect();
        if unresolved.is_empty() {
            return None;
        }
        {
            // One object per candidate, in first-seen order across the unresolved nodes.
            let mut pool: Vec<usize> = Vec::new();
            let mut seen = HashSet::new();
            for index in &unresolved {
                for node in &candidates[*index] {
                    if seen.insert(node.uuid.clone()) {
                        let arena = self.push_node(node.clone());
                        pool.push(arena);
                    }
                }
            }
            let extracted_context = Py::List(
                unresolved
                    .iter()
                    .enumerate()
                    .map(|(relative, original)| {
                        let node = &self.nodes[extracted[*original]];
                        Py::dict([
                            ("id", Py::Int(relative as i64)),
                            ("name", Py::str(node.name.as_str())),
                            ("entity_type", labels_py(&node.labels)),
                            (
                                "entity_type_description",
                                Py::str(self.type_description(&node.labels)),
                            ),
                        ])
                    })
                    .collect(),
            );
            let existing_context = Py::List(
                pool.iter()
                    .enumerate()
                    .map(|(candidate_id, index)| {
                        let node = &self.nodes[*index];
                        let mut items = attributes_py(&node.attributes);
                        let mut set = |key: &str, value: Py| match items
                            .iter_mut()
                            .find(|(name, _)| name == key)
                        {
                            Some(slot) => slot.1 = value,
                            None => items.push((key.to_string(), value)),
                        };
                        set("candidate_id", Py::Int(candidate_id as i64));
                        set("name", Py::str(node.name.as_str()));
                        set("entity_types", labels_py(&node.labels));
                        set("summary", Py::str(prefix_chars(&node.summary, 120)));
                        if !node.spellings.is_empty() {
                            set(
                                "spellings",
                                Py::List(
                                    node.spellings
                                        .iter()
                                        .map(|spelling| Py::str(spelling.as_str()))
                                        .collect(),
                                ),
                            );
                        }
                        let codes: Vec<String> = node
                            .codes(&self.graph.separations)
                            .values()
                            .map(str::to_string)
                            .collect();
                        if !codes.is_empty() {
                            set(
                                "codes",
                                Py::List(codes.iter().map(|code| Py::str(code.as_str())).collect()),
                            );
                        }
                        Py::Dict(items)
                    })
                    .collect(),
            );
            let call = Planned {
                stage: "dedupe_nodes",
                messages: prompts::dedupe_nodes(
                    &previous_context(&self.previous),
                    &self.episode.content,
                    &extracted_context,
                    &existing_context,
                    unresolved.len(),
                ),
                schema: schema::node_resolutions(),
                max_tokens: DEFAULT_MAX_TOKENS,
                small: true,
                attribute_extraction: false,
            };
            Some(NodeResolution {
                unresolved,
                pool,
                call,
            })
        }
    }

    /// Apply the resolution reply, then hold the codes over it: a merge into
    /// a node whose identifying code differs from the extracted name's, under
    /// a name that does not agree, is refused, as is a merge across a market
    /// split. A name the host joins to a stored node ([`Codes::joins`]) joins
    /// it whatever the model answered. Every other answer stands; nodes
    /// without a merge stay as extracted.
    fn apply_resolution(
        &mut self,
        extracted: &[usize],
        plan: Option<NodeResolution>,
        response: Option<Value>,
    ) -> StopResult<(Vec<usize>, HashMap<String, String>)> {
        let mut uuid_map = HashMap::new();
        // The model's merge for each extracted position, as an arena index.
        let mut chosen: Vec<Option<usize>> = vec![None; extracted.len()];
        // Stored nodes already in the arena, by id.
        let mut arena: HashMap<String, usize> = HashMap::new();
        if let (
            Some(NodeResolution {
                unresolved, pool, ..
            }),
            Some(response),
        ) = (plan, response)
        {
            for index in &pool {
                arena.insert(self.nodes[*index].uuid.clone(), *index);
            }
            let mut resolutions = Vec::new();
            for item in schema::objects(schema::field(&response, "entity_resolutions")?)? {
                let id = schema::lax_int(schema::field(item, "id")?)?;
                schema::lax_str(schema::field(item, "name")?)?;
                let duplicate = schema::lax_int(schema::field(item, "duplicate_candidate_id")?)?;
                resolutions.push((id, duplicate));
            }
            let mut processed = HashSet::new();
            for (relative, duplicate) in resolutions {
                let Ok(relative) = usize::try_from(relative) else {
                    continue;
                };
                if relative >= unresolved.len() || !processed.insert(relative) {
                    continue;
                }
                chosen[unresolved[relative]] = usize::try_from(duplicate)
                    .ok()
                    .and_then(|candidate| pool.get(candidate).copied());
            }
        }
        let mut out = Vec::with_capacity(extracted.len());
        for (position, index) in extracted.iter().enumerate() {
            let target = self.hold_codes(*index, chosen[position], &mut arena);
            let winner = target.unwrap_or(*index);
            self.identity
                .resolve_mentions(*index, &self.nodes[*index], &self.nodes[winner]);
            if let Some(candidate) = target {
                self.promote(*index, candidate);
                let spelling = self.nodes[*index].name.clone();
                if spelling != self.nodes[candidate].name {
                    self.nodes[candidate].spellings.push(spelling);
                }
            }
            uuid_map.insert(
                self.nodes[*index].uuid.clone(),
                self.nodes[winner].uuid.clone(),
            );
            out.push(winner);
        }
        Ok((out, uuid_map))
    }

    fn user_veto(&self, extracted: usize, candidate: &Node) -> bool {
        let mut proposed = std::iter::once(self.nodes[extracted].name.as_str()).chain(
            self.identity
                .pending_mentions
                .get(&extracted)
                .into_iter()
                .flatten()
                .map(|m| m.name.as_str()),
        );
        proposed.any(|name| {
            self.graph
                .separations
                .veto(name, &candidate.name, Some(&candidate.uuid))
                || candidate
                    .spellings
                    .iter()
                    .any(|alias| self.graph.separations.veto(name, alias, None))
        })
    }

    /// The node an extracted name merges into once the codes are held over
    /// the model's `chosen` merge, counted in the episode's tally.
    fn hold_codes(
        &mut self,
        extracted: usize,
        chosen: Option<usize>,
        arena: &mut HashMap<String, usize>,
    ) -> Option<usize> {
        let codes = self.nodes[extracted].codes(&self.graph.separations);
        let mut target = chosen;
        if let Some(candidate) = chosen {
            self.tally.proposed += 1;
            let candidate_codes = self.nodes[candidate].codes(&self.graph.separations);
            if codes.keeps_apart(&candidate_codes)
                || self.user_veto(extracted, &self.nodes[candidate])
            {
                self.tally.refused += 1;
                target = None;
            }
        }
        if codes.is_empty() {
            return target;
        }
        let kind = self.nodes[extracted].kind().unwrap_or("Entity").to_string();
        let preferred = target.map(|index| self.nodes[index].uuid.clone());
        let Some(stored) = self.code_match(extracted, &codes, &kind, preferred.as_deref()) else {
            return target;
        };
        let uuid = self.graph.nodes[stored].uuid.clone();
        if preferred.as_deref() == Some(uuid.as_str()) {
            return target;
        }
        let index = match arena.get(&uuid) {
            Some(index) => *index,
            None => {
                let index = self.push_node(self.graph.nodes[stored].clone());
                arena.insert(uuid, index);
                index
            }
        };
        if self.user_veto(extracted, &self.nodes[index]) {
            return target;
        }
        self.tally.by_code += 1;
        Some(index)
    }

    /// The stored node the host joins `codes` to ([`Codes::joins`]), of a kind
    /// that may be the same entity. When several stored nodes qualify and none
    /// of their codes differ from another's (duplicates publication merges),
    /// the `preferred` one or the first; when two of them differ, none.
    fn code_match(
        &mut self,
        extracted: usize,
        codes: &Codes,
        kind: &str,
        preferred: Option<&str>,
    ) -> Option<usize> {
        if self.graph_codes.is_none() {
            let mut by_value: HashMap<String, Vec<usize>> = HashMap::new();
            let codes: Vec<Codes> = self
                .graph
                .nodes
                .iter()
                .enumerate()
                .map(|(index, node)| {
                    let codes = node.codes(&self.graph.separations);
                    for value in codes.values() {
                        let holders = by_value.entry(value.to_string()).or_default();
                        if holders.last() != Some(&index) {
                            holders.push(index);
                        }
                    }
                    codes
                })
                .collect();
            self.graph_codes = Some(GraphCodes { codes, by_value });
        }
        let graph = self.graph_codes.as_ref().expect("stored codes");
        let mut matches: Vec<usize> = Vec::new();
        for value in codes.values() {
            for index in graph.by_value.get(value).into_iter().flatten() {
                let node = &self.graph.nodes[*index];
                if !matches.contains(index)
                    && entity_codes::kinds_join(kind, node.kind().unwrap_or("Entity"))
                    && !self.user_veto(extracted, node)
                    && codes.joins(&graph.codes[*index])
                {
                    matches.push(*index);
                }
            }
        }
        matches.sort_unstable();
        let apart = matches.iter().enumerate().any(|(position, left)| {
            matches[position + 1..].iter().any(|right| {
                graph.codes[*left].differs_from(&graph.codes[*right])
                    || self.graph.separations.pair(
                        &self.graph.nodes[*left].uuid,
                        &self.graph.nodes[*right].uuid,
                    )
            })
        });
        if apart {
            return None;
        }
        matches
            .iter()
            .copied()
            .find(|index| Some(self.graph.nodes[*index].uuid.as_str()) == preferred)
            .or_else(|| matches.first().copied())
    }

    /// `_promote_resolved_node`: a generic candidate takes the duplicate's type.
    fn promote(&mut self, extracted: usize, candidate: usize) {
        if self.nodes[candidate].kind().is_some() {
            return;
        }
        let specific: Vec<String> = self.nodes[extracted]
            .labels
            .iter()
            .filter(|label| *label != "Entity")
            .cloned()
            .collect();
        if specific.is_empty() {
            return;
        }
        let mut labels: Vec<String> = Vec::new();
        for label in std::iter::once("Entity".to_string())
            .chain(self.nodes[candidate].labels.iter().cloned())
            .chain(specific)
        {
            if !labels.contains(&label) {
                labels.push(label);
            }
        }
        self.nodes[candidate].labels = labels;
    }

    fn type_description(&self, labels: &[String]) -> String {
        labels
            .iter()
            .find(|label| *label != "Entity")
            .and_then(|name| self.schema.entity_type(name))
            .map(|item| item.doc.clone())
            .filter(|doc| !doc.is_empty())
            .unwrap_or_else(|| "Default Entity Type".to_string())
    }

    // --- 3. Relations ----------------------------------------------------------

    #[cfg(test)]
    fn extract_edges(&mut self, extracted: &[usize]) -> StopResult<Vec<usize>> {
        let call = self.plan_extract_edges(extracted);
        let response = self.bridge.llm(call.call())?;
        self.apply_extract_edges(extracted, response)
    }

    /// The relation call names the entities as extracted, so it does not wait
    /// for their resolution.
    fn plan_extract_edges(&self, extracted: &[usize]) -> Planned {
        let mut signatures: Vec<(String, Vec<(String, String)>)> = Vec::new();
        for (pair, names) in &self.schema.edge_map {
            for name in names {
                match signatures.iter_mut().find(|(key, _)| key == name) {
                    Some((_, list)) => list.push(pair.clone()),
                    None => signatures.push((name.clone(), vec![pair.clone()])),
                }
            }
        }
        let edge_types = Py::List(
            self.schema
                .edge_types
                .iter()
                .map(|edge| {
                    let pairs = signatures
                        .iter()
                        .find(|(name, _)| *name == edge.name)
                        .map(|(_, pairs)| pairs.clone())
                        .unwrap_or_else(|| vec![("Entity".into(), "Entity".into())]);
                    Py::dict([
                        ("fact_type_name", Py::str(edge.name.as_str())),
                        (
                            "fact_type_signatures",
                            Py::List(
                                pairs
                                    .into_iter()
                                    .map(|(source, target)| {
                                        Py::List(vec![Py::str(source), Py::str(target)])
                                    })
                                    .collect(),
                            ),
                        ),
                        ("fact_type_description", Py::str(edge.doc.as_str())),
                    ])
                })
                .collect(),
        );
        let nodes_py = Py::List(
            extracted
                .iter()
                .map(|index| {
                    let node = &self.nodes[*index];
                    Py::dict([
                        ("name", Py::str(node.name.as_str())),
                        ("entity_types", labels_py(&node.labels)),
                    ])
                })
                .collect(),
        );
        let mut reference = python_str(&self.episode.valid_at);
        if let Some(source) = &self.episode.source {
            let basis = match source.basis {
                ReferenceBasis::Published => "published",
                ReferenceBasis::Received => "received",
            };
            reference.push_str(&format!("\n{REFERENCE_BASIS_LABEL}: {basis}"));
        }
        Planned {
            stage: "extract_edges",
            messages: prompts::extract_edges(
                &previous_context(&self.previous),
                &self.episode.content,
                &nodes_py,
                &reference,
                &edge_types,
                &self.instructions,
            ),
            schema: schema::extracted_edges(),
            max_tokens: EXTRACT_EDGES_MAX_TOKENS,
            small: false,
            attribute_extraction: false,
        }
    }

    #[cfg(test)]
    fn apply_extract_edges(
        &mut self,
        extracted: &[usize],
        response: Value,
    ) -> StopResult<Vec<usize>> {
        self.apply_mapped_edges(extracted, &parse_mapped_edges(response)?)
    }

    fn apply_mapped_edges(
        &mut self,
        extracted: &[usize],
        mapped: &[MappedEdge],
    ) -> StopResult<Vec<usize>> {
        let mut out = Vec::new();
        for MappedEdge {
            source,
            target,
            relation,
            fact,
            valid_at,
            invalid_at,
        } in mapped
        {
            let (Some(source_node), Some(target_node)) = (
                entity_by_name(&self.nodes, extracted, source),
                entity_by_name(&self.nodes, extracted, target),
            ) else {
                continue;
            };
            let routes = [
                self.identity
                    .routes(source_node, source, &self.nodes[source_node].name),
                self.identity
                    .routes(target_node, target, &self.nodes[target_node].name),
            ];
            let (source, target) = (
                self.nodes[source_node].uuid.clone(),
                self.nodes[target_node].uuid.clone(),
            );
            // REPORTS is a value about one subject, so both roles are that
            // subject. Any other relation needs two entities.
            if fact.trim().is_empty()
                || (relation == "REPORTS" && source != target)
                || (relation != "REPORTS" && source == target)
            {
                continue;
            }
            let mut edge = Edge {
                uuid: new_uuid(),
                source,
                target,
                name: relation.clone(),
                fact: fact.clone(),
                episodes: vec![self.episode.key.clone()],
                valid_at: parse_model_time(valid_at.as_deref()),
                invalid_at: parse_model_time(invalid_at.as_deref()),
                expired_at: None,
                fact_embedding: None,
                assertions: AssertionSources::default(),
                ending: None,
                conflicts: Vec::new(),
                figure: None,
            };
            self.set_initial_assertion(&mut edge);
            let index = self.push_edge(edge);
            if routes.iter().any(|decisions| !decisions.is_empty()) {
                self.identity.edge_routes.insert(index, routes);
            }
            out.push(index);
        }
        Ok(out)
    }

    // --- 4. Relation resolution ------------------------------------------------

    /// One hybrid edge search over the stored World (EDGE_HYBRID_SEARCH_RRF),
    /// returning fresh copies, as each Neo4j search returned new objects.
    fn edge_search(
        &mut self,
        query: &str,
        vector: &[f32],
        allowed: Option<&HashSet<String>>,
    ) -> StopResult<Vec<usize>> {
        if allowed.is_some_and(HashSet::is_empty) {
            return Ok(Vec::new());
        }
        let bm25 = self
            .text
            .bm25(query, allowed, 2 * SEARCH_LIMIT)
            .map_err(|_| Stop::Rejected("claim text index is unavailable"))?;
        let cosine = ranked_by_similarity(
            vector,
            self.graph.edges.iter().filter_map(|edge| {
                let embedding = edge.fact_embedding.as_deref()?;
                (allowed.is_none_or(|allowed| allowed.contains(&edge.uuid)))
                    .then_some((edge.uuid.as_str(), embedding))
            }),
            2 * SEARCH_LIMIT,
        );
        let found: Vec<Edge> = search::rrf(&[bm25, cosine])
            .into_iter()
            .take(SEARCH_LIMIT)
            .filter_map(|uuid| {
                self.graph
                    .edges
                    .iter()
                    .find(|edge| edge.uuid == uuid)
                    .cloned()
            })
            .collect();
        Ok(found.into_iter().map(|edge| self.push_edge(edge)).collect())
    }

    /// Same-endpoint and hybrid candidates for every extracted relation, and the
    /// model calls that decide the relations the candidates do not settle.
    /// None when no relation remains after exact duplicates are dropped.
    fn plan_edge_resolution(&mut self, extracted: &mut Vec<usize>) -> StopResult<Option<EdgePlan>> {
        let mut seen = HashMap::new();
        extracted.retain(|index| {
            let edge = &self.edges[*index];
            let key = (
                edge.source.clone(),
                edge.target.clone(),
                normalize_exact(&edge.fact),
            );
            match seen.entry(key) {
                std::collections::hash_map::Entry::Vacant(entry) => {
                    entry.insert(*index);
                    true
                }
                std::collections::hash_map::Entry::Occupied(entry) => {
                    if let Some(routes) = self.identity.edge_routes.remove(index) {
                        let kept = self.identity.edge_routes.entry(*entry.get()).or_default();
                        for (kept, routes) in kept.iter_mut().zip(routes) {
                            kept.extend(routes);
                        }
                    }
                    false
                }
            }
        });
        if extracted.is_empty() {
            return Ok(None);
        }
        let facts: Vec<String> = extracted
            .iter()
            .map(|index| self.edges[*index].fact.clone())
            .collect();
        let vectors = self.bridge.embed(&facts)?;
        for (index, vector) in extracted.iter().zip(vectors) {
            self.edges[*index].fact_embedding = Some(vector);
        }
        // Both searches embed the fact with newlines replaced, in one wave each.
        let queries: Vec<String> = extracted
            .iter()
            .map(|index| self.edges[*index].fact.replace('\n', " "))
            .collect();
        let query_vectors = self.bridge.embed(&queries)?;
        let mut related_lists = Vec::new();
        for (position, index) in extracted.iter().enumerate() {
            let (source, target, fact) = {
                let edge = &self.edges[*index];
                (edge.source.clone(), edge.target.clone(), edge.fact.clone())
            };
            let between: HashSet<String> = self
                .graph
                .edges
                .iter()
                .filter(|edge| edge.source == source && edge.target == target)
                .map(|edge| edge.uuid.clone())
                .collect();
            related_lists.push(self.edge_search(
                &fact,
                &query_vectors[position],
                Some(&between),
            )?);
        }
        let query_vectors = self.bridge.embed(&queries)?;
        let mut other_lists = Vec::new();
        for (position, index) in extracted.iter().enumerate() {
            let fact = self.edges[*index].fact.clone();
            let found = self.edge_search(&fact, &query_vectors[position], None)?;
            let related: HashSet<&str> = related_lists[position]
                .iter()
                .map(|index: &usize| self.edges[*index].uuid.as_str())
                .collect();
            let others: Vec<usize> = found
                .into_iter()
                .filter(|index| !related.contains(self.edges[*index].uuid.as_str()))
                .collect();
            other_lists.push(others);
        }
        Ok(Some(self.plan_decisions(
            extracted,
            related_lists,
            other_lists,
        )))
    }

    /// Graphiti's `resolve_extracted_edge` for every edge, with the worker's
    /// batched model calls, then one embedding wave over the outcome.
    #[cfg(test)]
    #[allow(clippy::type_complexity)]
    pub(super) fn decide_edges(
        &mut self,
        extracted: &[usize],
        related_lists: Vec<Vec<usize>>,
        other_lists: Vec<Vec<usize>>,
    ) -> StopResult<(Vec<usize>, Vec<usize>, Vec<usize>)> {
        let plan = self.plan_decisions(extracted, related_lists, other_lists);
        let calls = plan.batches.iter().map(|batch| batch.call.call()).collect();
        let mut replies = self.bridge.llm_many(calls).into_iter();
        let chunk_text = self.episode.content.clone();
        let chunk = FigurePassage::new(&chunk_text);
        let mut passages: Vec<&dyn Passage> = vec![&chunk];
        passages.extend(self.source);
        let (resolved, changed, new) =
            self.apply_edge_resolution(plan, &mut replies, &passages, &mut FigureDrops::default())?;
        let invalidated = changed
            .into_iter()
            .filter(|index| self.edges[*index].invalid_at.is_some())
            .collect();
        Ok((resolved, invalidated, new))
    }

    /// Decisions the candidates settle without a model (no candidates, or a
    /// verbatim duplicate between the same endpoints), and the worker's case
    /// batches for the rest.
    fn plan_decisions(
        &mut self,
        extracted: &[usize],
        related_lists: Vec<Vec<usize>>,
        other_lists: Vec<Vec<usize>>,
    ) -> EdgePlan {
        let mut decisions: Vec<Option<Decision>> = (0..extracted.len()).map(|_| None).collect();
        let mut pending: Vec<(usize, Vec<Message>)> = Vec::new();
        for (position, index) in extracted.iter().enumerate() {
            let related = &related_lists[position];
            let others = &other_lists[position];
            if related.is_empty() && others.is_empty() {
                decisions[position] = Some(Decision::Unchanged);
                continue;
            }
            let edge = self.edges[*index].clone();
            let fact = normalize_exact(&edge.fact);
            if let Some(found) = related.iter().copied().find(|candidate| {
                let candidate = &self.edges[*candidate];
                candidate.source == edge.source
                    && candidate.target == edge.target
                    && normalize_exact(&candidate.fact) == fact
                    && (!has_end(&edge) || candidate.invalid_at == edge.invalid_at)
            }) {
                decisions[position] = Some(Decision::Verbatim(found));
                continue;
            }
            let ending = has_end(&edge);
            let existing = Py::List(
                related
                    .iter()
                    .enumerate()
                    .map(|(idx, candidate)| {
                        resolution_fact(&self.edges[*candidate], Some(idx), ending)
                    })
                    .collect(),
            );
            let invalidation = Py::List(
                others
                    .iter()
                    .enumerate()
                    .map(|(idx, candidate)| {
                        resolution_fact(&self.edges[*candidate], Some(related.len() + idx), ending)
                    })
                    .collect(),
            );
            let fact = if ending {
                resolution_fact(&edge, None, true).repr()
            } else {
                edge.fact.clone()
            };
            let mut messages = prompts::resolve_edge(&existing, &invalidation, &fact);
            if ending {
                messages[0]
                    .content
                    .push_str(prompts::END_VALIDITY_INSTRUCTIONS);
            }
            pending.push((position, messages));
        }
        let mut batches = Vec::new();
        for batch in edge_batches(pending) {
            if batch.len() == 1 {
                let (position, messages) = batch.into_iter().next().expect("one case");
                batches.push(EdgeBatch {
                    positions: vec![position],
                    single: true,
                    call: Planned {
                        stage: "resolve_edges",
                        messages,
                        schema: schema::edge_duplicate(),
                        max_tokens: DEFAULT_MAX_TOKENS,
                        small: true,
                        attribute_extraction: false,
                    },
                });
                continue;
            }
            let cases = Py::Dict(
                batch
                    .iter()
                    .enumerate()
                    .map(|(case, (_, messages))| {
                        (
                            format!("case_{case}"),
                            Py::List(
                                messages
                                    .iter()
                                    .map(|message| {
                                        Py::dict([
                                            ("role", Py::str(message.role.as_str())),
                                            ("content", Py::str(message.content.as_str())),
                                        ])
                                    })
                                    .collect(),
                            ),
                        )
                    })
                    .collect(),
            );
            batches.push(EdgeBatch {
                positions: batch.iter().map(|(position, _)| *position).collect(),
                single: false,
                call: Planned {
                    stage: "resolve_edges",
                    messages: vec![
                        Message::new("system", EDGE_BATCH_INSTRUCTIONS),
                        Message::new("user", cases.dumps(false)),
                    ],
                    schema: schema::edge_resolution_batch(batch.len()),
                    max_tokens: DEFAULT_MAX_TOKENS,
                    small: true,
                    attribute_extraction: false,
                },
            });
        }
        EdgePlan {
            extracted: extracted.to_vec(),
            related_lists,
            other_lists,
            decisions,
            batches,
        }
    }

    /// Read the batch replies in call order, then apply every decision and
    /// embed the outcome in one wave.
    #[allow(clippy::type_complexity)]
    fn apply_edge_resolution(
        &mut self,
        plan: EdgePlan,
        replies: &mut impl Iterator<Item = StopResult<Value>>,
        passages: &[&dyn Passage],
        figures: &mut FigureDrops,
    ) -> StopResult<(Vec<usize>, Vec<usize>, Vec<usize>)> {
        let EdgePlan {
            extracted,
            related_lists,
            other_lists,
            mut decisions,
            batches,
        } = plan;
        for batch in &batches {
            let response = next_reply(replies)?;
            if batch.single {
                decisions[batch.positions[0]] = Some(parse_edge_duplicate(&response, false)?);
                continue;
            }
            let Some(object) = response.as_object() else {
                self.dropped.edges = self
                    .dropped
                    .edges
                    .saturating_add(batch.positions.len() as u32);
                for position in &batch.positions {
                    decisions[*position] = Some(Decision::Unchanged);
                }
                continue;
            };
            for (case, position) in batch.positions.iter().enumerate() {
                match object
                    .get(&format!("case_{case}"))
                    .map(|value| parse_edge_duplicate(value, true))
                {
                    Some(Ok(decision)) => decisions[*position] = Some(decision),
                    _ => {
                        self.dropped.edges = self.dropped.edges.saturating_add(1);
                        decisions[*position] = Some(Decision::Unchanged);
                    }
                }
            }
        }
        let mut resolved_edges = Vec::new();
        let mut new_edges = Vec::new();
        for (position, index) in extracted.iter().enumerate() {
            let related = related_lists[position].clone();
            let others = other_lists[position].clone();
            let decision = decisions[position].take().expect("edge decision");
            let mut selected = Vec::new();
            let resolved = match decision {
                Decision::Unchanged => *index,
                Decision::Verbatim(found) => found,
                Decision::Model(duplicates, contradicted, same_assertion) => {
                    let duplicate_ids: Vec<usize> = duplicates
                        .iter()
                        .filter_map(|id| usize::try_from(*id).ok())
                        .filter(|id| *id < related.len())
                        // Reusing an open candidate would discard the new end
                        // before contradiction handling can apply it. A model
                        // selection is still required to invalidate that candidate.
                        .filter(|id| {
                            !has_end(&self.edges[*index])
                                || self.edges[related[*id]].invalid_at
                                    == self.edges[*index].invalid_at
                        })
                        .collect();
                    let resolved = duplicate_ids
                        .first()
                        .map_or(*index, |first| related[*first]);
                    for id in contradicted {
                        if let Ok(offset) = usize::try_from(id) {
                            if let Some(candidate) = related.iter().chain(&others).nth(offset) {
                                selected.push((*candidate, same_assertion.contains(&id)));
                            }
                        }
                    }
                    resolved
                }
            };
            if resolved != *index {
                let incoming = self.edges[*index].clone();
                let edge = &mut self.edges[resolved];
                // A proposed duplicate can name a different measured fact.
                // Check the fact that would receive this Source before changing
                // its witnesses, projection day, or resolver links.
                if incoming.fact != edge.fact {
                    let check = figure_check::check_in(&edge.fact, passages);
                    if check.verdict == FigureVerdict::Differs {
                        figures.note(&edge.fact, &check);
                        continue;
                    }
                }
                edge.observe(&incoming);
                if !edge.episodes.contains(&self.episode.key) {
                    edge.episodes.push(self.episode.key.clone());
                }
            }
            for (candidate, same_assertion) in selected {
                self.link_assertions(resolved, candidate, same_assertion);
            }
            resolved_edges.push(resolved);
            if resolved == *index {
                self.identity
                    .attach_claim(*index, &self.edges[resolved].uuid);
                new_edges.push(resolved);
            }
        }
        let invalidated_edges = self.recompute_endings(&resolved_edges);
        // create_entity_edge_embeddings over resolved and invalidated edges, one wave.
        let wave: Vec<usize> = resolved_edges
            .iter()
            .chain(
                invalidated_edges
                    .iter()
                    .filter(|index| self.edges[**index].invalid_at.is_some()),
            )
            .copied()
            .filter(|index| !self.edges[*index].fact.is_empty())
            .collect();
        if !wave.is_empty() {
            let texts: Vec<String> = wave
                .iter()
                .map(|index| self.edges[*index].fact.clone())
                .collect();
            let vectors = self.bridge.embed(&texts)?;
            for (index, vector) in wave.iter().zip(vectors) {
                self.edges[*index].fact_embedding = Some(vector);
            }
        }
        Ok((resolved_edges, invalidated_edges, new_edges))
    }

    fn set_initial_assertion(&self, edge: &mut Edge) {
        let fallback = edge.episodes.first().cloned().unwrap_or_default();
        let (source_id, witness) = self
            .episode
            .source
            .as_ref()
            .filter(|_| edge.episodes.contains(&self.episode.key))
            .map(|source| (source.source_id.clone(), source.witness.clone()))
            .unwrap_or_else(|| {
                (
                    fallback.clone(),
                    AssertionWitness {
                        span: fallback,
                        publication: None,
                    },
                )
            });
        edge.assertions.source_ids.insert(source_id);
        if let Some(time) = edge.invalid_at.clone() {
            edge.assertions.stated = Some(StatedEnd {
                time,
                witness: witness.clone(),
            });
        }
        edge.assertions.witness = Some(witness);
    }

    fn link_assertions(&mut self, left: usize, right: usize, same_assertion: bool) {
        if left == right {
            return;
        }
        let mut ids = [
            self.edges[left].uuid.clone(),
            self.edges[right].uuid.clone(),
        ];
        ids.sort();
        // A duplicate may have resolved to an older edge. The selection was
        // made in this episode, independently of which assertion it reused.
        let witness = self.episode.source.as_ref().map_or_else(
            || AssertionWitness {
                span: self.episode.key.clone(),
                publication: None,
            },
            |source| source.witness.clone(),
        );
        if let Some(link) = self
            .graph
            .links
            .iter_mut()
            .find(|link| link.left == ids[0] && link.right == ids[1])
        {
            link.same_assertion |= same_assertion;
            if link
                .selected_by
                .as_ref()
                .is_none_or(|old| witness_order(&witness, old).is_lt())
            {
                link.selected_by = Some(witness.clone());
            }
            if same_assertion {
                link.reaffirm(&witness);
                if link
                    .same_assertion_by
                    .as_ref()
                    .is_none_or(|old| witness_order(&witness, old).is_lt())
                {
                    link.same_assertion_by = Some(witness);
                }
            }
        } else {
            let [left, right] = ids;
            let mut link = AssertionLink {
                left,
                right,
                same_assertion,
                selected_by: Some(witness.clone()),
                same_assertion_by: None,
                reaffirmed_by: Vec::new(),
            };
            if same_assertion {
                link.reaffirm(&witness);
                link.same_assertion_by = Some(witness);
            }
            self.graph.links.push(link);
        }
    }

    fn recompute_endings(&mut self, resolved: &[usize]) -> Vec<usize> {
        let mut indices: HashMap<String, usize> = self
            .edges
            .iter()
            .enumerate()
            .map(|(index, edge)| (edge.uuid.clone(), index))
            .collect();
        let mut touched: BTreeSet<usize> = resolved.iter().copied().collect();
        // Every resolved claim is asserted by this episode's Source.
        if let Some(day) = self
            .episode
            .source
            .as_ref()
            .and_then(|source| source.witness.publication.as_ref())
        {
            for &index in &touched {
                let edge = &mut self.edges[index];
                if edge.assertions.days.is_empty() {
                    // The merge may have lowered the witness: start from the stored claim.
                    if let Some(prior) = self
                        .graph
                        .edges
                        .iter()
                        .find(|prior| prior.uuid == edge.uuid)
                    {
                        for prior_day in prior.assertions.days() {
                            edge.assertions.add_day(prior_day);
                        }
                    }
                }
                edge.assertions.add_day(day);
            }
        }
        let linked: HashSet<&str> = self
            .graph
            .links
            .iter()
            .flat_map(|link| [link.left.as_str(), link.right.as_str()])
            .collect();
        for edge in &self.graph.edges {
            if linked.contains(edge.uuid.as_str()) && !indices.contains_key(&edge.uuid) {
                indices.insert(edge.uuid.clone(), self.edges.len());
                self.edges.push(edge.clone());
            }
        }
        let mut effects = PairEffects::<usize>::default();
        for link in &self.graph.links {
            let (Some(&a), Some(&b)) = (indices.get(&link.left), indices.get(&link.right)) else {
                continue;
            };
            touched.extend([a, b]);
            let left = &self.edges[a];
            let right = &self.edges[b];
            let outcome = decide_pair(
                left.assertion(&normalize_relation(&left.name).0),
                right.assertion(&normalize_relation(&right.name).0),
                PairSelection {
                    same_assertion: link.same_assertion,
                    reaffirmed_by: &link.reaffirmed_by,
                    kept_current: super::super::model::kept_current(
                        (&left.uuid, &left.assertions),
                        (&right.uuid, &right.assertions),
                    ),
                },
            );
            effects.record(
                (&a, &left.uuid, &left.assertions),
                (&b, &right.uuid, &right.assertions),
                outcome,
            );
        }
        let finals: BTreeMap<usize, Option<Ending>> = touched
            .iter()
            .map(|&index| {
                let edge = &self.edges[index];
                let ending = match (
                    edge.assertions.stated.as_ref().map(Ending::stated),
                    effects.endings.remove(&index),
                ) {
                    (Some(own), Some(other)) if ending_order(&other, &own).is_lt() => Some(other),
                    (Some(own), _) => Some(own),
                    (None, Some(other)) => Some(other),
                    (None, None) => edge
                        .ending
                        .clone()
                        .filter(|end| end.basis == EndBasis::Stated),
                };
                (index, ending)
            })
            .collect();
        effects.drop_witnessed_conflicts(
            |index| finals.get(index).and_then(Option::as_ref),
            |index| self.edges.get(*index).map(|edge| &edge.assertions),
        );
        let at = now();
        let mut changed = Vec::new();
        for (index, ending) in finals {
            let mut partners: Vec<String> = effects
                .conflicts
                .remove(&index)
                .unwrap_or_default()
                .into_iter()
                .map(|other| self.edges[other].uuid.clone())
                .collect();
            partners.sort_unstable();
            let (reopened, lapsed) = effects.take_reopening(&index);
            let edge = &mut self.edges[index];
            let reopening_changed =
                edge.assertions.reopened != reopened || edge.assertions.lapsed != lapsed;
            edge.assertions.reopened = reopened;
            edge.assertions.lapsed = lapsed;
            if reopening_changed && edge.ending == ending && edge.conflicts == partners {
                if !resolved.contains(&index) {
                    changed.push(index);
                }
            } else if edge.ending != ending || edge.conflicts != partners {
                edge.invalid_at = ending.as_ref().map(|end| end.time.clone());
                edge.expired_at = if edge
                    .invalid_at
                    .as_ref()
                    .is_some_and(|end| end.end_reached(&at))
                {
                    edge.expired_at.take().or_else(|| Some(at.clone()))
                } else {
                    None
                };
                edge.ending = ending;
                edge.conflicts = partners;
                if !resolved.contains(&index) {
                    changed.push(index);
                }
            }
        }
        changed
    }

    // --- 5 and 6. Attributes and summaries ----------------------------------------

    #[cfg(test)]
    fn attributes_and_summaries(&mut self, nodes: &[usize], new_edges: &[usize]) -> StopResult<()> {
        let plan = self.plan_attributes(nodes);
        let calls = plan.iter().map(|batch| batch.call.call()).collect();
        let mut replies = self.bridge.llm_many(calls).into_iter();
        self.apply_attributes(plan, &mut replies)?;
        self.summarize_and_structure(nodes, new_edges)
    }

    /// One attribute call per batch of typed nodes. Every batch reads the
    /// attributes as they stood before any reply, so the calls are independent.
    fn plan_attributes(&mut self, nodes: &[usize]) -> Vec<AttributeBatch> {
        let typed: Vec<(usize, String)> = nodes
            .iter()
            .filter_map(|index| {
                let kind = self.nodes[*index].kind()?.to_string();
                let entity = self.schema.entity_type(&kind)?;
                (!entity.fields.is_empty()).then_some((*index, kind))
            })
            .collect();
        self.attribute_batches(&typed)
            .into_iter()
            .map(|batch| {
                let fields = self.attribute_fields(&batch);
                let call = Planned {
                    stage: "attributes",
                    messages: self.attribute_messages(&batch),
                    schema: schema::attribute_batch(&fields),
                    max_tokens: DEFAULT_MAX_TOKENS,
                    small: true,
                    attribute_extraction: true,
                };
                AttributeBatch {
                    batch,
                    fields,
                    call,
                }
            })
            .collect()
    }

    fn apply_attributes(
        &mut self,
        plan: Vec<AttributeBatch>,
        replies: &mut impl Iterator<Item = StopResult<Value>>,
    ) -> StopResult<()> {
        let mut assigned: Vec<(usize, Vec<(String, Value)>)> = Vec::new();
        for AttributeBatch { batch, fields, .. } in plan {
            let response = next_reply(replies)?;
            assigned.extend(self.attribute_assigned(&batch, &fields, &response)?);
        }
        for (index, attributes) in assigned {
            self.nodes[index].attributes = attributes;
        }
        Ok(())
    }

    fn summarize_and_structure(&mut self, nodes: &[usize], new_edges: &[usize]) -> StopResult<()> {
        let summaries = self.plan_summaries(nodes, new_edges);
        let figures = self.plan_figures(new_edges);
        // Preserve call budget order: required summaries get slots before figures.
        let calls = summaries
            .iter()
            .chain(&figures)
            .map(|(_, call)| call.call())
            .collect();
        let mut replies = self.bridge.llm_many(calls).into_iter();
        self.apply_summaries(summaries, &mut replies)?;
        self.apply_figures(figures, &mut replies)?;
        self.embed_names(nodes)
    }

    /// One optional figure call per batch of new facts that state a figure.
    fn plan_figures(&self, new_edges: &[usize]) -> Vec<(Vec<usize>, Planned)> {
        let facts: Vec<_> = new_edges
            .iter()
            .copied()
            .filter(|index| world_figures::states_figure(&self.edges[*index].fact))
            .collect();
        facts
            .chunks(MAX_FACTS_PER_CALL)
            .map(|batch| {
                let rows = Py::List(
                    batch
                        .iter()
                        .enumerate()
                        .map(|(position, index)| {
                            Py::dict([
                                ("index", Py::Int(position as i64)),
                                ("fact", Py::str(self.edges[*index].fact.as_str())),
                            ])
                        })
                        .collect(),
                );
                (
                    batch.to_vec(),
                    Planned {
                        stage: "figures",
                        messages: prompts::structure_figures(&self.episode.content, &rows),
                        schema: schema::figure_batch(),
                        max_tokens: DEFAULT_MAX_TOKENS,
                        small: true,
                        attribute_extraction: false,
                    },
                )
            })
            .collect()
    }

    fn apply_figures(
        &mut self,
        batches: Vec<(Vec<usize>, Planned)>,
        replies: &mut impl Iterator<Item = StopResult<Value>>,
    ) -> StopResult<()> {
        let mut unread = false;
        for (batch, _) in batches {
            let reply = match next_reply(replies) {
                Ok(reply) => reply,
                Err(Stop::BudgetExceeded(_) | Stop::Invalid(_) | Stop::ModelOutput(_)) => {
                    unread = true;
                    continue;
                }
                // A call after an unreadable one is not sent.
                Err(Stop::NotSent) if unread => continue,
                Err(stop) => return Err(stop),
            };
            for proposal in schema::parse_figure_batch(&reply, batch.len()) {
                let edge = &mut self.edges[batch[proposal.index]];
                edge.figure = world_figures::keep(&edge.fact, &self.episode.content, &proposal);
            }
        }
        Ok(())
    }

    fn plan_summaries(
        &mut self,
        nodes: &[usize],
        new_edges: &[usize],
    ) -> Vec<(Vec<usize>, Planned)> {
        let mut by_node: HashMap<String, Vec<usize>> = HashMap::new();
        for index in new_edges {
            let edge = &self.edges[*index];
            by_node.entry(edge.source.clone()).or_default().push(*index);
            // REPORTS has one subject in both roles. Its fact belongs in that
            // subject's summary once, at the edge's original position.
            if edge.source != edge.target {
                by_node.entry(edge.target.clone()).or_default().push(*index);
            }
        }
        let mut needing = Vec::new();
        // Resolution can map distant spellings to the same arena node.
        // Plan one update before taking snapshots of the batch inputs.
        let mut seen = HashSet::new();
        for index in nodes.iter().filter(|index| seen.insert(**index)) {
            let node_edges = by_node
                .get(&self.nodes[*index].uuid)
                .cloned()
                .unwrap_or_default();
            let mut text = self.nodes[*index].summary.clone();
            if !node_edges.is_empty() {
                let facts = node_edges
                    .iter()
                    .map(|edge| self.edges[*edge].fact.as_str())
                    .filter(|fact| !fact.is_empty())
                    .collect::<Vec<_>>()
                    .join("\n");
                text = format!("{text}\n{facts}").trim().to_string();
            }
            if !text.is_empty() && text.chars().count() <= MAX_SUMMARY_CHARS * 2 {
                self.nodes[*index].summary = text;
                continue;
            }
            needing.push(*index);
        }
        needing
            .chunks(MAX_SUMMARY_NODES)
            .map(|flight| {
                let entities = Py::List(
                    flight
                        .iter()
                        .map(|index| {
                            let node = &self.nodes[*index];
                            Py::dict([
                                ("name", Py::str(node.name.as_str())),
                                ("summary", Py::str(node.summary.as_str())),
                                ("entity_types", labels_py(&node.labels)),
                                ("attributes", Py::Dict(attributes_py(&node.attributes))),
                            ])
                        })
                        .collect(),
                );
                (
                    flight.to_vec(),
                    Planned {
                        stage: "summaries",
                        messages: prompts::summaries_batch(
                            &previous_context(&self.previous),
                            &self.episode.content,
                            &entities,
                        ),
                        schema: schema::summarized_entities(),
                        max_tokens: DEFAULT_MAX_TOKENS,
                        small: true,
                        attribute_extraction: false,
                    },
                )
            })
            .collect()
    }

    fn apply_summaries(
        &mut self,
        batches: Vec<(Vec<usize>, Planned)>,
        replies: &mut impl Iterator<Item = StopResult<Value>>,
    ) -> StopResult<()> {
        for (flight, _) in batches {
            let response = next_reply(replies)?;
            let mut summaries = Vec::new();
            for item in schema::objects(schema::field(&response, "summaries")?)? {
                let name = schema::lax_str(schema::field(item, "name")?)?;
                let summary = schema::lax_str(schema::field(item, "summary")?)?;
                summaries.push((name, summary));
            }
            for (name, summary) in summaries {
                let key = name.to_lowercase();
                let truncated = truncate_at_sentence(&summary, MAX_SUMMARY_CHARS);
                for index in &flight {
                    if self.nodes[*index].name.to_lowercase() == key {
                        self.nodes[*index].summary = truncated.clone();
                    }
                }
            }
        }
        Ok(())
    }

    fn embed_names(&mut self, nodes: &[usize]) -> StopResult<()> {
        let named: Vec<usize> = nodes
            .iter()
            .copied()
            .filter(|index| !self.nodes[*index].name.is_empty())
            .collect();
        if !named.is_empty() {
            let texts: Vec<String> = named
                .iter()
                .map(|index| self.nodes[*index].name.clone())
                .collect();
            let vectors = self.bridge.embed(&texts)?;
            for (index, vector) in named.iter().zip(vectors) {
                self.nodes[*index].name_embedding = Some(vector);
            }
        }
        Ok(())
    }

    fn attribute_payload(&self, batch: &[(usize, String)]) -> Py {
        let entities = Py::List(
            batch
                .iter()
                .enumerate()
                .map(|(position, (index, kind))| {
                    let node = &self.nodes[*index];
                    let entity = self.schema.entity_type(kind).expect("typed entity");
                    Py::dict([
                        ("index", Py::Int(position as i64)),
                        ("name", Py::str(node.name.as_str())),
                        ("type", Py::str(kind.as_str())),
                        ("docstring", Py::str(entity.doc.as_str())),
                        (
                            "fields",
                            Py::Dict(
                                entity
                                    .fields
                                    .iter()
                                    .map(|(name, description)| {
                                        (name.clone(), Py::str(description.as_str()))
                                    })
                                    .collect(),
                            ),
                        ),
                        (
                            "attributes",
                            Py::Dict(
                                entity
                                    .fields
                                    .iter()
                                    .filter_map(|(name, _)| {
                                        node.attribute(name)
                                            .map(|value| (name.clone(), Py::from_value(value)))
                                    })
                                    .collect(),
                            ),
                        ),
                    ])
                })
                .collect(),
        );
        Py::dict([
            ("episode_content", Py::str(self.episode.content.as_str())),
            ("previous_episodes", previous_context(&self.previous)),
            ("entities", entities),
        ])
    }

    fn attribute_messages(&self, batch: &[(usize, String)]) -> Vec<Message> {
        vec![
            Message::new("system", ATTRIBUTE_INSTRUCTIONS),
            Message::new("user", self.attribute_payload(batch).dumps(false)),
        ]
    }

    fn attribute_batches(&self, typed: &[(usize, String)]) -> Vec<Vec<(usize, String)>> {
        let mut batches = Vec::new();
        let mut batch: Vec<(usize, String)> = Vec::new();
        for item in typed {
            if !batch.is_empty() {
                let mut trial = batch.clone();
                trial.push(item.clone());
                if batch.len() >= MAX_ATTRIBUTE_ENTITIES
                    || messages_bytes(&self.attribute_messages(&trial)) > MAX_CASE_BYTES
                {
                    batches.push(std::mem::take(&mut batch));
                }
            }
            batch.push(item.clone());
        }
        if !batch.is_empty() {
            batches.push(batch);
        }
        batches
    }

    /// The worker's response model, cached per operation by its sorted signature.
    fn attribute_fields(&mut self, batch: &[(usize, String)]) -> Vec<(String, String)> {
        let mut key: Vec<(String, Vec<(String, String)>)> = batch
            .iter()
            .map(|(_, kind)| {
                let entity = self.schema.entity_type(kind).expect("typed entity");
                let mut fields = entity.fields.clone();
                fields.sort();
                (kind.clone(), fields)
            })
            .collect();
        key.sort();
        if let Some(fields) = self.response_models.get(&key) {
            return fields.clone();
        }
        let mut fields: Vec<(String, String)> = Vec::new();
        for (_, kind) in batch {
            let entity = self.schema.entity_type(kind).expect("typed entity");
            for (name, description) in &entity.fields {
                if !fields.iter().any(|(existing, _)| existing == name) {
                    fields.push((name.clone(), description.clone()));
                }
            }
        }
        self.response_models.insert(key, fields.clone());
        fields
    }

    fn attribute_assigned(
        &mut self,
        batch: &[(usize, String)],
        fields: &Fields,
        response: &Value,
    ) -> StopResult<Assigned> {
        let (rows, dropped) = parse_attribute_batch(response, batch.len(), fields);
        self.dropped.attributes = self.dropped.attributes.saturating_add(dropped);
        let mut out = Vec::new();
        for (position, (index, kind)) in batch.iter().enumerate() {
            let node = &self.nodes[*index];
            let Some(values) = rows.get(&position) else {
                out.push((*index, node.attributes.clone()));
                continue;
            };
            let entity = self.schema.entity_type(kind).expect("typed entity");
            let mut merged = node.attributes.clone();
            for (name, value) in values {
                let Some(text) = value else { continue };
                if !entity.fields.iter().any(|(field, _)| field == name)
                    || text.chars().count() > ATTRIBUTE_MAX_LENGTH
                {
                    continue;
                }
                match merged.iter_mut().find(|(key, _)| key == name) {
                    Some(slot) => slot.1 = Value::String(text.clone()),
                    None => merged.push((name.clone(), Value::String(text.clone()))),
                }
            }
            // entity_type(**merged): every type field must be a string or null.
            if merged.iter().any(|(key, value)| {
                entity.fields.iter().any(|(field, _)| field == key)
                    && !(value.is_string() || value.is_null())
            }) {
                self.dropped.attributes = self.dropped.attributes.saturating_add(1);
                continue;
            }
            out.push((*index, merged));
        }
        Ok(out)
    }
}

fn messages_bytes(messages: &[Message]) -> usize {
    Py::List(
        messages
            .iter()
            .map(|message| {
                Py::dict([
                    ("role", Py::str(message.role.as_str())),
                    ("content", Py::str(message.content.as_str())),
                ])
            })
            .collect(),
    )
    .dumps(false)
    .len()
}

/// The worker's case batches: at most 16 cases and 96 KiB of encoded messages.
fn edge_batches(pending: Vec<(usize, Vec<Message>)>) -> Vec<Vec<(usize, Vec<Message>)>> {
    let mut batches = Vec::new();
    let mut batch: Vec<(usize, Vec<Message>)> = Vec::new();
    let mut size = 0;
    for item in pending {
        let added = messages_bytes(&item.1) + 32;
        if !batch.is_empty() && (size + added > MAX_CASE_BYTES || batch.len() == MAX_CASES) {
            batches.push(std::mem::take(&mut batch));
            size = 0;
        }
        batch.push(item);
        size += added;
    }
    if !batch.is_empty() {
        batches.push(batch);
    }
    batches
}

enum Decision {
    Unchanged,
    Verbatim(usize),
    Model(Vec<i64>, Vec<i64>, Vec<i64>),
}

/// `EdgeDuplicate`: lax for a single call, strict inside the batch model.
fn parse_edge_duplicate(value: &Value, strict: bool) -> StopResult<Decision> {
    let list = |key: &str| -> StopResult<Vec<i64>> {
        let field = schema::field(value, key)?;
        Ok(if strict {
            schema::strict_int_list(field)?
        } else {
            schema::lax_int_list(field)?
        })
    };
    Ok(Decision::Model(
        list("duplicate_facts")?,
        list("contradicted_facts")?,
        if value.get("same_assertion_facts").is_some() {
            list("same_assertion_facts")?
        } else {
            Vec::new()
        },
    ))
}

/// `CoreAttributeBatch.model_validate(result, strict=True)` per row index.
fn parse_attribute_batch(value: &Value, count: usize, fields: &[(String, String)]) -> (Rows, u32) {
    let mut dropped = 0u32;
    let Some(rows) = value
        .as_object()
        .and_then(|object| object.get("entities"))
        .and_then(Value::as_array)
    else {
        return (HashMap::new(), count as u32);
    };
    let mut parsed = HashMap::new();
    for row in rows {
        let Some(row) = row.as_object() else {
            dropped = dropped.saturating_add(1);
            continue;
        };
        if row.keys().any(|key| key != "index" && key != "attributes") {
            dropped = dropped.saturating_add(1);
            continue;
        }
        let Some(index) = row.get("index").and_then(Value::as_i64) else {
            dropped = dropped.saturating_add(1);
            continue;
        };
        let Some(attributes) = row.get("attributes").and_then(Value::as_object) else {
            dropped = dropped.saturating_add(1);
            continue;
        };
        let mut values = Vec::new();
        let mut bad = false;
        for (name, _) in fields {
            match attributes.get(name) {
                None | Some(Value::Null) => values.push((name.clone(), None)),
                Some(Value::String(text)) => values.push((name.clone(), Some(text.clone()))),
                Some(_) => bad = true,
            }
        }
        let Ok(index) = usize::try_from(index) else {
            dropped = dropped.saturating_add(1);
            continue;
        };
        if bad || index >= count || parsed.contains_key(&index) {
            dropped = dropped.saturating_add(1);
            continue;
        }
        parsed.insert(index, values);
    }
    (parsed, dropped)
}

/// Stage-level access for the golden tests, which drive each stage with the
/// same inputs the Python worker's functions took.
#[cfg(test)]
pub(super) struct Harness<'a, 'b> {
    run: Run<'a, 'b>,
}

#[cfg(test)]
impl<'a, 'b> Harness<'a, 'b> {
    pub(super) fn new(
        bridge: &'a mut Bridge<'b>,
        schema: &'a Schema,
        episode: Episode,
        previous: Vec<PreviousEpisode>,
        instructions: String,
        graph: Graph,
        text: &'a dyn ClaimText,
    ) -> Self {
        Self {
            run: Run {
                bridge,
                schema,
                episode,
                previous,
                instructions,
                graph,
                text,
                source: None,
                nodes: Vec::new(),
                edges: Vec::new(),
                identity: IdentityResolutions::default(),
                response_models: HashMap::new(),
                graph_codes: None,
                tally: ResolutionTally::default(),
                dropped: DroppedRows::default(),
            },
        }
    }

    pub(super) fn tally(&self) -> ResolutionTally {
        self.run.tally
    }

    pub(super) fn dropped(&self) -> DroppedRows {
        self.run.dropped
    }

    pub(super) fn assertion_links(&self) -> &[AssertionLink] {
        &self.run.graph.links
    }

    pub(super) fn node(&self, index: usize) -> &Node {
        &self.run.nodes[index]
    }

    pub(super) fn edge(&self, index: usize) -> &Edge {
        &self.run.edges[index]
    }

    pub(super) fn add_node(&mut self, node: Node) -> usize {
        self.run.push_node(node)
    }

    pub(super) fn add_edge(&mut self, mut edge: Edge) -> usize {
        if edge.assertions.source_ids.is_empty() {
            self.run.set_initial_assertion(&mut edge);
        }
        self.run.push_edge(edge)
    }

    pub(super) fn extract_nodes(&mut self) -> StopResult<Vec<usize>> {
        self.run.extract_nodes()
    }

    /// One hybrid edge search over the stored World, as resolution runs it.
    pub(super) fn search_edges(
        &mut self,
        query: &str,
        vector: &[f32],
        allowed: Option<&HashSet<String>>,
    ) -> Vec<Edge> {
        self.run
            .edge_search(query, vector, allowed)
            .expect("fixture claim text available")
            .into_iter()
            .map(|index| self.run.edges[index].clone())
            .collect()
    }

    pub(super) fn resolve_with_candidates(
        &mut self,
        extracted: &[usize],
        candidates: Vec<Vec<Node>>,
    ) -> StopResult<(Vec<usize>, HashMap<String, String>)> {
        self.run.resolve_with_candidates(extracted, candidates)
    }

    pub(super) fn extract_edges(&mut self, nodes: &[usize]) -> StopResult<Vec<usize>> {
        self.run.extract_edges(nodes)
    }

    #[allow(clippy::type_complexity)]
    pub(super) fn decide_edges(
        &mut self,
        extracted: &[usize],
        related: Vec<Vec<usize>>,
        others: Vec<Vec<usize>>,
    ) -> StopResult<(Vec<usize>, Vec<usize>, Vec<usize>)> {
        self.run.decide_edges(extracted, related, others)
    }

    pub(super) fn attributes_and_summaries(
        &mut self,
        nodes: &[usize],
        new_edges: &[usize],
    ) -> StopResult<()> {
        self.run.attributes_and_summaries(nodes, new_edges)
    }

    pub(super) fn summarize_and_structure(
        &mut self,
        nodes: &[usize],
        edges: &[usize],
    ) -> StopResult<()> {
        self.run.summarize_and_structure(nodes, edges)
    }

    pub(super) fn structure_figures(&mut self, new_edges: &[usize]) -> StopResult<()> {
        self.run.summarize_and_structure(&[], new_edges)
    }
}

#[cfg(test)]
mod identity_tests {
    use super::*;
    use crate::knowledge::graph_inference::{InferenceDisposition, InferenceReply};
    use crate::knowledge::world_extract::bridge::BridgeConfig;
    use crate::knowledge::world_extract::search::MemoryClaimText;
    use serde_json::json;

    #[test]
    fn resolution_records_only_new_stored_spellings_and_tracks_same_chunk_claims() {
        for (names, source, has_acme_alias, expected) in [
            (vec!["Acme Corporation"], "Acme Corporation", false, vec![]),
            (vec!["ACME GROUP"], "ACME GROUP", false, vec![]),
            (
                vec!["Acme Corporation", "Acme Corporation"],
                "Acme Corporation",
                false,
                vec![],
            ),
            (
                vec!["Acme Corporation", "ACME CORPORATION"],
                "Acme Corporation",
                false,
                vec![],
            ),
            (vec!["Acme Corporation", "Acme"], "Acme", true, vec![]),
            (
                vec!["Acme Labs"],
                "Acme Labs",
                false,
                vec![(ResolutionOrigin::Resolver, "Acme Labs")],
            ),
            (
                vec!["Acme Corporation", "Acme"],
                "Acme",
                false,
                vec![(ResolutionOrigin::SameChunk, "Acme")],
            ),
        ] {
            let extracted: Vec<Value> = names
                .into_iter()
                .chain(["Engine"])
                .map(|name| json!({"name": name, "entity_type_id": 0}))
                .collect();
            let mut infer = |request: Value| {
                let body = if request["kind"] == "embedding" {
                    let vectors = request["inputs"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|input| {
                            let mut vector = vec![0.0; 128];
                            vector[usize::from(input == "Engine")] = 1.0;
                            vector
                        })
                        .collect::<Vec<_>>();
                    json!({"status": "ok", "vectors": vectors})
                } else {
                    let reply = match request["stage"].as_str().unwrap() {
                        "extract_nodes" => json!({"extracted_entities": extracted}),
                        "dedupe_nodes" => json!({
                            "entity_resolutions": [{"id": 0, "name": source, "duplicate_candidate_id": 0}]
                        }),
                        "extract_edges" => json!({
                            "edges": [{
                                "source_entity_name": source, "target_entity_name": "Engine",
                                "relation_type": "OWNS", "fact": "Acme owns Engine."
                            }]
                        }),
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
            let mut embed = vec![0.0; 128];
            embed[0] = 1.0;
            let mut spellings = vec!["Acme Group".into()];
            if has_acme_alias {
                spellings.push("Acme".into());
            }
            let graph = Graph {
                nodes: vec![Node {
                    uuid: "stored-acme".into(),
                    name: "Acme Corporation".into(),
                    labels: vec!["Entity".into()],
                    summary: String::new(),
                    attributes: Vec::new(),
                    name_embedding: Some(embed),
                    spellings,
                }],
                ..Graph::default()
            };
            let mut bridge = Bridge::new(
                BridgeConfig {
                    scope: json!({}),
                    operation_id: "identity-test".into(),
                    profile: "fixture".into(),
                    fast_profile: String::new(),
                    timeout_ms: 10_000,
                    max_llm_calls: 16,
                    max_embedding_calls: 16,
                },
                &mut infer,
            );
            let output = add_episode(
                Input {
                    episode: Episode {
                        key: "identity-episode".into(),
                        content: "Acme owns Engine.".into(),
                        valid_at: now(),
                        source: None,
                    },
                    previous: Vec::new(),
                    schema: &Schema {
                        entity_types: vec![],
                        edge_types: vec![],
                        edge_map: vec![],
                    },
                    instructions: String::new(),
                    graph,
                    text: &MemoryClaimText::new(std::iter::empty()).unwrap(),
                    source: None,
                },
                &mut bridge,
            )
            .unwrap();
            assert_eq!(output.edges.len(), 1, "{source}");
            assert_eq!(output.edges[0].source, "stored-acme", "{source}");
            assert_eq!(
                output
                    .resolutions
                    .iter()
                    .map(|row| (row.origin, row.mention.name.as_str()))
                    .collect::<Vec<_>>(),
                expected,
                "{source}",
            );
            for row in output.resolutions {
                assert_eq!(row.survivor_uuid, "stored-acme");
                assert_eq!(row.claims, [(output.edges[0].uuid.clone(), 0)].into());
            }
        }
    }
}
