import i18n from "@/i18n";
import { localizedValue } from "@/i18n/localized";
import { chatTitle } from "../app/chatTitle";
import { formatDate, formatDateTime, formatDay } from "@/i18n/format";
import { assetTicker } from "../contracts/assets";
import type { TaskSubject } from "../contracts/generated";
import type { ChatMessage, ChatThread, LoupistBridge } from "../types";
import { localizeTriggerReading, scheduledTaskTitle } from "../lib/scheduledLabels";
import { checkFor, exportFootnote } from "./numberChecks";
import { evidenceLinks } from "./evidenceLinkOrder";
import {
  isLearningHandoffQuestion,
  learningHandoffPrompt,
  learningHandoffPublicText,
  learningHandoffSubjectStart,
  verifiedLearningHandoff,
  type LearningHandoffProjectionOptions,
} from "./learningHandoff";
import { answerText } from "./turnView";

const t = i18n.getFixedT(null, "chat");

export type PublicExportContext = {
  reports?: Map<string, ChatMessage>;
  assetNames?: ReadonlyMap<string, string>;
  verifiedLearning?: ReadonlyMap<string, { request: string; subjects: readonly TaskSubject[] }>;
  learningProjection?: LearningHandoffProjectionOptions;
};

/**
 * Resolve owner-scoped asset names and verified legacy learning handoffs for whole-chat
 * Markdown export and Print so public output matches what is rendered on screen.
 */
export async function resolveThreadExportContext(
  bridge: Pick<LoupistBridge, "assetsList"> & Partial<Pick<LoupistBridge, "chatArtifactRead">> | undefined,
  loupistId: string,
  thread: ChatThread,
  allThreads: readonly ChatThread[] = [],
): Promise<PublicExportContext> {
  const needsAssets = thread.messages.some((message) =>
    Boolean(message.alert)
    || Boolean(message.learning_question?.subjects.some((subject) => "asset" in subject))
    || learningHandoffPrompt(message) != null,
  );
  let assetNames: Map<string, string> | undefined;
  if (needsAssets && bridge?.assetsList) {
    try {
      const rows = await bridge.assetsList({ loupistId });
      assetNames = new Map(rows.map((row) => [row.assetId, row.name || assetTicker(row) || row.assetId]));
    } catch {
      // Keep graceful fallback when asset catalog cannot be read.
    }
  }
  const legacyPosts = thread.messages.flatMap((message) => {
    if (message.learning_question) return [];
    const prompt = learningHandoffPrompt(message);
    if (prompt == null) return [];
    const at = learningHandoffSubjectStart(prompt);
    return at >= 0 ? [{ message, prompt, at }] : [];
  });
  let verifiedLearning: Map<string, { request: string; subjects: readonly TaskSubject[] }> | undefined;
  if (legacyPosts.length > 0) {
    const sources = new Map<string, string>();
    for (const candidate of allThreads) {
      if (candidate.home || candidate.loupist_id !== loupistId) continue;
      for (const msg of candidate.messages) {
        if (msg.role !== "assistant") continue;
        for (const receipt of msg.schedule_receipts ?? []) {
          if (isLearningHandoffQuestion(receipt)) sources.set(receipt.task_id, msg.id);
        }
      }
    }
    verifiedLearning = new Map();
    for (const { message, prompt, at } of legacyPosts) {
      const sourceMessageId = sources.get(message.id);
      if (!sourceMessageId) continue;
      try {
        const verified = await verifiedLearningHandoff(prompt, at, message.id, loupistId, sourceMessageId);
        if (verified) verifiedLearning.set(message.id, verified);
      } catch {
        // Keep safe omission for unverifiable legacy records.
      }
    }
  }
  const reports = new Map<string, ChatMessage>();
  for (const message of thread.messages) {
    if (!message.deep || !bridge?.chatArtifactRead) continue;
    const documents = message.artifact_refs?.filter(r => r.kind === "markdown");
    const ref = message.deep.primaryReportRef ?? (documents?.length === 1 ? documents[0] : undefined);
    if (!ref) continue;
    const view = await bridge.chatArtifactRead(loupistId, thread.id, ref.artifact_id, ref.revision);
    if (view.revision.digest !== ref.digest || view.revision.payload.kind !== "markdown") throw new Error(t("artifactContent.reportUnavailable"));
    reports.set(message.id, { id: message.id, role: "assistant", created_at: message.created_at, content: view.revision.payload.markdown,
      evidence_refs: view.evidence_refs, number_checks: view.revision.payload.number_checks });
  }
  return {
    reports,
    ...(assetNames ? { assetNames } : {}),
    ...(verifiedLearning?.size ? { verifiedLearning } : {}),
  };
}

