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

const wideMarkdown = [
  "| Consolidated source | Q3 2025 close | Q3 2026 close | Year over year | Operating margin | Inventory days | Unaudited note |",
  "| --- | ---: | ---: | ---: | ---: | ---: | --- |",
  "| Filing | 12,204.50 | 14,488.25 | +23.6% | 18.40% | 142 | Kept for the desk |",
].join("\n");

type TableGeometry = {
  columns: number;
  overflows: boolean;
  contentRight: number;
  tableRight: number;
  cellRights: number[];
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

function decodeDomText(value: string) {
  return value
    .replace(/&quot;/g, "\"")
    .replace(/&#34;/g, "\"")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

/** Real chat.css in Chrome. jsdom does not lay out tables, so scroll width is measured here. */
function measureInChrome(markup: string): TableGeometry[] | null {
  const chrome = chromeBinary();
  if (!chrome) return null;
  const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<style>
.whitespace-nowrap { white-space: nowrap; }
.w-full { width: 100%; }
</style>
<style>${tokens}</style>
<style>${chat}</style>
</head>
<body>
${markup}
<script>
const content = document.querySelector(".message-content");
const contentRight = content.getBoundingClientRect().right;
const report = [...document.querySelectorAll("[data-streamdown=table]")].map((table) => {
  const frame = table.parentElement;
  const cells = [...table.querySelectorAll("[data-streamdown=table-cell], [data-streamdown=table-header-cell]")];
  return {
    columns: table.rows[0].cells.length,
    overflows: frame.scrollWidth > frame.clientWidth + 1,
    contentRight,
    tableRight: table.getBoundingClientRect().right,
    cellRights: cells.map((cell) => cell.getBoundingClientRect().right),
  };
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

it("fits a 3-column Korean table inside the desktop chat column and still scrolls a wide one", async () => {
  const view = render(
    <article className="message assistant" style={{ width: 760 }}>
      <div className="message-content">
        <div lang="ko">
          <MessageResponse mode="static">{narrowMarkdown}</MessageResponse>
        </div>
        <div lang="en">
          <MessageResponse mode="static">{wideMarkdown}</MessageResponse>
        </div>
      </div>
    </article>,
  );
  await waitFor(() => {
    expect(view.container.querySelectorAll('[data-streamdown="table"]')).toHaveLength(2);
  });
  const tables = [...view.container.querySelectorAll<HTMLTableElement>('[data-streamdown="table"]')];
  expect(tables.map((table) => table.rows[0]?.cells.length)).toEqual([3, 7]);
  const narrow = tables[0]!;
  const wide = tables[1]!;
  // jsdom lays out neither percentages nor :has(). These keywords come from the short-table rule.
  const narrowStyle = getComputedStyle(narrow);
  expect(narrowStyle.tableLayout).toBe("fixed");
  expect(narrowStyle.minWidth).toBe("0");
  expect(narrowStyle.overflowWrap).toBe("anywhere");
  expect(narrowStyle.wordBreak).toBe("break-word");
  expect(narrow.textContent).toContain("첨단 공정과 패키징 수요가 실적에 어떻게 반영되는지 먼저 확인합니다");
  expect(narrow.textContent).toContain("이더리움네트워크수수료와가격의동행을긴문장으로확인합니다");
  expect(narrow.textContent).toContain("이더리움 네트워크 활동과 수수료가 가격과 같이 움직이는지 봅니다");
  expect(wide.rows[0]?.cells.length).toBe(7);

  const geometry = measureInChrome(view.container.innerHTML);
  if (!geometry) return;
  const narrowBox = geometry.find((table) => table.columns === 3);
  const wideBox = geometry.find((table) => table.columns === 7);
  expect(narrowBox?.overflows).toBe(false);
  expect(wideBox?.overflows).toBe(true);
  expect(narrowBox!.tableRight).toBeLessThanOrEqual(narrowBox!.contentRight + 1);
  for (const right of narrowBox!.cellRights) {
    expect(right).toBeLessThanOrEqual(narrowBox!.contentRight + 1);
  }
});
