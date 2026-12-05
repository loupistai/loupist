import i18n from "@/i18n";
import { commandErrorCode, errorMessage, type CommandErrorCode } from "../lib/errors";
import type { FileUIPart } from "ai";
import type { ChatArtifactSelection, ChatKnowledgePin, ChatSendRequest } from "../types";

/** Captured when the user sends or queues; later composer changes cannot alter it. */
export type ChatSubmission = {
  id: string;
  text: string;
  createdAt: string;
  privateChat: boolean;
  modelProfileId: string;
  planProvider?: string;
  thinkingLevel: string;
  runOptions: Record<string, string>;
  files: FileUIPart[];
  pins: ChatKnowledgePin[];
  selectedArtifact?: ChatArtifactSelection;
  replaceLastExchange?: NonNullable<ChatSendRequest["replace_last_exchange"]>;
  /** Replaces this sent user message and archives its tail atomically in Rust (`chat_send`). */
  editMessageId?: string;
  /** Visual SDK user message ID when the clicked turn has not reconciled its canonical SQLite ID yet. */
  editVisualId?: string;
  /** The as-of date this message was sent with; queued messages keep theirs. */
  asOf?: string;
  /** The message selects deep research with this limit, or is Continue, whose text the host composes. */
  deepResearch?: { kind: "request"; request: NonNullable<ChatSendRequest["deepResearch"]> } | { kind: "continue" };
};

/** Stable turn/message key shared by a queued Bot bubble and its admitted user message. */
export const botQueuedTurnKey = (id: string) => `user-${id}`;

export type ChatAdmission =
  | { accepted: true; runId: string }
  | { accepted: false; error: string; code?: CommandErrorCode };

export function admissionRefusal(cause: unknown, fallback: string): Extract<ChatAdmission, { accepted: false }> {
  const code = commandErrorCode(cause);
  const error = code === "memory_busy" ? i18n.t("chat:chatView.waitingForMemory")
    : code === "turn_preparation_conflict" ? i18n.t("chat:chatView.admissionConflict")
    : code === "attachment_too_large" ? i18n.t("chat:chatComposer.attachmentTooLarge") : errorMessage(cause, fallback);
  return { accepted: false, error, ...(code && { code }) };
}
