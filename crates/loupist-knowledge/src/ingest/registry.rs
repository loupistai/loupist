use super::{
    identity::{Claim, Resolution},
    resolve::Subject,
};
use std::collections::{HashMap, HashSet};

const AMBIGUOUS: &str =
    "Multiple assets match. Supply the venue and ticker or a unique security identifier.";
const CONFLICT: &str =
    "Conflicting figures. Check the entity, venue, ticker, security IDs and quote terms.";

// Only active, authorized journal records and this batch participate in disambiguation.
#[derive(Default)]
pub(crate) struct Registry {
    assets: HashMap<String, Claim>,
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
    fn matches(&self, other: &Self) -> Resolution<bool> {
        let same_figi = shared(&self.figi, &other.figi);
        let separate_markets =
            differs(&self.ticker, &other.ticker) || differs(&self.venue, &other.venue);
        let separate_products = differs(&self.instrument, &other.instrument)
            || self.network != other.network
            || self.contract != other.contract;
        if shared(&self.isin, &other.isin)
            && (differs(&self.terms, &other.terms)
                || differs(&self.lei, &other.lei)
                || differs(&self.instrument, &other.instrument))
        {
            return Err(CONFLICT);
        }
        if same_figi
            && (self.figi_level != other.figi_level
                || differs(&self.isin, &other.isin)
                || differs(&self.lei, &other.lei)
                || ((self.figi_level == "trading_venue" || self.figi_level.starts_with("crypto_"))
                    && (separate_markets || separate_products)))
        {
            return Err(CONFLICT);
        }
        if separate_markets {
            return Ok(false);
        }
        if self.listed() && other.listed() {
            if separate_products {
                return Err(CONFLICT);
            }
        } else if (!self.instrument.is_empty() || !other.instrument.is_empty())
            && (self.instrument != other.instrument
                || separate_products
                || self.terms != other.terms
                || self.quote_currency != other.quote_currency
                || self.venue != other.venue)
        {
            return Ok(false);
        }
        let cross_script_listing = self.listed()
            && other.listed()
            && shared(&self.ticker, &other.ticker)
            && shared(&self.venue, &other.venue)
            && distinct_scripts(&self.entity, &other.entity);
        if (!cross_script_listing && differs(&self.entity, &other.entity))
            || differs(&self.lei, &other.lei)
            || differs(&self.isin, &other.isin)
            || differs(&self.figi, &other.figi)
            || differs(&self.terms, &other.terms)
            || differs(&self.quote_currency, &other.quote_currency)
        {
            return Err(CONFLICT);
        }
        Ok(true)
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
            old.complete(c);
        } else {
            self.assets.insert(id.into(), c);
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
