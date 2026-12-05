import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "../../i18n";
import type { EntityFigures, FigureCell, FigureRow, LoupistBridge } from "../../types";
import { knowledgeEntityFigures } from "../../bridge/mock/figures";
import { FiguresSection } from "./FiguresSection";
import { WorldAsOfContext } from "./useMapData";

const passage = { recordId: "rec-1", revisionId: "rev-1", sourceId: "src-1", spanId: "span-1", worldRecordId: "world", worldRevisionId: "world-r" };
const cell = (claimId: string, period: string, periodEnd: string | null, value: string, extra: Partial<FigureCell> = {}): FigureCell => ({
  claimId, period, periodKind: "fiscal_year", periodEnd, value, scale: 6, passage, ended: null, figureCheck: "found", ...extra,
});
const row = (key: string, metric: string, cells: FigureCell[], extra: Partial<FigureRow> = {}): FigureRow => ({
  key, metric, unitKind: "amount", unit: null, currency: "EUR", scope: "unknown", basis: "actual", cells, ...extra,
});

function harness(result: EntityFigures | Error | Promise<EntityFigures>) {
  const knowledgeEntityFigures = vi.fn(async () => {
    if (result instanceof Error) throw result;
    return result;
  });
  return { bridge: { knowledgeEntityFigures } as unknown as LoupistBridge, knowledgeEntityFigures, onOpen: vi.fn() };
}

/** `asOf` is the World's as-of date, which the inspector's sections read from the World. */
const show = (bridge: LoupistBridge, onOpen = vi.fn(), asOf?: string) =>
  render(<WorldAsOfContext.Provider value={asOf}><FiguresSection bridge={bridge} loupistId="loupist" subject={{ nodeId: "node-1" }} onOpen={onOpen} /></WorldAsOfContext.Provider>);

afterEach(async () => { vi.useRealTimers(); await act(async () => { await i18n.changeLanguage("en"); }); });

it("shows nothing for a quick read, then a loading line after 300 ms", async () => {
  vi.useFakeTimers();
  const { bridge } = harness(new Promise<EntityFigures>(() => {}));
  show(bridge);
  expect(screen.queryByRole("status")).toBeNull();
  await act(async () => { vi.advanceTimersByTime(299); });
  expect(screen.queryByRole("status")).toBeNull();
  await act(async () => { vi.advanceTimersByTime(1); });
  expect(screen.getByRole("status")).toHaveTextContent("Loading figures…");
});

it("offers Try again when the read fails, and reads again", async () => {
  const { bridge, knowledgeEntityFigures } = harness(new Error("offline"));
  show(bridge);
  expect(await screen.findByRole("alert")).toHaveTextContent("Figures could not be loaded.");
  knowledgeEntityFigures.mockResolvedValueOnce({ asOf: null, rows: [] });
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("No structured figures yet")).toBeVisible();
  expect(knowledgeEntityFigures).toHaveBeenCalledTimes(2);
});

it("says when there are no structured figures yet", async () => {
  const { bridge, knowledgeEntityFigures } = harness({ asOf: null, rows: [] });
  show(bridge);
  expect(await screen.findByText("No structured figures yet")).toBeVisible();
  expect(screen.queryByRole("table")).toBeNull();
  expect(knowledgeEntityFigures).toHaveBeenCalledWith({ loupistId: "loupist", nodeId: "node-1" });
});

it("hides the empty card when hideWhenEmpty is enabled and no cutoff date applies", async () => {
  let resolveFigures: (value: EntityFigures) => void = () => {};
  const { bridge, knowledgeEntityFigures } = harness(new Promise<EntityFigures>(resolve => { resolveFigures = resolve; }));
  const { container } = render(<WorldAsOfContext.Provider value={undefined}><FiguresSection bridge={bridge} loupistId="loupist" subject={{ nodeId: "node-1" }} onOpen={vi.fn()} hideWhenEmpty /></WorldAsOfContext.Provider>);
  await vi.waitFor(() => expect(knowledgeEntityFigures).toHaveBeenCalled());
  await act(async () => { resolveFigures({ asOf: null, rows: [] }); });
  expect(container).toBeEmptyDOMElement();
});

it("orders periods by end date and keeps each spelling of a metric as its own row", async () => {
  const { bridge } = harness({ asOf: null, rows: [
    row("a", "Umsatzerlöse", [cell("u25", "GJ 2025", "2025-12-31", "520"), cell("u23", "GJ 2023", "2023-12-31", "410"), cell("u24", "GJ 2024", "2024-12-31", "466")]),
    row("b", "Umsatzerloese", [cell("v24", "GJ 2024", "2024-12-31", "466")]),
  ] });
  show(bridge);
  const table = await screen.findByRole("table");
  expect(within(table).getAllByRole("columnheader").map(header => header.textContent)).toEqual(["Metric", "2023.12Year", "2024.12Year", "2025.12Year"]);
  expect(within(table).getAllByRole("rowheader").map(header => header.textContent)).toEqual(["UmsatzerlöseEUR", "UmsatzerloeseEUR"]);
  const first = within(table).getAllByRole("row")[1]!;
  expect(within(first).getAllByRole("cell").map(item => item.textContent)).toEqual(["€410m", "€466m", "€520m"]);
});

