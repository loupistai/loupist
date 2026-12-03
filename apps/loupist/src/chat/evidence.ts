import { coverageLabel, timePointValue } from "../knowledge/presentation";
import i18n from "@/i18n";
import { formatDate } from "@/i18n/format";
import type { ChatEvidenceRef } from "../types";
import { parseCredentialFreeHttpUrl } from "../lib/credentialFreeUrl";
import { displayHost } from "../lib/displayHost";
import { connectionText } from "../lib/connectionCopy";
import type { MarketplaceEntry } from "../marketplace/types";
import { providerName } from "../lib/marketProviderName";
import { operationName } from "./numberText";
import { knownActivityLabel, readNounFor } from "./progressLabels";

const t = i18n.getFixedT(null, "chat");

/** Host tool name, without a connection prefix (`server__web_fetch`). */
const toolLeaf = (tool: string) => tool.split("__").at(-1) ?? tool;

/**
 * A page the host read from the web. `web_fetch` and other `web_*` page tools count;
 * search previews, finance, files and quote baskets do not, even with a source address.
 * The address is host metadata (`url` only). A title that looks like a link is not one.
 * The tool name is the only check, so a quote excerpt is never parsed on this path.
 */
const isWebsitePage = (evidence: ChatEvidenceRef) => {
  if (evidence.kind !== "original") return false;
  const tool = toolLeaf(evidence.tool_name);
  return tool === "web_fetch" || (tool.startsWith("web_") && tool !== "web_search");
};

/** Favicon and original page for a retrieved website. Other tools keep their own reader. */
export function webEvidenceUrl(evidence: ChatEvidenceRef): string | null {
  if (!isWebsitePage(evidence) || !evidence.url) return null;
  return parseCredentialFreeHttpUrl(evidence.url)?.href ?? null;
}

/**
 * Page a citation opens first: a website the host read, or an original whose text was not
 * retained (a host post's source), where the reader would only say so.
 */
export function citationPageUrl(evidence: ChatEvidenceRef): string | null {
  const notRetained = evidence.kind === "original" && !evidence.excerpt && evidence.url;
  return webEvidenceUrl(evidence) ?? (notRetained ? parseCredentialFreeHttpUrl(evidence.url!)?.href ?? null : null);
}

const isDatasetRead = (evidence: ChatEvidenceRef) => evidence.tool_name === "dataset_query" || evidence.tool_name === "dataset_describe";

/** Execution output belongs to the work trace, even when an answer cites it. */
const isExecutionEvidence = (evidence: ChatEvidenceRef) => evidence.kind === "derived" || isDatasetRead(evidence);

const MEMORY_RECEIPT_TOOLS = new Set(["world_search", "world_read", "lens_search", "lens_read", "conversation_memory"]);

/** A Memory tool receipt is not an external citation. */
const isMemoryReceipt = (evidence: ChatEvidenceRef) =>
  evidence.kind === "saved_context" && MEMORY_RECEIPT_TOOLS.has(evidence.tool_name);

/** Numbered citations are retrieved originals, not search previews or work receipts. */
export const isCitationSource = (evidence: ChatEvidenceRef) =>
  evidence.kind !== "discovery" && !isExecutionEvidence(evidence) && !isMemoryReceipt(evidence);

