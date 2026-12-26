//! Explicit, principal-specific World publications. No discovery, persistence or background work.
//! Only the trusted host may enroll facts and attest to their complete dependencies.

mod pagerank;
pub mod retrieval;

use crate::{
    id, records::text, Context, Document, Error, Pin, Result, Scope, Settings, State, Store,
};
use rusqlite::TransactionBehavior::Deferred;
use std::collections::{BTreeMap, BTreeSet, HashMap};

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Reference {
    pub id: String,
    pub revision: u64,
}

/// None retracts this lineage. A publication can include history in any order.
pub struct Change<T> {
    pub key: Reference,
    pub value: Option<T>,
}

pub enum Evidence {
    Passage(Pin),
    Asset(String),
    Observation { stream: String, revision: i64 },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Node {
    pub label: String,
    pub citations: Vec<Reference>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Relation {
    pub from: Reference,
    pub to: Reference,
    pub label: String,
    pub citations: Vec<Reference>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Version {
    pub config_revision: i64,
    pub publication: u64,
    pub authority: u64,
}

/// All records must belong to this authenticated context and explicit host allowlist.
/// Withheld successors must still shadow their predecessors (supply a tombstone).
pub struct Publication {
    pub context: Context,
    pub version: Version,
    pub citations: Vec<Change<Evidence>>,
    pub nodes: Vec<Change<Node>>,
    pub edges: Vec<Change<Relation>>,
}

#[derive(Debug, PartialEq)]
pub struct RankedNode {
    pub key: Reference,
    pub node: Node,
    pub score: f64,
    pub hops: usize,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Edge {
    pub key: Reference,
    pub relation: Relation,
}

/// Host read model. Keep pins on the host and expose only authorized reference pairs.
pub struct Projection {
    pub schema: u32,
    pub scope: Scope,
    pub session_id: String,
    pub epoch: i64,
    pub version: Version,
    pub nodes: Vec<RankedNode>,
    pub edges: Vec<Edge>,
    pub citations: Vec<Reference>,
    pub truncated: bool,
}

pub struct Query<'a> {
    pub seeds: &'a [Reference],
    pub hops: usize,
    pub max_nodes: usize,
    pub max_edges: usize,
}

impl Query<'_> {
    fn validate(&self) -> Result<()> {
        if self.seeds.is_empty()
            || self.seeds.len() > 4096
            || self.hops > 8
            || !(1..=1024).contains(&self.max_nodes)
            || self.max_edges > 8192
        {
            return Err(Error::Invalid);
        }
        for seed in self.seeds {
            id(&seed.id)?;
        }
        Ok(())
    }
}

fn heads<T>(records: &[Change<T>]) -> Result<impl Iterator<Item = (&Reference, &T)>> {
    let mut latest = BTreeMap::<&str, &Change<T>>::new();
    let mut seen = BTreeSet::new();
    for change in records {
        id(&change.key.id)?;
        if change.key.revision == 0 || !seen.insert(&change.key) {
            return Err(Error::Invalid);
        }
        let head = latest.entry(&change.key.id).or_insert(change);
        if head.key.revision < change.key.revision {
            *head = change;
        }
    }
    Ok(latest
        .into_values()
        .filter_map(|head| Some((&head.key, head.value.as_ref()?))))
}

impl Evidence {
    fn resolve(&self, store: &mut Store, ctx: &Context) -> Result<Pin> {
        match self {
            Self::Passage(pin) => store.resolve(ctx, pin).map(|_| pin.clone()),
            Self::Asset(key) => Ok(store.asset(ctx, key)?.original.pin),
            Self::Observation { stream, revision } => store
                .observation_history(ctx, stream, i64::MAX)?
                .pop()
                .filter(|head| head.revision == *revision)
                .map(|head| head.original.pin)
                .ok_or(Error::Unavailable),
        }
    }
}

struct Arc<'a> {
    key: &'a Reference,
    relation: &'a Relation,
    target: usize,
}

struct Graph<'a> {
    nodes: Vec<(&'a Reference, &'a Node)>,
    offsets: Vec<usize>,
    arcs: Vec<Arc<'a>>,
    pins: BTreeMap<&'a Reference, Pin>,
}

