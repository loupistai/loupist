// Generated from Rust by ts-rs; do not edit. Regenerate with:
// LOUPIST_WRITE_CONTRACTS=1 cargo test --manifest-path apps/loupist/src-tauri/Cargo.toml --lib bridge_contract

import type { ChatArtifactSelection, ChatAttachmentInput, ChatDeepResearchRequest, ChatKnowledgePin } from "../commands/types";

export type BotInboxConnectivityRequest = { online: boolean };

export type BotInboxDraft = {
  plan_provider?: string,
  prompt: string,
  use_memory: boolean,
  update_memory: boolean,
  as_of?: string | null,
  model_profile_id: string,
  thinking_level: string,
  run_options: { [key in string]: string },
  mentioned_connection_ids?: Array<string>,
  attachments: Array<ChatAttachmentInput>,
  pins?: Array<ChatKnowledgePin>,
  selected_artifact?: ChatArtifactSelection | null,
  deepResearch?: ChatDeepResearchRequest | null,
};

export type BotInboxEditRequest = {
  loupist_id: string,
  client_uuid: string,
  revision: number,
  prompt: string,
};

export type BotInboxEntryRequest = { loupist_id: string, client_uuid: string };

export type BotInboxRequest = { loupist_id: string };

export type BotInboxSubmitRequest = {
  loupist_id: string,
  client_uuid: string,
  draft: BotInboxDraft,
};
