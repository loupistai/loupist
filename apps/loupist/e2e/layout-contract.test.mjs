import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import { assertShellLayout, measureShellLayout } from "./shell-layout.mjs";
import { assertChatLayout, measureChatLayout } from "./native-layout.mjs";
import { assertMapOverlays, measureMapOverlays } from "./map-layout.mjs";

function measure(callback, html, { width = 700, height = 820, clampDocument = false } = {}) {
  const { window } = new JSDOM(html);
  if (clampDocument) Object.defineProperty(window.document.documentElement, "scrollWidth", { configurable: true, get: () => width });
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    const [x, y, width, height] = this.getAttribute("data-rect")?.split(",").map(Number) ?? [0, 0, 100, 40];
    return { x, y, left: x, top: y, width, height, right: x + width, bottom: y + height };
  };
  window.HTMLCanvasElement.prototype.getContext = () => ({ measureText: () => ({ width: 10 }) });
  const hitsAt = (x, y) => {
    const found = [];
    for (const el of window.document.querySelectorAll("*")) {
      const r = el.getBoundingClientRect();
      if (r.width && r.height && x >= r.x && x < r.right && y >= r.y && y < r.bottom) found.push(el);
    }
    return found;
  };
  // Last element in tree order whose box contains the point. Ancestors match first; the control wins.
  window.document.elementFromPoint = (x, y) => hitsAt(x, y).at(-1) ?? null;
  window.document.elementsFromPoint = (x, y) => hitsAt(x, y).reverse();
  window.Range.prototype.getClientRects = function () {
    const node = this.commonAncestorContainer;
    const el = node?.nodeType === 1 ? node : node?.parentElement;
    const raw = el?.getAttribute?.("data-text-rects");
    if (!raw) return [];
    return raw.split(";").map((part) => {
      const [x, y, width, height] = part.split(",").map(Number);
      return { x, y, left: x, top: y, width, height, right: x + width, bottom: y + height };
    });
  };
  for (const [name, attr] of [["scrollWidth", "data-scroll-width"], ["clientWidth", "data-client-width"]]) {
    const descriptor = Object.getOwnPropertyDescriptor(window.Element.prototype, name);
    Object.defineProperty(window.Element.prototype, name, {
      configurable: true,
      get() {
        const raw = this.getAttribute?.(attr);
        if (raw != null && raw !== "") return Number(raw);
        return descriptor?.get ? descriptor.get.call(this) : 0;
      },
    });
  }
  try {
    return vm.runInNewContext(`(${callback})()`, {
      document: window.document, getComputedStyle: window.getComputedStyle.bind(window),
      innerWidth: width, innerHeight: height, location: { href: "http://localhost/preview.html" },
    });
  } finally { window.close(); }
}

test("collapsed shell measures all eight rail actions once", () => {
  const layout = measure(measureShellLayout, `<main data-testid="app-shell">
    <div data-collapsible="icon"><nav data-slot="sidebar-container">
      <button class="navigation-search"></button>
      <div data-testid="loupist-chat-row" data-home><button data-testid="loupist-chat-button"><svg class="loupist-home-icon"></svg></button></div>
      ${["following", "map", "lens", "schedule"].map(id => `<div data-sidebar-place="${id}"><button><svg class="loupist-home-icon"></svg></button></div>`).join("")}
      <button data-testid="navigation-new"></button><button id="main-tab-settings"></button>
    </nav></div><header class="workspace-heading"><div class="workspace-chat-title"><div class="thread-statuses"></div></div></header>
  </main>`);
  assert.equal(layout.navigation[0].railButtons.length, 8);
  assert.equal(layout.headingItems.length, 1);
});

test("collapsed shell rejects an off-center or clipped destination in each new sidebar row", () => {
  const places = ["following", "map", "lens", "schedule"];
  const html = (broken, x) => `<main data-testid="app-shell" data-rect="0,0,700,820">
    <div class="app-body" data-rect="0,0,700,820"><div class="app-frame" data-rect="76,0,624,820"><header class="app-header" data-rect="76,0,624,56"><button data-rect="88,12,32,32"></button></header></div>
      <div data-collapsible="icon"><nav data-slot="sidebar-container" data-rect="0,0,76,820">
        ${places.map((id, index) => `<div data-sidebar-place="${id}"><button data-rect="${id === broken ? x : 18},${100 + 48 * index},40,40"></button></div>`).join("")}
      </nav></div>
    </div></main>`;
  assert.doesNotThrow(() => assertShellLayout(measure(measureShellLayout, html())));
  for (const place of places) for (const x of [0, 30]) {
    assert.throws(() => assertShellLayout(measure(measureShellLayout, html(place, x))), /collapsed sidebar control is off-center/, `${place} at ${x}`);
  }
});