impl<'a> Graph<'a> {
    fn build(store: &mut Store, input: &'a Publication) -> Result<Self> {
        let ctx = &input.context;
        let config = store.config(ctx)?;
        if config.revision != input.version.config_revision
            || !matches!(
                config.state,
                State::Available(Document {
                    settings: Settings::Fields(_),
                    ..
                })
            )
        {
            return Err(Error::Denied);
        }
        if input.citations.len() > 65536 || input.nodes.len() > 65536 || input.edges.len() > 524288
        {
            return Err(Error::Invalid);
        }
        let mut pins = BTreeMap::new();
        for (key, evidence) in heads(&input.citations)? {
            match evidence.resolve(store, ctx) {
                Ok(pin) => {
                    pins.insert(key, pin);
                }
                Err(Error::Denied | Error::Missing | Error::Unavailable) => continue,
                Err(err) => return Err(err),
            }
        }
        let visible = |refs: &[Reference]| {
            (1..=16).contains(&refs.len()) && refs.iter().all(|key| pins.contains_key(key))
        };
        let mut nodes = Vec::new();
        let mut indices = BTreeMap::new();
        for (key, node) in heads(&input.nodes)? {
            if visible(&node.citations) {
                text(&node.label)?;
                indices.insert(key, nodes.len());
                nodes.push((key, node));
            }
        }
        let mut offsets = vec![0; nodes.len() + 1];
        let mut rows = Vec::new();
        for (key, relation) in heads(&input.edges)? {
            let (Some(&from), Some(&target)) =
                (indices.get(&relation.from), indices.get(&relation.to))
            else {
                continue;
            };
            if visible(&relation.citations) {
                text(&relation.label)?;
                offsets[from + 1] += 1;
                rows.push((
                    from,
                    Arc {
                        key,
                        relation,
                        target,
                    },
                ));
            }
        }
        for i in 1..offsets.len() {
            offsets[i] += offsets[i - 1];
        }
        rows.sort_unstable_by_key(|(from, arc)| (*from, arc.target, arc.key));
        Ok(Self {
            nodes,
            offsets,
            arcs: rows.into_iter().map(|(_, arc)| arc).collect(),
            pins,
        })
    }
}

/// Borrows a single connection exclusively. Only other connections can commit changes.
pub struct World<'a> {
    store: &'a mut Store,
    input: &'a Publication,
    graph: Graph<'a>,
    epoch: i64,
    data_version: i64,
}

fn stamp(store: &mut Store, ctx: &Context) -> Result<(i64, i64)> {
    store.transaction(ctx, Deferred, |s| {
        Ok((
            s.epoch,
            s.db.query_row("PRAGMA data_version", [], |r| r.get(0))?,
        ))
    })
}

impl<'a> World<'a> {
    /// The host checks the complete principal, publication, authority generation and abort signal.
    pub fn build(
        store: &'a mut Store,
        input: &'a Publication,
        current: impl Fn(&Context, Version) -> bool,
    ) -> Result<Self> {
        if !current(&input.context, input.version) {
            return Err(Error::Denied);
        }
        let (epoch, data_version) = stamp(store, &input.context)?;
        let graph = Graph::build(store, input)?;
        let mut world = Self {
            store,
            input,
            graph,
            epoch,
            data_version,
        };
        world.check(&current)?;
        Ok(world)
    }

    fn check(&mut self, current: &impl Fn(&Context, Version) -> bool) -> Result<()> {
        if !current(&self.input.context, self.input.version)
            || stamp(self.store, &self.input.context)? != (self.epoch, self.data_version)
        {
            return Err(Error::Denied);
        }
        Ok(())
    }

