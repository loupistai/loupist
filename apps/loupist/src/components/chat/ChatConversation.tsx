import { BotStandingStrip } from "./BotStandingStrip";
import { botNewsDue } from "../../chat/morningMessage";
import { lastSeenAt, useCurrentVisit } from "../../app/loupistVisit";
import type { ChatVersionSummary } from "../../contracts/chat";
import i18n, { useTranslation } from "@/i18n";
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Conversation,
  ConversationContent,
} from "@/components/ai-elements/conversation";
import { ChatStatusPill, type ChatRunStatus } from "./ChatStatusPill";
import type { ChatArtifactRef, ChatMessage, ChatThread, GraphJobView } from "../../types";
import type { HomeHandoff, LoupistBridge, LoupistTemplateId, ResearchHandoffChoices } from "../../types";
import { revealFocused } from "../../lib/revealFocused";
import { ChatMessageCard } from "./ChatMessageCard";
import { TurnRevealProvider } from "./TurnProvider";
import type { ProviderErrorAction } from "./ChatErrorState";
import { QuoteAsk } from "./QuoteAsk";
import { useSelectedCitations } from "./useSelectedCitations";
import { MorningMessage } from "./MorningMessage";
import { BotGreeting } from "./BotGreeting";
import { ChatSurfaceProvider, type ChatSurface } from "./turnMotion";
import type { LoupistAvatarId } from "../../contracts/loupist";
import { ThreadDelivery } from "./ThreadDelivery";
import { BotScheduleTasks, useBotScheduleTasks } from "./BotScheduleTasks";
import { ThreadHandoff } from "./ThreadHandoff";
import { ThreadAlert } from "./ThreadAlert";
import { ThreadLink, type ResearchSessionLinkProps } from "./ThreadLink";
import { ThreadVocabulary } from "./ThreadVocabulary";
import { ThreadCards } from "./ThreadCards";
import { ChatDivider } from "./ChatDivider";
import { chatSeenAt, dividersBefore, firstNewSince, markChatSeen } from "../../chat/dividers";
import { lastTurnMessageIndex } from "../../chat/turnMessages";
import { scheduledDeliveryFailures } from "../../chat/scheduledDeliveryFailures";
import { projectTurnRequests } from "./attentionRecord";
import { useAttentionState } from "../../app/useAttention";
import { isLearningHandoffQuestion, learningHandoffPrompt, learningHandoffSubjectStart } from "../../chat/learningHandoff";
import { dedupeConversationScheduleReceipts } from "../../chat/scheduleReceipts";
import { Button } from "../ui/button";
import { useLearnRequests } from "../briefings/LearnRequest";
import { deepResearchOrigin, researchQuestion, keepLearningRequest } from "./deepResearch";
import { isRunningPhase, isSavingPhase, replyPhaseOf } from "../../chat/replyPhase";
import { botQueuedTurnKey } from "../../chat/submission";
import { buildDisplayTimeline, type DisplayEntry, type PendingSteer } from "../../chat/visibleSteers";
import { BotQueuedTurn, type BotQueueControls } from "./BotQueuedTurn";

function researchLinks(message: ChatMessage, threads: ReadonlyMap<string, ChatThread>): ResearchSessionLinkProps[] | undefined {
  const links = message.research_sessions?.length ? message.research_sessions
    : message.research_session_id ? [{ chatId: message.research_session_id }] : undefined;
  return links?.map(link => {
    const thread = threads.get(link.chatId);
    return {
      chatId: link.chatId,
      handoffId: thread?.research_handoff?.handoffId ?? ("handoffId" in link ? link.handoffId : undefined),
      title: thread?.title || ("title" in link ? link.title : undefined),
      status: thread?.research_handoff?.status ?? (thread?.handoff_run ? "running" : undefined),
    };
  });
}

const t = i18n.getFixedT(null, "chat");



/** The phase machine's word on a message of the list (`replyPhase.ts`); the list reads no status of its own. */
const replySaves = (message: ChatMessage | undefined) => { const phase = replyPhaseOf(message); return phase !== null && isSavingPhase(phase); };
/** The reply is still on its stream: at work, or saving there (a host-composed receipt). */
const replyRuns = (message: ChatMessage | undefined) => { const phase = replyPhaseOf(message); return phase !== null && (isRunningPhase(phase) || isSavingPhase(phase) && message?.status === "streaming"); };
/** A stored reply whose save waits on its own: it shows its own Skip saving. */
const savesOnItsOwn = (message: ChatMessage) => replySaves(message) && message.status !== "streaming";

