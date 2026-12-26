use super::{
    canvas::Communities,
    search::{key, Match},
    *,
};
use std::{
    cmp::Reverse,
    collections::{BTreeSet, HashSet},
};

mod aliases;
mod identity;
mod selection;

pub(super) struct Entity {
    pub id: String,
    pub label: String,
    pub aliases: Vec<String>,
    pub facts: Vec<usize>,
    pub degree: usize,
}

pub(super) struct Assertion {
    pub fact: Fact,
    pub from: usize,
    pub to: Option<usize>,
    pub contested: bool,
    historical: bool,
}

impl Assertion {
    pub fn other(&self, n: usize) -> Option<usize> {
        if n == self.from {
            self.to
        } else {
            Some(self.from)
        }
    }

    pub fn priority(&self) -> (u8, Reverse<i64>, Reverse<u8>, Reverse<&str>) {
        let tier = if self.contested {
            0
        } else if self.to.is_some() {
            1
        } else if !self.historical {
            2
        } else {
            3
        };
        (
            tier,
            Reverse(
                self.fact
                    .observation
                    .as_ref()
                    .map_or(0, |o| o.measurement.end_us),
            ),
            Reverse(if self.contested {
                self.fact.rank as u8
            } else {
                0
            }),
            Reverse(&self.fact.recorded_at),
        )
    }
}

pub(super) struct WorldCsr {
    pub entities: Vec<Entity>,
    pub assertions: Vec<Assertion>,
    pub groups: Communities,
    lookup: HashMap<String, Option<usize>>,
    binding_index: std::sync::OnceLock<HashMap<String, Vec<usize>>>,
    by_seq: HashMap<i64, usize>,
    offsets: Vec<usize>,
    targets: Vec<usize>,
    ordered: Vec<usize>,
}

#[derive(Default)]
pub(super) struct Selection {
    pub rows: Vec<(usize, f64)>,
    pub shared: Vec<String>,
    pub relations: Vec<String>,
    pub metrics: Vec<Value>,
    pub truncated: bool,
    pub overview: bool,
    pub focus: Vec<usize>,
}

fn dimensions(obs: &ObservationRecord, fact: &Fact, period: bool) -> Result<String> {
    let m = &obs.measurement;
    crate::json(&(
        &m.metric,
        &m.unit,
        &m.denomination,
        &m.basis,
        &m.measurement_scope,
        fact.citation
            .cell
            .as_ref()
            .and_then(|cell| cell.get("shareClass")),
        period.then_some((m.start_us, m.end_us)),
    ))
}

fn conflicts(rows: &mut [Assertion]) -> Result<()> {
    let mut values = HashMap::new();
    let mut latest = HashMap::new();
    for a in rows.iter() {
        let Some(obs) = &a.fact.observation else {
            continue;
        };
        let key = (a.from, dimensions(obs, &a.fact, true)?);
        let value = crate::journal::numeric(&json!(obs.value))?;
        let (first, disputed) = values.entry(key).or_insert_with(|| (value.clone(), false));
        *disputed |= *first != value;
        let end = obs.measurement.end_us;
        let at = latest
            .entry((a.from, dimensions(obs, &a.fact, false)?))
            .or_insert(end);
        *at = (*at).max(end);
    }
    for a in rows {
        if let Some(obs) = &a.fact.observation {
            a.contested = values[&(a.from, dimensions(obs, &a.fact, true)?)].1;
            a.historical =
                obs.measurement.end_us < latest[&(a.from, dimensions(obs, &a.fact, false)?)];
        }
    }
    Ok(())
}

fn apply_claims(rows: &mut [Assertion], reviews: &[ClaimPair]) -> Result<()> {
    use crate::belief::{evaluate, Precision, Publication, Regime, Witness};
    if reviews.is_empty() {
        return Ok(());
    }
    let index: HashMap<_, _> = rows
        .iter()
        .enumerate()
        .filter(|(_, a)| a.fact.observation.is_none())
        .map(|(i, a)| (a.fact.citation.revision_id.clone(), i))
        .collect();
    for (left, right, old, new) in reviews {
        let (Some(&x), Some(&y)) = (index.get(left), index.get(right)) else {
            continue;
        };
        let same_target = match (rows[x].to, rows[y].to) {
            (Some(a), Some(b)) => a == b,
            (None, None) => key(&rows[x].fact.to) == key(&rows[y].fact.to),
            _ => false,
        };
        if rows[x].from != rows[y].from
            || key(&rows[x].fact.relation) != key(&rows[y].fact.relation)
            || same_target
        {
            continue;
        }
        let mut heads = vec![];
        for (n, id, date) in [(x, left, old), (y, right, new)] {
            let published = if let Some(day) = date {
                let earliest_us = micros(&format!("{day}T00:00:00Z"))?;
                Some(Publication {
                    precision: Precision::Date,
                    earliest_us,
                    until_us: earliest_us + 86_400_000_000,
                })
            } else {
                None
            };
            let mut trust = Trust::restricted();
            trust.rank = rows[n].fact.rank;
            heads.push(Witness {
                id,
                trust,
                published,
            });
        }
        let result = evaluate(Regime::Claim, &heads)?;
        for (n, id) in [(x, left), (y, right)] {
            rows[n].historical |= !result.primary.contains(id.as_str());
            rows[n].contested |= result.primary.len() > 1
                || result
                    .pairs
                    .values()
                    .any(|b| matches!(b, crate::belief::Basis::ContestedInferior));
        }
    }
    Ok(())
}

