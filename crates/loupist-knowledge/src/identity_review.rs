use crate::{
    fingerprint, json,
    records::{now_us, text},
    scope::Session,
    Context, Error, Original, Result, Store, VerifiedOriginal,
};
use rusqlite::{
    params,
    TransactionBehavior::{Deferred, Immediate},
};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum IdentityDecision {
    Merge,
    Split,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IdentityReview {
    pub version: u32,
    pub primary_id: String,
    pub related_id: String,
    pub decision: IdentityDecision,
    pub reason: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewEntry {
    pub revision: i64,
    pub recorded_us: i64,
    pub review: IdentityReview,
    pub original: Original,
}

impl Store {
    /// Journal a user decision for two IDs without moving scoped evidence or rewriting history.
    pub fn review_identity(
        &mut self,
        ctx: &Context,
        expected_revision: i64,
        source: &VerifiedOriginal,
    ) -> Result<ReviewEntry> {
        self.transaction(ctx, Immediate, |s| {
            let (review, witness) = s.original::<IdentityReview>(&source.0)?;
            if review.version != 1 {
                return Err(Error::Unsupported);
            }
            text(&review.reason)?;
            let mut pair = [review.primary_id.as_str(), review.related_id.as_str()];
            pair.sort_unstable();
            let history = s.reviews(pair)?;
            let revision = expected_revision
                .checked_add(1)
                .filter(|r| *r > 0)
                .ok_or(Error::Invalid)?;
            let digest = fingerprint(
                "identity-review",
                (&s.principal, s.epoch, revision, &source.0),
            )?;
            if let Some((entry, saved)) = history.iter().find(|(r, _)| r.revision == revision) {
                if saved != &digest {
                    return Err(Error::RequestConflict);
                }
                return Ok(entry.clone());
            }
            if history.last().map_or(0, |(r, _)| r.revision) != expected_revision {
                return Err(Error::HeadConflict);
            }
            let recorded_us = now_us()?;
            let changed = s.db.execute(
                "INSERT INTO identity_review (scope,first_id,second_id,revision,recorded_us,
                 original,principal,request_digest,witness)
                 VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(scope,witness) DO NOTHING",
                params![
                    s.scope,
                    pair[0],
                    pair[1],
                    revision,
                    recorded_us,
                    json(&source.0)?,
                    s.principal,
                    digest,
                    witness
                ],
            )?;
            if changed != 1 {
                return Err(Error::RequestConflict);
            }
            Ok(ReviewEntry {
                revision,
                recorded_us,
                review,
                original: source.0.clone(),
            })
        })
    }

    pub fn identity_history(
        &mut self,
        ctx: &Context,
        first: &str,
        second: &str,
    ) -> Result<Vec<ReviewEntry>> {
        self.transaction(ctx, Deferred, |s| {
            let mut pair = [first, second];
            pair.sort_unstable();
            Ok(s.reviews(pair)?.into_iter().map(|(r, _)| r).collect())
        })
    }
}

impl Session<'_> {
    fn reviews(&self, pair: [&str; 2]) -> Result<Vec<(ReviewEntry, String)>> {
        if pair[0] == pair[1] {
            return Err(Error::Invalid);
        }
        let left = self.asset(pair[0])?;
        let right = self.asset(pair[1])?;
        if std::mem::discriminant(&left.identity.kind)
            != std::mem::discriminant(&right.identity.kind)
        {
            return Err(Error::Invalid);
        }
        let mut stmt = self.db.prepare(
            "SELECT revision,recorded_us,original,request_digest FROM identity_review
             WHERE scope=? AND first_id=? AND second_id=? ORDER BY revision",
        )?;
        let mut rows = stmt.query(params![self.scope, pair[0], pair[1]])?;
        let mut entries = vec![];
        while let Some(row) = rows.next()? {
            let (review, original) = self.shared_original(&row.get::<_, String>(2)?)?;
            entries.push((
                ReviewEntry {
                    revision: row.get(0)?,
                    recorded_us: row.get(1)?,
                    review,
                    original,
                },
                row.get(3)?,
            ));
        }
        Ok(entries)
    }
}

const GROUP_NAMES: &[&str] = &[
    "samsung",
    "sk",
    "lg",
    "hyundai",
    "mitsubishi",
    "mitsui",
    "sumitomo",
    "hitachi",
    "alibaba",
    "ping an",
    "byd",
    "tata",
    "reliance",
    "adani",
    "siemens",
    "삼성",
    "에스케이",
    "엘지",
    "현대",
    "三菱",
    "三井",
    "住友",
    "日立",
    "阿里巴巴",
    "平安",
    "比亚迪",
    "比亞迪",
    "三星",
    "サムスン",
    "アリババ",
    "西门子",
    "西門子",
];
pub(crate) fn group_prefix(normalized: &str) -> bool {
    GROUP_NAMES.iter().any(|name| normalized.starts_with(name))
}

pub(crate) fn group_name(normalized: &str) -> bool {
    GROUP_NAMES.contains(&normalized)
}