it("puts the table in a horizontal scroll region with the metric as the row header", async () => {
  const many = Array.from({ length: 14 }, (_, index) => cell(`c${index}`, `${2012 + index}`, `${2012 + index}`, String(100 + index)));
  const { bridge } = harness({ asOf: null, rows: [row("r", "Revenue", many)] });
  show(bridge);
  const region = await screen.findByRole("region", { name: "Figures by period" });
  expect(region).toHaveClass("figures-scroll");
  expect(region).toHaveAttribute("tabindex", "0");
  expect(within(region).getAllByRole("columnheader")).toHaveLength(15);
  expect(within(region).getByRole("rowheader")).toHaveTextContent("Revenue");
  expect(within(region).getAllByRole("rowheader")[0]!.tagName).toBe("TH");
});

it("opens a cell's passage at its span", async () => {
  const { bridge, onOpen } = harness({ asOf: null, rows: [row("r", "Receita líquida", [cell("c", "1T25", "2025-03-31", "1843.2")], { currency: "BRL" })] });
  show(bridge, onOpen);
  await userEvent.click(await screen.findByRole("button", { name: /^Receita líquida, 1T25: .*1\.8bn\. Open the passage$/u }));
  expect(onOpen).toHaveBeenCalledWith({ loupistId: "loupist", surface: "source", recordId: "rec-1", revisionId: "rev-1", objectId: "src-1",
    selection: { kind: "source", sourceId: "src-1", spanId: "span-1", worldRecordId: "world", worldRevisionId: "world-r" } });
});

it("shows what replaced an ended cell and opens the claim, where its history is", async () => {
  const onOpen = vi.fn();
  const { bridge } = harness({ asOf: null, rows: [row("r", "売上高", [
    cell("old", "2024年3月期", "2024-03-31", "91877", { ended: { replacedBy: { claimId: "new", value: "91702", scale: 6, unitKind: "amount", currency: "JPY" } } }),
    cell("new", "2024年3月期", "2024-03-31", "91702"),
    cell("gone", "2025年3月期", "2025-03-31", "97300", { ended: { replacedBy: null } }),
  ], { currency: "JPY" })] });
  show(bridge, onOpen);
  const table = await screen.findByRole("table");
  const [restated, ended] = within(within(table).getAllByRole("row")[1]!).getAllByRole("cell");
  // The current value comes first; the ended one follows, struck, with its replacement.
  expect(restated!.textContent).toMatch(/^¥91\.7bn¥91\.9bnReplaced by ¥91\.7bn History$/u);
  expect(ended!.textContent).toMatch(/Ended History$/u);
  await userEvent.click(within(restated!).getByRole("button", { name: "History of 売上高, 2024年3月期" }));
  expect(onOpen).toHaveBeenCalledWith({ loupistId: "loupist", surface: "world", selection: { kind: "claim", id: "old" } });
});

it("uses the successor's currency and keeps history when the replacement unit is unknown", async () => {
  const { bridge } = harness({ asOf: null, rows: [row("guidance", "Revenue guidance", [
    cell("old", "2025", "2025-12-31", "5000", {
      ended: { replacedBy: { claimId: "usd", value: "1", scale: 9, unitKind: "amount", currency: "USD" } },
    }),
    cell("unknown-unit", "2026", "2026-12-31", "6000", {
      ended: { replacedBy: { claimId: "unknown", value: "1", scale: 9 } },
    }),
  ], { currency: "KRW" })] });
  show(bridge);
  const table = await screen.findByRole("table");
  const [restated, unknown] = within(within(table).getAllByRole("row")[1]!).getAllByRole("cell");
  expect(restated).toHaveTextContent("₩5bnReplaced by $1bn History");
  expect(unknown).toHaveTextContent("₩6bnEnded History");
  expect(within(unknown!).getByRole("button", { name: "History of Revenue guidance, 2026" })).toBeVisible();
});

it("carries the note when the figure was not found in its passage", async () => {
  const { bridge } = harness({ asOf: null, rows: [row("r", "営業利益", [cell("c", "2025年3月期", "2025-03-31", "8034", { figureCheck: "not_found" })], { currency: "JPY" })] });
  show(bridge);
  expect(await screen.findByText("This value is not in the saved passage of this Source.")).toHaveAttribute("data-figure-check", "not_found");
});

it("reads through the World's as-of date and states it under the heading", async () => {
  const { bridge, knowledgeEntityFigures } = harness({ asOf: "2025-09-30", rows: [row("r", "EBIT", [cell("c", "H1 2025", "2025-06-30", "38")])] });
  show(bridge, vi.fn(), "2025-09-30");
  const note = await screen.findByText("As of September 30, 2025");
  expect(note).toHaveAttribute("data-figures-as-of");
  expect(note.previousElementSibling).toHaveRole("heading");
  expect(knowledgeEntityFigures).toHaveBeenCalledWith({ loupistId: "loupist", nodeId: "node-1", asOf: "2025-09-30" });
});

