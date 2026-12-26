//! A private in-memory index per authorized journal cut. Nothing here is persisted.
mod canvas;
mod graph;
mod loader;
mod search;
#[cfg(test)]
mod tests;

use crate::{
    access::{self, Audience, Reader},
    belief::{AuthorityTier, TaintClass, Trust},
    digest,
    scope::Session,
    Error, ObservationRecord, Result,
};
use chrono::DateTime;
use graph::WorldCsr;
use loader::Replay;
use search::Index;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Mode {
    Search,
    Neighborhood,
    Ppr,
    Paths,
    Compare,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum ViewMode {
    All,
    Grouped,
}

type IdentityPair = (String, String, crate::IdentityDecision);
type ClaimPair = (String, String, Option<String>, Option<String>);
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    #[serde(skip)]
    pub grant_epoch: String,
    #[serde(skip)]
    pub(crate) binding_terms: Option<Vec<String>>,
    #[serde(default)]
    workspace_aliases: Vec<Vec<String>>,
    #[serde(default)]
    public_aliases: Vec<Vec<String>>,
    #[serde(default)]
    identity_reviews: Vec<IdentityPair>,
    #[serde(default)]
    claim_reviews: Vec<ClaimPair>,
    mode: Mode,
    query: Option<String>,
    from: Option<String>,
    to: Option<String>,
    community_id: Option<String>,
    view_mode: Option<ViewMode>,
    canvas_limit: Option<usize>,
    as_of: Option<String>,
    valid_at: Option<String>,
    cursor: Option<usize>,
    generation: Option<i64>,
    limit: Option<usize>,
    hops: Option<usize>,
}

impl Request {
    fn evidence_page(&self) -> bool {
        self.mode != Mode::Neighborhood || self.from.is_some()
    }

    fn validate(&self, generation: i64) -> Result<()> {
        if self.generation.is_some_and(|g| g != generation) {
            return Err(Error::HeadConflict);
        }
        if self.limit.is_some_and(|n| !(1..=500).contains(&n))
            || self.canvas_limit.is_some_and(|n| !(1..=2000).contains(&n))
            || self.hops.is_some_and(|n| !(1..=8).contains(&n))
            || self.cursor.unwrap_or(0) > 1_000_000
            || [&self.query, &self.from, &self.to, &self.community_id]
                .into_iter()
                .flatten()
                .any(|s| s.trim().is_empty() || s.len() > 2048)
            || (matches!(self.mode, Mode::Paths | Mode::Compare)
                && (self.from.is_none() || self.to.is_none()))
            || (self.mode == Mode::Search && self.query.is_none())
            || (self.mode == Mode::Ppr && self.from.is_none() && self.query.is_none())
        {
            return Err(Error::Invalid);
        }
        Ok(())
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Citation {
    revision_id: String,
    byte_start: u32,
    byte_end: u32,
    selected_digest: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    cell: Option<Value>,
}

#[derive(Clone, Copy, Eq, PartialEq, Ord, PartialOrd, Serialize)]
#[serde(rename_all = "snake_case")]
enum Origin {
    ChatAuthored,
    #[serde(untagged)]
    Source(TaintClass),
}

struct Fact {
    can_review: bool,
    promoted: bool,
    span: String,
    citation: Citation,
    recorded_at: String,
    from: String,
    to: String,
    relation: String,
    title: String,
    url: Option<String>,
    raw_row: Option<Value>,
    identifiers: Option<Value>,
    excerpt: String,
    aliases: Vec<String>,
    name_only: bool,
    observation: Option<ObservationRecord>,
    rank: AuthorityTier,
    origins: BTreeSet<Origin>,
    checksum: String,
}

type Facts = BTreeMap<i64, Fact>;
type Head = ((i64, i64), i64, i64);

impl Reader {
    fn origins(&self, visibility: Audience, trust: Trust) -> Option<BTreeSet<Origin>> {
        match visibility {
            Audience::Project => {
                if *self != Self::Public {
                    Some(BTreeSet::from([Origin::ChatAuthored]))
                } else {
                    None
                }
            }
            Audience::Desktop if *self != Self::Desktop => None,
            _ => Some(trust.origins.into_iter().map(Origin::Source).collect()),
        }
    }
}

#[derive(PartialEq)]
struct Cut {
    grant_epoch: String,
    workspace_aliases: Vec<Vec<String>>,
    identity_reviews: Vec<IdentityPair>,
    claim_reviews: Vec<ClaimPair>,
    principal: String,
    scope: String,
    destination: String,
    config: (i64, i64),
    reader: Reader,
    as_of: Option<i64>,
    valid_at: Option<i64>,
}

#[derive(PartialEq)]
struct Stamp {
    generation: i64,
    sequence: i64,
    external: i64,
}

struct Entry {
    cut: Cut,
    stamp: Stamp,
    index: Index,
    graph: WorldCsr,
    replay: Replay,
}

#[derive(Default)]
pub(crate) struct Cache(VecDeque<Entry>);

fn micros(s: &str) -> Result<i64> {
    Ok(DateTime::parse_from_rfc3339(s)
        .map_err(|_| Error::Invalid)?
        .timestamp_micros())
}

impl Cache {
    pub(crate) fn query(
        &mut self,
        session: &Session<'_>,
        destination: &str,
        (config, sequence, generation): Head,
        reader: Reader,
        request: Request,
        live: &impl Fn() -> bool,
    ) -> Result<Value> {
        request.validate(generation)?;
        if (!request.workspace_aliases.is_empty() && reader != Reader::Desktop)
            || request.public_aliases.len() > 2048
            || request.workspace_aliases.len() > 2048
            || request
                .workspace_aliases
                .iter()
                .chain(&request.public_aliases)
                .any(|group| {
                    group.len() > 32
                        || group
                            .iter()
                            .any(|item| item.trim().is_empty() || item.len() > 2048)
                })
        {
            return Err(Error::Invalid);
        }
        let cut = Cut {
            grant_epoch: request.grant_epoch.clone(),
            workspace_aliases: request
                .workspace_aliases
                .iter()
                .chain(&request.public_aliases)
                .cloned()
                .collect(),
            identity_reviews: request.identity_reviews.clone(),
            claim_reviews: request.claim_reviews.clone(),
            principal: session.principal.clone(),
            scope: session.scope.clone(),
            destination: destination.into(),
            config,
            reader,
            as_of: request.as_of.as_deref().map(micros).transpose()?,
            valid_at: request.valid_at.as_deref().map(micros).transpose()?,
        };
        let stamp = Stamp {
            generation,
            sequence,
            external: session
                .db
                .query_row("PRAGMA main.data_version", [], |r| r.get(0))?,
        };
        let old = self
            .0
            .iter()
            .position(|e| e.cut == cut)
            .and_then(|i| self.0.remove(i));
        let entry = match old {
            Some(entry) if entry.stamp == stamp => entry,
            old => {
                // Grant mutations clear this cache. Another connection may revoke any prefix.
                let (mut index, prefix) = match old {
                    Some(e)
                        if e.stamp.external == stamp.external
                            && e.stamp.sequence < sequence
                            && e.stamp.generation < generation
                            && !e.replay.unavailable =>
                    {
                        (e.index, Some((e.replay, e.graph)))
                    }
                    Some(e) => (e.index, None),
                    None => (Index::new()?, None),
                };
                let (facts, replay) = cut.load(session, sequence, prefix, live)?;
                let graph = WorldCsr::reviewed(
                    facts,
                    &cut.workspace_aliases,
                    &cut.identity_reviews,
                    &cut.claim_reviews,
                )?;
                index.update(&graph)?;
                Entry {
                    cut,
                    stamp,
                    index,
                    graph,
                    replay,
                }
            }
        };
        self.0.push_front(entry);
        self.0.truncate(16);
        if !live() {
            return Err(Error::Denied);
        }
        if let Some(terms) = request.binding_terms {
            return self.0[0].graph.bindings(terms, live);
        }
        self.0[0].page(&request)
    }
}

fn field<'a>(v: &'a Value, name: &str) -> Result<&'a str> {
    v[name]
        .as_str()
        .filter(|v| !v.is_empty())
        .ok_or(Error::Storage)
}

