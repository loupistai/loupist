import i18n from "@/i18n";
import { useCallback, useRef, useState } from "react";
import type { AssetPageTarget } from "../contracts/assets";
import type { SourceFigureRequest } from "../contracts/knowledge";
import type { ChatArtifactRef, ChatArtifactView, ChatEvidenceRef, KnowledgeLocation } from "../types";
import { evidenceTitle } from "../chat/evidence";
import { evidenceTarget, externalUrl, RunRecordRemoved, type ChatDestination, type Open, type OpenHow } from "../chat/navigation";
import type { EvidenceStepLink } from "../chat/workspace";
import { lensMemoryLocation } from "../knowledge/location";
import { displayHost } from "../lib/displayHost";
import { EMPTY_CHAT_THREAD_ID } from "./emptyChat";
import type { SettingsSection } from "./navigation";

/** The shell as the router sees it. Every field is read when a leaf is clicked, never when it renders. */
export type AppOpenShell = {
  openExternalUrl: (url: string) => Promise<void>;
  readArtifact: (loupistId: string, threadId: string, artifactId: string) => Promise<ChatArtifactView>;
  loupistId: string | null;
  /** The visible chat's thread, which the panel belongs to. */
  threadId: string | null;
  panel: {
    openEvidence: (loupistId: string, threadId: string, evidence: ChatEvidenceRef, step?: EvidenceStepLink) => void;
    openBrowser: (loupistId: string, threadId: string, url?: string) => void;
    openMemory: (loupistId: string, threadId: string, location: KnowledgeLocation, title: string, figure?: SourceFigureRequest) => void;
    openArtifact: (loupistId: string, threadId: string, artifact: ChatArtifactRef, artifactThreadId?: string, pinned?: boolean) => void;
    openWorkFile?: (loupistId: string, threadId: string, path: string, originMessageId?: string) => void;
    openWorkingNote?: (loupistId: string, threadId: string, recordId?: string, originMessageId?: string) => void;
    openSourcesForMessage?: (loupistId: string, threadId: string, messageId: string) => void;
    openFiles: (loupistId: string, threadId: string, path?: string) => void;
  };
  /** Shows another chat of the selected Loupist, on the Chat tab. */
  showThread: (loupistId: string, threadId: string) => void;
  openChat?: (loupistId: string, threadId: string) => Promise<void>;
  openScheduledRun: (loupistId: string, taskId: string, runId: string) => Promise<boolean>;
  openKnowledgePage: (location: KnowledgeLocation) => void;
  openAssetPage: (target: AssetPageTarget) => void;
  openScheduledTask: (taskId: string, handoffReceipt?: boolean) => void;
  openBotPost?: (postId: string, questionDraft?: { id: string; text: string }) => void;
  openSettings: (section: SettingsSection) => void;
  openFollowing: () => void;
  askBotDraft?: (text: string) => void;
};

export type PanelAnnouncement = { text: string; key: number };

/**
 * Opens beside a chat other than the visible one (a briefing's own thread), which is
 * shown first. With no chat of its own (`null`) nothing opens in a panel the user
 * cannot see: a page with an address opens in the system browser instead.
 */
export type OpenIn = (threadId: string | null, to: ChatDestination, how?: OpenHow) => Promise<void>;

/** Whose panel an open lands in: the visible chat's, or a named chat's (none when null). */
type PanelHost = "visible" | { threadId: string | null };

