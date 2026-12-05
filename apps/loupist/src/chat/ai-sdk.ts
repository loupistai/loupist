import i18n from "@/i18n";
import type { ChatTransport, UIMessageChunk } from "ai";
import type {
  ChatArtifactRef,
  ChatKnowledgePin,
  ChatProgress,
  ChatSendRequest,
  ChatStreamEvent,
  ChatThread,
  ChatWatchRequest,
  LoupistBridge,
  ScheduledRun,
} from "../types";
import { extractMentionedConnectionIds } from "./composerMentions";
import { confirmedProgressWriteEntries, publishWorkspaceFileWrites } from "./deliveredFiles";
import { createChatStreamState, reduceChatStreamEvent, reduceChatStreamFailure, type ChatStreamReduction } from "./chatStreamReducer";
import { admissionRefusal, type ChatAdmission } from "./submission";
import {
  dataUrlPayload,
  fromLoupistUIMessage,
  fromStoreKeepingAnswers,
  RUNTIME_STOP_MARKER,
  toLoupistUIMessage,
  type LoupistChatData,
  type LoupistChatMetadata,
  type LoupistUIMessage,
} from "./aiMessageProjection";
import {
  applyChatProgressPatch,
  applyChatProgressSnapshot,
  pruneSettledCommentary,
  type ChatProgressStreamState,
} from "./chatProgressState";

export type { LoupistChatData, LoupistChatMetadata, LoupistUIMessage };
export { RUNTIME_STOP_MARKER, fromLoupistUIMessage, fromStoreKeepingAnswers, toLoupistUIMessage };
export type { ChatProgressStreamState };
export { applyChatProgressPatch, applyChatProgressSnapshot, pruneSettledCommentary };

const t = i18n.getFixedT(null, "chat");

/** Retries `chatAbort` until the host accepts, the stream ends, or the attempt cap is hit. */
export function createAbortRetrier(
  abortFn: () => Promise<unknown>,
  { maxAttempts = 50, retryMs = 100 }: { maxAttempts?: number; retryMs?: number } = {},
) {
  let requested = false;
  let inFlight = false;
  let confirmed = false;
  let attempts = 0;
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const trigger = () => {
    requested = true;
    if (finished || confirmed || inFlight || attempts >= maxAttempts) return;
    inFlight = true;
    attempts += 1;
    void Promise.resolve()
      .then(abortFn)
      .then(() => { confirmed = true; })
      .catch(() => {
        if (!finished && requested && attempts < maxAttempts) timer = globalThis.setTimeout(trigger, retryMs);
      })
      .finally(() => { inFlight = false; });
  };
  const cancel = () => {
    finished = true;
    if (timer !== undefined) globalThis.clearTimeout(timer);
    timer = undefined;
  };
  return { trigger, cancel };
}

/**
 * Events that arrive before `connect` wait here. The buffer is copied out before the drain,
 * and `release` during that drain stops the rest.
 */
export function createBufferedEventPipe<T>() {
  let buffer: T[] = [];
  let generation = 0;
  let receive: (event: T) => void = (event) => { buffer.push(event); };
  return {
    push(event: T) { receive(event); },
    release() {
      generation += 1;
      receive = () => {};
      buffer = [];
    },
    connect(observer: (event: T) => void) {
      const epoch = generation;
      receive = observer;
      const pending = buffer;
      buffer = [];
      for (const event of pending) {
        if (generation !== epoch) break;
        observer(event);
      }
    },
  };
}


// Every stream event the renderer handles, typed from the contract so tsc fails when
// a Rust variant is missing here. An event of any other type is ignored, not fatal.
const STREAM_EVENT_TYPES: Record<ChatStreamEvent["type"], true> = {
  started: true, instruction: true, memory: true, schedule: true, evidence: true, delta: true, generation_finished: true, title: true,
  progress: true, progress_patch: true, turn_budget: true, phase: true, saving: true, memory_update: true, artifact_staged: true, artifact: true, completed: true,
  aborted: true, error: true, stream_reset: true,
};

/** Whether this build knows the event; a newer Rust may send types it does not. */
const isKnownStreamEvent = (event: { type?: unknown }): event is ChatStreamEvent =>
  typeof event.type === "string" && Object.hasOwn(STREAM_EVENT_TYPES, event.type);

