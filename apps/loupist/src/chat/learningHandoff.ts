import i18n from "@/i18n";
import type { LearningQuestion, TaskSubject } from "../contracts/generated";
import { LEARNING_PROGRAM_LIMITS, type ScheduleReceipt } from "../contracts/scheduled";
import { subjectChipModel } from "../lib/scheduledLabels";
import type { ChatMessage } from "../types";

// Fixed historical wire constants from pre-v0.1.11 Rust host posts; independent of UI translation edits.
const HOST_LEGACY_TITLE = "Learning program request";
const HOST_LEGACY_SUBJECTS_PREFIX = "\n\nSubjects for the program: ";
const HOST_LEGACY_QUESTION = "Shall I draft a learning program for this? Say how often it should run if you have a preference; nothing runs until you turn it on.";
// Both the receipt and Bot's stored post carry the host's deterministic hand-off ID.
const handoffId = /^bot-learning-[0-9a-f]{32}$/u;

export function isLearningHandoffQuestion(receipt: ScheduleReceipt): boolean {
  if (!("question" in receipt)) return false;
  if (receipt.question_kind === "learning") return true;
  return handoffId.test(receipt.task_id)
    && receipt.title === HOST_LEGACY_TITLE && receipt.question === HOST_LEGACY_QUESTION;
}

/** True when a Bot assistant post is a host-authored learning handoff (typed or legacy). */
export function isLearningHandoffPost(message: ChatMessage): boolean {
  if (message.learning_question) return true;
  return message.role === "assistant" && message.status === "complete" && Boolean(message.host_composed) && handoffId.test(message.id);
}

/**
 * Legacy pre-v0.1.11 prompt parser. Returns:
 * - `undefined` if not a legacy learning handoff post
 * - `null` if recognized as a legacy post with an ambiguous/unrecognized boundary
 * - the raw prompt (possibly containing the legacy subjects suffix) otherwise.
 */
export function learningHandoffPrompt(message: ChatMessage): string | null | undefined {
  if (message.learning_question) return undefined;
  if (message.role !== "assistant" || message.status !== "complete" || !message.host_composed || !handoffId.test(message.id)) return undefined;
  const suffix = `\n\n${HOST_LEGACY_QUESTION}`;
  if (!message.content.endsWith(suffix)) return null;
  const prompt = message.content.slice(0, -suffix.length);
  return prompt.trim() ? prompt : null;
}

export const learningHandoffSubjectStart = (prompt: string) => prompt.lastIndexOf(HOST_LEGACY_SUBJECTS_PREFIX);

function validSubject(value: unknown): value is TaskSubject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  if (entries.length !== 1) return false;
  const [kind, label] = entries[0]!;
  if (typeof label !== "string") return false;
  if (kind === "name") return Boolean(label.trim()) && new TextEncoder().encode(label).length <= 200 && !/\p{Cc}/u.test(label);
  return (kind === "asset" || kind === "world" || kind === "lens") && /^[A-Za-z0-9_-]{1,256}$/u.test(label);
}

export async function verifiedLearningHandoff(prompt: string, at: number, id: string, loupistId: string, sourceMessageId: string):
  Promise<{ request: string; subjects: TaskSubject[] } | undefined> {
  // The request can itself end in the same text as the host's subjects suffix.
  // Only remove the suffix after confirming the exact original request against the ID.
  const matches = async (request: string) => {
    const bytes = new TextEncoder().encode(`${loupistId}\0${sourceMessageId}\0${request}`);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const short = [...digest.subarray(0, 16)].map(byte => byte.toString(16).padStart(2, "0")).join("");
    return id === `bot-learning-${short}`;
  };
  if (await matches(prompt)) return { request: prompt, subjects: [] };
  const request = prompt.slice(0, at);
  if (!request.trim() || !await matches(request)) return undefined;
  const json = prompt.slice(at + HOST_LEGACY_SUBJECTS_PREFIX.length);
  const subjects: unknown = JSON.parse(json);
  if (Array.isArray(subjects) && subjects.length > 0 && subjects.length <= LEARNING_PROGRAM_LIMITS.subjects
    && subjects.every(validSubject) && JSON.stringify(subjects) === json) return { request, subjects };
  return undefined;
}

/** Format any combination of asset, name, world, and lens subjects using the shared localized chip model. */
export function formatLearningSubjectLabels(
  subjects: readonly TaskSubject[],
  assetNames: ReadonlyMap<string, string> = new Map(),
): string {
  if (!subjects.length) return "";
  const { shown } = subjectChipModel(subjects, assetNames, subjects.length);
  return shown.length ? new Intl.ListFormat(i18n.language).format(shown.map((item) => item.label)) : "";
}

export type LearningHandoffProjectionOptions = {
  request?: string;
  subjects?: readonly TaskSubject[];
  assetNames?: ReadonlyMap<string, string>;
  subjectLabels?: string;
};

/**
 * Shared public plain-text projection for Copy, Copy as Markdown, Export, and Print.
 * Uses the same owner-scoped subject labels (asset, World, Lens, name) and verified legacy
 * request/subjects as the on-screen card; never exposes raw JSON or English wire suffixes.
 */
export function learningHandoffPublicText(
  message: ChatMessage,
  options?: LearningHandoffProjectionOptions,
): string | null {
  const t = i18n.getFixedT(null, "chat");
  const typed: LearningQuestion | undefined = message.learning_question;
  if (typed) {
    const request = (options?.request ?? typed.request).trim();
    const subjectText = options?.subjectLabels
      ?? formatLearningSubjectLabels(options?.subjects ?? typed.subjects, options?.assetNames);
    return [
      t("learningHandoff.title"),
      request,
      subjectText ? t("learningHandoff.subjects", { subjects: subjectText }) : "",
      t("learningHandoff.question"),
    ].filter(Boolean).join("\n\n");
  }
  const legacyPrompt = learningHandoffPrompt(message);
  if (legacyPrompt === undefined) return null;
  if (options?.request) {
    const subjectText = options.subjectLabels
      ?? (options.subjects ? formatLearningSubjectLabels(options.subjects, options.assetNames) : "");
    return [
      t("learningHandoff.title"),
      options.request.trim(),
      subjectText ? t("learningHandoff.subjects", { subjects: subjectText }) : "",
      t("learningHandoff.question"),
    ].filter(Boolean).join("\n\n");
  }
  if (legacyPrompt !== null && learningHandoffSubjectStart(legacyPrompt) < 0) {
    return [t("learningHandoff.title"), legacyPrompt.trim(), t("learningHandoff.question")].filter(Boolean).join("\n\n");
  }
  // Ambiguous or unverified legacy record: omit unverifiable fields rather than leaking raw wire suffix.
  return [t("learningHandoff.title"), t("learningHandoff.question")].join("\n\n");
}
