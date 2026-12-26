use super::*;
use crate::world::pagerank::{rank, Restart};

impl WorldCsr {
    fn resolve(&self, s: &str) -> Result<usize> {
        self.lookup
            .get(&key(s))
            .copied()
            .flatten()
            .ok_or(Error::EntityNotFound)
    }

    pub fn select(&self, q: &Request, matches: &mut [Match]) -> Result<Selection> {
        let mut result = Selection::default();
        let mut seeds = vec![];
        if let Some(from) = &q.from {
            seeds.push(self.resolve(from)?);
        }
        if let Some(text) = &q.query {
            if let Ok(id) = self.resolve(text) {
                seeds.push(id);
            }
        }
        let base = self.entities.len();
        let hops = q
            .hops
            .unwrap_or(if q.mode == Mode::Neighborhood { 1 } else { 4 });
        result.focus.clone_from(&seeds);
        match q.mode {
            Mode::Search => {
                self.rerank(matches, &seeds, hops);
                result.rows = matches
                    .iter()
                    .map(|m| (self.by_seq[&m.seq], m.score))
                    .collect();
            }
            Mode::Paths | Mode::Compare => {
                let a = self.resolve(q.from.as_deref().ok_or(Error::Invalid)?)?;
                let b = self.resolve(q.to.as_deref().ok_or(Error::Invalid)?)?;
                result.focus = vec![a, b];
                if q.mode == Mode::Paths {
                    self.path(a, b, hops, &mut result);
                } else {
                    self.compare(a, b, q, &mut result)?;
                }
            }
            Mode::Ppr => {
                let mut restart: Vec<_> = seeds.iter().map(|&n| (n, 1.)).collect();
                restart.extend(
                    matches
                        .iter()
                        .map(|m| (base + self.by_seq[&m.seq], 30. * m.score)),
                );
                self.ppr(&restart, hops, 131_072, &mut result);
            }
            Mode::Neighborhood => {
                if let Some(id) = &q.community_id {
                    let group = self.groups.find(id)?;
                    seeds.extend_from_slice(&group.members);
                }
                for m in matches {
                    let a = &self.assertions[self.by_seq[&m.seq]];
                    seeds.push(a.from);
                    seeds.extend(a.to);
                }
                if q.from.is_none() && q.query.is_none() && q.community_id.is_none() {
                    result.overview = true;
                    result.rows = self.ordered.iter().map(|&i| (i, 0.)).collect();
                } else {
                    let mut seen = HashSet::new();
                    let mut rows = BTreeSet::new();
                    for _ in 0..hops {
                        let mut next = vec![];
                        for n in seeds {
                            if !seen.insert(n) {
                                continue;
                            }
                            for &i in &self.entities[n].facts {
                                if rows.insert(i) {
                                    next.extend(self.assertions[i].other(n));
                                }
                            }
                        }
                        seeds = next;
                    }
                    result.rows = rows.into_iter().map(|i| (i, 0.)).collect();
                    result.rows.sort_by(|a, b| {
                        self.assertions[a.0]
                            .priority()
                            .cmp(&self.assertions[b.0].priority())
                    });
                }
            }
        }
        Ok(result)
    }

    fn path(&self, from: usize, to: usize, hops: usize, result: &mut Selection) {
        let mut queue = VecDeque::from([(from, 0)]);
        let mut prior = HashMap::from([(from, usize::MAX)]);
        while let Some((n, depth)) = queue.pop_front() {
            if n == to {
                let mut cursor = to;
                while cursor != from {
                    let i = prior[&cursor];
                    result.rows.push((i, 0.));
                    cursor = self.assertions[i].from;
                }
                result.rows.reverse();
                return;
            }
            if depth == hops {
                continue;
            }
            for &i in &self.entities[n].facts {
                let a = &self.assertions[i];
                if let Some(t) = a.to.filter(|_| a.from == n) {
                    if let std::collections::hash_map::Entry::Vacant(slot) = prior.entry(t) {
                        slot.insert(i);
                        queue.push_back((t, depth + 1));
                    }
                }
            }
        }
    }

