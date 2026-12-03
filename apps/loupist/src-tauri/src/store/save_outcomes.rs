//! An immutable receipt sidecar survives a Store 15 Chat JSON round trip.
use super::{StoreError, StoreResult};
use crate::{
    commands::types::{ChatThreadDto, SaveItemOutcome, SaveItemStatus},
    domain::{ChatMessage, ChatRole, ChatSession, DiscardedMemoryKind},
};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

const PREFIX: &str = "save-outcomes/v1/";
const MAX_ITEMS: usize = 128;
const MAX_ENCODED: usize = 128 * 1024;

fn token(domain: &str, parts: &[&str]) -> String {
    let mut digest = Sha256::new();
    for part in std::iter::once(PREFIX)
        .chain(std::iter::once(domain))
        .chain(parts.iter().copied())
    {
        digest.update((part.len() as u64).to_be_bytes());
        digest.update(part.as_bytes());
    }
    hex::encode(digest.finalize())
}

fn owner_scope(owner: &str) -> String {
    format!("{PREFIX}{}/", token("owner", &[owner]))
}

fn chat_scope(owner: &str, thread: &str) -> String {
    format!(
        "{}{}/",
        owner_scope(owner),
        token("thread", &[owner, thread])
    )
}

fn reply_key(owner: &str, thread: &str, reply: &str) -> String {
    format!(
        "{}{}",
        chat_scope(owner, thread),
        token("reply", &[owner, thread, reply])
    )
}

