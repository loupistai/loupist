import { useTranslation } from "@/i18n";
import { Popover } from "radix-ui";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { ChatEvidenceRef } from "../../types";
import { evidenceExcerptParts, evidenceProvenance } from "../../chat/evidence";
import { quoteEvidence } from "../../chat/quoteEvidence";
import { quotePreviewLine } from "./QuoteEvidence";
import { narrowWindow } from "../../chat/narrowWindow";
import { useOpenEvidenceId } from "./OpenEvidence";
import { useOpenProps } from "../navigation/Open";
import type { ChatDestination } from "../../chat/navigation";
import { CLOSE_DELAY_MS, OPEN_DELAY_MS, useEvidencePopover } from "./useEvidencePopover";
import { useConversationScroll } from "../ai-elements/conversation";

/** How long a press is held before it opens the card instead of Evidence (narrow windows). */
export const LONG_PRESS_MS = 500;

/**
 * A number whose link named no result of its reply: marked as a figure to check,
 * with the reason in its name and on hover, never drawn as a working citation.
 */
export function UnlinkedFigure({ children }: { children: ReactNode }) {
  const { t } = useTranslation("chat");
  const reason = t("numberChip.unlinked");
  return <span className="number-chip" data-status="unlinked" data-number-check="check" title={reason}>
    {children}<span className="number-chip-unmatched" aria-hidden="true" /><span className="sr-only"> {reason}</span>
  </span>;
}

/** A citation nothing can open: the number stays in the text, with the reason on hover. */
export function UnavailableCitation({ children, reason }: { children: ReactNode; reason?: string }) {
  const { t } = useTranslation("chat");
  return <span className="loupist-unavailable-citation" title={reason ?? t("messageResponse.sourceUnavailableInThisReply")}>
    {children}{reason ? <span className="sr-only"> {reason}</span> : null}
  </span>;
}

/**
 * A numbered citation in an answer (chat spec X2). Hovering for a moment, or
 * focusing it from the keyboard, shows a card with the source's title, its
 * domain and date, and the retained passage or a short quote line. Clicking
 * opens that citation; Cmd-click (Ctrl elsewhere) or a middle click opens its page in
 * the system browser. Esc closes the card, and only one is open at a time. A citation
 * nothing can open is plain text.
 *
 * In a narrow window (700 px) hovering opens nothing, so passing over the text
 * never covers it: pressing and holding the chip opens the card as a popover
 * that stays until a press elsewhere or Esc, and a tap still opens Evidence.
 */