    fn compare(
        &self,
        left: usize,
        right: usize,
        q: &Request,
        result: &mut Selection,
    ) -> Result<()> {
        let profile = |n: usize| -> Result<_> {
            let mut neighbors = BTreeSet::new();
            let mut relations = BTreeSet::new();
            let mut metrics = BTreeMap::new();
            for &i in &self.entities[n].facts {
                let a = &self.assertions[i];
                if let Some(target) = a.other(n) {
                    neighbors.insert(&self.entities[target].id);
                    relations.insert(&a.fact.relation);
                } else if let Some(obs) = &a.fact.observation {
                    let class = a
                        .fact
                        .citation
                        .cell
                        .as_ref()
                        .and_then(|cell| cell["shareClass"].as_str());
                    metrics
                        .entry((dimensions(obs, &a.fact, true)?, class))
                        .or_insert(i);
                }
            }
            Ok((neighbors, relations, metrics))
        };
        let (ln, lr, lm) = profile(left)?;
        let (rn, rr, rm) = profile(right)?;
        let offset = q.cursor.unwrap_or(0);
        let limit = q.limit.unwrap_or(120);
        result.shared = ln
            .intersection(&rn)
            .skip(offset)
            .take(limit)
            .map(|s| (*s).clone())
            .collect();
        result.relations = lr
            .intersection(&rr)
            .skip(offset)
            .take(limit)
            .map(|s| (*s).clone())
            .collect();
        let mut seen = HashSet::new();
        let mut aligned: Vec<_> = lm
            .into_iter()
            .filter_map(|(k, i)| rm.get(&k).map(|&j| (i, j)))
            .collect();
        aligned.sort_by_key(|&(i, _)| self.assertions[i].priority());
        for (i, j) in aligned {
            let start = result.rows.len();
            if start < offset + limit && start + 2 > offset {
                let id = |n: usize| &self.assertions[n].fact.citation.revision_id;
                result.metrics.push(json!({"left":id(i),"right":id(j)}));
            }
            for n in [i, j] {
                if seen.insert(n) {
                    result.rows.push((n, 0.));
                }
            }
        }
        for n in [left, right] {
            for &i in &self.entities[n].facts {
                if seen.insert(i) {
                    result.rows.push((i, 0.));
                }
            }
        }
        Ok(())
    }

    // Sort the lexical matches themselves to keep each BM25 pair attached through pagination.
    fn rerank(&self, matches: &mut [Match], subjects: &[usize], hops: usize) {
        let mut related = Selection::default();
        if matches.len() > 1 {
            let mut restart: Vec<_> = subjects.iter().map(|&n| (n, 1.)).collect();
            if restart.is_empty() {
                restart.extend(
                    matches
                        .iter()
                        .take(16)
                        .map(|m| (self.entities.len() + self.by_seq[&m.seq], m.score)),
                );
            }
            self.ppr(&restart, hops, 8192, &mut related);
        }
        let peak = related.rows.first().map_or(1., |row| row.1);
        let affinity: HashMap<_, _> = related.rows.into_iter().collect();
        for m in matches.iter_mut() {
            let i = self.by_seq[&m.seq];
            let a = &self.assertions[i];
            let status = if a.historical {
                0.80
            } else if a.contested {
                1.18
            } else {
                1.05
            };
            let authority = 1.0 + (a.fact.rank as u8 as f64) * 0.002;
            // A six percent ceiling favors nearby ties without overwhelming stronger evidence.
            let boost = affinity
                .get(&i)
                .map_or(0., |score| 0.06 * (score / peak).sqrt());
            m.score *= status * authority * (1. + boost);
        }
        matches.sort_unstable_by(|a, b| {
            b.score
                .total_cmp(&a.score)
                .then_with(|| {
                    self.assertions[self.by_seq[&a.seq]]
                        .priority()
                        .cmp(&self.assertions[self.by_seq[&b.seq]].priority())
                })
                .then(a.seq.cmp(&b.seq))
        });
    }

    // Compact the bounded reachable subgraph. Return omitted and hub-damped mass to the seeds.
    fn ppr(&self, seeds: &[(usize, f64)], hops: usize, arc_limit: usize, result: &mut Selection) {
        if seeds.is_empty() {
            return;
        }
        let mut local = HashMap::new();
        let mut queue = vec![];
        let sum: f64 = seeds.iter().map(|p| p.1).sum();
        let mut restart = vec![];
        for &(node, w) in seeds {
            let slot = *local.entry(node).or_insert_with(|| {
                queue.push((node, 0));
                queue.len() - 1
            });
            restart.push((slot, w / sum));
        }
        let degree = |n: usize| self.offsets[n + 1] - self.offsets[n];
        let mut arcs = vec![];
        let mut cursor = 0;
        'expand: while cursor < queue.len() {
            let (node, depth) = queue[cursor];
            if depth == 2 * hops {
                break;
            }
            for &target in &self.targets[self.offsets[node]..self.offsets[node + 1]] {
                if arcs.len() >= arc_limit {
                    result.truncated = true;
                    break 'expand;
                }
                let slot = *local.entry(target).or_insert_with(|| {
                    queue.push((target, depth + 1));
                    queue.len() - 1
                });
                let damp = (degree(target) as f64 / 4.).max(1.).sqrt();
                arcs.push((cursor, slot, 0.8 / degree(node) as f64 / damp));
            }
            cursor += 1;
        }
        let rank = rank(queue.len(), &arcs, Restart::Weighted(&restart), |weight| {
            *weight
        });
        let start = self.entities.len();
        for ((node, _), score) in queue.into_iter().zip(rank) {
            if (start..start + self.assertions.len()).contains(&node) {
                let idx = node - start;
                let a = &self.assertions[idx];
                let weighted = if a.contested && !a.historical {
                    score * 1.15
                } else if a.historical {
                    score * 0.82
                } else {
                    score
                };
                result.rows.push((idx, weighted));
            }
        }
        result.rows.sort_unstable_by(|a, b| {
            b.1.total_cmp(&a.1)
                .then_with(|| {
                    self.assertions[a.0]
                        .priority()
                        .cmp(&self.assertions[b.0].priority())
                })
                .then(a.0.cmp(&b.0))
        });
    }
}
