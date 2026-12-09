//! The asset catalog every Loupist shares (an ID, a name and optional reference
//! fields) and each Loupist's own followed list over it.
use super::{SqliteStore, StoreError, StoreResult};
use crate::commands::assets::wire::{
    AssetReference, AssetReferenceFields, AssetReferenceOrigin, AssetRow,
};
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};

pub(super) const DDL: &str = r#"
CREATE TABLE assets (
    asset_id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    reference_json TEXT,
    created_at_ms INTEGER NOT NULL
) STRICT;
"#;

/// Which catalog assets each Loupist follows, and since when. The catalog
/// creates it when it opens, outside the ladder. Removing a Loupist's
/// registration removes its follows.
pub(super) const FOLLOWS_DDL: &str = r#"
CREATE TABLE IF NOT EXISTS asset_follows (
    loupist_id TEXT NOT NULL REFERENCES loupist_profiles(id) ON DELETE CASCADE,
    asset_id TEXT NOT NULL REFERENCES assets(asset_id) ON DELETE CASCADE,
    followed_at_ms INTEGER NOT NULL,
    PRIMARY KEY (loupist_id, asset_id)
) STRICT;
CREATE TRIGGER IF NOT EXISTS asset_follow_added AFTER INSERT ON asset_follows BEGIN
    INSERT INTO app_settings(id,data_json) VALUES('follow-generation/v1/' || hex(NEW.loupist_id) || '/' || hex(NEW.asset_id), json_quote(lower(hex(randomblob(16)))))
    ON CONFLICT(id) DO UPDATE SET data_json=excluded.data_json;
END;
CREATE TRIGGER IF NOT EXISTS asset_follow_removed AFTER DELETE ON asset_follows
WHEN EXISTS(SELECT 1 FROM loupist_profiles WHERE id=OLD.loupist_id) BEGIN
    INSERT INTO app_settings(id,data_json) VALUES('follow-generation/v1/' || hex(OLD.loupist_id) || '/' || hex(OLD.asset_id), json_quote(lower(hex(randomblob(16)))))
    ON CONFLICT(id) DO UPDATE SET data_json=excluded.data_json;
END;
CREATE TRIGGER IF NOT EXISTS asset_follow_owner_removed AFTER DELETE ON loupist_profiles BEGIN
    DELETE FROM app_settings WHERE id GLOB 'follow-generation/v1/' || hex(OLD.id) || '/*';
END;
"#;

fn invalid(message: &str) -> StoreError {
    StoreError::Invalid(message.into())
}

pub(crate) fn text(value: &str, maximum: usize) -> StoreResult<String> {
    let value = value.trim();
    if value.is_empty() || value.chars().count() > maximum || value.chars().any(char::is_control) {
        return Err(invalid(
            "text is empty, too long, or contains control characters",
        ));
    }
    Ok(value.to_owned())
}

pub(crate) fn identity(value: &str) -> StoreResult<String> {
    let value = text(value, 64)?.to_uppercase();
    if !value.is_ascii() || value.chars().any(char::is_whitespace) {
        return Err(invalid("expected an ASCII identifier without spaces"));
    }
    Ok(value)
}

pub(crate) fn validate_reference(fields: &AssetReferenceFields) -> StoreResult<()> {
    for value in [
        &fields.figi,
        &fields.ticker,
        &fields.exchange,
        &fields.security_type,
    ]
    .into_iter()
    .flatten()
    {
        text(value, 64)?;
    }
    if let Some(name) = &fields.exchange_name {
        text(name, 128)?;
    }
    Ok(())
}

fn with_exchange_name(mut reference: AssetReference) -> AssetReference {
    if reference.origin == AssetReferenceOrigin::Openfigi
        && reference.fields.exchange_name.is_none()
    {
        reference.fields.exchange_name = reference
            .fields
            .exchange
            .as_deref()
            .and_then(crate::finance_data::openfigi::exchange_name)
            .map(str::to_owned);
    }
    reference
}

