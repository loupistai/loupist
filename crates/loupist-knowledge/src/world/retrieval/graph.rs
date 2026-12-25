use super::{
    canvas::Communities,
    search::{key, Match},
    *,
};
use std::{
    cmp::Reverse,
    collections::{BTreeSet, HashSet},
};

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

// Display/search aliases only. They never change the asset or terms of a measurement.
struct AliasGroups {
    groups: Vec<Vec<String>>,
    by_name: HashMap<String, usize>,
}

impl AliasGroups {
    fn new(workspace: &[Vec<String>], facts: &Facts) -> Result<Self> {
        static ALIASES: std::sync::OnceLock<Vec<Vec<String>>> = std::sync::OnceLock::new();
        let mut groups = ALIASES
            .get_or_init(|| {
                serde_json::from_str(include_str!("../../../data/world_aliases.v1.json"))
                    .expect("bundled aliases")
            })
            .clone();
        let mut by_name = HashMap::new();
        for (i, names) in groups.iter().enumerate() {
            for name in names {
                by_name.insert(key(name), i);
            }
        }
        for names in workspace {
            let owners: HashSet<_> = names
                .iter()
                .filter_map(|n| crate::ingest::starter_issuer_id(n))
                .collect();
            if owners.len() > 1
                || names
                    .iter()
                    .any(|n| crate::identity_review::group_name(&key(n)))
            {
                continue;
            }
            let matches: HashSet<_> = names
                .iter()
                .filter_map(|name| by_name.get(&key(name)).copied())
                .collect();
            if matches.len() > 1 {
                continue;
            }
            let n = matches.into_iter().next().unwrap_or_else(|| {
                groups.push(vec![]);
                groups.len() - 1
            });
            for name in names {
                let norm = key(name);
                by_name.entry(norm).or_insert_with(|| {
                    groups[n].push(name.clone());
                    n
                });
            }
        }
        // A conglomerate shorthand is only usable when the workspace identifies one member.
        for (name, &group) in &by_name {
            if !crate::identity_review::group_name(name) {
                continue;
            }
            let mut anchored = false;
            let mut ambiguous = false;
            for raw in facts
                .values()
                .flat_map(|f| [&f.from, &f.to].into_iter().chain(&f.aliases))
            {
                let term = key(raw);
                if term == *name {
                    continue;
                }
                if by_name.get(&term) == Some(&group) {
                    anchored = true;
                } else if term.starts_with(name) {
                    ambiguous = true;
                    break;
                }
            }
            if !anchored || ambiguous {
                groups[group].retain(|alias| key(alias) != *name);
            }
        }
        by_name.retain(|name, i| groups[*i].iter().any(|s| key(s) == *name));
        Ok(Self { groups, by_name })
    }

