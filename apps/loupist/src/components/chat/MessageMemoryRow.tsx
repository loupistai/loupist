import { claimIdForEdge, entityLabel, oneName } from "../../knowledge/mapItems";
import { relationName } from "../map/relations";
import i18n, { useTranslation } from "@/i18n";
import { formatNumber } from "@/i18n/format";
import { localizedValue } from "@/i18n/localized";
import { useEffect, useId, useRef, useState } from "react";
import { ChevronDownIcon, ChevronRightIcon, EllipsisIcon, NetworkIcon } from "lucide-react";
import { requestLibrary } from "../map/libraryState";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import type { LoupistBridge, ChatMessage, GraphJobView, LensKind, MapKind, MemoryUpdateChange } from "../../types";
import type { KnowledgeMapNode } from "../../contracts/knowledge";
import { memoryChangeVerb } from "../../chat/memoryActivity";
import { knowledgeLocationFromMemoryChange } from "../../knowledge/location";
import { chatReceipt, savesMemory, showsReceipt, thesisMovesFor, type SavedReceiptGroup } from "../../chat/receipt";
import { useGo } from "../navigation/Open";
import { savedAssetTarget } from "../../chat/navigation";
import { useAssetNames } from "../assets/assetName";
import { verdictLabel } from "../assets/assetText";
import { declinedSensitiveMemory, useChatSetAside } from "../../chat/chatSetAside";
import { ChatReceipt, MemorySaveWarning } from "./ChatReceipt";
import { FigureWarnings } from "./FigureWarnings";
import { useChatMap } from "../workspace/ChatMapContext";
import { addedMapItems } from "../../chat/chatMapData";
import { SavedPrinciple } from "./SavedPrinciple";
import { useLearnedDigest } from "../../chat/useLearnedDigest";
import { LearnedCard } from "./LearnedCard";
import { WorldProcessingStatus } from "./WorldProcessingStatus";
import { useChatSurface } from "./turnMotion";
import { focusForKeyboard } from "../../lib/inputModality";
import "./memoryRow.css";

const t = i18n.getFixedT(null, "chat");
const mapKindLabel = (kind: MapKind) => localizedValue({ en: kind.label, ko: kind.labelKo }, i18n.language) ?? kind.label;

type OpenPanel = "learned" | "used:principles" | "used:pages" | "saved" | null;

type Props = {
  bridge?: LoupistBridge;
  active?: boolean;
  /** Compact editorial footer disclosure: keeps warnings visible at rest and folds detail behind a summary trigger. */
  compact?: boolean;
  /** The schedule run already shows what was learned. Keep warnings; do not repeat the memory summary. */
  hideSummary?: boolean;
  /** Keep the newly added World relation pill visible above the compact receipt trigger (used in Bot). */
  showRelationPreview?: boolean;
  loupistId: string;
  chatId?: string;
  message: ChatMessage;
  onReadWorldJob?: (jobId: string) => Promise<GraphJobView>;
  onWorldChanged?: () => void;
};

