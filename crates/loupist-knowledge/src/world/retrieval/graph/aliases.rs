use super::*;

// Display/search aliases only. They never change the asset or terms of a measurement.
pub(super) struct AliasGroups {
    groups: Vec<Vec<String>>,
    by_name: HashMap<String, usize>,
}

impl AliasGroups {
    fn new(workspace: &[Vec<String>], facts: &Facts) -> Result<Self> {
        static ALIASES: std::sync::OnceLock<serde_json::Result<Vec<Vec<String>>>> =
            std::sync::OnceLock::new();
        let mut groups = ALIASES
            .get_or_init(|| {
                serde_json::from_str(include_str!("../../../../data/world_aliases.v1.json"))
            })
            .as_ref()
            .map_err(|_| Error::Unavailable)?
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

    pub(super) fn names(&self, name: &str) -> &[String] {
        self.by_name
            .get(&key(name))
            .copied()
            .map_or(&[], |i| &self.groups[i])
    }
}

pub(super) struct IdentityRules {
    pub groups: AliasGroups,
    pub isolated: HashSet<String>,
    pub reviewed: HashMap<String, String>,
}

pub(super) fn rules(
    workspace: &[Vec<String>],
    facts: &Facts,
    reviews: &[IdentityPair],
) -> Result<IdentityRules> {
    let mut groups = AliasGroups::new(workspace, facts)?;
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

    Ok(IdentityRules {
        groups,
        isolated,
        reviewed,
    })
}
