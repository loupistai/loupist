import assert from "node:assert/strict";
import { exerciseComposerDock, setComposerValue } from "../e2e/composer-dock-contract.mjs";
import { inspectRendered, settleRendered } from "../e2e/rendered-invariants.mjs";

const composer = "textarea[data-chat-composer]";
const report = '[data-deep-research-after][data-outcome="finished"]';
const plan = "[data-deep-research-plan]";
const learn = "[data-deep-research-keep-learning]";
const title = '[data-testid="loupist-chat-button"][data-thread-id="preview-chat"]';
const notification = '[data-testid="update-notification-card"]';
const update = ".update-card";
const pause = () => new Promise(resolve => setTimeout(resolve, 35));

const queuedSteer = '.message.user[data-steer-state="queued"]';
const deliveredSteer = '.message.user[data-steer-state="delivered"]';
const steerPrefix = '[data-answer-segment="prefix"]';
const steerFinal = '[data-answer-segment="final"]';
const composerSteer = "[data-composer-steer]";

async function inspectSteerBubble({ probe, js }, selector, border) {
  await probe({ kind: "container", root: selector });
  const bubble = await js((selector) => {
    const el = document.querySelector(selector);
    const style = getComputedStyle(el.querySelector(".message-content"));
    const rgb = (color) => color.match(/[\d.]+/g).slice(0, 3).map(Number);
    const luminance = (components) => components.map((value) => value / 255)
      .map((channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
      .reduce((total, channel, index) => total + channel * [0.2126, 0.7152, 0.0722][index], 0);
    const contrast = (foreground, background) => {
      const light = luminance(foreground);
      const dark = luminance(background);
      return (Math.max(light, dark) + 0.05) / (Math.min(light, dark) + 0.05);
    };
    const canvas = rgb(getComputedStyle(el.closest(".message-scroll")).backgroundColor);
    const opacity = Number(style.opacity);
    const overCanvas = (components) => components.map((component, index) => opacity * component + (1 - opacity) * canvas[index]);
    const caption = el.querySelector(".steer-meta");
    return {
      rightGap: el.closest(".turn").getBoundingClientRect().right - el.getBoundingClientRect().right,
      border: style.borderLeftStyle,
      leftWidth: parseFloat(style.borderLeftWidth),
      opacity,
      textContrast: contrast(overCanvas(rgb(style.color)), overCanvas(rgb(style.backgroundColor))),
      captionContrast: caption ? contrast(rgb(getComputedStyle(caption).color), canvas) : null,
      obsolete: document.querySelectorAll(".chat-guiding, .chat-steer-card").length,
    };
  }, selector);
  assert.ok(Math.abs(bubble.rightGap) <= 2, `Steer misses right edge: ${JSON.stringify(bubble)}`);
  assert.equal(bubble.border, border);
  assert.ok(bubble.leftWidth <= 1);
  assert.equal(bubble.opacity, border === "dashed" ? 0.78 : 1);
  assert.equal(bubble.obsolete, 0);
  assert.ok(bubble.textContrast >= 4.5 && (bubble.captionContrast === null || bubble.captionContrast >= 4.5),
    `Steer text contrast is too low: ${JSON.stringify(bubble)}`);
}

async function inspectOrderedSteer(ui, finalState) {
  const { probe, js, cell, wait } = ui;
  await wait(`${steerFinal} .turn-footer[data-state="${finalState}"]`);
  await wait(`${steerFinal} .message-content p:not(:empty)`);
  await inspectSteerBubble(ui, deliveredSteer, "solid");
  await probe({ kind: "copy", root: steerPrefix, includes: cell.locale === "ko" ? "한울정밀 영업이익률" : "Hanul Precision’s operating margin" });
  await probe({ kind: "copy", root: steerFinal, includes: cell.locale === "ko" ? "재고일수 비교" : "Inventory days" });
  const measurements = await js((prefix, steer, final) => {
    const [before, bubble, after] = [prefix, steer, final].map((selector) => document.querySelector(selector));
    const bounds = (node) => node.getBoundingClientRect();
    const turn = bubble.closest(".turn");
    return {
      inOrder: bounds(before).bottom <= bounds(bubble).top && bounds(bubble).bottom <= bounds(after).top,
      footers: turn.querySelectorAll(".turn-footer").length,
      caption: Boolean(bubble.querySelector(".steer-meta")),
      replacement: turn.textContent.includes("\uFFFD"),
      top: bounds(bubble).top - bounds(turn).top,
      nextTop: bounds(after).top - bounds(turn).top,
    };
  }, steerPrefix, deliveredSteer, steerFinal);
  assert.ok(measurements.inOrder, `Steer timeline is out of order: ${JSON.stringify(measurements)}`);
  assert.equal(measurements.footers, 1);
  assert.equal(measurements.caption, false);
  assert.equal(measurements.replacement, false);
  return measurements;
}

async function inspectSaveRow({ js, probe, scroll, snapshot }, selector) {
  await scroll(selector);
  if (selector.endsWith(".chat-receipt")) {
    // Receipt lines clip the decorative separator before the first item in each line.
    const clipped = await js(selector => {
      const root = document.querySelector(selector);
      const bounds = root.getBoundingClientRect();
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let text; (text = walker.nextNode());) {
        if (!text.textContent.trim() || text.parentElement.closest('[aria-hidden="true"],.sr-only')) continue;
        const range = document.createRange();
        range.selectNodeContents(text);
        if ([...range.getClientRects()].some(rect => rect.width && (rect.left < bounds.left - 1 || rect.right > bounds.right + 1)))
          return text.textContent;
      }
      return null;
    }, selector);
    assert.equal(clipped, null, `Clipped text in ${selector}`);
  } else {
    await probe({ kind: "container", root: selector });
  }
  await inspectPaintedBars(js, selector);
  await inspectLeftEdge({ js, snapshot }, selector);
}

async function inspectPaintedBars(js, selector) {
  const bars = await js(selector => {
    const row = document.querySelector(selector);
    const painted = color => color !== "transparent" && color !== "rgba(0, 0, 0, 0)";
    const bars = [];
    for (const el of [row, ...row.querySelectorAll("*")]) {
      if (!el.getClientRects().length) continue;
      for (const pseudo of [null, "::before", "::after"]) {
        const s = getComputedStyle(el, pseudo);
        if (s.visibility === "hidden" || s.display === "none" || Number(s.opacity) === 0 ||
          (pseudo && ["none", "normal"].includes(s.content))) continue;
        const border = parseFloat(s.borderLeftWidth) > parseFloat(s.borderRightWidth) && painted(s.borderLeftColor);
        const strip = parseFloat(s.width) <= 5 && parseFloat(s.height) >= 8 &&
          (painted(s.backgroundColor) || s.backgroundImage !== "none" || s.boxShadow !== "none");
        if (border || strip) bars.push([el.className, pseudo, s.cssText]);
      }
    }
    return bars;
  }, selector);
  assert.deepEqual(bars, [], `Painted left bar in ${selector}`);
}

async function inspectLeftEdge({ js, snapshot }, selector) {
  // A gradient or inset shadow can paint a rule without a DOM node or a border.
  const clip = await js(selector => {
    const rect = document.querySelector(selector).getBoundingClientRect();
    const y = Math.max(0, Math.ceil(rect.top));
    return { x: Math.max(0, Math.floor(rect.left) - 2), y, width: 12,
      height: Math.floor(Math.min(innerHeight, rect.bottom)) - y, scale: 1 };
  }, selector);
  assert.ok(clip.height > 0);
  const image = await snapshot(clip);
  const streak = await js(async (data, clip, selector) => {
    const root = document.querySelector(selector);
    const excluded = [...root.querySelectorAll("svg,button,a")].map(el => el.getBoundingClientRect());
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node; (node = walker.nextNode());) {
      if (!node.textContent.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      excluded.push(...range.getClientRects());
    }
    const img = new Image();
    img.src = `data:image/png;base64,${data}`;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.width;
    canvas.height = img.height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    const pixels = ctx.getImageData(0, 0, img.width, img.height).data;
    const scale = img.width / clip.width;
    const color = (x, y) => (y * img.width + x) * 4;
    let longest = 0;
    for (let x = Math.ceil(scale); x < img.width - Math.ceil(3 * scale); x++) {
      let run = 0;
      for (let y = 0; y < img.height; y++) {
        const px = clip.x + (x + 0.5) / scale, py = clip.y + (y + 0.5) / scale;
        const excludedPixel = excluded.some(r => r.left - 1 <= px && r.right + 1 >= px && r.top - 1 <= py && r.bottom + 1 >= py);
        const at = color(x, y), left = color(0, y), right = color(img.width - 1, y);
        const differs = peer => [0, 1, 2].some(c => Math.abs(pixels[at + c] - pixels[peer + c]) > 8);
        run = !excludedPixel && differs(left) && differs(right) ? run + 1 : 0;
        longest = Math.max(longest, run);
      }
    }
    return longest / scale;
  }, image, clip, selector);
  assert.ok(streak < 7, `Painted ${streak}px vertical stripe at the left of ${selector}`);
}

async function assertPlainSides(js, selector) {
  const surfaces = await js(selector => [...document.querySelectorAll(selector)].map(element => {
    const style = getComputedStyle(element);
    return {
      left: [style.borderLeftWidth, style.borderLeftColor],
      right: [style.borderRightWidth, style.borderRightColor],
      pseudo: ["::before", "::after"].map(part => getComputedStyle(element, part).content),
    };
  }), selector);
  assert.ok(surfaces.length, `No rendered surfaces for ${selector}`);
  for (const surface of surfaces) {
    assert.deepEqual(surface.left, surface.right);
    assert.deepEqual(surface.pseudo, ["none", "none"]);
  }
}

async function assertAttentionSurface(js, selector) {
  await assertPlainSides(js, selector);
  const sideShadows = await js(selector => [...document.querySelectorAll(selector)].flatMap(element => {
    const shadows = getComputedStyle(element).boxShadow.split(/,(?![^(]*\))/u);
    return shadows.filter(shadow => shadow.includes("inset") && parseFloat(shadow.match(/-?[\d.]+px/u)?.[0] ?? "0") !== 0);
  }), selector);
  assert.deepEqual(sideShadows, [], selector);
}

async function inspectResearchChrome({ js, probe }, root) {
  await inspectPaintedBars(js, root);
  await assertPlainSides(js, root);
  await probe({ kind: "container", root });
  await probe({ kind: "hit", root: "button[data-attention-entry]" });
  const notices = await js(() => {
    const notice = document.querySelector(".composer-shell .composer-disclosure")?.innerText.trim();
    if (!notice) return 0;
    return document.body.innerText.split(notice).length - 1;
  });
  assert.equal(notices, 1, "One visible disclosure under the composer");
}

export const renderedScenarios = new Map([
  ["panel-dock-chart", async ({ cell, click, js, wait }) => {
    await wait(".workspace-work-tab .artifact-chart-shell canvas");
    if (cell.size === "700x560") {
      assert.equal(await js(() => !!document.querySelector(".workspace-dock-options")), false);
      return;
    }
    await click(".workspace-dock-options");
    await wait("[data-workspace-expand]");
    await click("[data-workspace-expand]");
    const selector = ".artifact-panel[data-expanded] .artifact-chart-shell";
    await wait(selector);
    const { width, height } = await js(selector => {
      const { width, height } = document.querySelector(selector).getBoundingClientRect();
      return { width, height };
    }, selector);
    assert.ok(width > 720 && width <= 1200, `Expanded chart width: ${width}`);
    assert.ok(Math.abs(height - width * 9 / 16) <= 1, `Expanded chart frame: ${width} × ${height}`);
  }],
  ["research-live-header", async ui => {
    const root = "[data-deep-research-header]";
    await inspectResearchChrome(ui, root);
    const controls = ".deep-research-header-title, [role=timer], button";
    await ui.probe({ kind: "container", root, controls, count: 4, inViewport: true });
    await ui.probe({ kind: "copy", root: root + " [data-deep-research-step]" });
    await ui.js(() => window.dispatchEvent(new Event("preview:research-question")));
    await ui.wait(root + "[data-paused] button[data-deep-research-waiting]");
    await ui.probe({ kind: "container", root, controls, count: 5, inViewport: true });
    await ui.click(root + " [data-deep-research-waiting]");
    assert.ok(await ui.js(() => document.activeElement?.classList.contains("question-card")));
  }],
  ["bot-handoff-batch", async ui => {
    const root = ".handoff-batch";
    await inspectResearchChrome(ui, root);
    assert.ok(await ui.js(() => !document.querySelector(".handoff-batch").open));
    await ui.scroll(root + " > summary");
    await ui.click(root + " > summary");
    await ui.wait(root + "[open] ul");
    await inspectPaintedBars(ui.js, root);
    await ui.probe({ kind: "container", root: root + " ul", controls: "button", count: 12 });
    await assertAttentionSurface(ui.js, root + " .message-schedule-open");
    const statuses = await ui.js(() => [...document.querySelectorAll(".handoff-batch [data-status]")].map(el => el.dataset.status));
    assert.deepEqual(statuses, Array.from({ length: 12 }, (_, i) => ["done", "created", "running", "failed", "stopped"][i % 5]));
    await ui.probe({ kind: "copy", root: ".handoff-batch-heading", includes: ui.cell.locale === "ko" ? "전체 12개 중 7개 종료" : "7 of 12 ended" });
    const compare = root + " .bot-quiet-action";
    await ui.scroll(compare);
    await ui.click(compare);
    // The page callback only sees its own arguments, so pass the selector in.
    const readComposer = () => ui.js(selector => document.querySelector(selector).value, composer);
    const empty = await readComposer();
    const sessions = "handoff-0, handoff-5, handoff-10";
    assert.ok(empty.includes(sessions), empty);
    assert.ok(!empty.includes("handoff-11"));
    const notes = "Unsent research notes. Keep my original question and figures. “Q3 margin”";
    assert.ok(!empty.includes(notes));
    await ui.type(composer, notes);
    assert.equal(await readComposer(), notes);
    await ui.click(compare);
    const kept = await readComposer();
    assert.ok(kept.startsWith(`${notes}\n\n`), kept);
    assert.ok(kept.includes(sessions), kept);
    assert.ok(!kept.includes("handoff-11"));
  }],
  ["research-limit-report", async ui => {
    const root = '[data-deep-research-after][data-outcome="limit"]';
    await inspectResearchChrome(ui, root);
    const opener = root + " [data-deep-research-report] button";
    await ui.scroll(opener);
    await ui.click(opener);
    await ui.wait("#workspace-panel .artifact-markdown");
    const back = "[data-back-to-summary]";
    if (ui.cell.size === "700x560") {
      await ui.click(back);
      await ui.wait("#workspace-panel", false);
      assert.ok(await ui.js(selector => document.activeElement === document.querySelector(selector), opener));
    } else {
      assert.equal(await ui.js(selector => document.querySelectorAll(selector).length, back), 0);
    }
  }],
  ["chat-durable-save", async ui => {
    const { cell, click, js, probe, scroll, key, wait } = ui;
    const row = id => `[data-message-id="${id}"] .chat-receipt`;
    const pending = `${row("retry")} [data-save-pending]`;
    const again = `${pending} [data-save-again]`;
    const discard = `${pending} [data-save-discard]`;
    const ko = cell.locale === "ko";
    for (const name of ["reset", "expired", "unavailable", "applied"]) await inspectSaveRow(ui, row(name));
    await inspectSaveRow(ui, '[data-message-id="applied"] [data-streamdown="blockquote"]');
    for (const [id, disclosure] of [["question-applied", ".message-handoff-note"], ["question-expired", ".chat-scheduled-request"]]) {
      const root = `[data-message-id="${id}"] ${disclosure}`;
      await scroll(`${root} > summary`);
      await click(`${root} > summary`);
      await inspectSaveRow(ui, `${root} > .ui-disclosure-body`);
    }
    const ledger = '[data-message-id="applied"] .turn-ledger';
    for (const toggle of [".turn-ledger-toggle", '[data-trail-kind="web"] > .trail-fold']) {
      await scroll(`${ledger} ${toggle}`);
      await click(`${ledger} ${toggle}`);
    }
    await inspectSaveRow(ui, `${ledger} .chat-progress-items`);
    for (const name of ["queue", "failure"]) {
      const retry = `${row(name)} [data-save-again]`;
      await scroll(retry);
      await click(retry);
      const status = `${row(name)} [role="${name === "queue" ? "status" : "alert"}"]`;
      if (name === "queue") await wait(`${row(name)} [data-save-pending]:has([data-save-again]:disabled):has([data-save-discard]:enabled)`);
      await wait(status);
      await probe({ kind: "copy", root: status, includes: name === "queue"
        ? (ko ? "대기열에 추가했습니다" : "Memory save queued")
        : (ko ? "다시 시도할 수 있습니다" : "Try again") });
      await wait(`${retry}${name === "queue" ? ":disabled" : ":enabled"}`);
      await inspectSaveRow(ui, row(name));
    }
    for (const name of ["saving", "waiting"]) await inspectSaveRow(ui, `[data-message-id="${name}"] .reply-saving`);
    const blocker = '[data-message-id="waiting"] .reply-saving';
    await probe({ kind: "copy", root: blocker, includes: ko ? "현금흐름 검토" : "Cash flow review" });
    await probe({ kind: "hit", root: `${blocker} .turn-live-skip` });
    await inspectSaveRow(ui, row("retry"));
    await scroll(pending);
    await probe({ kind: "copy", root: pending, includes: ko ? "답변은 저장했습니다." : "Answer saved." });
    await probe({ kind: "container", root: pending, controls: "button", count: 2 });
    for (const [control, label] of [[again, ko ? "다시 저장" : "Save again"], [discard, ko ? "저장 취소" : "Discard"]]) {
      await probe({ kind: "hit", root: control });
      await probe({ kind: "copy", root: control, includes: label });
    }
    await js(selector => document.querySelector(selector).focus(), again);
    await key("Tab", 9);
    await wait(`${discard}:focus-visible`);
    await click(again);
    await wait(pending, false);
    await wait(`${row("retry")} [data-receipt="memory-summary"]`);
    await inspectSaveRow(ui, row("retry"));
    await probe({ kind: "copy", root: row("retry"), includes: ko ? "저장되지 않은 항목 1개" : "1 item not saved" });
    await wait(`${row("retry")} .memory-item-outcomes`, false);
    await scroll(`${row("retry")} .memory-summary-trigger`);
    await click(`${row("retry")} .memory-summary-trigger`);
    await inspectSaveRow(ui, row("retry"));
    await probe({ kind: "copy", root: `${row("retry")} [data-item-outcome="moved"]`, includes: ko ? "답변 이후 변경됨" : "Changed since this reply" });
    await probe({ kind: "container", root: `${row("retry")} .memory-item-outcomes` });
    await scroll(`${row("retry")} [data-receipt="saved:Source"] button`);
    await click(`${row("retry")} [data-receipt="saved:Source"] button`);
    await inspectSaveRow(ui, '[data-message-id="retry"] .memory-update-changes');
    const finishDiscard = `${row("discard")} [data-save-discard]`;
    await scroll(finishDiscard);
    await js(selector => document.querySelector(selector).focus(), `${row("discard")} [data-save-again]`);
    await key("Tab", 9);
    await wait(`${finishDiscard}:focus-visible`);
    await key("Enter", 13);
    await wait(`${row("discard")} [data-save-not-kept="discarded"]`);
    await inspectSaveRow(ui, row("discard"));
  }],
  ["map-relationships", async ({ js, wait, probe, scroll }) => {
    await wait(".map-relationships .map-relationship-chip[data-lens]");
    const chips = await js(() => [...document.querySelectorAll(".map-relationship-chip")].map(chip => {
      const css = getComputedStyle(chip);
      return { name: chip.textContent, disputed: chip.hasAttribute("data-status"), lens: chip.hasAttribute("data-lens"),
        edges: ["Top", "Right", "Bottom", "Left"].map(side => [css[`border${side}Style`], css[`border${side}Width`]]) };
    }));
    assert.ok(chips.some(chip => chip.disputed) && chips.some(chip => chip.lens));
    for (const chip of chips) {
      const expected = chip.lens ? "dotted" : chip.disputed ? "dashed" : "solid";
      assert.ok(chip.edges.every(([style, width]) => style === expected && width === chip.edges[0][1] && parseFloat(width) > 0),
        `Relationship outlines differ for ${chip.name}: ${JSON.stringify(chip.edges)}`);
    }
    const disputed = '.map-relationship-chip[data-status="disputed"]';
    await scroll(disputed);
    await probe({ kind: "hit", root: disputed });
  }],
  ["chat-steer-queued", async (ui) => {
    const { js, cell, probe, wait } = ui;
    await inspectSteerBubble(ui, queuedSteer, "dashed");
    await probe({ kind: "copy", root: `${queuedSteer} .steer-meta`, includes: cell.locale === "ko" ? "대기 중 · 다음 단계에 반영" : "Queued · applies next step" });
    await probe({ kind: "container", root: ".chat-pending-card" });
    assert.ok(await js((steer, composer, queued) => {
      const guide = document.querySelector(steer);
      const field = document.querySelector(composer);
      window.previewSteerBubble = document.querySelector(queued);
      return guide.disabled && guide.getAttribute("aria-busy") === "true" && field.value === "" && document.activeElement === field;
    }, composerSteer, composer, queuedSteer));
    const position = (selector) => js((selector) => {
      const bubble = document.querySelector(selector);
      const bounds = bubble.getBoundingClientRect();
      return { viewport: bounds.top, turn: bounds.top - bubble.closest(".turn").getBoundingClientRect().top };
    }, selector);
    const before = await position(queuedSteer);
    await js(() => window.dispatchEvent(new Event("preview:deliver-steer")));
    await wait(deliveredSteer);
    const live = await inspectOrderedSteer(ui, "live");
    const after = await position(deliveredSteer);
    assert.ok(Math.abs(after.turn - before.turn) <= 1 && Math.abs(after.viewport - before.viewport) <= 1,
      `Delivery moved the steer bubble: ${JSON.stringify({ before, after })}`);
    assert.ok(await js((selector) => document.querySelector(selector) === window.previewSteerBubble, deliveredSteer), "Delivery replaced the queued bubble node");
    await js(() => window.dispatchEvent(new Event("preview:complete-steer")));
    const complete = await inspectOrderedSteer(ui, "settled");
    assert.ok(await js((selector) => document.querySelector(selector) === window.previewSteerBubble, deliveredSteer), "Completion replaced the delivered bubble node");
    assert.equal(complete.top, live.top);
    assert.equal(complete.nextTop, live.nextTop);
  }],
  ["chat-steer-ordered", async (ui) => {
    await inspectOrderedSteer(ui, "settled");
  }],
  ["schedule-empty", async ({ cell, click, js, scroll, wait }) => {
    const starter = "[data-schedule-morning-starter]";
    await assertPlainSides(js, ".schedule-option");
    const cards = await js(() => [...document.querySelectorAll(".schedule-option")].map(card => {
      const { left, top, width } = card.getBoundingClientRect();
      return { left, top, width };
    }));
    assert.equal(cards.length, 2);
    const [first, second] = cards;
    assert.ok(first.width > 0 && Math.abs(first.width - second.width) < 1, JSON.stringify(cards));
    if (cell.size === "700x560") {
      assert.equal(first.left, second.left);
      assert.ok(second.top > first.top, JSON.stringify(cards));
    } else {
      assert.equal(first.top, second.top);
      assert.ok(second.left > first.left, JSON.stringify(cards));
    }
    await scroll(starter);
    await click(starter);
    const task = '[data-schedule-section="research"] + [data-schedule-task][data-kind="custom"]';
    await wait(task);
    await assertPlainSides(js, task);
    await click(`${task} button`);
    await wait(".schedule-task-detail");
    await assertPlainSides(js, ".schedule-task-detail");
    assert.equal(await js(() => document.querySelector(".schedule-task-detail h2").textContent),
      cell.locale === "ko" ? "아침 밤새 변화 요약" : "Morning overnight summary");
  }],
  ["schedule-dialog", async ({ js, probe }) => {
    await assertPlainSides(js, ".schedule-task-detail");
    const controls = ".schedule-task-detail [data-schedule-run-now]";
    await probe({ kind: "hit", root: controls });
    const title = await js(() => document.querySelector(".schedule-task-detail h2").textContent);
    assert.ok(title.trim(), "The saved legacy task should have a title");
  }],
  ["bot-intraday-check", async ({ cell, js, scroll, wait }) => {
    const card = ".message-schedule .trigger-review";
    await wait(`${card} .message-schedule-actions button:not(:disabled)`);
    await scroll(`${card} .message-schedule-actions`);
    const result = await js(selector => {
      const root = document.querySelector(selector);
      const buttons = [...root.querySelectorAll(".message-schedule-actions button")];
      return {
        bars: root.closest("article").querySelectorAll(".message-schedule-actions").length,
        labels: buttons.map(button => button.textContent.trim()),
        reachable: buttons.every(button => {
          const r = button.getBoundingClientRect();
          return button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
        }),
        paired: [...root.querySelectorAll(".schedule-check-args dt")].every(label => {
          const value = label.nextElementSibling.getBoundingClientRect();
          return value.left >= label.getBoundingClientRect().right - 1;
        }),
        text: root.textContent,
      };
    }, card);
    assert.equal(result.bars, 1);
    assert.ok(result.reachable && result.paired, JSON.stringify(result));
    assert.ok(result.labels.includes(cell.locale === "ko" ? "나중에" : "Not now"), JSON.stringify(result.labels));
    assert.doesNotMatch(result.text, /\(\)/u);
  }],
  ["schedule-check-awaiting", async ({ cell, click, escape, js, probe, wait }) => {
    await assertPlainSides(js, ".schedule-task");
    await assertPlainSides(js, '.schedule-task[data-current="true"]');
    await assertPlainSides(js, ".schedule-detail-card");
    await assertPlainSides(js, ".schedule-task-detail");

    const metrics = await js(() => {
      const detail = document.querySelector(".schedule-task-detail");
      const list = document.querySelector(".schedule-list");
      const actionRow = detail.querySelector(".schedule-task-actions");
      const buttons = [...actionRow.querySelectorAll("button")].map(btn => ({
        text: btn.textContent?.trim() ?? "",
        top: btn.getBoundingClientRect().top,
        bottom: btn.getBoundingClientRect().bottom,
      }));
      const summaryText = detail.querySelector(".schedule-summary-card")?.textContent ?? "";
      return {
        hasBackButton: Boolean(detail.querySelector(":scope > .briefings-back")),
        listInert: list?.hasAttribute("inert") ?? false,
        listHidden: list?.getAttribute("aria-hidden") === "true",
        overflowX: detail.scrollWidth > detail.clientWidth,
        buttons,
        summaryText,
      };
    });

    assert.equal(metrics.overflowX, false, `Horizontal overflow in detail: ${JSON.stringify(metrics)}`);
    assert.equal(metrics.buttons.length, 3, `Expected max 2 action buttons + overflow menu: ${JSON.stringify(metrics.buttons)}`);
    assert.ok(!metrics.buttons.some(btn => /Run now|지금 실행/u.test(btn.text)), `Run now must not appear while awaiting confirmation: ${JSON.stringify(metrics.buttons)}`);
    assert.doesNotMatch(metrics.summaryText, /Band percent|변동 폭 기준|Reads:|읽는 것|—/u);
    assert.match(metrics.summaryText, cell.locale === "ko"
      ? /삼성전자에 관한 사실이 끝나거나, 다시 유효해지거나, 상충되거나, 렌즈 섹션이 오래되었을 때/u
      : /A fact about Samsung Electronics ended, is current again or is contradicted, or a Lens section went out of date/u);

    if (cell.size === "700x560") {
      assert.equal(metrics.hasBackButton, true, "Narrow view must show <- Schedule back button");
      assert.equal(metrics.listInert, true, "Covered narrow list must be inert");
      assert.equal(metrics.listHidden, true, "Covered narrow list must be aria-hidden");
      await probe({ kind: "hit", root: ".schedule-task-detail > .briefings-back" });
      await click(".schedule-task-detail > .briefings-back");
      await wait(".schedule-list:not([inert])");
      await click('[data-schedule-task][data-status="awaiting"] .schedule-task-summary');
      await wait('.schedule-task-detail [data-trigger-state="proposed"]');
    } else {
      assert.equal(metrics.hasBackButton, false, "Desktop split view must hide <- Schedule back button");
      assert.equal(metrics.listInert, false, "Desktop split list must stay interactive");
      const tops = metrics.buttons.map(btn => btn.top);
      assert.ok(Math.max(...tops) - Math.min(...tops) <= 4, `Action buttons must align on one row: ${JSON.stringify(metrics.buttons)}`);
    }

    assert.ok(await js(() => {
      const heading = document.querySelector(".schedule-task-detail h2");
      heading.focus();
      return document.activeElement === heading;
    }), "Escape should start in the detail");
    await escape();
    await wait(".schedule-task-detail", false);
    await wait(".schedule-list:not([inert])");
    await wait('[data-schedule-task][data-status="awaiting"] .schedule-task-summary:focus');
  }],
  ...[["chat-question-card", ".question-card", ".question-card-options"], ["chat-approval-card", ".approval-card", ".approval-card-actions"]].map(([scenario, selector, group]) => [
    scenario, async ({ js, probe, scroll }) => {
      await assertAttentionSurface(js, selector);
      const count = await js(group => document.querySelectorAll(`${group} > button`).length, group);
      assert.ok(count >= 2);
      for (let i = 1; i <= count; i++) {
        const button = `${group} > button:nth-of-type(${i})`;
        await scroll(button);
        await probe({ kind: "hit", root: button });
      }
    },
  ]),
  ["bot-attention-handoff", async ({ probe, click, wait, js, escape, scroll, move }) => {
    const item = '.needs-attention-item:has([data-kind="handoffQuestion"])';
    const dismiss = `${item} .needs-attention-dismiss`;
    const post = '[data-message-id="bot-handoff-preview"]';
    const entry = "[data-attention-entry]";
    await assertAttentionSurface(js, entry);
    await click(entry);
    await wait(item);
    await assertAttentionSurface(js, item);
    await assertAttentionSurface(js, `${item} .needs-attention-row`);
    await scroll(item);
    await probe({ kind: "container", root: item });
    const target = await probe({ kind: "hit", root: dismiss });
    await move(target.x, target.y);
    await click(dismiss);
    await wait(`${post} [data-handoff-outcome="declined"]`);
    await escape();
    const state = await js(({ item, post }) => {
      const card = document.querySelector(post);
      const badge = card.querySelector("[data-handoff-outcome]");
      const { width, height } = badge.getBoundingClientRect();
      return {
        waiting: Boolean(document.querySelector(item) || document.querySelector(".bot-needs-you")),
        text: card.innerText,
        width, height,
        borders: [card, card.querySelector(".message-content"), badge].map(element => {
          const style = getComputedStyle(element);
          return [style.borderLeftWidth, style.borderRightWidth];
        }),
      };
    }, { item, post });
    assert.equal(state.waiting, false, JSON.stringify(state));
    assert.doesNotMatch(state.text, /Which day should I check|어느 요일에 확인할까요/u);
    assert.ok(state.width > state.height && state.height > 0, JSON.stringify(state));
    for (const [left, right] of state.borders) assert.equal(left, right, JSON.stringify(state));
  }],
  ["bot-discard-layout", async ({ cell, js, wait }) => {
    const grid = '[data-surface="bot"] [data-turn-latest] .grid-card';
    await wait(`${grid} table`);
    const measure = () => js(() => {
      const thread = document.querySelector('.message-scroll[data-surface="bot"]');
      const turn = thread.querySelector("[data-turn-latest]");
      return {
        top: thread.scrollTop,
        limit: thread.scrollHeight - thread.clientHeight,
        height: turn.getBoundingClientRect().height,
        reserve: turn.hasAttribute("data-turn-reserve"),
        gridHeight: turn.querySelector(".grid-card")?.getBoundingClientRect().height,
      };
    });
    const initial = await measure();
    assert.ok(initial.gridHeight > 200 && initial.limit > 120, JSON.stringify(initial));
    assert.equal(initial.reserve, false);
    await js(() => {
      const thread = document.querySelector('.message-scroll[data-surface="bot"]');
      thread.dispatchEvent(new WheelEvent("wheel", { deltaY: -80, bubbles: true }));
      thread.scrollTop = thread.scrollHeight - thread.clientHeight - 80;
      thread.dispatchEvent(new Event("scroll"));
    });
    await wait(".chat-status-pill-jump");
    const before = await measure();
    assert.ok(before.limit - before.top > 12 && before.limit - before.top < initial.gridHeight / 2, JSON.stringify(before));
    await js(() => window.dispatchEvent(new Event("preview:discard-bot-artifact")));
    await wait('[data-surface="bot"] [data-turn-latest]:has(.message-run-state[data-kind="stopped"]):not(:has(.grid-card))');
    const after = await measure();
    cell.discardLayout = { before, after };
    assert.equal(after.reserve, false);
    assert.ok(after.height >= before.height - 1 && after.limit >= before.limit - 1, JSON.stringify({ before, after }));
    assert.ok(Math.abs(after.top - before.top) <= 2, JSON.stringify({ before, after }));
  }],
  ["composer-dock-contract", async (ui) => exerciseComposerDock(ui, "dock-context.md")],
  ["composer-research-docked", async ({ probe, click, wait, js, type, cell, resize, escape }) => {
    const group = '.composer [data-slot="input-group"]';
    const body = ".composer .composer-body";
    const footer = ".composer .composer-footer";
    const addBtn = ".composer .composer-add-trigger";
    const deepMenuItem = "[data-deep-research-item]";
    const toggle = "[data-deep-research-toggle]";
    const chip = "[data-deep-research-chip]";
    const minutesBtn = "[data-deep-research-minutes]";
    const removeBtn = "[data-deep-research-remove]";
    const modelBtn = ".composer .composer-model-menu";
    const submitBtn = ".composer .composer-submit";
    const stopBtn = ".composer .composer-stop-action";
    const queueBtn = ".composer .composer-queue-action";
    const steerBtn = composerSteer;
    const runHelp = ".composer-run-help";
    const recovery = ".composer-unsent-steer";
    const assertRecovery = async () => {
      await wait(runHelp, false);
      await click(steerBtn);
      await wait(queuedSteer);
      await type(composer, cell.locale === "ko" ? "새 초안" : "New draft");
      await js(() => window.dispatchEvent(new Event("preview:reject-steer")));
      await wait(recovery);
      await wait(queuedSteer, false);
      assert.equal(await bodyBorder(), "1px");
      assert.equal(await js(sel => getComputedStyle(document.querySelector(sel)).borderLeftWidth, recovery), "0px");
      await probe({ kind: "container", root: recovery });
      await probe({ kind: "hit", root: `${recovery} > button:first-of-type` });
      await click(`${recovery} > button:last-of-type`);
      await wait(recovery, false);
      assert.ok(await js(sel => document.querySelector(sel) === document.activeElement, composer));
    };

    const turnDeepOn = async () => {
      await click(addBtn);
      await wait(deepMenuItem);
      await click(deepMenuItem);
      await wait(chip);
    };

    const assertToolbarRow = async ({ deepOn, running, saving = false, stopping = false, noAccount = false, draftSendable }) => {
      await probe({ kind: "container", root: group });
      await probe({ kind: "container", root: footer });
      const enabled = [addBtn];
      if (!noAccount) {
        if (deepOn) {
          enabled.push(minutesBtn, removeBtn);
        }
        enabled.push(modelBtn);
      } else {
        enabled.push(".composer .composer-tools > .composer-model-menu:not([aria-haspopup])");
      }
      if (running) {
        if (draftSendable) {
          if (!saving && !deepOn) {
            enabled.push(steerBtn);
            const { bounds } = await probe({ kind: "hit", root: steerBtn });
            await wait(runHelp, false);
            const compact = await js(sel => getComputedStyle(document.querySelector(`${sel} .composer-run-label`)).display === "none", steerBtn);
            if (compact) assert.deepEqual([Math.round(bounds.width), Math.round(bounds.height)], [32, 32]);
          }
          enabled.push(queueBtn);
        }
        if (!stopping) enabled.push(stopBtn);
      } else if (!noAccount && draftSendable) {
        enabled.push(submitBtn);
      }
      for (const selector of enabled) await probe({ kind: "hit", root: selector });

      const expectedDisabled = [];
      if (!running && !noAccount && !draftSendable) expectedDisabled.push({ sel: submitBtn, attr: "disabled" });
      if (running && !saving && draftSendable && deepOn) expectedDisabled.push({ sel: steerBtn, attr: "disabled" });
      if (running && stopping) expectedDisabled.push({ sel: stopBtn, attr: "aria-disabled" });

      const metrics = await js((opts) => {
        const footerEl = document.querySelector(".composer .composer-footer");
        const groupEl = document.querySelector('.composer [data-slot="input-group"]');
        const promptEl = document.querySelector("textarea[data-chat-composer]");
        const footerBox = footerEl.getBoundingClientRect();
        const promptBox = promptEl.getBoundingClientRect();
        const controls = [...footerEl.querySelectorAll("button")].filter(el => el.getClientRects().length && getComputedStyle(el).visibility === "visible");
        const boxes = controls.map(el => ({
          cls: el.className,
          label: el.getAttribute("aria-label") || el.innerText.trim(),
          disabled: el.disabled || el.getAttribute("aria-disabled") === "true",
          box: el.getBoundingClientRect().toJSON(),
        }));
        const overlaps = [];
        for (let i = 0; i < boxes.length; i += 1) {
          for (let j = i + 1; j < boxes.length; j += 1) {
            const a = boxes[i].box, b = boxes[j].box;
            const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
            const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
            if (ox > 1 && oy > 1) overlaps.push([boxes[i].label, boxes[j].label, ox, oy]);
          }
        }
        const outsideFooter = boxes.filter(item =>
          item.box.left < footerBox.left - 1 || item.box.right > footerBox.right + 1 ||
          item.box.top < footerBox.top - 2 || item.box.bottom > footerBox.bottom + 2);
        const disabledChecks = opts.expectedDisabled.map(({ sel, attr }) => {
          const el = document.querySelector(sel);
          if (!el) return { sel, present: false, ok: false };
          const r = el.getBoundingClientRect();
          const inFooter = r.width > 0 && r.height > 0 && r.left >= footerBox.left - 1 && r.right <= footerBox.right + 1
            && r.top >= footerBox.top - 2 && r.bottom <= footerBox.bottom + 2;
          const isDisabled = attr === "disabled" ? Boolean(el.disabled) : el.getAttribute("aria-disabled") === "true";
          return { sel, present: true, inFooter, isDisabled, ok: inFooter && isDisabled };
        });
        const edgeHits = [];
        for (const sel of opts.rightEdgeSelectors) {
          const el = document.querySelector(sel);
          if (!el) continue;
          const r = el.getBoundingClientRect();
          const hit = document.elementFromPoint(r.right - 2, r.top + r.height / 2);
          edgeHits.push({ sel, ok: Boolean(hit && el.contains(hit)) });
        }
        let chipCheck = null;
        if (opts.deepOn) {
          const minEl = document.querySelector("[data-deep-research-minutes]");
          const remEl = document.querySelector("[data-deep-research-remove]");
          const minBox = minEl.getBoundingClientRect();
          const remBox = remEl.getBoundingClientRect();
          const visibleDur = [...minEl.querySelectorAll(".composer-deep-duration, .composer-deep-duration-short")]
            .find(el => getComputedStyle(el).display !== "none");
          let durationContained = false;
          if (visibleDur) {
            const range = document.createRange();
            range.selectNodeContents(visibleDur);
            const rects = [...range.getClientRects()].filter(r => r.width > 0 && r.height > 0);
            durationContained = rects.length > 0 && rects.every(r => r.left >= minBox.left - 1 && r.right <= minBox.right + 1);
          }
          const chevron = minEl.querySelector("svg:last-child")?.getBoundingClientRect();
          const chevronContained = Boolean(chevron && chevron.left >= minBox.left - 1 && chevron.right <= minBox.right + 1);
          const minRightHit = document.elementFromPoint(minBox.right - 2, minBox.top + minBox.height / 2);
          const remLeftHit = document.elementFromPoint(remBox.left + 2, remBox.top + remBox.height / 2);
          chipCheck = {
            durationContained,
            chevronContained,
            disjointBoundary: Boolean(minRightHit && minEl.contains(minRightHit) && remLeftHit && remEl.contains(remLeftHit)),
            gapPx: remBox.left - minBox.right,
          };
        }
        const steerEl = document.querySelector(".composer .composer-steer-action");
        return {
          editorAboveFooter: promptBox.bottom <= footerBox.top + 1,
          cardHeight: groupEl.getBoundingClientRect().height,
          footerBottom: footerBox.bottom,
          overlaps,
          outsideFooter,
          allHaveAriaLabel: boxes.every(item => item.label.length > 0),
          disabledChecks,
          edgeHits,
          chipCheck,
          steerPresent: Boolean(steerEl),
        };
      }, {
        deepOn,
        expectedDisabled,
        rightEdgeSelectors: running
          ? [...(draftSendable ? [queueBtn] : []), ...(!stopping ? [stopBtn] : [])]
          : !noAccount && draftSendable ? [submitBtn] : [],
      });

      assert.ok(metrics.editorAboveFooter, `Editor must sit above footer: ${JSON.stringify(metrics)}`);
      assert.deepEqual(metrics.overlaps, [], `Toolbar controls overlapped: ${JSON.stringify(metrics.overlaps)}`);
      assert.deepEqual(metrics.outsideFooter, [], `Toolbar controls escaped footer: ${JSON.stringify(metrics.outsideFooter)}`);
      assert.ok(metrics.allHaveAriaLabel, "Every visible toolbar button must keep an accessible name");
      for (const check of metrics.disabledChecks) assert.ok(check.ok, `Disabled control geometry/state failed: ${JSON.stringify(check)}`);
      for (const edge of metrics.edgeHits) assert.ok(edge.ok, `Rightmost edge of ${edge.sel} was covered`);
      if (metrics.chipCheck) {
        assert.ok(metrics.chipCheck.durationContained, `Deep duration text clipped: ${JSON.stringify(metrics.chipCheck)}`);
        assert.ok(metrics.chipCheck.chevronContained, `Deep chevron clipped: ${JSON.stringify(metrics.chipCheck)}`);
        assert.ok(metrics.chipCheck.disjointBoundary, `Minutes and remove hit boundaries collided: ${JSON.stringify(metrics.chipCheck)}`);
      }
      if (running && saving) {
        assert.equal(metrics.steerPresent, false, "Guide must be omitted while saving to Memory");
      }
      return metrics;
    };

    await wait(addBtn);
    const hasOffToggle = await js(sel => Boolean(document.querySelector(sel)), toggle);
    assert.equal(hasOffToggle, false, "OFF-state Deep research toggle pill must not render in Row 2 by default");
    const bodyBorder = () => js(sel => getComputedStyle(document.querySelector(sel)).borderTopWidth, body);
    assert.equal(await bodyBorder(), "0px", "Empty Band 0 must draw no top hairline divider");

    if (cell.size === "700x560") {
      const resting = await assertToolbarRow({ deepOn: false, running: false, draftSendable: false });
      assert.ok(resting.cardHeight <= 96, `Resting 2-row card exceeded 96px: ${resting.cardHeight}`);

      // Idle OFF <-> ON swap via + menu with identical draft keeps card height within <= 1px.
      await type(composer, cell.locale === "ko" ? "한울정밀 영업이익률을 비교해 줘" : "Compare Hanul Precision margins");
      const idleOff = await assertToolbarRow({ deepOn: false, running: false, draftSendable: true });
      await turnDeepOn();
      const onStyle = await js(sel => {
        const s = getComputedStyle(document.querySelector(sel));
        return { borderTop: s.borderTopWidth, bg: s.backgroundColor, color: s.color };
      }, chip);
      assert.equal(onStyle.borderTop, "1px", `ON chip must draw an accent border: ${JSON.stringify(onStyle)}`);
      const idleOn = await assertToolbarRow({ deepOn: true, running: false, draftSendable: true });
      assert.ok(Math.abs(idleOn.cardHeight - idleOff.cardHeight) <= 1,
        `Idle OFF->ON shifted card height by more than 1px: ${idleOff.cardHeight} -> ${idleOn.cardHeight}`);

      // Band 0 hairline divider checks: attachment-only, private-only, as-of-only.
      await js(() => {
        const input = document.querySelector('.composer-shell input[type="file"]');
        const dt = new DataTransfer();
        dt.items.add(new File(["margin notes"], "q3-notes.txt", { type: "text/plain" }));
        input.files = dt.files;
        input.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await wait(".composer-attachments");
      assert.equal(await bodyBorder(), "1px", "Attachment-only Band 0 must draw a 1px hairline divider");
      await click(".composer-attachments button");
      await wait(".composer-attachments", false);
      assert.equal(await bodyBorder(), "0px", "Clearing attachments must remove the hairline divider");

      await click(addBtn);
      await wait("[data-composer-private]");
      await click("[data-composer-private]");
      await wait(".composer-private-status");
      assert.equal(await bodyBorder(), "1px", "Private-only Band 0 must draw a 1px hairline divider");
      await click(".composer-private-chip button");
      await wait(".composer-private-status", false);
      assert.equal(await bodyBorder(), "0px", "Disabling private chat must remove the hairline divider");

      await type(composer, "/asof");
      await wait('.composer-assist [role="option"][aria-label="/asof"]');
      await click('.composer-assist [role="option"][aria-label="/asof"]');
      await wait('.composer-asof-panel[role="group"]');
      await click('.composer-asof-panel .composer-asof-quick > button:first-child');
      await click('.composer-asof-panel .composer-asof-actions > button:last-child:not(:disabled)');
      await wait('.composer-chip[data-kind="as_of"]');
      assert.equal(await bodyBorder(), "1px", "As-of-only Band 0 must draw a 1px hairline divider");
      await click('.composer-chip[data-kind="as_of"] > button:last-child');
      await wait('.composer-chip[data-kind="as_of"]', false);
      assert.equal(await bodyBorder(), "0px", "Removing as-of must remove the hairline divider");

      // Multiline growth to cap at 700x560 + portaled menus reachability.
      const beforeTall = await js(sel => document.querySelector(sel).getBoundingClientRect().bottom, footer);
      const tenLines = Array.from({ length: 10 }, (_, i) => `Line ${i + 1}: operating margin check`).join("\n");
      await type(composer, tenLines);
      const tall = await js((fieldSel, footSel) => {
        const ta = document.querySelector(fieldSel);
        const ft = document.querySelector(footSel);
        return { height: ta.getBoundingClientRect().height, scrolls: ta.scrollHeight > ta.clientHeight, footerBottom: ft.getBoundingClientRect().bottom };
      }, composer, footer);
      assert.ok(tall.height <= 172 && tall.scrolls, `Tall draft should cap and scroll at 700x560: ${JSON.stringify(tall)}`);
      assert.ok(Math.abs(tall.footerBottom - beforeTall) <= 2, `Tall draft moved footer bottom: ${beforeTall} -> ${tall.footerBottom}`);

      await click(minutesBtn);
      await wait('[data-deep-research-option="60"]');
      await probe({ kind: "hit", root: '[data-deep-research-option="60"]' });
      await click('[data-deep-research-option="60"]');
      await wait('[data-deep-research-option="60"]', false);

      await click(modelBtn);
      await wait(".composer-model-menu-panel");
      await probe({ kind: "container", root: ".composer-model-menu-panel", inViewport: true });
      await escape();
      await wait(".composer-model-menu-panel", false);

      await click(removeBtn);
      await wait(chip, false);
      await type(composer, cell.locale === "ko" ? "한울정밀 마진 분석" : "Analyze Hanul Precision margins");
      await click(submitBtn);
      await wait(stopBtn);

      // 700x560 running, saving and stopping states.
      await assertToolbarRow({ deepOn: false, running: true, draftSendable: false });
      const runEmptyBottom700 = await js(sel => document.querySelector(sel).getBoundingClientRect().bottom, footer);
      await type(composer, cell.locale === "ko" ? "재고일수도 같이 확인해 줘" : "Also check inventory days");
      await wait(queueBtn);
      const runOff700 = await assertToolbarRow({ deepOn: false, running: true, draftSendable: true });
      assert.ok(Math.abs(runOff700.footerBottom - runEmptyBottom700) <= 2, `700x560 running draft shifted footer bottom: ${runEmptyBottom700} -> ${runOff700.footerBottom}`);
      await assertRecovery();
      await turnDeepOn();
      const runOn700 = await assertToolbarRow({ deepOn: true, running: true, draftSendable: true });
      assert.ok(Math.abs(runOn700.footerBottom - runEmptyBottom700) <= 2, `700x560 running Deep ON shifted footer bottom: ${runEmptyBottom700} -> ${runOn700.footerBottom}`);
      await js(() => window.dispatchEvent(new Event("preview:composer-saving")));
      await wait(steerBtn, false);
      const saving700 = await assertToolbarRow({ deepOn: true, running: true, saving: true, draftSendable: true });
      assert.ok(Math.abs(saving700.footerBottom - runEmptyBottom700) <= 2, `700x560 saving shifted footer bottom: ${runEmptyBottom700} -> ${saving700.footerBottom}`);
      await click(stopBtn);
      await wait('.composer.composer-stopping .composer-stop-action[aria-disabled="true"]');
      await assertToolbarRow({ deepOn: true, running: true, saving: true, stopping: true, draftSendable: true });
      await js(() => window.dispatchEvent(new Event("preview:composer-finish-stop")));
      await wait(submitBtn);
      return;
    }

    // 1280x820 cell: verify real 420px docked reading pane AND 380px stress pane across idle + running + 50-char model.
    await resize(868, 820);
    await click("[data-header-activity]");
    await wait(".activity-sheet");
    const dockWidths = await js(() => ({
      pane: document.querySelector(".chat-workspace").getBoundingClientRect().width,
      shell: document.querySelector(".composer-shell").getBoundingClientRect().width,
      footer: document.querySelector(".composer .composer-footer").getBoundingClientRect().width,
    }));
    assert.ok(dockWidths.pane >= 416 && dockWidths.pane <= 424, `Expected real ~420px docked reading pane at 868x820, got ${JSON.stringify(dockWidths)}`);

    // 420px dock: Idle OFF (empty disabled Send -> sendable) & Idle ON.
    await assertToolbarRow({ deepOn: false, running: false, draftSendable: false });
    await type(composer, cell.locale === "ko" ? "한울정밀 마진 분석" : "Analyze Hanul Precision margins");
    await assertToolbarRow({ deepOn: false, running: false, draftSendable: true });
    await turnDeepOn();
    await assertToolbarRow({ deepOn: true, running: false, draftSendable: true });

    // Idle 380px stress pane (356px shell / 338px inner): Idle ON, Idle OFF sendable, and empty-disabled Send.
    await js(() => {
      const ws = document.querySelector(".chat-workspace");
      ws.style.flex = "0 0 380px";
      ws.style.width = "380px";
      ws.style.maxWidth = "380px";
    });
    await assertToolbarRow({ deepOn: true, running: false, draftSendable: true });
    await click(removeBtn);
    await wait(chip, false);
    await assertToolbarRow({ deepOn: false, running: false, draftSendable: true });
    await type(composer, "");
    await assertToolbarRow({ deepOn: false, running: false, draftSendable: false });
    await js(() => {
      const ws = document.querySelector(".chat-workspace");
      ws.style.flex = "";
      ws.style.width = "";
      ws.style.maxWidth = "";
    });

    // Start streaming reply on the real 420px dock.
    await type(composer, cell.locale === "ko" ? "한울정밀 마진 분석" : "Analyze Hanul Precision margins");
    await click(submitBtn);
    await wait(stopBtn);

    // 420px dock: Running empty -> Running OFF (3 circles) -> Running ON (3 circles).
    await assertToolbarRow({ deepOn: false, running: true, draftSendable: false });
    const runEmptyBottom = await js(sel => document.querySelector(sel).getBoundingClientRect().bottom, footer);
    await type(composer, cell.locale === "ko" ? "재고일수도 같이 확인해 줘" : "Also check inventory days");
    await wait(queueBtn);
    const runOff420 = await assertToolbarRow({ deepOn: false, running: true, draftSendable: true });
    assert.ok(Math.abs(runOff420.footerBottom - runEmptyBottom) <= 2, `Running draft shifted footer bottom: ${runEmptyBottom} -> ${runOff420.footerBottom}`);
    await assertRecovery();
    await turnDeepOn();
    const runOn420 = await assertToolbarRow({ deepOn: true, running: true, draftSendable: true });
    assert.ok(Math.abs(runOn420.footerBottom - runEmptyBottom) <= 2, `Running Deep ON shifted footer bottom: ${runEmptyBottom} -> ${runOn420.footerBottom}`);

    // Select 50-char custom model (menu stays open by design so reasoning level can follow) and verify 420px dock running ON.
    await click(modelBtn);
    await wait(".composer-model-menu-panel");
    const pickedLong = await js(() => {
      const items = [...document.querySelectorAll('.composer-model-menu-panel [role="menuitemradio"], .composer-model-menu-panel [role="menuitem"]')];
      const target = items.find(el => el.textContent?.includes("Custom Enterprise Research Model"));
      if (!target) return false;
      target.click();
      return true;
    });
    assert.ok(pickedLong, "50-char custom model option was not found in model menu");
    await escape();
    await wait(".composer-model-menu-panel", false);
    const chosenModelLabel = await js(sel => document.querySelector(sel)?.getAttribute("aria-label") ?? "", modelBtn);
    assert.ok(chosenModelLabel.includes("Custom Enterprise Research Model"), `Model picker did not select 50-char model: ${chosenModelLabel}`);
    await assertToolbarRow({ deepOn: true, running: true, draftSendable: true });

    // Real 420px docked pane: Saving and Stopping states before resizing to 380px.
    await js(() => window.dispatchEvent(new Event("preview:composer-saving")));
    await wait(steerBtn, false);
    const saving420 = await assertToolbarRow({ deepOn: true, running: true, saving: true, draftSendable: true });
    assert.ok(Math.abs(saving420.footerBottom - runEmptyBottom) <= 2, `420px saving shifted footer bottom: ${runEmptyBottom} -> ${saving420.footerBottom}`);
    await click(stopBtn);
    await wait('.composer.composer-stopping .composer-stop-action[aria-disabled="true"]');
    await assertToolbarRow({ deepOn: true, running: true, saving: true, stopping: true, draftSendable: true });
    await js(() => window.dispatchEvent(new Event("preview:composer-finish-stop")));
    await wait(submitBtn);

    // Forced 380px stress pane (356px shell / 338px inner) with 50-char custom model: Running ON, Running OFF, Saving, Stopping.
    await js(() => {
      const ws = document.querySelector(".chat-workspace");
      ws.style.flex = "0 0 380px";
      ws.style.width = "380px";
      ws.style.maxWidth = "380px";
    });
    const stressWidths = await js(() => ({
      pane: document.querySelector(".chat-workspace").getBoundingClientRect().width,
      shell: document.querySelector(".composer-shell").getBoundingClientRect().width,
      footer: document.querySelector(".composer .composer-footer").getBoundingClientRect().width,
    }));
    assert.ok(Math.abs(stressWidths.pane - 380) <= 1 && Math.abs(stressWidths.shell - 356) <= 1,
      `Expected 380px stress pane / 356px shell, got ${JSON.stringify(stressWidths)}`);
    await click(removeBtn);
    await wait(chip, false);
    await type(composer, cell.locale === "ko" ? "한울정밀 마진 분석" : "Analyze Hanul Precision margins");
    await click(submitBtn);
    await wait(stopBtn);
    const runEmptyBottom380 = await js(sel => document.querySelector(sel).getBoundingClientRect().bottom, footer);
    await type(composer, cell.locale === "ko" ? "재고일수도 같이 확인해 줘" : "Also check inventory days");
    await wait(queueBtn);
    await turnDeepOn();
    await assertToolbarRow({ deepOn: true, running: true, draftSendable: true });
    await click(removeBtn);
    await wait(chip, false);
    await assertToolbarRow({ deepOn: false, running: true, draftSendable: true });

    await assertRecovery();

    // 380px Saving state (Guide hidden, Queue + Skip/Stop enabled and hit-tested).
    await turnDeepOn();
    await js(() => window.dispatchEvent(new Event("preview:composer-saving")));
    await wait(steerBtn, false);
    const saving380 = await assertToolbarRow({ deepOn: true, running: true, saving: true, draftSendable: true });
    assert.ok(Math.abs(saving380.footerBottom - runEmptyBottom380) <= 2, `380px saving shifted footer bottom: ${runEmptyBottom380} -> ${saving380.footerBottom}`);

    // 380px Stopping state (Stop has aria-disabled="true" with intact bounds; enabled neighbors stay hit-testable).
    await click(stopBtn);
    await wait('.composer.composer-stopping .composer-stop-action[aria-disabled="true"]');
    await assertToolbarRow({ deepOn: true, running: true, saving: true, stopping: true, draftSendable: true });
    await js(() => window.dispatchEvent(new Event("preview:composer-finish-stop")));
    await wait(submitBtn);
  }],
  ["composer-research-no-account", async ({ probe, click, wait, js, cell, resize }) => {
    const group = '.composer [data-slot="input-group"]';
    const footer = ".composer .composer-footer";
    const addBtn = ".composer .composer-add-trigger";
    const toggle = "[data-deep-research-toggle]";
    const cta = ".composer .composer-tools > .composer-model-menu:not([aria-haspopup])";

    const assertNoAccountRow = async () => {
      await probe({ kind: "container", root: group });
      await probe({ kind: "container", root: footer });
      await probe({ kind: "hit", root: addBtn });
      await probe({ kind: "hit", root: cta });
      const check = await js((footerSel, addSel, toggleSel, ctaSel) => {
        const footerBox = document.querySelector(footerSel).getBoundingClientRect();
        const addEl = document.querySelector(addSel);
        const toggleEl = document.querySelector(toggleSel);
        const ctaEl = document.querySelector(ctaSel);
        const aBox = addEl.getBoundingClientRect();
        const cBox = ctaEl.getBoundingClientRect();
        const overlap = Math.min(aBox.right, cBox.right) - Math.max(aBox.left, cBox.left) > 1
          && Math.min(aBox.bottom, cBox.bottom) - Math.max(aBox.top, cBox.top) > 1;
        return {
          hasOffToggle: Boolean(toggleEl),
          addInFooter: aBox.width > 0 && aBox.height > 0 && aBox.left >= footerBox.left - 1 && aBox.right <= footerBox.right + 1,
          ctaInFooter: cBox.width > 0 && cBox.height > 0 && cBox.left >= footerBox.left - 1 && cBox.right <= footerBox.right + 1,
          overlap,
        };
      }, footer, addBtn, toggle, cta);
      assert.equal(check.hasOffToggle, false, `OFF-state Deep toggle must not render in Row 2: ${JSON.stringify(check)}`);
      assert.ok(check.addInFooter && check.ctaInFooter && !check.overlap, `Disconnected toolbar geometry failed: ${JSON.stringify(check)}`);
    };

    await wait(cta);
    await assertNoAccountRow();
    if (cell.size === "1280x820") {
      await resize(868, 820);
      await click("[data-header-activity]");
      await wait(".activity-sheet");
      await assertNoAccountRow();
      await js(() => {
        const ws = document.querySelector(".chat-workspace");
        ws.style.flex = "0 0 380px";
        ws.style.width = "380px";
        ws.style.maxWidth = "380px";
      });
      await assertNoAccountRow();
    }
    await click(cta);
    await wait('[role="dialog"]');
  }],
  ["research-finished-table", async ui => {
    const { probe, scroll, titleWithSidebar, cell, js } = ui;
    await inspectResearchChrome(ui, report);
    const phrase = cell.locale === "ko" ? "한울정밀 마진 비교" : "Hanul margin comparison";
    await titleWithSidebar(title, phrase);
    await probe({ kind: "copy", root: ".app-header-title", title: true, includes: phrase });
    await probe({ kind: "copy", root: report });
    await probe({ kind: "copy", root: `${report} [data-deep-research-report]` });
    await scroll(report);
    await probe({ kind: "row", root: report, controls: `${plan},${learn}`, count: 2, maxDeltaPx: 1 });
    for (const action of [plan, learn]) await probe({ kind: "hit", root: `${report} ${action}` });
    const table = '.message-content table';
    await scroll(table);
    await probe({ kind: "table", root: table, literal: "filing_revision_consolidated_domestic_operating_margin_comparison_quarterly_verified_source_2026q3", neighbor: "Margin note" });
    await probe({ kind: "user-select", root: `${table} tbody tr:first-child td:first-child code`, expected: "text" });
    await probe({ kind: "user-select", root: `${report} ${plan}`, expected: "none" });
    const rows = await js(selector => {
      const table = document.querySelector(selector);
      const frame = table.parentElement;
      const following = [...table.closest(".message-content").querySelectorAll("p")]
        .find(p => table.compareDocumentPosition(p) & Node.DOCUMENT_POSITION_FOLLOWING);
      const bounds = table.getBoundingClientRect();
      const originalLeft = frame.scrollLeft;
      frame.scrollLeft = frame.scrollWidth;
      const horizontalScroll = frame.scrollLeft;
      frame.scrollLeft = originalLeft;
      return {
        tableHeight: bounds.height,
        frameHeight: frame.clientHeight,
        lastRow: table.rows[table.rows.length - 1].cells[0].textContent,
        followingGap: following ? following.getBoundingClientRect().top - bounds.bottom : null,
        horizontalScroll,
      };
    }, table);
    assert.equal(rows.lastRow, "Cash flow statement");
    assert.ok(rows.tableHeight > 300, "The fixture must exceed Streamdown's default 300px table cap");
    assert.ok(rows.frameHeight >= rows.tableHeight - 1, `Chat table rows extend below their frame: ${JSON.stringify(rows)}`);
    assert.ok(rows.followingGap !== null && rows.followingGap >= -1, `The next paragraph overlaps the table: ${JSON.stringify(rows)}`);
    if (cell.size === "700x560") assert.ok(rows.horizontalScroll > 0, "Wide chat tables must still scroll sideways");
    await probe({ kind: "container", root: ".chat-reading-pane" });
  }],
  ["chat-number-differs", async ({ js, wait, cell }) => {
    await wait(".figure-warning-list");
    const state = await js(() => {
      const reply = document.querySelector('[data-bot-message]:has([data-trace="check"])');
      const cells = [...reply.querySelectorAll("table td")].map(node => ({
        value: node.textContent.trim(),
        controls: node.querySelectorAll("button, a, [role=button]").length,
        decoration: getComputedStyle(node).textDecorationLine,
      }));
      return {
        cells,
        summary: reply.querySelector('[data-trace="sources"]')?.textContent,
        chips: reply.querySelectorAll('button[data-testid="number-chip"]').length,
        detail: document.querySelector(".figure-warning-list").textContent,
      };
    });
    assert.deepEqual(state.cells, ["13.2%", "14.3%"].map(value => ({ value, controls: 0, decoration: "none" })));
    assert.equal(state.chips, 4);
    assert.match(state.summary, cell.locale === "ko" ? /숫자 4개 확인/u : /4 figures checked/u);
    assert.match(state.detail, /8.5%/u);
    assert.match(state.detail, /8.42%/u);
  }],
  ["chat-grid-card", async ({ probe, wait }) => {
    const card = '.grid-card[data-layout="assets"]';
    const firstRow = `${card} tbody tr:first-child`;
    const number = `${firstRow} td:first-of-type [data-testid="number-chip"]`;
    await wait(number);
    for (const root of [".message.user .message-user-text", `${card} h3`, `${firstRow} th`, number]) {
      await probe({ kind: "user-select", root, expected: "text" });
    }
    await probe({ kind: "user-select", root: `${card} :is([data-grid-export], [data-grid-more])`, expected: "none" });
  }],
  ["following-few", async ({ wait, js, probe, click, key, escape, cell }) => {
    const list = "[data-testid=following-page]";
    await wait(list + " .market-price");
    const layout = await js(selector => {
      const shell = document.querySelector(selector);
      const pane = shell.querySelector(".following-pane") ?? shell;
      pane.style.width = "520px";
      const row = pane.querySelector(".following-row:has(.market-price)");
      row.scrollIntoView({ block: "center" });
      const box = sel => row.querySelector(sel).getBoundingClientRect();
      const bounds = row.getBoundingClientRect();
      const edge = document.elementFromPoint(bounds.left + 2, bounds.top + 4);
      return {
        edgeOpensAsset: row.querySelector("button.following-open").contains(edge),
        narrow: pane.getBoundingClientRect().width,
        wrapped: box(".following-quote").top >= box(".following-names").bottom,
        menuAtTop: box('[aria-haspopup="menu"]').top < box(".following-names").bottom,
        noClutterAskBtn: !row.querySelector(".following-ask-btn"),
        overflow: pane.scrollWidth - pane.clientWidth,
      };
    }, list);
    assert.equal(layout.narrow, 520);
    assert.ok(layout.edgeOpensAsset && layout.wrapped && layout.menuAtTop && layout.noClutterAskBtn && layout.overflow <= 1, JSON.stringify(layout));
    const hanul = list + ' [data-ticker="HNP"] .following-open';
    await probe({ kind: "hit", root: hanul });
    const pane = list + " .following-pane";
    await js(selector => document.querySelector(selector).style.removeProperty("width"), pane);

    const drawer = '[data-testid="asset-brief-drawer"]';
    const backgroundRow = list + ' [data-ticker="NVDA"] .following-open';
    await click(hanul);
    await wait(drawer);
    const focusedIn = selector => js(s => document.querySelector(s)?.contains(document.activeElement), selector);
    assert.ok(await focusedIn(drawer), "Opening a brief must move focus into the drawer");

    if (cell.size === "700x560") {
      await wait(".asset-brief-backdrop");
      await key("Tab", 9, 8); // Shift+Tab from the drawer heading.
      assert.equal(await focusedIn(pane), false, "Shift+Tab must skip the covered Following list");
      for (let step = 0; step < 8; step += 1) {
        await key("Tab", 9);
        assert.equal(await focusedIn(pane), false, "Tab must skip the covered Following list");
      }
      assert.equal(await js(selector => {
        const row = document.querySelector(selector);
        row.focus();
        return row === document.activeElement;
      }, backgroundRow), false, "A covered row button must be unreachable for activation");
    } else {
      await click(backgroundRow);
      await wait(`${backgroundRow}[aria-current="true"]`);
      assert.ok(await focusedIn(drawer), "Row switching must focus the newly selected brief");
    }
    // The Tab sequence can end on a citation chip, whose preview owns Escape.
    await js(selector => document.querySelector(`${selector} h2`).focus({ preventScroll: true }), drawer);
    await wait(".citation-preview", false);
    await escape();
    await wait(drawer, false);
    await js(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const restoredRow = cell.size === "700x560" ? hanul : backgroundRow;
    assert.ok(await focusedIn(restoredRow), "Closing the drawer must restore row focus");
    const outlines = await js(selector => {
      const trigger = document.querySelector(selector);
      const hasOutline = element => {
        const { outlineStyle, outlineWidth } = getComputedStyle(element);
        return outlineStyle !== "none" && parseFloat(outlineWidth) > 0;
      };
      return { trigger: hasOutline(trigger), wrapper: hasOutline(trigger.closest(".following-row")) };
    }, restoredRow);
    assert.deepEqual(outlines, { trigger: true, wrapper: false }, "Only the focused Following control should draw an outline");

    const switcher = "[data-testid=loupist-header-identity]";
    const openSwitcherTooltip = async () => {
      await js(selector => {
        const button = document.querySelector(selector);
        button.blur();
        button.focus({ preventScroll: true });
      }, switcher);
      const id = await js(selector => document.querySelector(selector).getAttribute("aria-describedby"), switcher);
      assert.ok(id, "The switcher must describe its open tooltip");
      const tooltip = `[data-slot=tooltip-content][id="${id}"]`;
      await wait(tooltip);
      return tooltip;
    };
    let tooltip = await openSwitcherTooltip();
    const top = await js(selector => document.querySelector(selector).getBoundingClientRect().top, tooltip);
    assert.ok(top >= 56, `Switcher tooltip overlaps the window control area at ${top}px`);
    await js(() => window.dispatchEvent(new Event("blur")));
    await wait(tooltip, false);

    tooltip = await openSwitcherTooltip();
    await escape();
    await wait(tooltip, false);

    tooltip = await openSwitcherTooltip();
    // Change destinations without moving focus off the trigger first.
    await js(() => document.querySelector("[data-sidebar-place=schedule] button").click());
    await wait(list, false);
    await wait(tooltip, false);
  }],
  ["asset-sidebar-contract", async ({ probe, scroll, click, wait, js, cell, key, resize }) => {
    const drawer = '[data-testid="asset-brief-drawer"]';
    await wait('[data-testid="asset-schedule-draft"]');
    const { content: assetName } = await probe({ kind: "copy", root: `${drawer} .asset-drawer-title h2` });
    await probe({ kind: "copy", root: `${drawer} .asset-drawer-header` });
    await probe({ kind: "copy", root: `${drawer} .asset-drawer-quote [data-price-date]` });
    const drawerContainer = await probe({ kind: "container", root: drawer });
    const listPane = await probe({ kind: "container", root: ".following-pane" });
    const separator = drawer + ' [role="separator"]';
    const desktop = cell.size === "1280x820";
    if (desktop) {
      assert.ok(drawerContainer.bounds.left >= listPane.bounds.right - 1, "Drawer must sit beside the Following list on desktop");
      await click(separator);
      await key("End", 35);
      const maxWidth = Number(await js(s => document.querySelector(s).getAttribute("aria-valuemax"), separator));
      const expanded = await probe({ kind: "container", root: drawer });
      const remaining = await probe({ kind: "container", root: ".following-pane" });
      assert.equal(Math.round(expanded.bounds.right - expanded.bounds.left), maxWidth);
      assert.ok(remaining.bounds.right - remaining.bounds.left >= 519, "The docked list retains its reading width");
      await resize(700, 560);
    }
    await wait(".following-pane[inert]");
    await wait(separator, false);
    const narrow = await js(() => {
      const shell = document.querySelector(".following-shell");
      const panel = document.querySelector(".asset-brief-drawer").getBoundingClientRect();
      const bounds = shell.getBoundingClientRect();
      return {
        fits: panel.left >= bounds.left - 1 && panel.right <= bounds.right + 1,
        sheetWidth: panel.width,
        shellWidth: bounds.width,
        listWidth: document.querySelector(".following-pane").getBoundingClientRect().width,
        overflow: shell.scrollWidth - shell.clientWidth,
      };
    });
    assert.ok(narrow.fits && narrow.overflow <= 1, JSON.stringify(narrow));
    assert.equal(Math.round(narrow.sheetWidth), Math.round(Math.min(440, narrow.shellWidth)));
    assert.equal(Math.round(narrow.listWidth), Math.round(narrow.shellWidth));
    if (desktop) {
      await resize(1280, 820);
      await wait(separator);
      await click(separator);
      await key("Enter", 13);
    }
    for (const root of [`${drawer} .asset-drawer-brief`, `${drawer} .asset-drawer-tracking`, `${drawer} .asset-drawer-world-link`]) {
      await probe({ kind: "container", root });
      await probe({ kind: "copy", root });
    }
    const drawerMetrics = await js(selector => {
      const el = document.querySelector(selector);
      return {
        hasFigures: Boolean(el.querySelector(".figures-scroll, table")),
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      };
    }, drawer + " .asset-brief-scroll");
    assert.equal(drawerMetrics.hasFigures, false, "Agent Brief Drawer must not render a Figures matrix");
    assert.ok(drawerMetrics.scrollWidth <= drawerMetrics.clientWidth + 1, `Agent Brief Drawer overflows horizontally: ${JSON.stringify(drawerMetrics)}`);
    for (const button of [`${drawer} .asset-drawer-world-link button`, `${drawer} .asset-drawer-actions button:first-child`]) {
      await scroll(button);
      await probe({ kind: "hit", root: button });
    }
    const delegate = '[data-testid="asset-schedule-draft"]';
    await scroll(delegate);
    await click(delegate);
    const botComposer = `[data-surface="bot"] ${composer}`;
    await wait(botComposer);
    let draft = "";
    for (let attempt = 0; attempt < 20; attempt += 1) {
      draft = await js(selector => document.querySelector(selector)?.value ?? "", botComposer);
      if (draft.includes(assetName)) break;
      await pause();
    }
    assert.ok(await js(selector => { const el = document.querySelector(selector); return el === document.activeElement && el.selectionEnd === el.value.length; }, botComposer), "Draft must focus the Bot composer at its end");
    assert.ok(draft.includes(assetName), `Delegate tracking must prefill the Bot composer with ${assetName}: ${draft}`);
  }],
  ["bot-answer-footer-contract", async ({ probe, scroll, wait, js }) => {
    const col = "[data-bot-message] .bot-col";
    const bubble = `${col} > [data-turn-item="prose"]`;
    const card = `${col} .message-output-card`;
    const trace = `${col} .bot-trace`;
    const chip = `${col} .answer-map-preview`;
    await wait(chip);
    await scroll(chip);
    await probe({ kind: "container", root: col });
    await probe({ kind: "container", root: `${col} .turn-footer` });
    await probe({ kind: "hit", root: card });
    await probe({ kind: "hit", root: `${trace} .bot-trace-open` });
    await probe({ kind: "hit", root: chip });
    await probe({ kind: "copy", root: `${col} .turn-footer` });
    const geometry = await js((selectors) => {
      const box = (sel) => document.querySelector(sel)?.getBoundingClientRect().toJSON() ?? null;
      const colEl = document.querySelector(selectors.col);
      return {
        col: box(selectors.col),
        colScrollWidth: colEl?.scrollWidth ?? 0,
        colClientWidth: colEl?.clientWidth ?? 0,
        bubble: box(selectors.bubble),
        card: box(selectors.card),
        trace: box(selectors.trace),
        chip: box(selectors.chip),
        actions: box(`${selectors.col} .message-action-bar > .message-actions`),
      };
    }, { col, bubble, card, trace, chip });
    assert.ok(geometry.col && geometry.bubble && geometry.card && geometry.trace && geometry.chip, `Missing footer elements: ${JSON.stringify(geometry)}`);
    assert.ok(geometry.colScrollWidth <= geometry.colClientWidth + 1, `Bot column overflows horizontally: ${JSON.stringify(geometry)}`);
    for (const [name, rect] of [["bubble", geometry.bubble], ["card", geometry.card], ["trace", geometry.trace], ["chip", geometry.chip]]) {
      assert.ok(rect.left >= geometry.col.left - 2 && rect.right <= geometry.col.right + 1, `${name} escapes bot column: ${JSON.stringify(geometry)}`);
    }
    assert.ok(geometry.card.top >= geometry.bubble.bottom - 1, `Artifact card overlaps bubble: ${JSON.stringify(geometry)}`);
    assert.ok(geometry.trace.top >= geometry.card.bottom - 1, `Verification bar overlaps artifact card: ${JSON.stringify(geometry)}`);
    assert.ok(geometry.chip.top >= geometry.trace.bottom - 1, `Graph chip must sit below the verification bar, not float beside/above it: ${JSON.stringify(geometry)}`);
    assert.ok(Math.abs(geometry.chip.left - geometry.card.left) <= 2, `Graph chip must align flush-left with the artifact card and bubble: ${JSON.stringify(geometry)}`);
    if (geometry.actions) {
      const traceMid = geometry.trace.top + geometry.trace.height / 2;
      const actionsMid = geometry.actions.top + geometry.actions.height / 2;
      assert.ok(Math.abs(traceMid - actionsMid) <= 4 || geometry.actions.top >= geometry.trace.bottom - 1, `Footer actions misaligned with verification bar: ${JSON.stringify(geometry)}`);
      assert.ok(geometry.chip.top >= geometry.actions.bottom - 1, `Graph chip overlaps footer actions: ${JSON.stringify(geometry)}`);
    }
  }],
  ["map-reader-sticky-contract", async ({ probe, wait, js }) => {
    const scroller = ".map-reader .source-reader";
    const toolbar = `${scroller} .memory-reader-toolbar`;
    await wait(`${scroller} .knowledge-passage`);
    await probe({ kind: "container", root: scroller });
    const check = await js((scrollerSel, toolbarSel) => {
      const el = document.querySelector(scrollerSel);
      const bar = document.querySelector(toolbarSel);
      if (!el || !bar) return null;
      el.scrollTop = 260;
      const sBox = el.getBoundingClientRect();
      const bBox = bar.getBoundingClientRect();
      const bg = getComputedStyle(bar).backgroundColor;
      return {
        scrollTop: el.scrollTop,
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        topDelta: Math.abs(bBox.top - sBox.top),
        leftGap: bBox.left - sBox.left,
        rightEdgeDiff: (sBox.left + el.clientWidth) - bBox.right,
        bg,
      };
    }, scroller, toolbar);
    assert.ok(check && check.scrollTop >= 120, `Source reader did not scroll: ${JSON.stringify(check)}`);
    assert.ok(check.scrollWidth <= check.clientWidth + 1, `Source reader overflows horizontally: ${JSON.stringify(check)}`);
    assert.ok(check.topDelta <= 1, `Sticky toolbar left a top gap where scrolled text can peek through: ${JSON.stringify(check)}`);
    assert.ok(check.leftGap <= 1 && check.rightEdgeDiff <= 1, `Sticky toolbar does not span full scrollport width: ${JSON.stringify(check)}`);
    assert.ok(check.bg && check.bg !== "rgba(0, 0, 0, 0)" && check.bg !== "transparent", `Sticky toolbar background must be opaque: ${JSON.stringify(check)}`);
  }],
  ["map-lens-on-world", async ({ probe, wait, js }) => {
    const card = ".map-overlay-pill";
    const closeBtn = `${card} .map-overlay-close`;
    await wait(card);
    await probe({ kind: "container", root: card });
    await probe({ kind: "hit", root: closeBtn });
    const check = await js((cardSel, closeSel) => {
      const el = document.querySelector(cardSel);
      const close = document.querySelector(closeSel);
      const title = el?.querySelector(".map-overlay-title");
      const chips = [...(el?.querySelectorAll(".map-applied-names button") ?? [])].map(btn => btn.getBoundingClientRect().toJSON());
      if (!el || !close || !title) return null;
      return {
        radius: Number.parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0,
        card: el.getBoundingClientRect().toJSON(),
        close: close.getBoundingClientRect().toJSON(),
        title: title.getBoundingClientRect().toJSON(),
        chips,
      };
    }, card, closeBtn);
    assert.ok(check, "Lens overlay card elements missing");
    assert.ok(check.radius > 0 && check.radius <= 20, `Multi-line overlay card must use card radius, not pill radius: ${JSON.stringify(check)}`);
    assert.ok(check.close.top >= check.card.top - 1 && check.close.top <= check.card.top + 16, `Overlay close button must align with the top-right header row: ${JSON.stringify(check)}`);
    assert.ok(check.close.right <= check.card.right + 1 && check.close.left >= check.title.right - 1, `Overlay close button misaligned horizontally: ${JSON.stringify(check)}`);
    for (const chip of check.chips) {
      assert.ok(chip.left >= check.card.left + 8 && chip.right <= check.card.right - 8 && chip.bottom <= check.card.bottom - 4, `Applied entity chip clips overlay card edge: ${JSON.stringify({ chip, card: check.card })}`);
    }
  }],
  ["chat-topic-empty", async ({ probe, wait, js, cell }) => {
    const list = ".morning-ask-only .morning-ask";
    await wait(`${list} .morning-question`);
    await probe({ kind: "container", root: list });
    const longPrompt = cell.locale === "ko"
      ? "Addressing Remote Access to Advanced Semiconductors (RIN 0694-AK50; Docket No. 261116-0005)·Export Administration Regulations 연결 이유는 뭐야?"
      : "Why are Addressing Remote Access to Advanced Semiconductors (RIN 0694-AK50; Docket No. 261116-0005) and Export Administration Regulations linked?";
    const check = await js((listSel, text) => {
      const root = document.querySelector(listSel);
      const rows = [...(root?.querySelectorAll(".morning-question") ?? [])];
      if (!rows.length) return null;
      const targetSpan = rows[0].querySelector("span");
      const original = targetSpan?.textContent ?? "";
      if (targetSpan) targetSpan.textContent = text;
      const listBox = root.getBoundingClientRect();
      const measurements = rows.map(row => {
        const span = row.querySelector("span");
        const tag = row.querySelector("small");
        const rBox = row.getBoundingClientRect();
        const tBox = tag?.getBoundingClientRect();
        return {
          rowRight: rBox.right,
          listRight: listBox.right,
          spanLinesHeight: span?.getBoundingClientRect().height ?? 0,
          tagText: tag?.textContent ?? "",
          tagScrollWidth: tag?.scrollWidth ?? 0,
          tagClientWidth: tag?.clientWidth ?? 0,
          tagRight: tBox?.right ?? 0,
        };
      });
      if (targetSpan) targetSpan.textContent = original;
      return { overflow: root.scrollWidth > root.clientWidth + 1, measurements };
    }, list, longPrompt);
    assert.ok(check && !check.overflow, `Starter list overflowed horizontally: ${JSON.stringify(check)}`);
    for (const row of check.measurements) {
      if (row.tagText) {
        assert.ok(row.tagScrollWidth <= row.tagClientWidth + 1, `Starter right-hand tag was squished/truncated: ${JSON.stringify(row)}`);
        assert.ok(row.tagRight <= row.listRight + 1, `Starter tag crossed list right edge: ${JSON.stringify(row)}`);
      }
    }
  }],
  ["chat-all-chats", async ({ wait, js }) => {
    await wait('.loupist-chat-row[data-home="true"] .loupist-chat-menu');
    const rows = await js(() => {
      const mid = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return r.height > 0 ? (r.top + r.bottom) / 2 : null;
      };
      return [...document.querySelectorAll('.loupist-chat-row:not([data-sidebar-place])')].map(row => {
        const button = row.querySelector(".loupist-chat-button");
        const icon = row.querySelector(".loupist-home-icon, .loupist-chat-button > svg");
        const dot = row.querySelector(".loupist-draft-dot, .loupist-status-dot");
        const menu = row.querySelector(".loupist-chat-menu");
        return {
          home: row.getAttribute("data-home") === "true",
          buttonMid: mid(button),
          iconMid: mid(icon),
          dotMid: mid(dot),
          menuMid: mid(menu),
        };
      });
    });
    assert.ok(rows.length >= 2, `Expected Bot and session rows in sidebar: ${JSON.stringify(rows)}`);
    for (const row of rows) {
      assert.ok(row.buttonMid !== null, `Missing sidebar row button: ${JSON.stringify(row)}`);
      if (row.iconMid !== null) assert.ok(Math.abs(row.iconMid - row.buttonMid) <= 1, `Sidebar row icon off-center: ${JSON.stringify(row)}`);
      if (row.dotMid !== null) assert.ok(Math.abs(row.dotMid - row.buttonMid) <= 1, `Sidebar row status dot off-center: ${JSON.stringify(row)}`);
      if (row.menuMid !== null) assert.ok(Math.abs(row.menuMid - row.buttonMid) <= 1, `Sidebar row menu button off-center: ${JSON.stringify(row)}`);
    }
  }],
  ["chat-learning-proposal", async ({ click, js, probe, scroll, wait }) => {
    const card = ".learning-program-card";
    const prompt = card + " .schedule-prompt button";
    const subjects = card + " button.learning-program-chip";
    await wait(prompt);
    assert.ok(await js(s => document.querySelector(s).textContent.endsWith("…"), card + " .learning-program-brief-preview"));
    for (const control of [prompt, subjects]) {
      await scroll(control);
      await probe({ kind: "hit", root: control });
      await click(control);
      assert.equal(await js(s => document.querySelector(s).getAttribute("aria-expanded"), control), "true");
    }
    assert.equal(await js(s => document.querySelectorAll(s).length, card + " span.learning-program-chip"), 5);
    assert.ok(await js(s => document.querySelector(s).scrollWidth <= document.querySelector(s).clientWidth + 1, card));
    for (const control of [subjects, prompt]) {
      await scroll(control);
      await click(control);
      assert.equal(await js(s => document.querySelector(s).getAttribute("aria-expanded"), control), "false");
    }
  }],
  ["chat-learning-program-card", async ({ probe, wait, click, js }) => {
    const card = ".learning-program-card";
    const status = `${card} .message-schedule-status`;
    const openBtn = `${card} .message-schedule-open-btn`;
    const summary = `${card} .learning-program-details-summary`;
    await wait(status);
    await probe({ kind: "container", root: card });
    await probe({ kind: "hit", root: openBtn });
    await probe({ kind: "hit", root: summary });
    const before = await js((cardSel, statusSel, openSel) => {
      const cardEl = document.querySelector(cardSel);
      const colEl = cardEl?.closest(".bot-col") ?? cardEl?.parentElement;
      const statusEl = document.querySelector(statusSel);
      const openEl = document.querySelector(openSel);
      const detailsEl = cardEl?.querySelector(".learning-program-details");
      if (!cardEl || !colEl || !statusEl || !openEl || !detailsEl) return null;
      const cBox = cardEl.getBoundingClientRect();
      const colBox = colEl.getBoundingClientRect();
      const sBox = statusEl.getBoundingClientRect();
      const oBox = openEl.getBoundingClientRect();
      return {
        cardWidth: cBox.width,
        cardHeight: cBox.height,
        colWidth: colBox.width,
        overflow: cardEl.scrollWidth > cardEl.clientWidth + 1,
        statusMid: (sBox.top + sBox.bottom) / 2,
        openMid: (oBox.top + oBox.bottom) / 2,
        detailsOpen: detailsEl.open,
      };
    }, card, status, openBtn);
    assert.ok(before, "Learning program card elements missing");
    assert.ok(!before.overflow, `Learning program card overflows horizontally: ${JSON.stringify(before)}`);
    assert.ok(before.cardWidth >= before.colWidth - 4, `Learning program card must span assistant column width: ${JSON.stringify(before)}`);
    assert.ok(Math.abs(before.statusMid - before.openMid) <= 1.5, `Header status pill and Open button must align vertically: ${JSON.stringify(before)}`);
    assert.strictEqual(before.detailsOpen, false, `Details disclosure must be collapsed by default: ${JSON.stringify(before)}`);
    assert.ok(before.cardHeight <= 260, `Collapsed learning program card should stay compact (<=260px): ${JSON.stringify(before)}`);
    await click(summary);
    const after = await js((cardSel) => {
      const cardEl = document.querySelector(cardSel);
      const detailsEl = cardEl?.querySelector(".learning-program-details");
      return { open: Boolean(detailsEl?.open), overflow: Boolean(cardEl && cardEl.scrollWidth > cardEl.clientWidth + 1) };
    }, card);
    assert.strictEqual(after.open, true, `Details disclosure did not expand on click: ${JSON.stringify(after)}`);
    assert.strictEqual(after.overflow, false, `Expanded learning program card overflowed horizontally: ${JSON.stringify(after)}`);
  }],
  ["settings-world", async ({ click, scroll, wait, js, probe }) => {
    const guidance = "[data-world-maintenance] summary";
    await scroll(guidance);
    await click(guidance);
    const name = "서울중구로".repeat(40);
    const input = ".anchor-entities input";
    await wait(input);
    await js((selector, name) => {
      const field = document.querySelector(selector);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, name);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }, input, name);
    for (const choice of [".anchor-entities > div .anchor-choice", ".anchor-entities li .anchor-choice"]) {
      await wait(choice);
      await scroll(choice);
      await probe({ kind: "hit", root: choice });
      const contained = await js((selector, name) => {
        const action = document.querySelector(selector);
        const button = action.getBoundingClientRect();
        const form = action.closest("form").getBoundingClientRect();
        return button.left >= form.left && button.right <= form.right && action.title.includes(name);
      }, choice, name);
      assert.ok(contained, `Anchor action extends beyond the form or loses the full name: ${choice}`);
    }
    for (const panel of ["workspace", "world"]) {
      const tab = `[data-loupist-nav="${panel}"]`;
      await scroll(tab);
      await click(tab);
      await wait(`[data-loupist-section="${panel}"]`);
      assert.equal(await js(() => document.activeElement.dataset.loupistSection), panel);
      await wait('[data-loupist-section="profile"]', false);
    }
    assert.equal(await js(selector => document.querySelector(selector).value, input), name);
  }],
  ["settings-world-storage", async ({ probe, scroll, wait, click, escape, js, cell }) => {
    const storage = '[data-testid="world-storage-row"]';
    const row = '[data-testid="world-restore-row-1"]';
    const status = `${storage} > div[role="status"]`;
    const confirm = '[data-testid="world-restore-confirm"]';
    const report = '[data-testid="world-storage-report"]';
    const exported = '[data-testid="world-export"]';
    const dialog = '[role="dialog"]:has([data-testid="world-restore-confirm"])';
    const copied = '[data-world-storage-feedback="copied"]';
    const saved = '[data-world-storage-feedback="exported"]';
    const ko = cell.locale === "ko";
    await wait(row);
    await probe({ kind: "container", root: storage });
    await probe({ kind: "copy", root: status, includes: ko ? "일치합니다" : "stored copies match" });
    await scroll('[data-testid="world-storage-check"]');
    await click('[data-testid="world-storage-check"]');
    await wait('[data-testid="world-storage-check"][aria-disabled="false"]');
    await js(() => {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async text => {
        document.documentElement.dataset.previewClipboard = text;
      } } });
    });
    await scroll(report);
    await click(report);
    await wait(copied);
    const evidence = await js(() => JSON.parse(document.documentElement.dataset.previewClipboard));
    assert.equal(typeof evidence.appVersion, "string");
    assert.ok(evidence.worlds[0].checks.equal >= 2);
    await probe({ kind: "copy", root: copied, includes: ko ? "보고서를 복사했습니다" : "Storage report copied" });
    await scroll(exported);
    await click(exported);
    await wait(saved);
    await scroll(saved);
    await probe({ kind: "copy", root: saved, includes: ko ? "파일로 저장했습니다" : "World exported" });
    await scroll(row);
    await click(row);
    await wait(`${confirm}[aria-disabled="false"]`);
    await probe({ kind: "container", root: dialog, inViewport: true });
    assert.equal(await js(() => document.activeElement?.textContent?.trim()), ko ? "취소" : "Cancel");
    await escape();
    await wait(dialog, false);
    await wait(`${row}:focus`);
    await click(row);
    await wait(`${confirm}[aria-disabled="false"]`);
    await click(confirm);
    await wait(dialog, false);
    const list = '[data-testid="world-restore-list"]';
    await wait(`${list} li:nth-child(2)`);
    await scroll(`${list} li:first-child`);
    await probe({ kind: "copy", root: `${list} li:first-child`, includes: ko ? "복원 직전 버전" : "Before the restore" });
  }],
  ["settings-updates-blocked", async ({ probe, scroll, wait, click }) => {
    await wait("#settings-section-updates");
    for (const [root, includes] of [[`${update} .update-version-available`, "0.0.2"], [`${update} [role="status"]`], [`${update} .update-notes-body`]]) {
      await probe({ kind: "copy", root, includes });
    }
    await probe({ kind: "container", root: ".settings-page" });
    await probe({ kind: "container", root: update });
    await wait(notification, false);
    for (const index of [1, 2]) {
      const action = `${update} .update-actions > button:nth-child(${index})`;
      await scroll(action);
      await probe({ kind: "hit", root: action });
    }
    await click(`${update} .update-actions > button:first-child`);
    await wait(`${update} .update-actions > button:first-child:not(:disabled)`);
    await wait(`${update} .update-version-available`);
    await wait(notification, false);
  }],
  ["update-notification-offer", async ({ probe, click, wait, reload }) => {
    await wait(notification);
    await probe({ kind: "container", root: notification, inViewport: true, controls: "p,button", count: 5 });
    await probe({ kind: "copy", root: notification, includes: "0.0.2" });
    await probe({ kind: "hit", root: `${notification} .update-notes-link` });
    await probe({ kind: "hit", root: `${notification} .update-toast-actions > button:last-child` });
    await click(`${notification} .update-toast-actions > button:first-child`);
    await wait(notification, false);
    await reload();
    await wait(notification, false);
  }],
  ["activity-sheet", async ({ probe, scroll, wait, js, cell, resize }) => {
    const checksList = '.activity-sheet [data-activity-section="checks"] .activity-checks';
    const verifyChecksGrid = async (widthLabel) => {
      await wait(checksList);
      await scroll(checksList);
      await probe({ kind: "container", root: checksList });
      const metrics = await js((listSel) => {
        const sheet = document.querySelector(".activity-sheet");
        const body = document.querySelector(".activity-sheet-body");
        const list = document.querySelector(listSel);
        if (!sheet || !body || !list) return null;
        const textBoxes = (el) => {
          const rects = [];
          const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          for (let node; (node = walk.nextNode());) {
            if (!node.textContent?.trim()) continue;
            const range = document.createRange();
            range.selectNodeContents(node);
            for (const r of range.getClientRects()) {
              if (r.width > 0 && r.height > 0) rects.push(r.toJSON());
            }
          }
          return rects;
        };
        const lineCount = (rects) => {
          const tops = [];
          for (const r of rects) {
            if (!tops.some(t => Math.abs(t - r.top) <= 2)) tops.push(r.top);
          }
          return tops.length;
        };
        const listBox = list.getBoundingClientRect().toJSON();
        const rows = [...list.querySelectorAll(":scope > li")].map((row) => {
          const figure = row.querySelector(".activity-check-figure");
          const status = row.querySelector(".activity-check-status");
          const source = row.querySelector(".activity-check-source");
          const rowStyle = getComputedStyle(row);
          const beforeStyle = getComputedStyle(row, "::before");
          const figureStyle = figure ? getComputedStyle(figure) : null;
          const figureRects = figure ? textBoxes(figure) : [];
          const statusRects = status ? textBoxes(status) : [];
          return {
            statusAttr: row.dataset.status ?? null,
            hasSource: row.dataset.hasSource ?? null,
            rowDisplay: rowStyle.display,
            rowBorderLeftWidth: rowStyle.borderLeftWidth,
            rowBeforeContent: beforeStyle.content,
            rowBox: row.getBoundingClientRect().toJSON(),
            figureText: figure?.textContent ?? null,
            figureTitle: figure?.getAttribute("title") ?? null,
            figureWhiteSpace: figureStyle?.whiteSpace ?? null,
            figureTextOverflow: figureStyle?.textOverflow ?? null,
            figureScrollWidth: figure?.scrollWidth ?? 0,
            figureClientWidth: figure?.clientWidth ?? 0,
            figureBox: figure?.getBoundingClientRect().toJSON() ?? null,
            figureRects,
            figureLines: lineCount(figureRects),
            statusText: status?.textContent ?? null,
            statusScrollWidth: status?.scrollWidth ?? 0,
            statusClientWidth: status?.clientWidth ?? 0,
            statusBox: status?.getBoundingClientRect().toJSON() ?? null,
            statusRects,
            sourceBox: source?.getBoundingClientRect().toJSON() ?? null,
          };
        });
        return {
          viewportWidth: innerWidth,
          docOverflow: document.documentElement.scrollWidth - innerWidth,
          sheetOverflow: sheet.scrollWidth - sheet.clientWidth,
          bodyOverflow: body.scrollWidth - body.clientWidth,
          listOverflow: list.scrollWidth - list.clientWidth,
          listRole: list.getAttribute("role"),
          listDisplay: getComputedStyle(list).display,
          listBox,
          rows,
        };
      }, checksList);

      assert.ok(metrics, `${widthLabel}: Activity sheet checks list missing`);
      assert.equal(metrics.listRole, "list", `${widthLabel}: .activity-checks <ul> must declare role="list" for WebKit AXList semantics`);
      assert.equal(metrics.listDisplay, "grid", `${widthLabel}: .activity-checks must remain a grid`);
      assert.ok(metrics.sheetOverflow <= 1, `${widthLabel}: .activity-sheet overflowed horizontally: ${JSON.stringify(metrics)}`);
      assert.ok(metrics.bodyOverflow <= 1, `${widthLabel}: .activity-sheet-body overflowed horizontally: ${JSON.stringify(metrics)}`);
      assert.ok(metrics.listOverflow <= 1, `${widthLabel}: .activity-checks overflowed horizontally: ${JSON.stringify(metrics)}`);
      assert.ok(metrics.rows.length >= 7, `${widthLabel}: expected mixed checked rows including long figure: ${JSON.stringify(metrics.rows.map(r => r.figureText))}`);

      const first = metrics.rows[0];
      const sourcedRows = metrics.rows.filter(r => r.hasSource === "true");
      assert.ok(sourcedRows.length >= 4, `${widthLabel}: expected multiple sourced rows`);
      const firstSourced = sourcedRows[0];

      for (const [index, row] of metrics.rows.entries()) {
        assert.equal(row.rowDisplay, "grid", `${widthLabel} row ${index}: expected subgrid row display:grid`);
        assert.equal(row.rowBorderLeftWidth, "0px", `${widthLabel} row ${index}: unexpected left accent border`);
        assert.equal(row.rowBeforeContent, "none", `${widthLabel} row ${index}: unexpected ::before accent bar`);
        assert.ok(row.figureBox && row.statusBox, `${widthLabel} row ${index}: missing figure or status cell`);
        assert.equal(row.figureTitle, null, `${widthLabel} row ${index}: figure must not hide text behind a hover-only title`);
        assert.notEqual(row.figureTextOverflow, "ellipsis", `${widthLabel} row ${index}: exact figure must not truncate with ellipsis`);
        assert.notEqual(row.figureWhiteSpace, "nowrap", `${widthLabel} row ${index}: exact figure must allow wrapping`);
        assert.ok(row.figureScrollWidth <= row.figureClientWidth + 1, `${widthLabel} row ${index}: figure clipped horizontally: ${JSON.stringify(row)}`);
        assert.ok(row.statusScrollWidth <= row.statusClientWidth + 1, `${widthLabel} row ${index}: status clipped horizontally: ${JSON.stringify(row)}`);

        // Every row must share the exact same figure and status column start edges (subgrid alignment).
        assert.ok(Math.abs(row.figureBox.left - first.figureBox.left) <= 1,
          `${widthLabel} row ${index}: figure column misaligned (${row.figureBox.left} vs ${first.figureBox.left})`);
        assert.ok(Math.abs(row.statusBox.left - first.statusBox.left) <= 1,
          `${widthLabel} row ${index}: status column misaligned (${row.statusBox.left} vs ${first.statusBox.left})`);

        // Cell boundaries must stay inside the list and never collide across columns.
        assert.ok(row.figureBox.left >= metrics.listBox.left - 1, `${widthLabel} row ${index}: figure escaped list left edge`);
        assert.ok(row.figureBox.right <= row.statusBox.left + 1, `${widthLabel} row ${index}: figure collided with status column`);
        for (const rect of row.figureRects) {
          assert.ok(rect.left >= row.figureBox.left - 1 && rect.right <= row.figureBox.right + 1 && rect.right <= row.statusBox.left + 1,
            `${widthLabel} row ${index}: figure glyphs escaped figure column: ${JSON.stringify({ rect, figureBox: row.figureBox, statusBox: row.statusBox })}`);
        }
        for (const rect of row.statusRects) {
          assert.ok(rect.left >= row.statusBox.left - 1 && rect.right <= row.statusBox.right + 1,
            `${widthLabel} row ${index}: status glyphs escaped status column: ${JSON.stringify({ rect, statusBox: row.statusBox })}`);
        }
        if (row.hasSource === "true") {
          assert.ok(row.sourceBox, `${widthLabel} row ${index}: missing source cell`);
          assert.ok(Math.abs(row.sourceBox.left - firstSourced.sourceBox.left) <= 1,
            `${widthLabel} row ${index}: source column misaligned (${row.sourceBox.left} vs ${firstSourced.sourceBox.left})`);
          assert.ok(row.statusBox.right <= row.sourceBox.left + 1, `${widthLabel} row ${index}: status collided with source column`);
          assert.ok(row.sourceBox.right <= metrics.listBox.right + 1, `${widthLabel} row ${index}: source escaped list right edge`);
        } else {
          assert.ok(row.statusBox.right <= metrics.listBox.right + 1, `${widthLabel} row ${index}: full-width status escaped list right edge`);
        }
        if (index > 0) {
          const prev = metrics.rows[index - 1];
          assert.ok(row.rowBox.top >= prev.rowBox.bottom - 1,
            `${widthLabel} row ${index}: row overlapped previous row vertically (${row.rowBox.top} < ${prev.rowBox.bottom})`);
        }
      }

      const longFigure = metrics.rows.find(r => r.figureText === "$1,234,567,890,123.45");
      assert.ok(longFigure, `${widthLabel}: expected long exact figure "$1,234,567,890,123.45" row`);
      assert.ok(longFigure.figureLines >= 2, `${widthLabel}: expected long exact figure to wrap cleanly without truncation (lines=${longFigure.figureLines})`);
    };

    await verifyChecksGrid(cell.size);
    if (cell.size === "700x560") {
      await resize(320, 560);
      await verifyChecksGrid("320x560");
      await resize(700, 560);
    }
  }],
]);

