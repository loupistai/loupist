import i18n from "@/i18n";
import { formatDate, formatNumber, formatTime } from "@/i18n/format";
import { displayWidth } from "@/i18n/localized";
import type { ChatThread, LensKind, PageView } from "../../types";
import type { IdeaStatus } from "../../contracts/lens";
import type { MemoryUsage, Principle } from "../../contracts/knowledge";
import { chatTitle } from "../../app/chatTitle";
import { requestTitle } from "../../lib/requestTitle";
import { defaultSectionHeading, displaySectionHeading } from "../../knowledge/hostDefaults";
import { changedSectionCount } from "./sectionState";
import { groupOf } from "./lensGroups";

const t = i18n.getFixedT(null, "knowledge");
export const day = (ms: number) => formatDate(ms, { year: undefined, month: "short", day: "numeric" });

/** One thing the Lens holds: a principle or a page. */
export type LensItem = {
  kind: LensKind;
  id: string;
  revisionId: string;
  title: string;
  summary: string;
  updatedAtMs?: number;
  paused: boolean;
  archived: boolean;
  learned?: boolean;
  principle?: Principle;
};

/** What a row learns from reading its page. Headings stay as the page wrote them and are translated when drawn. */
export type PageFacts = { headings: readonly { key: string; heading: string }[]; changed: number; ideaStatus?: IdeaStatus };

export function pageFacts(page: PageView): PageFacts {
  if (page.body.kind === "principle") return { headings: [], changed: 0 };
  return {
    headings: page.body.sections.map(section => ({ key: section.key, heading: section.heading })),
    changed: changedSectionCount(page.body.sections),
    ideaStatus: page.body.kind === "idea" ? page.body.idea.status : undefined,
  };
}

/** Default headings in the interface language; a heading someone wrote stays as written. */
function sectionLabels(facts: PageFacts): string[] {
  return facts.headings.flatMap(section => {
    const label = displaySectionHeading(section.key, section.heading).trim() || defaultSectionHeading(section.key) || "";
    return label ? [label] : [];
  });
}

/** A date stamp the agent put before a summary ("2026-10-24: "). The row has its own date. */
const DATE_STAMP = /^[([]?\d{4}-\d{2}-\d{2}[)\]]?\s*[:：.—–-]?\s*/u;
const NUMBER_INSIDE = /[\p{Nd}.,:/%-]/u;
/** The room of a row's line, in Latin characters (`displayWidth`). */
export const ROW_LINE_WIDTH = 96;

/**
 * One line of what an item holds, from text the agent or the user wrote: whole leading
 * sentences while they fit, otherwise the first sentence shortened at a word. A cut never
 * falls inside a number or a grapheme.
 */
export function rowLine(text: string, width = ROW_LINE_WIDTH): string {
  const clean = text.replace(/\s+/gu, " ").trim().replace(DATE_STAMP, "");
  if (displayWidth(clean) <= width) return clean;
  let line = "";
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(clean)) {
    if (displayWidth((line + segment).trimEnd()) > width) break;
    line += segment;
  }
  if (line.trim()) return line.trim();
  const graphemes = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(clean)].map(part => part.segment);
  let end = 0;
  for (let used = 0; end < graphemes.length && used + displayWidth(graphemes[end]!) <= width - 1; end++) used += displayWidth(graphemes[end]!);
  const insideNumber = (at: number) => at > 0 && at < graphemes.length && NUMBER_INSIDE.test(graphemes[at - 1]!) && NUMBER_INSIDE.test(graphemes[at]!)
    && (/\p{Nd}/u.test(graphemes[at - 1]!) || /\p{Nd}/u.test(graphemes[at]!));
  // A word boundary in the last third of the line; a text without spaces is cut between graphemes.
  let cut = end;
  for (let at = end; at > end * 2 / 3; at--) if (graphemes[at] === " ") { cut = at; break; }
  while (cut > 0 && insideNumber(cut)) cut--;
  return `${graphemes.slice(0, cut).join("").trimEnd()}…`;
}

/** The row's line of what the item holds; undefined while a page without a summary is still being read. */
export function holdsLine(item: LensItem, facts: PageFacts | undefined): string | undefined {
  if (item.principle) {
    const text = item.title !== item.principle.statement ? item.principle.statement : item.principle.why;
    return text ? rowLine(text) : undefined;
  }
  if (item.summary.trim()) return rowLine(item.summary);
  if (!facts) return undefined;
  const labels = sectionLabels(facts);
  if (!labels.length) return t("lensPage.row.nothingWritten");
  const shown = labels.slice(0, 3).join(" · ");
  return labels.length > 3 ? t("lensPage.row.moreSections", { headings: shown, formattedCount: formatNumber(labels.length - 3) }) : shown;
}

