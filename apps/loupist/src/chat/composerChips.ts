import i18n from "@/i18n";
import type { KnowledgePin } from "../contracts/knowledge";
import type { ChatArtifactRef } from "../contracts/chat";
import type { HistoricalSelection } from "../contracts/generated";
import { bundledSkillById, skillPresentation } from "../lib/agentSkills";
import { serializeInlineReferences, validInlineReferences, type ComposerInlineReference } from "./composerInlineReferences";
import {
  hasExplicitSkillMention,
  knownComposerMentions,
  preserveIndentedCodeBeforeTrim,
  protectedRangeContexts,
  rustTrim,
  serializeProtectedInContext,
  wrapMentionSafeFilePath,
  type ProtectedRangeContext,
} from "./composerMentions";

import type { ComposerChip } from "../contracts/workspace";
export type { ComposerChip } from "../contracts/workspace";

const t = i18n.getFixedT(null, "chat");

export const composerChipInlineText = (chip: ComposerChip) => chip.kind === "quote"
  ? `“${chip.text ?? chip.label}”` : `@${chip.label}`;

const inlineChipSubmission = (chip: ComposerChip, context?: ProtectedRangeContext) => {
  if (chip.kind === "connection") return serializeProtectedInContext("connection", `@${chip.id}`, context);
  if (chip.kind === "file") return serializeProtectedInContext("file", chip.id, context);
  if (chip.kind === "quote") return serializeProtectedInContext("quote", chip.text ?? chip.label, context);
  return `$${chip.id}`;
};

const QUOTE_LABEL_CHARS = 40;
/** Quotes longer than this are cut so one selection cannot crowd out the question. */
export const MAX_QUOTE_CHARS = 2_000;

/** A quote chip from text selected in an answer (or a reader), keyed by its source and text. */
export function quoteChip(sourceId: string, selected: string): ComposerChip {
  const text = selected.replace(/\s+/gu, " ").trim().slice(0, MAX_QUOTE_CHARS);
  const short = text.length > QUOTE_LABEL_CHARS ? `${text.slice(0, QUOTE_LABEL_CHARS).trimEnd()}…` : text;
  return { key: `quote:${sourceId}:${text}`, kind: "quote", id: sourceId, label: `“${short}”`, text };
}

export type ContextOption = {
  id: string;
  group: "Files" | "Lens" | "World" | "Sources" | "Research" | "Documents" | "Connections";
  label: string;
  detail: string;
  pin?: KnowledgePin;
  path?: string;
  artifact?: ChatArtifactRef;
  connectionId?: string;
};

/** Context groups are stable internal identifiers; only their display labels are localized. */
export const contextGroupLabel = (group: ContextOption["group"]): string => ({
  Files: t("searchComposerContext.files"),
  Sources: t("searchComposerContext.sources"),
  Research: t("searchComposerContext.research"),
  Documents: t("searchComposerContext.documents"),
  Connections: t("searchComposerContext.connections"),
  World: "World",
  Lens: "Lens",
})[group];

export const rankText = (query: string, fields: readonly string[]) => {
  const needle = query.trim().toLowerCase();
  if (!needle) return 1;
  const values = fields.map((field) => field.toLowerCase());
  if (values.some((value) => value.startsWith(needle))) return 4;
  if (values.some((value) => value.split(/[\s._:/-]+/u).some((word) => word.startsWith(needle)))) return 3;
  if (values.some((value) => value.includes(needle))) return 2;
  return 0;
};

/** Turn display chips into the tokens and paths the existing Chat contract already accepts. */
export const composeSubmission = (prompt: string, chips: readonly ComposerChip[] = [], references: readonly ComposerInlineReference[] = []) => {
  const inline = validInlineReferences(prompt, references);
  const inlineKeys = new Set(inline.map(reference => reference.key));
  const byKey = new Map(chips.map(chip => [`chip:${chip.key}`, chip]));
  const contexts = inline.length ? protectedRangeContexts(prompt, inline) : undefined;
  const rawBody = serializeInlineReferences(prompt, inline, (key, reference) => {
    const context = reference ? contexts?.get(reference.start) : undefined;
    const chip = byKey.get(key);
    if (chip) return inlineChipSubmission(chip, context);
    const matched = reference ?? inline.find(item => item.key === key);
    if (!matched) return undefined;
    // Knowledge/artifact ownership travels in typed fields; prose uses the human label.
    if (matched.text.startsWith("⟦") && matched.text.endsWith("⟧")) {
      return serializeProtectedInContext("label", matched.text.slice(1, -1), context);
    }
    if (matched.text.startsWith("“") && matched.text.endsWith("”")) {
      return serializeProtectedInContext("quote", matched.text.slice(1, -1), context);
    }
    return undefined;
  });
  const body = rustTrim(preserveIndentedCodeBeforeTrim(rawBody));
  const prefixes: string[] = [];
  const quotes: string[] = [];
  for (const chip of chips) {
    if (inlineKeys.has(`chip:${chip.key}`)) continue;
    if (chip.kind === "quote") {
      if (chip.text) quotes.push(chip.text.split("\n").map((line) => `> ${line}`).join("\n"));
    } else if (chip.kind === "skill") {
      if (!hasExplicitSkillMention(body, chip.id)) prefixes.push(`$${chip.id}`);
    } else if (chip.kind === "connection") {
      const token = `@${chip.id}`;
      if (!body.includes(token)) prefixes.push(token);
    } else if (chip.id && !body.includes(chip.id)) {
      prefixes.push(t("composerChips.filePrompt", { id: wrapMentionSafeFilePath(chip.id) }));
    }
  }
  const asked = body || (quotes.length ? t("composerChips.explainQuote") : "");
  return [...quotes, prefixes.join(" "), asked].filter(Boolean).join("\n\n");
};