test("collapsed rail rejects a control that covers a destination", () => {
  const html = (covered) => `<main data-testid="app-shell" data-rect="0,0,700,820">
    <div class="app-body" data-rect="0,0,700,820"><div class="app-frame" data-rect="76,0,624,820"></div>
      <div data-collapsible="icon"><nav data-slot="sidebar-container" data-rect="0,0,76,820">
        <button class="navigation-search" aria-label="Search" data-rect="18,40,40,34"></button>
        <div data-testid="loupist-chat-row" data-home>
          <button data-testid="loupist-chat-button" aria-label="Bot" data-rect="18,80,40,34"></button>
          ${covered ? `<button class="loupist-chat-menu" aria-label="Options for Bot" data-rect="24,83,28,28"></button>` : ""}
        </div>
      </nav></div>
    </div></main>`;
  assert.doesNotThrow(() => assertShellLayout(measure(measureShellLayout, html(false))));
  assert.throws(() => assertShellLayout(measure(measureShellLayout, html(true))), /collapsed rail item is covered by another control/);
});

/** Answer column at the 700×560 minimum window. `openX` places Open in side panel; More sits 32 px to its right. */
function answerChart(openX) {
  return `<div class="chat-workspace" data-rect="0,0,700,560">
    <div class="chat-reading-pane" data-rect="0,0,700,496">
      <div class="conversation-content" style="padding:0" data-rect="20,0,660,496">
        <article class="chat-artifact-block" data-rect="20,40,660,300">
          <header class="chat-artifact-block-header" data-rect="20,40,660,40">
            <button class="open-in-panel" aria-label="Open in side panel" data-rect="${openX},46,28,28"></button>
            <button class="chat-artifact-block-more" data-rect="${openX + 32},46,28,28"></button>
          </header>
        </article>
      </div>
    </div>
    <div class="composer-shell" data-rect="20,496,660,64"></div>
  </div>`;
}

test("chart toolbar measures range dropdowns and its More button", () => {
  const layout = measure(measureChatLayout, `<article class="chat-artifact-block">
    <div class="chart-local-toolbar"><span>NVDA</span><button role="combobox">Start</button><button role="combobox">End</button><button class="chart-more-trigger">…</button></div>
  </article>`);
  assert.equal(layout.cards[0].toolbars[0].controls.length, 3);
  const fitted = measure(measureChatLayout, answerChart(600), { height: 560, clampDocument: true });
  assert.equal(fitted.viewport.width, 700);
  assert.equal(fitted.viewport.height, 560);
  assert.equal(fitted.cards[0].toolbars[0].controls.length, 2);
  assert.doesNotThrow(() => assertChatLayout(fitted, { scenario: "chat-chart-inline" }));
  // The new button, or the control it pushes, outside the card fails at 700×560.
  assert.throws(() => assertChatLayout(measure(measureChatLayout, answerChart(660), { height: 560, clampDocument: true }), { scenario: "chat-chart-inline" }), /toolbar control is clipped/);
  assert.throws(() => assertChatLayout(measure(measureChatLayout, answerChart(628), { height: 560, clampDocument: true }), { scenario: "chat-chart-inline" }), /toolbar control is clipped/);
});

function chatLayout({ overlay = true, panelWidth = 700, chatWidth = 700 } = {}) {
  const box = (x, width) => ({ x, right: x + width, width, y: 0, bottom: 820, height: 820, center: x + width / 2, overflow: 0 });
  return {
    viewport: box(0, 700), stage: box(0, 700), documentOverflow: 0,
    chat: box(0, chatWidth), reading: box(12, chatWidth - 24), composer: box(12, chatWidth - 24), readingPane: box(0, chatWidth),
    panel: box(700 - panelWidth, panelWidth), panelPlacement: "side", panelOverlay: overlay,
    cards: [], receipts: [], attachmentIcons: [],
  };
}

