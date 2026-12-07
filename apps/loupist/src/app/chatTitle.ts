import i18n from "@/i18n";
import { scheduledTaskTitle } from "../components/briefings/scheduledPresentation";
import { bundledSkillById, skillPresentation } from "../lib/agentSkills";
import { attachmentTitle, requestTitle, splitLeadingSkillMentions } from "../lib/requestTitle";
import type { ChatThread } from "../types";

/**
 * The name a request shows when it is only bundled Skill mentions. Deep research uses the
 * composer's label; every other bundled Skill uses its settings name. No new copy.
 */
function skillMentionLabel(prompt: string): string {
  const { ids, rest } = splitLeadingSkillMentions(prompt);
  if (!ids.length || /[^\s\u0085]/u.test(rest)) return "";
  const labels: string[] = [];
  for (const id of ids) {
    const skill = bundledSkillById(id);
    let label = "";
    if (id === "deep-research") label = i18n.t("chat:deep.name");
    else if (skill) label = skillPresentation(skill).name;
    // A bundled id with no settings name (learning, triggers) has no label to reuse.
    if (!label) return "";
    if (!labels.includes(label)) labels.push(label);
  }
  return labels.join(" · ");
}

/** The stored text is only bundled Skill mentions, so it can be a pre-fix auto title. */
function mentionOnly(text: string): boolean {
  const { ids, rest } = splitLeadingSkillMentions(text);
  return ids.length > 0 && !/[^\s\u0085]/u.test(rest);
}

/**
 * A title saved before Skill mentions were skipped is the opening request's first line,
 * and that line is only the mention. A rename that is not that whole line is kept.
 */
function legacyStoredMention(stored: string, opening: string): boolean {
  return mentionOnly(stored) && attachmentTitle(opening) === stored;
}

/** The request that opened the session: the first one that is not a steer. */
function openingRequest(thread: Partial<Pick<ChatThread, "messages">>): { text: string; attachment: boolean } | null {
  const request = thread.messages?.find((message) => message.role === "user" && !message.steer);
  if (!request) return null;
  const file = request.attachments?.[0];
  if (file && !request.content) return { text: file.filename, attachment: true };
  return { text: request.content, attachment: false };
}

/**
 * The home Thread is always "Thread" in the interface language; its stored title is not shown.
 * The briefing's session carries the host's English task title, so it reads as the briefing does.
 */
export const chatTitle = (thread: Pick<ChatThread, "title" | "home"> & Partial<Pick<ChatThread, "messages">>): string => {
  if (thread.home) return i18n.t("app:thread.title");
  if (thread.messages?.find((message) => message.scheduled)?.scheduled?.task_kind === "briefing") return scheduledTaskTitle({ kind: "briefing", title: thread.title });
  const stored = thread.title.trim();
  const opening = openingRequest(thread);
  // Recover a legacy auto title only. The question comes first, including for a host-only
  // Skill with no settings name. The localized name is the fallback when the request is
  // only the mention. A file name is not a mention, and a rename is kept.
  if (stored && opening && !opening.attachment && legacyStoredMention(stored, opening.text)) {
    const question = requestTitle(opening.text);
    if (question) return question;
    const label = skillMentionLabel(stored);
    if (label) return label;
  }
  if (!stored && opening) {
    if (opening.attachment) {
      const fromFile = attachmentTitle(opening.text);
      if (fromFile) return fromFile;
    } else {
      const question = requestTitle(opening.text);
      if (question) return question;
      const label = skillMentionLabel(opening.text);
      if (label) return label;
    }
  }
  return stored ? thread.title : i18n.t("app:emptyChat.newChat");
};

/**
 * A session another reply's save waits on. While its first reply runs it has no title yet, so it
 * is named from its request, as the host titles it if that reply stops or fails: the last request
 * that is not a steer, or its first file's name when it has no text.
 */
export const waitedOnChatTitle = (thread: Pick<ChatThread, "title" | "home"> & Partial<Pick<ChatThread, "messages">>): string => {
  if (thread.home || thread.title.trim()) return chatTitle(thread);
  const request = [...(thread.messages ?? [])].reverse().find((message) => message.role === "user" && !message.steer);
  const file = request?.attachments?.[0];
  const title = request ? (file && !request.content ? attachmentTitle(file.filename) : requestTitle(request.content)) : "";
  return title || chatTitle(thread);
};

/** A scheduled request opened this session, and the user has since continued it. */
export function scheduledSessionOrigin(thread: ChatThread) {
  const opening = thread.messages[0];
  if (thread.home || !opening?.scheduled || !thread.messages.some(message => message.role === "user" && !message.scheduled)) return null;
  return { turn: opening.scheduled, date: opening.created_at,
    shared: opening.scheduled.task_kind === "briefing" || thread.messages.slice(1).some(message => message.scheduled) };
}
