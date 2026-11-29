import i18n from "@/i18n";
import type { TaskSubject } from "../contracts/generated";
import { LEARNING_PROGRAM_LIMITS, type ScheduleReceipt } from "../contracts/scheduled";
import type { ChatMessage } from "../types";

const english = i18n.getFixedT("en", "chat");
// Both the receipt and Bot's stored post carry the host's deterministic hand-off ID.
const handoffId = /^bot-learning-[0-9a-f]{32}$/u;
const subjectMarker = `\n\n${english("learningHandoff.subjects", { subjects: "" })}`;

export function isLearningHandoffQuestion(receipt: ScheduleReceipt): boolean {
  return "question" in receipt && handoffId.test(receipt.task_id)
    && receipt.title === english("learningHandoff.title") && receipt.question === english("learningHandoff.question");
}

/** A legacy post has a recognizable ID and no recognized question boundary. */
export function learningHandoffPrompt(message: ChatMessage): string | null | undefined {
  if (message.role !== "assistant" || message.status !== "complete" || !message.host_composed || !handoffId.test(message.id)) return undefined;
  const suffix = `\n\n${english("learningHandoff.question")}`;
  if (!message.content.endsWith(suffix)) return null;
  const prompt = message.content.slice(0, -suffix.length);
  return prompt.trim() ? prompt : null;
}

export const learningHandoffSubjectStart = (prompt: string) => prompt.lastIndexOf(subjectMarker);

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
  const json = prompt.slice(at + subjectMarker.length);
  const subjects: unknown = JSON.parse(json);
  if (Array.isArray(subjects) && subjects.length > 0 && subjects.length <= LEARNING_PROGRAM_LIMITS.subjects
    && subjects.every(validSubject) && JSON.stringify(subjects) === json) return { request, subjects };
  return undefined;
}
