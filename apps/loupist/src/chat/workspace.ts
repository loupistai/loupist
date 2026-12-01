import i18n from "@/i18n";
import type { ChatArtifactRef, ChatEvidenceRef, NumberCheck, KnowledgeLocation } from "../types";
import type { SourceFigureRequest } from "../contracts/knowledge";
import type { SourceOpen } from "../knowledge/location";
import { evidenceTitle } from "./evidence";
import type { EvidenceCell } from "./numberChecks";

const t = i18n.getFixedT(null, "chat");

export type WorkspacePlacement = "side" | "bottom";

/**
 * What the unified Work tab currently shows: its index list, a published artifact
 * (optionally pinned to an exact historical revision), a workspace file preview,
 * or the conversation's current Working Note.
 */
export type WorkSelection =
  | { kind: "list" }
  | { kind: "artifact"; artifact: ChatArtifactRef; producerThreadId: string; pinned: boolean }
  | { kind: "file"; path: string; originMessageId?: string }
  | { kind: "working_note"; recordId?: string; originMessageId?: string };

/**
 * The Work tab lists the conversation’s published items, written files, and Working Note.
 * With an item open it shows that item in place; `artifactThreadId` mirrors the producing
 * chat when an artifact is selected.
 */
export type WorkWorkspaceTab = {
  id: typeof WORK_TAB_ID;
  kind: "work";
  selection?: WorkSelection;
  artifact?: ChatArtifactRef;
  artifactThreadId?: string;
};
export const WORK_TAB_ID = "work";

/** Normalized selection for a Work tab, tolerating legacy tabs constructed with `artifact` only. */
export function workSelectionOf(tab: WorkWorkspaceTab | undefined): WorkSelection {
  if (!tab) return { kind: "list" };
  if (tab.selection) return tab.selection;
  if (tab.artifact && tab.artifactThreadId) {
    return { kind: "artifact", artifact: tab.artifact, producerThreadId: tab.artifactThreadId, pinned: false };
  }
  return { kind: "list" };
}

/** Full Work selection identity used to avoid replacing an active reader on background publish. */
export function workSelectionKey(tab: WorkWorkspaceTab | undefined): string {
  const selection = workSelectionOf(tab);
  switch (selection.kind) {
    case "list": return "list";
    case "artifact":
      return `artifact:${selection.producerThreadId}:${selection.artifact.artifact_id}:${selection.pinned ? `rev:${selection.artifact.revision}:${selection.artifact.digest}` : "latest"}`;
    case "file": return `file:${selection.path}`;
    case "working_note": return `working_note:${selection.recordId ?? ""}`;
  }
}

export type BrowserWorkspaceTab = {
  id: string;
  kind: "browser";
  native_id?: string;
  can_go_back?: boolean;
  can_go_forward?: boolean;
  url: string;
  title: string;
  loading: boolean;
  error?: string;
  /** Citation that opened this tab. In memory only, so a redirect of `url` keeps the passage. */
  evidence_key?: string;
};

export type FilesOpenTarget =
  | { kind: "file"; path: string }
  | { kind: "directory"; path: string };

export type FilesWorkspaceTab = { id: string; kind: "files"; title: string; path: string; filePath?: string };
export const filesWorkspaceTab = (target?: string | FilesOpenTarget): FilesWorkspaceTab => {
  if (!target) return { id: "files", kind: "files", title: t("workspace.files"), path: "" };
  if (typeof target === "string") {
    return { id: "files", kind: "files", title: t("workspace.files"), path: target.split("/").slice(0, -1).join("/"), filePath: target };
  }
  if (target.kind === "directory") {
    return { id: "files", kind: "files", title: t("workspace.files"), path: target.path, filePath: undefined };
  }
  return { id: "files", kind: "files", title: t("workspace.files"), path: target.path.split("/").slice(0, -1).join("/"), filePath: target.path };
};

/** Where an Evidence entry came from: its step, and for a data number the matched cell to mark. */
export type EvidenceStepLink = { label: string; itemId?: string; cell?: EvidenceCell; comparison?: NumberCheck };

