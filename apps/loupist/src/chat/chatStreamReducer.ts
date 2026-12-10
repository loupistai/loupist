import i18n from "@/i18n";
import type { UIMessageChunk } from "ai";
import type { TaskScheduleReceipt } from "../contracts/scheduled";
import type { ChatArtifactRef, ChatMessage, ChatProgressItem, ChatStreamEvent } from "../types";
import { RUNTIME_STOP_MARKER, type LoupistChatData, type LoupistChatMetadata } from "./aiMessageProjection";
import { applyChatProgressPatch, applyChatProgressSnapshot, pruneSettledCommentary, type ChatProgressStreamState } from "./chatProgressState";

const t = i18n.getFixedT(null, "chat");

type Chunk = UIMessageChunk<LoupistChatMetadata, LoupistChatData>;

/** The fourteen locals that used to live inside `ReadableStream.start`. */
export type ChatStreamState = {
  responseId: string;
  textId: string;
  started: boolean;
  finished: boolean;
  hasText: boolean;
  textStarted: boolean;
  progressState: ChatProgressStreamState | undefined;
  answerLength: number;
  draft: ChatMessage["draft"];
  answerKey: string | undefined;
  publishedCommentary: ReadonlySet<string>;
  settledCommentary: ReadonlySet<string>;
  scheduleActions: ReadonlyMap<string, Pick<TaskScheduleReceipt, "revision" | "action">>;
};

export type ChatStreamEffect =
  | { type: "admit" }
  | { type: "title"; title: string }
  | { type: "artifact"; artifact: ChatArtifactRef }
  | { type: "saving" }
  | { type: "abort_if_aborted" }
  | { type: "close" };

export type ChatStreamReduction = {
  state: ChatStreamState;
  chunks: Chunk[];
  effects: ChatStreamEffect[];
};

export type ChatStreamReduceOptions = {
  runId: string;
  endOnReset: boolean;
  publishArtifacts: boolean;
  now?: () => string;
};

export function createChatStreamState(responseId: string): ChatStreamState {
  return {
    responseId,
    textId: `text-${responseId}`,
    started: false,
    finished: false,
    hasText: false,
    textStarted: false,
    progressState: undefined,
    answerLength: 0,
    draft: undefined,
    answerKey: undefined,
    publishedCommentary: new Set(),
    settledCommentary: new Set(),
    scheduleActions: new Map(),
  };
}

const idle = (state: ChatStreamState): ChatStreamReduction => ({ state, chunks: [], effects: [] });

const begin = (
  state: ChatStreamState,
  createdAt: string | undefined,
  now: () => string,
  runId?: string,
  supportsSteering?: boolean,
): { state: ChatStreamState; chunks: Chunk[] } => {
  if (state.started) return { state, chunks: [] };
  return {
    state: { ...state, started: true },
    chunks: [{
      type: "start",
      messageId: state.responseId,
      messageMetadata: {
        created_at: createdAt ?? now(),
        status: "streaming",
        liveRunId: runId,
        ...(supportsSteering !== undefined ? { supports_steering: supportsSteering } : {}),
      },
    }],
  };
};

const startText = (state: ChatStreamState): { state: ChatStreamState; chunks: Chunk[] } =>
  state.textStarted
    ? { state, chunks: [] }
    : { state: { ...state, textStarted: true }, chunks: [{ type: "text-start", id: state.textId }] };

const appendAnswer = (state: ChatStreamState, delta: string): { state: ChatStreamState; chunks: Chunk[] } => {
  const text = startText({ ...state, hasText: true });
  return {
    state: { ...text.state, answerLength: text.state.answerLength + delta.length },
    chunks: [...text.chunks, { type: "text-delta", id: state.textId, delta }],
  };
};

const omitSettledCommentary = (items: readonly ChatProgressItem[], settled: ReadonlySet<string>): readonly ChatProgressItem[] =>
  settled.size === 0 ? items : items.filter((item) => item.kind !== "commentary" || !settled.has(item.id));

