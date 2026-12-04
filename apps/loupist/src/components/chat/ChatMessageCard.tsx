import { skippedSavedKeyLabel, skippedSavedKeyNames } from "../briefings/scheduledPresentation";
import { answerSourceOrigin, answerSourceRow } from "../../chat/answerSources";
import { answerMarkdown, publicMessageText } from "../../chat/exportChat";
import { printAnswer } from "../print/printDocuments";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { useCopyFeedback } from "../../hooks/useCopyFeedback";
import { Button } from "../ui/button";
import { Disclosure } from "../ui/disclosure";
import { projectTurnRequests } from "./attentionRecord";
import { refreshAttention, useAttentionState } from "../../app/useAttention";
import { useExtensionAvailability } from "../../app/extensionAvailability";
import { ApprovalCards } from "./ApprovalCard";
import { holdTurnHeight, QuestionCards } from "./QuestionCard";
import type { ChatThread, LoupistBridge } from "../../types";
import { formatDate, formatNumber, formatTime } from "@/i18n/format";
import i18n, { useTranslation } from "@/i18n";
import { isRunningPhase, isSavingPhase, replyPhaseOf } from "../../chat/replyPhase";
import { MOTION } from "../../chat/motion";
import { ReplySaveSlot, ReplySaving } from "./ReplySaving";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { useConversationScroll } from "../ai-elements/conversation";
import { AnswerActionTooltip } from "./AnswerActionTooltip";
import {
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  FileIcon,
  FileTextIcon,
  MoreHorizontalIcon,
  PrinterIcon,
  SlidersHorizontalIcon,
  InfoIcon,
} from "lucide-react";
import { Message, MessageContent } from "@/components/ai-elements/message";
import { sliceUtf8Bytes, type AnswerSlice } from "../../chat/visibleSteers";
import { answerText as canonicalAnswerText, deriveTurnView, STALL_AFTER_MS, useLastActivity } from "../../chat/turnView";
import { DRAIN_LIMIT_MS } from "../../chat/usePacedText";
import { openActivitySheet, TurnArrivalProvider, useArrived, useChatSurface } from "./turnMotion";
import { LoupistAvatar } from "../app/LoupistAvatar";
import { AnswerTrace } from "./ChatReceipt";
import { needsChecking } from "../../chat/numberChecks";
import { deliveredFiles, writtenPathsForMessage } from "../../chat/deliveredFiles";
import { DeliveredFiles } from "./DeliveredFiles";
import { thinkingLabel } from "../../lib/modelSelection";
import { splitComposerMentions } from "../../chat/composerMentions";
import { knownTranscriptMentions, mentionLabel, type TranscriptSkillOption } from "../../chat/composerChips";
import { fileSize } from "../../chat/fileSize";
import type {
  ChatArtifactRef,
  ChatAttachment,
  ChatMessage,
  ChatPerformance,
  GraphJobView,
  ScheduledTurn as ScheduledRequest,
} from "../../types";
import { TurnLedger } from "./TurnLedger";
import { ProseSegment } from "./ProseSegment";
import { TurnFooter } from "./TurnFooter";
import { TurnProvider, useTurn } from "./TurnProvider";
import { SourceRow } from "./SourceRow";
import { useGo, useOpenProps } from "../navigation/Open";
import { useWorkspacePanelOpen } from "./OpenEvidence";
import { useWorkspaceOverlay } from "../workspace/useWorkspacePanelResize";
import { MessageSchedules } from "./MessageSchedules";
import { HandoffStatus, LearningHandoffPost, useResolvedLearningHandoff } from "./LearningHandoffPost";
import { learningHandoffPrompt } from "../../chat/learningHandoff";
import { forwardedQuestion, handoffResolutionId } from "../../chat/handoffResolution";
import { ChatArtifactBlock } from "./ChatArtifactBlock";
import { chartBlocks, gridBlocks, sameBlock, type ChartBlock } from "../../chat/chartBlocks";
import { connectionSetupBlocks } from "../../chat/connectionSetupBlocks";
import { ConnectionSetupCard } from "./ConnectionSetupCard";
import { ChatGridBlock } from "./GridCard";
import { MessageMemoryRow } from "./MessageMemoryRow";
import { NextStepChips, nextStepQuestions } from "./NextStepChips";
import { useChatMap } from "../workspace/ChatMapContext";
import { AnswerOutline } from "./AnswerOutline";
import { SentImages } from "./SentImages";
import { RunScheduledAgain, ScheduledTurn } from "./ScheduledTurn";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { ChatErrorState, type ProviderErrorAction } from "./ChatErrorState";
import { AsOfNote } from "./AsOfNote";
import { AsOfTag } from "./ComposerAsOf";
import { ResearchSessionLink, type ResearchSessionLinkProps } from "./ThreadLink";
import type { LoupistAvatarId } from "../../contracts/loupist";
import { BotHandoffOpening, HandoffNote } from "./HandoffNote";
import { DeepResearchAfter, DeepResearchPlanLink } from "./DeepResearchControls";
import { parseDeepReply, resolveDeepPlanPath } from "./deepResearch";

const t = i18n.getFixedT(null, "chat");
const tUsage = i18n.getFixedT(null, "settings", "usage");

const failureMessages = (): Record<NonNullable<ChatMessage["failure_kind"]>, string> => ({
  empty_reply: t("chatMessageCard.empty_reply"),
  provider_error: t("chatMessageCard.provider_error"),
  rate_limited: t("chatMessageCard.rate_limited"),
  needs_reconnect: t("chatMessageCard.needs_reconnect"),
  plan_limit: t("chatMessageCard.plan_limit"),
  plan_not_eligible: t("chatMessageCard.plan_not_eligible"),
  out_of_credit: t("chatMessageCard.out_of_credit"),
  model_gone: t("chatMessageCard.model_gone"),
  offline: t("chatMessageCard.offline"),
  provider_unavailable: t("chatMessageCard.provider_unavailable"),
  context_too_long: t("chatMessageCard.context_too_long"),
  provider_timeout: t("chatMessageCard.provider_timeout"),
  pi_exited: t("chatMessageCard.pi_exited"),
  protocol_error: t("chatMessageCard.protocol_error"),
  output_limit: t("chatMessageCard.output_limit"),
  memory_commit_failed: t("chatMessageCard.memory_commit_failed"),
  store_failed: t("chatMessageCard.store_failed"),
  cancelled_by_conflict: t("chatMessageCard.cancelled_by_conflict"),
  other: t("chatMessageCard.other"),
});

