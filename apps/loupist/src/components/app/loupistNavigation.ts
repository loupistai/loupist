import { DEEP_RESEARCH_SKILL_ID, selectsDeepResearch } from "../chat/deepResearch";
import { emptyChatThread, isEmptyChatThreadId } from "../../app/emptyChat";
import type { ChatMessage, ChatThread } from "../../types";

export const RECENT_CHAT_COUNT = 5;

export type ResearchSessionFilter = "default" | "deep" | "scheduled" | "all";

/** Stored reply statuses. `streaming` is live and still belongs to the open request. */
const SETTLED_REPLY_STATUS: ReadonlySet<string> = new Set(["complete", "aborted", "error"]);

function selectedDeepResearch(message: ChatMessage) {
  return message.historical_selections?.some(selection =>
    selection.kind === "bundled_skill" && selection.id === DEEP_RESEARCH_SKILL_ID) === true;
}

/** The assistant reply for this user request. Live guidance in between is not a new request. */
function replyForRequest(messages: readonly ChatMessage[], index: number) {
  for (let cursor = index + 1; cursor < messages.length; cursor += 1) {
    const next = messages[cursor]!;
    if (next.role === "user" && !next.steer) return undefined;
    if (next.role === "assistant") return next;
  }
  return undefined;
}

/**
 * A session used Deep research when a reply carries the turn (`deep` or a live
 * `turn_budget`), the request stored the enabled Skill, or the request names
 * the Skill and its reply has not settled. A settled reply without that turn
 * is an ordinary exchange, including when the Skill was disabled and the
 * typed mention stayed in the text.
 */
export function isDeepResearchSession(thread: ChatThread) {
  if (thread.home) return false;
  return thread.messages.some((message, index) => {
    if (message.deep || message.turn_budget) return true;
    if (message.role !== "user" || message.steer) return false;
    if (selectedDeepResearch(message)) return true;
    if (!selectsDeepResearch(message.content)) return false;
    const reply = replyForRequest(thread.messages, index);
    return !reply || !SETTLED_REPLY_STATUS.has(reply.status ?? "");
  });
}

/** Whether a thread was started by a scheduled task (strictly by opening origin). */
export function isScheduledSession(thread: ChatThread) {
  return thread.id.startsWith("scheduled-chat-") || Boolean(thread.messages[0]?.scheduled);
}

/** Research sessions eligible for the sidebar list under the chosen filter. */
export function eligibleResearchSessions(threads: ChatThread[] = [], filter: ResearchSessionFilter = "default") {
  return threads
    .filter((thread) => {
      if (thread.home || isEmptyChatThreadId(thread.id)) return false;
      if (filter === "deep") return isDeepResearchSession(thread);
      if (filter === "scheduled") return isScheduledSession(thread);
      if (filter === "all") return thread.messages.length > 0 || !thread.hide_from_recent;
      return !thread.hide_from_recent;
    })
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

/**
 * The home Thread leads; topic chats follow, newest first. Under the default filter,
 * a session the host keeps out of the list (a scheduled run's, a price setup) is
 * still listed while it is the one open.
 */
export function getLoupistChatList(
  threads: ChatThread[] = [],
  activeThreadId: string | null = null,
  filter: ResearchSessionFilter = "default",
) {
  const saved = threads.filter((thread) => !isEmptyChatThreadId(thread.id));
  const home = saved.filter((thread) => thread.home);
  const nonHome = saved
    .filter((thread) => {
      if (thread.home) return false;
      if (filter === "deep") return isDeepResearchSession(thread) || thread.id === activeThreadId;
      if (filter === "scheduled") return isScheduledSession(thread) || thread.id === activeThreadId;
      if (filter === "all") return thread.messages.length > 0 || !thread.hide_from_recent || thread.id === activeThreadId;
      return !thread.hide_from_recent || thread.id === activeThreadId;
    })
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  return [...home, ...nonHome];
}

export function recentLoupistChats(
  chats: ChatThread[],
  activeThreadId: string | null,
  loupistId = chats[0]?.loupist_id ?? "",
  filter: ResearchSessionFilter = "default",
) {
  // An unsent topic chat stays listed (and selected) right after Bot under default and all views.
  const includeUnsent = (filter === "default" || filter === "all") && isEmptyChatThreadId(activeThreadId);
  if (includeUnsent) {
    const home = chats[0]?.home ? [chats[0]] : [];
    chats = [...home, emptyChatThread(loupistId), ...chats.slice(home.length)];
  }
  if (filter !== "default") return chats;
  // The home Thread is always first and never pushed out of the preview.
  const recent = chats.slice(0, RECENT_CHAT_COUNT + (chats[0]?.home ? 1 : 0) + (includeUnsent ? 1 : 0));
  const activeIndex = chats.findIndex((thread) => thread.id === activeThreadId);
  // Keep an older active conversation visible in the collapsed preview.
  if (activeIndex >= recent.length) recent[recent.length - 1] = chats[activeIndex];
  return recent;
}
