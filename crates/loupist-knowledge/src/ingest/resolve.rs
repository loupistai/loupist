use super::{
    identity::{mic, Claim, Resolution},
    key,
    parse::Row,
};
use crate::{
    digest, fingerprint,
    identity_review::{group_name, group_prefix},
    scope::Session,
    AssetKind, SecurityLink, Validity,
};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, sync::LazyLock};

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Alias {
    pub lang: String,
    pub script: String,
    pub name: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Issuer {
    id: String,
    revision: u64,
    modified: String,
    lei: String,
    aliases: Vec<Alias>,
    listings: Vec<Listing>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Listing {
    venue: String,
    ticker: String,
    symbol: String,
    currency: String,
    terms: String,
}

static PACK: LazyLock<Vec<Issuer>> = LazyLock::new(|| {
    let bytes = include_bytes!("../../data/global_issuers.v1.json");
    assert_eq!(
        digest(bytes),
        include_str!("../../data/global_issuers.v1.json.sha256").trim()
    );
    serde_json::from_slice(bytes).expect("checked issuer pack")
});

pub(super) fn known_ticker(code: &str) -> bool {
    PACK.iter()
        .any(|issuer| issuer.listings.iter().any(|l| l.ticker == code))
}

fn starter_issuer(label: &str) -> Option<&'static Issuer> {
    static INDEX: LazyLock<HashMap<String, Option<&Issuer>>> = LazyLock::new(|| {
        let mut index = HashMap::new();
        for issuer in PACK.iter() {
            for name in issuer
                .aliases
                .iter()
                .map(|alias| &alias.name)
                .chain(issuer.listings.iter().flat_map(|l| [&l.ticker, &l.symbol]))
            {
                let slot = index.entry(key(name)).or_insert(Some(issuer));
                if slot.is_some_and(|candidate| candidate.lei != issuer.lei) {
                    *slot = None;
                }
            }
        }
        index
    });
    let norm = key(label);
    if group_name(&norm) {
        return None;
    }
    INDEX.get(&norm).copied().flatten()
}

#[derive(Deserialize)]
struct GlobalIssuer(String, String, Vec<String>, Vec<(String, String)>);

static GLOBAL: LazyLock<Vec<GlobalIssuer>> = LazyLock::new(|| {
    let bytes = include_bytes!("../../data/global_issuers.v2.json.gz");
    assert_eq!(
        digest(bytes),
        include_str!("../../data/global_issuers.v2.json.gz.sha256").trim()
    );
    serde_json::from_reader(flate2::read::GzDecoder::new(&bytes[..])).expect("checked issuer pack")
});

fn global(label: &str) -> Option<&'static GlobalIssuer> {
    static INDEX: LazyLock<HashMap<String, Option<usize>>> = LazyLock::new(|| {
        let mut index = HashMap::new();
        for (i, issuer) in GLOBAL.iter().enumerate() {
            for name in issuer
                .2
                .iter()
                .chain([&issuer.1])
                .chain(issuer.3.iter().map(|(_, t)| t))
            {
                let norm = key(name);
                if norm.is_empty() || group_name(&norm) {
                    continue;
                }
                let entry = index.entry(norm).or_insert(Some(i));
                if *entry != Some(i) {
                    *entry = None;
                }
            }
        }
        index
    });
    let norm = key(label);
    let issuer = &GLOBAL[INDEX.get(&norm).copied().flatten()?];
    let named = issuer.2.iter().any(|a| key(a) == norm);
    if !named && norm != key(&issuer.1) && (issuer.3.len() != 1 || norm.len() < 4 || norm == "sol")
    {
        return None;
    }
    Some(issuer)
}

impl GlobalIssuer {
    fn issuer_id(&self) -> String {
        if self.1.is_empty() {
            id("wikidata", &[&self.0])
        } else {
            id("issuer", &[&self.1])
        }
    }
}

pub(crate) fn starter_issuer_id(label: &str) -> Option<String> {
    starter_issuer(label)
        .map(|issuer| id("issuer", &[&issuer.lei]))
        .or_else(|| global(label).map(GlobalIssuer::issuer_id))
}

pub(crate) fn starter_listing(label: &str) -> bool {
    let norm = key(label);
    starter_issuer(label).is_some_and(|issuer| {
        issuer
            .listings
            .iter()
            .any(|l| key(&l.ticker) == norm || key(&l.symbol) == norm)
    })
}

pub(crate) fn issuer_names(label: &str) -> impl Iterator<Item = &'static String> {
    let norm = key(label);
    starter_issuer(label).into_iter().flat_map(move |issuer| {
        let norm = norm.clone();
        issuer.aliases.iter().map(|a| &a.name).chain(
            issuer
                .listings
                .iter()
                .filter(move |l| key(&l.ticker) == norm || key(&l.symbol) == norm)
                .flat_map(|l| [&l.ticker, &l.symbol]),
        )
    })
}