const attachmentSize = fileSize;

const responseDuration = (milliseconds: number) =>
  milliseconds < 1_000
    ? t("chatMessageCard.milliseconds", { duration: formatNumber(milliseconds) })
    : t("chatMessageCard.responseSeconds", { value1: formatNumber(milliseconds / 1_000, { minimumFractionDigits: milliseconds < 10_000 ? 1 : 0, maximumFractionDigits: milliseconds < 10_000 ? 1 : 0 }) });

const knownTokenCount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const tokenCountLabel = (value: number | undefined) =>
  value === undefined ? t("chatMessageCard.unavailable") : t("chatMessageCard.tokenCount", { count: value, formattedCount: formatNumber(value) });

function responseTokenLines(performance: ChatPerformance | undefined): string[] {
  if (!performance) return [t("chatMessageCard.tokenUsageUnavailable")];
  const input = knownTokenCount(performance.inputTokens);
  const cacheRead = knownTokenCount(performance.cacheReadTokens ?? 0);
  const cacheWrite = knownTokenCount(performance.cacheWriteTokens ?? 0);
  const totalInput = input !== undefined && cacheRead !== undefined && cacheWrite !== undefined
    ? knownTokenCount(input + cacheRead + cacheWrite) : undefined;
  const lines = [
    t("chatMessageCard.inputTokens", { value1: tokenCountLabel(totalInput) }),
    t("chatMessageCard.outputTokens", { value1: tokenCountLabel(knownTokenCount(performance.outputTokens)) }),
  ];
  if (performance.modelRequests !== undefined) {
    lines.push(t("chatMessageCard.modelRequests", { count: performance.modelRequests, formattedCount: formatNumber(performance.modelRequests) }));
  }
  if (performance.costEstimate) {
    const { microusd, fromProvider } = performance.costEstimate;
    const price = formatNumber(microusd / 1_000_000, {
      style: "currency", currency: "USD", currencyDisplay: "narrowSymbol",
    });
    lines.push(microusd < 10_000
      ? tUsage("costUnderCent")
      : tUsage(fromProvider ? "costBilled" : "costEstimate", { price }));
  }
  return lines;
}

function MessageAttachment({
  attachment,
  messageId,
  onRead,
}: {
  attachment: ChatAttachment;
  messageId: string;
  onRead: (messageId: string, attachmentId: string) => Promise<string>;
}) {
  useTranslation("chat");
  const [failed, setFailed] = useState(false);

  const download = async () => {
    try {
      const source = attachment.url ?? (await onRead(messageId, attachment.id));
      const link = document.createElement("a");
      link.href = source;
      link.download = attachment.filename;
      link.click();
    } catch {
      setFailed(true);
    }
  };

  return (
    <div className="message-attachment">
      <FileIcon aria-hidden="true" />
      <span>
        <strong>{attachment.filename}</strong>
        <small>
          {attachmentSize(attachment.size_bytes)}
        </small>
        {failed && <small>{t("chatMessageCard.previewUnavailable")}</small>}
      </span>
      <button
        type="button"
        aria-label={t("chatMessageCard.downloadAttachment", { filename: attachment.filename })}
        title={t("chatMessageCard.downloadAttachment", { filename: attachment.filename })}
        onClick={() => void download()}
      >
        <DownloadIcon />
      </button>
    </div>
  );
}



type Props = {
  bridge?: LoupistBridge;
  learningHandoffSource?: string;
  active?: boolean;
  /** The scheduled run header already identifies the author and time. */
  showIdentity?: boolean;
  message: ChatMessage;
  /** Conversation-level deduplicated schedule receipts (falls back to `message.schedule_receipts` standalone). */
  scheduleReceipts?: readonly NonNullable<ChatMessage["schedule_receipts"]>[number][];
  researchSessions?: readonly ResearchSessionLinkProps[];
  loupistId: string;
  chatId?: string;
  loupistName: string;
  loupistAvatar?: LoupistAvatarId;
  workspacePath?: string;
  progressFocus?: string | null;
  blockingChat?: ChatThread;
  /** A reply whose save waits on its own: Skip saving on the reply itself. */
  onSkipSave?: (runId: string) => void;
  /** Its skip was asked for and has not resolved yet. */
  skippingSave?: boolean;
  answerSlice?: AnswerSlice;
  steerState?: "queued" | "delivered";
  /** Set on the latest finished answer: follow-up questions go into the composer. */
  onNextStep?: (question: string) => void;
  /** Puts text into this Chat's composer; never sends (Ask again on a setup card or a failed card). */
  onFillComposer?: (text: string) => void;
  /** The user's message this answer replies to, which a setup card offers to ask again. */
  previousQuestion?: string;
  onReadWorldJob?: (jobId: string) => Promise<GraphJobView>;
  onWorldChanged?: () => void;
  /** Adds a chart to the next question (the composer's selected-artifact chip). */
  onAskArtifact?: (artifact: ChatArtifactRef) => void;
  askArtifactDisabled?: boolean;
  onReadAttachment: (
    messageId: string,
    attachmentId: string,
  ) => Promise<string>;
  mentionSkills?: ReadonlyArray<TranscriptSkillOption>;
  mentionPlugins?: ReadonlyArray<{ id: string; name: string }>;
  /** The user prompt identifies this reply before its streamed message ID is known. */
  sourceMessageId?: string;
  onEditUser?: (message: ChatMessage) => void;
  /** Editing waits for the running reply; the control stays in place so the thread does not jump when it ends. */
  editDisabled?: boolean;
  /** Edit forks (X18): show the version of the chat before or after this message's version. */
  onEarlierVersion?: () => void;
  onLaterVersion?: () => void;
  onRetry?: () => void;
  /** A failed or stopped scheduled run: its task runs again with Run now instead of Try again. */
  scheduledRetry?: ScheduledRequest;
  /** The newest answer, or the newest question, keeps its action row visible; earlier ones show it on hover or focus (X1). */
  latest?: boolean;
  /** A stop was requested for this reply and the host has not confirmed it yet. */
  stopping?: boolean;
  /** The failed answer's provider by display name (X11 copy). */
  providerName?: string;
  /** Busy answers in a row in this Chat, counting this one (X11 countdown). */
  retryAttempt?: number;
  /** An account action from the error (Reconnect, Use an API key, Manage usage…), with the answer's provider. */
  onProviderAction?: (action: ProviderErrorAction, provider: string | undefined) => void;
  /** A meta note under the answer, such as "… isn't offered anymore, so this answer used …". */
  note?: string;
  /** The optimistic shell drawn before the host started: it fades in under the question. */
  entering?: boolean;
  /** A deep research reply that ended short: Continue with the same time again. */
  onDeepContinue?: (minutes: number) => void;
  /** Why Continue cannot go now; the button stays, disabled, with this under it. */
  deepContinueBlocked?: string;
  /** A finished deep research reply: Keep learning about this, with its report's title. */
  onDeepKeepLearning?: (reportTitle: string | undefined) => void;
  /** Why Keep learning cannot ask Bot now (no AI account, Memory off); it stays visible, disabled. */
  deepKeepLearningBlocked?: string;
};