fn read_asset(row: &rusqlite::Row<'_>) -> rusqlite::Result<AssetRow> {
    let reference: Option<String> = row.get(2)?;
    Ok(AssetRow {
        asset_id: row.get(0)?,
        name: row.get(1)?,
        reference: reference
            .map(|value| serde_json::from_str(&value))
            .transpose()
            .map_err(|error| {
                rusqlite::Error::FromSqlConversionFailure(
                    2,
                    rusqlite::types::Type::Text,
                    Box::new(error),
                )
            })?
            .map(with_exchange_name),
        followed_at_ms: row.get(3)?,
        created_at_ms: row.get(4)?,
    })
}

/// Catalog columns with the follow time of the Loupist bound to `?1`.
fn asset_columns(schema: &str) -> String {
    debug_assert!(matches!(schema, "main" | "save_catalog"));
    format!("SELECT a.asset_id,a.name,a.reference_json,f.followed_at_ms,a.created_at_ms FROM {schema}.assets a
        LEFT JOIN {schema}.asset_follows f ON f.asset_id=a.asset_id AND f.loupist_id=?1")
}

pub(crate) fn rows(db: &rusqlite::Connection, loupist_id: &str) -> StoreResult<Vec<AssetRow>> {
    visible_rows(db, loupist_id, false)
}

fn visible_rows(
    db: &rusqlite::Connection,
    loupist_id: &str,
    followed_only: bool,
) -> StoreResult<Vec<AssetRow>> {
    let followed = if followed_only {
        "WHERE f.followed_at_ms IS NOT NULL"
    } else {
        ""
    };
    let mut stmt = db.prepare(&format!(
        "{} {followed} ORDER BY a.name COLLATE NOCASE,a.asset_id",
        asset_columns("main"),
    ))?;
    let mapped = stmt.query_map([loupist_id], read_asset)?;
    Ok(super::collect_readable_rows(mapped, "assets")?)
}

fn catalog_rows(
    db: &rusqlite::Connection,
    schema: &str,
    loupist_id: &str,
) -> StoreResult<Vec<AssetRow>> {
    let mut statement = db.prepare(&format!(
        "{} ORDER BY a.name COLLATE NOCASE,a.asset_id",
        asset_columns(schema)
    ))?;
    let rows = statement.query_map([loupist_id], read_asset)?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

pub(crate) fn by_id(
    db: &rusqlite::Connection,
    loupist_id: &str,
    asset_id: &str,
) -> StoreResult<Option<AssetRow>> {
    catalog_asset(db, "main", loupist_id, asset_id)
}

pub(crate) fn catalog_asset(
    db: &rusqlite::Connection,
    schema: &str,
    loupist_id: &str,
    asset_id: &str,
) -> StoreResult<Option<AssetRow>> {
    Ok(db
        .query_row(
            &format!("{} WHERE a.asset_id=?2", asset_columns(schema)),
            [loupist_id, asset_id],
            read_asset,
        )
        .optional()?)
}

pub(crate) fn matching<'a>(rows: &'a [AssetRow], query: &str) -> Vec<&'a AssetRow> {
    let query = query.trim();
    if query.is_empty() {
        return Vec::new();
    }
    let lower = query.to_lowercase();
    for matches in [
        rows.iter()
            .filter(|row| row.asset_id == query)
            .collect::<Vec<_>>(),
        by_ticker(rows, query),
        rows.iter()
            .filter(|row| row.name.to_lowercase() == lower)
            .collect(),
        rows.iter()
            .filter(|row| {
                row.reference
                    .as_ref()
                    .is_some_and(|r| r.aliases.iter().any(|name| name.to_lowercase() == lower))
            })
            .collect(),
        rows.iter()
            .filter(|row| row.name.to_lowercase().contains(&lower))
            .collect(),
    ] {
        if !matches.is_empty() {
            return matches;
        }
    }
    Vec::new()
}

pub(crate) fn by_ticker<'a>(rows: &'a [AssetRow], ticker: &str) -> Vec<&'a AssetRow> {
    rows.iter()
        .filter(|row| {
            row.reference
                .as_ref()
                .and_then(|reference| reference.fields.ticker.as_deref())
                .is_some_and(|value| value.eq_ignore_ascii_case(ticker.trim()))
        })
        .collect()
}