    fn names(&self, name: &str) -> &[String] {
        self.by_name
            .get(&key(name))
            .copied()
            .map_or(&[], |i| &self.groups[i])
    }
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
        mut facts: Facts,
        workspace: &[Vec<String>],
        reviews: &[IdentityPair],
        claims: &[ClaimPair],
    ) -> Result<Self> {
        let mut groups = AliasGroups::new(workspace, &facts)?;
        let mut isolated = HashSet::new();
        let mut reviewed = HashMap::<String, String>::new();
        if !reviews.is_empty() {
            let visible: HashSet<_> = facts
                .values()
                .flat_map(|f| [key(&f.from), key(&f.to)])
                .collect();
            let vetoes: Vec<_> = reviews
                .iter()
                .filter(|(_, _, op)| *op == crate::IdentityDecision::Split)
                .map(|(a, b, _)| (key(a), key(b)))
                .collect();
            for (l, r) in &vetoes {
                let same_alias = groups
                    .by_name
                    .get(l)
                    .is_some_and(|g| Some(g) == groups.by_name.get(r));
                let same_seed = crate::ingest::starter_aliases(l).is_some_and(|(id, _)| {
                    crate::ingest::starter_aliases(r).is_some_and(|(other, _)| id == other)
                });
                if same_alias || same_seed {
                    isolated.insert(l.max(r).clone());
                }
            }
            let mut join = |l: String, r: String| {
                if !visible.contains(&l) || !visible.contains(&r) {
                    return;
                }
                let from = reviewed.get(&r).cloned().unwrap_or(r.clone());
                let to = reviewed.get(&l).cloned().unwrap_or(l.clone());
                let joined = |label: &String| {
                    let root = reviewed.get(label).unwrap_or(label);
                    root == &from || root == &to
                };
                if vetoes.iter().any(|(x, y)| joined(x) && joined(y)) {
                    return;
                }
                for v in reviewed.values_mut() {
                    if *v == from {
                        v.clone_from(&to)
                    }
                }
                reviewed.insert(r, to.clone());
                reviewed.insert(l, to);
            };
            for (a, b, decision) in reviews {
                if *decision == crate::IdentityDecision::Merge {
                    join(key(a), key(b));
                }
            }
            // Carry the rest of a seeded issuer along when a user supplies a new spelling.
            for (a, b, decision) in reviews {
                if *decision != crate::IdentityDecision::Merge
                    || !visible.contains(&key(a))
                    || !visible.contains(&key(b))
                {
                    continue;
                }
                for anchor in [key(a), key(b)] {
                    if isolated.contains(&anchor) {
                        continue;
                    }
                    if let Some((_, names)) = crate::ingest::starter_aliases(&anchor) {
                        for alias in names.into_iter().map(|name| key(&name)) {
                            if !isolated.contains(&alias) && alias != anchor {
                                join(anchor.clone(), alias);
                            }
                        }
                    }
                }
            }
            groups.by_name.retain(|name, _| !isolated.contains(name));
            for group in &mut groups.groups {
                group.retain(|n| !isolated.contains(&key(n)));
            }
        }
        let mut entities: Vec<Entity> = vec![];
        let mut ids = HashMap::new();
        let mut primary_ids = HashSet::new();
        let mut redirects = Vec::new();
        let mut lookup = HashMap::new();
        let mut assertions = Vec::with_capacity(facts.len());
        let mut by_seq = HashMap::new();
        let mut assets = HashMap::new();
        for f in facts.values_mut() {
            if let Some(o) = &f.observation {
                let asset = &o.measurement.asset_id;
                let mut extra = BTreeSet::new();
                for name in std::iter::once(&f.from).chain(&f.aliases) {
                    // A shared issuer name cannot add a sister listing's ticker to this figure.
                    extra.extend(
                        groups
                            .names(name)
                            .iter()
                            .filter(|alias| !crate::ingest::starter_listing(alias))
                            .cloned(),
                    );
                    extra.extend(crate::ingest::issuer_names(name).cloned());
                }
                extra.retain(|name| *name != f.from && !f.aliases.contains(name));
                f.aliases.extend(extra);
                if f.name_only
                    && (!groups.names(&f.from).is_empty()
                        || crate::ingest::starter_issuer_id(&f.from).is_some())
                {
                    continue;
                }
                for alias in std::iter::once(&f.from)
                    .chain(&f.aliases)
                    .filter(|a| *a != asset)
                {
                    let candidate = assets
                        .entry(key(alias))
                        .or_insert_with(|| Some(asset.clone()));
                    if candidate.as_ref() != Some(asset) {
                        *candidate = None;
                    }
                }
            }
        }
        let text_subjects: HashSet<String> = facts
            .values()
            .filter(|f| {
                f.observation.is_none()
                    || (f.name_only
                        && (!groups.names(&f.from).is_empty()
                            || crate::ingest::starter_issuer_id(&f.from).is_some()))
            })
            .map(|f| key(&f.from))
            .collect();
        for (seq, fact) in facts {
            let i = assertions.len();
            by_seq.insert(seq, i);
            let mut enroll = |name: &str, norm: String, asset: Option<&str>, aliases: &[String]| {
                let group = groups.names(name);
                let canonical = if crate::ingest::starter_listing(name) {
                    name
                } else {
                    group.first().map_or(name, String::as_str)
                };
                let starter = if asset.is_none() && !assets.contains_key(&norm) {
                    crate::ingest::starter_aliases(canonical)
                } else {
                    None
                };
                let identity = asset
                    .or_else(|| assets.get(&norm).and_then(|a| a.as_deref()))
                    .or_else(|| starter.as_ref().map(|(id, _)| id.as_str()))
                    .map_or_else(
                        || format!("label:{}", key(canonical)),
                        |a| format!("asset:{a}"),
                    );
                let identity = if asset.is_some() {
                    identity
                } else if let Some(root) = reviewed.get(&norm) {
                    format!("reviewed:{root}")
                } else if isolated.contains(&norm) {
                    format!("separate:{norm}")
                } else {
                    identity
                };
                let n = *ids.entry(identity.clone()).or_insert_with(|| {
                    let id = digest(identity.as_bytes());
                    let n = entities.len();
                    primary_ids.insert(id.clone());
                    lookup.insert(id.clone(), Some(n));
                    entities.push(Entity {
                        id,
                        label: canonical.into(),
                        aliases: vec![],
                        facts: vec![],
                        degree: 0,
                    });
                    n
                });
                // Keep a pre-import Inspector link usable when its label gains a unique asset.
                if asset.is_none()
                    && (assets.get(&norm).is_some_and(Option::is_some)
                        || starter.is_some()
                        || canonical != name)
                {
                    redirects.push((digest(format!("label:{norm}").as_bytes()), n));
                }
                let issuer_id = starter.as_ref().map(|(id, _)| id.clone()).or_else(|| {
                    if asset.is_some() {
                        std::iter::once(name)
                            .chain(aliases.iter().map(String::as_str))
                            .find_map(crate::ingest::starter_issuer_id)
                    } else {
                        crate::ingest::starter_issuer_id(name)
                    }
                });
                if let Some(issuer_id) = issuer_id {
                    redirects.push((digest(format!("asset:{issuer_id}").as_bytes()), n));
                }
                let starter_list = starter
                    .as_ref()
                    .map_or(&[][..], |(_, list)| list.as_slice());
                let mut seen_aliases: HashSet<String> =
                    entities[n].aliases.iter().map(|s| key(s)).collect();
                for raw in std::iter::once(name)
                    .chain(aliases.iter().map(String::as_str))
                    .chain(
                        starter_list
                            .iter()
                            .chain(group)
                            .filter(|alias| !assets.contains_key(&key(alias)))
                            .map(String::as_str),
                    )
                {
                    let alias = key(raw);
                    if alias != norm && (isolated.contains(&alias) || isolated.contains(&norm)) {
                        continue;
                    }
                    if seen_aliases.insert(alias.clone()) {
                        entities[n].aliases.push(raw.to_owned());
                    }
                    if asset.is_some()
                        && matches!(assets.get(&alias), Some(None))
                        && (alias != norm || text_subjects.contains(&alias))
                    {
                        continue;
                    }
                    let slot = lookup.entry(alias).or_insert(Some(n));
                    if *slot != Some(n) {
                        *slot = None;
                    }
                }
                if entities[n].facts.last() != Some(&i) {
                    entities[n].facts.push(i);
                }
                n
            };
            let named = fact.name_only
                && (!groups.names(&fact.from).is_empty()
                    || crate::ingest::starter_issuer_id(&fact.from).is_some());
            let asset = fact
                .observation
                .as_ref()
                .map(|o| o.measurement.asset_id.as_str());
            let from = enroll(
                &fact.from,
                key(&fact.from),
                asset.filter(|_| !named),
                &fact.aliases,
            );
            // Keep legacy amounts in cited hits without linking unrelated subjects through them.
            let to = if fact.observation.is_some() {
                None
            } else {
                let target = key(&fact.to);
                (!crate::ingest::metrics::quantity_label(&target)
                    || assets.get(&target).is_some_and(Option::is_some)
                    || !groups.names(&fact.to).is_empty())
                .then(|| enroll(&fact.to, target, None, &[]))
                .filter(|&n| n != from)
            };
            if let Some(previous) = asset.filter(|_| named) {
                redirects.push((digest(format!("asset:{previous}").as_bytes()), from));
            }
            assertions.push(Assertion {
                fact,
                from,
                to,
                contested: false,
                historical: false,
            });
        }
        // Apply redirects after primary nodes exist so a listing redirect never shadows a real issuer node.
        for (redirect_id, node) in redirects {
            if primary_ids.contains(&redirect_id) {
                continue;
            }
            let slot = lookup.entry(redirect_id).or_insert(Some(node));
            if *slot != Some(node) {
                *slot = None;
            }
        }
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
        let groups = Communities::build(&entities, &assertions);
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

    fn resolve(&self, s: &str) -> Result<usize> {
        self.lookup
            .get(&key(s))
            .copied()
            .flatten()
            .ok_or(Error::EntityNotFound)
    }

    pub fn select(&self, q: &Request, matches: &[Match]) -> Result<Selection> {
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
        let facts: Vec<_> = matches
            .iter()
            .map(|m| (self.by_seq[&m.seq], m.score))
            .collect();
        result.focus.clone_from(&seeds);
        match q.mode {
            Mode::Search => result.rows = facts,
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
                restart.extend(facts.iter().map(|&(i, w)| (base + i, 30. * w)));
                self.ppr(&restart, hops, &mut result);
            }
            Mode::Neighborhood => {
                if let Some(id) = &q.community_id {
                    let group = self.groups.find(id)?;
                    seeds.extend_from_slice(&group.members);
                }
                for (i, _) in facts {
                    let a = &self.assertions[i];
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

    // Compact the bounded reachable subgraph. Return omitted and hub-damped mass to the seeds.
    fn ppr(&self, seeds: &[(usize, f64)], hops: usize, result: &mut Selection) {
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
                if arcs.len() >= 131_072 {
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
        let mut rank = vec![0.; queue.len()];
        let mut next = rank.clone();
        for &(i, w) in &restart {
            rank[i] += w;
        }
        for _ in 0..48 {
            next.fill(0.);
            for &(i, j, w) in &arcs {
                next[j] += rank[i] * w;
            }
            let residual = 1. - next.iter().sum::<f64>();
            for &(i, w) in &restart {
                next[i] += residual * w;
            }
            std::mem::swap(&mut rank, &mut next);
        }
        let start = self.entities.len();
        for ((node, _), score) in queue.into_iter().zip(rank) {
            if (start..start + self.assertions.len()).contains(&node) {
                result.rows.push((node - start, score));
            }
        }
        result
            .rows
            .sort_unstable_by(|a, b| b.1.total_cmp(&a.1).then(a.0.cmp(&b.0)));
    }
}
