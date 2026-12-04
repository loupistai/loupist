import { useEffect, useRef, useSyncExternalStore } from "react";
import { endProposalVisit, startProposalVisit, type VisitBridge } from "./proposalDecline";

/** Per-device "last seen" per Loupist. A preference, not Memory; the Map's What's new reads it too. */
const storageKey = "loupist.loupistVisit.v1";
/** A visit shorter than this does not count, so a quick peek never swallows the diff. */
export const MIN_VISIT_MS = 5 * 60_000;
/** Away (hidden or blurred) for longer than this ends the visit at the moment the user left. */
export const AWAY_ENDS_VISIT_MS = 5 * 60_000;

type Visits = Record<string, { lastSeenAtMs: number }>;

function read(): Visits {
  try {
    const raw = localStorage.getItem(storageKey);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Visits : {};
  } catch {
    return {};
  }
}

export function lastSeenAt(loupistId: string): number | undefined {
  const value = read()[loupistId]?.lastSeenAtMs;
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Records a finished visit; returns whether it was long enough to count. */
export function recordVisit(loupistId: string, openedAtMs: number, leftAtMs: number): boolean {
  if (leftAtMs - openedAtMs < MIN_VISIT_MS) return false;
  try {
    const visits = read();
    visits[loupistId] = { lastSeenAtMs: leftAtMs };
    localStorage.setItem(storageKey, JSON.stringify(visits));
  } catch {
    // Storage can be unavailable; the morning message then treats every visit as the first.
  }
  return true;
}

/**
 * The visit in progress, per Loupist: when it opened and whether the user has
 * sent a message in any of its Chats since. Not stored; `lastSeenAt` keeps
 * meaning the end of the last counted visit.
 */
export type CurrentVisit = { id: number; openedAtMs: number; active: boolean };

function openVisit(loupistId: string) {
  // SQL and IPC both carry a positive JS-safe integer. Separate windows can
  // open the same profile in the same millisecond.
  const word = new BigUint64Array(1);
  let id: number;
  do {
    crypto.getRandomValues(word);
    id = Number(word[0] & BigInt(Number.MAX_SAFE_INTEGER));
  } while (id === 0);
  return { loupistId, id, openedAtMs: Date.now() };
}

const visits = new Map<string, CurrentVisit>();
const listeners = new Set<() => void>();

function publish(loupistId: string, visit: CurrentVisit | null) {
  if (visit) visits.set(loupistId, visit);
  else visits.delete(loupistId);
  for (const listener of listeners) listener();
}

export function currentVisit(loupistId: string): CurrentVisit | undefined {
  return visits.get(loupistId);
}

/** The user sent a message in one of this Loupist's Chats: the visit is a working one. */
export function markActive(loupistId: string) {
  const visit = visits.get(loupistId);
  if (visit && !visit.active) publish(loupistId, { ...visit, active: true });
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** The Loupist's visit in progress, updated when it starts, ends or becomes active. */
export function useCurrentVisit(loupistId: string): CurrentVisit | undefined {
  return useSyncExternalStore(subscribe, () => visits.get(loupistId));
}

/**
 * Tracks the visible Loupist. Leaving it (another Loupist, Settings, or the window
 * away for more than five minutes) records the visit when it lasted five minutes.
 * Each visit starts inactive, including the one that starts after the window was away.
 */
export function useLoupistVisit(loupistId: string | null, present: boolean, bridge?: VisitBridge) {
  const visit = useRef<ReturnType<typeof openVisit> | null>(null);
  useEffect(() => {
    if (!loupistId || !present) return;
    const begin = () => {
      const current = openVisit(loupistId);
      visit.current = current;
      if (bridge?.scheduledProposalVisitStart) startProposalVisit(bridge, loupistId, current.id);
      publish(loupistId, { id: current.id, openedAtMs: current.openedAtMs, active: false });
    };
    const finish = (leftAtMs: number) => {
      const current = visit.current;
      if (!current) return;
      visit.current = null;
      if (currentVisit(loupistId)?.id === current.id) publish(loupistId, null);
      if (bridge?.scheduledProposalVisitEnd) void endProposalVisit(bridge, loupistId, current.id).catch(() => {});
      recordVisit(loupistId, current.openedAtMs, leftAtMs);
    };
    begin();
    let awaySinceMs: number | null = null;
    const leave = () => { if (awaySinceMs === null) awaySinceMs = Date.now(); };
    const back = () => {
      const away = awaySinceMs;
      awaySinceMs = null;
      if (!visit.current) begin();
      else if (away !== null && Date.now() - away > AWAY_ENDS_VISIT_MS) {
        finish(away);
        begin();
      }
    };
    const hide = () => finish(awaySinceMs ?? Date.now());
    const onVisibility = () => { if (document.visibilityState === "hidden") leave(); else back(); };
    window.addEventListener("blur", leave);
    window.addEventListener("focus", back);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", back);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("blur", leave);
      window.removeEventListener("focus", back);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", back);
      document.removeEventListener("visibilitychange", onVisibility);
      hide();
    };
  }, [loupistId, present, bridge]);
}
