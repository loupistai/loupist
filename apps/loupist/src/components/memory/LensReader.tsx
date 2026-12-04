import i18n from "@/i18n";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeftIcon, EllipsisIcon } from "lucide-react";
import type { ChatThread, KnowledgeCatalog, KnowledgeLocation, KnowledgePin, LoupistBridge, PageView } from "../../types";
import type { MemoryUsage } from "../../contracts/knowledge";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { LensLearningPanel } from "../knowledge/LensLearningPanel";
import { PrincipleForm } from "../map/PrincipleForm";
import { SharedOrigin } from "../sharing/SharedOrigin";
import { PageReader } from "./PageReader";
import { groupOf } from "./lensGroups";
import { conversationLinks, conversationName, dateLine, day, itemMarkdown, itemStates, kindName, pageFacts, type LensItem, type PageFacts } from "./lensRows";
import { StateChips } from "./LensList";
import { lensFailureText } from "./lensReads";

const t = i18n.getFixedT(null, "knowledge");

/** "Last consulted for an answer on {date}", or nothing for an item no answer has consulted. */
const lastConsulted = (usage: MemoryUsage | undefined) => usage?.usedCount ? t("lensPage.usage.last", { date: day(usage.lastUsedAtMs) }) : "";

/** The conversations that consulted the item. No count: the host's number merges being handed the item with citing it. */
function ConsultedIn({ usage, threads, onOpenChat }: { usage?: MemoryUsage; threads: readonly ChatThread[]; onOpenChat: (threadId: string, messageId?: string) => void }) {
  const rows = conversationLinks(usage, threads);
  if (!rows.length) return null;
  return <section className="memory-reader-section" data-lens-consulted aria-label={t("lensPage.usage.heading")}><h3>{t("lensPage.usage.heading")}</h3><ul>
    {rows.map(row => <li key={row.chatId}><button type="button" dir="auto" onClick={() => onOpenChat(row.chatId)}>{row.name}</button><small>{row.when}</small></li>)}
  </ul></section>;
}

/** A button whose hover and focus say what it will do and how to undo it. */
function Explained({ hint, children }: { hint: string; children: ReactNode }) {
  return <Tooltip><TooltipTrigger asChild>{children}</TooltipTrigger><TooltipContent className="lens-action-hint">{hint}</TooltipContent></Tooltip>;
}

export type LensReaderProps = {
  item?: LensItem; takeFocus?: boolean; bridge: LoupistBridge; loupistId: string; usage: ReadonlyMap<string, MemoryUsage>; threads: readonly ChatThread[];
  onOpenChat: (threadId: string, messageId?: string) => void; onChanged: () => void; onRemoved: (item: LensItem) => void; onClose: () => void; backLabel: string;
  catalog: KnowledgeCatalog; onOpenKnowledge: (location: KnowledgeLocation) => void; onOpenPage: (recordId: string) => void; onAsk: (pin: KnowledgePin) => void;
  onShare?: (recordId: string) => void; onAboutShared?: () => void;
};