type Props = {
  /** Adds a phrase selected in an answer to the composer as a quote chip. */
  onQuote?: (messageId: string, text: string) => void;
  active?: boolean;
  messages: ChatMessage[];
  messageKeys: string[];
  loupistId: string;
  chatId?: string;
  loupistName: string;
  /** The Loupist's face; Bot's messages carry it. */
  loupistAvatar?: LoupistAvatarId;
  workspacePath?: string;
  progressFocus?: string | null;
  /** The Loupist's conversations, to name the one a saving reply waits for. */
  threads?: readonly ChatThread[];
  /** Skips one reply's pending save, by its run (a reply's own Skip saving). */
  onSkipSave?: (runId: string) => void;
  /** Saves whose skip was asked for and has not resolved yet. */
  skippingSaves?: ReadonlySet<string>;
  timeline?: ChatThread["timeline"];
  pendingSteers?: readonly PendingSteer[];
  onReadWorldJob?: (jobId: string) => Promise<GraphJobView>;
  onWorldChanged?: () => void;
  onSuggestion: (suggestion: string) => void;
  /** Unsent composer text, read when Compare results adds its request. */
  composerText?: () => string;
  /** False with no AI account: the first-visit checklist asks to connect one. */
  accountConnected?: boolean;
  onConnectAccount?: () => void;
  onOpenFollowing?: () => void;
  /** Puts an inline chart in the next question. */
  onAskArtifact?: (artifact: ChatArtifactRef) => void;
  onReadAttachment: (
    messageId: string,
    attachmentId: string,
  ) => Promise<string>;
  mentionSkills?: ReadonlyArray<{ id: string; name: string; source?: string }>;
  mentionPlugins?: ReadonlyArray<{ id: string; name: string }>;
  /** Edit forks (X18): editing a sent message starts a new version from it. */
  onEditUser?: (message: ChatMessage, index: number) => void;
  /** The other versions of this chat's tail, and how to show one. */
  versions?: ChatVersionSummary[];
  /** Empty legacy edit fork recovery target (`ChatThreadDto.recovery_version_id`). */
  recoveryVersionId?: string;
  onSwitchVersion?: (versionId: string) => void;
  onRetry?: () => void;
  /** A provider id to its display name, for failed answers (X11). */
  providerLabel?: (providerId?: string) => string | undefined;
  /** Busy answers in a row in this Chat (X11 countdown). */
  retryAttempt?: number;
  /** An account action from the newest failed answer (Reconnect, Use an API key, Manage usage…). */
  onProviderAction?: (action: ProviderErrorAction, provider: string | undefined) => void;
  bridge?: LoupistBridge;
  /** The active run, for the status pill shown while the reader is scrolled up. */
  run?: ChatRunStatus;
  /** The Loupist's home Thread: results arrive here and the morning message closes it. */
  home?: boolean;
  /** An empty topic Chat offers starter questions unless its composer already holds a question (Look back). */
  offerQuestions?: boolean;
  /** The Loupist's template: a class Loupist's first morning message names the connections it works best with. */
  loupistTemplate?: LoupistTemplateId;
  /** The composer's run choices, read when a link's "Look into it" starts research. */
  composerChoices?: () => ResearchHandoffChoices;
  onResearchStarted?: (chatId: string) => Promise<boolean>;
  /** Continue the session's last deep research reply; absent where the session cannot. */
  onDeepContinue?: () => void;
  /** Why Continue cannot go (no AI account); it stays visible, disabled, with this under it. */
  deepContinueBlocked?: string;
  /** Bot's queued follow-ups, rendered as trailing timeline turns rather than a composer drawer. */
  botQueue?: BotQueueControls;
  /** Explicit monotonic counter incremented only on local user sends/follow-ups (never on queue hydration or removal). */
  sendScrollToken?: number;
};

