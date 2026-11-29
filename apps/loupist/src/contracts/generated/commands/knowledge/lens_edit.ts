// Generated from Rust by ts-rs; do not edit. Regenerate with:
// LOUPIST_WRITE_CONTRACTS=1 cargo test --manifest-path apps/loupist/src-tauri/Cargo.toml --lib bridge_contract

import type { BasisRef } from "../../knowledge/lens_page";

export type LensSectionEditRequest = {
  loupistId: string,
  recordId: string,
  sectionKey: string,
  markdown: string,
  /** The references the user keeps, each one the section cites; absent keeps all. */
  refs?: Array<BasisRef>,
  /** The page's `revisionId` the user edited; a later one refuses as a conflict. */
  revision: string,
};
