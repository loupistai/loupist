import type { FigureCell, FigurePeriodKind, FigureRow } from "../../contracts/knowledge";
import { figureGrid, figureValueText, periodEndSortKey } from "./figureGrid";

/** Mulberry32: a small seeded generator, so a failing case can be replayed from its seed. */
function generator(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let next = Math.imul(state ^ (state >>> 15), 1 | state);
    next ^= next + Math.imul(next ^ (next >>> 7), 61 | next);
    return ((next ^ (next >>> 14)) >>> 0) / 4294967296;
  };
}

const KINDS: FigurePeriodKind[] = ["fiscal_year", "half", "quarter", "month", "point", "range", "unknown"];
const LABELS = ["FY2024", "2024年3月期", "1T25", "H1 2025", "2025년 2분기", "Q3", "Geschäftsjahr 2023", "next year"];

function randomRows(seed: number): FigureRow[] {
  const random = generator(seed);
  const pick = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)]!;
  const end = () => {
    const year = String(2019 + Math.floor(random() * 8));
    const month = String(1 + Math.floor(random() * 12)).padStart(2, "0");
    const day = String(1 + Math.floor(random() * 28)).padStart(2, "0");
    return pick([year, `${year}-${month}`, `${year}-${month}-${day}`, null]);
  };
  return Array.from({ length: 1 + Math.floor(random() * 5) }, (_, rowIndex): FigureRow => ({
    // Folding-equal spellings on purpose: the grid must keep them apart.
    key: `row-${rowIndex}`, metric: pick(["Revenue", "revenue", "Re venue", "売上高", "Umsatzerlöse"]),
    unitKind: "amount", unit: null, currency: pick(["JPY", "EUR", "BRL", "KRW", null]), scope: "unknown", basis: "actual",
    cells: Array.from({ length: Math.floor(random() * 7) }, (_, cellIndex): FigureCell => ({
      claimId: `c-${rowIndex}-${cellIndex}`, value: String(Math.floor(random() * 1e6)), scale: pick([0, 3, 6, 8, 9]),
      period: pick(LABELS), periodKind: pick(KINDS), periodEnd: end(), passage: null,
      ended: random() < 0.2 ? { replacedBy: null } : null, figureCheck: "found",
    })),
  }));
}

it("places every cell once, keeps every row, and orders columns by period end [oracle]", () => {
  for (let seed = 1; seed <= 400; seed += 1) {
    const rows = randomRows(seed);
    const grid = figureGrid(rows);
    try {
      expect(grid.slots).toHaveLength(rows.length);
      rows.forEach((row, rowIndex) => {
        const placed = grid.slots[rowIndex]!.flat().map(cell => cell.claimId).sort();
        expect(placed).toEqual(row.cells.map(cell => cell.claimId).sort());
        for (const [columnIndex, slot] of grid.slots[rowIndex]!.entries()) {
          for (const cell of slot) expect(grid.columns[columnIndex]!.labels).toContain(cell.period);
          const endedFrom = slot.findIndex(cell => cell.ended);
          if (endedFrom >= 0) expect(slot.slice(endedFrom).every(cell => cell.ended)).toBe(true);
        }
      });
      const dated = grid.columns.filter(column => column.periodEnd !== null);
      expect(grid.columns.slice(0, dated.length)).toEqual(dated);
      for (let index = 1; index < dated.length; index += 1) {
        expect(periodEndSortKey(dated[index - 1]!.periodEnd!) <= periodEndSortKey(dated[index]!.periodEnd!)).toBe(true);
      }
    } catch (error) {
      console.error(`figureGrid oracle failed at seed ${seed}`);
      throw error;
    }
  }
});

it("sorts a partial end date at the latest day it can mean", () => {
  expect(periodEndSortKey("2025") > periodEndSortKey("2025-06-30")).toBe(true);
  expect(periodEndSortKey("2025-06") > periodEndSortKey("2025-06-30")).toBe(true);
  expect(periodEndSortKey("2025-06") < periodEndSortKey("2025-07-01")).toBe(true);
});

it("puts the quarter before the fiscal year that ends on the same day", () => {
  const cell = (claimId: string, period: string, periodKind: FigurePeriodKind): FigureCell => ({
    claimId, value: "1", scale: 0, period, periodKind, periodEnd: "2025-03-31", passage: null, ended: null, figureCheck: "found",
  });
  const grid = figureGrid([{ key: "r", metric: "売上高", unitKind: "amount", unit: null, currency: "JPY", scope: "consolidated", basis: "actual",
    cells: [cell("fy", "2025年3月期", "fiscal_year"), cell("q4", "第4四半期", "quarter")] }]);
  expect(grid.columns.map(column => column.labels[0])).toEqual(["第4四半期", "2025年3月期"]);
});

it("formats a value with the row's currency and the cell's own scale", () => {
  const row: FigureRow = { key: "r", metric: "Receita líquida", unitKind: "amount", unit: null, currency: "BRL", scope: "consolidated", basis: "actual", cells: [] };
  expect(figureValueText(row, { value: "4523", scale: 6 })).toBe(figureValueText(row, { value: "4.523", scale: 9 }));
  expect(figureValueText(row, { value: "4523", scale: 6 })).toMatch(/4\.5bn$/u);
  expect(figureValueText({ ...row, unitKind: "percent", currency: null }, { value: "12.5", scale: 0 })).toBe("12.5%");
});
