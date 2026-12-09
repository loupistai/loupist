import i18n from "@/i18n";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { commandErrorCode } from "../lib/errors";
import type { ChatArtifactRef, LoupistBridge, StoredChatDraft } from "../types";
import type { ChatDraft } from "./useChatDrafts";

const MAX_DRAFT_PROMPT_BYTES = 1024 * 1024;
const MAX_DRAFT_CONTEXT_BYTES = 512 * 1024;

const utf8ByteLength = (text: string) => new TextEncoder().encode(text).length;

export type DraftSaveError = {
  kind: "too_large" | "save_failed";
  message: string;
};

function draftExceedsLimits(snapshot: StoredChatDraft): boolean {
  if (utf8ByteLength(snapshot.prompt) > MAX_DRAFT_PROMPT_BYTES) return true;
  if (snapshot.context && utf8ByteLength(JSON.stringify(snapshot.context)) > MAX_DRAFT_CONTEXT_BYTES) return true;
  return false;
}

function classifyDraftSaveError(snapshot: StoredChatDraft, cause: unknown): DraftSaveError {
  const code = commandErrorCode(cause);
  if (draftExceedsLimits(snapshot) || code === "invalid_request") {
    return { kind: "too_large", message: i18n.t("chat:chatComposer.draftTooLarge") };
  }
  return { kind: "save_failed", message: i18n.t("chat:chatComposer.draftSaveFailed") };
}

/** The draft record `chat_draft_write` stores. Active and background saves use one shape. */
export function storedChatDraft(
  draft: Pick<ChatDraft, "prompt"> & Partial<Pick<ChatDraft, "pins" | "chips" | "inlineReferences" | "asOf">>,
  artifact?: ChatArtifactRef,
): StoredChatDraft {
  const { prompt, pins, chips, inlineReferences, asOf } = draft;
  return {
    prompt,
    context: pins?.length || chips?.length || inlineReferences?.length || asOf || artifact
      ? { pins: pins ?? [], chips: chips ?? [], inlineReferences: inlineReferences ?? [], asOf, artifact }
      : undefined,
  };
}

export function restoreChatDraft(draft: ChatDraft, stored: StoredChatDraft, loupistId: string) {
  draft.prompt = stored.prompt;
  if (stored.context) {
    draft.pins = stored.context.pins.filter(pin => pin.loupistId === loupistId);
    draft.chips = stored.context.chips;
    draft.inlineReferences = stored.context.inlineReferences;
    draft.asOf = stored.context.asOf;
  }
}

type DesiredDraft = {
  identity: { loupist_id: string; thread_id: string };
  snapshot: StoredChatDraft;
  signature: string;
};

