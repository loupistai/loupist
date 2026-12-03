// Generated from Rust by ts-rs; do not edit. Regenerate with:
// LOUPIST_WRITE_CONTRACTS=1 cargo test --manifest-path apps/loupist/src-tauri/Cargo.toml --lib bridge_contract

import type { AttentionItem, AttentionScope } from "../../commands/attention";
import type { HandoffResolution, TaskListItem } from "../../scheduled_tasks/types";

export type AttentionResolution = { item: AttentionItem, disposition: Disposition, atMs: number };

export type AttentionSnapshot = {
  epoch: string,
  revision: number,
  items: Array<AttentionItem>,
  unavailableScopes: Array<AttentionScope>,
  resolved: Array<AttentionResolution>,
  tasks: Array<TaskListItem>,
  handoffs: { [key in string]: Array<HandoffResolution> },
};

export type Disposition =
  | "answered"
  | "declined"
  | "expired"
  | "settled"
  | "replaced"
  | "declinedThisVisit"
  | "unknown";
