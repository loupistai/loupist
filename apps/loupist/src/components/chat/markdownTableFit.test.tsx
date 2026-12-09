import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render, waitFor } from "@testing-library/react";
import { MessageResponse } from "../ai-elements/message-response";
import "../../styles/tokens.css";
import "../../styles/chat.css";
import tokens from "../../styles/tokens.css?raw";
import chat from "../../styles/chat.css?raw";

const narrowMarkdown = [
  "| 분야 | 추가한 관심자산 | 먼저 볼 지표 |",
  "| --- | --- | --- |",
  "| 반도체 | 첨단 공정과 패키징 수요가 실적에 어떻게 반영되는지 먼저 확인합니다 | 첨단 공정·패키징 수요와 고객사 재고일수를 같이 봅니다 |",
  "| 디지털자산 | 이더리움네트워크수수료와가격의동행을긴문장으로확인합니다 | 이더리움 네트워크 활동과 수수료가 가격과 같이 움직이는지 봅니다 |",
].join("\n");

const filingMarkdown = [
  "| Filing identifier | Check | Status |",
  "| --- | --- | --- |",
  "| `filing_revision_consolidated_domestic_operating_margin_comparison_quarterly_verified_source_2026q3` | Margin note | Retained |",
  "| Income statement | Revenue | Includes the new production line for its first full quarter. |",
  "| Expense note | Qualification | The company expects these costs to continue through the next quarter. |",
].join("\n");

const wideMarkdown = [
  "| Consolidated source | Q3 2025 close | Q3 2026 close | Year over year | Operating margin | Inventory days | Unaudited note |",
  "| --- | ---: | ---: | ---: | ---: | ---: | --- |",
  "| Filing | 12,204.50 | 14,488.25 | +23.6% | 18.40% | 142 | Kept for the desk |",
].join("\n");

/** Desktop chat column, and the column left beside the sidebar at 700×560. */
const columnWidths = [760, 440];

type TableGeometry = {
  width: number;
  columns: number;
  hasCode: boolean;
  overflows: boolean;
  horizontalScroll: number;
  contentRight: number;
  tableRight: number;
  colWidths: number[];
  cellRights: number[];
  clipped: number;
};

function chromeBinary(): string | null {
  const candidates = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

const HTML_ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": "\"",
  "&#34;": "\"",
  "&#39;": "'",
};