/** The open item: its content first, then where it was consulted and what the user can do with it. */
export function LensReader({ item, takeFocus, bridge, loupistId, usage, threads, onOpenChat, onChanged, onRemoved, onClose, backLabel, catalog, onOpenKnowledge, onOpenPage, onAsk, onShare, onAboutShared }: LensReaderProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [sectionEditing, setSectionEditing] = useState(false);
  const [copied, setCopied] = useState(false);
  const [page, setPage] = useState<PageView>();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { setError(null); setEditing(false); setSectionEditing(false); setCopied(false); setPage(undefined); }, [item?.id]);
  useEffect(() => { if (item?.principle && takeFocus) heading.current?.focus({ preventScroll: true }); }, [item?.id, item?.principle, takeFocus]);
  if (!item) return <aside className="memory-reader is-empty" data-testid="memory-reader" aria-hidden="true" />;
  const act = async (action: () => Promise<unknown>, after?: () => void) => {
    setBusy(true); setError(null);
    try { await action(); after?.(); onChanged(); }
    catch (cause) { setError(lensFailureText(cause, "change")); }
    finally { setBusy(false); }
  };
  const used = usage.get(item.id);
  const fixed = groupOf(item.kind)?.fixed;
  const facts: PageFacts | undefined = page && page.recordId === item.id ? pageFacts(page) : undefined;
  const archive = () => item.principle ? bridge.principleArchive({ loupistId, recordId: item.id, archived: true }) : bridge.knowledgeLensArchive({ loupistId, recordId: item.id, archived: true });
  const copy = async () => {
    try { await navigator.clipboard.writeText(itemMarkdown(item, page)); setCopied(true); }
    catch { setError(t("lensPage.actions.copyFailed")); }
  };
  const ask = () => onAsk({ kind: "lens", loupistId, objectId: item.id, recordId: item.id, label: item.title });
  const back = <Button variant="ghost" size="sm" className="memory-reader-back" data-testid="memory-reader-back" onClick={onClose}><ArrowLeftIcon aria-hidden="true" /><span className="memory-reader-back-label">{backLabel}</span></Button>;
  const locked = busy || sectionEditing;
  const stopping = fixed ? null : <>
    <Explained hint={t(item.paused ? "lensPage.actions.resumeHint" : "lensPage.actions.pauseHint")}>
      <Button size="sm" variant="outline" disabled={locked} data-lens-action={item.paused ? "resume" : "pause"} aria-pressed={item.paused}
        onClick={() => void act(() => bridge.knowledgeLensPause({ loupistId, recordId: item.id, paused: !item.paused }))}>{t(item.paused ? "lensPage.actions.resume" : "lensPage.actions.pause")}</Button>
    </Explained>
    <Explained hint={t("lensPage.actions.removeHint")}>
      <Button size="sm" variant="ghost" disabled={locked} data-lens-action="remove" onClick={() => void act(archive, () => onRemoved(item))}>{t("lensPage.actions.remove")}</Button>
    </Explained>
  </>;
  const more = <DropdownMenu>
    <DropdownMenuTrigger asChild><Button size="sm" variant="ghost" data-lens-action="more" aria-label={t("lensPage.actions.more")}><EllipsisIcon aria-hidden="true" /></Button></DropdownMenuTrigger>
    <DropdownMenuContent align="end">
      {item.principle ? <DropdownMenuItem onSelect={ask}>{t("lensWorkspace.discussInChat")}</DropdownMenuItem> : null}
      <DropdownMenuItem onSelect={() => void copy()}>{t("lensPage.actions.copyMarkdown")}</DropdownMenuItem>
      {onShare && item.principle ? <DropdownMenuItem data-share-item onSelect={() => onShare(item.id)}>{i18n.t("sharing:share")}</DropdownMenuItem> : null}
    </DropdownMenuContent>
  </DropdownMenu>;
  const status = <>
    {item.paused ? <p className="lens-reader-status" role="status">{t("lensPage.state.pausedHint")}</p> : null}
    {copied ? <p className="lens-reader-status" role="status">{t("lensPage.actions.copied")}</p> : null}
    {error ? <p className="memory-reader-error" role="alert">{error}</p> : null}
  </>;
  if (!item.principle) {
    const states = itemStates(item, used, facts);
    return <aside className="memory-reader is-lens" data-testid="memory-reader" data-lens-paused={item.paused || undefined} aria-label={item.title}>
      <PageReader bridge={bridge} loupistId={loupistId} recordId={item.id} catalog={catalog} toolbar={back} takeFocus={takeFocus}
        usage={[...states.map(state => state.label), lastConsulted(used)].filter(Boolean).join(" · ") || undefined}
        chatTitle={chatId => { const thread = threads.find(entry => entry.id === chatId); return thread ? conversationName(thread, Date.parse(thread.updated_at)) : undefined; }}
        onOpenPage={onOpenPage} onOpen={onOpenKnowledge} onAsk={onAsk} onChanged={onChanged} onLoaded={setPage} onEditingChange={setSectionEditing} actions={<>{stopping}{more}</>}>
        {item.kind === "method" && item.learned ? <LensLearningPanel bridge={bridge} loupistId={loupistId} node={{ kind: "lens_method", recordId: item.id }} revisionId={item.revisionId} archiveLocked={sectionEditing} onArchived={onChanged} /> : null}
        <ConsultedIn usage={used} threads={threads} onOpenChat={onOpenChat} />
        {status}
      </PageReader>
    </aside>;
  }
  const principle = item.principle;
  const originThread = principle.originChatId ? threads.find(thread => thread.id === principle.originChatId) : undefined;
  const origin = principle.origin === "shared" ? null : t(`lensPage.origin.${principle.origin === "feedback" || principle.origin === "chat" ? principle.origin : "settings"}`, { date: day(principle.createdAtMs) });
  return <aside className="memory-reader" data-testid="memory-reader" data-lens-paused={item.paused || undefined} aria-label={item.title}>
    {back}
    <p className="memory-reader-kind"><span>{kindName(item.kind)}</span><span>{dateLine(item)}</span><StateChips states={itemStates(item, used, facts)} />{used?.usedCount ? <span>{lastConsulted(used)}</span> : null}</p>
    {editing ? <PrincipleForm bridge={bridge} loupistId={loupistId} principle={principle} onCancel={() => setEditing(false)} onSaved={() => { setEditing(false); onChanged(); }} />
      : <>
        <h2 ref={heading} tabIndex={-1} dir="auto" className="memory-reader-statement">{item.title}</h2>
        {item.title !== principle.statement ? <p className="memory-reader-rule" dir="auto">{principle.statement}</p> : null}
      </>}
    <SharedOrigin bridge={bridge} loupistId={loupistId} subjectId={item.id} onAbout={onAboutShared} />
    {!editing && principle.why ? <section className="memory-reader-section"><h3>{t("memoryPage.reader.why")}</h3><p dir="auto">{principle.why}</p></section> : null}
    {!editing && principle.example ? <section className="memory-reader-section"><h3>{t("memoryPage.reader.example")}</h3><p dir="auto">{principle.example}</p></section> : null}
    <ConsultedIn usage={used} threads={threads} onOpenChat={onOpenChat} />
    {origin ? <section className="memory-reader-section" data-lens-origin><h3>{t("lensPage.origin.heading")}</h3><p>{origin}</p>
      {originThread ? <Button variant="link" size="sm" className="memory-origin-chat" onClick={() => principle.originMessageId ? onOpenChat(originThread.id, principle.originMessageId) : onOpenChat(originThread.id)}>{t("lensPage.origin.open", { title: conversationName(originThread, principle.createdAtMs) })}</Button> : null}
    </section> : null}
    {status}
    <div className="memory-reader-actions">
      <Button size="sm" disabled={busy || editing} data-lens-action="edit" onClick={() => setEditing(true)}>{t("memoryPage.actions.edit")}</Button>
      {stopping}{more}
    </div>
  </aside>;
}