test("a narrow side sheet covers the stage while the chat stays mounted beneath it", () => {
  assert.doesNotThrow(() => assertChatLayout(chatLayout()));
  assert.throws(() => assertChatLayout(chatLayout({ panelWidth: 480 })), /cover the full stage/);
});

test("a docked panel still reserves the minimum readable chat width", () => {
  assert.throws(() => assertChatLayout(chatLayout({ overlay: false, panelWidth: 400, chatWidth: 300 })), /less than 420/);
});

test("composer assist popover must not be occluded and must stack above conversation dock", () => {
  const base = {
    ...chatLayout({ panelWidth: 0 }), panel: null,
    composerAssist: { bounds: { x: 20, y: 400, width: 440, height: 300, right: 460, bottom: 700 }, dock: { x: 0, y: 654, width: 700, height: 44, right: 700, bottom: 698 }, shellZ: 30, dockZ: 10, paneIsolation: "isolate", overlapProbed: true, occluded: [] },
  };
  assert.doesNotThrow(() => assertChatLayout(base, { scenario: "composer-command-menu" }));
  assert.throws(() => assertChatLayout({ ...base, composerAssist: { ...base.composerAssist, occluded: [{ x: 40, y: 680, hit: "DIV.conversation-dock" }] } }, { scenario: "composer-command-menu" }), /occluded/);
  assert.throws(() => assertChatLayout({ ...base, composerAssist: { ...base.composerAssist, shellZ: null } }, { scenario: "composer-command-menu" }), /stack above conversation dock/);
  assert.throws(() => assertChatLayout({ ...base, composerAssist: { ...base.composerAssist, paneIsolation: "auto" } }, { scenario: "composer-command-menu" }), /isolate in-pane stacking/);
});

test("deep research action buttons share a vertical center and keep blocked reasons below", () => {
  const base = {
    ...chatLayout({ panelWidth: 0 }), panel: null,
    deepResearchAfter: {
      bounds: { x: 20, y: 500, width: 600, height: 52, right: 620, bottom: 552 },
      buttons: [
        { x: 20, y: 500, width: 150, height: 28, right: 170, bottom: 528, centerY: 514, label: "Keep learning" },
        { x: 178, y: 500, width: 110, height: 28, right: 288, bottom: 528, centerY: 514, label: "Open the plan" },
      ],
      blocked: [{ x: 20, y: 536, width: 300, height: 16, right: 320, bottom: 552 }],
    },
  };
  assert.doesNotThrow(() => assertChatLayout(base, { scenario: "chat-deep-research-after" }));
  assert.throws(() => assertChatLayout({
    ...base,
    deepResearchAfter: { ...base.deepResearchAfter, buttons: [base.deepResearchAfter.buttons[0], { ...base.deepResearchAfter.buttons[1], y: 504, bottom: 532, centerY: 518 }] },
  }, { scenario: "chat-deep-research-after" }), /vertically misaligned/);
  assert.throws(() => assertChatLayout({
    ...base,
    deepResearchAfter: { ...base.deepResearchAfter, blocked: [{ x: 20, y: 510, width: 300, height: 16, right: 320, bottom: 526 }] },
  }, { scenario: "chat-deep-research-after" }), /blocked reason/);
  assert.throws(() => assertChatLayout({
    ...base,
    deepResearchAfter: { ...base.deepResearchAfter, blocked: [] },
  }, { scenario: "chat-deep-research-after" }), /blocked reason is missing/);
});