const ignoreUnknownStreamEvent = (event: { type?: unknown }) => {
  if (import.meta.env.DEV) console.warn(`Ignoring chat stream event of unknown type ${JSON.stringify(event.type)}`);
};

export type TauriChatRequestContext = {
  /** Local admission receipt, removed before crossing the native bridge. */
  onAdmission?: (receipt: ChatAdmission) => void;
  loupist_id: string;
  thread_id: string;
  privateChat: boolean;
  model_profile_id: string;
  plan_provider?: string;
  thinking_level: string;
  run_options: Record<string, string>;
  pins?: ChatKnowledgePin[];
  selected_artifact?: Pick<ChatArtifactRef, "artifact_id" | "revision">;
  /** The composer's as-of date (`YYYY-MM-DD`); Rust enforces it. */
  as_of?: string;
  replace_last_exchange?: ChatSendRequest["replace_last_exchange"];
  edit_message_id?: ChatSendRequest["edit_message_id"];
  /** The chip's limit for a message that selects the `deep-research` Skill. */
  deepResearch?: ChatSendRequest["deepResearch"];
  /** Continue the session's unfinished deep research: the host composes the message. */
  deep_research_continue?: boolean;
};

export type ScheduledStreamConnection = {
  run: ScheduledRun;
  thread: ChatThread;
  connect: (observer: (event: ChatStreamEvent) => void) => void;
  release: () => void;
};

/**
 * A run the host started on a Chat (a research hand-off), joined from its session view.
 * `detach` ends the local stream and leaves the run going; `reset` says the host restarted
 * the stream, so the caller reloads the thread and attaches again.
 */
export type HostedStreamConnection = {
  runId: string;
  thread: ChatThread;
  readonly reset: boolean;
  connect: (observer: (event: ChatStreamEvent) => void) => void;
  detach: () => void;
  release: () => void;
};

type ChatTitleHandler = (
  loupistId: string,
  threadId: string,
  title: string,
) => void;
type ChatArtifactHandler = (
  loupistId: string,
  threadId: string,
  artifact: ChatArtifactRef,
) => void;

const messageText = (message: LoupistUIMessage) =>
  message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");

export class TauriChatTransport implements ChatTransport<LoupistUIMessage> {
  constructor(
    private readonly bridge: LoupistBridge,
    private readonly onTitle?: ChatTitleHandler,
    private readonly onArtifact?: ChatArtifactHandler,
    private readonly onSaving?: (loupistId: string, threadId: string) => void,
  ) {}

  async sendMessages({
    messages,
    abortSignal,
    body,
  }: Parameters<ChatTransport<LoupistUIMessage>["sendMessages"]>[0]) {
    const context = body as TauriChatRequestContext | undefined;
    if (!context?.loupist_id || !context.thread_id) {
      throw new Error(t("aiSdk.loupistAndThreadAreRequiredForANativeChat"));
    }

    const lastUserMessage = [...messages]
      .reverse()
      .find((message) => message.role === "user" && !message.metadata?.host_role);
    const prompt = lastUserMessage ? messageText(lastUserMessage).trim() : "";
    const attachments = lastUserMessage
      ? lastUserMessage.parts
          .filter((part) => part.type === "file")
          .map(dataUrlPayload)
      : [];
    if (!prompt && attachments.length === 0) {
      throw new Error(t("aiSdk.aMessageOrAttachmentIsRequired"));
    }

    const { onAdmission, privateChat, deep_research_continue, edit_message_id, replace_last_exchange, ...nativeContext } = context;
    const exclusiveCount = Number(Boolean(deep_research_continue)) + Number(Boolean(edit_message_id)) + Number(Boolean(replace_last_exchange));
    if (exclusiveCount > 1) {
      throw new Error(t("aiSdk.couldNotStartTheResponse"));
    }
    const runId = `chat-ui-${crypto.randomUUID()}`;
    if (deep_research_continue) {
      const { loupist_id, thread_id, model_profile_id, plan_provider, thinking_level, run_options } = context;
      return this.nativeStream(context, abortSignal, runId, (onEvent) => this.bridge.chatDeepResearchContinue({
        run_id: runId, loupist_id, thread_id, use_memory: !privateChat, update_memory: !privateChat, model_profile_id, ...(plan_provider ? { plan_provider } : {}), thinking_level, run_options,
      }, onEvent), onAdmission);
    }
    return this.nativeStream(context, abortSignal, runId, (onEvent) => this.bridge.chatSend({
      ...nativeContext,
      ...(replace_last_exchange ? { replace_last_exchange } : {}),
      ...(edit_message_id ? { edit_message_id } : {}),
      use_memory: !privateChat,
      update_memory: !privateChat,
      run_id: runId,
      prompt,
      mentioned_connection_ids: extractMentionedConnectionIds(prompt),
      attachments,
    }, onEvent), onAdmission);
  }

