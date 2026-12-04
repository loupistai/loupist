import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import type { ChatEvidenceRef, ChatMessage, NumberCheck, MemoryRef } from "../../types";
import { calculationCheck } from "../../chat/numberChecks";
import { evidenceTarget, savedSourceFigure } from "../../chat/navigation";
import type { EvidenceStepLink } from "../../chat/workspace";
import { OpenProvider, useOpenLayer, type OpenLayer } from "../navigation/Open";
import { useConversationScroll } from "../ai-elements/conversation";
import { QuoteEvidencePopover } from "./QuoteEvidence";
import { actionLabel } from "../../chat/runStatus";

export type RevealedResult = { id: string; request: number; comparison?: NumberCheck };

type TurnReveal = RevealedResult & { messageId: string };
const TurnRevealContext = createContext<{
  revealed: TurnReveal | null;
  reveal: (messageId: string, id: string, comparison?: NumberCheck) => void;
} | null>(null);

/** Split cards share the same work ledger while keeping their own answer blocks. */
export function TurnRevealProvider({ children }: { children: ReactNode }) {
  const [revealed, setRevealed] = useState<TurnReveal | null>(null);
  const reveal = useCallback((messageId: string, id: string, comparison?: NumberCheck) => {
    setRevealed((previous) => ({ messageId, id, request: (previous?.request ?? 0) + 1, comparison }));
  }, []);
  const value = useMemo(() => ({ revealed, reveal }), [revealed, reveal]);
  return <TurnRevealContext.Provider value={value}>{children}</TurnRevealContext.Provider>;
}

type Turn = {
  evidenceRefs: ChatEvidenceRef[];
  memoryRefs?: MemoryRef[];
  /** The answer's as-of date; every number popover says "Known as of". */
  asOf?: string;
  /** The execution result a citation or "Show step" asked to reveal inline. */
  revealedResult: RevealedResult | null;
};

const TurnContext = createContext<Turn | null>(null);
const EMPTY: ChatEvidenceRef[] = [];

/** The answer around a citation. Null outside one: a link then has no evidence to resolve. */
export const useTurn = () => useContext(TurnContext);

function stepFor(message: ChatMessage, evidence: ChatEvidenceRef, cell: EvidenceStepLink["cell"]): EvidenceStepLink | undefined {
  const step = message.progress?.items.find((entry) => entry.kind === "tool" && entry.resultIds?.includes(evidence.id));
  const link = step?.kind === "tool" ? { label: actionLabel(step), itemId: step.id } : undefined;
  return cell ? { label: link?.label ?? "", itemId: link?.itemId, cell } : link;
}

/**
 * One answer's open policy. A citation resolves here, where the message's Memory reads and
 * steps are known: Memory opens in the Evidence reader, execution output reveals its step in
 * the thread, a quote basket opens its popover, and everything else goes up with its step.
 */
export function TurnProvider({ message, loupistId, inlineSteps = true, split = false, children }: { message: ChatMessage; loupistId: string; inlineSteps?: boolean; split?: boolean; children: ReactNode }) {
  const conversation = useConversationScroll();
  const [localReveal, setLocalReveal] = useState<RevealedResult | null>(null);
  const shared = useContext(TurnRevealContext);
  const shareReveal = split ? shared?.reveal : undefined;
  const revealedResult = shareReveal
    ? shared?.revealed?.messageId === message.id ? shared.revealed : null
    : localReveal;
  const [quote, setQuote] = useState<{ evidence: ChatEvidenceRef; anchor: HTMLElement; pointer?: string } | null>(null);
  // Read through a ref so the opener stays stable while the answer streams.
  const latest = useRef(message);
  latest.current = message;

  const open = useOpenLayer(useCallback<OpenLayer>((to, how) => {
    if (to.kind !== "evidence") return undefined;
    const current = latest.current;
    const comparison = to.step?.comparison;
    const check = to.figureCheck ?? comparison;
    if (check) {
      const figure = savedSourceFigure(loupistId, current, to.evidence, check);
      if (figure) return figure;
    }
    const target = comparison
      ? { kind: calculationCheck(comparison, to.evidence) ? "step" as const : "reader" as const }
      : evidenceTarget(to.evidence, current.memory_refs, loupistId);
    switch (target.kind) {
      case "artifact": return { kind: "artifact-link", artifactId: target.artifactId };
      case "memory": return { kind: "memory", location: target.location, title: target.title };
      // An asset page read opens that page by its id, else by its ticker.
      case "asset": return { kind: "asset", target: target.target };
      case "step":
        if (inlineSteps) {
          return () => {
            conversation?.holdScrollPosition();
            if (shareReveal) shareReveal(current.id, to.evidence.id, comparison);
            else setLocalReveal((previous) => ({ id: to.evidence.id, request: (previous?.request ?? 0) + 1, comparison }));
          };
        }
        // Outside a chat turn (e.g. a Markdown document in the Work panel), there is no inline step ledger; open the Evidence reader instead.
        return { ...to, step: comparison ? { ...stepFor(current, to.evidence, to.cell), label: stepFor(current, to.evidence, to.cell)?.label ?? "", comparison } : to.step ?? stepFor(current, to.evidence, to.cell) };
      case "quote": return () => {
        // The clicked control, not document.activeElement: a mouse click in WKWebView
        // can leave focus on the page, and a snapshot of that rectangle opens off screen.
        if (!how.anchor) return;
        // The receipt stays beside its citation: the thread does not run on to its end under it.
        conversation?.holdScrollPosition();
        setQuote({ evidence: to.evidence, anchor: how.anchor, pointer: to.cell?.pointer });
      };
      case "browser":
      case "reader": {
        const step = stepFor(current, to.evidence, to.cell);
        return { ...to, step: comparison ? { ...step, label: step?.label ?? "", comparison } : to.step ?? step };
      }
    }
  }, [conversation, inlineSteps, loupistId, shareReveal]));

  const turn = useMemo<Turn>(() => ({
    evidenceRefs: message.evidence_refs ?? EMPTY,
    memoryRefs: message.memory_refs,
    asOf: message.as_of,
    revealedResult,
  }), [message.evidence_refs, message.memory_refs, message.as_of, revealedResult]);

  return <TurnContext.Provider value={turn}>
    <OpenProvider open={open}>
      {children}
      {quote ? <QuoteEvidencePopover evidence={quote.evidence} anchor={quote.anchor} pointer={quote.pointer} onClose={() => setQuote(null)} /> : null}
    </OpenProvider>
  </TurnContext.Provider>;
}