test("table inline code and citation pills stay within their cell and never overlap the next column", () => {
  const base = {
    ...chatLayout({ panelWidth: 0 }), panel: null,
    tableInlines: [
      { kind: "citation", text: "Pattern and Process Dependencies", bounds: { x: 24, right: 280, width: 256, y: 120, bottom: 160 }, textRects: [{ left: 28, right: 270, top: 124, bottom: 148 }], scrollWidth: 256, cell: { x: 20, right: 290, width: 270, y: 110, bottom: 170 }, nextCell: { x: 290, right: 640, width: 350, y: 110, bottom: 170 } },
      { kind: "code", text: "NVDA", bounds: { x: 24, right: 70, width: 46, y: 180, bottom: 200 }, cell: { x: 20, right: 290, width: 270, y: 170, bottom: 210 }, nextCell: { x: 290, right: 640, width: 350, y: 170, bottom: 210 } },
    ],
  };
  assert.doesNotThrow(() => assertChatLayout(base, { scenario: "chat-table" }));
  assert.throws(() => assertChatLayout({
    ...base,
    tableInlines: [{ ...base.tableInlines[0], bounds: { x: 24, right: 410, width: 386, y: 120, bottom: 140 } }, base.tableInlines[1]],
  }, { scenario: "chat-table" }), /overflows its cell/);
  assert.throws(() => assertChatLayout({
    ...base,
    tableInlines: [{ ...base.tableInlines[0], bounds: { x: 24, right: 290, width: 266, y: 120, bottom: 140 }, nextCell: { x: 280, right: 640, width: 360, y: 110, bottom: 170 } }, base.tableInlines[1]],
  }, { scenario: "chat-table" }), /overlaps the adjacent column/);
  // The button border box stays 10 px inside the cell. The painted label runs 211 px past it.
  assert.throws(() => assertChatLayout({
    ...base,
    tableInlines: [{
      ...base.tableInlines[0],
      bounds: { x: 24, right: 280, width: 256, y: 120, bottom: 160 },
      textRects: [{ left: 24, right: 501, top: 124, bottom: 140 }],
      scrollWidth: 477,
    }, base.tableInlines[1]],
  }, { scenario: "chat-table" }), /citation text overflows its cell/);
  assert.throws(() => assertChatLayout({
    ...base,
    tableInlines: [{ ...base.tableInlines[0], textRects: [{ left: 28, right: 270, top: 124, bottom: 148 }], scrollWidth: 477 }, base.tableInlines[1]],
  }, { scenario: "chat-table" }), /citation text overflows its cell/);
});

function readingPage(body, { height = 560, contentHeight = height - 64 } = {}) {
  return `<div class="chat-workspace" data-rect="0,0,700,${height}">
    <div class="chat-reading-pane" style="isolation:isolate" data-rect="0,0,700,${contentHeight}">
      <div class="conversation-content" style="padding:0" data-rect="20,0,660,${contentHeight}">${body}</div>
    </div>
    <div class="composer-shell" style="position:relative;z-index:30" data-rect="20,${contentHeight},660,64"></div>
  </div>`;
}

test("measured citation text rects fail when the button border box still fits the cell", () => {
  const page = (textRects, scrollWidth) => readingPage(`<table data-streamdown="table"><tr>
    <td data-streamdown="table-cell" data-rect="20,110,270,60">
      <button class="loupist-citation" data-rect="24,120,256,32" data-text-rects="${textRects}" data-scroll-width="${scrollWidth}" data-client-width="256">Pattern and Process Dependencies</button>
      <code data-streamdown="inline-code" data-rect="24,152,46,16">NVDA</code>
    </td>
    <td data-streamdown="table-cell" data-rect="290,110,350,60">1,204.5</td>
  </tr></table>`);
  const fitted = measure(measureChatLayout, page("28,124,240,16", 256), { height: 560, clampDocument: true });
  assert.equal(fitted.tableInlines.find((item) => item.kind === "citation").bounds.right, 280);
  assert.equal(fitted.tableInlines.find((item) => item.kind === "citation").textRects[0].right, 268);
  assert.doesNotThrow(() => assertChatLayout(fitted, { scenario: "chat-table" }));
  assert.throws(() => assertChatLayout(measure(measureChatLayout, page("24,124,477,16", 477), { height: 560, clampDocument: true }), { scenario: "chat-table" }), /citation text overflows its cell/);
});

test("slash popover overlap hit-test rejects the conversation dock as the top element", () => {
  const page = (dockLast) => {
    const menu = `<div class="composer-shell" style="position:relative;z-index:30" data-rect="20,756,660,64"><div class="composer-assist" data-rect="20,400,440,300"></div></div>`;
    const dock = `<div class="conversation-dock" style="position:relative;z-index:10" data-rect="0,654,700,44"></div>`;
    return `<div class="chat-workspace" data-rect="0,0,700,820">
      <div class="chat-reading-pane" style="isolation:isolate" data-rect="0,0,700,756">
        <div class="conversation-content" style="padding:0" data-rect="20,0,660,756"></div>
      </div>
      ${dockLast ? `${menu}${dock}` : `${dock}${menu}`}
    </div>`;
  };
  const open = measure(measureChatLayout, page(false), { clampDocument: true });
  assert.equal(open.composerAssist.overlapProbed, true);
  assert.equal(open.composerAssist.occluded.length, 0);
  assert.doesNotThrow(() => assertChatLayout(open, { scenario: "composer-command-menu" }));
  const covered = measure(measureChatLayout, page(true), { clampDocument: true });
  assert.ok(covered.composerAssist.occluded.some((item) => String(item.hit).includes("conversation-dock")));
  assert.throws(() => assertChatLayout(covered, { scenario: "composer-command-menu" }), /occluded/);
});