impl Entry {
    fn page(&self, q: &Request) -> Result<Value> {
        let graph = &self.graph;
        let mut matches = match &q.query {
            Some(text) => self.index.search(
                text,
                if q.mode == Mode::Search {
                    self.graph.assertions.len()
                } else {
                    128
                },
            )?,
            None => vec![],
        };
        let mut result = graph.select(q, &mut matches)?;
        let offset = q.cursor.unwrap_or(0);
        let limit = graph.page_limit(q, &result, offset);
        result.shared.truncate(limit);
        result.relations.truncate(limit);
        let hits: Vec<_> = result
            .rows
            .iter()
            .enumerate()
            .skip(offset)
            .take(limit)
            .map(|(rank, &(i, score))| {
                let mut hit = graph.hit(i, score);
                if q.mode == Mode::Search {
                    hit["bm25"] = json!(matches[rank].bm25);
                }
                hit
            })
            .collect();
        let canvas_limit = q
            .canvas_limit
            .filter(|_| result.overview && self.cut.reader == Reader::Desktop);
        let canvas = graph.canvas(q, &result, offset, limit, canvas_limit)?;
        let refs: Vec<_> = if result.overview {
            self.replay
                .restricted
                .values()
                .skip(offset)
                .take(limit)
                .collect()
        } else if let Some(id) = q.query.as_deref().filter(|s| s.len() == 64) {
            self.replay
                .restricted
                .values()
                .filter(|r| r["revisionId"] == id)
                .take(1)
                .collect()
        } else {
            vec![]
        };
        let refs_len = if result.overview {
            self.replay.restricted.len()
        } else {
            0
        };
        let next = offset + limit;
        let next_canvas = offset + canvas_limit.unwrap_or(limit);
        let more_canvas = next_canvas < canvas.total;
        let more =
            (canvas_limit.is_none() && more_canvas) || next < result.rows.len().max(refs_len);
        let truncated = canvas.truncated || result.truncated;
        Ok(json!({
            "timeBasis":"recorded_at",
            "restrictedRefs": refs,
            "generation": self.stamp.generation,
            "entityCount": graph.entities.len(),
            "cursor": more.then_some(next),
            "canvas": { "cursor": more_canvas.then_some(next_canvas), "truncated": more_canvas || truncated },
            "hits": hits,
            "nodes": canvas.nodes,
            "edges": canvas.edges,
            "collapsed": canvas.collapsed,
            "truncated": more || more_canvas || truncated,
            "sharedNeighbors": result.shared,
            "sharedRelations": result.relations,
            "alignedMetrics": result.metrics,
        }))
    }
}