    /// Rebuild after invalidation. Repeat the read at delivery if the result is queued.
    pub fn read(
        &mut self,
        query: &Query<'_>,
        current: impl Fn(&Context, Version) -> bool,
    ) -> Result<Projection> {
        query.validate()?;
        self.check(&current)?;
        let projection = self.graph.project(query, self.input, self.epoch);
        self.check(&current)?;
        Ok(projection)
    }

    /// Open only an exact citation still reachable from this authorized query.
    pub fn resolve(
        &mut self,
        query: &Query<'_>,
        citation: &Reference,
        current: impl Fn(&Context, Version) -> bool,
    ) -> Result<String> {
        id(&citation.id)?;
        let result = self.read(query, &current)?;
        if result.citations.binary_search(citation).is_err() {
            return Err(Error::Unavailable);
        }
        let bytes = self
            .store
            .resolve(&self.input.context, &self.graph.pins[citation])?;
        self.check(&current)?;
        Ok(bytes)
    }
}

impl Graph<'_> {
    fn project(&self, q: &Query<'_>, input: &Publication, epoch: i64) -> Projection {
        let mut seeds: Vec<_> = q
            .seeds
            .iter()
            .filter_map(|seed| self.nodes.binary_search_by_key(&seed, |(key, _)| *key).ok())
            .collect();
        seeds.sort_unstable();
        seeds.dedup();
        let mut truncated = seeds.len() > q.max_nodes;
        seeds.truncate(q.max_nodes);
        let seed_count = seeds.len();
        let mut local = HashMap::new();
        let mut queue = Vec::new();
        for seed in seeds {
            local.insert(seed, queue.len());
            queue.push((seed, 0));
        }
        let mut arcs = Vec::new();
        let mut degree = Vec::new();
        let mut from = 0;
        'expand: while from < queue.len() {
            let (row, hops) = queue[from];
            if hops == q.hops {
                break;
            }
            degree.push(0);
            for arc in &self.arcs[self.offsets[row]..self.offsets[row + 1]] {
                if arcs.len() == q.max_edges {
                    truncated = true;
                    break 'expand;
                }
                let to = match local.get(&arc.target) {
                    Some(&to) => to,
                    None if queue.len() == q.max_nodes => {
                        truncated = true;
                        break 'expand;
                    }
                    None => {
                        let to = queue.len();
                        queue.push((arc.target, hops + 1));
                        local.insert(arc.target, to);
                        to
                    }
                };
                arcs.push((from, to, arc));
                degree[from] += 1;
            }
            from += 1;
        }
        degree.resize(queue.len(), 0);
        let scores = pagerank::rank(
            queue.len(),
            &arcs,
            pagerank::Restart::Uniform {
                seeds: seed_count,
                degree: &degree,
            },
            |_| 1.,
        );
        let mut citations = BTreeSet::new();
        let mut cite = |refs: &[Reference]| {
            citations.extend(refs.iter().cloned());
        };
        let mut nodes: Vec<_> = queue
            .into_iter()
            .zip(scores)
            .map(|((index, hops), score)| {
                let (key, node) = self.nodes[index];
                cite(&node.citations);
                RankedNode {
                    key: key.clone(),
                    node: node.clone(),
                    hops,
                    score,
                }
            })
            .collect();
        nodes.sort_unstable_by(|a, b| b.score.total_cmp(&a.score).then_with(|| a.key.cmp(&b.key)));
        let edges = arcs
            .into_iter()
            .map(|(_, _, arc)| {
                cite(&arc.relation.citations);
                Edge {
                    key: arc.key.clone(),
                    relation: arc.relation.clone(),
                }
            })
            .collect();
        Projection {
            schema: 1,
            scope: input.context.scope.clone(),
            session_id: input.context.session_id.clone(),
            epoch,
            version: input.version,
            nodes,
            edges,
            citations: citations.into_iter().collect(),
            truncated,
        }
    }
}
