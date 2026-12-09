import i18n from "@/i18n";
import { newerSaveReceipt } from "./pendingSaves";
import type { FileUIPart, UIMessage } from "ai";
import type {
  AgentHarnessSnapshot,
  ChatAttachment,
  ChatEvidenceRef,
  ChatControlReceipt,
  ChatArtifactRef,
  ChatArtifactView,
  ChatMessage,
  ChatPerformance,
  ChatProgress,
  HostPostRecords,
  MemoryRef,
  MemoryUpdateResult,
} from "../types";

const t = i18n.getFixedT(null, "chat");

/**
 * The runtime's text for a reply stopped before any answer text. It is never translated: the answer
 * strips it in every language (turnView) and shows the kept draft with the localized run state instead.
 * HOST_ marks a value Rust writes and the UI recognizes, so it is not interface copy.
 */
const HOST_STOPPED_REPLY = "Response stopped.";
export const RUNTIME_STOP_MARKER = HOST_STOPPED_REPLY;

// Typed from the contract, so tsc fails when a host-post record is missing here.
const HOST_POST_KEYS: Record<keyof HostPostRecords, true> = {
  delivery: true, alert: true, vocabulary: true, handoff: true, link: true, offers: true, ask: true, learning_question: true,
};
const HOST_POST_FIELDS = Object.keys(HOST_POST_KEYS) as (keyof HostPostRecords)[];

const hostPostRecords = (source: HostPostRecords | undefined): HostPostRecords =>
  Object.fromEntries(HOST_POST_FIELDS.filter((field) => source?.[field]).map((field) => [field, source![field]]));

export type LoupistChatMetadata = HostPostRecords & Pick<ChatMessage, "itemOutcomes" | "pendingSave" | "pendingSaveReason" | "saveGeneration" | "research_session_id" | "research_sessions" | "handoff_note" | "handoff_action" | "scheduled" | "historical_selections" | "retry_context"> & {
  tool_refusals?: ChatMessage["tool_refusals"];
  offline_reads?: boolean;
  replaced_model?: string;
  unsaved_theses?: ChatMessage["unsaved_theses"];
  as_of?: string;
  number_checks?: ChatMessage["number_checks"];
  checks_overflow?: boolean;
  as_of_report?: ChatMessage["as_of_report"];
  feedback?: ChatMessage["feedback"];
  /** A host-authored request occupies a request slot in the SDK transcript. */
  host_role?: "bot_handoff";
  native_message_id?: string;
  liveRunId?: string;
  created_at?: string;
  status?: ChatMessage["status"];
  memory_revision?: string;
  lens_receipts?: ChatMessage["lens_receipts"];
  observed_exact_count?: number;
  refs_truncated?: boolean;
  refs_digest?: string;
  execution_model?: import("../types").ExecutionModelLock;
  agent_harness?: AgentHarnessSnapshot;
  failure_kind?: ChatMessage["failure_kind"];
  retry_after_seconds?: number;
  steer?: boolean;
  steering?: ChatMessage["steering"];
  host_composed?: boolean;
  final_text?: string;
  steering_offsets?: ChatMessage["steering_offsets"];
  /** `final_text` is the host's failure placeholder (`ChatMessage.placeholder`). */
  placeholder?: boolean;
  progress?: ChatProgress;
  phase?: ChatMessage["phase"];
  memorySaving?: ChatMessage["memorySaving"];
  saveActivity?: Omit<NonNullable<ChatProgress["saveActivity"]>, "blockingChatId"> & { blockingChatId: string | null };
  memorySaveSkip?: MemoryUpdateResult["skipReason"];
  discardedMemoryItems?: MemoryUpdateResult["discardedMemoryItems"];
  draft?: ChatMessage["draft"];
  answer_key?: string;
  performance?: ChatPerformance;
  deep?: ChatMessage["deep"];
  continued_from?: ChatMessage["continued_from"];
  turn_budget?: ChatMessage["turn_budget"];
  supports_steering?: ChatMessage["supports_steering"];
};

export type LoupistChatData = {
  progress: NonNullable<ChatMessage["progress"]>;
  attachment: ChatAttachment;
  memory: MemoryRef[];
  memory_update: MemoryUpdateResult;
  artifact: ChatArtifactRef;
  staged_artifact: ChatArtifactView;
  evidence: ChatEvidenceRef;
  instruction: ChatControlReceipt;
  schedule: import("../types").ScheduleReceipt;
  run: { run_id: string };
  performance: ChatPerformance;
};

export type LoupistUIMessage = UIMessage<LoupistChatMetadata, LoupistChatData>;

const UNKNOWN_MESSAGE_CREATED_AT = "1970-01-01T00:00:00.000Z";