impl AssetRow {
    pub(crate) fn remember_name(&mut self, alias: &str) -> bool {
        let Ok(alias) = text(alias, 256) else {
            return false;
        };
        let Some(reference) = self.reference.as_mut() else {
            return false;
        };
        let lower = alias.to_lowercase();
        if lower == self.name.trim().to_lowercase()
            || reference
                .fields
                .ticker
                .as_deref()
                .is_some_and(|ticker| ticker.eq_ignore_ascii_case(&alias))
            || reference
                .aliases
                .iter()
                .any(|name| name.to_lowercase() == lower)
        {
            return false;
        }
        reference.aliases.push(alias);
        true
    }
}

fn same_reference(stored: &AssetReferenceFields, requested: &AssetReferenceFields) -> bool {
    if let (Some(stored_id), Some(requested_id)) = (&stored.figi, &requested.figi) {
        return stored_id == requested_id;
    }
    if (stored.figi.is_some() || requested.figi.is_some()) && requested.exchange.is_none() {
        return false;
    }
    // Agent and legacy references can identify a listing by ticker and exchange.
    requested.ticker.is_some()
        && stored
            .ticker
            .as_deref()
            .zip(requested.ticker.as_deref())
            .is_some_and(|(a, b)| a.eq_ignore_ascii_case(b))
        && same_exchange(stored.exchange.as_deref(), requested.exchange.as_deref())
}

/// `kosdaq` and `KQ` name one board. A case-insensitive spelling does too.
/// Different boards, including `KS` against `KQ`, stay distinct.
fn same_exchange(stored: Option<&str>, requested: Option<&str>) -> bool {
    match (stored, requested) {
        (Some(stored), Some(requested)) => {
            stored.eq_ignore_ascii_case(requested)
                || crate::finance_data::openfigi::korean_board_family(stored)
                    .zip(crate::finance_data::openfigi::korean_board_family(
                        requested,
                    ))
                    .is_some_and(|(left, right)| left == right)
        }
        (None, None) => true,
        _ => false,
    }
}

fn follow_match<'a>(
    assets: &'a [AssetRow],
    name: &str,
    fields: Option<&AssetReferenceFields>,
) -> Option<&'a AssetRow> {
    let name = name.trim().to_lowercase();
    let exact = assets
        .iter()
        .filter_map(|asset| {
            let stored = asset.reference.as_ref().map(|reference| &reference.fields);
            let priority = match (fields, stored) {
                (Some(requested), Some(stored)) if same_reference(stored, requested) => {
                    u8::from(requested.figi.is_none() || stored.figi.is_none())
                }
                (None, _) | (_, None) if asset.name.trim().to_lowercase() == name => 2,
                _ => return None,
            };
            Some((priority, asset))
        })
        // Several listings can have the same name. Prefer one this Loupist follows.
        .min_by_key(|(priority, asset)| {
            (*priority, asset.followed_at_ms.is_none(), &asset.asset_id)
        })
        .map(|(_, asset)| asset);
    if exact.is_some() || fields.is_some() {
        return exact;
    }
    let mut matches = assets.iter().filter(|asset| {
        asset.reference.as_ref().is_some_and(|r| {
            r.fields
                .ticker
                .as_deref()
                .is_some_and(|ticker| ticker.eq_ignore_ascii_case(&name))
                || r.aliases.iter().any(|alias| alias.to_lowercase() == name)
        })
    });
    match (matches.next(), matches.next()) {
        (Some(row), None) => Some(row),
        _ => None,
    }
}