function decodeDomText(value: string) {
  return value.replace(/&(amp|lt|gt|quot|#34|#39);/g, (entity) => HTML_ENTITIES[entity] ?? entity);
}

/** Real chat.css in Chrome. jsdom does not lay out tables, so scroll width is measured here. */
function measureInChrome(markup: string): TableGeometry[] | null {
  const chrome = chromeBinary();
  if (!chrome) return null;
  const sections = columnWidths.map((width) => `<section data-width="${width}" style="width:${width}px">${markup}</section>`).join("\n");
  const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<style>
.whitespace-nowrap { white-space: nowrap; }
.w-full { width: 100%; }
.flex { display: flex; }
.flex-col { flex-direction: column; }
.overflow-x-auto { overflow-x: auto; }
.overflow-y-auto { overflow-y: auto; }
.font-mono { font-family: ui-monospace, "SF Mono", Menlo, monospace; }
</style>
<style>${tokens}</style>
<style>${chat}</style>
</head>
<body>
${sections}
<script>
const report = [...document.querySelectorAll("section")].flatMap((section) => {
  const width = Number(section.dataset.width);
  return [...section.querySelectorAll("[data-streamdown=table]")].map((table) => {
    const content = table.closest(".message-content");
    const contentRight = content.getBoundingClientRect().right;
    const frame = table.parentElement;
    const cells = [...table.querySelectorAll("[data-streamdown=table-cell], [data-streamdown=table-header-cell]")];
    const before = frame.scrollLeft;
    frame.scrollLeft = frame.scrollWidth;
    const horizontalScroll = frame.scrollLeft;
    frame.scrollLeft = before;
    let clipped = 0;
    for (const cell of cells) {
      const owner = cell.getBoundingClientRect();
      const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
      for (let node; (node = walker.nextNode());) {
        if (!node.textContent.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const rect of range.getClientRects()) {
          if (rect.width && (rect.right > owner.right + 1 || rect.left < owner.left - 1)) clipped++;
        }
      }
    }
    return {
      width,
      columns: table.rows[0].cells.length,
      hasCode: Boolean(table.querySelector("code")),
      overflows: frame.scrollWidth > frame.clientWidth + 1,
      horizontalScroll,
      contentRight,
      tableRight: table.getBoundingClientRect().right,
      colWidths: [...table.rows[0].cells].map((cell) => Math.round(cell.getBoundingClientRect().width)),
      cellRights: cells.map((cell) => cell.getBoundingClientRect().right),
      clipped,
    };
  });
});
const pre = document.createElement("pre");
pre.id = "geom";
pre.textContent = JSON.stringify(report);
document.body.appendChild(pre);
</script>
</body>
</html>`;
  const directory = mkdtempSync(join(tmpdir(), "loupist-table-"));
  const file = join(directory, "table.html");
  try {
    writeFileSync(file, page);
    const dumped = execFileSync(chrome, [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--disable-extensions",
      "--window-size=1200,800",
      "--virtual-time-budget=2000",
      "--dump-dom",
      file,
    ], { encoding: "utf8", timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
    const match = dumped.match(/<pre id="geom">([\s\S]*?)<\/pre>/);
    if (!match?.[1]) throw new Error(`Chrome did not report table geometry: ${dumped.slice(-400)}`);
    return JSON.parse(decodeDomText(match[1])) as TableGeometry[];
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

it("fits a 3-column Korean table inside the chat column and still scrolls a wide one", async () => {
  const view = render(
    <article className="message assistant">
      <div className="message-content">
        <div lang="ko">
          <MessageResponse mode="static">{narrowMarkdown}</MessageResponse>
        </div>
        <div lang="en">
          <MessageResponse mode="static">{filingMarkdown}</MessageResponse>
        </div>
        <div lang="en">
          <MessageResponse mode="static">{wideMarkdown}</MessageResponse>
        </div>
      </div>
    </article>,
  );
  await waitFor(() => {
    expect(view.container.querySelectorAll('[data-streamdown="table"]')).toHaveLength(3);
  });
  const tables = [...view.container.querySelectorAll<HTMLTableElement>('[data-streamdown="table"]')];
  expect(tables.map((table) => table.rows[0]?.cells.length)).toEqual([3, 3, 7]);
  const narrow = tables[0]!;
  const filing = tables[1]!;
  const wide = tables[2]!;
  // jsdom lays out neither percentages nor :has(). These keywords come from the short-table rule.
  const narrowStyle = getComputedStyle(narrow);
  expect(narrowStyle.tableLayout).toBe("auto");
  expect(narrowStyle.minWidth).toBe("min-content");
  expect(narrowStyle.overflowWrap).toBe("anywhere");
  expect(narrowStyle.wordBreak).toBe("break-word");
  const cell = narrow.querySelector<HTMLElement>('[data-streamdown="table-cell"]');
  expect(cell && getComputedStyle(cell).minWidth).toBe("8ch");
  const code = filing.querySelector<HTMLElement>('[data-streamdown="inline-code"]');
  expect(code && getComputedStyle(code).whiteSpace).toBe("normal");
  expect(code && getComputedStyle(code).overflowWrap).toBe("anywhere");
  expect(narrow.textContent).toContain("첨단 공정과 패키징 수요가 실적에 어떻게 반영되는지 먼저 확인합니다");
  expect(narrow.textContent).toContain("이더리움네트워크수수료와가격의동행을긴문장으로확인합니다");
  expect(narrow.textContent).toContain("이더리움 네트워크 활동과 수수료가 가격과 같이 움직이는지 봅니다");
  expect(wide.rows[0]?.cells.length).toBe(7);

  const geometry = measureInChrome(view.container.innerHTML);
  if (!geometry) return;
  const box = (width: number, columns: number, hasCode: boolean) => geometry.find((table) => table.width === width && table.columns === columns && table.hasCode === hasCode);
  for (const width of columnWidths) {
    const korean = box(width, 3, false);
    expect(korean?.overflows).toBe(false);
    expect(korean?.horizontalScroll).toBe(0);
    expect(korean?.clipped).toBe(0);
    expect(korean!.tableRight).toBeLessThanOrEqual(korean!.contentRight + 1);
    for (const right of korean!.cellRights) {
      expect(right).toBeLessThanOrEqual(korean!.contentRight + 1);
    }
    const wideBox = box(width, 7, false);
    expect(wideBox?.overflows).toBe(true);
    expect(wideBox?.horizontalScroll).toBeGreaterThan(0);
    expect(wideBox?.clipped).toBe(0);
  }
  const filingDesktop = box(760, 3, true);
  expect(filingDesktop?.overflows).toBe(false);
  expect(filingDesktop?.horizontalScroll).toBe(0);
  expect(filingDesktop?.clipped).toBe(0);
  expect(filingDesktop!.colWidths[0]).toBeLessThanOrEqual(420);
  expect(filingDesktop!.colWidths[1]).toBeGreaterThanOrEqual(120);
  expect(filingDesktop!.colWidths[2]).toBeGreaterThanOrEqual(140);

  const filingNarrow = box(440, 3, true);
  expect(filingNarrow?.overflows).toBe(true);
  expect(filingNarrow?.horizontalScroll).toBeGreaterThan(0);
  expect(filingNarrow?.clipped).toBe(0);
  expect(filingNarrow!.colWidths[0]).toBeLessThanOrEqual(360);
  expect(filingNarrow!.colWidths[1]).toBeGreaterThanOrEqual(120);
  expect(filingNarrow!.colWidths[2]).toBeGreaterThanOrEqual(120);
});