export function usePersistedChatDraft(
  bridge: LoupistBridge,
  draft: ChatDraft | null,
  key: string | null,
  loupistId: string | null,
  threadId: string | null,
  artifact: ChatArtifactRef | undefined,
  selectArtifact: (key: string, artifact?: ChatArtifactRef) => void,
  refresh: () => void,
  writes: RefObject<Promise<void>>,
  subscribePrompt?: (listener: (changedKey: string, changedDraft?: ChatDraft | null) => void) => () => void,
): DraftSaveError | null {
  // Confirmed signatures that the host has durably accepted.
  const confirmed = useRef(new Map<string, string>());
  // Signatures currently queued/in-flight per key.
  const inFlight = useRef(new Map<string, string>());
  // Latest desired value per key so Undo / A->B->A / thread switch drains until host matches it.
  const desired = useRef(new Map<string, DesiredDraft>());
  const activeKeyRef = useRef(key);
  activeKeyRef.current = key;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const [retryTick, setRetryTick] = useState(0);
  const [saveError, setSaveError] = useState<{ key: string; error: DraftSaveError } | null>(null);
  const prompt = draft?.prompt ?? "";
  const pins = draft?.pins;
  const chips = draft?.chips;
  const inlineReferences = draft?.inlineReferences;
  const asOf = draft?.asOf;
  const snapshot = useMemo(
    () => storedChatDraft({ prompt, pins, chips, inlineReferences, asOf }, artifact),
    [prompt, pins, chips, inlineReferences, asOf, artifact],
  );
  const signature = useMemo(() => JSON.stringify(snapshot), [snapshot]);

  const activeError = key && saveError?.key === key ? saveError.error : null;

  const reportError = useCallback((targetKey: string, next: DraftSaveError) => {
    if (!mountedRef.current || activeKeyRef.current !== targetKey) return;
    setSaveError((prev) =>
      prev?.key === targetKey && prev.error.kind === next.kind && prev.error.message === next.message
        ? prev
        : { key: targetKey, error: next },
    );
  }, []);
  const clearError = useCallback((targetKey: string) => {
    if (!mountedRef.current) return;
    setSaveError((prev) => prev?.key === targetKey ? null : prev);
  }, []);

  const drainWrite = useCallback((targetKey: string) => {
    const want = desired.current.get(targetKey);
    if (!want) return;
    // Wait for the active in-flight write for this key; its completion will re-drain.
    if (inFlight.current.has(targetKey)) return;
    if (confirmed.current.get(targetKey) === want.signature) {
      clearError(targetKey);
      return;
    }
    if (draftExceedsLimits(want.snapshot)) {
      reportError(targetKey, { kind: "too_large", message: i18n.t("chat:chatComposer.draftTooLarge") });
      return;
    }
    inFlight.current.set(targetKey, want.signature);
    writes.current = writes.current
      .catch(() => {})
      .then(() => bridge.chatDraftWrite(want.identity, want.snapshot))
      .then(() => {
        confirmed.current.set(targetKey, want.signature);
        if (inFlight.current.get(targetKey) === want.signature) inFlight.current.delete(targetKey);
        const latest = desired.current.get(targetKey);
        if (latest && latest.signature !== want.signature) {
          drainWrite(targetKey);
        } else {
          clearError(targetKey);
        }
      })
      .catch((cause) => {
        if (inFlight.current.get(targetKey) === want.signature) inFlight.current.delete(targetKey);
        const latest = desired.current.get(targetKey);
        if (latest && latest.signature !== want.signature) {
          // A newer intent superseded the failed write; drain it instead of reporting a stale error.
          drainWrite(targetKey);
        } else {
          reportError(targetKey, classifyDraftSaveError(want.snapshot, cause));
        }
      });
  }, [bridge, clearError, reportError, writes]);

  // Retry transient write failures on window focus, online recovery, or visibility restoration
  // without requiring another keystroke.
  useEffect(() => {
    if (!activeError || activeError.kind !== "save_failed") return undefined;
    const retry = () => {
      if (document.visibilityState === "hidden") return;
      setRetryTick((value) => value + 1);
    };
    window.addEventListener("focus", retry);
    window.addEventListener("online", retry);
    document.addEventListener("visibilitychange", retry);
    return () => {
      window.removeEventListener("focus", retry);
      window.removeEventListener("online", retry);
      document.removeEventListener("visibilitychange", retry);
    };
  }, [activeError]);

  // Persist keystroke prompt updates directly without re-rendering the root shell.
  const latestScopeRef = useRef({ draft, key, loupistId, threadId, artifact });
  latestScopeRef.current = { draft, key, loupistId, threadId, artifact };
  useEffect(() => {
    if (!subscribePrompt) return undefined;
    return subscribePrompt((changedKey, changedDraft) => {
      const current = latestScopeRef.current;
      if (changedDraft === null) {
        if (!desired.current.has(changedKey) && !inFlight.current.has(changedKey) && !confirmed.current.has(changedKey)) return;
        const identity = desired.current.get(changedKey)?.identity
          ?? (current.key === changedKey && current.loupistId && current.threadId
            ? { loupist_id: current.loupistId, thread_id: current.threadId }
            : null);
        if (!identity) return;
        const emptySnapshot: StoredChatDraft = { prompt: "" };
        desired.current.set(changedKey, {
          identity,
          snapshot: emptySnapshot,
          signature: JSON.stringify(emptySnapshot),
        });
        drainWrite(changedKey);
        return;
      }
      if (current.draft && current.key && current.loupistId && current.threadId && current.key === changedKey) {
        const nextDraft = changedDraft ?? current.draft;
        const nextSnapshot = storedChatDraft(nextDraft, current.artifact);
        const nextSignature = JSON.stringify(nextSnapshot);
        nextDraft.initialized = true;
        desired.current.set(changedKey, {
          identity: { loupist_id: current.loupistId, thread_id: current.threadId },
          snapshot: nextSnapshot,
          signature: nextSignature,
        });
        drainWrite(changedKey);
        return;
      }
      const prev = desired.current.get(changedKey);
      if (!prev || !changedDraft) return;
      const nextSnapshot = storedChatDraft(changedDraft, prev.snapshot.context?.artifact);
      const nextSignature = JSON.stringify(nextSnapshot);
      changedDraft.initialized = true;
      desired.current.set(changedKey, {
        identity: prev.identity,
        snapshot: nextSnapshot,
        signature: nextSignature,
      });
      drainWrite(changedKey);
    });
  }, [subscribePrompt, drainWrite]);

  useEffect(() => {
    if (!draft || !key || !loupistId || !threadId) return;
    const identity = { loupist_id: loupistId, thread_id: threadId };

    if (confirmed.current.has(key) || inFlight.current.has(key) || desired.current.has(key) || snapshot.prompt || snapshot.context) {
      draft.initialized = true;
      desired.current.set(key, { identity, snapshot, signature });
      // Never short-circuit on equality with `confirmed` while a different write is in flight:
      // `drainWrite` keeps the latest desired state and drains once the in-flight write settles.
      drainWrite(key);
      return;
    }

    let current = true;
    void writes.current.catch(() => {}).then(() => bridge.chatDraftRead(identity)).then(stored => {
      if (!current || confirmed.current.has(key) || inFlight.current.has(key) || desired.current.has(key)) return;
      const loadedSignature = JSON.stringify(stored ?? snapshot);
      confirmed.current.set(key, loadedSignature);
      clearError(key);
      draft.initialized = true;
      if (!stored) return;
      restoreChatDraft(draft, stored, loupistId);
      if (stored.context?.artifact) selectArtifact(key, stored.context.artifact);
      refresh();
    }).catch(() => {
      if (current) reportError(key, { kind: "save_failed", message: i18n.t("chat:chatComposer.draftSaveFailed") });
    });
    return () => { current = false; };
  }, [bridge, draft, key, loupistId, threadId, refresh, selectArtifact, writes, signature, snapshot, retryTick, clearError, drainWrite, reportError]);

  return activeError;
}
