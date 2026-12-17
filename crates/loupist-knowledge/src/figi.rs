use crate::{
    digest, json,
    local_assets::AssetWrite,
    records::{now_us, text},
    scope::Session,
    Context, Error, Original, Pin, Result, Store, Validity, VerifiedOriginal,
};
use rusqlite::{
    params,
    TransactionBehavior::{Deferred, Immediate},
};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FigiLevel {
    ShareClass,
    Composite,
    TradingVenue,
    CryptoAsset,
    CryptoPair,
    CryptoProduct,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum FigiField {
    #[serde(rename = "figi")]
    Figi,
    #[serde(rename = "shareClassFIGI")]
    ShareClass,
    #[serde(rename = "compositeFIGI")]
    Composite,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FigiLink {
    pub figi: String,
    pub field: FigiField,
    pub validity: Option<Validity>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub enum FigiAction {
    Bind(FigiLink),
    Correct(FigiLink),
    Withdraw,
}

impl FigiAction {
    pub fn link(&self) -> Option<&FigiLink> {
        match self {
            Self::Bind(link) | Self::Correct(link) => Some(link),
            Self::Withdraw => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FigiReview {
    pub version: u32,
    pub asset_id: String,
    pub level: FigiLevel,
    pub expected_revision: i64,
    pub action: FigiAction,
    pub reason: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpenFigiEvidence {
    pub query: Pin,
    pub response: Original,
    pub verified_us: i64,
    pub rule_version: String,
}

/// Trusted host attestation for this exact reviewed target, level and response row.
/// Neither a candidate nor a valid check digit establishes origin or semantic equivalence.
pub struct VerifiedOpenFigi {
    pub decision: VerifiedOriginal,
    pub evidence: OpenFigiEvidence,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FigiEvidence {
    UserSelected,
    ProviderVerified(Box<OpenFigiEvidence>),
    Withdrawn,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FigiRevision {
    pub revision: i64,
    pub recorded_us: i64,
    pub review: FigiReview,
    pub original: Original,
    pub evidence: FigiEvidence,
}

#[derive(Deserialize)]
struct ResponseRow {
    figi: Option<String>,
    #[serde(rename = "shareClassFIGI")]
    share_class: Option<String>,
    #[serde(rename = "compositeFIGI")]
    composite: Option<String>,
}

impl OpenFigiEvidence {
    fn validate(&self, s: &Session<'_>, level: FigiLevel, link: &FigiLink) -> Result<()> {
        text(&self.rule_version)?;
        if self.verified_us < self.response.fetched_us
            || self.verified_us > now_us()?
            || s.resolve(&self.query)?.trim().is_empty()
        {
            return Err(Error::Invalid);
        }
        let (row, _) = s.original::<ResponseRow>(&self.response)?;
        let expected = Some(&link.figi);
        if (row.share_class.as_ref() == expected && level != FigiLevel::ShareClass)
            || (row.composite.as_ref() == expected && level != FigiLevel::Composite)
        {
            return Err(Error::Invalid);
        }
        let value = match link.field {
            FigiField::Figi => row.figi,
            FigiField::ShareClass => row.share_class,
            FigiField::Composite => row.composite,
        };
        if value.as_deref() != Some(&link.figi) {
            return Err(Error::Invalid);
        }
        Ok(())
    }
}

pub(crate) fn validate_figi(value: &str) -> Result<()> {
    let bytes = value.as_bytes();
    let consonant = |b: u8| b.is_ascii_uppercase() && !b"AEIOU".contains(&b);
    if bytes.len() != 12
        || !consonant(bytes[0])
        || !consonant(bytes[1])
        || matches!(
            &bytes[..2],
            b"BS" | b"BM" | b"GG" | b"GB" | b"GH" | b"KY" | b"VG"
        )
        || bytes[2] != b'G'
        || !bytes[11].is_ascii_digit()
    {
        return Err(Error::Invalid);
    }
    let mut sum = bytes[11] - b'0';
    for (i, &b) in bytes[..11].iter().enumerate() {
        let digit = if b.is_ascii_digit() {
            b - b'0'
        } else if consonant(b) {
            b - b'A' + 10
        } else {
            return Err(Error::Invalid);
        };
        let weighted = digit * if i % 2 == 1 { 2 } else { 1 };
        sum += weighted / 10 + weighted % 10;
    }
    if !sum.is_multiple_of(10) {
        return Err(Error::Invalid);
    }
    Ok(())
}

impl Store {
    /// Trusted host only, after explicit approval. This cannot confer provider verification.
    pub fn review_figi(
        &mut self,
        ctx: &Context,
        request_id: &str,
        decision: &VerifiedOriginal,
    ) -> Result<FigiRevision> {
        self.transaction(ctx, Immediate, |s| {
            s.append_figi(request_id, &decision.0, None)
        })
    }

    /// Host only, after both approval and independent verification of the exact OpenFIGI match.
    pub fn review_verified_figi(
        &mut self,
        ctx: &Context,
        request_id: &str,
        verified: &VerifiedOpenFigi,
    ) -> Result<FigiRevision> {
        self.transaction(ctx, Immediate, |s| {
            s.append_figi(request_id, &verified.decision.0, Some(&verified.evidence))
        })
    }

    pub fn figi_history(
        &mut self,
        ctx: &Context,
        key: &str,
        level: FigiLevel,
        known_at_us: i64,
    ) -> Result<Vec<FigiRevision>> {
        self.transaction(ctx, Deferred, |s| {
            s.subject(key, 0)?;
            s.figi_revisions(key, level, known_at_us, i64::MAX, false)
        })
    }

    pub fn figi_as_of(
        &mut self,
        ctx: &Context,
        key: &str,
        level: FigiLevel,
        effective_us: i64,
        known_at_us: i64,
    ) -> Result<Option<FigiRevision>> {
        self.transaction(ctx, Deferred, |s| {
            s.figi_as_of(key, level, effective_us, known_at_us)
        })
    }

    /// A shared identifier may return several private IDs. Never merge or choose one here.
    pub fn figi_candidates(
        &mut self,
        ctx: &Context,
        level: FigiLevel,
        figi: &str,
        effective_us: i64,
        known_at_us: i64,
    ) -> Result<Vec<FigiRevision>> {
        self.transaction(ctx, Deferred, |s| {
            s.private_user()?;
            validate_figi(figi)?;
            let mut stmt = s.db.prepare(
                "SELECT DISTINCT asset_id FROM asset_record WHERE scope=? AND viewer=?
                 AND lookup_digest=? AND kind='figi' AND level=? AND recorded_us<=? ORDER BY asset_id",
            )?;
            let ids = stmt.query_map(
                params![s.scope, ctx.viewer_id, digest(figi.as_bytes()), json(&level)?, known_at_us],
                |r| r.get::<_, String>(0),
            )?;
            let mut results = vec![];
            for key in ids {
                match s.figi_as_of(&key?, level, effective_us, known_at_us) {
                    Ok(Some(head)) if head.review.action.link().is_some_and(|v| v.figi == figi) => results.push(head),
                    Ok(_) | Err(Error::Denied | Error::Unavailable) => (),
                    Err(e) => return Err(e),
                }
            }
            Ok(results)
        })
    }
}

impl Session<'_> {
    fn append_figi(
        &self,
        request_id: &str,
        original: &Original,
        provider: Option<&OpenFigiEvidence>,
    ) -> Result<FigiRevision> {
        let (review, witness) = self.original::<FigiReview>(original)?;
        if review.version != 1 {
            return Err(Error::Unsupported);
        }
        text(&review.reason)?;
        let key = &review.asset_id;
        let level = review.level;
        if self.subject(key, 0)?.figi_level() != Some(level) {
            return Err(Error::Invalid);
        }
        let link = review.action.link();
        if let Some(value) = link {
            validate_figi(&value.figi)?;
            match value.field {
                FigiField::ShareClass if level != FigiLevel::ShareClass => {
                    return Err(Error::Invalid)
                }
                FigiField::Composite if level != FigiLevel::Composite => {
                    return Err(Error::Invalid)
                }
                _ => (),
            }
            if let Some(validity) = &value.validity {
                validity.validate()?;
            }
        }
        if let Some(proof) = provider {
            proof.validate(self, level, link.ok_or(Error::Invalid)?)?;
        }
        let write = AssetWrite::new(self, request_id, original, witness, "figi", provider)?;
        if let Some((_, revision, _)) = write.replay(self)? {
            return self
                .figi_revisions(key, level, i64::MAX, revision, true)?
                .pop()
                .ok_or(Error::Storage);
        }
        let revision = review
            .expected_revision
            .checked_add(1)
            .filter(|v| *v > 0)
            .ok_or(Error::Invalid)?;
        let history = self.figi_revisions(key, level, i64::MAX, i64::MAX, true)?;
        let prior = history.last();
        if prior.map_or(0, |p| p.revision) != review.expected_revision {
            return Err(Error::HeadConflict);
        }
        let linked = prior.is_some_and(|p| p.review.action.link().is_some());
        if linked == matches!(review.action, FigiAction::Bind(_)) {
            return Err(Error::Invalid);
        }
        let recorded_us = now_us()?.max(prior.map_or(0, |p| p.recorded_us.saturating_add(1)));
        write.append(
            self,
            key,
            recorded_us,
            link.map(|v| v.figi.as_str()),
            Some((level, revision)),
        )?;
        let evidence = match provider {
            Some(proof) => FigiEvidence::ProviderVerified(Box::new(proof.clone())),
            None if link.is_none() => FigiEvidence::Withdrawn,
            None => FigiEvidence::UserSelected,
        };
        Ok(FigiRevision {
            revision,
            recorded_us,
            review,
            original: original.clone(),
            evidence,
        })
    }

    fn figi_as_of(
        &self,
        key: &str,
        level: FigiLevel,
        effective_us: i64,
        known_at_us: i64,
    ) -> Result<Option<FigiRevision>> {
        let subject = self.subject(key, 0)?;
        // Select the head before checking validity, withdrawal or the reverse lookup key.
        let head = self
            .figi_revisions(key, level, known_at_us, i64::MAX, true)?
            .pop();
        Ok(head.filter(|head| {
            subject.valid_at(effective_us)
                && head.review.action.link().is_some_and(|v| {
                    v.validity
                        .as_ref()
                        .is_none_or(|period| period.includes(effective_us))
                })
        }))
    }

    fn figi_revisions(
        &self,
        key: &str,
        level: FigiLevel,
        known_at_us: i64,
        through_revision: i64,
        head_only: bool,
    ) -> Result<Vec<FigiRevision>> {
        let mut stmt = self.db.prepare(
            "SELECT revision,recorded_us,original,provider_evidence FROM asset_record
             WHERE scope=? AND viewer=? AND asset_id=? AND kind='figi' AND level=?
             AND recorded_us<=? AND revision<=? ORDER BY revision DESC LIMIT ?",
        )?;
        let mut rows = stmt.query(params![
            self.scope,
            self.ctx.viewer_id,
            key,
            json(&level)?,
            known_at_us,
            through_revision,
            if head_only { 1 } else { -1 }
        ])?;
        let mut history = vec![];
        while let Some(row) = rows.next()? {
            let (review, original) =
                self.shared_original::<FigiReview>(&row.get::<_, String>(2)?)?;
            let evidence = match row.get::<_, Option<String>>(3)? {
                Some(raw) => {
                    let mut proof: OpenFigiEvidence =
                        serde_json::from_str(&raw).map_err(|_| Error::Storage)?;
                    self.resolve_shared(&mut proof.query)?;
                    self.resolve_shared(&mut proof.response.pin)?;
                    FigiEvidence::ProviderVerified(Box::new(proof))
                }
                None if review.action.link().is_none() => FigiEvidence::Withdrawn,
                None => FigiEvidence::UserSelected,
            };
            history.push(FigiRevision {
                revision: row.get(0)?,
                recorded_us: row.get(1)?,
                review,
                original,
                evidence,
            });
        }
        history.reverse();
        Ok(history)
    }
}