/** Public text projection for delegated Bot openings (never exposes private working brief). */
export function publicBotHandoffOpeningText(message: ChatMessage): string {
  const note = message.handoff_note;
  if (message.role === "bot_handoff" && note) {
    const content = message.content.trim();
    const brief = note.brief?.trim();
    const publicFallback = note.question?.trim() || note.title?.trim();
    if (publicFallback && (!content || (brief && content === brief && publicFallback !== brief))) {
      return publicFallback;
    }
  }
  return message.content;
}

/** Public text projection for typed trigger deliveries when `message.content` is empty. */
export function triggerDeliveryStatusText(message: ChatMessage): string | null {
  const trigger = message.delivery?.trigger;
  if (!trigger) return null;
  const parts: string[] = [];
  if (trigger.reading) parts.push(`${i18n.t("briefings:schedule.check.fromYourCheck")}: ${localizeTriggerReading(trigger.reading)}`);
  if (trigger.state === "running") {
    parts.push(t("thread.trigger.running"));
  } else if (trigger.reason_code) {
    parts.push(t(`thread.trigger.reason.${trigger.reason_code}`, { defaultValue: trigger.reason ?? "" }));
  } else if (!trigger.explained && trigger.reason) {
    parts.push(i18n.t("briefings:schedule.check.noExplanation", { reason: trigger.reason }));
  }
  return parts.filter(Boolean).join("\n\n") || null;
}

/**
 * Shared public plain-text projection of any transcript message for Copy, Copy as Markdown,
 * whole-chat export, and Print. Mirrors every typed Bot post renderer so host English prose
 * is never leaked and empty successful deliveries keep a localized summary.
 */
export function publicMessageText(message: ChatMessage, context?: PublicExportContext): string {
  const verified = context?.verifiedLearning?.get(message.id);
  const handoffOptions: LearningHandoffProjectionOptions | undefined = context?.learningProjection
    ?? (verified || context?.assetNames
      ? {
        ...(verified ? { request: verified.request, subjects: verified.subjects } : {}),
        ...(context?.assetNames ? { assetNames: context.assetNames } : {}),
      }
      : undefined);
  const handoffText = learningHandoffPublicText(message, handoffOptions);
  if (handoffText !== null) return handoffText;
  if (message.vocabulary) {
    const record = message.vocabulary;
    const list = (localizedValue(
      { en: record.labels, ko: record.labelsKo },
      i18n.language,
      (labels) => labels.length === record.labels.length,
    ) ?? record.labels).join(", ");
    return t("vocabulary.message", { list });
  }
  if (message.link) {
    const link = message.link;
    const through = link.path.slice(0, -1).map((hop) => hop.name).join(", ");
    return t("link.message", { seed: link.seedName, far: link.farName, through });
  }
  if (message.alert) {
    const alert = message.alert;
    const name = context?.assetNames?.get(alert.asset_id) ?? alert.name;
    const body = t("redLine.message", {
      name,
      date: formatDate(alert.set_at_ms, { year: undefined, month: "short", day: "numeric" }),
      claim: alert.claim,
      value: alert.value,
      factDate: formatDay(alert.fact_date),
    });
    return `${t("botCards.lineCrossed")} · ${name}\n\n${body}`;
  }
  if (message.role === "bot_handoff") return publicBotHandoffOpeningText(message);
  if (message.role === "user" && message.handoff_action) return t("handoff.choseLink");
  const base = answerText(message);
  if (!base.trim() && message.delivery) {
    if (message.delivery.trigger) return triggerDeliveryStatusText(message) ?? "";
    if (message.delivery.status === "failed") return t("thread.couldNotFinish");
    const title = scheduledTaskTitle({ kind: message.delivery.task_kind, title: message.delivery.task_title });
    return t("thread.scheduleOrigin", { title, time: formatDateTime(message.delivery.finished_at_ms) });
  }
  return base;
}