function UserMessageText({
  text,
  asOf,
  skills,
  plugins,
  historicalSelections,
}: {
  text: string;
  asOf?: string;
  skills: ReadonlyArray<TranscriptSkillOption>;
  plugins: ReadonlyArray<{ id: string; name: string }>;
  historicalSelections?: ChatMessage["historical_selections"];
}) {
  useTranslation("chat");
  const known = knownTranscriptMentions(skills, plugins, historicalSelections);
  // Saved turns encode tool selections as a separate first paragraph.
  // Only move a whole paragraph of known tokens; keep mentions in prose where they were typed.
  const split = text.indexOf("\n\n");
  const prefix = split < 0 ? text : text.slice(0, split);
  const tokens = prefix.trim().split(/\s+/u);
  const tools = !prefix.includes("\n") && tokens.every(token => known.has(token)) ? tokens : [];
  const body = tools.length ? (split < 0 ? "" : text.slice(split + 2)) : text;
  return <>
    {body && <p className="message-user-text">
      {splitComposerMentions(body, known).map((part, index) => part.type === "mention" ? (
        <span key={index} className="message-mention" data-kind={part.kind}>{mentionLabel(part.value, skills, plugins, historicalSelections) ?? part.value}</span>
      ) : (
        <span key={index}>{part.value}</span>
      ))}
    </p>}
    {(tools.length > 0 || asOf) && <div className="message-user-context">
      {tools.map((token, index) => {
        const label = mentionLabel(token, skills, plugins, historicalSelections) ?? token;
        return <span className="message-tool-label" key={index} title={label}>
          <SlidersHorizontalIcon aria-hidden="true" />{label}
        </span>;
      })}
      {asOf && <AsOfTag asOf={asOf} kind="request" />}
    </div>}
  </>;
}