export function CitationChip({ evidence, label, title, source, to, children }: {
  evidence: ChatEvidenceRef;
  /** Accessible name of the chip ("Source 1: …"). */
  label: string;
  title: string;
  /** Domain, or the kind of source when there is no domain. */
  source: string;
  to: ChatDestination;
  children: ReactNode;
}) {
  const { t } = useTranslation("chat");
  const conversation = useConversationScroll();
  const link = useOpenProps(to);
  const [open, setOpen] = useState(false);
  const [byKeyboard, setByKeyboard] = useState(false);
  // Opened by a long press: it stays open until dismissed, like a clicked popover.
  const [pinned, setPinned] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const timer = useRef<number | null>(null);
  const holdTimer = useRef<number | null>(null);
  // The press that opened the card ends in a click, which must not also open Evidence.
  const heldOpen = useRef(false);
  // Focus that follows a press is a click; focus without one came from the keyboard.
  const pressed = useRef(false);
  const cardId = useId();
  const provenance = open ? evidenceProvenance(evidence, source) : null;
  const meta = provenance && [provenance.attribution, provenance.dateLabel].filter(Boolean).join(" · ");
  // The chip whose passage the Evidence reader shows now reads as the current one.
  const current = useOpenEvidenceId() === evidence.id;
  const schedule = (next: boolean, delay: number) => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => { timer.current = null; setOpen(next); }, delay);
  };
  const cancelHold = () => {
    if (holdTimer.current !== null) window.clearTimeout(holdTimer.current);
    holdTimer.current = null;
  };
  const close = () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    cancelHold();
    setOpen(false);
    setPinned(false);
  };
  useEvidencePopover(open, close);
  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    if (holdTimer.current !== null) window.clearTimeout(holdTimer.current);
  }, []);

  if (!link.available) return <UnavailableCitation>{children}</UnavailableCitation>;

  const transcript = anchor.current?.closest(".message-scroll");
  return <Popover.Root open={open} onOpenChange={(next) => { if (next) setOpen(true); else close(); }}>
    <Popover.Anchor asChild>
      <button ref={anchor} type="button" className="loupist-citation" data-evidence-id={evidence.id} aria-label={label} aria-current={current ? "true" : undefined} aria-describedby={open ? cardId : undefined}
        aria-expanded={pinned ? true : undefined} aria-controls={pinned ? cardId : undefined}
        onPointerEnter={() => { if (narrowWindow()) return; setByKeyboard(false); schedule(true, OPEN_DELAY_MS); }}
        onPointerLeave={() => { cancelHold(); if (!pinned) schedule(false, CLOSE_DELAY_MS); }}
        onPointerDown={(event) => {
          pressed.current = true;
          heldOpen.current = false;
          if (!narrowWindow() || event.button > 0) return;
          cancelHold();
          holdTimer.current = window.setTimeout(() => {
            holdTimer.current = null;
            heldOpen.current = true;
            if (timer.current !== null) window.clearTimeout(timer.current);
            // The card stays until dismissed, so the thread stays under it as it grows.
            conversation?.holdScrollPosition();
            setByKeyboard(false);
            setPinned(true);
            setOpen(true);
          }, LONG_PRESS_MS);
        }}
        onPointerUp={cancelHold}
        onPointerCancel={cancelHold}
        // A held touch would otherwise also bring up the system's own menu.
        onContextMenu={(event) => { if (heldOpen.current || holdTimer.current !== null) event.preventDefault(); }}
        onFocus={() => { if (!pressed.current) { setByKeyboard(true); schedule(true, 0); } }}
        onBlur={() => { pressed.current = false; if (!pinned) schedule(false, CLOSE_DELAY_MS); }}
        onKeyDown={(event) => { if (event.key === "Escape" && open) { event.stopPropagation(); close(); } }}
        data-open-failed={link.props["data-open-failed"]}
        onAuxClick={link.props.onAuxClick}
        onClick={(event) => {
          if (heldOpen.current) { heldOpen.current = false; return; }
          conversation?.holdScrollPosition();
          close();
          schedule(false, 0);
          link.activate(event);
        }}>
        {children}
      </button>
    </Popover.Anchor>
    {open ? <Popover.Portal>
      <Popover.Content id={cardId} role={byKeyboard || pinned ? "dialog" : "tooltip"} aria-label={byKeyboard || pinned ? title : undefined} className="citation-preview"
        data-pinned={pinned || undefined} side="top" align="start" sideOffset={6}
        // The app header and the chat sub-header sit above the thread; flip below the chip rather than cover them.
        collisionBoundary={transcript}
        collisionPadding={{ top: transcript ? 8 : 112, right: 8, bottom: 8, left: 8 }} onOpenAutoFocus={(event) => event.preventDefault()} onCloseAutoFocus={(event) => event.preventDefault()}
        onPointerEnter={() => { if (!pinned) schedule(true, 0); }} onPointerLeave={() => { if (!pinned) schedule(false, CLOSE_DELAY_MS); }}>
        <strong>{title}</strong>
        {meta ? <small className="source-site">{meta}</small> : null}
        {provenance?.route ? <small className="source-site">{provenance.route}</small> : null}
        {(() => {
          const quote = quoteEvidence(evidence);
          if (quote) {
            const line = quotePreviewLine(quote);
            return <p>{line || t("quoteEvidence.coverageNone")}</p>;
          }
          if (!evidence.excerpt) return null;
          // The cited words are marked inside the retained passage, as in the Evidence reader.
          const parts = evidenceExcerptParts(evidence);
          return <p>{parts ? <>{parts.before}<mark>{parts.match}</mark>{parts.after}</> : evidence.excerpt}</p>;
        })()}
      </Popover.Content>
    </Popover.Portal> : null}
  </Popover.Root>;
}