/** A file name from the chat title: letters, digits and spaces only, at most 80 characters. */
export const exportFileName = (title: string) => (title.replace(/[^\p{L}\p{N} _-]+/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 80) || "chat");

/**
 * A Markdown transcript of one Chat (shell spec X9): a title line (chat, Loupist,
 * date), the AI-produced disclosure with the models used, each message with its
 * role and time, citations as footnotes with the source title and URL, and the
 * AI notice as the last line. The print view draws the notice itself, after
 * the footnotes the renderer gathers at the end (`notice: false`).
 */
export function chatMarkdown(
  thread: ChatThread,
  loupistName: string,
  nowMs = Date.now(),
  { notice = true, context }: { notice?: boolean; context?: PublicExportContext } = {},
) {
  const lines = [`# ${chatTitle(thread)}`, "", `${loupistName} · ${formatDate(nowMs)}`, ""];
  // AI-produced disclosure (W17.6): the third line names the models that wrote the answers.
  const models = [...new Set(thread.messages.flatMap((message) => message.role === "assistant" && message.execution_model?.name ? [message.execution_model.name] : []))];
  if (models.length) lines.push(t("chatExport.madeWithAi", { models: models.join(", ") }), "");
  const footnotes: string[] = [];
  for (const message of thread.messages) {
    const time = Date.parse(message.created_at);
    // A scheduled run's request is its task's, not the user's; the briefing's is the host's and is left out.
    const turn = message.role === "user" ? message.scheduled : undefined;
    const who = turn ? t("scheduledTurn.ran", { title: chatTitle({ title: turn.task_title, messages: [message] }) })
      : message.role === "bot_handoff" ? t("handoff.fromBot") : message.role === "user" ? t("chatExport.you") : loupistName;
    lines.push(`## ${who}${Number.isFinite(time) ? ` · ${formatDateTime(time)}` : ""}`, "");
    if (turn?.task_kind === "briefing") continue;
    lines.push(footnotedContent(message, footnotes, context), "");
    const report = context?.reports?.get(message.id);
    if (report) lines.push(footnotedContent(report, footnotes), "");
    if (message.role === "bot_handoff" && message.handoff_note?.userMessageInBot) {
      lines.push(t("handoff.youSaid"), "", ...message.handoff_note.userMessageInBot.split(/\r?\n/u).map(line => `> ${line}`), "");
    }
  }
  if (footnotes.length) lines.push("---", "", ...footnotes, "");
  if (notice) lines.push(`_${t("chatExport.notice")}_`, "");
  return lines.join("\n");
}

/**
 * One message's text with its figure checks and citations as numbered
 * footnotes, appended to `footnotes` and numbered after the ones already there.
 * Rewrites ONLY real parsed Markdown evidence links (from `evidenceLinks`),
 * leaving inline code, fenced code blocks, and escaped examples untouched.
 */
