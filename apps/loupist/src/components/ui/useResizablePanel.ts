import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";

type Options = {
  panelKey: string;
  defaultWidth: number;
  minWidth: number;
  maxWidth: number;
  enabled?: boolean;
};

const KEYBOARD_STEP = 24;

function readWidth(key: string, fallback: number) {
  try {
    const stored = localStorage.getItem(key);
    if (stored?.trim()) {
      const value = Number(stored);
      if (Number.isFinite(value)) return value;
    }
  } catch { /* Storage may be unavailable. */ }
  return fallback;
}

/** A right-hand panel with a left-edge separator. Mount one instance per panel key. */
export function useResizablePanel({ panelKey, defaultWidth, minWidth, maxWidth, enabled = true }: Options) {
  const key = `loupist.panelWidth.${panelKey}`;
  const max = Math.floor(Math.max(minWidth, maxWidth));
  const clamp = (value: number) => Math.round(Math.max(minWidth, Math.min(max, value)));
  const [preferredWidth, setPreferredWidth] = useState(() => readWidth(key, defaultWidth));
  const [draftWidth, setDraftWidth] = useState<number | null>(null);
  const cancelDrag = useRef<(() => void) | null>(null);
  const width = clamp(draftWidth ?? preferredWidth);

  // A layout or bounds change ends the current gesture before it can commit stale geometry.
  useLayoutEffect(() => () => cancelDrag.current?.(), [key, minWidth, max, enabled]);

  const commit = (next: number) => {
    setPreferredWidth(next);
    try {
      if (next === defaultWidth) localStorage.removeItem(key);
      else localStorage.setItem(key, String(next));
    } catch { /* Keep the preference in memory. */ }
  };

  const reset = () => {
    if (!enabled) return;
    cancelDrag.current?.();
    commit(defaultWidth);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!enabled || cancelDrag.current) return;
    let next: number;
    switch (event.key) {
      case "ArrowLeft": next = width + KEYBOARD_STEP; break;
      case "ArrowRight": next = width - KEYBOARD_STEP; break;
      case "Home": next = minWidth; break;
      case "End": next = max; break;
      case "Enter":
      case " ":
        event.preventDefault();
        reset();
        return;
      default: return;
    }
    event.preventDefault();
    const clamped = clamp(next);
    if (clamped !== width) commit(clamped);
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!enabled || event.button !== 0 || cancelDrag.current) return;
    const handle = event.currentTarget;
    const { body, defaultView: ownerWindow } = handle.ownerDocument;
    if (!ownerWindow) return;
    event.preventDefault();
    handle.focus({ preventScroll: true });
    const { pointerId, clientX: startX } = event;
    const { cursor, userSelect } = body.style;
    body.style.cursor = "col-resize";
    body.style.userSelect = "none";
    setDraftWidth(width);

    const widthAt = (clientX: number) => clamp(width + startX - clientX);
    let frame: number | undefined;
    let next = width;
    const move = (pointer: globalThis.PointerEvent) => {
      if (pointer.pointerId !== pointerId) return;
      next = widthAt(pointer.clientX);
      frame ??= ownerWindow.requestAnimationFrame(() => {
        frame = undefined;
        setDraftWidth(next);
      });
    };
    const finish = (pointer: globalThis.PointerEvent) => {
      if (pointer.pointerId !== pointerId) return;
      const releasedWidth = widthAt(pointer.clientX);
      cancel();
      if (releasedWidth !== width) commit(releasedWidth);
    };
    const cancelPointer = (pointer: globalThis.PointerEvent) => {
      if (pointer.pointerId === pointerId) cancel();
    };
    const cancel = () => {
      if (frame !== undefined) ownerWindow.cancelAnimationFrame(frame);
      ownerWindow.removeEventListener("pointermove", move);
      ownerWindow.removeEventListener("pointerup", finish);
      ownerWindow.removeEventListener("pointercancel", cancelPointer);
      ownerWindow.removeEventListener("blur", cancel);
      handle.removeEventListener("lostpointercapture", cancelPointer);
      if (handle.hasPointerCapture?.(pointerId)) handle.releasePointerCapture(pointerId);
      body.style.cursor = cursor;
      body.style.userSelect = userSelect;
      cancelDrag.current = null;
      setDraftWidth(null);
    };

    cancelDrag.current = cancel;
    ownerWindow.addEventListener("pointermove", move);
    ownerWindow.addEventListener("pointerup", finish);
    ownerWindow.addEventListener("pointercancel", cancelPointer);
    ownerWindow.addEventListener("blur", cancel);
    handle.addEventListener("lostpointercapture", cancelPointer);
    try {
      handle.setPointerCapture?.(pointerId);
    } catch { /* The window listeners also cover WebViews where capture fails. */ }
  };

  return {
    width,
    handleProps: {
      "aria-valuemin": minWidth,
      "aria-valuemax": max,
      "aria-valuenow": width,
      "data-resizing": draftWidth !== null || undefined,
      hidden: !enabled,
      onPointerDown,
      onDoubleClick: reset,
      onKeyDown,
    },
  };
}