/** One row per cited subject, in evidence order, excluding Memory receipts and execution output. */
export function citationSources(evidence: readonly ChatEvidenceRef[]): ChatEvidenceRef[] {
  const seen = new Set<string>();
  return evidence.filter((item) => {
    if (!isCitationSource(item)) return false;
    const key = evidenceSubjectKey(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Source number shared by the answer citation and its inline sources list. */
export function citationNumber(evidence: ChatEvidenceRef, evidenceRefs: readonly ChatEvidenceRef[]): number | null {
  if (!isCitationSource(evidence)) return null;
  const index = citationSources(evidenceRefs).findIndex((item) => evidenceSubjectKey(item) === evidenceSubjectKey(evidence));
  return index < 0 ? null : index + 1;
}

export function citationLabel(evidence: ChatEvidenceRef, evidenceRefs: readonly ChatEvidenceRef[], memoryTitle?: string): string {
  const title = evidenceTitle(evidence);
  const number = citationNumber(evidence, evidenceRefs);
  if (number !== null) return t("evidence.numberedSource", { number: number, title: title });
  if (memoryTitle) return t("evidence.memoryLabel", { memoryTitle: memoryTitle });
  return t("evidence.resultLabel", { title: title });
}

export function executionEvidenceType(evidence: ChatEvidenceRef): "dataset" | "artifact" | "tool" {
  if (["dataset_query", "dataset_describe", "dataset_import", "chart_query"].includes(evidence.tool_name)) return "dataset";
  if (["artifact_read", "artifact_list"].includes(evidence.tool_name)) return "artifact";
  return "tool";
}

/**
 * Material the user pasted into a Chat: captured in this reply, or read back
 * from a user-provided Source. Rust marks both; a stated link is not checked.
 */
export const isUserProvided = (evidence: ChatEvidenceRef) => evidence.kind === "user_provided" || evidence.user_provided === true;

/** A URL fallback is a locator, not a document title. Keep its filename readable. */
export function evidenceTitle(evidence: ChatEvidenceRef): string {
  const host = evidence.url && parseCredentialFreeHttpUrl(evidence.url)?.hostname;
  if (host === "unblock.federalregister.gov" || (["federalregister.gov", "www.federalregister.gov"].includes(host || "") && /^Federal Register :: Request Access$/iu.test(evidence.title.trim()))) {
    return t("evidence.federalRegisterAccess");
  }
  // A capture has no title of its own until it is saved; it is the text the user pasted.
  if (evidence.kind === "user_provided" && evidence.title === evidence.tool_name.replaceAll("_", " ")) return t("evidence.pastedText");
  const memoryTitles: Record<string, string> = { world_read: t("workspaceEvidence.kind.world"), world_search: t("evidence.worldSearch"), lens_read: t("workspaceEvidence.kind.lens"), lens_search: t("evidence.lensSearch") };
  if (evidence.title === evidence.tool_name.replaceAll("_", " ") && memoryTitles[evidence.tool_name]) return memoryTitles[evidence.tool_name];
  // A calculation's reader title is the host's operation name; show it in plain words ("Reverse DCF grid" is jargon).
  if (evidence.tool_name === "calculate") {
    const name = operationName(evidence.calc_operation);
    if (name) return name;
  }
  const tool = toolLeaf(evidence.tool_name);
  if (isExecutionEvidence(evidence) && [tool, tool.replaceAll("_", " ")].includes(evidence.title)) {
    const label = readNounFor(tool) ?? knownActivityLabel(tool, "done");
    if (label) return label;
  }
  const url = parseCredentialFreeHttpUrl(evidence.title);
  if (!url) return evidence.title;
  const filename = url.pathname.split("/").filter(Boolean).at(-1);
  if (!filename) return url.hostname;
  try { return decodeURIComponent(filename); } catch { return filename; }
}

/** A comparison names the retained document, with a host as the fallback. */
export function comparisonSourceTitle(evidence: ChatEvidenceRef): string {
  const title = evidenceTitle(evidence).trim();
  // Saved evidence can still carry the original English store title "Map".
  const storeNames = ["Map", "World", "Lens", "Memory", "Sources", t("evidence.map"), t("evidence.lens"), t("evidence.memory"), t("workspaceEvidence.kind.savedSource")];
  const storeOnly = evidence.kind === "saved_context" && storeNames.includes(title);
  return (!storeOnly && title) || displayHost(evidence.url) || t("workspaceEvidence.kind.source");
}

/** Byte offsets come from the host's exact passage selector, never model prose. */
export function evidenceExcerptParts(evidence: ChatEvidenceRef) {
  return byteMatchParts(evidence.excerpt, evidence.excerpt_match);
}

export function byteMatchParts(text: string, match: ChatEvidenceRef["excerpt_match"]) {
  if (!match || !Number.isSafeInteger(match.start) || !Number.isSafeInteger(match.end) || match.start < 0 || match.end <= match.start) return null;
  const bytes = new TextEncoder().encode(text);
  if (match.end > bytes.length) return null;
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    return {
      before: decoder.decode(bytes.slice(0, match.start)),
      match: decoder.decode(bytes.slice(match.start, match.end)),
      after: decoder.decode(bytes.slice(match.end)),
    };
  } catch { return null; }
}

const extractionWarnings = new Set([
  "navigation_heavy", "very_short", "decoding_replaced", "javascript_required", "official_fallback",
  "undated_result", "usage_metadata_unavailable", "provider_fallback",
] as const);

export function evidenceWarning(tool: string, warning: string): string {
  for (const code of extractionWarnings) if (code === warning) return t(`evidence.warnings.${code}`);
  // Other connectors also deliver prose warnings, such as missing rows in a financial report.
  if (toolLeaf(tool).startsWith("web_") || /^[a-z0-9_-]+$/iu.test(warning)) return t("evidence.warnings.unknown");
  return warning;
}

/** Keep passage coverage useful without exposing storage offsets. */
export const evidenceCoverage = (coverage: string) => /^(?:Host-selected literal passage; )?UTF-8 bytes /.test(coverage)
  ? t("evidence.selectedPassageFromTheRetrievedDocument") : coverageLabel(coverage);

const kinds = (): Record<ChatEvidenceRef["kind"], { label: string; description: string }> => ({
  original: { label: t("evidence.retrievedSource"), description: t("evidence.contentReturnedByTheSourceWhenThisAnswerWas") },
  discovery: { label: t("evidence.searchResult"), description: t("evidence.aSearchPreviewTheFullSourceWasNotRead") },
  derived: { label: t("evidence.calculatedResult"), description: t("evidence.outputProducedFromOtherDataCheckItsInputsAnd") },
  local_file: { label: t("evidence.workspaceFile"), description: t("evidence.aSavedCopyOfLocalFileContentReadDuring") },
  user_provided: { label: t("evidence.userProvided"), description: t("evidence.userProvidedDescription") },
  saved_context: { label: t("evidence.savedResearch"), description: t("evidence.researchThisLoupistAlreadyHadRetrievedForThisReply") },
});

/** One row per real subject, not per evidence id. */
function evidenceSubjectKey(evidence: ChatEvidenceRef) {
  const url = evidence.url ? parseCredentialFreeHttpUrl(evidence.url)?.href : undefined;
  if (url) return `url:${url}:${evidence.title}`;
  if (evidence.dataset_ref) return `dataset:${evidence.dataset_ref.dataset_id}:${evidence.dataset_ref.digest}`;
  if (evidence.kind === "saved_context" || evidence.kind === "local_file") return `${evidence.kind}:${evidence.tool_name}:${evidence.title}`;
  return `id:${evidence.id}`;
}

const isMarketDataRead = (tool: string) => tool === "asset_page_read" || /^mcp__openbb__/u.test(tool) || tool === "krx_daily_quote";

// Native reads record the catalog entry ID. Market-platform reads record the upstream provider ID.
const bundledConnections = Object.values(import.meta.glob<Pick<MarketplaceEntry, "id" | "name" | "runtime">>(
  "../../marketplace/plugins/*/connectors/*.json", { eager: true, import: "default" },
));
const connectionNames = new Map(bundledConnections.map(entry => [entry.id, entry.name]));
for (const { name, runtime } of bundledConnections) {
  for (const provider of runtime.provider_ids) {
    // A dedicated connector takes precedence over a platform listing several providers.
    if (runtime.provider_ids.length === 1 || !connectionNames.has(provider)) connectionNames.set(provider, name);
  }
}

function directSourceIdentityLabel(evidence: ChatEvidenceRef) {
  // Before the Map: a number checked against pasted text names who handed it over.
  if (isUserProvided(evidence)) return t("evidence.userProvided");
  if (evidence.tool_name.startsWith("world_")) return t("evidence.map");
  if (evidence.tool_name.startsWith("lens")) return t("evidence.lens");
  if (evidence.kind === "local_file") return t("evidence.files");
  // A dataset read of a result fetched in this reply carries that read's provider (Rust sets it).
  const fetchedThisReply = isDatasetRead(evidence) && Boolean(evidence.provider);
  if (evidence.kind === "saved_context" && !fetchedThisReply) return t("evidence.memory");
  const connection = evidence.provider && connectionNames.get(evidence.provider);
  if (connection) return connectionText(connection);
  const host = displayHost(evidence.url);
  if (host) return host;
  // A provider by name; a runtime id nobody named falls through to what the read is.
  const provider = providerName(evidence.provider);
  if (provider) return provider;
  // A host market-data read (an asset page, a bundled market-data tool) is not the web.
  if (isMarketDataRead(evidence.tool_name)) return t("evidence.marketData");
  if (evidence.tool_name.startsWith("web") || evidence.kind === "original" || evidence.kind === "discovery") return t("evidence.web");
  return evidencePresentation(evidence).label;
}

function provenanceDay(value?: string | null) {
  const date = value ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(date)) return undefined;
  return formatDate(date, /^\d{4}-\d{2}-\d{2}$/u.test(value ?? "") ? { timeZone: "UTC" } : {});
}

function memoryPublisher(evidence: ChatEvidenceRef) {
  const publisher = evidence.memory_origin?.publisher;
  const connection = publisher && connectionNames.get(publisher);
  return connection ? connectionText(connection) : providerName(publisher);
}

/** What the evidence originally came from, with local retention on its own line. */
export function evidenceProvenance(evidence: ChatEvidenceRef, directName?: string) {
  const origin = evidence.memory_origin;
  const attribution = origin ? memoryPublisher(evidence) : directName ?? directSourceIdentityLabel(evidence);
  const name = attribution ?? comparisonSourceTitle(evidence);
  const kind = origin ? origin.publication?.kind : "published";
  const time = origin?.publication?.time;
  const date = origin
    ? time?.value && time.precision !== "unknown" ? timePointValue({ ...time, value: time.value }) : undefined
    : provenanceDay(evidence.published_at);
  const publication = kind && date ? {
    kind, date, label: kind === "updated" ? t("evidence.provenance.updated", { date }) : t("numberChip.published", { date }),
  } : undefined;
  const fetched = origin ? undefined : provenanceDay(evidence.retrieved_at);
  const fetchLabel = fetched ? t("evidence.provenance.fetched", { date: fetched }) : undefined;
  const saved = provenanceDay(origin?.saved_at);
  const routeLabel = origin ? t(`evidence.provenance.route.${origin.route}`) : undefined;
  const route = [routeLabel, saved ? t("evidence.provenance.saved", { date: saved }) : undefined].filter(Boolean).join(" · ");
  const rawSourceDate = origin ? (publication ? time?.value : undefined) : evidence.published_at ?? evidence.retrieved_at;
  return { name, attribution, publication, fetched, fetchLabel, route,
    dateLabel: origin ? publication?.label : publication?.date ?? fetchLabel,
    sourceDay: rawSourceDate?.slice(0, 10) ?? "" };
}

export function sourceIdentityLabel(evidence: ChatEvidenceRef) {
  return evidence.memory_origin ? memoryPublisher(evidence) ?? comparisonSourceTitle(evidence) : directSourceIdentityLabel(evidence);
}

export function evidencePresentation(evidence: ChatEvidenceRef) {
  if (evidence.user_provided) return kinds().user_provided;
  if (evidence.tool_name === "dataset_import") return { label: t("evidence.localDataset"), description: t("evidence.dataImportedFromAWorkspaceFileItsContentsHave") };
  if (evidence.tool_name === "dataset_query") return { label: t("evidence.selectedData"), description: t("evidence.rowsOrValuesSelectedFromASavedDatasetFor") };
  if (evidence.tool_name === "dataset_describe") return { label: t("evidence.datasetSummary"), description: t("evidence.structureAndCoverageOfASavedDatasetInspectedFor") };
  if (evidence.kind === "derived") return {
    label: executionEvidenceType(evidence) === "artifact" ? t("evidence.documentData") : executionEvidenceType(evidence) === "dataset" ? t("evidence.datasetResult") : t("evidence.toolResult"),
    description: t("evidence.aSavedAnalysisResultThisIsNotAnOriginal"),
  };
  const labels = kinds();
  return Object.hasOwn(labels, evidence.kind) ? labels[evidence.kind] : { label: i18n.t("knowledge:presentation.unspecified"), description: "" };
}