/** One thing a person reads in the Evidence tab: a retained citation or a saved Memory reader. */
export type EvidenceEntry =
  | { key: string; kind: "evidence"; title: string; evidence: ChatEvidenceRef; step?: EvidenceStepLink }
  | { key: string; kind: "knowledge"; title: string; location: KnowledgeLocation; sourceOpen?: SourceOpen };

/** The single reader per chat. History lives in memory; evidence bytes are never persisted. */
export type EvidenceWorkspaceTab = {
  id: typeof EVIDENCE_TAB_ID; kind: "evidence"; entries: EvidenceEntry[]; index: number;
  /** "All sources" was chosen: the tab shows its index, and the current entry stays marked there. */
  list?: true;
  /** When Sources was opened from a specific answer footer, scroll/focus that answer's group. */
  focusMessageId?: string;
  focusNonce?: number;
};

export const EVIDENCE_TAB_ID = "evidence";
export const EVIDENCE_HISTORY_LIMIT = 50;
/** The chat mini map is a fixed tab outside the session tabs. */
export const CHAT_MAP_TAB_ID = "chat-map";

export const evidenceEntry = (evidence: ChatEvidenceRef, step?: EvidenceStepLink): EvidenceEntry => ({
  key: `evidence:${evidence.id}`,
  kind: "evidence",
  title: evidenceTitle(evidence),
  evidence,
  step,
});

const knowledgeEntryKey = (location: KnowledgeLocation, figure?: SourceFigureRequest) => {
  const objectId = location.objectId ?? location.recordId ?? location.surface;
  const fields = [location.loupistId, location.surface, location.recordId, location.revisionId, objectId, location.selection];
  return `knowledge:${JSON.stringify(figure ? [...fields, figure.threadId, figure.messageId, figure.evidenceId, figure.linkIndex] : fields)}`;
};

export const knowledgeEntry = (location: KnowledgeLocation, title: string, figure?: SourceFigureRequest): EvidenceEntry => ({
  key: knowledgeEntryKey(location, figure),
  kind: "knowledge",
  title,
  location,
  ...(location.surface === "source" ? { sourceOpen: { figure } } : {}),
});

export const emptyEvidenceTab = (): EvidenceWorkspaceTab => ({ id: EVIDENCE_TAB_ID, kind: "evidence", entries: [], index: -1 });

export const currentEvidenceEntry = (tab: EvidenceWorkspaceTab | undefined): EvidenceEntry | undefined =>
  tab?.entries[tab.index];

/** The cited result the Evidence reader shows when it is the panel's active tab. */
export function shownEvidenceId(session: ChatWorkspaceSession): string | undefined {
  const tab = session.tabs.find((item) => item.id === session.active_tab_id);
  const entry = tab?.kind === "evidence" ? currentEvidenceEntry(tab) : undefined;
  return entry?.kind === "evidence" ? entry.evidence.id : undefined;
}

/** A reopened entry keeps its reader state and adopts new view requests such as a proposal review. */
const refreshEntry = (previous: EvidenceEntry, next: EvidenceEntry): EvidenceEntry => {
  if (previous.kind === "knowledge" && next.kind === "knowledge") {
    if (!next.location.view && !next.sourceOpen) return previous;
    const location = next.location.view ? { ...next.location, view: { ...previous.location.view, ...next.location.view } } : previous.location;
    return { ...previous, title: next.title, location, sourceOpen: next.sourceOpen };
  }
  return next.kind === "evidence" && previous.kind === "evidence" && (next.step?.comparison || previous.step?.comparison || (!previous.step && next.step)) ? next : previous;
};

/**
 * Opening the current entry does nothing; opening one already in the stack moves there
 * without duplicating it; a new entry drops forward history and keeps the newest 50.
 */