pub(crate) fn starter_aliases(label: &str) -> Option<(String, Vec<String>)> {
    let Some(issuer) = starter_issuer(label) else {
        let issuer = global(label)?;
        let mut names = issuer.2.clone();
        if !issuer.1.is_empty() {
            names.push(issuer.1.clone());
        }
        if issuer.3.len() == 1 {
            names.push(issuer.3[0].1.clone());
        }
        names.retain(|name| global(name).is_some_and(|other| other.0 == issuer.0));
        return Some((issuer.issuer_id(), names));
    };
    let mut aliases: Vec<String> = issuer.aliases.iter().map(|a| a.name.clone()).collect();
    for l in &issuer.listings {
        for code in [&l.ticker, &l.symbol] {
            if !aliases.contains(code) {
                aliases.push(code.clone());
            }
        }
    }
    if starter_listing(label) {
        let norm = key(label);
        let l = issuer
            .listings
            .iter()
            .find(|l| key(&l.ticker) == norm || key(&l.symbol) == norm)?;
        let sec = security(&id("issuer", &[&issuer.lei]), &l.terms);
        return Some((
            id("listing", &[&sec, &l.venue, &l.ticker, &l.currency]),
            vec![l.ticker.clone(), l.symbol.clone()],
        ));
    }
    aliases.retain(|name| !starter_listing(name) && !group_name(&key(name)));
    Some((id("issuer", &[&issuer.lei]), aliases))
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Subject {
    pub name: String,
    pub asset_id: String,
    pub assets: Vec<(String, AssetKind)>,
    pub aliases: Vec<Alias>,
    pub reference: String,
    pub symbol: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) claim: Option<Claim>,
}

fn id(level: &str, parts: &[&str]) -> String {
    fingerprint(level, parts).unwrap()[..32].to_string()
}
fn security(issuer: &str, terms: &str) -> String {
    id("security", &[issuer, terms])
}

fn seeded(c: &Claim, at: i64) -> Resolution<Option<Subject>> {
    let mut known = false;
    let mut hits = vec![];
    for issuer in PACK.iter() {
        let alias = !c.entity.is_empty() && issuer.aliases.iter().any(|a| key(&a.name) == c.entity);
        let listing = issuer.listings.iter().any(|l| l.ticker == c.ticker);
        known |= alias || listing || c.lei == issuer.lei;
        if (!c.lei.is_empty() && c.lei != issuer.lei)
            || (!c.entity.is_empty() && !alias)
            || (!c.ticker.is_empty() && !listing)
            || !(alias || listing || c.lei == issuer.lei)
        {
            continue;
        }
        let issuer_id = id("issuer", &[&issuer.lei]);
        let subject = Subject {
            name: issuer.aliases[0].name.clone(),
            asset_id: issuer_id.clone(),
            aliases: issuer.aliases.clone(),
            reference: format!(
                "{}@{} {} {}",
                issuer.id, issuer.revision, issuer.modified, issuer.lei
            ),
            assets: vec![(issuer_id.clone(), AssetKind::Issuer)],
            symbol: None,
            claim: None,
        };
        if !c.ticker.is_empty() {
            for l in &issuer.listings {
                if l.ticker != c.ticker
                    || (!c.venue.is_empty() && mic(&l.venue)? != c.venue)
                    || (!c.quote_currency.is_empty() && c.quote_currency != l.currency)
                    || (!c.terms.is_empty() && c.terms != l.terms)
                {
                    continue;
                }
                let mut item = subject.clone();
                let sec = security(&issuer_id, &l.terms);
                let underlying = (l.terms == "ADR").then(|| {
                    let ordinary = security(&issuer_id, "ordinary");
                    item.assets.push((
                        ordinary.clone(),
                        AssetKind::Security {
                            issuer_id: issuer_id.clone(),
                            share_class: Some("ordinary".into()),
                            underlying: None,
                        },
                    ));
                    SecurityLink {
                        relation: "depositary_receipt".into(),
                        security_id: ordinary,
                    }
                });
                item.assets.push((
                    sec.clone(),
                    AssetKind::Security {
                        issuer_id: issuer_id.clone(),
                        share_class: Some(l.terms.clone()),
                        underlying,
                    },
                ));
                item.asset_id = id("listing", &[&sec, &l.venue, &l.ticker, &l.currency]);
                item.symbol = Some(l.symbol.clone());
                item.assets.push((
                    item.asset_id.clone(),
                    AssetKind::Listing {
                        security_id: sec,
                        venue: l.venue.clone(),
                        currency: l.currency.clone(),
                        validity: Validity {
                            from_us: at,
                            until_us: None,
                        },
                    },
                ));
                if !c.isin.is_empty()
                    || !c.figi.is_empty()
                    || !c.lei.is_empty()
                    || !c.instrument.is_empty()
                {
                    item.claim = Some(Claim {
                        entity: key(&item.name),
                        venue: mic(&l.venue)?.into(),
                        terms: l.terms.clone(),
                        quote_currency: l.currency.clone(),
                        ..c.clone()
                    });
                }
                hits.push(item);
            }
        } else {
            hits.push(subject);
        }
    }

    if hits.len() > 1 {
        return Err("Multiple known listings match. Supply venue and share terms.");
    }
    if known && hits.is_empty() {
        return Err("Issuer or listing qualifiers conflict with a known issuer. Check entity, LEI, ticker, venue, quoteCurrency and terms.");
    }
    Ok(hits.pop())
}