export const ChatConversation = memo(function ChatConversation({
  onQuote,
  active = true,
  messages,
  messageKeys,
  loupistId,
  chatId,
  loupistName,
  loupistAvatar,
  workspacePath,
  progressFocus,
  threads,
  onSkipSave,
  skippingSaves,
  timeline,
  pendingSteers,
  onReadWorldJob,
  onWorldChanged,
  onSuggestion,
  composerText,
  accountConnected,
  onConnectAccount,
  onOpenFollowing,
  onAskArtifact,
  onReadAttachment,
  mentionSkills,
  mentionPlugins,
  onEditUser,
  versions = [],
  recoveryVersionId,
  onSwitchVersion,
  onRetry,
  providerLabel,
  retryAttempt,
  onProviderAction,
  bridge,
  run,
  home = false,
  offerQuestions = true,
  loupistTemplate,
  composerChoices,
  onResearchStarted,
  onDeepContinue,
  deepContinueBlocked,
  botQueue,
  sendScrollToken,
}: Props) {
  useTranslation("chat");
  useSelectedCitations(active);
  // Edit forks (X18): the versions that part from the chat at a sent message, nearest first.
  const versionAt = (index: number, direction: "earlier" | "later", show: (versionId: string) => void) => {
    const anchor = index > 0 ? messages[index - 1]!.id : null;
    const shownAt = Date.parse(messages[index]!.created_at);
    const candidates = versions.filter((version) => version.after_message_id === anchor
      && (direction === "earlier" ? version.first_message_at_ms < shownAt : version.first_message_at_ms > shownAt));
    if (!candidates.length) return undefined;
    const nearest = candidates.reduce((best, version) => (direction === "earlier"
      ? version.first_message_at_ms > best.first_message_at_ms
      : version.first_message_at_ms < best.first_message_at_ms) ? version : best);
    return () => show(nearest.id);
  };
  // "New since you left" (X5): answers that finished after the user last had this chat in view.
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const editUser = useCallback((message: ChatMessage) => {
    const index = messagesRef.current.findIndex(item => item.id === message.id);
    if (index >= 0) onEditUser?.(message, index);
  }, [onEditUser]);
  const [newSinceId, setNewSinceId] = useState<string | undefined>(() => chatId && active ? firstNewSince(messages, chatSeenAt(chatId)) : undefined);
  const clearNewSince = useCallback(() => {
    setNewSinceId(undefined);
    if (chatId) markChatSeen(chatId);
  }, [chatId]);
  useEffect(() => {
    if (!chatId) return undefined;
    // Coming back shows what finished meanwhile; leaving records what was seen.
    if (active) {
      const pending = firstNewSince(messagesRef.current, chatSeenAt(chatId));
      if (pending) setNewSinceId(pending);
    }
    const onVisibility = () => {
      if (!active) return;
      if (document.visibilityState === "hidden") markChatSeen(chatId);
      else {
        const pending = firstNewSince(messagesRef.current, chatSeenAt(chatId));
        if (pending) setNewSinceId(pending);
      }
    };
    // A visible window behind another app still shows this chat: losing focus is not leaving.
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      if (active) markChatSeen(chatId);
    };
  }, [active, chatId]);
  // Sending a message answers what was new.
  const lastUserIndex = messages.reduce((last, message, index) => message.role === "user" && !message.steer ? index : last, -1);
  const newSinceIndex = newSinceId ? messages.findIndex((message) => message.id === newSinceId) : -1;
  useEffect(() => {
    if (newSinceId && lastUserIndex > newSinceIndex) clearNewSince();
  }, [clearNewSince, lastUserIndex, newSinceId, newSinceIndex]);
  // Once the user writes in the Thread this visit, the morning news has been answered.
  const [visitStartMs] = useState(() => Date.now());
  const hasUserMessage = lastUserIndex >= 0;
  const repliedThisVisit = messages.some((message) => message.role === "user" && Date.parse(message.created_at) > visitStartMs);
  const contentRef = useRef<HTMLDivElement>(null);
  const deliveredRunIds = useMemo(() => messages.flatMap(message => message.delivery ? [message.delivery.run_id] : []), [messages]);
  // Home shown again (back from Following, Settings…): the checklist reads its steps again.
  const [wasActive, setWasActive] = useState(active);
  const [homeRevision, setHomeRevision] = useState(0);
  if (active !== wasActive) {
    setWasActive(active);
    if (active) setHomeRevision(homeRevision + 1);
  }
  const lastWrote = lastUserIndex >= 0 ? Date.parse(messages[lastUserIndex]!.created_at) : Number.NaN;
  const morning = (mode: "news" | "questions") => bridge ? <MorningMessage
    key={`${loupistId}:${mode}`}
    mode={mode}
    bridge={bridge}
    loupistId={loupistId}
    loupistName={loupistName}
    onAsk={onSuggestion}
    lastWroteAtMs={Number.isFinite(lastWrote) ? lastWrote : undefined}
    refreshRevision={homeRevision}
    template={loupistTemplate}
  /> : null;
  // Bot is a conversation with the Loupist: its face, bubbles and the greeting. A research session stays a document.
  const surface = useMemo<ChatSurface>(() => home ? { kind: "bot", loupist: { id: loupistId, name: loupistName, avatar: loupistAvatar } } : { kind: "session" },
    [home, loupistId, loupistName, loupistAvatar]);
  const greeting = bridge ? <BotGreeting key={loupistId} bridge={bridge} loupistId={loupistId} loupist={{ id: loupistId, name: loupistName, avatar: loupistAvatar }}
    onAsk={onSuggestion} accountConnected={accountConnected} onConnectAccount={onConnectAccount} onOpenFollowing={onOpenFollowing} refreshRevision={homeRevision} /> : null;
  // Lock each rendered message id to its first assigned React key for this visit so
  // delayed bot_inbox hydration never changes a saved message's key and never remounts
  // an existing user bubble with `data-entering`. Queued items settling into messages
  // still inherit `botQueuedTurnKey(clientUuid)` when their message id first arrives.
  const [lockedMessageKeys, setLockedMessageKeys] = useState<ReadonlyMap<string, string>>(() => {
    const initial = new Map<string, string>();
    messages.forEach((message, index) => {
      const mappedUuid = home ? botQueue?.userMessageToClientUuid?.get(message.id) : undefined;
      initial.set(message.id, mappedUuid ? botQueuedTurnKey(mappedUuid) : (messageKeys[index] ?? message.id));
    });
    return initial;
  });
  const effectiveMessageKeys = useMemo(() => messages.map((message, index) => {
    const locked = lockedMessageKeys.get(message.id) ?? lockedMessageKeys.get(`pending-sdk:${messageKeys[index]}`);
    if (locked !== undefined) return locked;
    // The SDK keeps its key when the host replaces the provisional message id at settlement.
    const prompt = messages[index - 1];
    if (message.status === "streaming" && message.role === "assistant" && run?.running
        && prompt?.role === "user" && !prompt.steer) {
      return `pending-reply:${lockedMessageKeys.get(prompt.id) ?? messageKeys[index - 1] ?? prompt.id}`;
    }
    const mappedUuid = home ? botQueue?.userMessageToClientUuid?.get(message.id) : undefined;
    return mappedUuid ? botQueuedTurnKey(mappedUuid) : (messageKeys[index] ?? message.id);
  }), [botQueue?.userMessageToClientUuid, home, lockedMessageKeys, messageKeys, messages, run?.running]);
  const unlockedEntries = messages
    .map((message, index) => [message.id, effectiveMessageKeys[index]!, messageKeys[index]] as const)
    .filter(([id]) => !lockedMessageKeys.has(id));
  if (unlockedEntries.length > 0) {
    const next = new Map(lockedMessageKeys);
    for (const [id, key, sdkKey] of unlockedEntries) {
      next.set(id, key);
      if (sdkKey && key.startsWith("pending-reply:")) next.set(`pending-sdk:${sdkKey}`, key);
    }
    setLockedMessageKeys(next);
  }
  const latestPromptKey = effectiveMessageKeys[lastUserIndex] ?? messages[lastUserIndex]?.id ?? "";
  // Messages already here when the thread opened are drawn settled; a question sent now rises in.
  const [openedMessageIds] = useState(() => new Set(messages.map((message) => message.id)));
  const [openedWith] = useState(() => new Set(effectiveMessageKeys));
  const last = messages.at(-1);
  const admittedKeySet = useMemo(() => new Set(effectiveMessageKeys), [effectiveMessageKeys]);
  const admittedMessageIds = useMemo(() => new Set(messages.map((message) => message.id)), [messages]);
  const visibleBotQueued = useMemo(() => {
    if (!home || !botQueue) return [];
    return botQueue.items.filter((item) => {
      if (admittedKeySet.has(botQueuedTurnKey(item.id))) return false;
      if (item.userMessageId && admittedMessageIds.has(item.userMessageId)) return false;
      if (
        (item.inboxState === "admitted"
          || item.inboxState === "completed"
          || item.inboxState === "stopped"
          || item.inboxState === "failed")
        && !item.text
        && !(item.attachmentCount && item.attachmentCount > 0)
        && item.files.length === 0
      ) {
        return false;
      }
      return true;
    });
  }, [admittedKeySet, admittedMessageIds, botQueue, home]);
  const interruptedUserMessageIds = useMemo(() => {
    const ids = new Set<string>();
    if (!home || !botQueue) return ids;
    for (const item of botQueue.items) {
      if (item.inboxState === "interrupted" && item.userMessageId && admittedMessageIds.has(item.userMessageId)) {
        ids.add(item.userMessageId);
      }
    }
    return ids;
  }, [admittedMessageIds, botQueue, home]);
  const firstHeldId = useMemo(() => {
    const explicitHeld = visibleBotQueued.find((item) => item.inboxState === "held");
    if (explicitHeld) return explicitHeld.id;
    return botQueue?.holdReason ? visibleBotQueued[0]?.id : undefined;
  }, [botQueue?.holdReason, visibleBotQueued]);
  // Queued Bot bubbles already sat in this turn slot before admission; suppress `data-entering` on settlement
  // so the admitted user article never replays its rise-in animation.
  const [seenQueuedKeys, setSeenQueuedKeys] = useState<ReadonlySet<string>>(
    () => new Set(visibleBotQueued.map((item) => botQueuedTurnKey(item.id))),
  );
  const unseenQueuedKeys = visibleBotQueued
    .map((item) => botQueuedTurnKey(item.id))
    .filter((key) => !seenQueuedKeys.has(key));
  if (unseenQueuedKeys.length > 0) {
    setSeenQueuedKeys(new Set([...seenQueuedKeys, ...unseenQueuedKeys]));
  }
  const { snapshot, items: attention } = useAttentionState(bridge);
  const inThread = attention.filter(item => item.loupistId === loupistId && item.chatId === chatId);
  const waitingQuestion = inThread.some(item => item.kind === "question");
  const waitingApproval = inThread.some(item => item.kind === "interactiveApproval");
  const scrollPromptKey = home && sendScrollToken !== undefined
    ? `bot-send:${sendScrollToken}`
    : latestPromptKey;
  // The reply's shell appears as soon as the question is sent, before the host starts (DIRECTION 5.1).
  const shellAt = run?.running && last?.role === "user" && !last.steer ? latestPromptKey : "";
  const shell = useMemo<ChatMessage | null>(() => shellAt
    ? { id: `pending-reply:${shellAt}`, role: "assistant", status: "streaming", content: "", created_at: new Date().toISOString() }
    : null, [shellAt]);
  const latestReply = last?.role === "assistant" ? last : shell ?? undefined;
  const statusMessage = useMemo(() => latestReply && bridge ? projectTurnRequests(latestReply, chatId, loupistId, snapshot, messages[lastUserIndex]?.id) : latestReply,
    [bridge, chatId, lastUserIndex, latestReply, loupistId, messages, snapshot]);
  const turns = useMemo(() => turnGroups(buildDisplayTimeline(
    shell ? [...messages, shell] : messages,
    shell ? [...effectiveMessageKeys, shell.id] : effectiveMessageKeys,
    timeline,
    pendingSteers,
  )), [effectiveMessageKeys, messages, pendingSteers, shell, timeline]);
  const dedupedScheduleReceipts = useMemo(() => dedupeConversationScheduleReceipts(messages), [messages]);
  // A link's latest research: a session still at work, else the last one Bot posted.
  const researchThreads = useMemo(() => new Map((threads ?? [])
    .filter(thread => home && thread.loupist_id === loupistId && !thread.home)
    .map(thread => [thread.id, thread])), [home, loupistId, threads]);
  const linkResearch = useMemo(() => {
    const research = new Map<string, HomeHandoff>();
    const current = new Map<string, number>();
    const posted = new Set<string>();
    for (const { handoff, created_at } of messages) {
      if (!handoff?.connectionId) continue;
      posted.add(handoff.handoffId);
      const finishedAt = Date.parse(created_at);
      if ((current.get(handoff.connectionId) ?? -Infinity) > finishedAt) continue;
      current.set(handoff.connectionId, finishedAt);
      research.set(handoff.connectionId, handoff);
    }
    for (const thread of researchThreads.values()) {
      const state = thread.research_handoff;
      const connectionId = state?.connectionId ?? thread.handoff_run?.connection_id;
      const handoffId = state?.handoffId ?? thread.handoff_run?.handoff_id;
      if (!connectionId || !handoffId || posted.has(handoffId)) continue;
      const createdAt = state?.createdAtMs ?? Date.parse(thread.updated_at);
      // A different occurrence can start in the millisecond the previous one finished.
      // Its own result, when present, already took precedence via the posted handoff ID.
      if ((current.get(connectionId) ?? -1) > createdAt) continue;
      current.set(connectionId, createdAt);
      research.set(connectionId, {
        handoffId, chatId: thread.id, title: thread.title, connectionId,
        status: state?.status ?? "running",
      });
    }
    return research;
  }, [messages, researchThreads]);
  // The latest turn keeps a viewport of room below its question while it is the one being read.
  const reserve = Boolean(shell) || replyRuns(last) || (lastUserIndex >= 0 && !openedWith.has(latestPromptKey));
  const lastAssistantIndex = messages.reduce((last, message, index) => (message.role === "assistant" ? index : last), -1);
  // Deep research offers nothing while a reply runs; Continue is for the session's last reply only, as the host requires.
  const learnRequests = useLearnRequests();
  const deepIdle = !run?.running;
  const keepLearning = (index: number) => {
    if (!chatId || !learnRequests || learnRequests.block === "loading" || !deepIdle) return undefined;
    const origin = deepResearchOrigin(chatId, messages, index, messages[index]?.deep?.primaryReportRef);
    const request = origin && messages.find(m => m.id === origin.origin_user_message_id);
    if (!request) return undefined;
    return (reportTitle: string | undefined) => learnRequests.ask(keepLearningRequest({
      subjects: [], openQuestions: [], question: researchQuestion(request.content), reportTitle: origin.report_artifact_ref?.title ?? reportTitle,
    }));
  };
  const keepLearningBlocked = learnRequests?.block === "noAccount" ? i18n.t("briefings:schedule.learning.entry.noAccount")
    : learnRequests?.block === "memoryOff" ? i18n.t("briefings:schedule.learning.entry.memoryOff") : undefined;
  // Editing a request sets aside every reply after it; one still saving to Memory waits for its receipt.
  const lastSavingIndex = messages.reduce((last, message, index) => (replySaves(message) ? index : last), -1);
  // The user's question each answer replies to, offered again by a setup card once the connection is ready.
  const previousQuestions = useMemo(() => {
    let question: string | undefined;
    return messages.map((message) => {
      if (message.role === "user" && !message.steer) question = message.content;
      return question;
    });
  }, [messages]);
  // A scheduled run's request is run again by its task, not sent again as the user's turn.
  const lastTurnIndex = lastTurnMessageIndex(messages);
  const lastRequest = messages[lastTurnMessageIndex(messages, lastTurnIndex)];
  const lastRequestScheduled = lastRequest?.role === "user" ? lastRequest.scheduled : undefined;
  const visit = useCurrentVisit(loupistId);
  const botTasks = useBotScheduleTasks(bridge, loupistId);
  const deliveryFailures = useMemo(() => scheduledDeliveryFailures(messages, threads, loupistId), [messages, threads, loupistId]);
  const needsLearningHandoffSources = home && messages.some(message => {
    if (message.learning_question) return false;
    const prompt = learningHandoffPrompt(message);
    return prompt != null && learningHandoffSubjectStart(prompt) >= 0;
  });
  const learningHandoffSources = useMemo(() => {
    const sources = new Map<string, string>();
    if (!needsLearningHandoffSources) return sources;
    for (const thread of threads ?? []) {
      if (thread.home || thread.loupist_id !== loupistId) continue;
      for (const message of thread.messages) {
        if (message.role !== "assistant") continue;
        for (const receipt of message.schedule_receipts ?? []) {
          if (isLearningHandoffQuestion(receipt)) sources.set(receipt.task_id, message.id);
        }
      }
    }
    return sources;
  }, [needsLearningHandoffSources, loupistId, threads]);
  const seenBeforeVisit = lastSeenAt(loupistId);
  const awaySince = Number.isFinite(lastWrote) ? Math.max(seenBeforeVisit ?? 0, lastWrote) : seenBeforeVisit;
  const grouped = home && !repliedThisVisit && !visit?.active && awaySince !== undefined && botNewsDue(awaySince, visit?.openedAtMs ?? visitStartMs)
    ? messages.filter(message => message.delivery && !message.offers?.length && !message.ask && message.delivery.finished_at_ms > awaySince && message.delivery.finished_at_ms < (visit?.openedAtMs ?? visitStartMs)).reverse()
    : [];
  const groupedIds = new Set(grouped.map(message => message.id));
  const deliveryKey = JSON.stringify([deliveredRunIds, grouped.length > 1 ? [...groupedIds] : []]);
  useEffect(() => {
    const content = contentRef.current;
    if (!home || !active || !bridge || !content || typeof IntersectionObserver === "undefined") return;
    const cards = [...content.querySelectorAll<HTMLElement>("[data-delivery-run]")];
    if (!cards.length) return;
    const timers = new Map<HTMLElement, number>();
    const visible = new Set<HTMLElement>();
    const writing = new Set<HTMLElement>();
    const read = new Set<HTMLElement>();
    let mounted = true;
    const stopTimer = (card: HTMLElement) => {
      window.clearTimeout(timers.get(card));
      timers.delete(card);
    };
    const canRead = (card: HTMLElement) => mounted && !document.hidden && visible.has(card) && content.contains(card)
      && !card.closest("details:not([open]), [hidden], [inert], [aria-hidden=true]");
    const schedule = (card: HTMLElement, delay: number) => {
      if (timers.has(card) || writing.has(card) || read.has(card)) return;
      timers.set(card, window.setTimeout(async () => {
        timers.delete(card);
        if (!canRead(card) || !card.dataset.deliveryRun) return;
        writing.add(card);
        try {
          await bridge.inboxMarkRead({ loupistId, runIds: [card.dataset.deliveryRun] });
          if (mounted) { read.add(card); observer.unobserve(card); }
        } catch {
          // Keep a failed host acknowledgment observable and retry only while the run stays in view.
        } finally {
          writing.delete(card);
          if (!read.has(card) && canRead(card)) schedule(card, Math.min(delay * 2, 30_000));
        }
      }, delay));
    };
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const card = entry.target as HTMLElement;
        if (entry.isIntersecting && entry.intersectionRatio >= 0.01 && !document.hidden) {
          visible.add(card);
          schedule(card, 1000);
        } else {
          visible.delete(card);
          stopTimer(card);
        }
      }
    }, { threshold: 0.01 });
    const observe = () => {
      observer.disconnect();
      visible.clear();
      for (const card of timers.keys()) stopTimer(card);
      if (!document.hidden) cards.filter(card => !read.has(card)).forEach(card => observer.observe(card));
    };
    observe();
    document.addEventListener("visibilitychange", observe);
    return () => {
      mounted = false;
      observer.disconnect();
      for (const card of timers.keys()) stopTimer(card);
      document.removeEventListener("visibilitychange", observe);
    };
  }, [home, active, bridge, loupistId, deliveryKey]);
  const dividerKey = JSON.stringify(messages.map(({ id, created_at }) => [id, created_at]));
  const dividerDay = new Date().toDateString();
  // Bot keeps the day between messages; "new since you left" belongs to research sessions read later.
  const dividers = useMemo(() => messages.map((_, index) => dividersBefore(messages, index, newSinceId).filter((divider) => !home || divider.kind !== "new")),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- dividers read only ids/timestamps; streaming text does not change a date boundary.
    [dividerKey, dividerDay, newSinceId, i18n.language, home]);
  return (
    <ChatSurfaceProvider value={surface}><BotScheduleTasks.Provider value={botTasks}>
    {home && <BotStandingStrip tasks={botTasks.tasks} accountConnected={accountConnected} loupist={{ id: loupistId, name: loupistName, avatar: loupistAvatar }} />}
    <Conversation
      className="message-scroll"
      data-surface={home ? "bot" : undefined}
      onFocus={revealFocused}
      aria-label={t("chatConversation.conversation")}
      aria-relevant="additions"
      aria-live={home ? undefined : "off"}
      scrollResetKey={scrollPromptKey}
      running={Boolean(run?.running) || replyRuns(last)}
      followBottomOnSend={home}
      autoScroll={messages.length > 0 || visibleBotQueued.length > 0}
      footer={messages.length > 0 ? <ChatStatusPill message={statusMessage} run={run} /> : null}
    >
      {onQuote && active ? <QuoteAsk onQuote={onQuote} /> : null}
      <ConversationContent ref={contentRef} className="conversation-content">
        {!messages.length && !visibleBotQueued.length ? (
          // Empty legacy edit fork recovery when `recovery_version_id` is present; otherwise empty Bot greets and empty session offers questions.
          recoveryVersionId && onSwitchVersion ? (
            <div className="chat-fork-recovery" role="status">
              <Button type="button" variant="outline" size="sm" onClick={() => onSwitchVersion(recoveryVersionId)}>
                {t("chatBranch.earlierVersion")}
              </Button>
            </div>
          ) : home ? greeting : offerQuestions ? morning("questions") : null
        ) : (<>
          {[
            ...turns.map((turn, turnIndex) => {
            const latestTurn = turnIndex === turns.length - 1;
            const turnUserMessage = turn.start !== null ? messages[turn.start] : undefined;
            const turnHasSettledReply = turn.entries.some(({ message: candidate }) => {
              return candidate?.role === "assistant" && (candidate.status === "complete" || candidate.status === "error");
            });
            const showInterruptedNote = Boolean(
              turnUserMessage
              && interruptedUserMessageIds.has(turnUserMessage.id)
              && !turnHasSettledReply
              && !(latestTurn && shell),
            );
            return <section key={turn.start === null ? "lead" : effectiveMessageKeys[turn.start] ?? messages[turn.start]?.id} className="turn" data-turn=""
              data-turn-latest={latestTurn || undefined} data-turn-reserve={(!home && latestTurn && reserve && visibleBotQueued.length === 0) || undefined}>
          <TurnRevealProvider>{turn.entries.map((entry) => {
            const { message, index } = entry;
            if (grouped.length > 1 && groupedIds.has(message.id)) return null;
            const answerSlice = entry.kind === "answer_segment" ? entry.slice : undefined;
            const primary = !answerSlice || answerSlice.isFinalSegment;
            return <Fragment key={entry.key}>
            {!message.steer && (!answerSlice || answerSlice.first) && dividers[index]?.map((divider) => <ChatDivider key={divider.kind} divider={divider} onPassed={divider.kind === "new" ? clearNewSince : undefined} />)}
            {message.vocabulary ? (
            <ThreadVocabulary message={message} bridge={bridge} loupistId={loupistId} loupistName={loupistName} />
          ) : message.link ? (
            <ThreadLink message={message} bridge={bridge} loupistId={loupistId} loupistName={loupistName} composerChoices={composerChoices}
              research={linkResearch.get(message.link.connectionId)} onResearchStarted={onResearchStarted} />
          ) : message.alert ? (
            <ThreadAlert message={message} bridge={bridge} loupistId={loupistId} loupistName={loupistName} />
          ) : message.delivery ? (
            <ThreadDelivery message={message} failureKind={deliveryFailures.get(message.id)} loupistName={loupistName} />
          ) : message.handoff ? (
            <ThreadHandoff message={message} loupistName={loupistName} />
          ) : isStandaloneCardPost(message) ? (
            <ThreadCards host message={message} bridge={bridge} loupistId={loupistId} loupistName={loupistName} />
          ) : (
            <ChatMessageCard
              bridge={bridge}
              active={active}
              message={message}
              sourceMessageId={turnUserMessage?.id}
              scheduleReceipts={message.role === "assistant" ? dedupedScheduleReceipts[index] : undefined}
              learningHandoffSource={learningHandoffSources.get(message.id)}
              blockingChat={message.memorySaving?.blocking_chat_id ? threads?.find(thread => thread.id === message.memorySaving?.blocking_chat_id) : undefined}
              // A reply whose stream has ended carries its own Skip saving; a live one has the composer's.
              onSkipSave={savesOnItsOwn(message) ? onSkipSave : undefined}
              skippingSave={Boolean(message.memorySaving && skippingSaves?.has(message.memorySaving.run_id))}
              loupistAvatar={message.role === "bot_handoff" ? loupistAvatar : undefined}
              researchSessions={home && message.role === "assistant" ? researchLinks(message, researchThreads) : undefined}
              loupistId={loupistId}
              chatId={chatId}
              loupistName={loupistName}
              workspacePath={workspacePath}
              progressFocus={progressFocus}
              answerSlice={answerSlice}
              steerState={entry.kind === "pending_steer" ? "queued" : message.steer ? "delivered" : undefined}
              stopping={(message === shell || index === messages.length - 1) && Boolean(run?.stopping)}
              onNextStep={primary && index === messages.length - 1 && message.role === "assistant" && message.status === "complete" ? onSuggestion : undefined}
              onFillComposer={message.role === "assistant" ? onSuggestion : undefined}
              composerText={composerText}
              previousQuestion={message.role === "assistant" ? previousQuestions[index] : undefined}
              onReadWorldJob={onReadWorldJob}
              onWorldChanged={onWorldChanged}
              onAskArtifact={onAskArtifact}
              // Run flags reach only the cards that use them, so a send or a commit redraws no other answer.
              askArtifactDisabled={hasCards(message) && run?.running && !replySaves(last)}
              onReadAttachment={onReadAttachment}
              mentionSkills={mentionSkills}
              mentionPlugins={mentionPlugins}
              // A chosen action has no words of the user's to edit.
              onEditUser={message.role === "user" && !message.steer && !message.handoff_action && !message.scheduled && onEditUser ? editUser : undefined}
              editDisabled={message.role === "user" && (Boolean(run?.running) || index < lastSavingIndex)}
              onEarlierVersion={message.role === "user" && !message.steer && onSwitchVersion ? versionAt(index, "earlier", onSwitchVersion) : undefined}
              onLaterVersion={message.role === "user" && !message.steer && onSwitchVersion ? versionAt(index, "later", onSwitchVersion) : undefined}
              onRetry={message.role === "assistant" && index === lastTurnIndex && (message.status === "error" || message.status === "aborted") && lastRequest?.role === "user" && !lastRequestScheduled ? onRetry : undefined}
              scheduledRetry={message.role === "assistant" && index === lastTurnIndex && (message.status === "error" || message.status === "aborted") ? lastRequestScheduled : undefined}
              latest={message.role === "assistant" ? index === lastAssistantIndex : index === lastUserIndex}
              providerName={message.status === "error" ? providerLabel?.(message.execution_model?.provider) : undefined}
              retryAttempt={index === messages.length - 1 ? retryAttempt : undefined}
              onProviderAction={index === messages.length - 1 ? onProviderAction : undefined}
              note={message.role === "assistant" && message.replaced_model && message.execution_model?.name
                ? t("chatError.modelGone", { old: message.replaced_model, new: message.execution_model.name })
                : undefined}
              entering={message.role === "user" && !message.steer && !openedMessageIds.has(message.id) && !openedWith.has(effectiveMessageKeys[index] ?? message.id) && !seenQueuedKeys.has(effectiveMessageKeys[index] ?? message.id)}
              onDeepContinue={deepIdle && index === lastAssistantIndex ? onDeepContinue : undefined}
              deepContinueBlocked={deepContinueBlocked}
              // Suppress generic Keep learning whenever this answer already originated a learning handoff (across all resolution states).
              onDeepKeepLearning={message.deep && !message.schedule_receipts?.some(isLearningHandoffQuestion) ? keepLearning(index) : undefined}
              deepKeepLearningBlocked={keepLearningBlocked}
            />
          )}
          {(message.delivery || message.handoff) && (message.offers?.length || message.ask)
            ? <ThreadCards message={message} bridge={bridge} loupistId={loupistId} loupistName={loupistName} /> : null}
          </Fragment>; })}</TurnRevealProvider>
            {showInterruptedNote ? (
              <p className="bot-interrupted-note" role="status" data-bot-interrupted-recovery="">
                {t("botQueued.interruptedRecovery")}
              </p>
            ) : null}
          </section>; }),
            ...visibleBotQueued.map((item) => {
              const modelName = item.modelProfileId ? botQueue?.models.find((model) => model.id === item.modelProfileId)?.name ?? null : "";
              return (
                <section
                  key={botQueuedTurnKey(item.id)}
                  className="turn"
                  data-turn=""
                  data-bot-queued=""
                  data-bot-queued-state={item.inboxState ?? "queued"}
                >
                  <BotQueuedTurn
                    item={item}
                    isFirstHeld={item.id === firstHeldId}
                    modelName={modelName}
                    holdReason={botQueue?.holdReason}
                    offline={Boolean(botQueue?.offline)}
                    canSendNow={Boolean(botQueue?.canSendNow)}
                    claiming={botQueue?.claimingId === item.id || item.inboxState === "claiming" || item.inboxState === "admitted"}
                    editDraft={botQueue?.editingDrafts && Object.prototype.hasOwnProperty.call(botQueue.editingDrafts, item.id) ? botQueue.editingDrafts[item.id] : undefined}
                    waitingQuestion={item.id === (firstHeldId ?? visibleBotQueued[0]?.id) && waitingQuestion}
                    waitingApproval={item.id === (firstHeldId ?? visibleBotQueued[0]?.id) && waitingApproval}
                    onBeginEdit={botQueue?.onBeginEdit ? () => botQueue.onBeginEdit!(item.id) : undefined}
                    onEditDraftChange={botQueue?.onEditDraftChange ? (draft) => botQueue.onEditDraftChange!(item.id, draft) : undefined}
                    onCancelEdit={botQueue?.onCancelEdit ? () => botQueue.onCancelEdit!(item.id) : undefined}
                    onEdit={(text) => botQueue?.onEdit(item.id, text)}
                    onRemove={() => botQueue?.onRemove(item.id)}
                    onSendNow={() => botQueue?.onSendNow(item.id)}
                  />
                </section>
              );
            }),
          ]}
          {grouped.length > 1 && <details className="bot-away-block">
            <summary>{t("thread.awayResults", { count: grouped.length })}</summary>
            {grouped.map(message => <ThreadDelivery key={message.id} message={message} failureKind={deliveryFailures.get(message.id)} loupistName={loupistName} />)}
          </details>}
          {/* Bot greets only when empty; morning news remains eligible for non-empty threads with user messages on return visits. */}
          {home && hasUserMessage && !repliedThisVisit ? morning("news") : null}
        </>)}
        {/* The first selectable point after the thread: a drag below the last message ends here (chat.css). */}
        <div className="thread-selection-end" aria-hidden="true" />
      </ConversationContent>
    </Conversation>
    </BotScheduleTasks.Provider></ChatSurfaceProvider>
  );
});