export const dataUrlPayload = (file: FileUIPart) => {
  const match = file.url.match(/^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/);
  if (!match) throw new Error(t("aiSdk.attachmentDataIsUnavailable"));
  return {
    filename: file.filename?.trim() || "attachment",
    media_type: file.mediaType || match[1],
    data_base64: match[2],
  };
};

/**
 * The store's copy of a thread, with the key each settled answer's Markdown node was
 * drawn under carried over from the live messages. The store never holds that key, so
 * without it a refresh remounts the answer and replays its reveal. A save failure
 * keeps its unsaved text in this window across a refresh of the failure placeholder.
 */
export function fromStoreKeepingAnswers(current: readonly LoupistUIMessage[], stored: readonly ChatMessage[]): LoupistUIMessage[] {
  const storedIds = new Set(stored.map((message) => message.id));
  // A message sent or streamed here has a client id until the saved Chat names it; it keeps
  // that id (its view's key) when the saved message in its place is the same one.
  const clientId = (message: ChatMessage, index: number) => {
    const shown = current[index];
    if (!shown || storedIds.has(shown.id) || (shown.metadata?.host_role ?? shown.role) !== message.role) return undefined;
    if (message.role === "user") {
      if (shown.metadata?.native_message_id && shown.metadata.native_message_id !== message.id) return undefined;
      if (fromLoupistUIMessage(shown).content !== message.content) return undefined;
      return shown.id;
    }
    if (shown.metadata?.native_message_id) return undefined;
    return shown.id;
  };
  const answerKeys = new Map<string, string>();
  // Stored instruction messages shift the answer's array index. Carry its SDK
  // identity across that refresh so the split segments keep their React keys.
  const steeredAnswerIds = new Set(stored.flatMap((message) => message.steering ? [message.steering.answerId] : []));
  const streamedIds = new Map<string, string>();
  const unsavedAnswers = new Map<string, string>();
  const versioned = new Map<string, LoupistUIMessage>();
  for (const [index, message] of current.entries()) {
    const metadata = message.metadata;
    if (metadata?.saveGeneration !== undefined) versioned.set(metadata.native_message_id ?? message.id, message);
    if (metadata?.native_message_id && steeredAnswerIds.has(metadata.native_message_id) && message.role === "assistant") {
      streamedIds.set(metadata.native_message_id, message.id);
    }
    if (metadata?.answer_key) {
      const native = metadata.native_message_id ?? (stored[index] && clientId(stored[index], index) ? stored[index].id : message.id);
      answerKeys.set(native, metadata.answer_key);
    }
    if (metadata?.native_message_id && metadata.failure_kind === "store_failed"
      && !metadata.placeholder && metadata.final_text) {
      unsavedAnswers.set(metadata.native_message_id, metadata.final_text);
    }
  }
  return stored.map((message, index) => {
    const shown = versioned.get(message.id);
    const ui = toLoupistUIMessage(shown ? newerSaveReceipt(message, fromLoupistUIMessage(shown)) : message);
    const answerKey = answerKeys.get(message.id);
    const unsavedText = message.failure_kind === "store_failed" && message.placeholder
      ? unsavedAnswers.get(message.id) : undefined;
    return {
      ...ui,
      id: streamedIds.get(message.id) ?? clientId(message, index) ?? ui.id,
      metadata: {
        ...ui.metadata,
        ...(answerKey ? { answer_key: answerKey } : {}),
        ...(unsavedText ? { final_text: unsavedText, placeholder: false } : {}),
      },
    };
  });
}

const estimatedBase64Bytes = (url: string) => {
  const payload = url.split(",", 2)[1] ?? "";
  return Math.max(1, Math.floor((payload.replace(/=+$/u, "").length * 3) / 4));
};