fn instrument(c: &Claim, name: &str, symbol: Option<String>) -> Subject {
    let mut parts = vec![
        c.instrument.as_str(),
        &c.ticker,
        if c.entity.is_empty() { "" } else { name },
        &c.venue,
        &c.terms,
        &c.quote_currency,
    ];
    if !c.network.is_empty() {
        parts.extend([c.network.as_str(), &c.contract]);
    }
    let asset_id = id("instrument", &parts);
    Subject {
        name: name.into(),
        symbol,
        aliases: vec![],
        reference: "instrument".into(),
        assets: vec![(
            asset_id.clone(),
            AssetKind::Instrument {
                category: c.instrument.clone(),
            },
        )],
        asset_id,
        claim: Some(c.clone()),
    }
}

fn source_id(c: &Claim) -> String {
    if !c.ticker.is_empty() {
        id("source-ticker", &[&c.venue, &c.ticker])
    } else if !c.figi.is_empty() {
        id("source-figi", &[&c.figi_level, &c.figi])
    } else if !c.isin.is_empty() {
        id("source-isin", &[&c.isin])
    } else if !c.lei.is_empty() {
        id("source-lei", &[&c.lei])
    } else {
        id("source-name", &[&c.entity])
    }
}

pub(super) fn resolve(row: &Row, at: i64, session: Option<&Session<'_>>) -> Resolution<Subject> {
    let mut c = Claim::parse(row)?;
    let symbol = row.get("symbol").or(row.get("ticker")).map(str::to_owned);
    let term = row
        .get("entity")
        .or(symbol.as_deref())
        .or(row.get("figi"))
        .or(row.get("isin"))
        .or(row.get("lei"))
        .unwrap();
    if !c.instrument.is_empty() && !c.listed() {
        return Ok(instrument(&c, term, symbol.clone()));
    }
    let known = seeded(&c, at)?;
    if let Some(s) = session {
        let mut local = None;
        for value in [term, &c.ticker, &c.lei, &c.isin, &c.figi]
            .into_iter()
            .filter(|v| !v.is_empty())
        {
            let matches = s
                .local_candidates(value, at)
                .map_err(|_| "Unable to verify local asset access.")?;
            for asset in matches {
                if known.is_some()
                    || local
                        .as_deref()
                        .is_some_and(|prior| prior != asset.asset_id())
                {
                    return Err("Multiple local or known assets match. Check the exact issuer and identifiers.");
                }
                local = Some(asset.asset_id().to_owned());
            }
        }
        if let Some(asset_id) = local {
            if group_prefix(&c.entity)
                || symbol.is_some()
                || !c.lei.is_empty()
                || !c.isin.is_empty()
                || !c.figi.is_empty()
            {
                return Err("Identifiers overlap a local asset. Use its exact unambiguous entity name or review the local mapping.");
            }
            return Ok(Subject {
                name: term.into(),
                asset_id,
                assets: vec![],
                aliases: vec![],
                reference: "local".into(),
                symbol: None,
                claim: None,
            });
        }
    }
    if let Some(mut subject) = known {
        if !matches!(c.instrument.as_str(), "" | "equity") {
            return Err("The instrument category conflicts with a known equity listing.");
        }
        if c.ticker.is_empty() && (!c.isin.is_empty() || !c.figi.is_empty()) {
            c.entity = key(&subject.name);
            subject.claim = Some(c);
        }
        return Ok(subject);
    }
    if !c.instrument.is_empty() {
        return Ok(instrument(&c, term, symbol.clone()));
    }
    if group_name(&c.entity) {
        return Err(
            "A group name is ambiguous. Supply the specific legal entity or its identifier.",
        );
    }
    Ok(Subject {
        name: term.into(),
        asset_id: source_id(&c),
        assets: vec![],
        aliases: vec![],
        reference: "source".into(),
        symbol,
        claim: Some(c),
    })
}
