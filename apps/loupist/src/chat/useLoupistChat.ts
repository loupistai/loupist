import i18n, { useTranslation } from "@/i18n";
import { useChat, type Chat } from "@ai-sdk/react";
import type { FileUIPart } from "ai";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import type { ChatArtifactSelection, ChatKnowledgePin, ChatMessage, ChatThread, LoupistBridge } from "../types";
import { commandErrorCode, errorMessage } from "../lib/errors";
import { admissionRefusal, type ChatAdmission, type ChatSubmission } from "./submission";
import { lastTurnMessageIndex } from "./turnMessages";
import { markActive } from "../app/loupistVisit";
import {
  RUNTIME_STOP_MARKER,
  fromLoupistUIMessage,
  fromStoreKeepingAnswers,
  toLoupistUIMessage,
  type LoupistUIMessage,
} from "./ai-sdk";

const t = i18n.getFixedT(null, "chat");

type Options = {
  bridge: LoupistBridge;
  chat: Chat<LoupistUIMessage>;
  loupistId: string;
  activeThread: ChatThread | undefined;
  setThreads: Dispatch<SetStateAction<ChatThread[]>>;
};

// Tauri Channels may drain a burst of native token events synchronously. Keep
// progressive rendering responsive while yielding between React store updates.
const STREAM_RENDER_THROTTLE_MS = 32;

// The registry-owned Chat survives navigation and view remounts.
const pendingSteering = new WeakSet<Chat<LoupistUIMessage>>();
const pendingEditVersions = new WeakMap<Chat<LoupistUIMessage>, string>();

const markLatestAssistantAborted = (messages: LoupistUIMessage[]) => {
  let assistantIndex = messages.length - 1;
  while (
    assistantIndex >= 0 &&
    messages[assistantIndex]?.role !== "assistant"
  ) {
    assistantIndex -= 1;
  }
  if (assistantIndex < 0) return messages;

  return messages.map((message, index) => {
    if (index !== assistantIndex) return message;
    const hasText = message.parts.some(
      (part) => part.type === "text" && part.text.length > 0,
    );
    return {
      ...message,
      metadata: { ...message.metadata, status: "aborted" as const },
      parts: hasText
        ? message.parts.map((part) =>
            part.type === "text" ? { ...part, state: "done" as const } : part,
          )
        : [
            ...message.parts,
            {
              type: "text" as const,
              text: RUNTIME_STOP_MARKER,
              state: "done" as const,
            },
          ],
    };
  });
};

const sameThreadMessages = (
  current: ChatThread["messages"],
  next: ChatThread["messages"],
) =>
  current.length === next.length &&
  current.every(
    (message, index) => message === next[index] || JSON.stringify(message) === JSON.stringify(next[index]),
  );