export function MessageMemoryRow({
  bridge,
  active = true,
  compact = false,
  hideSummary = false,
  showRelationPreview = false,
  loupistId,
  chatId,
  message,
  onReadWorldJob,
  onWorldChanged,
}: Props) {
  useTranslation("chat");
  const bot = useChatSurface().kind === "bot";
  const go = useGo();
  const chatMap = useChatMap();
  const summaryTriggerRef = useRef<HTMLButtonElement>(null);
  const drawerId = useId();
  const update = message.memory_update;
  const skipped = Boolean(update?.skipReason || message.pendingSave || message.pendingSaveReason);
  const changes = update?.status === "applied" && !skipped ? update.changes : [];
  const savedDetailIds = changes.filter(change => change.kind === "principle" || change.kind === "Journal")
    .map(change => change.recordId).join("\n");
  const [drawerOpen, setDrawerOpen] = useState(Boolean(savedDetailIds) && !hideSummary);
  const additions = chatMap?.map && chatMap.loupistId === loupistId && chatMap.chatId === chatId
    ? addedMapItems(chatMap.map, chatMap.events.filter(event => event.originChatId === chatId && event.originMessageId === message.id)) : undefined;
  const nodeById = (id: string) => chatMap?.map?.nodes.find(node => node.id === id);
  // The first added relation between two different things: never "NVDA → NVDA".
  const edge = chatMap?.map?.edges.find(item => additions?.edgeIds.has(item.id) && distinctEnds(nodeById(item.source), nodeById(item.target)));
  const source = edge && nodeById(edge.source);
  const target = edge && nodeById(edge.target);
  // The pill is named by what it opens, read as one phrase rather than three run-together labels.
  const relation = edge && source && target ? t("messageMemoryRow.showRelation", {
    source: entityLabel(source, i18n.language),
    relation: edge.relation ? relationName(edge.relation, i18n.getFixedT(null, "knowledge")) : "→",
    target: entityLabel(target, i18n.language),
  }) : null;
  const saveRequest = chatId ? { loupist_id: loupistId, thread_id: chatId, message_id: message.id } : undefined;
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const [dismissError, setDismissError] = useState<{ recordId: string; message: string } | null>(null);
  const [openPanel, setOpenPanel] = useState<OpenPanel>(savedDetailIds ? "saved" : null);
  const learnedId = useId();
  useEffect(() => {
    if (savedDetailIds && !hideSummary) {
      setOpenPanel("saved");
      setDrawerOpen(true);
    }
  }, [savedDetailIds, hideSummary]);
  const chipsId = useId();
  const usedId = useId();
  const learnedExpanded = openPanel === "learned";
  const usedScope = openPanel === "used:principles" ? "principles" : openPanel === "used:pages" ? "pages" : null;
  const usedExpanded = usedScope !== null;
  const expanded = openPanel === "saved";
  const memoryContext = useChatSetAside();
  const saveOff = memoryContext?.saveOff ?? false;
  const movedReads = chatMap && chatMap.loupistId === loupistId && chatMap.chatId === chatId
    ? thesisMovesFor(chatMap.events.filter(event => event.originChatId === chatId), message.id) : [];
  // Names read only when this answer moved a read.
  const assetName = useAssetNames(bridge, loupistId, movedReads.length > 0);
  const thesisMoves = movedReads.map(move => ({ ...move, name: assetName({ name: move.name, assetId: move.assetId }) }));
  const digest = useLearnedDigest(bridge, loupistId, message, savesMemory(message, saveOff));
  const receipt = chatReceipt(message, additions, { saveOff, thesisMoves, learned: digest });
  const declined = declinedSensitiveMemory(message) && memoryContext?.firstDeclinedMessageId === message.id
    ? <p className="memory-declined" role="note">{t("saveProof.declined")}</p> : null;
  if (!showsReceipt(message) || receipt.empty && !skipped && !savesMemory(message, saveOff)) return declined;

  // Clicking a used row opens it beside chat in the Side Panel; Edit and SavedPrinciple's View open the full Lens page.
  const viewPrinciple = (recordId: string) => go?.({ kind: "page", location: { loupistId, surface: "lens", recordId } });
  const openSaved = (change: MemoryUpdateChange) => {
    if (change.kind === "principle") { viewPrinciple(change.recordId); return; }
    if (change.kind === "Lens") { go?.({ kind: "lens", recordId: change.recordId }); return; }
    if ((change.kind === "Journal" || change.kind === "Research") && bridge) requestLibrary(bridge, loupistId, change.kind === "Journal" ? "journal" : "note");
    const location = knowledgeLocationFromMemoryChange(loupistId, change);
    if (location) go?.({ kind: "memory", location, title: change.title });
    else if (change.kind === "Research") go?.({ kind: "page", location: { loupistId, surface: "note" } });
  };
  /** One saved item opens directly; the list stays open below for its actions. */
  const openSavedGroup = (group: SavedReceiptGroup) => {
    if (group.items.length === 1) { setOpenPanel("saved"); openSaved(group.items[0]); return; }
    setOpenPanel((current) => current === "saved" ? null : "saved");
  };
  const usedItems = usedScope === "principles"
    ? receipt.usedPages.filter(page => page.kind === "principle")
    : receipt.usedPrinciples.length ? receipt.usedPages.filter(page => page.kind !== "principle") : receipt.usedPages;
  const restoreSummaryFocus = () => focusForKeyboard(summaryTriggerRef.current);
  const undoPrinciple = async (recordId: string) => {
    if (!bridge || pendingId) return;
    setPendingId(recordId); setDismissError(null);
    try {
      await bridge.principleArchive({ loupistId, recordId, archived: true });
      setDismissed(current => new Set(current).add(recordId));
      onWorldChanged?.();
      requestAnimationFrame(restoreSummaryFocus);
    }
    catch { setDismissError({ recordId, message: t("principles.error") }); }
    finally { setPendingId(null); }
  };

  const relationPreview = !skipped && go && edge && source && target && relation ? <button type="button" className="answer-map-preview" aria-label={relation} title={relation} onClick={() => go({ kind: "page", location: {
    loupistId, surface: "world", selection: { kind: "claim", id: claimIdForEdge(edge) },
  } })}>
    {/* The Map's own glyph: the pill opens this relation there. */}
    <NetworkIcon aria-hidden="true" />
    <span>{entityLabel(source, i18n.language)}</span><small>{edge.relation ? relationName(edge.relation, i18n.getFixedT(null, "knowledge")) : "→"}</small><span>{entityLabel(target, i18n.language)}</span>
  </button> : null;

  if (compact) {
    const discarded = update?.discardedMemoryItems;
    const learnedCount = (receipt.learned?.sections ?? 0)
      + receipt.saved.reduce((sum, group) => sum + group.items.length, 0)
      + receipt.setup.length;
    const worldCount = receipt.names + receipt.relationships;
    const usedCount = receipt.usedPages.length;
    const outcomes = message.itemOutcomes ?? [];
    const unsaved = outcomes.filter(item => ["dependent", "refused", "moved"].includes(item.outcome)).length;
    const mixed = unsaved > 0;
    const hasExpandableDetail = outcomes.length > 0 || learnedCount > 0 || worldCount > 0 || usedCount > 0 || Boolean(edge && source && target && relation);
    const hasVisibleMove = receipt.thesisMoves.length > 0;
    const summaryLabel = mixed ? t("memorySaving.unsavedCount", { count: unsaved }) : learnedCount > 0 && worldCount > 0
      ? t("chatReceipt.summaryLearnedWorld", { learned: formatNumber(learnedCount), world: formatNumber(worldCount) })
      : learnedCount > 0
        ? t("chatReceipt.summaryLearned", { count: learnedCount, formattedCount: formatNumber(learnedCount) })
        : worldCount > 0
          ? t("chatReceipt.summaryWorld", { count: worldCount, formattedCount: formatNumber(worldCount) })
          : usedCount > 0
            ? t("chatReceipt.summaryUsed", { count: usedCount, formattedCount: formatNumber(usedCount) })
            : outcomes.length ? t("memorySaving.outcomes.label") : null;
    const numbersLabel = !bot && receipt.numbersToCheck
      ? t("chatReceipt.numbersToCheck", { count: receipt.numbersToCheck, formattedCount: formatNumber(receipt.numbersToCheck) })
      : null;
    const shownRelationPreview = showRelationPreview ? relationPreview : null;
    const hasVisibleReceipt = Boolean(
      skipped
      || discarded?.length
      || mixed
      || declined
      || hasVisibleMove
      || receipt.unsavedTheses.length
      || receipt.skippedKinds.length
      || numbersLabel,
    );
    if (hideSummary && !hasVisibleReceipt && !shownRelationPreview) return declined;

    if (!drawerOpen) {
      return (
        <div
          className="memory-row memory-row-compact"
          data-testid="memory-row"
          data-expanded="false"
          data-has-preview={shownRelationPreview ? "true" : undefined}
          data-has-visible-receipt={hasVisibleReceipt ? "true" : undefined}
          data-print="omit"
        >
          {shownRelationPreview}
          <nav className="chat-receipt" data-save-skipped={skipped || Boolean(discarded?.length || mixed) || undefined} aria-label={t("chatReceipt.label")}>
            <MemorySaveWarning showOutcomes={false} reason={update?.skipReason} items={discarded} message={message} saveRequest={saveRequest} />
            <div className="chat-receipt-line">
              {!hideSummary && hasExpandableDetail && summaryLabel ? (
                <span className="chat-receipt-item" data-receipt="memory-summary">
                  <span className="chat-receipt-separator" aria-hidden="true">·</span>
                  <button
                    ref={summaryTriggerRef}
                    type="button"
                    className="chat-receipt-segment memory-summary-trigger"
                    data-learned={learnedCount + worldCount > 0 ? "true" : undefined}
                    aria-expanded={false}
                    aria-controls={drawerId}
                    onClick={() => setDrawerOpen(true)}
                  >
                    <span>{summaryLabel}</span>
                    <ChevronRightIcon aria-hidden="true" />
                  </button>
                </span>
              ) : !hideSummary && !hasVisibleMove && !skipped && !message.itemOutcomes?.length && savesMemory(message, saveOff) ? (
                <span className="chat-receipt-item" data-receipt="nothing-new">
                  <span className="chat-receipt-separator" aria-hidden="true">·</span>
                  <span className="chat-receipt-text">{t("chatReceipt.nothingNew")}</span>
                </span>
              ) : null}
              {receipt.names > 0 ? (
                <span className="sr-only" data-receipt="names">
                  {t("chatReceipt.names", { count: receipt.names, formattedCount: formatNumber(receipt.names) })}
                </span>
              ) : null}
              {receipt.thesisMoves.map((move) => {
                const label = move.from
                  ? t("chatReceipt.thesisMovedFrom", { name: move.name, from: verdictLabel(move.from), verdict: verdictLabel(move.verdict) })
                  : t("chatReceipt.thesisMoved", { name: move.name, verdict: verdictLabel(move.verdict) });
                return (
                  <span className="chat-receipt-item" data-receipt={`thesis:${move.assetId}`} key={`thesis:${move.assetId}`}>
                    <span className="chat-receipt-separator" aria-hidden="true">·</span>
                    {go ? (
                      <button
                        type="button"
                        className="chat-receipt-segment"
                        data-learned="true"
                        onClick={() => {
                          const target = savedAssetTarget(loupistId, { assetId: move.assetId, name: move.name }, { section: "history" });
                          if (target) go({ kind: "asset", target });
                        }}
                      >
                        {label}
                      </button>
                    ) : (
                      <span className="chat-receipt-text" data-learned="true">{label}</span>
                    )}
                  </span>
                );
              })}
              {receipt.unsavedTheses.map((unsaved) => (
                <span className="chat-receipt-item" data-receipt={`thesis-unsaved:${unsaved.assetId}`} key={`thesis-unsaved:${unsaved.assetId}`}>
                  <span className="chat-receipt-separator" aria-hidden="true">·</span>
                  <span className="chat-receipt-text" data-unsaved="true">{t("chatReceipt.thesisNotSaved", { name: unsaved.name })}</span>
                </span>
              ))}
              {receipt.skippedKinds.map((kind) => {
                const label = kind.name === "journal_save"
                  ? t("chatReceipt.journalNotSaved")
                  : t("chatReceipt.kindNotAdded", { name: mapKindLabel(kind) });
                return (
                  <span className="chat-receipt-item" data-receipt={`kind-skipped:${kind.name}`} key={`kind-skipped:${kind.name}`}>
                    <span className="chat-receipt-separator" aria-hidden="true">·</span>
                    <span className="chat-receipt-text" data-unsaved="true">{label}</span>
                  </span>
                );
              })}
              {numbersLabel ? (
                <span className="chat-receipt-item" data-receipt="numbers">
                  <span className="chat-receipt-separator" aria-hidden="true">·</span>
                  <FigureWarnings message={message} label={numbersLabel}>
                    <button type="button" className="chat-receipt-segment">
                      {numbersLabel}
                    </button>
                  </FigureWarnings>
                </span>
              ) : null}
            </div>
          </nav>
          {declined}
        </div>
      );
    }
  }

  return (
    <div className={`memory-row${compact ? " memory-row-compact" : ""}`} data-testid="memory-row" data-expanded={compact ? true : (expanded || usedExpanded || learnedExpanded)} data-print={compact ? "omit" : undefined} id={compact ? drawerId : undefined}>
      {compact ? (
        <div className="memory-drawer-header">
          <button
            ref={summaryTriggerRef}
            type="button"
            className="chat-receipt-segment memory-summary-trigger"
            aria-expanded={true}
            aria-controls={drawerId}
            onClick={() => setDrawerOpen(false)}
          >
            <span>{t("chatReceipt.label")}</span>
            <ChevronDownIcon aria-hidden="true" />
          </button>
        </div>
      ) : null}
      {relationPreview}
      <ChatReceipt
        receipt={receipt}
        showNothingNew={savesMemory(message, saveOff)}
        listId={chipsId}
        listExpanded={expanded}
        onShowOnMap={chatMap ? (ids) => chatMap.select(ids) : undefined}
        usedListId={usedId}
        usedScope={usedScope}
        onToggleUsed={(scope) => setOpenPanel(current => current === `used:${scope}` ? null : `used:${scope}`)}
        learnedListId={learnedId}
        learnedExpanded={learnedExpanded}
        onToggleLearned={() => setOpenPanel(current => current === "learned" ? null : "learned")}
        onSaved={openSavedGroup}
        onOpenThesis={go ? move => {
          // The receipt's page at the thesis history.
          const target = savedAssetTarget(loupistId, { assetId: move.assetId, name: move.name }, { section: "history" });
          if (target) go({ kind: "asset", target });
        } : undefined}
        message={message}
        saveRequest={saveRequest}
      />
      {learnedExpanded && digest ? <LearnedCard id={learnedId} bridge={bridge} loupistId={loupistId} digest={digest}
        onChanged={onWorldChanged} onFocusFallback={compact ? restoreSummaryFocus : undefined} /> : null}
      {usedExpanded ? <UsedMemory id={usedId} bridge={bridge} loupistId={loupistId} refreshKey={chatMap?.map} pages={usedItems}
        onEdit={go ? viewPrinciple : undefined} onChanged={onWorldChanged} /> : null}
      {expanded ? <ul className="memory-update-changes" id={chipsId} aria-label={t("messageMemoryRow.savedInThisAnswer")}>
        {changes.filter((change) => change.kind !== "Lens").map((change) => {
          if (change.kind === "principle") return <li className="memory-update-change memory-principle" key={change.recordId} data-memory-change="create:principle">
            <SavedPrinciple showLabel={false} title={change.title} statement={change.statement} undone={dismissed.has(change.recordId)} pending={pendingId !== null} onUndo={!dismissed.has(change.recordId) && bridge ? () => void undoPrinciple(change.recordId) : undefined} onView={go ? () => viewPrinciple(change.recordId) : undefined} />
            {dismissError?.recordId === change.recordId ? <span role="alert">{dismissError.message}</span> : null}
          </li>;
          if (change.kind === "Journal") return <li className="memory-update-change memory-journal" key={change.recordId} data-memory-change={`${change.operation}:journal`}><span>{t("journal.saved", { judgment: change.title })}</span>{go ? <button type="button" onClick={() => openSaved(change)}>{t("journal.view")}</button> : null}</li>;
          const location = change.kind === "Research" ? null : knowledgeLocationFromMemoryChange(loupistId, change);
          const learned = change.kind === "World";
          return <li className="memory-update-change" key={change.recordId} data-memory-change={`${change.operation}:${change.kind}`}>
            <div className="memory-change-title">
              <span className="memory-chip-verb">{memoryChangeVerb(change)}</span>
              {location && go ? <button type="button" onClick={() => openSaved(change)}>{change.title}</button> : <span>{change.title}</span>}
              {change.userProvided ? <small className="memory-chip-verb" data-testid="memory-change-provided">{t("messageMemoryRow.userProvided")}</small> : null}
            </div>
            {learned ? <>
              {change.lesson ? <span>{change.lesson}</span> : null}
              {change.basis ? <small>{t("messageMemoryRow.basis", { value: change.basis })}</small> : null}
              {change.futureUse ? <small>{t("messageMemoryRow.nextUse", { value: change.futureUse })}</small> : null}
            </> : null}
            <WorldProcessingStatus active={active && expanded} jobId={change.worldJobId} initialStatus={change.worldStatus} readJob={onReadWorldJob} onChanged={onWorldChanged}
              retrySource={change.kind === "Source" && bridge ? () => bridge.knowledgeGraphRetrySource({ loupistId, recordId: change.recordId }) : undefined} />
            {learned && location && go ? <button type="button" onClick={() => go({ kind: "page", location })}>{t("messageMemoryRow.openIn", { value: t("workspaceEvidence.kind.world") })}</button> : null}
          </li>;
        })}
      </ul> : null}
      {/* After the receipt: it names the one thing that was not kept, under what was. */}
      {declined}
    </div>
  );
}

