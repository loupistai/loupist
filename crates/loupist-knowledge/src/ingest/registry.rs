use super::{
    identity::{Claim, Resolution},
    resolve::Subject,
};
use std::collections::{HashMap, HashSet};

const AMBIGUOUS: &str =
    "Multiple assets match. Supply the venue and ticker or a unique security identifier.";
const CONFLICT: &str =
    "Conflicting figures. Check the entity, venue, ticker, security IDs and quote terms.";

struct Entry {
    claim: Claim,
    names: Vec<String>,
}

// Only active, authorized journal records and this batch participate in disambiguation.
#[derive(Default)]
pub(crate) struct Registry {
    assets: HashMap<String, Entry>,
    keys: HashMap<(usize, String), HashSet<String>>,
}

fn differs(a: &str, b: &str) -> bool {
    !a.is_empty() && !b.is_empty() && a != b
}
fn shared(a: &str, b: &str) -> bool {
    !a.is_empty() && a == b
}
fn has_cjk_or_hangul(s: &str) -> bool {
    s.chars().any(|c| {
        matches!(
            c as u32,
            0x3040..=0x30ff | 0x3400..=0x9fff | 0xf900..=0xfaff | 0xac00..=0xd7af | 0x1100..=0x11ff
        )
    })
}
fn distinct_scripts(a: &str, b: &str) -> bool {
    let a_cjk = has_cjk_or_hangul(a);
    let b_cjk = has_cjk_or_hangul(b);
    a_cjk != b_cjk && a.chars().any(char::is_alphabetic) && b.chars().any(char::is_alphabetic)
}

fn corroborated(a: &str, b: &str) -> bool {
    match (super::starter_issuer_id(a), super::starter_issuer_id(b)) {
        (Some(x), Some(y)) => x == y,
        (None, None) => distinct_scripts(a, b),
        _ => false,
    }
}
impl Entry {
    fn matches(&self, other: &Claim) -> Resolution<bool> {
        let base = &self.claim;
        let same_figi = shared(&base.figi, &other.figi);
        let separate_markets =
            differs(&base.ticker, &other.ticker) || differs(&base.venue, &other.venue);
        let separate_products = differs(&base.instrument, &other.instrument)
            || base.network != other.network
            || base.contract != other.contract;
        if shared(&base.isin, &other.isin)
            && (differs(&base.terms, &other.terms)
                || differs(&base.lei, &other.lei)
                || differs(&base.instrument, &other.instrument))
        {
            return Err(CONFLICT);
        }
        if same_figi
            && (base.figi_level != other.figi_level
                || differs(&base.isin, &other.isin)
                || differs(&base.lei, &other.lei)
                || ((base.figi_level == "trading_venue" || base.figi_level.starts_with("crypto_"))
                    && (separate_markets || separate_products)))
        {
            return Err(CONFLICT);
        }
        if separate_markets {
            return Ok(false);
        }
        if base.listed() && other.listed() {
            if separate_products {
                return Err(CONFLICT);
            }
        } else if (!base.instrument.is_empty() || !other.instrument.is_empty())
            && (base.instrument != other.instrument
                || separate_products
                || base.terms != other.terms
                || base.quote_currency != other.quote_currency
                || base.venue != other.venue)
        {
            return Ok(false);
        }
        if !other.entity.is_empty()
            && !self.names.is_empty()
            && !self.names.iter().any(|known| known == &other.entity)
        {
            let qualified_listing = base.listed()
                && other.listed()
                && shared(&base.ticker, &other.ticker)
                && shared(&base.venue, &other.venue);
            if !qualified_listing
                || !self
                    .names
                    .iter()
                    .all(|name| corroborated(name, &other.entity))
            {
                return Err(CONFLICT);
            }
        }
        if differs(&base.lei, &other.lei)
            || differs(&base.isin, &other.isin)
            || differs(&base.figi, &other.figi)
            || differs(&base.terms, &other.terms)
            || differs(&base.quote_currency, &other.quote_currency)
        {
            return Err(CONFLICT);
        }
        Ok(true)
    }
}

impl Claim {
    fn keys(&self) -> impl Iterator<Item = (usize, String)> + '_ {
        [
            &self.ticker,
            &self.isin,
            &self.figi,
            &self.lei,
            &self.entity,
        ]
        .into_iter()
        .enumerate()
        .filter(|(_, s)| !s.is_empty())
        .map(|(i, s)| (i, s.clone()))
    }
    fn complete(&mut self, other: Self) {
        for (a, b) in [
            (&mut self.instrument, other.instrument),
            (&mut self.entity, other.entity),
            (&mut self.ticker, other.ticker),
            (&mut self.venue, other.venue),
            (&mut self.terms, other.terms),
            (&mut self.quote_currency, other.quote_currency),
            (&mut self.lei, other.lei),
            (&mut self.isin, other.isin),
            (&mut self.figi, other.figi),
            (&mut self.figi_level, other.figi_level),
        ] {
            if a.is_empty() {
                *a = b;
            }
        }
    }
}

impl Registry {
    pub(crate) fn remember(&mut self, id: &str, c: Claim) {
        for k in c.keys() {
            self.keys.entry(k).or_default().insert(id.into());
        }
        if let Some(old) = self.assets.get_mut(id) {
            if !c.entity.is_empty() && !old.names.contains(&c.entity) {
                old.names.push(c.entity.clone());
            }
            old.claim.complete(c);
        } else {
            let names = if c.entity.is_empty() {
                vec![]
            } else {
                vec![c.entity.clone()]
            };
            self.assets.insert(id.into(), Entry { claim: c, names });
        }
    }

    fn candidate(&self, c: &Claim) -> Resolution<Option<&str>> {
        let mut found = None;
        for id in c.keys().filter_map(|k| self.keys.get(&k)).flatten() {
            if self.assets[id].matches(c)? {
                if found.is_some_and(|v| v != id) {
                    return Err(AMBIGUOUS);
                }
                found = Some(id.as_str());
            }
        }
        Ok(found)
    }

    pub(super) fn bind(&mut self, mut subject: Subject) -> Resolution<Subject> {
        if let Some(c) = &subject.claim {
            if let Some(id) = self.candidate(c)? {
                if subject.reference == "source" || subject.reference == "instrument" {
                    subject.asset_id = id.into();
                    if subject.reference == "instrument" {
                        subject.assets[0].0 = id.into();
                    }
                } else if subject.asset_id != id {
                    return Err(CONFLICT);
                }
            }
            if let Some(prior) = self.assets.get(&subject.asset_id) {
                if !prior.matches(c)? {
                    return Err(CONFLICT);
                }
            }
            self.remember(&subject.asset_id, c.clone());
        }
        Ok(subject)
    }

    pub(super) fn verify(&self, subject: &Subject) -> Resolution<()> {
        if let Some(c) = &subject.claim {
            self.candidate(c)?;
        }
        Ok(())
    }
}