export type TranscriptSkillOption = { id: string; name: string; source?: string };

/** Localize a bundled skill reactively in the current UI language. */
function bundledSkillLabel(id: string): string | undefined {
  if (id === "deep-research") return i18n.t("chat:deep.name");
  const bundled = bundledSkillById(id);
  if (!bundled) return undefined;
  return skillPresentation(bundled).name;
}

export const mentionLabel = (
  token: string,
  skills: ReadonlyArray<TranscriptSkillOption>,
  plugins: ReadonlyArray<{ id: string; name: string }>,
  historicalSelections?: readonly HistoricalSelection[],
): string | undefined => {
  if (token.startsWith("$")) {
    const id = token.slice(1);
    // 1. Historical selection provenance takes precedence for retired/disabled or shadowed entries.
    const hist = historicalSelections?.find((item) => (item.kind === "bundled_skill" || item.kind === "custom_skill") && item.id === id);
    if (hist) {
      if (hist.kind === "bundled_skill") return bundledSkillLabel(id) ?? hist.name;
      const activeCustom = skills.find((skill) => skill.id === id && skill.source !== "bundled");
      return activeCustom?.name ?? hist.name;
    }
    // 2. Active catalog entry (respecting custom skills that shadow a bundled ID).
    const active = skills.find((skill) => skill.id === id);
    if (active) {
      if (active.source && active.source !== "bundled") return active.name;
      return bundledSkillLabel(id) ?? active.name;
    }
    // 3. Legacy fallback when catalog is still loading or bundled skill was later disabled.
    return bundledSkillLabel(id);
  }
  if (token.startsWith("@")) {
    const id = token.slice(1);
    const active = plugins.find((plugin) => plugin.id === id);
    if (active) return active.name;
    const hist = historicalSelections?.find((item) => item.kind === "connector" && item.id === id);
    return hist?.name;
  }
  return undefined;
};

/** Build the set of recognized `$skill` / `@connector` tokens for a historical user message. */
export function knownTranscriptMentions(
  skills: ReadonlyArray<TranscriptSkillOption>,
  plugins: ReadonlyArray<{ id: string; name: string }>,
  historicalSelections?: readonly HistoricalSelection[],
): Set<string> {
  const known = new Set(knownComposerMentions(skills, plugins));
  for (const item of historicalSelections ?? []) {
    if (item.kind === "connector") known.add(`@${item.id}`);
    else known.add(`$${item.id}`);
  }
  // Legacy messages before `historical_selections` still recognize bundled skill prefixes while catalog loads or after disable.
  known.add("$deep-research");
  return known;
}

/** One-line display label for a user turn in history surfaces (e.g. ActivitySheet Earlier answers). */
export function displayUserRequest(
  content: string,
  skills: ReadonlyArray<TranscriptSkillOption> = [],
  plugins: ReadonlyArray<{ id: string; name: string }> = [],
  historicalSelections?: readonly HistoricalSelection[],
): string {
  const known = knownTranscriptMentions(skills, plugins, historicalSelections);
  const split = content.indexOf("\n\n");
  const prefix = split < 0 ? content : content.slice(0, split);
  const tokens = prefix.trim().split(/\s+/u).filter(Boolean);
  const hasPrefixTools = tokens.length > 0 && !prefix.includes("\n") && tokens.every((token) => known.has(token));
  const body = hasPrefixTools ? (split < 0 ? "" : content.slice(split + 2)) : content;
  const cleanedBody = body.replace(/\s+/gu, " ").trim();
  if (cleanedBody) {
    return cleanedBody.replace(/([$@][A-Za-z0-9._:-]+)/gu, (token) =>
      known.has(token) ? mentionLabel(token, skills, plugins, historicalSelections) ?? token : token,
    );
  }
  if (hasPrefixTools) {
    return tokens.map((token) => mentionLabel(token, skills, plugins, historicalSelections) ?? token).join(" · ");
  }
  return content.replace(/\s+/gu, " ").trim();
}