export type ItemState = { id: "paused" | "review" | "unconsulted" | "idea"; label: string };

/** The states a row and the reader say in words, most important first. */
export function itemStates(item: LensItem, usage: MemoryUsage | undefined, facts: PageFacts | undefined): ItemState[] {
  const states: ItemState[] = [];
  if (item.paused) states.push({ id: "paused", label: t("lensPage.state.paused") });
  if (facts?.changed) states.push({ id: "review", label: t("lensPage.state.review") });
  if (facts?.ideaStatus) states.push({ id: "idea", label: t(`pageReader.ideaStatus.${facts.ideaStatus}`) });
  if (!item.paused && !usage?.usedCount && groupOf(item.kind)?.meantForAnswers) states.push({ id: "unconsulted", label: t("lensPage.state.unconsulted") });
  return states;
}

/** "Taught Oct 25" for a principle, "Changed Oct 24" for a page. */
export function dateLine(item: LensItem): string {
  if (item.principle) return t("lensPage.row.taught", { date: day(item.principle.createdAtMs) });
  return item.updatedAtMs ? t("lensPage.row.changed", { date: day(item.updatedAtMs) }) : "";
}

export const kindName = (kind: LensKind) => t(`lensPage.groups.${groupOf(kind)?.id ?? kind}.kind`);

/** What a screen reader hears for a row: title, kind, states, date. */
export function rowName(item: LensItem, usage: MemoryUsage | undefined, facts: PageFacts | undefined): string {
  return [item.title, kindName(item.kind), ...itemStates(item, usage, facts).map(state => state.label), dateLine(item)].filter(Boolean).join(", ");
}

export type SortOrder = "recent" | "name";

export function sortItems(items: readonly LensItem[], order: SortOrder, language = i18n.language): LensItem[] {
  const collator = new Intl.Collator(language === "en-XA" ? "en" : language, { numeric: true, sensitivity: "base" });
  return [...items].sort((a, b) => order === "name" ? collator.compare(a.title, b.title)
    : (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0) || collator.compare(a.title, b.title));
}

/**
 * A conversation's name: its title; with none, its first request as the host would title
 * it; with neither, its date.
 */
export function conversationName(thread: ChatThread, atMs: number): string {
  if (thread.home || thread.title.trim()) return chatTitle(thread);
  const request = thread.messages.find(message => message.role === "user" && !message.steer);
  const file = request?.attachments?.[0];
  const named = request ? requestTitle(file && !request.content ? file.filename : request.content) : "";
  return named || t("lensPage.usage.conversationOn", { date: day(atMs) });
}

export type ConversationLink = { chatId: string; name: string; when: string };

/** The conversations that consulted an item, newest first. Two with one name also say the time. */
export function conversationLinks(usage: MemoryUsage | undefined, threads: readonly ChatThread[]): ConversationLink[] {
  const rows = (usage?.usedIn ?? []).flatMap(entry => {
    const thread = threads.find(item => item.id === entry.chatId);
    return thread ? [{ chatId: entry.chatId, atMs: entry.atMs, name: conversationName(thread, entry.atMs) }] : [];
  });
  return rows.map(row => ({ chatId: row.chatId, name: row.name,
    when: rows.filter(other => other.name === row.name).length > 1 ? `${day(row.atMs)} ${formatTime(row.atMs)}` : day(row.atMs) }));
}

/** The item as Markdown, for "Copy as Markdown". */
export function itemMarkdown(item: LensItem, page: PageView | undefined): string {
  if (item.principle) {
    const { title, statement, why, example } = item.principle;
    return [title && title !== statement && `# ${title}`, statement, why && `## ${t("memoryPage.reader.why")}\n\n${why}`, example && `## ${t("memoryPage.reader.example")}\n\n${example}`].filter(Boolean).join("\n\n");
  }
  if (!page || page.body.kind === "principle") return `# ${item.title}${item.summary ? `\n\n${item.summary}` : ""}`;
  return [`# ${page.title}`, page.body.summary, ...page.body.sections.map(section => {
    const heading = displaySectionHeading(section.key, section.heading).trim();
    return heading ? `## ${heading}\n\n${section.markdown}` : section.markdown;
  })].filter(Boolean).join("\n\n");
}