  private nativeStream(
    context: { loupist_id: string; thread_id: string },
    abortSignal: AbortSignal | undefined,
    runId: string,
    connect: (observer: (event: ChatStreamEvent) => void) => Promise<{ run_id: string }>,
    onAdmission?: (receipt: ChatAdmission) => void,
    publishArtifacts = true,
    endOnReset = false,
  ) {
    let admissionDelivered = false;
    const admit = (receipt: ChatAdmission) => {
      if (admissionDelivered) return;
      admissionDelivered = true;
      onAdmission?.(receipt);
    };

    // reader.cancel() does not abort the run. Stop still retries chatAbort; hosted detach still ends on stream_reset.
    let detached = false;
    let releaseReader = () => { detached = true; };
    return new ReadableStream<UIMessageChunk>({
      start: (controller) => {
        if (detached) return;
        let stream = createChatStreamState(`assistant-${crypto.randomUUID()}`);
        const aborting = createAbortRetrier(() => this.bridge.chatAbort(runId));
        let closed = false;
        const enqueue = (chunk: UIMessageChunk) => {
          if (detached || abortSignal?.aborted) return;
          controller.enqueue(chunk);
        };
        const close = () => {
          if (closed) return;
          closed = true;
          aborting.cancel();
          abortSignal?.removeEventListener("abort", aborting.trigger);
          if (detached || abortSignal?.aborted) return;
          controller.close();
        };
        releaseReader = () => {
          detached = true;
          // Stop may already be retrying chatAbort. Detach must not cancel that retrier.
          abortSignal?.removeEventListener("abort", aborting.trigger);
        };
        const seenWriteSignatures = new Set<string>();
        const publishNewWrites = (progress: ChatProgress | undefined) => {
          const freshPaths: string[] = [];
          for (const entry of confirmedProgressWriteEntries(progress)) {
            if (seenWriteSignatures.has(entry.signature)) continue;
            seenWriteSignatures.add(entry.signature);
            freshPaths.push(entry.path);
          }
          if (freshPaths.length) publishWorkspaceFileWrites(context.loupist_id, freshPaths);
        };
        const applyReduction = (reduced: ChatStreamReduction) => {
          for (const effect of reduced.effects) {
            if (effect.type === "admit") admit({ accepted: true, runId });
          }
          if (!stream.finished) {
            for (const chunk of reduced.chunks) enqueue(chunk);
          }
          stream = reduced.state;
          publishNewWrites(stream.progressState?.progress);
          for (const effect of reduced.effects) {
            if (effect.type === "title") this.onTitle?.(context.loupist_id, context.thread_id, effect.title);
            else if (effect.type === "artifact" && !abortSignal?.aborted) this.onArtifact?.(context.loupist_id, context.thread_id, effect.artifact);
            else if (effect.type === "saving") this.onSaving?.(context.loupist_id, context.thread_id);
            else if (effect.type === "abort_if_aborted" && abortSignal?.aborted) aborting.trigger();
            else if (effect.type === "close") close();
          }
        };

        abortSignal?.addEventListener("abort", aborting.trigger, { once: true });
        const onEvent = (event: ChatStreamEvent) => {
          if (stream.finished) return;
          if (!isKnownStreamEvent(event)) { ignoreUnknownStreamEvent(event); return; }
          applyReduction(reduceChatStreamEvent(stream, event, { runId, endOnReset, publishArtifacts }));
        };
        const rejectStart = (cause: unknown) => {
          const receipt = admissionRefusal(cause, t("aiSdk.couldNotStartTheResponse"));
          if (admissionDelivered) {
            applyReduction(reduceChatStreamFailure(stream, receipt.error));
            return;
          }
          admit(receipt);
          stream = { ...stream, finished: true };
          aborting.cancel();
          abortSignal?.removeEventListener("abort", aborting.trigger);
          if (!detached) controller.error(Object.assign(new Error(receipt.error), { code: receipt.code }));
        };

        void connect(onEvent)
          .then(({ run_id: acknowledgedRunId }) => {
            if (acknowledgedRunId !== runId) {
              rejectStart(t("aiSdk.thisReplyGotOutOfStepWithTheConversation"));
              return;
            }
            admit({ accepted: true, runId });
            if (abortSignal?.aborted) aborting.trigger();
          })
          .catch((cause) => {
            if (!stream.finished) rejectStart(cause);
          });
      },
      cancel() {
        detached = true;
        releaseReader();
      },
    });
  }

