import i18n from "@/i18n";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Chat } from "@ai-sdk/react";
import { commandErrorCode, errorMessage } from "../../lib/errors";
import { useLoupistChat } from "../../chat/useLoupistChat";
import { runningHandoffRun, useHostedRun, type WatchHostedRun } from "../../chat/useHostedRun";
import { useChatMap } from "../workspace/ChatMapContext";
import { stepEntityIds } from "../../chat/chatMapData";
import type { LoupistUIMessage } from "../../chat/ai-sdk";
import { usePendingSaves, withPendingSaves, type PendingSaves } from "../../chat/pendingSaves";
import type { RecoveredChatRun } from "../../chat/loupistRunRegistry";
import { isActionItem } from "../../chat/runStatus";
import { resolveDeepPlanPath } from "./deepResearch";
import { noteRateLimitAttempt, rateLimitAttempt } from "../../chat/rateLimitAttempts";
import type { ChatMessage, ChatThread, LoupistBridge } from "../../types";

const t = i18n.getFixedT(null, "chat");

/** Reports the chat as running once creating a thread or a parked send counts too. */
export function useReportChatRunning(running: boolean, onRunningChange?: (running: boolean) => void) {
  useEffect(() => { onRunningChange?.(running); }, [running, onRunningChange]);
}

