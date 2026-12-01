import { SavedScripts } from "./SavedScripts";
import { useEffect, useRef, useState } from "react";
import i18n, { useTranslation } from "@/i18n";
import type { LearnedDigest, LoupistBridge, PageView, SectionView } from "../../types";
import { learnedSummary } from "../../chat/receipt";
import { defaultSectionHeading, displaySectionHeading, historySectionHeading } from "../../knowledge/hostDefaults";
import { errorMessage } from "../../lib/errors";
import { focusForKeyboard } from "../../lib/inputModality";
import { Button } from "../ui/button";
import { useFixMemory } from "../memory/fixMemory";
import { useGo } from "../navigation/Open";
import { joinMeta } from "./BotPost";

const t = i18n.getFixedT(null, "chat");
const CHANGED = ["added", "replaced", "retired"] as const;
type Change = { opId: string; key: string; outcome: (typeof CHANGED)[number] };

const excerpt = (section: SectionView | undefined) => {
  const text = section?.markdown.replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1").replace(/[#*_`>]/gu, "").replace(/\s+/gu, " ").trim() ?? "";
  return text.length > 140 ? `${text.slice(0, 140).trimEnd()}…` : text;
};

export function LearnedCard({ id, bridge, loupistId, digest, onChanged, onFocusFallback }: {
  id: string;
  bridge?: LoupistBridge;
  loupistId: string;
  digest: LearnedDigest;
  onChanged?: () => void;
  onFocusFallback?: () => void;
}) {
  useTranslation("chat");
  const go = useGo();
  const fix = useFixMemory();
  const rootRef = useRef<HTMLDivElement>(null);
  const [pages, setPages] = useState<ReadonlyMap<string, PageView>>(new Map());
  const [forgotten, setForgotten] = useState<ReadonlyMap<string, { opId: string; heading: string }>>(new Map());
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const summary = learnedSummary(digest);
  const recordIds = summary?.pages.map(page => page.recordId).join("\n") ?? "";

  useEffect(() => {
    if (!bridge || !recordIds) return;
    let live = true;
    void Promise.all(recordIds.split("\n").map(recordId => bridge.knowledgeLensRead({ loupistId, recordId }).catch(() => null)))
      .then(read => { if (live) setPages(new Map(read.flatMap(page => page ? [[page.recordId, page] as const] : []))); });
    return () => { live = false; };
  }, [bridge, loupistId, recordIds]);
  if (!summary && !digest.scripts?.length) return null;

  const current = (recordId: string, key: string) => {
    const body = pages.get(recordId)?.body;
    return body && body.kind !== "principle" ? body.sections.find(section => section.key === key) : undefined;
  };
  const restoreRowFocus = (rowOpId: string) => {
    requestAnimationFrame(() => {
      const container = rootRef.current;
      const rowButton = container?.querySelector<HTMLButtonElement>(`li[data-op-id="${CSS.escape(rowOpId)}"] .learned-actions button:not([disabled])`);
      if (rowButton) { focusForKeyboard(rowButton); return; }
      const nextButton = container?.querySelector<HTMLButtonElement>(".learned-actions button:not([disabled]), .learned-page-title");
      if (nextButton) { focusForKeyboard(nextButton); return; }
      onFocusFallback?.();
    });
  };
  const apply = async (rowOpId: string, run: (bridge: LoupistBridge) => Promise<PageView>, after: (page: PageView) => void) => {
    if (!bridge || busy) return;
    setBusy(rowOpId); setError(null);
    try {
      const page = await run(bridge);
      setPages(existing => new Map(existing).set(page.recordId, page));
      after(page);
      onChanged?.();
      restoreRowFocus(rowOpId);
    } catch (cause) { setError(errorMessage(cause, t("learnedCard.error"))); }
    finally { setBusy(null); }
  };
  const forget = (recordId: string, key: string, heading: string, rowOpId: string) => void apply(rowOpId, b => b.memorySectionForget({ loupistId, recordId, key }), page => {
    const entry = page.history.find(item => item.op === "retire" && item.key === key);
    if (entry) setForgotten(existing => new Map(existing).set(rowOpId, { opId: entry.opId, heading }));
  });
  const undo = (rowOpId: string) => {
    const opId = forgotten.get(rowOpId)?.opId;
    if (opId) void apply(rowOpId, b => b.memoryOpUndo({ loupistId, opId }), () => setForgotten(existing => { const next = new Map(existing); next.delete(rowOpId); return next; }));
  };

  return <div ref={rootRef} className="learned-card" id={id} role="group" aria-label={t("learnedCard.label")}>
    {digest.scripts?.length ? <SavedScripts scripts={digest.scripts} bridge={bridge} loupistId={loupistId} /> : null}
    {summary?.pages.map(page => {
      const view = pages.get(page.recordId);
      const changes: Change[] = page.outcomes.flatMap(outcome => CHANGED.includes(outcome.outcome as Change["outcome"]) && outcome.key ? [{ opId: outcome.opId, key: outcome.key, outcome: outcome.outcome as Change["outcome"] }] : []);
      return <section key={page.recordId} className="learned-page" data-learned-page={page.recordId}>
        <header>
          <button type="button" className="learned-page-title" onClick={() => go?.({ kind: "lens", recordId: page.recordId })}>{(view ?? page).title}</button>
          <span className="learned-page-kind">{joinMeta([i18n.t(`knowledge:pageReader.kind.${page.kind}`), page.created && t("learnedCard.new")])}</span>
        </header>
        <ul>
          {changes.map(change => {
            const liveSection = change.outcome === "retired" ? undefined : current(page.recordId, change.key);
            const exactEntry = view?.history.find(item => item.opId === change.opId);
            const retiredEntry = exactEntry
              ?? view?.history.find(item => item.op === "retire" && item.key === change.key)
              ?? view?.history.find(item => item.key === change.key);
            const remembered = forgotten.get(change.opId);
            const gone = remembered !== undefined;
            // A heading the app wrote (a principle's statement, a learned method's steps) reads in the interface language.
            const heading = change.outcome === "retired"
              ? (retiredEntry
                ? historySectionHeading(retiredEntry)
                : defaultSectionHeading(change.key) ?? i18n.t("knowledge:pageReader.unnamedSection"))
              : liveSection
                ? displaySectionHeading(change.key, liveSection.heading)
                : remembered?.heading
                  ?? (exactEntry ? historySectionHeading(exactEntry) : defaultSectionHeading(change.key) ?? change.key);
            const pending = busy === change.opId;
            return <li key={change.opId} data-op-id={change.opId} data-outcome={change.outcome} data-forgotten={gone || undefined}>
              <div className="learned-section">
                <span className="learned-verb">{t(`learnedCard.outcome.${change.outcome}`)}</span>
                <strong>{heading}</strong>
                {liveSection && !gone ? <p>{excerpt(liveSection)}</p> : null}
                {gone ? <p role="status">{t("learnedCard.forgotten")}</p> : null}
              </div>
              <div className="learned-actions">
                {gone ? <Button variant="ghost" size="sm" disabled={pending} onClick={() => undo(change.opId)}>{t("learnedCard.undo")}</Button> : liveSection ? <>
                  {fix && view ? <Button variant="ghost" size="sm" aria-label={t("learnedCard.fixSection", { heading })} onClick={() => fix({ kind: "lens", loupistId, recordId: page.recordId, revisionId: view.revisionId, objectId: page.recordId, label: `${view.title} · ${heading}` })}>{t("learnedCard.fix")}</Button> : null}
                  {bridge ? <Button variant="ghost" size="sm" disabled={pending} aria-label={t("learnedCard.forgetSection", { heading })} onClick={() => forget(page.recordId, change.key, heading, change.opId)}>{t("learnedCard.forget")}</Button> : null}
                </> : null}
              </div>
            </li>;
          })}
        </ul>
      </section>;
    })}
    {error ? <p role="alert" className="learned-error">{error}</p> : null}
  </div>;
}
