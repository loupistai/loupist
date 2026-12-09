import { useCallback, useMemo, useRef, useState, type MutableRefObject } from "react";
import type { FileUIPart } from "ai";
import { createChatDraftSession, type ChatDraftSession } from "../chat/draftSession";
import type { KnowledgePin, LoupistBridge } from "../types";
import { sameKnowledgePin } from "../knowledge/location";
import type { ComposerChip } from "../chat/composerChips";
import type { ComposerInlineReference } from "../chat/composerInlineReferences";

export type UnsentDraftKeysStore = {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => ReadonlySet<string>;
};

export type DraftFilesOwner = {
  /** Persistence key. Draft adoption moves this from the empty chat to the saved thread. */
  identity: { loupist_id: string; thread_id: string };
  write: (files: ChatDraft["files"]) => void;
  /** False after the visit unmounts. A write already in flight still persists. */
  mounted: boolean;
  writes: MutableRefObject<Promise<void>>;
  bridge: LoupistBridge;
  report: (message: string) => void;
  /** Tray array the in-flight read started from. A later edit replaces that array. */
  hydrationBaseline?: ChatDraft["files"];
  /**
   * Source read for this visit. Promotion copies this promise before awaiting it.
   * Clearing the field does not drop that copy. A rejection stays until the tray changes.
   */
  pendingRead?: Promise<Awaited<ReturnType<LoupistBridge["chatDraftFilesRead"]>>>;
};

export type ChatDraft = {
  /** This session has read or edited the stored prompt and context for this thread. */
  initialized?: boolean;
  prompt: string;
  pins: KnowledgePin[];
  files: (FileUIPart & { id: string })[];
  onFilesChanged?: (files: ChatDraft["files"]) => void;
  /** Survives unmount so an in-flight send writes the draft's current thread. */
  filesOwner?: DraftFilesOwner;
  chips?: ComposerChip[];
  /** Plain textarea reference ranges; retained with this draft across view switches. */
  inlineReferences?: ComposerInlineReference[];
  /** The as-of date (`YYYY-MM-DD`); it stays after sending until the user removes it. */
  asOf?: string;
};
export type ChatSessionDrafts = ChatDraftSession;
const emptyDraft = (): ChatDraft => ({ prompt: "", pins: [], files: [], chips: [] });

function sameKeySet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const key of a) if (!b.has(key)) return false;
  return true;
}

/** Owns unsent input for the lifetime of the app, including attachment URLs. */
export function useChatDrafts() {
  const drafts = useRef(new Map<string, ChatDraft>());
  const draftKeys = useRef(new WeakMap<ChatDraft, string>());
  const sessions = useRef(new Map<string, ChatSessionDrafts>());
  const promptListeners = useRef(new Set<(key: string, draft?: ChatDraft | null) => void>());
  const unsentListeners = useRef(new Set<() => void>());
  const unsentSnapshot = useRef<ReadonlySet<string>>(new Set());
  const revisionRef = useRef(0);

  const syncUnsentKeys = useCallback(() => {
    const next = new Set<string>();
    for (const [key, draft] of drafts.current) if (draft.prompt.trim()) next.add(key);
    if (sameKeySet(unsentSnapshot.current, next)) return;
    unsentSnapshot.current = next;
    for (const listener of unsentListeners.current) listener();
  }, []);

  const getSession = useCallback((loupistId: string) => {
    let session = sessions.current.get(loupistId);
    if (!session) { session = createChatDraftSession(); sessions.current.set(loupistId, session); }
    return session;
  }, []);
  const [, redraw] = useState(0);
  const refresh = useCallback(() => {
    syncUnsentKeys();
    revisionRef.current += 1;
    redraw((value) => value + 1);
  }, [syncUnsentKeys]);
  const get = useCallback((key: string) => {
    let draft = drafts.current.get(key);
    if (!draft) {
      draft = emptyDraft();
      drafts.current.set(key, draft);
      draftKeys.current.set(draft, key);
    }
    return draft;
  }, []);
  /**
   * Keystroke-frequency prompt update for a draft instance, resolving its current key
   * after adoption (`empty -> saved thread`) without re-rendering the root App shell.
   */
  const setDraftPrompt = useCallback((target: ChatDraft, prompt: string) => {
    if (target.prompt === prompt) return;
    target.prompt = prompt;
    syncUnsentKeys();
    let key = draftKeys.current.get(target);
    if (!key || drafts.current.get(key) !== target) {
      key = undefined;
      for (const [candidate, entry] of drafts.current) {
        if (entry === target) {
          key = candidate;
          draftKeys.current.set(target, candidate);
          break;
        }
      }
    }
    if (key) {
      for (const listener of promptListeners.current) listener(key, target);
    }
  }, [syncUnsentKeys]);
  /**
   * Keystroke-frequency prompt update: writes to the draft record and notifies persistence
   * and sidebar draft-dot subscribers without re-rendering the root App shell or side panel.
   */
  const setPrompt = useCallback((key: string, prompt: string) => {
    setDraftPrompt(get(key), prompt);
  }, [get, setDraftPrompt]);
  const subscribePrompt = useCallback((listener: (key: string, draft?: ChatDraft | null) => void) => {
    promptListeners.current.add(listener);
    return () => { promptListeners.current.delete(listener); };
  }, []);
  const adopt = useCallback((from: string, to: string) => {
    const draft = drafts.current.get(from);
    if (draft) {
      drafts.current.set(to, draft);
      drafts.current.delete(from);
      draftKeys.current.set(draft, to);
      for (const listener of promptListeners.current) listener(from, null);
    }
    refresh();
  }, [refresh]);
  const addPin = useCallback((draft: ChatDraft, pin: KnowledgePin) => {
    if (!draft.pins.some((existing) => sameKnowledgePin(existing, pin))) draft.pins = [...draft.pins, pin];
    refresh();
  }, [refresh]);
  const removePin = useCallback((draft: ChatDraft, pin: KnowledgePin) => {
    draft.pins = draft.pins.filter((existing) => !sameKnowledgePin(existing, pin));
    refresh();
  }, [refresh]);
  /** Chat keys whose composer holds unsent text; the sidebar marks them with a dot. */
  const unsentKeys = useCallback(() => {
    syncUnsentKeys();
    return unsentSnapshot.current;
  }, [syncUnsentKeys]);
  const unsentStore = useMemo<UnsentDraftKeysStore>(() => ({
    subscribe: (listener) => {
      unsentListeners.current.add(listener);
      return () => { unsentListeners.current.delete(listener); };
    },
    getSnapshot: () => unsentSnapshot.current,
  }), []);
  const getRevision = useCallback(() => revisionRef.current, []);

  return useMemo(() => ({
    get,
    getSession,
    adopt,
    addPin,
    removePin,
    refresh,
    setPrompt,
    setDraftPrompt,
    subscribePrompt,
    unsentKeys,
    unsentStore,
    getRevision,
  }), [get, getSession, adopt, addPin, removePin, refresh, setPrompt, setDraftPrompt, subscribePrompt, unsentKeys, unsentStore, getRevision]);
}