export function useChatRunState({
  bridge,
  chat,
  loupistId,
  activeThread,
  threads,
  setThreads,
  recoveredRun,
  pendingSaves,
  botInboxRunId,
  onWatchHostedRun,
  onAbortRecoveredRun,
  onTurnComplete,
}: {
  bridge: LoupistBridge;
  chat: Chat<LoupistUIMessage>;
  loupistId: string;
  activeThread: ChatThread | undefined;
  threads: ChatThread[];
  setThreads: (value: ChatThread[] | ((current: ChatThread[]) => ChatThread[])) => void;
  recoveredRun?: RecoveredChatRun;
  pendingSaves?: PendingSaves;
  /** Admitted durable Bot inbox run currently executing on Home. */
  botInboxRunId?: string;
  onWatchHostedRun?: WatchHostedRun;
  onAbortRecoveredRun: () => void;
  onTurnComplete?: (message: ChatMessage, threadId: string) => void;
}) {
  const {
    messages,
    messageKeys,
    isRunning: localIsRunning,
    isStopping: localIsStopping,
    announcement: localStreamAnnouncement,
    error: localError,
    submit,
    steer,
    abort,
    retryLast,
    replaceThread,
  } = useLoupistChat({ bridge, chat, loupistId, activeThread, setThreads });
  const chatMap = useChatMap();
  const reportLive = chatMap?.reportLive;
  const lastMessage = messages.at(-1);
  const saving = lastMessage?.memorySaving;
  const saves = usePendingSaves(pendingSaves, loupistId, activeThread?.id);
  const savingMessages = useMemo(() => withPendingSaves(messages, saves), [messages, saves]);
  const replySaving = savingMessages.some((message) => message.memorySaving);
  const [skippingSaves, setSkippingSaves] = useState<ReadonlySet<string>>(() => new Set());
  const [skipError, setSkipError] = useState<string | null>(null);
  const skipSave = useCallback((runId: string) => {
    setSkipError(null);
    setSkippingSaves((current) => new Set([...current, runId]));
    void bridge.chatAbort(runId).catch((cause) => {
      // Refused because the save is already writing, or just ended: its receipt follows.
      const code = commandErrorCode(cause);
      if (code === "conflict" || code === "not_found") return;
      setSkippingSaves((current) => new Set([...current].filter((id) => id !== runId)));
      setSkipError(errorMessage(cause, t("memorySaving.skipFailed")));
    });
  }, [bridge]);
  const liveNames = localIsRunning && lastMessage ? stepEntityIds(lastMessage).join("\n") : "";
  useEffect(() => {
    const threadId = activeThread?.id;
    if (!reportLive || !threadId) return;
    reportLive(loupistId, threadId, liveNames ? liveNames.split("\n") : []);
    return () => reportLive(loupistId, threadId, []);
  }, [reportLive, loupistId, activeThread?.id, liveNames]);
  const activeRecoveredRun = localIsRunning ? undefined : recoveredRun;
  const handoffRunId = useMemo(() => runningHandoffRun(threads, activeThread?.id), [threads, activeThread?.id]);
  const isDurableHome = Boolean(activeThread?.home && activeThread.id === `home-${loupistId}`);
  const hostedRun = useHostedRun(
    onWatchHostedRun,
    activeThread?.id,
    activeThread?.home ? botInboxRunId : handoffRunId,
    isDurableHome && localIsRunning,
  );
  const isRunning = localIsRunning || Boolean(activeRecoveredRun) || hostedRun.pending;
  const completedTurnRef = useRef<string | null>(null);
  useEffect(() => {
    if (isRunning) {
      completedTurnRef.current = activeThread?.id ?? null;
      return;
    }
    if (!completedTurnRef.current || completedTurnRef.current !== activeThread?.id) return;
    const last = messages.at(-1);
    if (!last || last.role !== "assistant" || last.status === "streaming") return;
    completedTurnRef.current = null;
    if (last.status === "complete") onTurnComplete?.(last, activeThread.id);
  }, [activeThread?.id, isRunning, messages, onTurnComplete]);
  const streamAnnouncement = activeRecoveredRun
    ? activeRecoveredRun.abort_requested
      ? t("chatView.stoppingTheRecoveredResponse")
      : activeRecoveredRun.status === "reconciling"
        ? t("chatView.refreshingTheCompletedResponse")
        : t("chatView.loupistIsContinuingAResponseStartedBeforeReload")
    : localStreamAnnouncement;
  const error = activeRecoveredRun?.error ?? skipError ?? localError;
  const hostedRunId = hostedRun.pending ? hostedRun.runId : undefined;
  const recovering = Boolean(activeRecoveredRun);
  const abortActiveRun = useCallback(() => {
    if (localIsRunning) void abort();
    else if (recovering || !hostedRunId) onAbortRecoveredRun();
    // Still joining a hand-off's run: stop it by its id. Once joined, Stop works as for any reply.
    else void bridge.chatAbort(hostedRunId).catch(() => undefined);
  }, [abort, bridge, hostedRunId, localIsRunning, onAbortRecoveredRun, recovering]);
  const streamingAssistant = isRunning && lastMessage?.role === "assistant" && lastMessage.status === "streaming" ? lastMessage : undefined;
  const deepBudget = streamingAssistant?.turn_budget;
  const actions = deepBudget ? streamingAssistant.progress?.items.filter(isActionItem).reverse() : undefined;
  const deepStep = actions?.find((action) => action.status === "running") ?? actions?.[0];
  const deepPlanPath = deepBudget ? resolveDeepPlanPath(streamingAssistant.progress) : undefined;
  const deepWaitingRequestId = deepBudget
    ? (
        streamingAssistant.progress?.questions?.find((question) => question.state === "waiting")?.requestId
        ?? streamingAssistant.progress?.approvals?.find((approval) => approval.state === "waiting")?.requestId
      )
    : undefined;
  const deepWaiting = Boolean(deepWaitingRequestId);
  const runSupportsSteering = streamingAssistant?.supports_steering;
  // Record replaced busy responses after paint. A streaming snapshot keeps the last completion; this render only reads.
  useEffect(() => { noteRateLimitAttempt(chat, messages); }, [chat, messages]);
  return {
    messages, messageKeys, savingMessages, isRunning, localIsStopping, streamAnnouncement, error,
    submit, steer, retryLast, replaceThread, saving, replySaving, skipSave, skippingSaves,
    activeRecoveredRun, deepBudget, deepStep, deepPlanPath, deepWaiting, deepWaitingRequestId, runSupportsSteering, abortActiveRun,
    retryAttempt: rateLimitAttempt(chat, messages),
  };
}