export const toLoupistUIMessage = (message: ChatMessage): LoupistUIMessage => {
  return {
    id: message.id,
    role: message.role === "bot_handoff" ? "user" : message.role,
    metadata: {
      ...(message.role === "bot_handoff" ? { host_role: message.role } : {}),
      native_message_id: message.id,
      itemOutcomes: message.itemOutcomes,
      pendingSave: message.pendingSave,
      pendingSaveReason: message.pendingSaveReason,
      saveGeneration: message.saveGeneration,
      created_at: message.created_at,
      status: message.status ?? "complete",
      memory_revision: message.memory_revision,
      lens_receipts: message.lens_receipts,
      observed_exact_count: message.observed_exact_count,
      refs_truncated: message.refs_truncated,
      refs_digest: message.refs_digest,
      execution_model: message.execution_model,
      agent_harness: message.agent_harness,
      failure_kind: message.failure_kind,
      retry_after_seconds: message.retry_after_seconds,
      ...(message.placeholder ? { placeholder: true } : {}),
      steer: message.steer,
      steering: message.steering,
      steering_offsets: message.steering_offsets,
      host_composed: message.host_composed,
      ...hostPostRecords(message),
      ...(message.research_session_id ? { research_session_id: message.research_session_id } : {}),
      ...(message.research_sessions?.length ? { research_sessions: message.research_sessions } : {}),
      ...(message.handoff_note ? { handoff_note: message.handoff_note } : {}),
      ...(message.handoff_action ? { handoff_action: message.handoff_action } : {}),
      ...(message.scheduled ? { scheduled: message.scheduled } : {}),
      tool_refusals: message.tool_refusals,
      offline_reads: message.offline_reads,
      ...(message.retry_context ? { retry_context: message.retry_context } : {}),
      ...(message.historical_selections ? { historical_selections: message.historical_selections } : {}),
      replaced_model: message.replaced_model,
      unsaved_theses: message.unsaved_theses,
      as_of: message.as_of,
      number_checks: message.number_checks,
      checks_overflow: message.checks_overflow,
      as_of_report: message.as_of_report,
      performance: message.performance,
      feedback: message.feedback,
      ...(message.continued_from ? { continued_from: message.continued_from } : {}),
      ...(message.deep ? { deep: message.deep } : {}),
    },
    parts: [
      { type: "text", text: message.content, state: "done" },
      ...(message.run_id ? [{ type: "data-run" as const, data: { run_id: message.run_id } }] : []),
      ...(message.delivered_instructions?.map((data) => ({ type: "data-instruction" as const, id: data.steering.clientId, data })) ?? []),
      ...(message.attachments?.map((attachment) => ({
        type: "data-attachment" as const,
        id: attachment.id,
        data: attachment,
      })) ?? []),
      ...(message.memory_refs
        ? ([{ type: "data-memory", data: message.memory_refs }] as const)
        : []),
      ...(message.memory_update
        ? ([
            { type: "data-memory_update", data: message.memory_update },
          ] as const)
        : []),
      ...(message.schedule_receipts?.map((receipt) => ({
        type: "data-schedule" as const, id: receipt.task_id, data: receipt,
      })) ?? []),
      ...(message.evidence_refs?.map((evidence) => ({
        type: "data-evidence" as const,
        id: evidence.id,
        data: evidence,
      })) ?? []),
      ...(message.artifact_refs?.map((artifact) => ({
        type: "data-artifact" as const,
        id: `${artifact.artifact_id}:${artifact.revision}`,
        data: artifact,
      })) ?? []),
      ...(message.staged_artifacts?.map((view) => ({
        type: "data-staged_artifact" as const,
        id: `${view.artifact.id}:${view.revision.revision}`,
        data: view,
      })) ?? []),
      ...(message.progress
        ? ([
            { type: "data-progress", id: "progress", data: message.progress },
          ] as const)
        : []),
    ],
  };
};