fn binding(chat: &ChatSession, reply: &ChatMessage) -> String {
    let prefix = chat.messages.iter().take_while(|m| m.id != reply.id);
    let branch = token(
        "branch",
        &prefix.clone().map(|m| m.id.as_str()).collect::<Vec<_>>(),
    );
    let user = prefix
        .filter(|m| m.role == ChatRole::User && !m.steer)
        .last();
    token(
        "binding",
        &[
            &chat.loupist_id,
            &chat.id,
            &chat.pi_session_id,
            &branch,
            user.map_or("", |m| m.id.as_str()),
            user.map_or("", |m| m.content.as_str()),
            &reply.id,
            &reply.created_at_ms.to_string(),
            &reply.content,
        ],
    )
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Receipt {
    owner: String,
    thread: String,
    reply: String,
    binding: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    catalog: Option<String>,
    items: Vec<SaveItemOutcome>,
}

fn valid(items: &[SaveItemOutcome]) -> bool {
    let mut ids = HashSet::new();
    items.len() <= MAX_ITEMS
        && items.iter().all(|item| {
            !item.item_ref.is_empty()
                && item.item_ref.len() <= 512
                && ids.insert((&item.item_ref, item.ordinal))
                && item.title.chars().count() <= 160
                && item.target.as_ref().is_none_or(|s| s.len() <= 512)
                && item.revision.as_ref().is_none_or(|s| s.len() <= 512)
                && item.outcome != SaveItemStatus::OverwrittenSince
        })
}

pub(crate) fn write_item_outcomes(
    tx: &Transaction<'_>,
    chat: &ChatSession,
    message_id: &str,
    items: &[SaveItemOutcome],
    environment: &str,
) -> StoreResult<()> {
    if items.is_empty() {
        return Ok(());
    }
    let reply = chat
        .messages
        .iter()
        .find(|m| m.id == message_id && m.role == ChatRole::Assistant)
        .ok_or(StoreError::Conflict("Memory receipt reply changed"))?;
    if !valid(items) {
        return Err(StoreError::Invalid("invalid Memory save outcomes".into()));
    }
    let record = Receipt {
        owner: chat.loupist_id.clone(),
        thread: chat.id.clone(),
        reply: reply.id.clone(),
        binding: binding(chat, reply),
        catalog: items
            .iter()
            .any(|i| i.kind == DiscardedMemoryKind::Watchlist)
            .then(|| token("catalog", &[environment])),
        items: items.to_vec(),
    };
    let json = serde_json::to_string(&record)?;
    if json.len() > MAX_ENCODED {
        return Err(StoreError::Invalid("Memory save outcomes too large".into()));
    }
    tx.execute(
        "INSERT INTO main.app_settings(id,data_json) VALUES (?1,?2)",
        params![
            reply_key(&record.owner, &record.thread, &record.reply),
            json
        ],
    )?;
    Ok(())
}

pub(crate) fn project(
    tx: &Transaction<'_>,
    chat: &ChatSession,
    dto: &mut ChatThreadDto,
    environment: &str,
) -> StoreResult<Vec<(usize, usize)>> {
    let mut watchlist = Vec::new();
    let mut query = tx.prepare("SELECT id, CAST(data_json AS BLOB) FROM main.app_settings WHERE id GLOB ?1 AND length(CAST(data_json AS BLOB)) <= ?2")?;
    let mut rows = query.query(params![
        format!("{}*", chat_scope(&chat.loupist_id, &chat.id)),
        MAX_ENCODED as i64
    ])?;
    let mut indices = None;
    while let Some(row) = rows.next()? {
        let value: Vec<u8> = row.get(1)?;
        let Ok(receipt) = serde_json::from_slice::<Receipt>(&value) else {
            continue;
        };
        if receipt.owner != chat.loupist_id
            || receipt.thread != chat.id
            || !valid(&receipt.items)
            || row.get::<_, String>(0)?
                != reply_key(&receipt.owner, &receipt.thread, &receipt.reply)
        {
            continue;
        }
        let by_id = indices.get_or_insert_with(|| {
            chat.messages
                .iter()
                .enumerate()
                .filter(|(_, m)| m.role == ChatRole::Assistant)
                .map(|(i, m)| (m.id.as_str(), i))
                .collect::<HashMap<_, _>>()
        });
        let Some(&index) = by_id.get(receipt.reply.as_str()) else {
            continue;
        };
        if binding(chat, &chat.messages[index]) != receipt.binding {
            continue;
        }
        let mut items = receipt.items;
        for (ordinal, item) in items.iter_mut().enumerate() {
            if item.kind == DiscardedMemoryKind::Watchlist
                && item.outcome == SaveItemStatus::Applied
                && receipt.catalog.as_deref() == Some(&token("catalog", &[environment]))
            {
                watchlist.push((index, ordinal));
            }
            if overwritten(tx, &chat.loupist_id, &chat.id, item)? {
                item.outcome = SaveItemStatus::OverwrittenSince;
            }
        }
        dto.messages[index].item_outcomes = Some(items);
    }
    Ok(watchlist)
}

/// The catalog read comes after the committed folder receipt was observed.
/// An imported receipt from another host cannot establish a catalog edit.
pub(crate) fn project_watchlist(
    store: &super::SqliteStore,
    owner: &str,
    dto: &mut ChatThreadDto,
    items: &[(usize, usize)],
) -> StoreResult<()> {
    if items.is_empty() {
        return Ok(());
    }
    let mut db = store.lock()?;
    let tx = db.transaction()?;
    for &(message, ordinal) in items {
        let Some(item) = dto.messages[message]
            .item_outcomes
            .as_mut()
            .and_then(|rows| rows.get_mut(ordinal))
        else {
            continue;
        };
        if let (Some(asset), Some(revision)) = (&item.target, &item.revision) {
            if super::user_context::follow_basis(&tx, "main", owner, asset)? != *revision {
                item.outcome = SaveItemStatus::OverwrittenSince;
            }
        }
    }
    Ok(())
}

fn overwritten(
    tx: &Connection,
    owner: &str,
    thread: &str,
    item: &SaveItemOutcome,
) -> StoreResult<bool> {
    if item.outcome != SaveItemStatus::Applied {
        return Ok(false);
    }
    let (Some(record), Some(revision)) = (&item.target, &item.revision) else {
        return Ok(false);
    };
    use DiscardedMemoryKind as Kind;
    match item.kind {
        Kind::Note if record == revision => {
            let head: Option<String> = tx.query_row(
                "SELECT research_id FROM knowledge_research_records WHERE loupist_id=?1 AND origin_chat_id=?2
                 AND json_type(body_json,'$.workingNote')='object' ORDER BY rowid DESC LIMIT 1",
                params![owner,thread], |r|r.get(0)).optional()?;
            return Ok(head.is_some_and(|current| current != *record));
        }
        Kind::ResearchFocus if record == owner => {
            let focus = super::loupist_profile_in(tx, owner)?.focus;
            return Ok(crate::util::sha256(focus.as_bytes()) != *revision);
        }
        Kind::PriceRead => {
            let generation: Option<String> = tx.query_row(
                "SELECT generation FROM knowledge_saved_price_reads WHERE loupist_id=?1 AND asset_id=?2",
                params![owner,record],|r|r.get(0)).optional()?;
            return Ok(generation.is_some_and(|g| g != *revision));
        }
        Kind::Thesis => {
            let head: Option<i64> = tx.query_row(
                "SELECT revision FROM knowledge_asset_pages WHERE loupist_id=?1 AND asset_id=?2",
                params![owner,record],|r|r.get(0)).optional()?;
            return Ok(head
                .zip(revision.parse::<i64>().ok())
                .is_some_and(|(current, previous)| current > previous));
        }
        Kind::Source | Kind::Principle | Kind::LensSection | Kind::LensPage | Kind::Method => {}
        _ => return Ok(false),
    }
    let newer = tx.query_row("SELECT h.revision_id != known.revision_id
        FROM knowledge_record_heads h JOIN knowledge_records owned ON owned.record_id=h.record_id
        JOIN knowledge_record_revisions known ON known.record_id=h.record_id AND known.revision_id=?3
        WHERE owned.owner_loupist_id=?1 AND h.record_id=?2",params![owner,record,revision],|r|r.get(0)).optional()?;
    Ok(newer.unwrap_or(false))
}

pub(crate) fn forget_thread(tx: &Connection, owner: &str, thread: &str) -> StoreResult<()> {
    tx.execute(
        "DELETE FROM main.app_settings WHERE id GLOB ?1",
        [format!("{}*", chat_scope(owner, thread))],
    )?;
    Ok(())
}

pub(crate) fn forget_owner(tx: &Connection, owner: &str) -> StoreResult<()> {
    tx.execute(
        "DELETE FROM main.app_settings WHERE id GLOB ?1",
        [format!("{}*", owner_scope(owner))],
    )?;
    Ok(())
}

pub(crate) fn keep_replies(tx: &Connection, table: &str, chat: &ChatSession) -> StoreResult<()> {
    let scoped = match table {
        "main.chat_sessions" => "main.app_settings",
        "asset_folder.chat_sessions" => "asset_folder.app_settings",
        _ => return Err(StoreError::Conflict("unknown Chat store")),
    };
    let mut q = tx.prepare(&format!("SELECT id FROM {scoped} WHERE id GLOB ?1"))?;
    let keys = q
        .query_map(
            [format!("{}*", chat_scope(&chat.loupist_id, &chat.id))],
            |r| r.get::<_, String>(0),
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if keys.is_empty() {
        return Ok(());
    }
    let kept = chat
        .messages
        .iter()
        .chain(chat.versions.iter().flat_map(|v| &v.messages))
        .filter(|m| m.role == ChatRole::Assistant)
        .map(|m| reply_key(&chat.loupist_id, &chat.id, &m.id))
        .collect::<HashSet<_>>();
    for key in keys {
        if !kept.contains(&key) {
            tx.execute(&format!("DELETE FROM {scoped} WHERE id=?1"), [key])?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::types::chat_dto;
    use crate::knowledge::principles::{principle_save, PrincipleInput};
    use crate::store::SqliteStore;
    use crate::test_fixtures::{chat_message, chat_session, loupist_profile};

    fn input(text: &str) -> PrincipleInput {
        PrincipleInput {
            statement: text.into(),
            kind: None,
            title: None,
            why: None,
            example: None,
            origin: "settings".into(),
            origin_chat_id: None,
            origin_message_id: None,
        }
    }

    #[test]
    fn save_outcomes_follow_one_reply_and_only_a_proven_newer_revision() {
        let store = SqliteStore::open_in_memory().unwrap();
        store.create_loupist(&loupist_profile("owner")).unwrap();
        let mut chat = chat_session("thread", "owner");
        chat.messages = vec![
            chat_message("request", ChatRole::User, "Keep the capacity principle."),
            chat_message("reply", ChatRole::Assistant, "Saved."),
        ];
        store.create_chat(&chat).unwrap();
        let mut db = store.lock_loupist("owner").unwrap();
        let tx = db.transaction().unwrap();
        let principle = principle_save(
            &tx,
            "owner",
            None,
            None,
            input("Check the capacity estimate."),
            5,
        )
        .unwrap();
        let item = SaveItemOutcome {
            item_ref: "save-original".into(),
            ordinal: 0,
            kind: DiscardedMemoryKind::Principle,
            title: "Capacity".into(),
            outcome: SaveItemStatus::Applied,
            target: Some(principle.record_id.clone()),
            revision: Some(principle.revision_id.clone()),
        };
        let project_for = |c: &ChatSession| {
            let mut dto = chat_dto(c).unwrap();
            project(&tx, c, &mut dto, "host-a").unwrap();
            dto.messages[1].item_outcomes.clone()
        };
        assert!(project_for(&chat).is_none());
        write_item_outcomes(&tx, &chat, "reply", std::slice::from_ref(&item), "host-a").unwrap();
        assert_eq!(project_for(&chat), Some(vec![item.clone()]));
        let mut peer = chat.clone();
        peer.id = "other-thread".into();
        assert!(project_for(&peer).is_none());
        let mut altered = chat.clone();
        altered.messages[1].content = "Another answer.".into();
        assert!(project_for(&altered).is_none());
        let mut other_user = chat.clone();
        other_user.messages[0].content = "A different request.".into();
        assert!(project_for(&other_user).is_none());
        let mut renamed = chat.clone();
        renamed.title = "Renamed".into();
        renamed
            .messages
            .push(chat_message("next", ChatRole::User, "What changed?"));
        assert_eq!(project_for(&renamed), Some(vec![item.clone()]));
        let mut unknown = item.clone();
        unknown.revision = Some("rev_absent".into());
        assert!(!overwritten(&tx, "owner", &chat.id, &unknown).unwrap());
        principle_save(
            &tx,
            "owner",
            Some(&principle.record_id),
            Some(&principle.revision_id),
            input("Compare two capacity estimates."),
            10,
        )
        .unwrap();
        assert_eq!(
            project_for(&chat).unwrap()[0].outcome,
            SaveItemStatus::OverwrittenSince
        );
        assert_eq!(
            serde_json::to_value(&chat).unwrap()["messages"][1].get("itemOutcomes"),
            None
        );
        forget_thread(&tx, "owner", "thread").unwrap();
        assert!(project_for(&chat).is_none());
    }

    #[test]
    fn watchlist_receipt_tracks_an_unfollow_only_on_the_originating_catalog() {
        use crate::commands::assets::wire::AssetReferenceOrigin;
        let store = SqliteStore::open_in_memory().unwrap();
        store.create_loupist(&loupist_profile("owner")).unwrap();
        let row = store
            .asset_follow_name("owner", "Example Co", None, AssetReferenceOrigin::User, 1)
            .unwrap();
        let revision = super::super::user_context::follow_basis(
            &store.lock().unwrap(),
            "main",
            "owner",
            &row.asset_id,
        )
        .unwrap();
        let mut chat = chat_session("watch", "owner");
        chat.messages = vec![
            chat_message("user", ChatRole::User, "Follow Example Co"),
            chat_message("reply", ChatRole::Assistant, "Following."),
        ];
        store.create_chat(&chat).unwrap();
        let saved = SaveItemOutcome {
            item_ref: "follow-original".into(),
            ordinal: 0,
            kind: DiscardedMemoryKind::Watchlist,
            title: "Example Co".into(),
            outcome: SaveItemStatus::Applied,
            target: Some(row.asset_id.clone()),
            revision: Some(revision),
        };
        {
            let mut db = store.lock().unwrap();
            let tx = db.transaction().unwrap();
            write_item_outcomes(&tx, &chat, "reply", &[saved], "catalog-a").unwrap();
            tx.commit().unwrap();
        }
        let projected = |environment| {
            let mut dto = chat_dto(&chat).unwrap();
            let watch = {
                let mut db = store.lock().unwrap();
                let tx = db.transaction().unwrap();
                project(&tx, &chat, &mut dto, environment).unwrap()
            };
            project_watchlist(&store, "owner", &mut dto, &watch).unwrap();
            dto.messages[1].item_outcomes.as_ref().unwrap()[0].outcome
        };
        assert_eq!(projected("catalog-a"), SaveItemStatus::Applied);
        store
            .set_asset_followed("owner", &row.asset_id, None)
            .unwrap();
        assert_eq!(projected("catalog-a"), SaveItemStatus::OverwrittenSince);
        assert_eq!(projected("independent-copy"), SaveItemStatus::Applied);
        store
            .set_asset_followed("owner", &row.asset_id, Some(1))
            .unwrap();
        assert_eq!(projected("catalog-a"), SaveItemStatus::OverwrittenSince);
    }
}
