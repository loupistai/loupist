use super::{
    graph::{Assertion, Entity, Selection, WorldCsr},
    *,
};
use std::{
    cmp::Reverse,
    collections::{BTreeSet, HashSet},
};

const COLLAPSE: usize = 1000;
const MAX_EDGES: usize = 4000;
const MAX_NODES: usize = 1000;

pub(super) struct Group {
    id: String,
    pub members: Vec<usize>,
    facts: Vec<usize>,
    edges: BTreeMap<usize, Vec<usize>>,
}

pub(super) struct Communities {
    groups: Vec<Group>,
    membership: Vec<usize>,
    order: Vec<usize>,
}

impl Communities {
    pub fn build(entities: &[Entity], rows: &[Assertion]) -> Result<Self> {
        let mut groups: Vec<Group> = vec![];
        let mut membership = vec![];
        let mut labels = HashMap::new();
        for (i, e) in entities.iter().enumerate() {
            if e.facts.is_empty() {
                return Err(Error::Storage);
            }
            let mut votes = HashMap::from([(i, 1)]);
            for &j in &e.facts {
                if let Some(other) = rows.get(j).ok_or(Error::Storage)?.other(i) {
                    if other >= entities.len() {
                        return Err(Error::Storage);
                    }
                    *votes.entry(other).or_default() += 1;
                }
            }
            let label = votes
                .into_iter()
                .max_by_key(|(n, v)| (*v, entities[*n].degree, Reverse(&entities[*n].id)))
                .ok_or(Error::Storage)?
                .0;
            let index = *labels.entry(label).or_insert_with(|| {
                groups.push(Group {
                    id: format!("c-{}", entities[label].id),
                    members: vec![],
                    facts: vec![],
                    edges: BTreeMap::new(),
                });
                groups.len() - 1
            });
            groups[index].members.push(i);
            membership.push(index);
        }
        for (i, a) in rows.iter().enumerate() {
            let group = |n: usize| membership.get(n).copied().ok_or(Error::Storage);
            let from = group(a.from)?;
            groups[from].facts.push(i);
            if let Some(to) = a.to.map(group).transpose()?.filter(|&to| to != from) {
                groups[to].facts.push(i);
                groups[from].edges.entry(to).or_default().push(i);
            }
        }
        for g in &mut groups {
            if g.facts.is_empty() {
                return Err(Error::Storage);
            }
            g.members.sort_unstable_by_key(|&n| {
                let e = &entities[n];
                (rows[e.facts[0]].priority().0, Reverse(e.degree), &e.id)
            });
            g.facts
                .sort_by(|&i, &j| rows[i].priority().cmp(&rows[j].priority()));
        }
        let mut order: Vec<_> = (0..groups.len()).collect();
        order.sort_unstable_by_key(|&g| {
            (
                rows[groups[g].facts[0]].priority().0,
                Reverse(groups[g].members.len()),
                &groups[g].id,
            )
        });
        Ok(Self {
            groups,
            membership,
            order,
        })
    }
    pub fn find(&self, id: &str) -> Result<&Group> {
        self.groups
            .iter()
            .find(|g| g.id == id)
            .ok_or(Error::CommunityNotFound)
    }
}

pub(super) struct Canvas {
    pub nodes: Vec<Value>,
    pub edges: Vec<Value>,
    pub collapsed: bool,
    pub truncated: bool,
    pub total: usize,
}

impl WorldCsr {
    fn collapsed(&self, q: &Request) -> bool {
        q.community_id.is_none()
            && q.from.is_none()
            && match q.view_mode {
                Some(ViewMode::All) => false,
                Some(ViewMode::Grouped) => true,
                None => self.entities.len() >= COLLAPSE,
            }
    }

    fn canvas_node(&self, q: &Request, n: usize) -> Option<usize> {
        let g = self.groups.membership[n];
        if q.community_id
            .as_ref()
            .is_some_and(|id| *id != self.groups.groups[g].id)
        {
            return None;
        }
        Some(if self.collapsed(q) { g } else { n })
    }

    pub fn page_limit(&self, q: &Request, result: &Selection, offset: usize) -> usize {
        let limit = q.limit.unwrap_or(120);
        if !q.evidence_page() {
            return limit;
        }
        // Keep the origin and both endpoints on each page. Resume at the first omitted fact.
        let mut nodes: HashSet<_> = result
            .focus
            .iter()
            .filter_map(|&n| self.canvas_node(q, n))
            .collect();
        for (count, &(i, _)) in result.rows.iter().skip(offset).take(limit).enumerate() {
            let row = &self.assertions[i];
            nodes.extend(self.canvas_node(q, row.from));
            nodes.extend(row.to.and_then(|n| self.canvas_node(q, n)));
            if nodes.len() > MAX_NODES {
                return count.max(1);
            }
        }
        limit
    }