impl WorldCsr {
    #[cfg(test)]
    pub fn build(facts: Facts, workspace: &[Vec<String>]) -> Result<Self> {
        Self::reviewed(facts, workspace, &[], &[])
    }
    pub fn reviewed(
        facts: Facts,
        workspace: &[Vec<String>],
        reviews: &[IdentityPair],
        claims: &[ClaimPair],
    ) -> Result<Self> {
        let identity::Resolved {
            mut entities,
            mut assertions,
            lookup,
            by_seq,
        } = identity::resolve(facts, workspace, reviews)?;
        crate::ingest::check_resources()?;
        conflicts(&mut assertions)?;
        apply_claims(&mut assertions, claims)?;
        let mut ordered: Vec<_> = (0..assertions.len()).collect();
        let order = |&a: &usize, &b: &usize| {
            assertions[a]
                .priority()
                .cmp(&assertions[b].priority())
                .then(a.cmp(&b))
        };
        ordered.sort_unstable_by(order);
        for (n, e) in entities.iter_mut().enumerate() {
            e.facts.sort_unstable_by(order);
            e.degree = e
                .facts
                .iter()
                .filter_map(|&i| assertions[i].other(n))
                .collect::<HashSet<_>>()
                .len();
        }
        let groups = Communities::build(&entities, &assertions)?;
        let base = entities.len();
        let spans = base + assertions.len();
        let mut span_ids = HashMap::new();
        let mut arcs = Vec::with_capacity(assertions.len() * 6);
        for (i, a) in assertions.iter().enumerate() {
            let next = spans + span_ids.len();
            let span = *span_ids.entry(&a.fact.span).or_insert(next);
            for n in [Some(a.from), a.to, Some(span)].into_iter().flatten() {
                arcs.push((n, base + i));
                arcs.push((base + i, n));
            }
        }
        let mut offsets = vec![0; spans + span_ids.len() + 1];
        let mut targets = vec![0; arcs.len()];
        for &(n, _) in &arcs {
            offsets[n + 1] += 1;
        }
        for i in 1..offsets.len() {
            offsets[i] += offsets[i - 1];
        }
        let mut cursor = offsets.clone();
        for (n, t) in arcs {
            targets[cursor[n]] = t;
            cursor[n] += 1;
        }
        Ok(Self {
            entities,
            assertions,
            groups,
            lookup,
            binding_index: Default::default(),
            by_seq,
            offsets,
            targets,
            ordered,
        })
    }

    pub fn by_seq_iter(&self) -> impl Iterator<Item = (&i64, &usize)> {
        self.by_seq.iter()
    }

    pub fn bindings(&self, terms: Vec<String>, live: &impl Fn() -> bool) -> Result<Value> {
        let normalize = |name: &str| key(name).split_whitespace().collect::<Vec<_>>().join(" ");
        let index = self.binding_index.get_or_init(|| {
            let mut index = HashMap::<String, Vec<usize>>::new();
            for (i, e) in self.entities.iter().enumerate() {
                let mut names = HashSet::from([normalize(&e.label)]);
                names.extend(e.aliases.iter().map(|name| normalize(name)));
                for &j in &e.facts {
                    let a = &self.assertions[j];
                    let f = &a.fact;
                    if a.from == i {
                        names.insert(normalize(&f.from));
                        names.extend(f.aliases.iter().map(|name| normalize(name)));
                        if let Some(ids) = &f.identifiers {
                            for id in [
                                &ids["figi"]["value"],
                                &ids["isin"],
                                &ids["lei"],
                                &ids["listing"]["ticker"],
                                &ids["instrument"]["symbol"],
                            ] {
                                if let Some(text) = id.as_str() {
                                    names.insert(normalize(text));
                                }
                            }
                        }
                    } else {
                        names.insert(normalize(&f.to));
                    }
                }
                for name in names {
                    index.entry(name).or_default().push(i);
                }
            }
            index
        });
        let mut hits = BTreeSet::new();
        for name in terms {
            if !live() {
                return Err(Error::Denied);
            }
            if let Some(nodes) = index.get(&normalize(&name)) {
                for &node in nodes {
                    hits.extend(self.entities[node].facts.iter().copied());
                }
            }
        }
        let mut rows = vec![];
        for i in hits {
            if !live() {
                return Err(Error::Denied);
            }
            rows.push(self.hit(i, 0.0));
        }
        Ok(Value::Array(rows))
    }
    pub fn hit(&self, i: usize, score: f64) -> Value {
        let a = &self.assertions[i];
        let f = &a.fact;
        let mut hit = json!({
            "revisionId":f.citation.revision_id,"citation":f.citation,"recordedAt":f.recorded_at,
            "from":f.from,"relation":f.relation,"to":f.to,"title":f.title,"excerpt":f.excerpt,
            "fromId":self.entities[a.from].id, "toId":a.to.map(|n|&self.entities[n].id),
            "observation":f.observation, "authorityRank": f.rank as u8,
            "originTaintJson":f.origins,"contested":a.contested,"historical":a.historical,"score":score
        });
        if f.can_review {
            hit["canReview"] = json!(true);
        }
        if f.promoted {
            hit["promoted"] = json!(true);
        }
        if let Some(url) = &f.url {
            hit["url"] = json!(url);
        }
        if let Some(ids) = &f.identifiers {
            hit["identifiers"] = ids.clone();
        }
        if let Some(row) = &f.raw_row {
            hit["rawRow"] = row.clone();
        }
        hit
    }
}