export function useLoupistChat({
  bridge,
  chat,
  loupistId,
  activeThread,
  setThreads,
}: Options) {
  useTranslation("chat");
  const [announcement, setAnnouncement] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isStopping, setIsStopping] = useState(false);
  const [skipRequested, setSkipRequested] = useState<string>();
  const mountedRef = useRef(true);
  const retryGuard = useRef(false);
  const {
    messages: uiMessages,
    sendMessage,
    setMessages,
    stop,
    status,
    error: chatError,
  } = useChat<LoupistUIMessage>({
    chat,
    throttle: STREAM_RENDER_THROTTLE_MS,
  });

  const chatScope = useRef({ loupistId, threadId: activeThread?.id, chat, epoch: 0 });
  if (
    chatScope.current.loupistId !== loupistId ||
    chatScope.current.threadId !== activeThread?.id ||
    chatScope.current.chat !== chat
  ) {
    // Returning to a Chat does not revive operations from an earlier visit.
    chatScope.current = {
      loupistId,
      threadId: activeThread?.id,
      chat,
      epoch: chatScope.current.epoch + 1,
    };
  }
  useEffect(() => {
    setIsStopping(false);
    setError(null);
    setAnnouncement("");
  }, [loupistId, activeThread?.id, chat]);

  // The SDK replaces changed messages with new snapshots. Preserve unchanged
  // projections so token updates do not rebuild every saved answer and its refs.
  // Weak keys release removed/replaced messages; each Chat has its own cache.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- each Chat gets its own projection cache; `chat` is the cache's identity, not a value it reads.
  const projections = useMemo(() => new WeakMap<LoupistUIMessage, ChatMessage>(), [chat]);
  const messages = useMemo(() => uiMessages.map((message) => {
    let projected = projections.get(message);
    if (!projected) {
      projected = fromLoupistUIMessage(message);
      projections.set(message, projected);
    }
    return projected;
  }), [projections, uiMessages]);
  const messageKeys = useMemo(
    () => uiMessages.map((message) => message.id),
    [uiMessages],
  );
  const isRunning =
    status === "submitted" || status === "streaming" || isStopping;
  const lastTurnMessage = messages[lastTurnMessageIndex(messages)];
  const lastMessageStatus = lastTurnMessage?.role === "assistant" ? lastTurnMessage.status : undefined;
  const savingRunId = messages.at(-1)?.memorySaving?.run_id;
  const isSkipping = savingRunId !== undefined && skipRequested === savingRunId;
  // Only the run's transitions are said here. Each step's label is the turn's own live
  // region (TurnFooter), throttled; saying it here too repeated every step at once.
  const waitingForMemory = commandErrorCode(chatError) === "memory_busy";
  const visibleAnnouncement = waitingForMemory ? "" : isStopping
    ? t("useLoupistChat.stoppingResponse")
    : savingRunId ? ""
    : isRunning
      ? t("useLoupistChat.loupistIsGeneratingAResponse")
      : lastMessageStatus === "aborted"
        ? t("useLoupistChat.responseStopped")
        : lastMessageStatus === "error" || chatError
          ? t("useLoupistChat.responseFailed")
          : lastMessageStatus === "complete"
            ? t("useLoupistChat.responseComplete")
            : announcement;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!activeThread?.id || isRunning) return;
    const threadId = activeThread.id;
    setThreads((current) => {
      const thread = current.find((candidate) => candidate.id === threadId);
      if (!thread || sameThreadMessages(thread.messages, messages)) {
        return current;
      }
      return current.map((candidate) =>
        candidate.id === threadId ? { ...candidate, messages } : candidate,
      );
    });
  }, [activeThread?.id, isRunning, messages, setThreads]);

  const submit = useCallback(
    (
      threadId: string,
      text: string,
      privateChat: boolean,
      modelProfileId: string,
      thinkingLevel: string,
      runOptions: Record<string, string>,
      files: FileUIPart[],
      pins: ChatKnowledgePin[] = [],
      selectedArtifact?: ChatArtifactSelection,
      asOf?: string,
      deepResearch?: ChatSubmission["deepResearch"],
      replaceLastExchange?: ChatSubmission["replaceLastExchange"],
      editMessageId?: ChatSubmission["editMessageId"],
      editVisualId?: string,
    ): Promise<ChatAdmission> => {
      const capturedEpoch = chatScope.current.epoch;
      const now = new Date().toISOString();
      setThreads((current) =>
        current.map((thread) =>
          thread.id === threadId
            ? {
                ...thread,
                use_memory: !privateChat,
                update_memory: !privateChat,
                updated_at: now,
              }
            : thread,
        ),
      );
      if (mountedRef.current && chatScope.current.chat === chat) {
        setError(null);
        setAnnouncement(t("useLoupistChat.loupistIsGeneratingAResponse"));
      }
      return new Promise<ChatAdmission>((resolve) => {
        let settled = false;
        let admitted = false;
        const optimisticId = `user-${crypto.randomUUID()}`;
        const onAdmission = (receipt: ChatAdmission) => {
          if (settled) return;
          settled = true;
          admitted = receipt.accepted;
          // A message the host accepted makes this a working visit: Bot's news waits.
          if (receipt.accepted) {
            markActive(loupistId);
            if (replaceLastExchange) {
              const { user_message_id, assistant_message_id } = replaceLastExchange;
              const shown = chat.messages.map(fromLoupistUIMessage);
              const assistantIndex = shown.findIndex((message) => message.id === assistant_message_id);
              const userIndex = assistantIndex < 0 ? -1 : lastTurnMessageIndex(shown, assistantIndex);
              const removed = new Set([user_message_id, assistant_message_id]);
              // The earlier user card may still have its local SDK id.
              const shownUser = shown[userIndex];
              if (shownUser?.role === "user" && !chat.messages[userIndex]?.metadata?.native_message_id) removed.add(shownUser.id);
              chat.messages = chat.messages.filter((_, index) => !removed.has(shown[index]!.id));
              setThreads((current) => current.map((thread) => thread.id === threadId
                ? { ...thread, messages: thread.messages.filter((message) => !removed.has(message.id)) }
                : thread));
            } else if (editMessageId) {
              const shown = chat.messages.map(fromLoupistUIMessage);
              const cutAt = shown.findIndex((message) =>
                message.id === editMessageId || (editVisualId !== undefined && message.id === editVisualId),
              );
              if (cutAt >= 0) {
                const keptIds = new Set(shown.slice(0, cutAt).map((message) => message.id));
                chat.messages = chat.messages.filter((message, index) => index < cutAt || message.id === optimisticId);
                setThreads((current) => current.map((thread) => thread.id === threadId
                  ? { ...thread, messages: thread.messages.filter((message) => keptIds.has(message.id)) }
                  : thread));
              }
              // Admission commits the archived tail and replacement user together.
              // Refresh their metadata without replacing the live answer.
              pendingEditVersions.set(chat, optimisticId);
              void bridge.loupistSelect(loupistId).then((workspace) => {
                if (pendingEditVersions.get(chat) !== optimisticId) return;
                const stored = workspace.threads.find((thread) => thread.id === threadId);
                const index = chat.messages.findIndex((message) => message.id === optimisticId);
                const saved = stored?.messages[index];
                if (!stored || saved?.role !== "user" || saved.content !== text.trim()) return;
                chat.messages = chat.messages.map((message) => message.id === optimisticId
                  ? { ...message, metadata: { ...message.metadata, native_message_id: saved.id, created_at: saved.created_at } }
                  : message);
                setThreads((current) => current.map((thread) => thread.id === threadId
                  ? { ...thread, versions: stored.versions, recovery_version_id: stored.recovery_version_id }
                  : thread));
              }).catch(() => undefined).finally(() => {
                if (pendingEditVersions.get(chat) === optimisticId) pendingEditVersions.delete(chat);
              });
            }
          }
          if (!receipt.accepted && mountedRef.current && chatScope.current.chat === chat && chatScope.current.epoch === capturedEpoch) {
            setError(receipt.code === "memory_busy" ? null : receipt.error);
          }
          resolve(receipt);
        };
        void sendMessage(
          {
            id: optimisticId,
            role: "user",
            parts: [...files, { type: "text", text }],
            metadata: { created_at: now, status: "complete", ...(asOf ? { as_of: asOf } : {}) },
          },
          {
            body: {
              onAdmission,
              loupist_id: loupistId,
              thread_id: threadId,
              privateChat,
              model_profile_id: modelProfileId,
              thinking_level: thinkingLevel,
              run_options: runOptions,
              selected_artifact: selectedArtifact,
              ...(asOf ? { as_of: asOf } : {}),
              ...(replaceLastExchange ? { replace_last_exchange: replaceLastExchange } : {}),
              ...(editMessageId ? { edit_message_id: editMessageId } : {}),
              ...(deepResearch?.kind === "request" ? { deepResearch: deepResearch.request } : {}),
              ...(deepResearch?.kind === "continue" ? { deep_research_continue: true } : {}),
              pins: pins.map((pin) => ({
                kind: pin.kind,
                recordId: pin.recordId,
                revisionId: pin.revisionId,
                objectId: pin.objectId,
                spanId: pin.spanId,
                ...(pin.selection ? { selection: pin.selection } : {}),
                label: pin.label,
              })),
            },
          },
        ).then(() => {
          onAdmission({ accepted: false, error: t("useLoupistChat.theReplyDidNotStartCheckTheConversationBeforeTryingAgain") });
        }).catch((cause) => {
          onAdmission(admissionRefusal(cause, t("useLoupistChat.couldNotStartTheResponse")));
        }).finally(() => {
          // A failed admission belongs in the outbox, not the saved conversation.
          if (!admitted && chat.messages) chat.messages = chat.messages.filter((message) => message.id !== optimisticId);
        });
      });
    },
    [bridge, chat, loupistId, sendMessage, setThreads],
  );

  const commitSteers = useCallback(
    (steers: Array<{ id: string; text: string; createdAt: string }>) => {
      if (steers.length === 0) return;
      const append = (current: LoupistUIMessage[]) => {
        const existing = new Set(
          current.map((message) => message.metadata?.native_message_id ?? message.id),
        );
        const incoming = steers
          .filter((item) => !existing.has(item.id))
          .map((item) =>
            toLoupistUIMessage({
              id: item.id,
              role: "user",
              content: item.text,
              steer: true,
              created_at: item.createdAt,
              status: "complete",
            }),
          );
        if (incoming.length === 0) return current;
        const insertAt =
          current.at(-1)?.role === "assistant"
            ? current.length - 1
            : current.length;
        return [
          ...current.slice(0, insertAt),
          ...incoming,
          ...current.slice(insertAt),
        ];
      };
      // A receipt can arrive after this hook has selected a different Chat.
      chat.messages = append(chat.messages);
    },
    [chat],
  );

  const steer = useCallback(
    async (text: string) => {
      if (!activeThread?.id || pendingSteering.has(chat)) return null;
      pendingSteering.add(chat);
      const capturedEpoch = chatScope.current.epoch;
      const stillThisChat = () => mountedRef.current && chatScope.current.epoch === capturedEpoch;
      setError(null);
      try {
        const receipt = await bridge.chatSteer({
          loupist_id: loupistId,
          thread_id: activeThread.id,
          prompt: text,
        });
        markActive(loupistId);
        // Not announced here: the Guiding row the conversation log adds says it once.
        return {
          id: receipt.message_id,
          text: receipt.prompt,
          createdAt: receipt.created_at,
        };
      } catch (cause) {
        if (!stillThisChat()) return null;
        setError(errorMessage(cause, t("useLoupistChat.couldNotSteerTheActiveResponse")));
        return null;
      } finally {
        pendingSteering.delete(chat);
      }
    },
    [activeThread?.id, bridge, chat, loupistId],
  );


  const abort = useCallback(async () => {
    if (!isRunning || isStopping || isSkipping || !activeThread?.id) return;
    const threadId = activeThread.id;
    const capturedLoupist = loupistId;
    const capturedEpoch = chatScope.current.epoch;
    const expectedMessageCount = uiMessages.length;
    const stillThisChat = () =>
      mountedRef.current &&
      chatScope.current.epoch === capturedEpoch &&
      chatScope.current.chat === chat &&
      chatScope.current.loupistId === capturedLoupist &&
      chatScope.current.threadId === threadId;
    if (savingRunId) {
      // Keep the stream open for the completed answer and its Memory receipt.
      setSkipRequested(savingRunId);
      setError(null);
      try { await bridge.chatAbort(savingRunId); }
      catch (cause) {
        setSkipRequested(current => current === savingRunId ? undefined : current);
        if (stillThisChat() && chat.lastMessage?.metadata?.status === "streaming") {
          setError(errorMessage(cause, t("memorySaving.skipFailed")));
        }
      }
      return;
    }
    setIsStopping(true);
    try {
      await stop();
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        if (!stillThisChat()) return;
        const active = (await bridge.runActivityList()).some(
          (run) =>
            run.kind === "chat" &&
            run.loupist_id === capturedLoupist &&
            run.target === threadId,
        );
        if (!stillThisChat()) return;
        if (!active) {
          const workspace = await bridge.loupistSelect(capturedLoupist);
          if (!stillThisChat()) return;
          const canonical = workspace.threads.find(
            (thread) => thread.id === threadId,
          );
          const terminal = canonical?.messages.at(-1);
          if (
            canonical &&
            canonical.messages.length >= expectedMessageCount &&
            terminal?.role === "assistant" &&
            ["complete", "aborted", "error"].includes(
              terminal.status ?? "complete",
            )
          ) {
            if (!stillThisChat()) return;
            setMessages((current) => fromStoreKeepingAnswers(current, canonical.messages));
            return;
          }
        }
        await new Promise((resolve) => window.setTimeout(resolve, 50));
      }
      if (!stillThisChat()) return;
      throw new Error(
        t("useLoupistChat.nativeChatDidNotFinishSavingTheStoppedResponse"),
      );
    } catch (cause) {
      if (!stillThisChat()) return;
      setMessages(markLatestAssistantAborted);
      setError(errorMessage(cause, t("useLoupistChat.couldNotStopTheResponse")));
    } finally {
      if (stillThisChat()) setIsStopping(false);
    }
  }, [
    activeThread?.id,
    bridge,
    chat,
    loupistId,
    isRunning,
    isStopping,
    isSkipping,
    savingRunId,
    setMessages,
    stop,
    uiMessages.length,
  ]);

  const retryLast = useCallback(async (): Promise<{
    prompt: string;
    files: FileUIPart[];
    replaceLastExchange: NonNullable<ChatSubmission["replaceLastExchange"]>;
    pins?: ChatKnowledgePin[];
    selectedArtifact?: ChatArtifactSelection;
    asOf?: string;
    deepLimitMs?: number;
  } | null> => {
    const threadId = activeThread?.id;
    const capturedChat = chat;
    const capturedEpoch = chatScope.current.epoch;
    if (!threadId || isRunning || isStopping || retryGuard.current) return null;
    const assistantIndex = lastTurnMessageIndex(messages);
    const assistant = messages[assistantIndex];
    const requestIndex = lastTurnMessageIndex(messages, assistantIndex);
    const request = messages[requestIndex];
    if (!assistant || assistant.role !== "assistant" || (assistant.status !== "error" && assistant.status !== "aborted")) return null;
    if (!request || request.role !== "user" || (!request.content.trim() && !(request.attachments?.length))) return null;
    const ownsAttempt = () => chatScope.current.chat === capturedChat
      && chatScope.current.epoch === capturedEpoch
      && chatScope.current.threadId === threadId;
    retryGuard.current = true;
    try {
      // The SDK can still show a local user id. Read the saved pair by its
      // assistant id so the queued intent always names the SQLite exchange.
      const workspace = await bridge.loupistSelect(loupistId);
      const stored = workspace.threads.find((thread) => thread.id === threadId)?.messages ?? [];
      const storedAssistantIndex = lastTurnMessageIndex(stored);
      const storedAssistant = stored[storedAssistantIndex];
      const storedUser = stored[lastTurnMessageIndex(stored, storedAssistantIndex)];
      const nativeUserId = uiMessages[requestIndex]?.metadata?.native_message_id;
      if (storedAssistant?.id !== assistant.id || storedUser?.role !== "user"
        || (storedAssistant.status !== "error" && storedAssistant.status !== "aborted")
        || (nativeUserId !== undefined && nativeUserId !== storedUser.id)
        || storedUser.content.trim() !== request.content.trim()) {
        throw new Error(t("useLoupistChat.couldNotTryThatResponseAgain"));
      }
      const files: FileUIPart[] = [];
      for (const attachment of storedUser.attachments ?? []) {
        const inline = (attachment as typeof attachment & { url?: string }).url;
        const url = inline?.startsWith("data:") ? inline
          : (await bridge.chatAttachmentRead(loupistId, threadId, storedUser.id, attachment.id)).data_url;
        files.push({ type: "file", mediaType: attachment.media_type, filename: attachment.filename, url });
      }
      if (!ownsAttempt()) return null;
      const deepLimitMs = assistant.deep?.limitMs ?? assistant.turn_budget?.limitMs;
      const retryContext = storedUser.retry_context;
      return {
        prompt: storedUser.content,
        files,
        replaceLastExchange: { user_message_id: storedUser.id, assistant_message_id: storedAssistant.id },
        ...(retryContext?.pins ? { pins: retryContext.pins.map((pin) => ({ ...pin })) } : {}),
        ...(retryContext?.selected_artifact ? { selectedArtifact: { ...retryContext.selected_artifact } } : {}),
        ...(storedUser.as_of ? { asOf: storedUser.as_of } : {}),
        ...(deepLimitMs ? { deepLimitMs } : {}),
      };
    } catch (cause) {
      if (ownsAttempt()) setError(errorMessage(cause, t("useLoupistChat.couldNotTryThatResponseAgain")));
      return null;
    } finally {
      retryGuard.current = false;
    }
  }, [activeThread?.id, bridge, chat, loupistId, isRunning, isStopping, messages, uiMessages]);

  /**
   * Shows the version the host switched to. Both the SDK and the thread list
   * take its messages.
   */
  const replaceThread = useCallback((thread: ChatThread) => {
    pendingEditVersions.delete(chat);
    setMessages((current) => fromStoreKeepingAnswers(current, thread.messages));
    setThreads((current) => current.map((candidate) => candidate.id === thread.id
      ? { ...candidate, messages: thread.messages, versions: thread.versions ?? [], recovery_version_id: thread.recovery_version_id, updated_at: thread.updated_at }
      : candidate));
  }, [chat, setMessages, setThreads]);

  return {
    replaceThread,
    messages,
    messageKeys,
    isRunning,
    isStopping: isStopping || isSkipping,
    announcement: visibleAnnouncement,
    // A terminal assistant error has its own localized notice. Local operation
    // failures still belong beside the composer, including a failed retry.
    error: error ?? (waitingForMemory || lastMessageStatus === "error" ? null : chatError?.message ?? null),
    submit,
    steer,
    commitSteers,
    abort,
    retryLast,
  };
}