export function pushEvidenceEntry(tab: EvidenceWorkspaceTab | undefined, entry: EvidenceEntry): EvidenceWorkspaceTab {
  // Opening an entry always leaves the index for the reader.
  const base = tab?.list ? { ...tab, list: undefined } : tab ?? emptyEvidenceTab();
  const existing = base.entries.findIndex((item) => item.key === entry.key);
  if (existing >= 0) {
    const refreshed = refreshEntry(base.entries[existing]!, entry);
    if (existing === base.index && refreshed === base.entries[existing]) return base;
    const entries = refreshed === base.entries[existing] ? base.entries : base.entries.map((item, index) => index === existing ? refreshed : item);
    return { ...base, entries, index: existing };
  }
  const entries = [...base.entries.slice(0, base.index + 1), entry].slice(-EVIDENCE_HISTORY_LIMIT);
  return { ...base, entries, index: entries.length - 1 };
}

/** "All sources": the tab's index, with its current entry kept for the mark and the way back. */
export const showEvidenceList = (tab: EvidenceWorkspaceTab): EvidenceWorkspaceTab => tab.list ? tab : { ...tab, list: true };

export const moveEvidenceHistory = (tab: EvidenceWorkspaceTab, delta: -1 | 1): EvidenceWorkspaceTab => {
  const index = tab.index + delta;
  return index < 0 || index >= tab.entries.length ? tab : { ...tab, index };
};

export const updateCurrentEvidenceEntry = (
  tab: EvidenceWorkspaceTab,
  update: (entry: EvidenceEntry) => EvidenceEntry,
): EvidenceWorkspaceTab => {
  const current = tab.entries[tab.index];
  if (!current) return tab;
  const next = update(current);
  return next === current ? tab : { ...tab, entries: tab.entries.map((entry, index) => index === tab.index ? next : entry) };
};

export type ChatWorkspaceTab =
  | EvidenceWorkspaceTab
  | FilesWorkspaceTab
  | WorkWorkspaceTab
  | BrowserWorkspaceTab;

export type ChatWorkspaceSession = {
  tabs: ChatWorkspaceTab[];
  active_tab_id?: string;
  /** The user closed the panel in this chat; nothing reopens it until they open it again. */
  dismissed?: boolean;
  /** Tabs that received content while the user was reading another one. In memory only. */
  badges?: string[];
};

export type FixedTabShown = typeof EVIDENCE_TAB_ID | typeof WORK_TAB_ID | typeof CHAT_MAP_TAB_ID | undefined;

/**
 * Which fixed tab the panel shows, for the tab bar and the body alike. Sources is the
 * tab of a panel with nothing chosen; Learned shows only once it is chosen or revealed.
 */
export function fixedTabShown(session: ChatWorkspaceSession, learnedActive: boolean): FixedTabShown {
  if (learnedActive) return CHAT_MAP_TAB_ID;
  if (session.active_tab_id === WORK_TAB_ID) return WORK_TAB_ID;
  const active = session.tabs.find((tab) => tab.id === session.active_tab_id);
  return !active || active.kind === "evidence" ? EVIDENCE_TAB_ID : undefined;
}

export const workspaceTabButtonId = (tabId: string) => `workspace-tab-${tabId}`;

export const workspaceTabPanelId = (tabId: string) =>
  `workspace-tabpanel-${tabId}`;

export const workspaceTabTitle = (tab: ChatWorkspaceTab) =>
  tab.kind === "work" ? t("sidePanel.tab.made")
    : tab.kind === "files" ? t("workspace.files")
      : tab.kind === "evidence" ? t("sidePanel.tab.sources") : tab.title;

export const emptyWorkspaceSession = (): ChatWorkspaceSession => ({ tabs: [] });

const withoutBadge = (badges: string[] | undefined, tabId: string) => {
  if (!badges?.includes(tabId)) return badges;
  const next = badges.filter((id) => id !== tabId);
  return next.length ? next : undefined;
};

/** Remember which citation opened the browser tab on screen. A later redirect keeps this binding. */
export function bindActiveBrowserPassage(session: ChatWorkspaceSession, evidenceKey: string): ChatWorkspaceSession {
  const active = session.tabs.find((tab) => tab.id === session.active_tab_id);
  if (!active || active.kind !== "browser" || active.evidence_key === evidenceKey) return session;
  return {
    ...session,
    tabs: session.tabs.map((tab) => tab.id === active.id && tab.kind === "browser" ? { ...tab, evidence_key: evidenceKey } : tab),
  };
}