/// The catalog asset a follow by `name` (and a reference) lands on, or a new
/// one. `assets` is the catalog as one Loupist reads it.
pub(crate) fn plan_follow(
    assets: &[AssetRow],
    name: &str,
    fields: Option<AssetReferenceFields>,
    origin: AssetReferenceOrigin,
    at_ms: i64,
) -> StoreResult<AssetRow> {
    let name = text(name, 256)?;
    if let Some(fields) = &fields {
        validate_reference(fields)?;
    }
    let existing = follow_match(assets, &name, fields.as_ref());
    let mut row = existing.cloned().unwrap_or_else(|| AssetRow {
        asset_id: format!("ast_{}", &uuid::Uuid::new_v4().simple().to_string()[..16]),
        name: name.clone(),
        reference: None,
        followed_at_ms: None,
        created_at_ms: at_ms,
    });
    if origin == AssetReferenceOrigin::Openfigi
        && fields.as_ref().is_some_and(|fields| fields.figi.is_some())
    {
        row.name.clone_from(&name);
    }
    add_reference(
        &mut row.reference,
        fields.map(|fields| {
            with_exchange_name(AssetReference {
                fields,
                origin,
                aliases: Vec::new(),
            })
        }),
    );
    if let Some(previous) = existing {
        row.remember_name(&previous.name);
        row.remember_name(&name);
    }
    Ok(row)
}

fn add_reference(stored: &mut Option<AssetReference>, requested: Option<AssetReference>) -> bool {
    let Some(requested) = requested else {
        return false;
    };
    match stored {
        None => *stored = Some(requested),
        Some(reference)
            if reference.fields.figi.is_none()
                && requested.origin == AssetReferenceOrigin::Openfigi
                && requested.fields.figi.is_some()
                && same_reference(&reference.fields, &requested.fields) =>
        {
            let mut requested = requested;
            requested.aliases.clone_from(&reference.aliases);
            *reference = requested
        }
        Some(reference)
            if (reference.fields.exchange_name.is_none()
                || (reference.origin == AssetReferenceOrigin::Openfigi
                    && reference.fields.exchange_name.as_deref()
                        == reference
                            .fields
                            .exchange
                            .as_deref()
                            .and_then(crate::finance_data::openfigi::exchange_name)))
                && requested.fields.exchange_name.is_some()
                && requested.fields.exchange_name != reference.fields.exchange_name
                && same_reference(&reference.fields, &requested.fields)
                && same_exchange(
                    reference.fields.exchange.as_deref(),
                    requested.fields.exchange.as_deref(),
                ) =>
        {
            reference.fields.exchange_name = requested.fields.exchange_name;
        }
        _ => return false,
    }
    true
}