  async prepareScheduled(run: ScheduledRun): Promise<ScheduledStreamConnection | null> {
    if (!run.thread_id) return null;
    const request = { loupist_id: run.loupist_id, task_id: run.task_id, run_id: run.run_id };
    const pipe = createBufferedEventPipe<ChatStreamEvent>();
    let attached;
    try { attached = await this.bridge.scheduledTaskWatch(request, (event) => pipe.push(event)); }
    catch (cause) { pipe.release(); throw cause; }
    if (!attached) { pipe.release(); return null; }
    if (attached.run.run_id !== run.run_id || attached.run.task_id !== run.task_id || attached.run.loupist_id !== run.loupist_id || attached.thread.id !== run.thread_id || attached.thread.loupist_id !== run.loupist_id) {
      pipe.release();
      throw new Error(t("aiSdk.theScheduledStreamBelongsToAnotherChat"));
    }
    return { run: attached.run, thread: attached.thread, release: () => { pipe.release(); }, connect: (observer) => { pipe.connect(observer); } };
  }

  /**
   * Subscribes to the run the host is doing on a Chat. Events that arrive before the
   * snapshot (the replay) wait for `connect`. Null when nothing runs there.
   */
  async prepareHosted(request: ChatWatchRequest): Promise<HostedStreamConnection | null> {
    const pipe = createBufferedEventPipe<ChatStreamEvent>();
    let reset = false;
    let released = false;
    let snapshot;
    try {
      snapshot = await this.bridge.chatWatch(request, (event) => {
        if (event.type === "stream_reset") reset = true;
        pipe.push(event);
      });
    } catch (cause) { pipe.release(); throw cause; }
    if (!snapshot) { pipe.release(); return null; }
    const release = () => {
      if (released) return;
      released = true;
      pipe.release();
      void this.bridge.chatUnwatch(request).catch(() => undefined);
    };
    if (snapshot.thread.id !== request.thread_id || snapshot.thread.loupist_id !== request.loupist_id) {
      release();
      throw new Error(t("aiSdk.thisReplyGotOutOfStepWithTheConversation"));
    }
    const runId = snapshot.run_id;
    return {
      runId,
      thread: snapshot.thread,
      get reset() { return reset; },
      connect: (observer) => { pipe.connect(observer); },
      // Ends the local stream the way a host reset does, without the reset flag.
      detach: () => { pipe.push({ type: "stream_reset", run_id: runId }); },
      release,
    };
  }

  async reconnectToStream({ body, abortSignal }: Parameters<ChatTransport<LoupistUIMessage>["reconnectToStream"]>[0]) {
    const hosted = (body as { hostedConnection?: HostedStreamConnection } | undefined)?.hostedConnection;
    if (hosted) {
      if (abortSignal?.aborted) return null;
      const { loupist_id, id: thread_id } = hosted.thread;
      // Stop aborts the run by its id, as for a reply sent here; detach only ends the stream.
      // A replay would publish its documents again, so the panel learns of them as for a scheduled run.
      return this.nativeStream({ loupist_id, thread_id }, abortSignal, hosted.runId, async (observer) => {
        hosted.connect(observer);
        return { run_id: hosted.runId };
      }, undefined, false, true);
    }
    const connection = (body as { scheduledConnection?: ScheduledStreamConnection } | undefined)?.scheduledConnection;
    if (!connection?.run.thread_id) return null;
    if (abortSignal?.aborted) {
      connection.release();
      return null;
    }
    const run = connection.run;
    return this.nativeStream({ loupist_id: run.loupist_id, thread_id: run.thread_id! }, abortSignal, run.run_id, async (observer) => {
      connection.connect(observer);
      return { run_id: run.run_id };
    }, undefined, false);
  }
}
