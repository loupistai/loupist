use rusqlite::Transaction;

use super::*;
use crate::{
    chat::surface::ChatSurface,
    commands::assets::wire::{
        AssetLookupCandidate, AssetReferenceFields, AssetReferenceOrigin, AssetRow,
    },
    domain::{LoupistTemplate, MapKind, SetupChange},
    store::user_context,
};

const MAX_ASSETS: usize = 10;
const MAX_FOCUS_CHARS: usize = 280;

/// One checked `loupist_setup` call, applied when the reply commits.
#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
pub(in crate::commands) struct StagedSetup {
    #[serde(default)]
    pub ack_ref: Option<String>,
    #[serde(default)]
    pub follow_bases: std::collections::BTreeMap<String, String>,
    #[serde(default)]
    pub focus_basis: Option<String>,
    pub follow: Vec<AssetRow>,
    pub unfollow: Vec<AssetRow>,
    pub focus: Option<String>,
    pub preset: Option<LoupistTemplate>,
    pub user_message_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    #[serde(default)]
    follow: Vec<FollowInput>,
    #[serde(default)]
    unfollow: Vec<UnfollowInput>,
    focus: Option<Value>,
    preset: Option<Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FollowInput {
    name: String,
    reference: Option<AssetReferenceFields>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UnfollowInput {
    asset: String,
}

/// Raw `kospi` / `kosdaq` / `konex` board ids become KP / KQ / KONEX.
/// A real exchange code and a non-alias venue name stay as the caller wrote them.
fn canonicalize_korean_follow(fields: &mut AssetReferenceFields) {
    let exchange_board = fields
        .exchange
        .as_deref()
        .and_then(crate::finance_data::openfigi::canonical_korean_board);
    let name_board = fields
        .exchange_name
        .as_deref()
        .and_then(crate::finance_data::openfigi::canonical_korean_board);
    if let Some((code, name)) = exchange_board {
        fields.exchange = Some(code.to_owned());
        if fields.exchange_name.is_none() || name_board.is_some() {
            fields.exchange_name = Some(name.to_owned());
        }
        return;
    }
    let Some((code, name)) = name_board else {
        return;
    };
    let exchange_missing = fields
        .exchange
        .as_deref()
        .is_none_or(|value| value.trim().is_empty());
    if exchange_missing {
        fields.exchange = Some(code.to_owned());
    }
    fields.exchange_name = Some(name.to_owned());
}

fn invalid(field: impl Into<String>, expected: &str) -> BrokerError {
    BrokerError::InvalidArguments {
        field: field.into(),
        expected: expected.into(),
    }
}

fn parse(
    params: Value,
    current: &[AssetRow],
    candidates: &BTreeMap<String, AssetLookupCandidate>,
) -> Result<StagedSetup, BrokerError> {
    let request: Input = serde_json::from_value(params)
        .map_err(|_| invalid("loupist_setup", "Use follow, unfollow, focus or preset."))?;
    if request.follow.len() > MAX_ASSETS || request.unfollow.len() > MAX_ASSETS {
        return Err(invalid("assets", "Use at most 10 assets per list."));
    }
    let mut planned = current.to_vec();
    let mut follow = Vec::new();
    for requested in request.follow {
        let candidate = requested
            .reference
            .as_ref()
            .and_then(|reference| candidates.get(reference.figi.as_ref()?));
        let (name, fields, origin) = if let Some(candidate) = candidate {
            (
                candidate.name.as_str(),
                Some(AssetReferenceFields {
                    figi: Some(candidate.figi.clone()),
                    ticker: candidate.ticker.clone(),
                    exchange: candidate.exchange.clone(),
                    exchange_name: candidate.exchange_name.clone(),
                    security_type: candidate.security_type.clone(),
                }),
                AssetReferenceOrigin::Openfigi,
            )
        } else {
            let mut fields = requested.reference;
            if let Some(fields) = fields.as_mut() {
                canonicalize_korean_follow(fields);
            }
            (requested.name.as_str(), fields, AssetReferenceOrigin::Agent)
        };
        let mut asset =
            user_context::plan_follow(&planned, name, fields, origin, crate::commands::now_ms())
                .map_err(store_error)?;
        if candidate.is_some() {
            asset.remember_name(&requested.name);
        }
        if follow
            .iter()
            .any(|row: &AssetRow| row.asset_id == asset.asset_id)
        {
            return Err(invalid("follow", "List each asset once."));
        }
        if !planned.iter().any(|row| row.asset_id == asset.asset_id) {
            planned.push(asset.clone());
        }
        follow.push(asset);
    }
    let current = current
        .iter()
        .filter(|row| row.followed_at_ms.is_some())
        .cloned()
        .collect::<Vec<_>>();
    let mut unfollow = Vec::new();
    for requested in request.unfollow {
        user_context::text(&requested.asset, 256).map_err(store_error)?;
        match user_context::matching(&current, &requested.asset).as_slice() {
            [] => {}
            [row] => {
                if follow.iter().any(|asset| asset.asset_id == row.asset_id) {
                    return Err(invalid("unfollow", "This call also follows the asset."));
                }
                if !unfollow
                    .iter()
                    .any(|asset: &AssetRow| asset.asset_id == row.asset_id)
                {
                    unfollow.push((*row).clone());
                }
            }
            candidates => {
                return Err(invalid(
                    "unfollow",
                    &format!("Several assets match: {}", json!(candidates)),
                ))
            }
        }
    }
    let focus = match request.focus {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => {
            let text = text.trim();
            if text.is_empty() || text.chars().count() > MAX_FOCUS_CHARS || text.contains('\0') {
                return Err(invalid("focus", "1–280 characters"));
            }
            Some(text.to_owned())
        }
        Some(_) => return Err(invalid("focus", "1–280 characters")),
    };
    let preset =
        match request.preset {
            None | Some(Value::Null) => None,
            Some(value) => Some(value.as_str().and_then(LoupistTemplate::parse).ok_or_else(
                || {
                    let ids = LoupistTemplate::ALL.map(LoupistTemplate::as_str).join(", ");
                    invalid("preset", &format!("one of {ids}"))
                },
            )?),
        };
    if follow.is_empty() && unfollow.is_empty() && focus.is_none() && preset.is_none() {
        return Err(invalid(
            "loupist_setup",
            "at least one of follow, unfollow, focus or preset",
        ));
    }
    Ok(StagedSetup {
        follow,
        unfollow,
        focus,
        preset,
        ..Default::default()
    })
}

impl AppToolExecutor {
    pub(super) async fn stage_loupist_setup(
        &self,
        policy: &ToolPolicy,
        params: Value,
        delivery_id: &str,
    ) -> Result<Value, BrokerError> {
        if !self
            .capture
            .surface
            .as_ref()
            .is_some_and(ChatSurface::interactive)
        {
            return Err(BrokerError::Execution(format!(
                "loupist_setup is unavailable in a {} turn: only the user, in the Bot or a research session, sets up this Loupist",
                self.capture.surface.as_ref().map_or("host", ChatSurface::name)
            )));
        }
        if !policy.use_memory {
            return Err(BrokerError::MemoryDisabled);
        }
        if !policy.propose_memory_updates {
            return Err(BrokerError::ProposalDisabled);
        }
        // Follow and unfollow act on this Loupist's own list.
        let candidates = self.capture.listing_candidates.lock().await.clone();
        let mut staged = {
            let mut db = self.state.store.lock().map_err(store_error)?;
            let tx = db.transaction().map_err(|e| store_error(e.into()))?;
            let rows = user_context::rows(&tx, &self.loupist_id).map_err(store_error)?;
            let mut plan = parse(params, &rows, &candidates)?;
            for row in plan.follow.iter().chain(&plan.unfollow) {
                plan.follow_bases.insert(
                    row.asset_id.clone(),
                    user_context::follow_basis(&tx, "main", &self.loupist_id, &row.asset_id)
                        .map_err(store_error)?,
                );
            }
            plan
        };
        if staged.focus.is_some() || staged.preset.is_some() {
            let profile = self
                .state
                .store
                .get_loupist(&self.loupist_id)
                .map_err(store_error)?
                .ok_or_else(|| BrokerError::Execution("Loupist unavailable".into()))?;
            staged.focus_basis = Some(crate::util::sha256(profile.focus.as_bytes()));
        }
        staged.ack_ref = Some(delivery_id.to_owned());
        staged.user_message_id = self.capture.principle_user_message_id.clone();
        let result = json!({
            "status": "staged",
            "durable": false,
            "follow": staged.follow,
            "unfollow": staged.unfollow,
            "focus": staged.focus,
            "preset": staged.preset.map(LoupistTemplate::as_str),
            "notice": "Applies when this reply finishes. Tell the user in plain words what this Loupist now follows and researches; never send them to settings.",
        });
        self.capture
            .stage(delivery_id, |pending| pending.setup = Some(staged))
            .await;
        Ok(result)
    }
}

pub(crate) fn commit_watch_item(
    tx: &Transaction<'_>,
    schema: &str,
    owner: &str,
    asset: &AssetRow,
    follow: bool,
    at_ms: i64,
) -> crate::store::StoreResult<Option<SetupChange>> {
    if follow {
        let Some(saved) = user_context::apply_follow_in(tx, schema, owner, asset, at_ms)? else {
            return Ok(None);
        };
        let item = user_context::MapContextItem::from(&saved);
        Ok(Some(SetupChange::Followed {
            symbol: label(&item, &saved.name),
            market: (!item.market.is_empty()).then_some(item.market),
            name: Some(saved.name),
        }))
    } else if user_context::unfollow_in(tx, schema, owner, asset)? {
        let item = user_context::MapContextItem::from(asset);
        Ok(Some(SetupChange::Unfollowed {
            symbol: label(&item, &asset.name),
            market: (!item.market.is_empty()).then_some(item.market),
        }))
    } else {
        Err(crate::store::StoreError::Conflict(
            "The follow changed during this reply",
        ))
    }
}

pub(in crate::commands) fn watchlist_label(asset: &AssetRow) -> String {
    label(&user_context::MapContextItem::from(asset), &asset.name)
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect::<String>()
        .trim()
        .to_owned()
}

fn label(item: &user_context::MapContextItem, name: &str) -> String {
    let text = if item.symbol.is_empty() {
        name
    } else {
        &item.symbol
    };
    text.chars().take(64).collect()
}

/// Focus and preset kinds, inside the reply's transaction. The profile and the
/// World settings take the same focus in one write so they cannot drift; the
/// focus files no Lens page. The caller resyncs the folder registration after
/// commit. A preset's default focus fills only an empty focus.
pub(crate) fn commit_turn(
    tx: &Transaction<'_>,
    loupist_id: &str,
    chat_id: &str,
    at_ms: i64,
    setup: &StagedSetup,
) -> Result<(Vec<SetupChange>, Vec<MapKind>), crate::store::StoreError> {
    let knowledge = |error: crate::knowledge::KnowledgeError| {
        use crate::{knowledge::KnowledgeError, store::StoreError};
        match error {
            KnowledgeError::Sqlite(e) => StoreError::Sqlite(e),
            KnowledgeError::Json(e) => StoreError::Json(e),
            KnowledgeError::PrivateStorage(e) => StoreError::PrivateStorage(e),
            KnowledgeError::LockPoisoned => StoreError::LockPoisoned,
            KnowledgeError::Io(_) => StoreError::SaveTransactionFailed,
            other => StoreError::Invalid(other.to_string()),
        }
    };
    let mut changes = Vec::new();
    let mut skipped = Vec::new();
    let current = crate::store::loupist_profile_in(tx, loupist_id)?.focus;
    let focus = match (
        &setup.focus,
        setup.preset.and_then(LoupistTemplate::default_focus),
    ) {
        (Some(focus), _) => Some(focus.as_str()),
        (None, Some(default))
            if current.trim().is_empty()
                && setup.focus_basis.as_deref()
                    == Some(crate::util::sha256(current.as_bytes()).as_str()) =>
        {
            Some(default)
        }
        _ => None,
    };
    if let Some(focus) = focus {
        let mut settings = crate::knowledge::load_settings(tx, loupist_id).map_err(knowledge)?;
        if current != focus || settings.research_focus != focus {
            crate::store::update_loupist_fields_in(tx, loupist_id, at_ms, |profile| {
                profile.focus = focus.to_owned();
            })?;
            settings.research_focus = focus.to_owned();
            crate::knowledge::store_settings(tx, loupist_id, &settings).map_err(knowledge)?;
            changes.push(SetupChange::Focus {
                focus: focus.to_owned(),
            });
        }
    }
    if let Some(preset) = setup.preset {
        let message = setup.user_message_id.as_deref().unwrap_or_default();
        let origin = (!message.is_empty()).then_some((chat_id, message));
        match crate::knowledge::apply_preset(tx, loupist_id, preset.as_str(), origin, at_ms) {
            Ok(Some(change)) => changes.push(SetupChange::Tracks {
                kinds: crate::knowledge::added_labels(&change)
                    .into_iter()
                    .map(|kind| MapKind {
                        name: kind.name,
                        label: kind.labels.en,
                        label_ko: kind.labels.ko,
                    })
                    .collect(),
            }),
            Ok(None) => {}
            Err(crate::knowledge::KnowledgeError::Invalid(_)) => {
                let (types, relations) =
                    crate::knowledge::missing_preset_kinds(tx, loupist_id, preset.as_str())
                        .map_err(knowledge)?;
                let types = types.into_iter().map(|item| (item.name, item.labels));
                let relations = relations.into_iter().map(|item| (item.name, item.labels));
                skipped.extend(types.chain(relations).map(|(name, labels)| MapKind {
                    name,
                    label: labels.en,
                    label_ko: labels.ko,
                }));
            }
            Err(error) => return Err(knowledge(error)),
        }
    }
    Ok((changes, skipped))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn staged(
        reference: Value,
        candidates: &BTreeMap<String, AssetLookupCandidate>,
    ) -> StagedSetup {
        parse(
            json!({"follow":[{"name":"동진쎄미켐","reference":reference}]}),
            &[],
            candidates,
        )
        .unwrap()
    }

    fn reference(staged: &StagedSetup) -> &crate::commands::assets::wire::AssetReference {
        staged.follow[0].reference.as_ref().unwrap()
    }

    #[test]
    fn a_matching_openfigi_figi_is_kept_when_the_request_says_kosdaq() {
        let candidate = AssetLookupCandidate {
            figi: "BBG000BCQZS4".into(),
            name: "Samsung Electronics".into(),
            ticker: Some("005930".into()),
            exchange: Some("KS".into()),
            exchange_name: Some("South Korea".into()),
            security_type: Some("Common Stock".into()),
            market_sector: None,
        };
        let candidates = BTreeMap::from([(candidate.figi.clone(), candidate)]);
        let staged = staged(
            json!({"figi":"BBG000BCQZS4","ticker":"005930","exchange":"kosdaq"}),
            &candidates,
        );
        let stored = reference(&staged);
        assert_eq!(stored.origin, AssetReferenceOrigin::Openfigi);
        assert_eq!(stored.fields.figi.as_deref(), Some("BBG000BCQZS4"));
        assert_eq!(stored.fields.exchange.as_deref(), Some("KS"));
        assert_eq!(stored.fields.exchange_name.as_deref(), Some("South Korea"));
        assert_eq!(staged.follow[0].name, "Samsung Electronics");
    }

    #[test]
    fn a_raw_korean_board_follow_stores_the_canonical_code_and_venue() {
        let kosdaq = staged(
            json!({"ticker":"005290","exchange":"kosdaq"}),
            &BTreeMap::new(),
        );
        let stored = reference(&kosdaq);
        assert_eq!(stored.origin, AssetReferenceOrigin::Agent);
        assert_eq!(stored.fields.figi, None);
        assert_eq!(stored.fields.ticker.as_deref(), Some("005290"));
        assert_eq!(stored.fields.exchange.as_deref(), Some("KQ"));
        assert_eq!(stored.fields.exchange_name.as_deref(), Some("KOSDAQ SE"));

        let kospi = staged(json!({"exchange":"kospi"}), &BTreeMap::new());
        let kospi = reference(&kospi);
        assert_eq!(kospi.fields.exchange.as_deref(), Some("KP"));
        assert_eq!(
            kospi.fields.exchange_name.as_deref(),
            Some("Korea KOSPI SE")
        );

        let konex = staged(json!({"exchange":"konex"}), &BTreeMap::new());
        let konex = reference(&konex);
        assert_eq!(konex.fields.exchange.as_deref(), Some("KONEX"));
        assert_eq!(konex.fields.exchange_name.as_deref(), Some("KONEX"));
    }

    #[test]
    fn a_canonical_kosdaq_follow_reuses_the_stored_board() {
        use crate::commands::assets::wire::AssetReference;

        let stored = |asset_id: &str, ticker: &str, exchange: &str| AssetRow {
            asset_id: asset_id.into(),
            name: "동진쎄미켐".into(),
            reference: Some(AssetReference {
                aliases: Vec::new(),
                fields: AssetReferenceFields {
                    ticker: Some(ticker.into()),
                    exchange: Some(exchange.into()),
                    ..Default::default()
                },
                origin: AssetReferenceOrigin::User,
            }),
            followed_at_ms: Some(1),
            created_at_ms: 1,
        };
        let follow = |current: &[AssetRow], ticker: &str, exchange: &str| {
            parse(
                json!({"follow":[{"name":"동진쎄미켐","reference":{"ticker":ticker,"exchange":exchange}}]}),
                current,
                &BTreeMap::new(),
            )
            .unwrap()
        };
        let kosdaq = stored("ast_dongjin", "005290", "kosdaq");
        let staged = follow(std::slice::from_ref(&kosdaq), "005290", "kosdaq");
        assert_eq!(staged.follow.len(), 1);
        assert_eq!(staged.follow[0].asset_id, kosdaq.asset_id);
        let fields = &staged.follow[0].reference.as_ref().unwrap().fields;
        assert_eq!(fields.exchange.as_deref(), Some("kosdaq"));
        assert_eq!(fields.exchange_name.as_deref(), Some("KOSDAQ SE"));

        let canonical = stored("ast_kq", "005290", "KQ");
        let staged = follow(std::slice::from_ref(&canonical), "005290", "kosdaq");
        assert_eq!(staged.follow[0].asset_id, canonical.asset_id);

        let konex = stored("ast_ke", "331920", "KE");
        let staged = follow(std::slice::from_ref(&konex), "331920", "konex");
        assert_eq!(staged.follow[0].asset_id, konex.asset_id);

        let other = follow(std::slice::from_ref(&kosdaq), "058470", "kosdaq");
        assert_ne!(other.follow[0].asset_id, kosdaq.asset_id);
        let ks = stored("ast_ks", "005930", "KS");
        let staged = follow(std::slice::from_ref(&ks), "005930", "kosdaq");
        assert_ne!(staged.follow[0].asset_id, ks.asset_id);
    }

    #[test]
    fn an_unmatched_figi_is_kept_while_kosdaq_is_normalized() {
        let followed = staged(
            json!({"figi":"BBG999","ticker":"005290","exchange":"kosdaq"}),
            &BTreeMap::new(),
        );
        let stored = reference(&followed);
        assert_eq!(stored.origin, AssetReferenceOrigin::Agent);
        assert_eq!(stored.fields.figi.as_deref(), Some("BBG999"));
        assert_eq!(stored.fields.exchange.as_deref(), Some("KQ"));
        assert_eq!(stored.fields.exchange_name.as_deref(), Some("KOSDAQ SE"));
    }
}