/// Saves the asset in the catalog (its reference, when it gained one) and this
/// Loupist's follow of it, keeping an earlier follow time.
fn write_follow(
    schema: &str,
    tx: &rusqlite::Transaction<'_>,
    loupist_id: &str,
    row: &mut AssetRow,
    at_ms: i64,
) -> StoreResult<()> {
    let at = *row.followed_at_ms.get_or_insert(at_ms);
    tx.execute(
        &format!(
            "INSERT INTO {schema}.assets(asset_id,name,reference_json,created_at_ms)
         VALUES(?1,?2,?3,?4) ON CONFLICT(asset_id) DO UPDATE SET
           name=excluded.name, reference_json=excluded.reference_json"
        ),
        params![
            row.asset_id,
            row.name,
            row.reference
                .as_ref()
                .map(serde_json::to_string)
                .transpose()?,
            row.created_at_ms,
        ],
    )?;
    tx.execute(
        &format!("INSERT INTO {schema}.asset_follows(loupist_id,asset_id,followed_at_ms) VALUES(?1,?2,?3)
         ON CONFLICT(loupist_id,asset_id) DO NOTHING"),
        params![loupist_id, row.asset_id, at],
    )?;
    Ok(())
}

/// Includes the current identity and an incarnation that changes across unfollow/refollow.
pub(crate) fn follow_basis(
    db: &rusqlite::Connection,
    schema: &str,
    owner: &str,
    asset: &str,
) -> StoreResult<String> {
    debug_assert!(matches!(schema, "main" | "save_catalog"));
    let row = catalog_asset(db, schema, owner, asset)?;
    let key = format!(
        "follow-generation/v1/{}/{}",
        hex::encode_upper(owner),
        hex::encode_upper(asset)
    );
    let generation: Option<String> = db
        .query_row(
            &format!("SELECT data_json FROM {schema}.app_settings WHERE id=?1"),
            [&key],
            |r| r.get(0),
        )
        .optional()?;
    Ok(crate::util::sha256(&serde_json::to_vec(&(
        row, generation,
    ))?))
}

pub(crate) fn apply_follow_in(
    tx: &rusqlite::Transaction<'_>,
    schema: &str,
    loupist_id: &str,
    row: &AssetRow,
    at_ms: i64,
) -> StoreResult<Option<AssetRow>> {
    let assets = catalog_rows(tx, schema, loupist_id)?;
    let existing = follow_match(
        &assets,
        &row.name,
        row.reference.as_ref().map(|reference| &reference.fields),
    );
    let mut row = match existing {
        Some(asset) if asset.asset_id == row.asset_id => {
            let mut asset = asset.clone();
            let renamed = row.reference.as_ref().is_some_and(|r| {
                r.origin == AssetReferenceOrigin::Openfigi && r.fields.figi.is_some()
            }) && asset.name != row.name;
            if renamed {
                let previous = std::mem::replace(&mut asset.name, row.name.clone());
                asset.remember_name(&previous);
            }
            let mut added = add_reference(&mut asset.reference, row.reference.clone());
            for alias in row.reference.iter().flat_map(|r| &r.aliases) {
                added |= asset.remember_name(alias);
            }
            if asset.followed_at_ms.is_some() && !added && !renamed {
                return Ok(None);
            }
            asset
        }
        None if !assets.iter().any(|asset| asset.asset_id == row.asset_id) => row.clone(),
        _ => {
            return Err(StoreError::Conflict(
                "This asset was followed during the reply",
            ))
        }
    };
    write_follow(schema, tx, loupist_id, &mut row, at_ms)?;
    Ok(Some(row))
}

pub(crate) fn unfollow_in(
    tx: &rusqlite::Transaction<'_>,
    schema: &str,
    owner: &str,
    row: &AssetRow,
) -> StoreResult<bool> {
    debug_assert!(matches!(schema, "main" | "save_catalog"));
    let deleted = tx.execute(&format!("DELETE FROM {schema}.asset_follows WHERE loupist_id=?1 AND asset_id=?2 AND followed_at_ms=?3"),
        params![owner,row.asset_id,row.followed_at_ms])? == 1;
    Ok(deleted)
}

impl SqliteStore {
    /// The catalog with this Loupist's follow times; `followed_only` keeps
    /// what it follows.
    pub fn assets_list(&self, loupist_id: &str, followed_only: bool) -> StoreResult<Vec<AssetRow>> {
        let db = self.lock()?;
        visible_rows(&db, loupist_id, followed_only)
    }

    pub fn asset_by_id(&self, loupist_id: &str, asset_id: &str) -> StoreResult<Option<AssetRow>> {
        let db = self.lock()?;
        by_id(&db, loupist_id, asset_id)
    }

    /// A delayed provider result cannot rename an unfollowed asset or replace a newly selected listing.
    pub(crate) fn resolve_asset_name(
        &self,
        owner: &str,
        expected: &AssetRow,
        name: &str,
    ) -> StoreResult<bool> {
        let name = text(name, 256)?;
        let mut db = self.lock()?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let current = by_id(&tx, owner, &expected.asset_id)?;
        if current.as_ref() != Some(expected)
            || expected.followed_at_ms.is_none()
            || expected.reference.is_none()
            || expected.name == name
        {
            return Ok(false);
        }
        let mut renamed = expected.clone();
        renamed.name = name;
        renamed.remember_name(&expected.name);
        tx.execute(
            "UPDATE assets SET name=?1, reference_json=?2 WHERE asset_id=?3",
            params![
                renamed.name,
                serde_json::to_string(&renamed.reference)?,
                expected.asset_id
            ],
        )?;
        tx.commit()?;
        Ok(true)
    }

    pub fn asset_follow_name(
        &self,
        loupist_id: &str,
        name: &str,
        fields: Option<AssetReferenceFields>,
        origin: AssetReferenceOrigin,
        at_ms: i64,
    ) -> StoreResult<AssetRow> {
        let mut db = self.lock()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut row = plan_follow(&rows(&tx, loupist_id)?, name, fields, origin, at_ms)?;
        write_follow("main", &tx, loupist_id, &mut row, at_ms)?;
        tx.commit()?;
        Ok(row)
    }

    /// Applies a follow `plan_follow` made earlier in the turn, unless the
    /// catalog changed under it.
    #[cfg(test)]
    pub(crate) fn apply_asset_follow(
        &self,
        loupist_id: &str,
        row: &AssetRow,
        at_ms: i64,
    ) -> StoreResult<Option<AssetRow>> {
        let mut db = self.lock()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let result = apply_follow_in(&tx, "main", loupist_id, row, at_ms)?;
        tx.commit()?;
        Ok(result)
    }

    /// Follows (`Some`, keeping an earlier follow time) or unfollows (`None`) a
    /// catalog asset for this Loupist. `None` when the catalog has no such asset.
    pub fn set_asset_followed(
        &self,
        loupist_id: &str,
        asset_id: &str,
        at_ms: Option<i64>,
    ) -> StoreResult<Option<AssetRow>> {
        if !crate::knowledge::assets::valid_asset_id(asset_id) {
            return Err(invalid("Invalid asset ID."));
        }
        let mut db = self.lock()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        match at_ms {
            Some(at_ms) => tx.execute(
                "INSERT INTO asset_follows(loupist_id,asset_id,followed_at_ms)
                 SELECT ?1,asset_id,?3 FROM assets WHERE asset_id=?2
                 ON CONFLICT(loupist_id,asset_id) DO NOTHING",
                params![loupist_id, asset_id, at_ms],
            )?,
            None => tx.execute(
                "DELETE FROM asset_follows WHERE loupist_id=?1 AND asset_id=?2",
                params![loupist_id, asset_id],
            )?,
        };
        let row = by_id(&tx, loupist_id, asset_id)?;
        tx.commit()?;
        Ok(row)
    }

    /// What this Loupist follows, as the Map, World extraction and briefings read it.
    pub fn map_context(&self, loupist_id: &str) -> StoreResult<MapContext> {
        let assets = self.assets_list(loupist_id, true)?;
        let updated_at_ms = assets
            .iter()
            .filter_map(|asset| asset.followed_at_ms)
            .max()
            .unwrap_or_default();
        Ok(MapContext {
            watchlist: assets.iter().map(MapContextItem::from).collect(),
            updated_at_ms,
        })
    }
}

/// A name and listing labels projected for the Map's entity matcher.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct MapContextItem {
    pub asset_id: String,
    pub symbol: String,
    pub market: String,
    pub display_name: Option<String>,
}

