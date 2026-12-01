import assert from "node:assert/strict";
import { exerciseComposerDock, setComposerValue } from "../e2e/composer-dock-contract.mjs";
import { inspectRendered, settleRendered } from "../e2e/rendered-invariants.mjs";

const composer = "textarea[data-chat-composer]";
const report = '[data-deep-research-after][data-outcome="finished"]';
const plan = "[data-deep-research-plan]";
const learn = "[data-deep-research-keep-learning]";
const title = '[data-testid="loupist-chat-button"][data-thread-id="preview-chat"]';
const notification = '[data-testid="update-notification-card"]';
const asset = ".asset-page";
const ranges = ".price-chart-ranges";
const since = ".since-read";
const update = ".update-card";
const pause = () => new Promise(resolve => setTimeout(resolve, 35));

export const renderedScenarios = new Map([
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
    const steerBtn = ".composer .composer-steer-action";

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
          if (!saving && !deepOn) enabled.push(steerBtn);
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
  ["research-finished-table", async ({ probe, scroll, titleWithSidebar, cell }) => {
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
    await probe({ kind: "container", root: ".chat-reading-pane" });
  }],
  ["asset-sidebar-contract", async ({ probe, scroll, click, wait, js, cell, move, resize }) => {
    await wait(`${ranges} [data-range="1Y"]`);
    const { content: assetName } = await probe({ kind: "copy", root: ".asset-page-title h1" });
    await probe({ kind: "copy", root: ".asset-page-header" });
    await probe({ kind: "copy", root: `${asset} .asset-quote [data-price-date]` });
    await probe({ kind: "copy", root: `${asset} .asset-history` });
    const side = ".asset-page-side";
    const sidebar = await probe({ kind: "container", root: side, width: cell.size === "1280x820" ? 320 : undefined });
    const main = await probe({ kind: "container", root: ".asset-page-main" });
    if (cell.size === "1280x820") assert.ok(sidebar.bounds.left >= main.bounds.right, "Asset sidebar must be beside the chart");
    else assert.ok(sidebar.bounds.top >= main.bounds.bottom && Math.abs(sidebar.bounds.left - main.bounds.left) <= 1, "Asset sidebar must stack below the chart");

    for (const root of [".asset-ask-box", ".asset-thesis", since, ".asset-bot-card", ".asset-lines-card", ".asset-line-row"]) {
      await probe({ kind: "container", root });
      await probe({ kind: "copy", root });
    }
    const segmented = `${since} .map-segmented`;
    const assertSinceReadContained = async ({ dateOpen }) => {
      await probe({ kind: "container", root: since });
      await probe({ kind: "container", root: segmented, controls: "button", count: 3 });
      if (dateOpen) {
        await probe({ kind: "container", root: `${since} .app-date-field`, controls: '[data-slot="select-trigger"]', count: 3 });
      }
      const metrics = await js((selector) => {
        const card = document.querySelector(selector);
        const cardRect = card.getBoundingClientRect();
        const offenders = [];
        for (const el of card.querySelectorAll("button, input, [role='group'], .app-date-field, [data-slot='select-trigger'], .change-feed-row, .change-feed-row *")) {
          if (!el.getClientRects().length || getComputedStyle(el).visibility !== "visible") continue;
          const r = el.getBoundingClientRect();
          if (r.right > cardRect.right + 1 || r.left < cardRect.left - 1) {
            offenders.push({ tag: el.localName, cls: el.className, text: el.textContent?.trim().slice(0, 40), rect: r.toJSON() });
          }
        }
        return { cardRect: cardRect.toJSON(), scrollWidth: card.scrollWidth, clientWidth: card.clientWidth, offenders };
      }, since);
      assert.ok(metrics.scrollWidth <= metrics.clientWidth + 1, `Recent changes card overflows horizontally: ${JSON.stringify(metrics)}`);
      assert.deepEqual(metrics.offenders, [], `Controls inside Recent changes escaped card bounds: ${JSON.stringify(metrics)}`);
    };
    await assertSinceReadContained({ dateOpen: false });
    for (const index of [1, 2, 3]) {
      const control = `${segmented} button:nth-child(${index})`;
      await scroll(control);
      await probe({ kind: "hit", root: control });
    }
    // Switch to 30d and then Since date... so the date selector is verified inside the card too.
    await click(`${segmented} button:nth-child(2)`);
    await wait(`${segmented} button:nth-child(2)[aria-pressed="true"]`);
    await wait(`${since} .change-feed-row [data-slot="button"]`);
    await assertSinceReadContained({ dateOpen: false });

    await click(`${segmented} button:nth-child(3)`);
    await wait(`${since} .app-date-field`);
    await assertSinceReadContained({ dateOpen: true });

    if (cell.size === "1280x820") {
      await resize(1440, 900);
      await assertSinceReadContained({ dateOpen: true });
      await click(`${segmented} button:nth-child(2)`);
      await wait(`${segmented} button:nth-child(2)[aria-pressed="true"]`);
      await assertSinceReadContained({ dateOpen: false });
      await resize(1280, 820);
    }
    await click(`${segmented} button:nth-child(1)`);
    await wait(`${segmented} button:nth-child(1)[aria-pressed="true"]`);
    await probe({ kind: "container", root: ".asset-line-row", controls: ":scope > span, .asset-line-actions", count: 2 });
    await probe({ kind: "container", root: ".asset-line-actions", controls: "button", count: 2 });
    for (const index of [1, 2]) {
      const control = `.asset-line-actions > button:nth-child(${index})`;
      await scroll(control);
      await probe({ kind: "hit", root: control });
    }

    await scroll(ranges);
    const snapshot = () => js(() => ({
      buttons: [...document.querySelectorAll(".price-chart-ranges [data-range]")].map(el => {
        const style = getComputedStyle(el);
        return { range: el.dataset.range, pressed: el.getAttribute("aria-pressed"), fill: style.backgroundColor, ink: style.color };
      }),
      line: document.querySelector(".price-chart-line")?.getAttribute("d"),
      summary: document.querySelector(".price-chart-label")?.innerText,
    }));
    const active = ({ buttons }) => buttons.filter(button => button.pressed === "true").map(button => button.range);
    let before = await snapshot();
    assert.deepEqual(active(before), ["1Y"], "Asset chart should default to 1Y");
    for (const range of ["1M", "3M"]) {
      const next = `${ranges} [data-range="${range}"]`;
      await click(next);
      await move(1, 1);
      await wait(`${next}[aria-pressed="true"]`);
      const after = await snapshot();
      assert.deepEqual(active(after), [range], "Exactly the new price range must be selected");
      assert.ok(after.line && after.line !== before.line && after.summary !== before.summary, "Price range must change the plot and summary");
      const [oldRange] = active(before);
      const appearance = (state, choice) => {
        const { fill, ink } = state.buttons.find(button => button.range === choice);
        return { fill, ink };
      };
      assert.notDeepEqual(appearance(before, oldRange), appearance(before, range), "Selected pill must have a distinct appearance");
      assert.deepEqual(appearance(before, oldRange), appearance(after, range), "Selected appearance must follow the range");
      assert.deepEqual(appearance(before, range), appearance(after, oldRange), "Previous pill must return to its unselected appearance");
      before = after;
    }

    const bot = ".asset-bot-card";
    await probe({ kind: "copy", root: bot });
    await probe({ kind: "container", root: `${bot} ul`, controls: "button", count: 2 });
    for (const index of [1, 2]) {
      const idea = `${bot} li:nth-child(${index}) button`;
      await scroll(idea);
      await probe({ kind: "hit", root: idea });
    }
    const delegate = `${bot} [data-asset-delegate]`;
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
    escape: async () => {
      await page("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await page("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    },
    scroll: selector => js(s => document.querySelector(s)?.scrollIntoView({ block: "center" }), selector),
    type: (selector, value) => js(setComposerValue, selector, value),
    verifyText: (root, includes) => probe({ kind: "copy", root, includes }),
  };
}