export const fromLoupistUIMessage = (message: LoupistUIMessage): ChatMessage => {
  const status = message.metadata?.status ?? "complete";
  const text: string[] = [];
  const artifactRefs: ChatArtifactRef[] = [];
  const stagedArtifacts: ChatArtifactView[] = [];
  const attachmentParts: ChatAttachment[] = [];
  const fileAttachments: ChatAttachment[] = [];
  let runId: string | undefined;
  const instructions: ChatControlReceipt[] = [];
  const scheduleReceipts: LoupistChatData["schedule"][] = [];
  const evidenceRefs: ChatEvidenceRef[] = [];
  let memoryRefs: MemoryRef[] | undefined;
  let memoryUpdate: MemoryUpdateResult | undefined;
  let progress = message.metadata?.progress;
  for (const part of message.parts) {
    switch (part.type) {
      case "text": text.push(part.text); break;
      case "data-memory": memoryRefs ??= part.data; break;
      case "data-memory_update": memoryUpdate = part.data; break;
      case "data-progress": progress ??= part.data; break;
      case "data-artifact": artifactRefs.push(part.data); break;
      case "data-staged_artifact": stagedArtifacts.push(part.data); break;
      case "data-attachment": attachmentParts.push(part.data); break;
      case "data-run": runId = part.data.run_id; break;
      case "data-instruction": instructions.push(part.data); break;
      case "data-schedule": scheduleReceipts.push(part.data); break;
      case "data-evidence": evidenceRefs.push(part.data); break;
      case "file": {
        const index = fileAttachments.length + 1;
        fileAttachments.push({
          id: `${message.id}-attachment-${index}`,
          filename: part.filename ?? `attachment-${index}`,
          media_type: part.mediaType,
          size_bytes: estimatedBase64Bytes(part.url),
          url: part.url,
        });
        break;
      }
    }
  }

  const saving = message.metadata?.saveActivity;
  if (saving) {
    const { blockingChatId, ...saveActivity } = saving;
    progress = {
      ...(progress ?? { startedAtMs: saveActivity.startedAtMs, finishedAtMs: saveActivity.finishedAtMs, items: [] }),
      saveActivity: { ...saveActivity, ...(blockingChatId ? { blockingChatId } : {}) },
    };
  }
  const skipReason = message.metadata?.memorySaveSkip;
  const discardedMemoryItems = message.metadata?.discardedMemoryItems ?? memoryUpdate?.discardedMemoryItems;
  return {
    id: message.metadata?.native_message_id ?? message.id,
    ...(message.metadata?.liveRunId && { liveRunId: message.metadata.liveRunId }),
    role: message.metadata?.host_role ?? (message.role === "assistant" ? "assistant" : "user"),
    content:
      message.role === "assistant" && message.metadata?.final_text !== undefined
        ? message.metadata.final_text
        : text.join(""),
    ...(message.metadata?.placeholder ? { placeholder: true } : {}),
    created_at: message.metadata?.created_at ?? UNKNOWN_MESSAGE_CREATED_AT,
    status,
    itemOutcomes: message.metadata?.itemOutcomes,
    pendingSave: message.metadata?.pendingSave,
    pendingSaveReason: message.metadata?.pendingSaveReason,
    saveGeneration: message.metadata?.saveGeneration,
    memory_refs: memoryRefs,
    lens_receipts: message.metadata?.lens_receipts,
    schedule_receipts: scheduleReceipts,
    evidence_refs: evidenceRefs,
    memory_update: skipReason
      ? { status: "no_change", commitId: null, changes: [], skipReason, discardedMemoryItems }
      : memoryUpdate,
    memorySaving: status === "streaming" ? message.metadata?.memorySaving : undefined,
    memory_revision: message.metadata?.memory_revision,
    observed_exact_count: message.metadata?.observed_exact_count,
    refs_truncated: message.metadata?.refs_truncated,
    refs_digest: message.metadata?.refs_digest,
    execution_model: message.metadata?.execution_model,
    agent_harness: message.metadata?.agent_harness,
    failure_kind: message.metadata?.failure_kind,
    retry_after_seconds: message.metadata?.retry_after_seconds,
    steer: message.metadata?.steer,
    steering: message.metadata?.steering,
    ...(runId ? { run_id: runId } : {}),
    ...(instructions.length ? { delivered_instructions: instructions } : {}),
    ...(message.metadata?.steering_offsets ? { steering_offsets: message.metadata.steering_offsets } : {}),
    host_composed: message.metadata?.host_composed,
    ...hostPostRecords(message.metadata),
    ...(message.metadata?.research_session_id ? { research_session_id: message.metadata.research_session_id } : {}),
    ...(message.metadata?.research_sessions?.length ? { research_sessions: message.metadata.research_sessions } : {}),
    ...(message.metadata?.handoff_note ? { handoff_note: message.metadata.handoff_note } : {}),
    ...(message.metadata?.handoff_action ? { handoff_action: message.metadata.handoff_action } : {}),
    ...(message.metadata?.scheduled ? { scheduled: message.metadata.scheduled } : {}),
    tool_refusals: message.metadata?.tool_refusals,
    offline_reads: message.metadata?.offline_reads,
    ...(message.metadata?.retry_context ? { retry_context: message.metadata.retry_context } : {}),
    ...(message.metadata?.historical_selections ? { historical_selections: message.metadata.historical_selections } : {}),
    replaced_model: message.metadata?.replaced_model,
    ...(message.metadata?.unsaved_theses?.length ? { unsaved_theses: message.metadata.unsaved_theses } : {}),
    ...(message.metadata?.as_of ? { as_of: message.metadata.as_of } : {}),
    ...(message.metadata?.checks_overflow ? { checks_overflow: true } : {}),
    ...(message.metadata?.number_checks?.length ? { number_checks: message.metadata.number_checks } : {}),
    ...(message.metadata?.as_of_report ? { as_of_report: message.metadata.as_of_report } : {}),
    performance: message.metadata?.performance,
    feedback: message.metadata?.feedback,
    ...(message.metadata?.continued_from ? { continued_from: message.metadata.continued_from } : {}),
    ...(message.metadata?.deep ? { deep: message.metadata.deep } : {}),
    ...(message.metadata?.turn_budget ? { turn_budget: message.metadata.turn_budget } : {}),
    ...(message.metadata?.supports_steering !== undefined ? { supports_steering: message.metadata.supports_steering } : {}),
    progress,
    phase: message.metadata?.phase,
    draft: message.metadata?.draft,
    answer_key: message.metadata?.answer_key,
    attachments:
      attachmentParts.length > 0
        ? attachmentParts
        : fileAttachments.length > 0
          ? fileAttachments
          : undefined,
    artifact_refs: artifactRefs.length ? artifactRefs : undefined,
    ...(stagedArtifacts.length ? { staged_artifacts: stagedArtifacts } : {}),
  };
};