/** The first snapshot has no progress tombstone yet. Seed ids settled by an earlier delta so a later append is not a gap. */
const withSettledIds = (progress: ChatProgressStreamState, settled: ReadonlySet<string>): ChatProgressStreamState => {
  if (settled.size === 0) return progress;
  const settledIds = new Set(progress.settledIds);
  for (const id of settled) settledIds.add(id);
  if (progress.settledIds && settledIds.size === progress.settledIds.size) return progress;
  return { ...progress, settledIds };
};

const noteDraft = (state: ChatStreamState, items: readonly ChatProgressItem[]): { state: ChatStreamState; chunks: Chunk[] } => {
  const fresh = items.filter((item) => item.kind === "commentary" && !state.publishedCommentary.has(item.id) && !state.settledCommentary.has(item.id));
  if (fresh.length === 0) return { state, chunks: [] };
  const publishedCommentary = new Set(state.publishedCommentary);
  for (const item of fresh) publishedCommentary.add(item.id);
  const newest = fresh.at(-1)!;
  const draft: NonNullable<ChatMessage["draft"]> = { id: newest.id, answerLength: state.answerLength, settled: false };
  return {
    state: { ...state, publishedCommentary, draft },
    chunks: [{ type: "message-metadata", messageMetadata: { draft } }],
  };
};

const noteSettle = (state: ChatStreamState, settled: string): { state: ChatStreamState; chunks: Chunk[] } => {
  const metadata: Partial<LoupistChatMetadata> = {};
  let draft = state.draft;
  let answerKey = state.answerKey;
  if (draft?.id === settled) {
    draft = { ...draft, settled: true };
    metadata.draft = draft;
  }
  if (answerKey === undefined) {
    answerKey = settled;
    metadata.answer_key = answerKey;
  }
  const settledCommentary = new Set(state.settledCommentary);
  settledCommentary.add(settled);
  return {
    state: { ...state, draft, answerKey, settledCommentary },
    chunks: Object.keys(metadata).length ? [{ type: "message-metadata", messageMetadata: metadata }] : [],
  };
};

const progressChunk = (state: ChatStreamState): Chunk[] =>
  state.progressState ? [{ type: "data-progress", id: `progress-${state.responseId}`, data: state.progressState.progress }] : [];

const closed = (state: ChatStreamState): { state: ChatStreamState; effects: ChatStreamEffect[] } =>
  state.finished ? { state, effects: [] } : { state: { ...state, finished: true }, effects: [{ type: "close" }] };

/** A terminal failure the transport could not turn into stream events. */
export function reduceChatStreamFailure(
  state: ChatStreamState,
  message: string,
  terminal?: Extract<ChatStreamEvent, { type: "error" }>,
  now: () => string = () => new Date().toISOString(),
): ChatStreamReduction {
  if (state.finished) return idle(state);
  const opened = begin(state, terminal?.created_at, now);
  let next = opened.state;
  const chunks = [...opened.chunks];
  const finalText = terminal?.final_text ?? message;
  if (!next.hasText) {
    const appended = appendAnswer(next, finalText);
    next = appended.state;
    chunks.push(...appended.chunks);
  }
  if (terminal?.progress) chunks.push({ type: "data-progress", id: `progress-${next.responseId}`, data: terminal.progress });
  chunks.push({
    type: "message-metadata",
    messageMetadata: {
      status: "error",
      ...(terminal
        ? {
            native_message_id: terminal.message_id,
            final_text: terminal.final_text,
            ...(terminal.steering_offsets ? { steering_offsets: terminal.steering_offsets } : {}),
            ...(terminal.placeholder ? { placeholder: true as const } : {}),
            created_at: terminal.created_at,
            execution_model: terminal.execution_model,
            agent_harness: terminal.agent_harness,
            failure_kind: terminal.failure_kind,
            retry_after_seconds: terminal.retry_after_seconds,
          }
        : {}),
    },
  });
  if (next.textStarted) chunks.push({ type: "text-end", id: next.textId });
  chunks.push({ type: "error", errorText: message });
  const done = closed(next);
  return { state: done.state, chunks, effects: done.effects };
}