export function chromiumContract({ evaluate, page, cell, reload }) {
  const js = (fn, ...args) => evaluate(`(${fn.toString()})(${args.map(arg => JSON.stringify(arg)).join(",")})`);
  const move = (x, y) => page("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  const wait = async (selector, present = true) => {
    const deadline = performance.now() + 2500;
    do {
      const found = await js(s => [...document.querySelectorAll(s)].some(el => el.getClientRects().length && getComputedStyle(el).visibility === "visible"), selector);
      if (found === present) return;
      await pause();
    } while (performance.now() < deadline);
    throw new Error(`Expected ${selector} to be ${present ? "rendered" : "absent"}`);
  };
  const probe = async request => {
    await js(settleRendered, [request.root, request.dock, request.controls && `${request.root} :is(${request.controls})`].filter(Boolean));
    const result = await js(inspectRendered, request);
    cell.probes.push({ request, result });
    return result;
  };
  const click = async root => {
    const { x, y } = await probe({ kind: "hit", root });
    await page("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await page("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  };
  const titleWithSidebar = async (root, phrase) => {
    const trigger = '[data-slot="sidebar-trigger"]';
    const opened = await js(s => Boolean(document.querySelector(s)?.getClientRects().length), `${root} [data-testid="loupist-chat-title"]`);
    if (!opened) await click(trigger);
    await wait(root);
    await probe({ kind: "copy", root, title: true, includes: phrase, label: true });
    if (!opened) {
      await page("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await page("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    }
  };
  return {
    cell, probe, click, wait, move, js, reload, titleWithSidebar,
    resize: (width, height) => page("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: false }),
    snapshot: async clip => (await page("Page.captureScreenshot", { format: "png", clip, captureBeyondViewport: false })).data,
    key: async (key, windowsVirtualKeyCode, modifiers = 0) => {
      const event = { key, code: key, windowsVirtualKeyCode, modifiers };
      // Chromium sends the carriage return with keyDown when Enter activates a button.
      await page("Input.dispatchKeyEvent", { type: "keyDown", ...event, ...(key === "Enter" ? { text: "\r", unmodifiedText: "\r" } : {}) });
      await page("Input.dispatchKeyEvent", { type: "keyUp", ...event });
    },
    escape: async () => {
      await page("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await page("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    },
    scroll: selector => js(s => document.querySelector(s)?.scrollIntoView({ block: "center" }), selector),
    type: (selector, value) => js(setComposerValue, selector, value),
    verifyText: (root, includes) => probe({ kind: "copy", root, includes }),
  };
}
