import { useEffect, useRef, useState, type ReactNode } from "react";
import { MOTION, motionMs } from "../../chat/motion";
import { useArrived } from "./turnMotion";

type Shown = { id: string; children: ReactNode; replaced: boolean; at: number };

/**
 * A value replaced in place (docs/ui/chat-answer.md#the-step-trail): the old one
 * leaves as the new one arrives, in one grid cell, so nothing beside it moves.
 * With `dwell`, a value stays at least `--gg-motion-dwell`: a burst of changes
 * reads as one. The latest value always wins.
 */
function useReplaced(id: string, children: ReactNode, dwell: boolean) {
  const [shown, setShown] = useState<Shown>(() => ({ id, children, replaced: false, at: Date.now() }));
  const [leaving, setLeaving] = useState<Shown | null>(null);
  const want = useRef({ id, children });
  want.current = { id, children };
  // Same value, new content (a re-render with fresh nodes): shown at once, with no motion.
  if (shown.id === id && shown.children !== children) setShown({ ...shown, children });
  useEffect(() => {
    if (shown.id === id) return;
    const swap = () => {
      setShown((current) => {
        if (current.id === want.current.id) return current;
        setLeaving(current);
        return { ...want.current, replaced: true, at: Date.now() };
      });
    };
    const wait = dwell ? Math.max(0, shown.at + MOTION.dwell - Date.now()) : 0;
    if (wait === 0) { swap(); return; }
    const timer = window.setTimeout(swap, wait);
    return () => window.clearTimeout(timer);
  }, [id, shown.id, shown.at, dwell]);
  useEffect(() => {
    if (!leaving) return;
    const timer = window.setTimeout(() => setLeaving(null), motionMs("fast"));
    return () => window.clearTimeout(timer);
  }, [leaving]);
  return { shown, leaving };
}

function Replaced({ kind, value, className, dwell, leave = true, children }: { kind: "reply-count" | "reply-swap"; value: string | number; className?: string; dwell: boolean; leave?: boolean; children: ReactNode }) {
  const { shown, leaving } = useReplaced(String(value), children, dwell);
  return <span className={`${kind}${className ? ` ${className}` : ""}`}>
    {leave && leaving ? <span key={`out:${leaving.id}`} data-out="" aria-hidden="true">{leaving.children}</span> : null}
    <span key={`in:${shown.id}`} data-in="" data-replaced={shown.replaced || undefined}>{shown.children}</span>
  </span>;
}

/**
 * A count that changes in place: a group's "×3", the collapsed trail's "12 steps".
 * The old number leaves upward as the new one rises in, at most once per dwell
 * unless `dwell` is off. With `leave` off the old value goes at once and only the
 * new one moves: for a control whose name must never hold two values.
 */
export function ReplyCount({ value, className, dwell = true, leave = true, children }: { value: string | number; className?: string; dwell?: boolean; leave?: boolean; children: ReactNode }) {
  return <Replaced kind="reply-count" value={value} className={className} dwell={dwell} leave={leave}>{children}</Replaced>;
}

/** A glyph or control replaced in place by cross-fade (a step finishing or failing); its box keeps its size. */
export function ReplySwap({ value, className, children }: { value: string | number; className?: string; children: ReactNode }) {
  return <Replaced kind="reply-swap" value={value} className={className} dwell={false}>{children}</Replaced>;
}

/**
 * The attributes of a trail row: `reply-row`, with `data-enter` only when the row
 * mounted while the reader watched. A row drawn from the store, or in a turn opened
 * mid-run, appears with no entrance.
 */
export function useReplyRow(): { className: "reply-row"; "data-enter": "" | undefined } {
  const arrived = useArrived();
  return { className: "reply-row", "data-enter": arrived ? "" : undefined };
}
