// Generated from Rust by ts-rs; do not edit. Regenerate with:
// LOUPIST_WRITE_CONTRACTS=1 cargo test --manifest-path apps/loupist/src-tauri/Cargo.toml --lib bridge_contract

import type { ChatArtifactSelection, ChatKnowledgePin } from "../commands/types";

export type BotInboxAttachment = { filename: string, media_type: string, size_bytes: number };

export type BotInboxChanged = { loupist_id: string, item: BotInboxItem };

export type BotInboxHold =
  | "offline"
  | "reply_stopped"
  | "reply_failed"
  | "interrupted"
  | "setup_failed"
  | "history_changed";

export type BotInboxItem = {
  client_uuid: string,
  seq: number,
  revision: number,
  state: BotInboxState,
  hold_reason: BotInboxHold | null,
  created_at_ms: number,
  run_id: string | null,
  user_message_id: string | null,
  answer_id: string | null,
  preview: BotInboxPreview | null,
};

export type BotInboxPreview = {
  prompt: string,
  attachments: Array<BotInboxAttachment>,
  as_of: string | null,
  use_memory: boolean,
  update_memory: boolean,
  model_profile_id: string,
  pins: Array<ChatKnowledgePin>,
  selected_artifact: ChatArtifactSelection | null,
};

export type BotInboxState =
  | "queued"
  | "claiming"
  | "held"
  | "admitted"
  | "completed"
  | "stopped"
  | "failed"
  | "interrupted"
  | "withdrawn";
