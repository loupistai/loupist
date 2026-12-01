// Generated from Rust by ts-rs; do not edit. Regenerate with:
// LOUPIST_WRITE_CONTRACTS=1 cargo test --manifest-path apps/loupist/src-tauri/Cargo.toml --lib bridge_contract

import type { BriefingContext } from "../briefings";
import type { MessageUndo } from "../knowledge/lens";
import type { BriefingEdition, RunStatus, Schedule, SkippedTool, Task, TaskKind } from "../scheduled_tasks/types";

export type BriefingSettings = { enabled: boolean, schedule: Schedule, task: Task | null };

export type BriefingSettingsRequest = {
  loupistId: string,
  enabled: boolean,
  schedule?: Schedule | null,
  edition?: BriefingEdition,
};

export type BriefingsLoupistRequest = { loupistId: string, edition?: BriefingEdition };

export type InboxItem = {
  briefingContext: BriefingContext | null,
  error: string | null,
  runId: string,
  taskId: string,
  kind: TaskKind,
  title: string,
  status: RunStatus,
  summary: string,
  startedAtMs: number,
  finishedAtMs: number | null,
  readAtMs: number | null,
  threadId: string | null,
  messageId: string | null,
  skippedTools: Array<SkippedTool>,
  undo?: MessageUndo,
};

export type InboxPage = { items: Array<InboxItem>, nextCursor: string | null };

export type InboxRequest = { loupistId: string, cursor?: string | null, limit: number };

export type InboxRunRequest = { loupistId: string, runId: string };

export type ReadRequest = { loupistId: string, runIds: Array<string> };

export type UnreadCount = { loupistId: string, count: number };