/** Both ends exist and are not one thing (`oneName`). */
function distinctEnds(source: KnowledgeMapNode | undefined, target: KnowledgeMapNode | undefined) {
  return !!source && !!target && !oneName(source, target, i18n.language);
}

type UsedItem = { recordId: string; title: string; kind: LensKind };

type CatalogState = {
  present: ReadonlySet<string>;
  archived: ReadonlySet<string>;
};

function UsedItemMenu({ title, disabled, onNotThisTime, onEdit, onArchive }: {
  title: string;
  disabled: boolean;
  onNotThisTime?: () => void;
  onEdit?: () => void;
  onArchive?: () => void;
}) {
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button type="button" variant="ghost" size="icon-sm" className="used-memory-more" aria-label={t("usedMemory.optionsFor", { title })}>
        <EllipsisIcon aria-hidden="true" />
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end">
      {onNotThisTime ? <DropdownMenuItem disabled={disabled} onSelect={onNotThisTime}>{t("usedMemory.notThisTime")}</DropdownMenuItem> : null}
      {onEdit ? <DropdownMenuItem onSelect={onEdit}>{t("usedMemory.edit")}</DropdownMenuItem> : null}
      {onArchive ? <DropdownMenuItem disabled={disabled} onSelect={onArchive}>{t("usedMemory.archive")}</DropdownMenuItem> : null}
    </DropdownMenuContent>
  </DropdownMenu>;
}