/**
 * The thread as turns: each question (not a steer) starts one and holds every
 * message up to the next. Messages before the first question form a lead group.
 */
function turnGroups(entries: readonly DisplayEntry[]): Array<{ start: number | null; entries: DisplayEntry[] }> {
  const turns: Array<{ start: number | null; entries: DisplayEntry[] }> = [];
  for (const entry of entries) {
    if (entry.message.role === "user" && !entry.message.steer) turns.push({ start: entry.index, entries: [entry] });
    else if (turns.length) turns.at(-1)!.entries.push(entry);
    else turns.push({ start: null, entries: [entry] });
  }
  return turns;
}

/** An answer that draws a chart or table card, whose Ask button waits while a reply runs. */
const hasCards = (message: ChatMessage) => message.role === "assistant" && (Boolean(message.artifact_refs?.length)
  || (message.progress?.items ?? []).some((item) => item.kind === "tool" && (item.toolName === "chart_publish" || item.toolName === "grid_publish")));

/** Scheduled offers and asks posted directly to Bot carry a host-assigned bot-card ID. */
const isStandaloneCardPost = (message: ChatMessage) => message.role === "assistant" && message.status === "complete" && message.host_composed
  && message.id.startsWith("bot-card-") && Boolean(message.offers?.length || message.ask);
