// Generated from Rust by ts-rs; do not edit. Regenerate with:
// LOUPIST_WRITE_CONTRACTS=1 cargo test --manifest-path apps/loupist/src-tauri/Cargo.toml --lib bridge_contract

import type { JsonValue } from "../external";

export type EntityMergeView = { nodeId: string, name: string, atMs: number };

export type EntityPeerView = { nodeId: string, name: string };

export type GraphNodeView = {
  userAliases?: Array<string>,
  userMerges?: Array<EntityMergeView>,
  keepApart?: Array<EntityPeerView>,
  id: string,
  name: string,
  aliases: Array<string>,
  description: string,
  kind: string,
  sourceRole: string,
  properties: { [key in string]: JsonValue },
};