/** Remember a passage in the Evidence tab without leaving the tab the person is on. */
export const stashEvidenceEntry = (session: ChatWorkspaceSession, entry: EvidenceEntry): ChatWorkspaceSession => {
  const next = pushEvidenceEntry(evidenceWorkspaceTab(session), entry);
  const existing = session.tabs.findIndex((tab) => tab.id === EVIDENCE_TAB_ID);
  if (existing >= 0 && session.tabs[existing] === next) return session;
  const tabs = [...session.tabs];
  if (existing === -1) tabs.push(next);
  else tabs[existing] = next;
  return { ...session, tabs };
};

export const activateWorkspaceTab = (
  session: ChatWorkspaceSession,
  tab: ChatWorkspaceTab,
): ChatWorkspaceSession => {
  const existing = session.tabs.findIndex((item) => item.id === tab.id);
  const tabs = [...session.tabs];
  if (existing === -1) tabs.push(tab);
  else tabs[existing] = tab;
  return { ...session, tabs, active_tab_id: tab.id, badges: withoutBadge(session.badges, tab.id) };
};

/** Content arrived for a tab the user is not reading: keep their tab and mark the new one. */
export const badgeWorkspaceTab = (
  session: ChatWorkspaceSession,
  tab: ChatWorkspaceTab,
  preserveExisting = false,
): ChatWorkspaceSession => {
  const existing = session.tabs.findIndex((item) => item.id === tab.id);
  const tabs = [...session.tabs];
  if (existing === -1) tabs.push(tab);
  else if (!preserveExisting) tabs[existing] = tab;
  const badges = session.badges?.includes(tab.id) ? session.badges : [...(session.badges ?? []), tab.id];
  return { ...session, tabs, active_tab_id: session.active_tab_id ?? tab.id, badges: session.active_tab_id ? badges : withoutBadge(badges, tab.id) };
};

export const selectWorkspaceTab = (session: ChatWorkspaceSession, tabId: string): ChatWorkspaceSession =>
  ({ ...session, active_tab_id: tabId, badges: withoutBadge(session.badges, tabId) });

/** The Work tab with an artifact open, or its index list without one. */
export const workWorkspaceTab = (artifact?: ChatArtifactRef, artifactThreadId?: string, pinned = false): WorkWorkspaceTab =>
  artifact && artifactThreadId
    ? {
        id: WORK_TAB_ID,
        kind: "work",
        selection: { kind: "artifact", artifact, producerThreadId: artifactThreadId, pinned },
        artifact,
        artifactThreadId,
      }
    : { id: WORK_TAB_ID, kind: "work", selection: { kind: "list" } };

/** The Work tab showing a workspace file preview in place. */
export const workFileTab = (path: string, originMessageId?: string): WorkWorkspaceTab => ({
  id: WORK_TAB_ID,
  kind: "work",
  selection: { kind: "file", path, ...(originMessageId ? { originMessageId } : {}) },
});

/** The Work tab showing the conversation's Working Note in place. */
export const workNoteTab = (recordId?: string, originMessageId?: string): WorkWorkspaceTab => ({
  id: WORK_TAB_ID,
  kind: "work",
  selection: { kind: "working_note", ...(recordId ? { recordId } : {}), ...(originMessageId ? { originMessageId } : {}) },
});

export const workTab = (session: ChatWorkspaceSession | undefined): WorkWorkspaceTab | undefined =>
  session?.tabs.find((tab): tab is WorkWorkspaceTab => tab.kind === "work");

export const browserWorkspaceTab = (url = ""): BrowserWorkspaceTab => {
  let title = t("workspace.newTab");
  if (url) {
    try {
      title = new URL(url).hostname || t("workspace.webPage");
    } catch {
      title = t("workspace.webPage");
    }
  }
  return {
    id: `browser:${crypto.randomUUID()}`,
    kind: "browser",
    url,
    title,
    loading: Boolean(url),
  };
};

export const evidenceWorkspaceTab = (session: ChatWorkspaceSession | undefined): EvidenceWorkspaceTab | undefined =>
  session?.tabs.find((tab): tab is EvidenceWorkspaceTab => tab.kind === "evidence");