async function route(shell: AppOpenShell, host: PanelHost, to: ChatDestination, how: OpenHow | undefined, announce: (title: string) => void): Promise<void> {
  const external = how?.external ? externalUrl(to) : null;
  if (external) { await shell.openExternalUrl(external); return; }
  const { loupistId } = shell;
  const chatless = host !== "visible" && host.threadId === null;
  // The panel belongs to a chat: the one asked for, shown first, or the visible one.
  const beside = (own?: string) => {
    if (host !== "visible" && host.threadId && loupistId) shell.showThread(loupistId, host.threadId);
    const id = host === "visible" ? own ?? shell.threadId : host.threadId;
    return loupistId && id ? { loupistId, threadId: id } : null;
  };
  const elsewhere = async () => {
    const url = chatless ? externalUrl(to) : null;
    if (url) await shell.openExternalUrl(url);
  };
  switch (to.kind) {
    case "evidence": {
      // A step, a quote, Memory or an asset page resolves in the answer's TurnProvider;
      // outside one the card's fallback stands in.
      const target = evidenceTarget(to.evidence, undefined, loupistId ?? "").kind;
      if (!to.step?.comparison && target !== "browser" && target !== "reader") { if (to.fallback) await route(shell, host, to.fallback, how, announce); return; }
      const chat = beside();
      if (!chat) { await elsewhere(); return; }
      shell.panel.openEvidence(chat.loupistId, chat.threadId, to.evidence, to.step);
      announce(evidenceTitle(to.evidence));
      return;
    }
    case "link": {
      const url = externalUrl(to);
      if (!loupistId || !url) return;
      if (chatless) { await elsewhere(); return; }
      // A browser tab opens before the first chat exists too.
      const chat = beside() ?? { loupistId, threadId: EMPTY_CHAT_THREAD_ID };
      shell.panel.openBrowser(chat.loupistId, chat.threadId, url);
      announce(displayHost(url));
      return;
    }
    case "lens": {
      if (!loupistId) return;
      const { location, title } = lensMemoryLocation(loupistId, to.recordId);
      await route(shell, host, { kind: "memory", location, title }, how, announce);
      return;
    }
    case "memory": {
      if (to.location.surface === "world") { shell.openKnowledgePage(to.location); return; }
      const chat = beside();
      if (!chat) return;
      shell.panel.openMemory(chat.loupistId, chat.threadId, to.location, to.title, to.figure && { ...to.figure, threadId: chat.threadId });
      announce(to.title);
      return;
    }
    case "page":
      shell.openKnowledgePage(to.location);
      return;
    case "artifact": {
      const chat = beside();
      if (!chat) return;
      const producerThreadId = to.threadId ?? chat.threadId;
      if (to.pinned || producerThreadId !== chat.threadId) {
        shell.panel.openArtifact(chat.loupistId, chat.threadId, to.artifact, producerThreadId, Boolean(to.pinned));
      } else {
        shell.panel.openArtifact(chat.loupistId, chat.threadId, to.artifact);
      }
      announce(to.artifact.title);
      return;
    }
    case "artifact-link": {
      const chat = beside();
      if (!chat) return;
      const { artifact, revision } = await shell.readArtifact(chat.loupistId, chat.threadId, to.artifactId);
      shell.panel.openArtifact(chat.loupistId, chat.threadId, {
        artifact_id: artifact.id, title: artifact.title, kind: artifact.kind,
        revision: revision.revision, digest: revision.digest,
      });
      announce(artifact.title);
      return;
    }
    case "file": {
      const chat = beside();
      if (!chat) return;
      if (host === "visible" && to.path && shell.panel.openWorkFile) {
        shell.panel.openWorkFile(chat.loupistId, chat.threadId, to.path);
      } else {
        shell.panel.openFiles(chat.loupistId, chat.threadId, to.path);
      }
      announce(to.path?.split("/").at(-1) || i18n.t("chat:workspace.files"));
      return;
    }
    case "sources": {
      const chat = beside();
      if (!chat) return;
      shell.panel.openSourcesForMessage?.(chat.loupistId, chat.threadId, to.messageId);
      announce(i18n.t("chat:sidePanel.tab.sources"));
      return;
    }
    case "working-note": {
      const chat = beside();
      if (!chat) return;
      shell.panel.openWorkingNote?.(chat.loupistId, chat.threadId, to.recordId);
      announce(i18n.t("chat:chatWorkingContext.workingNote"));
      return;
    }
    case "asset":
      shell.openAssetPage(to.target);
      return;
    case "schedule":
      shell.openScheduledTask(to.taskId, to.handoffReceipt);
      return;
    case "bot-post":
      if (shell.openBotPost) shell.openBotPost(to.postId, to.questionDraft);
      else shell.openScheduledTask(to.postId, true);
      return;
    case "chat":
      if (loupistId && shell.openChat) await shell.openChat(loupistId, to.threadId);
      else if (loupistId) shell.showThread(loupistId, to.threadId);
      return;
    case "run":
      if (!loupistId) return;
      if (await shell.openScheduledRun(loupistId, to.taskId, to.runId)) return;
      throw new RunRecordRemoved();
    case "settings":
      shell.openSettings(to.section);
      return;
    case "following":
      shell.openFollowing();
      return;
    case "ask-bot":
      shell.askBotDraft?.(to.text);
      return;
  }
}

/**
 * The shell's one opener. `open` routes a destination to the panel beside the
 * visible chat or to the view that owns it; `openIn` routes it beside another
 * chat of the same Loupist. Panel tabs open without moving focus, so one polite
 * region (`announcement`) says what opened.
 */
export function useAppOpen(shell: AppOpenShell): { open: Open; openIn: OpenIn; announcement: PanelAnnouncement | null } {
  const latest = useRef(shell);
  latest.current = shell;
  const [announcement, setAnnouncement] = useState<PanelAnnouncement | null>(null);
  const routeIn = useCallback((host: PanelHost, to: ChatDestination, how?: OpenHow) => route(latest.current, host, to, how, (title) =>
    setAnnouncement((current) => ({ text: i18n.t("chat:navigation.openedInPanel", { title }), key: (current?.key ?? 0) + 1 }))), []);
  const openIn = useCallback<OpenIn>((threadId, to, how) => routeIn({ threadId }, to, how), [routeIn]);
  const open = useCallback<Open>((to, how) => routeIn("visible", to, how), [routeIn]);
  return { open, openIn, announcement };
}