it("says nothing was structured by the as-of date when the cutoff hides every figure", async () => {
  const { bridge } = harness({ asOf: "2019-12-31", rows: [] });
  show(bridge, vi.fn(), "2019-12-31");
  expect(await screen.findByText("No structured figures by December 31, 2019")).toBeVisible();
  expect(screen.queryByText("No structured figures yet")).toBeNull();
});

it("reads again when the World's as-of date changes", async () => {
  const { bridge, knowledgeEntityFigures } = harness({ asOf: null, rows: [] });
  const view = show(bridge);
  await screen.findByText("No structured figures yet");
  knowledgeEntityFigures.mockResolvedValueOnce({ asOf: "2024-06-30", rows: [] });
  view.rerender(<WorldAsOfContext.Provider value="2024-06-30"><FiguresSection bridge={bridge} loupistId="loupist" subject={{ nodeId: "node-1" }} onOpen={vi.fn()} /></WorldAsOfContext.Provider>);
  expect(await screen.findByText("No structured figures by June 30, 2024")).toBeVisible();
  expect(knowledgeEntityFigures).toHaveBeenLastCalledWith({ loupistId: "loupist", nodeId: "node-1", asOf: "2024-06-30" });
});

it("formats values in the interface locale", async () => {
  await act(async () => { await i18n.changeLanguage("ko"); });
  const { bridge } = harness({ asOf: null, rows: [row("r", "매출액", [cell("c", "2025년", "2025-12-31", "4523", { scale: 8 })], { currency: "KRW" })] });
  show(bridge);
  const table = await screen.findByRole("table");
  expect(within(table).getByRole("columnheader", { name: "항목" })).toBeVisible();
  expect(within(table).getAllByRole("cell")[0]).toHaveTextContent("4,523억 원");
});

it("formats values in a locale that writes a decimal comma", async () => {
  // The interface ships English and Korean; the formatter reads the language, so a comma-decimal one is set directly.
  const language = vi.spyOn(i18n, "language", "get").mockReturnValue("de-DE");
  try {
    const { bridge } = harness({ asOf: null, rows: [
      row("rev", "Umsatzerlöse", [cell("u", "H1 2025", "2025-06-30", "1843.25")]),
      row("margin", "EBIT-Marge", [cell("m", "H1 2025", "2025-06-30", "8.35", { scale: 0 })], { unitKind: "percent", currency: null }),
    ] });
    show(bridge);
    const table = await screen.findByRole("table");
    const values = within(table).getAllByRole("cell").map(item => item.textContent);
    expect(values).toEqual(["€1,8bn", "8,35%"]);
  } finally { language.mockRestore(); }
});

it("prints each cell at its own scale with its row's currency", async () => {
  const { bridge } = harness({ asOf: null, rows: [row("r", "Net sales", [
    cell("a", "FY2024", "2024-12-31", "912.4", { scale: 6 }),
    cell("b", "FY2025", "2025-12-31", "1.07", { scale: 9 }),
    cell("c", "FY2023", "2023-12-31", "845300", { scale: 3 }),
  ], { currency: "CHF" })] });
  show(bridge);
  const table = await screen.findByRole("table");
  expect(within(table).getAllByRole("cell").map(item => item.textContent)).toEqual(["CHF 845.3m", "CHF 912.4m", "CHF 1.1bn"]);
});

it("serves the preview fixtures through the mock", async () => {
  const japanese = await knowledgeEntityFigures({ loupistId: "l", nodeId: "map-entity-00" });
  expect(japanese.rows.map(item => item.metric)).toContain("売上高");
  expect((await knowledgeEntityFigures({ loupistId: "l", assetId: "any" })).rows[0]!.cells.length).toBeGreaterThan(10);
  expect(await knowledgeEntityFigures({ loupistId: "l", nodeId: "map-entity-99", asOf: "2024-12-31" })).toEqual({ asOf: "2024-12-31", rows: [] });
});

it("names dated periods in Korean and discloses further host rows without losing focus", async () => {
  await act(() => i18n.changeLanguage("ko"));
  const rows = Array.from({ length: 20 }, (_, index) => row(String(index), "Metric " + index,
    [index === 0 ? cell("q", "raw quarter", "2026-06-30", "4", { periodKind: "quarter" })
      : cell("p" + index, "as of 2026-09-30 (instant)", "2026-09-30", "5", { periodKind: "point" })]));
  const { bridge } = harness({ asOf: null, rows });
  show(bridge);
  const table = await screen.findByRole("table");
  expect(within(table).getByRole("columnheader", { name: /2026년 9월 30일 시점/ })).toHaveTextContent("2026.09.30시점");
  expect(table).not.toHaveTextContent("(instant)");
  expect(within(table).getAllByRole("rowheader")).toHaveLength(8);
  expect(within(table).getAllByText("값 없음")).toHaveLength(8);
  const disclosure = screen.getByRole("button", { name: "항목 모두 보기 (20)", expanded: false });
  await userEvent.click(disclosure);
  expect(disclosure).toHaveFocus();
  expect(disclosure).toHaveAttribute("aria-expanded", "true");
  expect(within(table).getAllByRole("rowheader")).toHaveLength(20);
});