/**
 * The pages and principles that shaped this answer: compact 1-row exploration
 * links that open beside chat in the Side Panel, with Not this time, Edit, and
 * Archive tucked into a quiet trailing overflow menu.
 */
function UsedMemory({ id, bridge, loupistId, refreshKey, pages, onEdit, onChanged }: {
  id: string; bridge?: LoupistBridge; loupistId: string; refreshKey?: unknown; pages: readonly UsedItem[];
  onEdit?: (recordId: string) => void; onChanged?: () => void;
}) {
  const go = useGo();
  const setAside = useChatSetAside();
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<CatalogState | null>(null);
  const [sessionArchived, setSessionArchived] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    if (!bridge) return;
    let live = true;
    void bridge.knowledgeCatalog({ loupistId }).then((result) => {
      if (!live) return;
      setCatalog({
        present: new Set(result.lenses.map((item) => item.recordId)),
        archived: new Set(result.lenses.filter((item) => Boolean(item.archived)).map((item) => item.recordId)),
      });
    }).catch(() => { /* A failed read does not prove deletion or archival. */ });
    return () => { live = false; };
  }, [bridge, loupistId, refreshKey]);
  const run = async (recordId: string, action: () => Promise<void>) => {
    if (pending) return;
    setPending(recordId); setError(null);
    try { await action(); }
    catch { setError(recordId); }
    finally { setPending(null); }
  };
  const archiveItem = async (recordId: string, value: boolean) => {
    if (!bridge) return;
    await bridge.knowledgeLensArchive({ loupistId, recordId, archived: value });
    setSessionArchived((current) => {
      const next = new Set(current);
      if (value) next.add(recordId); else next.delete(recordId);
      return next;
    });
    setCatalog((current) => {
      if (!current) return current;
      const nextArchived = new Set(current.archived);
      if (value) nextArchived.add(recordId); else nextArchived.delete(recordId);
      return { ...current, archived: nextArchived };
    });
    onChanged?.();
  };
  const visiblePages = pages.filter((item) => !(catalog?.archived.has(item.recordId) && !sessionArchived.has(item.recordId)));
  const row = (item: UsedItem) => {
    const aside = setAside?.ids.has(item.recordId) ?? false;
    const removed = catalog !== null && !catalog.present.has(item.recordId);
    const archivedInSession = sessionArchived.has(item.recordId);
    const kindLabel = item.kind === "principle"
      ? t("memorySaving.discardedKind.principle")
      : i18n.t(`knowledge:pageReader.kind.${item.kind}`);
    const canArchive = item.kind !== "principle" && item.kind !== "perspective" && Boolean(bridge);
    const hasMenu = Boolean(setAside || onEdit || canArchive);

    if (removed) {
      return <li key={item.recordId} className="used-memory-item is-muted">
        <div className="used-memory-row">
          <i className="used-memory-marker" data-kind={item.kind} aria-hidden="true" />
          <span className="used-memory-title is-muted" title={item.title}><s>{item.title}</s></span>
          <span className="used-memory-status">{t("usedMemory.removed")}</span>
        </div>
        {error === item.recordId ? <span role="alert">{t("usedMemory.error")}</span> : null}
      </li>;
    }

    if (aside) {
      return <li key={item.recordId} className="used-memory-item is-muted" data-set-aside="true">
        <div className="used-memory-row">
          <i className="used-memory-marker" data-kind={item.kind} aria-hidden="true" />
          <span className="used-memory-title is-muted" title={item.title}>{item.title}</span>
          <span className="used-memory-status" role="status">
            {t("usedMemory.setAside")} ·{" "}
            <button type="button" className="used-memory-inline-action" disabled={pending !== null} onClick={() => void run(item.recordId, () => setAside!.toggle(item.recordId, false))}>{t("usedMemory.undo")}</button>
          </span>
        </div>
        {error === item.recordId ? <span role="alert">{t("usedMemory.error")}</span> : null}
      </li>;
    }

    if (archivedInSession) {
      return <li key={item.recordId} className="used-memory-item is-muted" data-archived="true">
        <div className="used-memory-row">
          <i className="used-memory-marker" data-kind={item.kind} aria-hidden="true" />
          <span className="used-memory-title is-muted" title={item.title}>{item.title}</span>
          <span className="used-memory-status" role="status">
            {t("usedMemory.archived")} ·{" "}
            <button type="button" className="used-memory-inline-action" disabled={pending !== null} onClick={() => void run(item.recordId, () => archiveItem(item.recordId, false))}>{t("usedMemory.undo")}</button>
          </span>
        </div>
        {error === item.recordId ? <span role="alert">{t("usedMemory.error")}</span> : null}
      </li>;
    }

    const rowContent = <>
      <i className="used-memory-marker" data-kind={item.kind} aria-hidden="true" />
      <span className="used-memory-title" title={item.title}>{item.title}</span>
      <span className="used-memory-kind">{kindLabel}</span>
    </>;

    return <li key={item.recordId} className="used-memory-item">
      <div className="used-memory-row">
        {go ? <button type="button" className="used-memory-open" onClick={() => go({ kind: "lens", recordId: item.recordId })}>{rowContent}</button>
          : <div className="used-memory-open is-static">{rowContent}</div>}
        {hasMenu ? <UsedItemMenu
          title={item.title}
          disabled={pending !== null}
          onNotThisTime={setAside ? () => void run(item.recordId, () => setAside.toggle(item.recordId, true)) : undefined}
          onEdit={onEdit ? () => onEdit(item.recordId) : undefined}
          onArchive={canArchive ? () => void run(item.recordId, () => archiveItem(item.recordId, true)) : undefined}
        /> : null}
      </div>
      {error === item.recordId ? <span role="alert">{t("usedMemory.error")}</span> : null}
    </li>;
  };
  return <ul className="used-memory" id={id}>
    {visiblePages.length ? visiblePages.map(row) : <li className="used-memory-item is-status">
      <span className="used-memory-status" role="status">{t("usedMemory.noneActive")}</span>
    </li>}
  </ul>;
}