    fn summary(&self, indices: &[usize], mut data: Value) -> Value {
        let mut ranks = BTreeSet::new();
        let mut origins = BTreeSet::new();
        let mut contested = 0;
        for &i in indices {
            let a = &self.assertions[i];
            ranks.insert(a.fact.rank as u8);
            origins.extend(a.fact.origins.iter().copied());
            contested += usize::from(a.contested);
        }
        if indices
            .iter()
            .all(|&i| self.assertions[i].fact.url.is_some())
        {
            data["allCited"] = json!(true);
        }
        data["authorityRanks"] = json!(ranks);
        data["originTaintJson"] = json!(origins);
        data["contestedCount"] = json!(contested);
        data["evidenceCount"] = json!(indices.len());
        data["citations"] = json!(indices
            .iter()
            .take(4)
            .map(|&i| &self.assertions[i].fact.citation)
            .collect::<Vec<_>>());
        data
    }

    fn entity_node(&self, n: usize) -> Value {
        let e = &self.entities[n];
        self.summary(
            &e.facts,
            json!({
                "id":e.id,"kind":"entity","label":e.label,"degree":e.degree,
                "communityId":self.groups.groups[self.groups.membership[n]].id
            }),
        )
    }

    fn group_node_id(&self, g: usize) -> &str {
        let group = &self.groups.groups[g];
        match group.members.as_slice() {
            [n] => &self.entities[*n].id,
            _ => &group.id,
        }
    }

    pub fn canvas(
        &self,
        q: &Request,
        result: &Selection,
        offset: usize,
        limit: usize,
        canvas_limit: Option<usize>,
    ) -> Result<Canvas> {
        let collapsed = self.collapsed(q);
        let community = q
            .community_id
            .as_deref()
            .map(|id| self.groups.find(id))
            .transpose()?;
        let groups = &self.groups;
        let mut nodes = vec![];
        let mut edges = vec![];
        let mut truncated = false;
        let evidence_page = q.evidence_page();
        let rows = if evidence_page {
            &result.rows
                [offset.min(result.rows.len())..offset.saturating_add(limit).min(result.rows.len())]
        } else {
            &result.rows
        };
        let mut ids = Vec::new();
        let mut seen = HashSet::new();
        let mut add = |n: usize| {
            if let Some(id) = self.canvas_node(q, n) {
                if seen.insert(id) {
                    ids.push(id);
                }
            }
        };
        if result.overview && collapsed {
            ids.extend_from_slice(&groups.order);
        } else if let Some(group) = community
            .filter(|_| q.mode == Mode::Neighborhood && q.query.is_none() && q.from.is_none())
        {
            ids.extend_from_slice(&group.members);
        } else {
            for &n in &result.focus {
                add(n);
            }
            for &(i, _) in rows {
                let a = &self.assertions[i];
                add(a.from);
                if let Some(to) = a.to {
                    add(to);
                }
            }
        }
        let (total, visible) = if evidence_page {
            (result.rows.len(), ids)
        } else {
            (
                ids.len(),
                ids.into_iter()
                    .skip(offset)
                    .take(canvas_limit.unwrap_or(limit))
                    .collect(),
            )
        };
        let included: HashSet<_> = visible.iter().copied().collect();
        let edge_limit = MAX_EDGES;
        if collapsed {
            for &g in &visible {
                let group = &groups.groups[g];
                if let [n] = group.members.as_slice() {
                    nodes.push(self.entity_node(*n));
                    continue;
                }
                let labels: Vec<_> = group
                    .members
                    .iter()
                    .take(3)
                    .map(|&m| &self.entities[m].label)
                    .collect();
                nodes.push(self.summary(
                    &group.facts,
                    json!({
                        "id":group.id,"communityId":group.id,"kind":"supernode",
                        "label":labels[0],"topLabels":labels,"memberCount":group.members.len()
                    }),
                ));
            }
            let mut links = vec![];
            for &g in &visible {
                for (&t, facts) in &groups.groups[g].edges {
                    if included.contains(&t) {
                        links.push((g, t, facts));
                    }
                }
            }
            links.sort_by_key(|(_, _, facts)| {
                (
                    !facts.iter().any(|&i| self.assertions[i].contested),
                    Reverse(facts.len()),
                )
            });
            for (g, t, facts) in links {
                if edges.len() == edge_limit {
                    truncated = true;
                    break;
                }
                let from = self.group_node_id(g);
                let to = self.group_node_id(t);
                edges.push(self.summary(
                    facts,
                    json!({
                        "id": format!("{from}:{to}"), "kind": "meta", "from": from, "to": to,
                        "label": self.assertions[facts[0]].fact.relation
                    }),
                ));
            }
        } else {
            for &n in &visible {
                nodes.push(self.entity_node(n));
            }
            for &(i, _) in rows {
                let a = &self.assertions[i];
                if let Some(t) =
                    a.to.filter(|t| included.contains(&a.from) && included.contains(t))
                {
                    if edges.len() == edge_limit {
                        truncated = true;
                        break;
                    }
                    edges.push(self.summary(&[i],json!({
                        "id":a.fact.citation.revision_id,"kind":"relation","from":self.entities[a.from].id,
                        "to":self.entities[t].id,"label":a.fact.relation
                    })));
                }
            }
        }
        Ok(Canvas {
            nodes,
            edges,
            collapsed,
            truncated,
            total,
        })
    }
}
