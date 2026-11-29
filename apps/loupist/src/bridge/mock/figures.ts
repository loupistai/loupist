import type { EntityFigures, EntityFiguresRequest, FigureCell, FigureRow, WorldSourceTarget } from "../../contracts/knowledge";

/**
 * Fictional figures for the browser preview of `knowledge_entity_figures`:
 * a Japanese issuer by fiscal year, a Brazilian one by quarter, and, on
 * any asset page, a German one with more
 * half-years than fit.
 */
const passage = (recordId: string, spanId: string): WorldSourceTarget => ({
  recordId, revisionId: `${recordId}-r1`, sourceId: `${recordId}-src`, spanId, worldRecordId: "mock-world", worldRevisionId: "mock-world-r1",
});

const cell = (claimId: string, period: string, periodKind: FigureCell["periodKind"], periodEnd: string | null, value: string, scale: number, extra: Partial<FigureCell> = {}): FigureCell => ({
  claimId, period, periodKind, periodEnd, value, scale, passage: passage(`rec-${claimId}`, `span-${claimId}`), ended: null, figureCheck: "found", ...extra,
});

const row = (key: string, metric: string, currency: string | null, cells: FigureCell[], extra: Partial<FigureRow> = {}): FigureRow => ({
  key, metric, unitKind: "amount", unit: null, currency, scope: "consolidated", basis: "actual", cells, ...extra,
});

const kagami: EntityFigures = {
  asOf: null,
  rows: [
    row("jp-sales", "売上高", "JPY", [
      cell("jp-s23", "2023年3月期", "fiscal_year", "2023-03-31", "84210", 6),
      cell("jp-s24", "2024年3月期", "fiscal_year", "2024-03-31", "91877", 6, {
        ended: { replacedBy: { claimId: "jp-s24b", value: "91702", scale: 6, unitKind: "amount", currency: "JPY" } },
      }),
      cell("jp-s24b", "2024年3月期", "fiscal_year", "2024-03-31", "91702", 6),
      cell("jp-s25", "2025年3月期", "fiscal_year", "2025-03-31", "97.3", 9),
    ]),
    row("jp-op", "営業利益", "JPY", [
      cell("jp-o24", "2024年3月期", "fiscal_year", "2024-03-31", "7120", 6),
      cell("jp-o25", "2025年3月期", "fiscal_year", "2025-03-31", "8034", 6, { figureCheck: "not_found" }),
    ]),
    row("jp-guide", "売上高", "JPY", [cell("jp-g26", "2026年3月期", "fiscal_year", "2026-03-31", "102000", 6)], { basis: "guidance" }),
    row("jp-margin", "Operating margin", null, [cell("jp-m25", "FY2025", "fiscal_year", "2025-03-31", "8.3", 0)], { unitKind: "percent" }),
  ],
};

const aurora: EntityFigures = {
  asOf: "2025-09-30",
  rows: [
    row("br-rev", "Receita líquida", "BRL", [
      cell("br-r0", "1T25", "quarter", "2025-03-31", "1843.2", 6),
      cell("br-r1", "2T25", "quarter", "2025-06-30", "1910.6", 6),
      cell("br-rl", "3T25", "quarter", "2025-09-30", "1.97", 9),
    ]),
    row("br-ebitda", "EBITDA ajustado", "BRL", [cell("br-e", "2T25", "quarter", "2025-06-30", "402.5", 6, { ended: { replacedBy: null } })], { scope: "separate" }),
  ],
};

const halves = ["2020", "2021", "2022", "2023", "2024", "2025"].flatMap(year => [["H1", `${year}-06-30`], ["H2", `${year}-12-31`]].map(([half, end]) => ({ year, half: half!, end: end! })));
const nordlicht: EntityFigures = {
  asOf: null,
  rows: [
    row("de-rev", "Umsatzerlöse", "EUR", halves.map(({ year, half, end }, index) => cell(`de-u${index}`, `${half} ${year}`, "half", end, String(410 + index * 17.5), 6))),
    row("de-ebit", "EBIT", "EUR", halves.slice(4).map(({ year, half, end }, index) => cell(`de-e${index}`, `${half} ${year}`, "half", end, String(38 + index * 2.25), 6))),
  ],
};

const byNode: Record<string, EntityFigures> = { "map-entity-00": kagami, "map-entity-01": aurora };

export async function knowledgeEntityFigures(request: EntityFiguresRequest): Promise<EntityFigures> {
  const found = request.assetId ? nordlicht : byNode[request.nodeId ?? ""];
  if (!found) return { asOf: request.asOf ?? null, rows: [] };
  return structuredClone(request.asOf ? { ...found, asOf: request.asOf } : found);
}
