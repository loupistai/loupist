import type { FigureCell, FigurePeriodKind, FigureRow } from "../../contracts/knowledge";
import { inputValue } from "../../chat/numberText";

export type FigureColumn = {
  key: string;
  /** The stated periods that fall in this column, in the order first met. */
  labels: string[];
  kind: FigurePeriodKind;
  periodEnd: string | null;
};

export type FigureGrid = {
  columns: FigureColumn[];
  /** Per row, per column: the cells in that slot, the current one before any that ended. */
  slots: FigureCell[][][];
};

/** Within one end date the shorter period comes first: Q4 before the fiscal year it closes. */
const KIND_ORDER: Record<FigurePeriodKind, number> = { point: 0, month: 1, quarter: 2, half: 3, fiscal_year: 4, range: 5, unknown: 6 };

/** A partial date sorts at the latest day it can mean: "2025" as 2025-12-31, "2025-06" as 2025-06-31. */
export function periodEndSortKey(periodEnd: string): string {
  const [year = "", month = "12", day = "31"] = periodEnd.split("-");
  return `${year.padStart(6, "0")}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
}

const columnKey = (cell: FigureCell) => cell.periodEnd === null ? `undated:${cell.period}` : `${cell.periodKind}:${cell.periodEnd}`;

/**
 * Metric rows by period columns. Rows stay as the host keyed them, so two
 * spellings of one metric are two rows. Dated columns follow `periodEnd`;
 * cells the Source gave no end date keep the order they were met, after them.
 */
export function figureGrid(rows: readonly FigureRow[]): FigureGrid {
  const columns = new Map<string, FigureColumn & { seen: number }>();
  for (const row of rows) for (const cell of row.cells) {
    const key = columnKey(cell);
    const column = columns.get(key) ?? { key, labels: [], periodEnd: cell.periodEnd, kind: cell.periodKind, seen: columns.size };
    if (!column.labels.includes(cell.period)) column.labels.push(cell.period);
    columns.set(key, column);
  }
  const ordered = [...columns.values()].sort((a, b) => {
    if (a.periodEnd === null || b.periodEnd === null) return a.periodEnd === b.periodEnd ? a.seen - b.seen : a.periodEnd === null ? 1 : -1;
    const byEnd = periodEndSortKey(a.periodEnd).localeCompare(periodEndSortKey(b.periodEnd));
    return byEnd || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.seen - b.seen;
  });
  const index = new Map(ordered.map((column, position) => [column.key, position]));
  const slots = rows.map(row => {
    const line: FigureCell[][] = ordered.map(() => []);
    for (const cell of row.cells) line[index.get(columnKey(cell))!]!.push(cell);
    for (const slot of line) slot.sort((a, b) => Number(a.ended !== null) - Number(b.ended !== null));
    return line;
  });
  return { columns: ordered.map(({ key, labels, periodEnd, kind }) => ({ key, labels, periodEnd, kind })), slots };
}

/** A cell's value in the interface locale, with the row's currency and the cell's own scale. */
export function figureValueText(
  row: Pick<FigureRow, "unitKind"> & Partial<Pick<FigureRow, "currency" | "unit">>,
  value: Pick<FigureCell, "value" | "scale">,
): string {
  return inputValue(value.value, {
    kind: row.unitKind,
    ...(row.currency ? { currency: row.currency } : {}),
    scale: value.scale,
    ...(row.unit ? { text: row.unit } : {}),
  });
}