test("a resized sidebar keeps its handle on its right edge", () => {
  const html = (handleX) => `<main data-testid="app-shell" data-rect="0,0,700,820">
    <div class="app-body" data-rect="0,0,700,820"><div class="app-frame" data-rect="232,0,468,820"></div>
      <nav data-slot="sidebar-container" data-rect="0,0,232,820"><div data-sidebar-resize data-rect="${handleX},0,8,820"></div></nav>
    </div></main>`;
  assert.doesNotThrow(() => assertShellLayout(measure(measureShellLayout, html(224))));
  assert.throws(() => assertShellLayout(measure(measureShellLayout, html(180))), /resize handle is not on the sidebar's right edge/);
});

test("a long row title stops before its time or badge, in the activity sheet and the sidebar", () => {
  const html = (titleWidth, sessionWidth = 140) => `<main data-testid="app-shell" data-rect="0,0,700,820">
    <div class="app-body" data-rect="0,0,700,820"><div class="app-frame" data-rect="0,0,700,820"></div></div>
    <ol class="activity-earlier"><li data-rect="328,600,340,44"><i></i><button data-rect="352,600,${titleWidth},44"><span class="activity-step-label" data-rect="352,600,${titleWidth},20">A long question</span><small></small></button><time data-rect="600,600,60,20">8:50 AM</time></li></ol>
    <ul><li class="loupist-chat-row" data-rect="8,300,232,32"><button><span class="loupist-chat-title" data-rect="16,306,${sessionWidth},20">A long session title</span><span class="loupist-status-dot" data-state="finished" data-rect="220,312,8,8"></span></button></li></ul>
  </main>`;
  const layout = measure(measureShellLayout, html(240));
  assert.deepEqual(Array.from(layout.titledRows, row => row.list), [".activity-earlier > li", ".loupist-chat-row"]);
  assert.doesNotThrow(() => assertShellLayout(layout));
  assert.throws(() => assertShellLayout(measure(measureShellLayout, html(316))), /row title runs under its time or badge/);
  assert.throws(() => assertShellLayout(measure(measureShellLayout, html(240, 220))), /row title runs under its time or badge/);
});

test("World controls sit beside What's new, the Library or a sheet, never under them", () => {
  const map = ({ panel = "", stats = "8,8,300,30", legend = "8,660,800,32" } = {}) => `<div data-testid="map-view" data-rect="0,0,900,700">
    <div class="map-body" data-rect="0,0,900,700"><div class="map-stage" data-rect="0,0,900,700">
      <div class="map-stats" data-rect="${stats}"></div><details class="map-legend" open data-rect="${legend}"></details><button class="map-fit" data-rect="860,660,28,28"></button>
    </div>${panel}</div></div>`;
  const whatsNew = `<aside class="map-library map-whats-new" style="position:absolute" data-rect="0,0,360,700"></aside>`;
  assert.doesNotThrow(() => assertMapOverlays(measure(measureMapOverlays, map())));
  // The pill and the key strip moved with the panel only as far as it was mid-slide: 24 px short.
  assert.throws(() => assertMapOverlays(measure(measureMapOverlays, map({ panel: whatsNew, stats: "344,8,300,30", legend: "344,660,470,32" }))), /div\.map-stats is not inside the free part/);
  assert.doesNotThrow(() => assertMapOverlays(measure(measureMapOverlays, map({ panel: whatsNew, stats: "368,8,300,30", legend: "368,660,446,32" }))));
  // A bottom sheet leaves the strip above it; a panel over the whole canvas leaves nothing to place.
  const sheet = `<div class="map-inspector-panel"><aside class="map-inspector" style="position:absolute" data-rect="0,400,900,300"></aside></div>`;
  assert.throws(() => assertMapOverlays(measure(measureMapOverlays, map({ panel: sheet }))), /map-legend is not inside/);
  assert.doesNotThrow(() => assertMapOverlays(measure(measureMapOverlays, map({ panel: `<aside class="map-library" style="position:absolute" data-rect="0,0,900,700"></aside>` }))));
});