function footnotedContent(message: ChatMessage, footnotes: string[], context?: PublicExportContext) {
  const text = publicMessageText(message, context);
  const definitions: {start: number; end: number}[] = [];
  const links = evidenceLinks(text, definitions);
  if (!links.length && !definitions.length) return text.trim();

  const citationFootnotes = new Map<string, number>();
  const evidenceById = new Map((message.evidence_refs ?? []).map((item) => [item.id, item]));
  const parts: string[] = [];
  let cursor = 0;

  const occurrences = [...links.map((link, linkIndex) => ({ ...link, linkIndex })), ...definitions.map(d => ({ ...d, id: "", linkIndex: -1 }))].sort((a, b) => a.start - b.start);
  occurrences.forEach((link) => {
    const linkIndex = link.linkIndex;
    if (linkIndex < 0) { parts.push(text.slice(cursor, link.start)); cursor = link.end; return; }
    if (link.start < cursor || link.end > text.length) return;
    const raw = text.slice(link.start, link.end);
    const labelMatch = /^\[([^\]\n]+)\]/u.exec(raw);
    const label = labelMatch?.[1] ?? "";
    const evidence = evidenceById.get(link.id);
    const check = label ? checkFor(message.number_checks, linkIndex, link.id, label) : undefined;
    if (check) {
      parts.push(text.slice(cursor, link.start));
      const number = footnotes.length + 1;
      footnotes.push(`[^${number}]: ${exportFootnote(check, evidence, message.evidence_refs ?? [])}`);
      parts.push(`${label}[^${number}]`);
      cursor = link.end;
      return;
    }
    parts.push(text.slice(cursor, link.start));
    let number = citationFootnotes.get(link.id);
    if (number === undefined) {
      number = footnotes.length + 1;
      citationFootnotes.set(link.id, number);
      footnotes.push(`[^${number}]: ${evidence?.title ?? t("artifactContent.sourceUnavailable")}${evidence?.url ? ` — ${evidence.url}` : ""}`);
    }
    parts.push(`${/^\d+$/u.test(label) ? "" : label}[^${number}]`);
    cursor = link.end;
  });
  parts.push(text.slice(cursor));
  return parts.join("").trim();
}

/**
 * One answer as Markdown (Copy as Markdown): its text with figure checks and
 * citations as numbered footnotes carrying each Source's title and URL, and the
 * AI notice last, as in the Chat export.
 */
export function reportMarkdown(message: ChatMessage) {
  const footnotes: string[] = [];
  const text = footnotedContent(message, footnotes);
  return footnotes.length ? [text, "", "---", "", ...footnotes].join("\n") : text;
}

export function answerMarkdown(message: ChatMessage, context?: PublicExportContext) {
  const footnotes: string[] = [];
  const lines = [footnotedContent(message, footnotes, context), ""];
  if (footnotes.length) lines.push("---", "", ...footnotes, "");
  lines.push(`_${t("chatExport.notice")}_`, "");
  return lines.join("\n");
}

const significantDigits = (text: string) => text.replace(/^-/u, "").replace(/e.*$/iu, "").replace(".", "").replace(/^0+/u, "").length;

/**
 * A dataset cell as text. A fraction that a provider stored as a 32-bit float
 * and that reached us widened (225.3000030517578) prints as the shortest
 * decimal that 32-bit value stands for (225.3). Every other value, including
 * every integer and any number of 9 or fewer significant digits, prints exactly.
 */
export function datasetCellText(value: unknown): string {
  if (value == null) return "";
  const text = String(value);
  if (typeof value !== "number" || Number.isInteger(value) || !Number.isFinite(value) || Math.fround(value) !== value || significantDigits(text) <= 9) return text;
  for (let digits = 1; digits <= 9; digits += 1) {
    const shorter = Number(value.toPrecision(digits));
    if (Math.fround(shorter) === value) return String(shorter);
  }
  return text;
}

/** Comma-separated rows with a header line; cells with commas, quotes or line breaks are quoted. */
export function datasetCsv(columns: readonly { label: string }[], rows: readonly unknown[][]) {
  const cell = (value: unknown) => {
    const text = datasetCellText(value);
    return /[",\n\r]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  return [columns.map((column) => column.label), ...rows].map((row) => row.map(cell).join(",")).join("\r\n");
}

export const utf8Bytes = (text: string) => Array.from(new TextEncoder().encode(text));