export function reduceChatStreamEvent(
  state: ChatStreamState,
  event: ChatStreamEvent,
  options: ChatStreamReduceOptions,
): ChatStreamReduction {
  const now = options.now ?? (() => new Date().toISOString());
  if (state.finished) return idle(state);
  if (event.type === "stream_reset") {
    if (!options.endOnReset) return idle(state);
    const done = closed(state);
    return { state: done.state, chunks: [], effects: done.effects };
  }
  if (event.run_id !== options.runId) return idle(state);
  const effects: ChatStreamEffect[] = [{ type: "admit" }];
  if (event.type === "started") {
    const opened = begin(state, undefined, now, event.run_id, event.supports_steering);
    return {
      state: opened.state,
      chunks: [...opened.chunks, { type: "data-run", data: { run_id: event.run_id } }],
      effects: [...effects, { type: "abort_if_aborted" }],
    };
  }
  if (event.type === "title") {
    return { state, chunks: [], effects: [...effects, { type: "title", title: event.title }] };
  }
  if (event.type === "error") {
    const failed = reduceChatStreamFailure(state, event.message, event, now);
    return { ...failed, effects: [...effects, ...failed.effects] };
  }

  const opened = begin(state, event.type === "completed" ? event.created_at : undefined, now, event.run_id);
  let next = opened.state;
  const chunks = [...opened.chunks];
  if (event.type === "instruction") {
    chunks.push({ type: "data-instruction", id: event.receipt.steering.clientId, data: event.receipt });
    return { state: next, chunks, effects };
  }
  if (event.type === "schedule") {
    let receipt = event.receipt;
    if (!("question" in receipt)) {
      const prior = next.scheduleActions.get(receipt.task_id);
      if (receipt.action === "viewed" && prior?.revision === receipt.revision) {
        receipt = { ...receipt, action: prior.action };
      } else {
        const updatedActions = new Map(next.scheduleActions);
        updatedActions.set(receipt.task_id, { revision: receipt.revision, action: receipt.action });
        next = { ...next, scheduleActions: updatedActions };
      }
    }
    chunks.push({ type: "data-schedule", id: receipt.task_id, data: receipt });
    return { state: next, chunks, effects };
  }
  if (event.type === "evidence") {
    chunks.push({ type: "data-evidence", id: event.evidence.id, data: event.evidence });
    return { state: next, chunks, effects };
  }
  if (event.type === "memory") {
    chunks.push({ type: "data-memory", data: event.memories });
    return { state: next, chunks, effects };
  }
  if (event.type === "generation_finished") {
    chunks.push({ type: "data-performance", id: `performance-${next.responseId}`, data: event.performance, transient: true });
    return { state: next, chunks, effects };
  }
  if (event.type === "delta") {
    if (event.settles) {
      const settled = noteSettle(next, event.settles);
      next = settled.state;
      chunks.push(...settled.chunks);
    }
    const appended = appendAnswer(next, event.text);
    next = appended.state;
    chunks.push(...appended.chunks);
    if (event.settles) {
      const pruned = pruneSettledCommentary(next.progressState, event.settles);
      if (pruned && pruned !== next.progressState) {
        const itemsChanged = pruned.progress !== next.progressState?.progress;
        next = { ...next, progressState: pruned };
        if (itemsChanged) chunks.push(...progressChunk(next));
      }
    }
    return { state: next, chunks, effects };
  }
  if (event.type === "turn_budget") {
    const budget = event.budget.elapsedMs == null
      ? event.budget
      : { ...event.budget, receivedAt: performance.now() };
    chunks.push({ type: "message-metadata", messageMetadata: { turn_budget: budget } });
    return { state: next, chunks, effects };
  }
  if (event.type === "phase") {
    chunks.push({ type: "message-metadata", messageMetadata: { phase: event.phase } });
    return { state: next, chunks, effects };
  }
  if (event.type === "saving") {
    const { run_id, waiting_for_other_chat, blocking_chat_id, final_text, steering_offsets, number_checks, save_activity } = event;
    chunks.push({
      type: "message-metadata",
      messageMetadata: {
        // The SDK merges metadata. Null clears a blocker from an earlier saving event.
        memorySaving: { run_id, waiting_for_other_chat, blocking_chat_id: blocking_chat_id ?? null },
        ...(final_text !== undefined ? { final_text } : {}),
        ...(steering_offsets ? { steering_offsets } : {}),
        ...(number_checks !== undefined ? { number_checks, checks_overflow: event.checks_overflow } : {}),
        ...(save_activity ? { saveActivity: { ...save_activity, blockingChatId: save_activity.blockingChatId ?? null } } : {}),
      },
    });
    return { state: next, chunks, effects: [...effects, { type: "saving" }] };
  }
  if (event.type === "progress" || event.type === "progress_patch") {
    const settled = next.settledCommentary;
    const progress = event.type === "progress"
      ? applyChatProgressSnapshot(next.progressState, {
          ...event.progress,
          items: [...omitSettledCommentary(event.progress.items, settled)],
        }, event.sequence)
      : applyChatProgressPatch(next.progressState, event.patch.upsertItems
        ? { ...event.patch, upsertItems: [...omitSettledCommentary(event.patch.upsertItems, settled)] }
        : event.patch);
    if (!progress || progress === next.progressState) return { state: next, chunks, effects };
    next = { ...next, progressState: withSettledIds(progress, settled) };
    const noted = noteDraft(next, event.type === "progress"
      ? omitSettledCommentary(event.progress.items, settled)
      : omitSettledCommentary(event.patch.upsertItems ?? [], settled));
    next = noted.state;
    chunks.push(...noted.chunks, ...progressChunk(next));
    return { state: next, chunks, effects };
  }
  if (event.type === "memory_update") {
    chunks.push({ type: "data-memory_update", id: "memory-update", data: event.result });
    return { state: next, chunks, effects };
  }
  if (event.type === "artifact_staged") {
    chunks.push({
      type: "data-staged_artifact",
      id: `${event.view.artifact.id}:${event.view.revision.revision}`,
      data: event.view,
    });
    return { state: next, chunks, effects };
  }
  if (event.type === "artifact") {
    chunks.push({
      type: "data-artifact",
      id: `${event.artifact.artifact_id}:${event.artifact.revision}`,
      data: event.artifact,
    });
    if (options.publishArtifacts) effects.push({ type: "artifact", artifact: event.artifact });
    return { state: next, chunks, effects };
  }
  if (event.type === "completed") {
    if (!next.hasText && event.final_text) {
      const appended = appendAnswer(next, event.final_text);
      next = appended.state;
      chunks.push(...appended.chunks);
    }
    chunks.push({
      type: "message-metadata",
      messageMetadata: {
        native_message_id: event.message_id,
        final_text: event.final_text,
        ...(event.steering_offsets ? { steering_offsets: event.steering_offsets } : {}),
        created_at: event.created_at,
        status: "complete",
        memorySaveSkip: event.memory_save_skip,
        discardedMemoryItems: event.discarded_memory_items,
        ...(event.save_activity ? { saveActivity: { ...event.save_activity, blockingChatId: event.save_activity.blockingChatId ?? null } } : {}),
        research_session_id: event.research_session_id,
        research_sessions: event.research_sessions,
        lens_receipts: event.lens_receipts,
        execution_model: event.execution_model,
        agent_harness: event.agent_harness,
        host_composed: event.host_composed,
        tool_refusals: event.tool_refusals,
        offline_reads: event.offline_reads,
        replaced_model: event.replaced_model,
        unsaved_theses: event.unsaved_theses,
        as_of: event.as_of,
        number_checks: event.number_checks,
        checks_overflow: event.checks_overflow,
        as_of_report: event.as_of_report,
        performance: event.performance,
      },
    });
    if (next.textStarted) chunks.push({ type: "text-end", id: next.textId });
    chunks.push({ type: "finish", finishReason: "stop" });
    const done = closed(next);
    return { state: done.state, chunks, effects: [...effects, ...done.effects] };
  }
  if (event.type === "aborted") {
    if (!next.hasText) {
      const text = startText({ ...next, hasText: true });
      next = text.state;
      chunks.push(...text.chunks, { type: "text-delta", id: next.textId, delta: RUNTIME_STOP_MARKER });
    }
    chunks.push({ type: "message-metadata", messageMetadata: { status: "aborted" } });
    if (next.textStarted) chunks.push({ type: "text-end", id: next.textId });
    chunks.push({ type: "abort", reason: t("aiSdk.stoppedByUser") });
    const done = closed(next);
    return { state: done.state, chunks, effects: [...effects, ...done.effects] };
  }
  event satisfies never;
  return { state: next, chunks, effects };
}
