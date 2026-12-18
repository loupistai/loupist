use crate::{Error, Result};
use serde::{Deserialize, Serialize};
use std::{
    cmp::Ordering,
    collections::{BTreeMap, BTreeSet},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Ord, PartialOrd, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaintClass {
    Clean,
    ThirdPartyText,
    CustomConnection,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Ord, PartialOrd)]
#[repr(u8)]
pub enum AuthorityTier {
    UnverifiedPaste = 10,
    LowSecondary = 15,
    SecondaryWeb = 20,
    CustomConnector = 30,
    VerifiedDataset = 40,
    OfficialFiling = 50,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Trust {
    pub origins: BTreeSet<TaintClass>,
    pub rank: AuthorityTier,
}
impl Trust {
    pub fn custom(rank: Option<u8>) -> Result<Self> {
        use AuthorityTier::*;
        let rank = match rank.unwrap_or(30) {
            15 => LowSecondary,
            30 => CustomConnector,
            40 => VerifiedDataset,
            _ => return Err(Error::Invalid),
        };
        Ok(Self {
            origins: BTreeSet::from([TaintClass::CustomConnection]),
            rank,
        })
    }
    pub fn paste() -> Self {
        Self {
            origins: BTreeSet::from([TaintClass::ThirdPartyText]),
            rank: AuthorityTier::UnverifiedPaste,
        }
    }
    pub fn restricted() -> Self {
        Self {
            origins: BTreeSet::from([TaintClass::CustomConnection]),
            rank: AuthorityTier::UnverifiedPaste,
        }
    }
    pub(crate) fn stored_or_restricted(text: Option<&str>, rank: i64) -> Self {
        Self::stored(text, rank).unwrap_or_else(Self::restricted)
    }
    pub(crate) fn stored(text: Option<&str>, rank: i64) -> Option<Self> {
        use AuthorityTier::*;
        let origins = text
            .and_then(|s| serde_json::from_str::<BTreeSet<TaintClass>>(s).ok())
            .filter(|set| !set.is_empty())?;
        let rank = match rank {
            10 => UnverifiedPaste,
            15 => LowSecondary,
            20 => SecondaryWeb,
            30 => CustomConnector,
            40 => VerifiedDataset,
            50 => OfficialFiling,
            _ => return None,
        };
        Some(Self { origins, rank })
    }
    pub fn include(&mut self, other: &Self) {
        self.origins.extend(&other.origins);
        self.rank = self.rank.min(other.rank);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Precision {
    Year,
    Half,
    Quarter,
    Month,
    Date,
    Instant,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Publication {
    pub precision: Precision,
    pub earliest_us: i64,
    pub until_us: i64,
}
impl Publication {
    pub fn compare(&self, other: &Self) -> Option<Ordering> {
        if [self, other].iter().any(|p| {
            p.earliest_us >= p.until_us
                || (p.precision == Precision::Instant
                    && p.earliest_us.checked_add(1) != Some(p.until_us))
        }) {
            return None;
        }
        if self.until_us <= other.earliest_us {
            Some(Ordering::Less)
        } else if other.until_us <= self.earliest_us {
            Some(Ordering::Greater)
        } else if self == other {
            Some(Ordering::Equal)
        } else {
            None
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Regime {
    Observation,
    Claim,
}

#[derive(Clone, Debug)]
pub struct Witness<'a> {
    pub id: &'a str,
    pub trust: Trust,
    pub published: Option<Publication>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Basis {
    HigherAuthority,
    ContestedInferior,
    Restatement,
    Contested,
    Transition,
}
#[derive(Debug, PartialEq, Eq)]
pub struct Decision<'a> {
    pub primary: BTreeSet<&'a str>,
    pub pairs: BTreeMap<(&'a str, &'a str), Basis>,
    pub trust: Trust,
}

/// One canonical key, after selecting eligible heads and collapsing corroborating values.
pub fn evaluate<'a>(regime: Regime, heads: &[Witness<'a>]) -> Result<Decision<'a>> {
    use Basis::*;
    let mut trust = heads.first().ok_or(Error::Missing)?.trust.clone();
    let mut primary = BTreeSet::new();
    for h in heads {
        if h.id.is_empty() || !primary.insert(h.id) {
            return Err(Error::Invalid);
        }
        trust.include(&h.trust);
    }
    let mut pairs = BTreeMap::new();
    for (i, x) in heads.iter().enumerate() {
        for y in &heads[i + 1..] {
            let (a, b) = if x.trust.rank >= y.trust.rank {
                (x, y)
            } else {
                (y, x)
            };
            let order = a
                .published
                .zip(b.published)
                .and_then(|(l, r)| l.compare(&r));
            let winner = if a.trust.rank > b.trust.rank {
                (regime == Regime::Observation
                    || matches!(order, Some(Ordering::Greater | Ordering::Equal)))
                .then_some((a, b, HigherAuthority))
            } else {
                let basis = if regime == Regime::Observation {
                    Restatement
                } else {
                    Transition
                };
                match order {
                    Some(Ordering::Greater) => Some((a, b, basis)),
                    Some(Ordering::Less) => Some((b, a, basis)),
                    _ => None,
                }
            };
            if let Some((strong, weak, basis)) = winner {
                primary.remove(weak.id);
                pairs.insert((strong.id, weak.id), basis);
                if basis == HigherAuthority {
                    pairs.insert((weak.id, strong.id), ContestedInferior);
                }
            } else {
                pairs.insert((a.id.min(b.id), a.id.max(b.id)), Contested);
            }
        }
    }
    Ok(Decision {
        primary,
        pairs,
        trust,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use AuthorityTier::*;
    #[test]
    fn both_arrival_orders() {
        let ranks = [
            OfficialFiling,
            VerifiedDataset,
            CustomConnector,
            SecondaryWeb,
            UnverifiedPaste,
        ];
        let witness = |id, rank, earliest_us| Witness {
            id,
            trust: Trust {
                origins: BTreeSet::from([TaintClass::Clean]),
                rank,
            },
            published: Some(Publication {
                precision: Precision::Instant,
                earliest_us,
                until_us: earliest_us + 1,
            }),
        };
        for (i, &new) in ranks.iter().enumerate() {
            for (j, &old) in ranks.iter().enumerate() {
                for regime in [Regime::Claim, Regime::Observation] {
                    let mut pair = [witness("old", old, 1), witness("new", new, 2)];
                    let outcome = evaluate(regime, &pair).unwrap();
                    pair.reverse();
                    assert_eq!(evaluate(regime, &pair).unwrap(), outcome);
                    let expected = if i <= j {
                        vec!["new"]
                    } else if regime == Regime::Claim {
                        vec!["new", "old"]
                    } else {
                        vec!["old"]
                    };
                    assert_eq!(outcome.primary.into_iter().collect::<Vec<_>>(), expected);
                    if i == j {
                        assert_eq!(
                            outcome.pairs[&("new", "old")],
                            if regime == Regime::Observation {
                                Basis::Restatement
                            } else {
                                Basis::Transition
                            }
                        );
                    } else if i < j {
                        assert_eq!(outcome.pairs[&("old", "new")], Basis::ContestedInferior);
                    }
                }
            }
        }
    }
    #[test]
    fn uncertainty_and_disclosure_are_independent() {
        let mut trust = Trust::custom(Some(40)).unwrap();
        trust.include(&Trust::paste());
        assert!(Trust::custom(Some(50)).is_err());
        assert_eq!(
            trust.origins,
            BTreeSet::from([TaintClass::ThirdPartyText, TaintClass::CustomConnection])
        );
        assert_eq!(Trust::stored_or_restricted(None, 50), Trust::restricted());
        assert_eq!(
            Trust::stored_or_restricted(Some("null"), 50),
            Trust::restricted()
        );
        let year = Publication {
            precision: Precision::Year,
            earliest_us: 0,
            until_us: 100,
        };
        let day = Publication {
            precision: Precision::Date,
            earliest_us: 99,
            until_us: 100,
        };
        assert_eq!(year.compare(&day), None);
        assert_eq!(
            year.compare(&Publication {
                earliest_us: 100,
                until_us: 101,
                ..day
            }),
            Some(Ordering::Less)
        );
    }
}