function ChatMessageCardComponent({
  bridge,
  active = true,
  showIdentity = true,
  message,
  scheduleReceipts,
  learningHandoffSource,
  researchSessions,
  loupistId,
  chatId,
  loupistName,
  workspacePath,
  progressFocus,
  blockingChat,
  onSkipSave,
  skippingSave = false,
  answerSlice,
  steerState = message.steer ? "delivered" : undefined,
  onNextStep,
  onFillComposer,
  previousQuestion,
  onReadWorldJob,
  onWorldChanged,
  onAskArtifact,
  askArtifactDisabled,
  onReadAttachment,
  mentionSkills = [],
  mentionPlugins = [],
  sourceMessageId,
  onEditUser,
  editDisabled = false,
  onEarlierVersion,
  onLaterVersion,
  onRetry,
  scheduledRetry,
  latest = false,
  stopping = false,
  providerName,
  retryAttempt = 1,
  onProviderAction,
  note,
  entering = false,
  onDeepContinue,
  deepContinueBlocked,
  onDeepKeepLearning,
  deepKeepLearningBlocked,
}: Props) {
  useTranslation("chat");
  const { state: copyState, copy } = useCopyFeedback(message.id);
  const [printFailed, setPrintFailed] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const revealedResult = useTurn()?.revealedResult ?? null;
  const go = useGo();
  const panelOpen = useWorkspacePanelOpen();
  const overlay = useWorkspaceOverlay();
  const sourcesOpen = useOpenProps({ kind: "sources", messageId: message.id });
  // Memory declines are told once per chat by the memory row, not as connection activity.
  const connectionRefusals = (message.tool_refusals ?? []).filter(refusal => refusal.reason !== "sensitive_memory" && refusal.reason !== "saved_key_permission");
  const skippedSavedKeys = skippedSavedKeyLabel(skippedSavedKeyNames(message.tool_refusals));
  const lastActivityAt = useLastActivity(message);
  // The phase before the commit gate; the view below carries the phase every part of the card draws from.
  const storedPhase = replyPhaseOf(message);
  const now = useStallClock(lastActivityAt, storedPhase !== null && isRunningPhase(storedPhase));
  const [holding, releaseCommit] = useCommitGate(storedPhase !== null && isSavingPhase(storedPhase) ? "saving" : message.status, Boolean(message.content));
  const retryOffered = Boolean(onRetry);
  const { customConnections: customEnabled } = useExtensionAvailability();
  const { items: attention, snapshot, error: attentionError } = useAttentionState(bridge);
  const customConnections = customEnabled || attention.some(item => item.loupistId === loupistId && item.chatId === chatId
    && (item.kind === "approval" || item.kind === "interactiveApproval"))
    || snapshot?.resolved.some(entry => entry.item.kind === "approval" && entry.item.loupistId === loupistId && entry.item.messageId === message.id) === true;
  const projected = useMemo(() => bridge ? projectTurnRequests(message, chatId, loupistId, snapshot, sourceMessageId) : message,
    [bridge, chatId, loupistId, message, snapshot, sourceMessageId]);
  const view = useMemo(() => deriveTurnView({ message: projected, customConnections, now, lastActivityAt, stopping, holding, retry: { attempt: retryAttempt, offered: retryOffered } }), [projected, customConnections, now, lastActivityAt, stopping, holding, retryAttempt, retryOffered]);
  const { phase } = view.phase;
  const halted = phase === "stopped" || phase === "failed";
  const saving = isSavingPhase(phase);
  const conversation = useConversationScroll();
  const surface = useChatSurface();
  // Bot draws the Loupist's answer as a message from a person: its face, its name, bubbles, one quiet working line.
  const bot = surface.kind === "bot" && message.role === "assistant";
  const article = useRef<HTMLElement>(null);
  /** Where the turn's blocks are direct children: the article, or Bot's message column. */
  const blocks = useRef<HTMLDivElement>(null);
  // A block appended at the end of the turn may make room for itself, once; growth never scrolls.
  const lastSegment = view.segments.at(-1);
  const lastKey = lastSegment?.key;
  useLayoutEffect(() => {
    if (!lastKey || !view.phase.running || lastSegment?.kind === "question" || lastSegment?.kind === "approval") return;
    const block = [...((blocks.current ?? article.current)?.querySelectorAll<HTMLElement>(":scope > [data-turn-item]") ?? [])].at(-1);
    if (block) conversation?.blockAppended(block, lastSegment?.kind === "prose" ? "prose" : "card");
  // eslint-disable-next-line react-hooks/exhaustive-deps -- only a new last block counts, not its growth.
  }, [lastKey]);
  const complete = view.state.kind === "complete";
  // Bot shows no steps; "Show step" from a figure opens the activity sheet at this answer instead.
  const revealedRequest = revealedResult?.request;
  useEffect(() => {
    if (!bot || !revealedResult) return;
    if (revealedResult.comparison || view.segments.some(segment => segment.kind === "ledger" && segment.evidence.some(item => item.id === revealedResult.id))) {
      openActivitySheet({ messageId: message.id, tab: "steps", figureIndex: revealedResult.comparison?.link_index });
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- one request opens the sheet once.
  }, [bot, revealedRequest]);
  const settled = view.footer.kind === "settled" ? view.footer : null;
  const handoffPrompt = bot ? learningHandoffPrompt(message) : undefined;
  const isLearningHandoff = Boolean(bot && (message.learning_question || handoffPrompt !== undefined));
  const handoffId = bot ? handoffResolutionId(message) : undefined;
  const { outcome: handoffOutcome, settledAt } = forwardedQuestion(snapshot, loupistId, handoffId);
  const questionStart = handoffId && !isLearningHandoff ? message.content.lastIndexOf("\n\n") : -1;
  const resolvedHandoff = useResolvedLearningHandoff(
    isLearningHandoff,
    message,
    handoffPrompt ?? null,
    loupistId,
    learningHandoffSource,
    bridge,
  );
  const handoffExportContext = isLearningHandoff
    ? {
      assetNames: resolvedHandoff.assetNames,
      learningProjection: {
        ...(resolvedHandoff.request ? { request: resolvedHandoff.request } : {}),
        ...(resolvedHandoff.subjects.length ? { subjects: resolvedHandoff.subjects } : {}),
        ...(resolvedHandoff.subjectLabels ? { subjectLabels: resolvedHandoff.subjectLabels } : {}),
        assetNames: resolvedHandoff.assetNames,
      },
    }
    : undefined;
  const copyText = settled
    ? (isLearningHandoff ? (publicMessageText(message, handoffExportContext) || null) : settled.copyText)
    : null;
  // Delivered files (X13 / P2-11): written by native tools or Python and linked from this answer.
  const writtenPaths = useMemo(() => writtenPathsForMessage(message), [message]);
  const deliveredPaths = useMemo(() => {
    if (!writtenPaths.length) return [];
    const delivered = deliveredFiles(message.content, workspacePath);
    return writtenPaths.filter((path) => delivered.has(path));
  }, [writtenPaths, message.content, workspacePath]);
  // Charts render as cards in the answer; documents stay in the outputs row and open the panel.
  // A setup card, a failed chart or a failed table offers the question again; it fills the composer and never sends.
  const askAgainNow = useCallback(() => { if (onFillComposer && previousQuestion) onFillComposer(previousQuestion); }, [onFillComposer, previousQuestion]);
  const askAgain = onFillComposer && previousQuestion ? askAgainNow : undefined;
  const charts = useMemo(() => chartBlocks(message), [message]);
  // Grid answers and conflict cards render in the answer too, after its charts.
  const grids = useMemo(() => gridBlocks(message), [message]);
  const connectionSetups = useMemo(() => connectionSetupBlocks(message), [message]);
  // The settled answer as written, for its outline.
  const answerSegment = view.segments.find((segment) => segment.kind === "prose" && segment.tone === "answer");
  const answerText = complete && answerSegment?.kind === "prose" ? answerSegment.text : null;
  const markdownDocuments = (message.artifact_refs ?? []).filter((artifact) => artifact.kind === "markdown");
  // Match the finished deep research report by exact (artifact_id, revision, digest), preserving all other documents/revisions.
  const deep = message.role === "assistant" && settled ? parseDeepReply(message.deep) : undefined;
  const report = deep?.outcome === "finished" ? markdownDocuments.at(-1) : undefined;
  const sameArtifactRef = (left: ChatArtifactRef, right: ChatArtifactRef) =>
    left.artifact_id === right.artifact_id && left.revision === right.revision && left.digest === right.digest;
  const documents = report ? markdownDocuments.filter((artifact) => !sameArtifactRef(artifact, report)) : markdownDocuments;
  const planPath = resolveDeepPlanPath(message.progress);
  const deepAfterRow = deep ? <DeepResearchAfter deep={deep} report={report} chatId={chatId} planPath={planPath} continueBlocked={deepContinueBlocked}
    keepLearningBlocked={deepKeepLearningBlocked}
    onContinue={onDeepContinue} onKeepLearning={onDeepKeepLearning ? () => onDeepKeepLearning(report?.title) : undefined} /> : null;
  const hasDetails = Boolean(message.execution_model || message.performance || message.host_composed);
  const executionModelTitle = message.execution_model
    ? [
        message.execution_model.name,
        t("chatMessageCard.reasoningLevel", { value1: thinkingLabel(message.execution_model.thinking_level) }),
      ].join(" · ")
    : undefined;
  const performanceTitle = message.performance
    ? t("chatMessageCard.responseTime", { value1: responseDuration(message.performance.totalMs) })
    : undefined;
  const tokenLines = responseTokenLines(message.performance);
  // The answer's last revealed word releases the commit.
  const prose = (segment: { key: string; text: string; streaming: boolean; tone: "answer" | "note"; short?: boolean; checks?: ChatMessage["number_checks"] }) =>
    <ProseSegment key={segment.key} text={segment.text} streaming={segment.streaming} tone={segment.tone} short={segment.short} checks={segment.checks}
      // A note a tool call followed shows what it received at once, so the ledger under it never moves.
      halted={halted || saving || segment.tone === "note"} paused={stopping} onDrained={segment.tone === "answer" ? releaseCommit : undefined} workspacePath={workspacePath} />;
  const cardBlocks = (tool: "chart_publish" | "grid_publish") => tool === "chart_publish" ? charts : grids;
  const placedSteps = new Set(view.segments.flatMap((segment) => segment.kind === "card" ? [segment.itemId] : []));
  const renderBlock = (tool: "chart_publish" | "grid_publish", block: ChartBlock, key: string) => tool === "chart_publish"
    ? <ChatArtifactBlock key={key} block={block} onAsk={onAskArtifact} askDisabled={askArtifactDisabled} asOf={message.as_of} onAskAgain={askAgain} />
    : <ChatGridBlock key={key} block={block} onAsk={onAskArtifact} askDisabled={askArtifactDisabled} onAskAgain={askAgain} />;

  const prefix = answerSlice && !answerSlice.isFinalSegment;
  const showWork = !answerSlice || answerSlice.first;
  const transcript: ReactNode[] = [];
  // In Bot the reply's own notes ("I'll check the price first") are the working line's business, and the
  // steps live in the activity sheet. Notes stay only when the reply ended with no answer to show.
  const hasAnswer = view.segments.some((segment) => segment.kind === "prose" && segment.tone === "answer");
  const hideNotes = bot && (view.footer.kind === "live" || hasAnswer);
  if (message.role === "assistant") {
    for (const segment of view.segments) {
      if (answerSlice && segment.kind === "prose" && segment.tone === "answer") {
        if (prefix) continue;
        // The live prose may include commentary beyond the settled text used by the host's offsets.
        const text = segment.text === message.content ? answerSlice.text : sliceUtf8Bytes(segment.text, answerSlice.startByte);
        if (text.trim()) transcript.push(prose({ ...segment, text }));
        continue;
      }
      if (!showWork) continue;
      switch (segment.kind) {
        case "ledger":
          if (bot) continue;
          transcript.push(<TurnLedger key={segment.key} segment={segment} focusItemId={progressFocus} asOf={message.as_of}
            revealedResult={segment.evidence.some(e => e.id === revealedResult?.id) ? revealedResult : undefined} />);
          continue;
        case "card": {
          // The card stands where its publish step started; the frame keeps its place as it fills.
          const block = cardBlocks(segment.tool).find((entry) => entry.stepId === segment.itemId);
          const tool = segment.tool;
          transcript.push(<TurnCard key={segment.key} block={block} render={(shown) => renderBlock(tool, shown, segment.key)} />);
          continue;
        }
        case "question":
          if (bridge) transcript.push(<TurnBlock key={segment.key} kind="ask">
            <QuestionCards questions={[segment.question]} bridge={bridge} loupistId={loupistId} />
            {/* The plan question: the plan the reply just wrote opens in the side panel, to read or edit before answering. */}
            {attention.some(item => item.kind === "question" && item.recordId === segment.question.requestId && item.loupistId === loupistId) && planPath ? <DeepResearchPlanLink path={planPath} /> : null}
          </TurnBlock>);
          continue;
        case "approval":
          if (bridge) transcript.push(<TurnBlock key={segment.key} kind="ask">
            <ApprovalCards approvals={[segment.approval]} refusals={[]} bridge={bridge} loupistId={loupistId} />
          </TurnBlock>);
          continue;
        case "prose":
          if (hideNotes && segment.tone === "note") continue;
          break;
      }
      transcript.push(prose(segment));
    }
    if (prefix && answerSlice.text.trim() && canonicalAnswerText(message)) {
      transcript.push(prose({ key: answerSlice.segmentKey, text: answerSlice.text, tone: "answer", streaming: false, checks: message.number_checks }));
    }
    if (!prefix && skippedSavedKeys) transcript.push(<p key="skipped-saved-keys">{skippedSavedKeys}</p>);
    const unavailable = attentionError || snapshot?.unavailableScopes.some(scope => typeof scope === "object" && scope.loupist === loupistId);
    if (!prefix && bridge && unavailable && (connectionRefusals.length || message.progress?.questions?.some(q => q.state === "waiting") || message.progress?.approvals?.some(a => a.state === "waiting"))) {
      transcript.push(<p key="unavailable" role="status" className="briefings-meta">{i18n.t("app:attention.unavailable")}{" "}
        <Button size="sm" variant="link" onClick={() => void refreshAttention(bridge)}>{i18n.t("briefings:retry")}</Button></p>);
    }
    if (!prefix && customConnections && bridge && connectionRefusals.length) transcript.push(<ApprovalCards key="refusals" messageId={message.id} approvals={[]} refusals={connectionRefusals} bridge={bridge} loupistId={loupistId} />);
  }
  // A card no step names (an answer stored before steps were kept) follows the answer, as before.
  const unplaced = (blocks: ChartBlock[]) => blocks.filter((block) => !block.stepId || !placedSteps.has(block.stepId));

  if (prefix) return (
    <article ref={article} data-answer-id={message.id} data-answer-segment="prefix" data-turn-message="" className={`message assistant ${message.status ?? ""}`}>
      {transcript}
    </article>
  );
  if (message.role === "user" && message.scheduled) return <ScheduledTurn message={message} />;

  // A question or committed task is reviewable even while the surrounding prose is streaming.
  const allReceipts = scheduleReceipts ?? message.schedule_receipts ?? [];
  const visibleReceipts = bot && view.footer.kind === "live"
    ? allReceipts.filter(receipt => "question" in receipt || snapshot?.tasks.some(task => task.loupist_id === loupistId
      && (task.id === receipt.task_id || task.confirmed_proposal_id === receipt.task_id))
      || snapshot?.resolved.some(row => row.item.kind === "proposal" && row.item.loupistId === loupistId
        && row.item.recordId === receipt.task_id && row.item.expectedRevision === receipt.revision))
    : allReceipts;
  const hasShelf = Boolean(
    visibleReceipts.length
    || (!bot && deepAfterRow)
    || deliveredPaths.length
    || documents.length,
  );
  const deliverableShelf = hasShelf ? (
    <div className="message-deliverable-shelf">
      {message.role === "assistant" && visibleReceipts.length > 0 ? (
        <MessageSchedules receipts={visibleReceipts} onChangeDraft={onFillComposer} />
      ) : null}
      {!bot ? deepAfterRow : null}
      <DeliveredFiles paths={deliveredPaths}
        onReveal={bridge ? (path) => bridge.workspaceReveal({ loupist_id: loupistId, path }) : undefined} />
      {documents.length > 0 ? (
        <div className="message-outputs" aria-label={t("chatMessageCard.outputs")}>
          {documents.map((artifact) => (
            <button className="message-output-card" type="button" key={`${artifact.artifact_id}:${artifact.revision}:${artifact.digest}`} aria-label={t("chatMessageCard.openDocument", { title: artifact.title })} disabled={!go} onClick={() => go?.({ kind: "artifact", artifact, threadId: chatId, pinned: true })}>
              <FileTextIcon aria-hidden="true" />
              <span><strong>{artifact.title}</strong><small>{t("chatMessageCard.document")}</small></span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  ) : null;

  const extras = <>
      {unplaced(charts).map((block) => renderBlock("chart_publish", block, block.key))}
      {bridge ? connectionSetups.map((block) => <ConnectionSetupCard key={block.key} bridge={bridge} loupistId={loupistId} entryId={block.entryId}
        onAskAgain={askAgain} />) : null}
      {unplaced(grids).map((block) => renderBlock("grid_publish", block, block.key))}

      {researchSessions?.map(session => <ResearchSessionLink key={session.chatId} {...session} />)}
      {deliverableShelf}

      {/* Sent images are thumbnails above the text (SentImages); other files stay as rows. */}
      {!!message.attachments?.some((attachment) => !attachment.media_type.startsWith("image/")) && (
        <div className="message-attachments" aria-label={t("chatMessageCard.messageAttachments")}>
          {message.attachments.filter((attachment) => !attachment.media_type.startsWith("image/")).map((attachment) => (
            <MessageAttachment
              key={attachment.id}
              attachment={attachment}
              messageId={message.id}
              onRead={onReadAttachment}
            />
          ))}
        </div>
      )}
  </>;
  // The saving line holds the receipt's place in the settled row; the receipt takes it when the save ends.
  const memoryRow = message.role === "assistant" ? <ReplySaveSlot
    announce={message.saveGeneration !== undefined || Boolean(message.pendingSave || message.pendingSaveReason)}
    saving={(phase === "saving" || phase === "saving_blocked") && message.memorySaving
      ? <ReplySaving phase={phase} blockingChat={blockingChat} skipping={skippingSave}
          onSkip={onSkipSave ? () => onSkipSave(message.memorySaving!.run_id) : undefined} />
      : null}>
    <MessageMemoryRow
      bridge={bridge}
      active={active}
      compact
      showRelationPreview={bot}
      loupistId={loupistId}
      chatId={chatId}
      message={message}
      onReadWorldJob={onReadWorldJob}
      onWorldChanged={onWorldChanged}
    />
  </ReplySaveSlot> : null;
  const showActionMenu = Boolean(settled && (copyText !== null || (!bot && hasDetails)));
  const copyAction = copyText !== null || showActionMenu ? <div className="message-actions" data-print="omit">
    {copyText !== null ? <AnswerActionTooltip label={copyState === "copied" ? t("chatMessageCard.copied") : t("chatMessageCard.copyAnswer")}>
      <button type="button" aria-label={copyState === "copied" ? t("chatMessageCard.answerCopied") : t("chatMessageCard.copyAnswer")} onClick={() => {
        void copy(copyText);
      }}>{copyState === "copied" ? <CheckIcon /> : <CopyIcon />}</button>
    </AnswerActionTooltip> : null}
    {showActionMenu ? <DropdownMenu>
      <AnswerActionTooltip label={t("chatMessageCard.answerMenu")}>
        <DropdownMenuTrigger asChild><button type="button" data-answer-menu aria-label={t("chatMessageCard.answerMenu")}><MoreHorizontalIcon /></button></DropdownMenuTrigger>
      </AnswerActionTooltip>
      <DropdownMenuContent align="start">
        {copyText !== null && settled ? <>
          <DropdownMenuItem data-answer-print onSelect={() => {
            const printed = article.current;
            if (!printed) return;
            setPrintFailed(false);
            const sources = settled.sources.map((source) => ({ title: answerSourceRow(source, loupistId).title, url: source.evidence.url }));
            const asked = previousQuestion?.trim().replace(/\s+/gu, " ").slice(0, 80);
            const day = Date.parse(message.created_at);
            const prefixes = Array.from(printed.parentElement?.querySelectorAll<HTMLElement>('[data-answer-segment="prefix"]') ?? [])
              .filter((entry) => entry.dataset.answerId === message.id);
            void printAnswer(printed, sources, [asked || loupistName, Number.isFinite(day) ? formatDate(day) : ""].filter(Boolean).join(" · "), prefixes).catch(() => setPrintFailed(true));
          }}><PrinterIcon />{i18n.t("briefings:print")}</DropdownMenuItem>
          <DropdownMenuItem data-answer-markdown onSelect={() => { void copy(answerMarkdown(message, handoffExportContext)); }}><FileTextIcon />{t("chatMessageCard.copyMarkdown")}</DropdownMenuItem>
        </> : null}
        {!bot && hasDetails ? (
          <DropdownMenuItem data-answer-details onSelect={() => setDetailsOpen(true)}>
            <InfoIcon />{t("chatMessageCard.responseDetails")}
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu> : null}
    {copyState === "failed" ? <span role="alert">{t("chatMessageCard.couldNotCopySelectTheAnswerToCopyIt")}</span> : null}
    {printFailed ? <span role="alert">{i18n.t("briefings:printFailed")}</span> : null}
  </div> : null;
  const modelNote = note ? <p className="message-model-note">{note}</p> : null;
  const runState = settled?.runState ? (
    // A failure is a bordered block with its actions; a stop is the user's own doing: one quiet line.
    <div className="message-run-state" data-kind={settled.runState.kind} role={settled.runState.kind === "failed" ? "alert" : "status"}>
      {settled.runState.kind === "failed" ? <>
        <ChatErrorState kind={settled.runState.failure} retryInSeconds={settled.runState.retryInSeconds} provider={providerName ?? t("chatError.yourProvider")}
          fallback={failureMessages()[settled.runState.failure] ?? failureMessages().other} onRetry={onRetry}
          onProviderAction={onProviderAction ? (action) => onProviderAction(action, message.execution_model?.provider) : undefined} />
        {settled.runState.kept ? <p className="message-run-state-kept">{t("chatMessageCard.failedKept")}</p> : null}
        {scheduledRetry && bridge ? <RunScheduledAgain bridge={bridge} loupistId={loupistId} request={scheduledRetry} /> : null}
      </> : <>
        <p>{settled.runState.label}</p>
        {onRetry ? <button type="button" onClick={onRetry}>{t("chatMessageCard.tryAgain")}</button> : null}
        {scheduledRetry && bridge ? <RunScheduledAgain bridge={bridge} loupistId={loupistId} request={scheduledRetry} /> : null}
      </>}
    </div>
  ) : null;
  const asOfNote = message.role === "assistant" && complete && message.as_of_report ? <AsOfNote report={message.as_of_report} loupistName={loupistName} /> : null;
  const nextSteps = message.role === "assistant" && complete && onNextStep ? <NextSteps loupistId={loupistId} chatId={chatId} messageId={message.id} onAsk={onNextStep} /> : null;

  if (bot && surface.kind === "bot") {
    const openActivity = () => openActivitySheet({ messageId: message.id });
    const checks = message.number_checks ?? [];
    const toCheck = checks.filter(needsChecking).length;
    const hasAttachedCard = Boolean(
      visibleReceipts.length
      || researchSessions?.length
      || message.offers?.length
      || message.ask,
    );
    return (
      <article ref={article} data-message-id={message.id} data-latest={latest || undefined} data-entering={entering || undefined} data-turn-message="" data-bot-message="" data-has-card={hasAttachedCard || undefined} data-phase={message.role === "assistant" ? phase : undefined}
        className={`message ${message.role} ${message.status ?? ""}`}>
        {/* The face opens what the Loupist did for this answer; it turns while the reply runs. */}
        <button type="button" className="bot-face" data-print="omit" aria-label={t("bot.openActivity")} title={t("bot.openActivity")} onClick={openActivity}>
          <LoupistAvatar loupist={surface.loupist} size={32} busy={view.footer.kind === "live"} />
        </button>
        <div className="bot-col" ref={blocks}>
          <div className="message-meta bot-who">
            {showIdentity ? <><span>{loupistName}</span><time>{formatTime(new Date(message.created_at))}</time></> : null}
            {message.as_of ? <AsOfTag asOf={message.as_of} kind="answer" /> : null}
          </div>
          {isLearningHandoff ? <LearningHandoffPost message={message} prompt={handoffPrompt ?? null} bridge={bridge}
            loupistId={loupistId} sourceMessageId={learningHandoffSource} resolved={resolvedHandoff} outcome={handoffOutcome} settledAt={settledAt} />
            : handoffId && handoffOutcome !== "pending" ? <Message from="assistant" className="max-w-full" data-turn-item="prose">
              <MessageContent className="message-content overflow-visible" data-tone="answer">
                <p className="message-user-text">{questionStart < 0 ? message.content : message.content.slice(0, questionStart)}</p>
                <div><HandoffStatus outcome={handoffOutcome} at={settledAt} /></div>
              </MessageContent>
            </Message> : transcript}
          {extras}
          {/* Settled, the thread says no step counts or failed attempts, aloud either; the sheet lists them. */}
          <TurnFooter footer={view.footer} announce={view.footer.kind === "live" ? view.announce : ""} onOpenActivity={openActivity} noteOnPage={!hideNotes}>
            {settled ? <>
              {runState}
              <AnswerTrace figures={checks.length - toCheck} sources={settled.sources.length} toCheck={toCheck}
                onOpen={() => openActivitySheet({ messageId: message.id, tab: "sources" })} message={message} />
              {copyAction}
              {modelNote}
              {memoryRow}
            </> : null}
          </TurnFooter>
          {asOfNote}
          {nextSteps}
        </div>
      </article>
    );
  }

  const sourcesCount = settled?.sources.length ?? 0;
  const sourcesSummaryLabel = sourcesCount > 0
    ? t("sidePanel.sources.summary", { count: sourcesCount, formattedCount: formatNumber(sourcesCount) })
    : "";
  const useDockedSources = panelOpen && !overlay && sourcesOpen.available;

  return (
    <article ref={article} data-message-id={message.id} data-latest={latest || undefined} data-entering={entering || undefined} data-turn-message="" data-phase={message.role === "assistant" ? phase : undefined}
      data-answer-id={answerSlice ? message.id : undefined} data-answer-segment={answerSlice ? "final" : undefined} data-steer-state={steerState}
      className={`message ${message.role} ${message.status ?? ""}`}>
      <div className="message-meta">
        {showIdentity ? <>
          <span>{message.role === "user" ? t("chatMessageCard.you") : loupistName}</span>
          <time>{formatTime(new Date(message.created_at))}</time>
        </> : null}
        {message.role === "assistant" && message.as_of ? <AsOfTag asOf={message.as_of} kind="answer" /> : null}
        {message.role === "assistant" && answerText ? <LateTrigger><AnswerOutline messageId={message.id} markdown={answerText} /></LateTrigger> : null}
        {hasDetails ? <LateTrigger><Popover open={detailsOpen} onOpenChange={setDetailsOpen}>
          <PopoverTrigger asChild><button type="button" className="message-details-trigger" aria-label={t("chatMessageCard.responseDetails")} aria-description={[executionModelTitle, performanceTitle, ...tokenLines].filter(Boolean).join(" · ")}><InfoIcon /></button></PopoverTrigger>
          <PopoverContent className="message-details-panel" align="start" aria-label={t("chatMessageCard.responseDetails")}>
            <strong>{t("chatMessageCard.responseDetails")}</strong>
            {executionModelTitle ? <p>{executionModelTitle}</p> : null}
            {performanceTitle ? <p>{performanceTitle}</p> : null}
            {message.host_composed ? <p>{t("chatMessageCard.thisAnswerListsWhatWasSavedBecauseTheModel")}</p> : null}
            <div className="message-token-usage">{tokenLines.map((line) => <p key={line}>{line}</p>)}</div>
          </PopoverContent>
        </Popover></LateTrigger> : null}
      </div>
      {message.role === "user" ? <SentImages message={message} /> : null}
      {message.role === "user" ? (
        <Message from={message.role} className="max-w-full">
          <MessageContent className="message-content overflow-visible">
            {/* A chosen action stands for the request: the host's caption is written for the model. */}
            {message.handoff_action
              ? <p className="message-user-text" data-handoff-action={message.handoff_action.kind}>{t("handoff.choseLink")}</p>
              : (message.content || message.as_of) && <UserMessageText text={message.content} asOf={message.as_of} skills={mentionSkills} plugins={mentionPlugins} historicalSelections={message.historical_selections} />}
          </MessageContent>
        </Message>
      ) : null}
      {steerState === "queued" ? <p className="steer-meta">{t("chatSteer.queuedMeta")}</p> : null}
      {message.role === "user" && message.handoff_action && message.handoff_note ? <HandoffNote note={message.handoff_note} fromLink /> : null}
      {transcript}
      {extras}

      {message.role === "assistant" ? <TurnFooter footer={view.footer} announce={saving ? "" : view.announce} noteOnPage>
        {settled ? <>
          {sourcesCount > 0 ? (
            useDockedSources ? (
              <div className="message-sources message-sources-docked" aria-label={t("chatMessageCard.researchSources")} data-print="omit">
                <button type="button" className="message-sources-trigger" onClick={(event) => sourcesOpen.activate(event)}>
                  {sourcesSummaryLabel}
                </button>
              </div>
            ) : (
              <Disclosure className="message-sources" aria-label={t("chatMessageCard.researchSources")} title={<><span>{sourcesSummaryLabel}</span><span className="message-sources-site"> · {answerSourceOrigin(settled.sources[0]!)}{sourcesCount > 1 ? ` +${formatNumber(sourcesCount - 1)}` : ""}</span></>}>
                <ol>{settled.sources.map((source, index) => <SourceRow key={source.evidence.id} loupistId={loupistId} source={source} number={index + 1} />)}</ol>
              </Disclosure>
            )
          ) : null}
          {memoryRow}
          {copyAction}
          {modelNote}
          {runState}
        </> : null}
      </TurnFooter> : null}
      {asOfNote}
      {nextSteps}
      {message.role === "user" && !message.steer && (onEditUser || onEarlierVersion || onLaterVersion) ? <div className="message-actions message-action-bar" data-print="omit">
        {onEditUser ? <button type="button" aria-label={t("chatMessageCard.editMessage")} title={editDisabled ? t("chatMessageCard.afterCurrentReply") : t("chatMessageCard.edit")} disabled={editDisabled} onClick={() => onEditUser(message)}>{t("chatMessageCard.edit")}</button> : null}
        {onEarlierVersion ? <button type="button" className="message-version-link" onClick={onEarlierVersion}>{t("chatBranch.earlierVersion")}</button> : null}
        {onLaterVersion ? <button type="button" className="message-version-link" onClick={onLaterVersion}>{t("chatBranch.laterVersion")}</button> : null}
      </div> : null}
    </article>
  );
}

/** A block of the turn (a card, a question, an approval) that rises in when it arrives while the reader watches. */
function TurnBlock({ kind, leaving = false, blockRef, children }: { kind: "card" | "ask"; leaving?: boolean; blockRef?: Ref<HTMLDivElement>; children: ReactNode }) {
  const arrived = useArrived();
  return <div ref={blockRef} className="turn-block" data-turn-item={kind} data-enter={(arrived && !leaving) || undefined}
    data-leaving={leaving ? "" : undefined} aria-hidden={leaving || undefined} inert={leaving || undefined}>{children}</div>;
}

/** A card's exit (`--gg-motion-fast`): a card the stopped reply takes away fades out where it stood. */
export const CARD_LEAVE_MS = MOTION.fast;

/**
 * A card where its publish step started. When its block goes away (the reply
 * stopped while it was preparing, or before the card it had filled was saved),
 * the same frame the reader saw, drawn as it was, fades out in place and is then
 * removed (DIRECTION 5.7); under reduced motion it is hidden at once. The turn
 * keeps the height it had when the card began to leave (`--turn-hold`), so the
 * scroll range never shrinks under the reader and the page does not snap.
 */
function TurnCard({ block, render }: { block: ChartBlock | undefined; render: (block: ChartBlock) => ReactNode }) {
  const [last, setLast] = useState(block);
  if (block && (!last || !sameBlock(block, last))) setLast(block);
  const leaving = !block && last ? last : undefined;
  const frame = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!leaving) return undefined;
    holdTurnHeight(frame.current);
    const timer = window.setTimeout(() => setLast(undefined), CARD_LEAVE_MS);
    return () => window.clearTimeout(timer);
  }, [leaving]);
  const shown = block ?? leaving;
  // One element whether shown or leaving, so the drawn card is kept, never mounted again for its exit.
  return shown ? <TurnBlock kind="card" leaving={!block} blockRef={frame}>{render(shown)}</TurnBlock> : null;
}

/** The outline and details triggers arrive at commit; the meta row already has their height. */
function LateTrigger({ children }: { children: ReactNode }) {
  const arrived = useArrived();
  return <span className="message-meta-late" data-print="omit" data-enter={arrived || undefined}>{children}</span>;
}

/** Re-renders when the host has been silent for 15 s ("Still working"), not every second. */
function useStallClock(lastActivityAt: number, running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  const stalled = running && now - lastActivityAt >= STALL_AFTER_MS;
  useEffect(() => {
    if (!running || stalled) return;
    const timer = window.setInterval(() => {
      const current = Date.now();
      if (current - lastActivityAt >= STALL_AFTER_MS) setNow(current);
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [lastActivityAt, running, stalled]);
  return stalled ? now : lastActivityAt;
}

/**
 * The host's `completed` is not the commit: the turn reads as running until the
 * answer's last received word is revealed, at most 400 ms (DIRECTION 5.9).
 */
function useCommitGate(status: ChatMessage["status"] | "saving", hasAnswer: boolean): [boolean, () => void] {
  const [previous, setPrevious] = useState(status);
  const [holding, setHolding] = useState(false);
  if (previous !== status) {
    setPrevious(status);
    setHolding(previous === "streaming" && status === "complete" && hasAnswer);
  }
  useEffect(() => {
    if (!holding) return;
    const timer = window.setTimeout(() => setHolding(false), DRAIN_LIMIT_MS);
    return () => window.clearTimeout(timer);
  }, [holding]);
  const release = useCallback(() => setHolding(false), []);
  return [holding, release];
}

/** Follow-up chips from what this answer changed on the Map (S7). */
function NextSteps({ loupistId, chatId, messageId, onAsk }: { loupistId: string; chatId?: string; messageId: string; onAsk: (question: string) => void }) {
  const { i18n: instance } = useTranslation("chat");
  const chatMap = useChatMap();
  if (!chatMap?.map || chatMap.loupistId !== loupistId || !chatId || chatMap.chatId !== chatId) return null;
  const events = chatMap.events.filter((event) => event.originChatId === chatId && event.originMessageId === messageId);
  return <NextStepChips questions={nextStepQuestions(chatMap.map, events, instance.language)} onAsk={onAsk} />;
}

function ChatMessageCardInTurn(props: Props) {
  if (props.message.role === "bot_handoff") return <TurnProvider message={props.message} loupistId={props.loupistId}>
    <BotHandoffOpening message={props.message} workspacePath={props.workspacePath} loupist={{ id: props.loupistId, name: props.loupistName, avatar: props.loupistAvatar }} />
  </TurnProvider>;
  return <TurnProvider message={props.message} loupistId={props.loupistId} split={Boolean(props.answerSlice)}><TurnArrivalProvider><ChatMessageCardComponent {...props} /></TurnArrivalProvider></TurnProvider>;
}

export const ChatMessageCard = memo(ChatMessageCardInTurn);
