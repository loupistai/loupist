use super::aliases::{AliasGroups, IdentityRules};
use super::*;

pub(super) struct Resolved {
    pub entities: Vec<Entity>,
    pub assertions: Vec<Assertion>,
    pub lookup: HashMap<String, Option<usize>>,
    pub by_seq: HashMap<i64, usize>,
}

fn enrich(facts: &mut Facts, groups: &AliasGroups) -> HashMap<String, Option<String>> {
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

    assets
}

pub(super) fn resolve(
    mut facts: Facts,
    workspace: &[Vec<String>],
    reviews: &[IdentityPair],
) -> Result<Resolved> {
    let IdentityRules {
        groups,
        isolated,
        reviewed,
    } = aliases::rules(workspace, &facts, reviews)?;
    let assets = enrich(&mut facts, &groups);
    let mut entities: Vec<Entity> = vec![];
    let mut ids = HashMap::new();
    let mut primary_ids = HashSet::new();
    let mut redirects = Vec::new();
    let mut lookup = HashMap::new();
    let mut assertions = Vec::with_capacity(facts.len());
    let mut by_seq = HashMap::new();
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

    Ok(Resolved {
        entities,
        assertions,
        lookup,
        by_seq,
    })
}