impl From<&AssetRow> for MapContextItem {
    fn from(asset: &AssetRow) -> Self {
        let fields = asset.reference.as_ref().map(|reference| &reference.fields);
        Self {
            asset_id: asset.asset_id.clone(),
            symbol: fields
                .and_then(|fields| fields.ticker.clone())
                .unwrap_or_default(),
            market: fields
                .and_then(|fields| fields.exchange.clone())
                .unwrap_or_default(),
            display_name: Some(asset.name.clone()),
        }
    }
}

#[derive(Default)]
pub struct MapContext {
    pub watchlist: Vec<MapContextItem>,
    pub updated_at_ms: i64,
}

// Tests, the e2e fixture and the eval harness seed one Loupist's followed listings.
#[cfg(any(test, feature = "e2e"))]
impl SqliteStore {
    pub(crate) fn seed_followed_listing(
        &self,
        loupist_id: &str,
        ticker: &str,
        exchange: &str,
        name: Option<&str>,
    ) -> StoreResult<AssetRow> {
        self.asset_follow_name(
            loupist_id,
            name.unwrap_or(ticker),
            Some(AssetReferenceFields {
                ticker: Some(ticker.to_owned()),
                exchange: (!exchange.is_empty() && exchange != "UNKNOWN")
                    .then(|| exchange.to_owned()),
                ..Default::default()
            }),
            AssetReferenceOrigin::User,
            crate::commands::now_ms(),
        )
    }
}

#[cfg(test)]
mod tests;
