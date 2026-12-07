// Serialized into Chromium and WebDriver. Keep all DOM dependencies inside this function.
export function inspectRendered(request) {
  const epsilon = 1;
  const viewport = { width: innerWidth, height: innerHeight, scale: devicePixelRatio };
  const fail = (message, observed) => {
    throw new Error(`${message} ${JSON.stringify({ request, viewport, observed })}`);
  };
  const tag = el => [el.localName, el.id, el.getAttribute("role"), el.getAttribute("data-testid"), el.getAttribute("data-range")].filter(Boolean).join("/");
  const visible = el => el.getClientRects().length && getComputedStyle(el).visibility === "visible";
  const select = (scope, selector, count) => {
    const elements = [...scope.querySelectorAll(selector)].filter(visible);
    if (elements.length !== count) fail("Unexpected rendered selector count", { selector, count, actual: elements.length });
    return elements;
  };
  const box = el => {
    const bounds = el.getBoundingClientRect();
    if (!bounds.width || !bounds.height) fail("Empty rendered box", { target: tag(el), bounds });
    return bounds.toJSON();
  };
  const insideX = (rect, owner) => rect.left >= owner.left - epsilon && rect.right <= owner.right + epsilon;
  const textRects = function* (el) {
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node; (node = walk.nextNode());) {
      if (!node.textContent.trim() || !visible(node.parentElement)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      yield* range.getClientRects();
    }
  };
  const hitAt = (el, x, y) => {
    if (!el.contains(document.elementFromPoint(x, y))) fail("Target is covered", {
      target: tag(el), x, y, bounds: box(el), stack: document.elementsFromPoint(x, y).slice(0, 5).map(tag),
    });
    return { x, y };
  };
  const root = select(document, request.root, 1)[0];
  const bounds = box(root);
  switch (request.kind) {
    case "hit": {
      if (root.matches(":disabled,[aria-disabled=true]") || root.closest("[inert]")) fail("Target is unavailable", tag(root));
      for (const [u, v] of [[.5, .5], [.25, .5], [.75, .5], [.5, .25], [.5, .75]]) {
        hitAt(root, bounds.left + u * bounds.width, bounds.top + v * bounds.height);
      }
      return { ...hitAt(root, Math.round(bounds.left + bounds.width / 2), Math.round(bounds.top + bounds.height / 2)), bounds };
    }
    case "overlap": {
      const dock = box(select(document, request.dock, 1)[0]);
      const left = Math.max(bounds.left, dock.left, 0);
      const right = Math.min(bounds.right, dock.right, innerWidth);
      const top = Math.max(bounds.top, dock.top, 0);
      const bottom = Math.min(bounds.bottom, dock.bottom, innerHeight);
      if (right - left < 4 || bottom - top < 4) fail("Fixture did not exercise dock overlap", { bounds, dock });
      const points = [.25, .5, .75].map(f => hitAt(root, left + (right - left) * f, (top + bottom) / 2));
      return { bounds, dock, points };
    }
    case "row": {
      const controls = select(root, request.controls, request.count);
      const centers = controls.map(el => { const r = box(el); return r.top + r.height / 2; });
      if (Math.max(...centers) - Math.min(...centers) > request.maxDeltaPx) fail("Row centers differ", centers);
      return { centers };
    }
    case "table": {
      const code = [...root.querySelectorAll("tr > :first-child code")].find(el => el.textContent === request.literal && visible(el));
      if (!code?.closest("td,th").nextElementSibling?.innerText.includes(request.neighbor)) fail("Missing stress row or adjacent text");
      let fragments = 0;
      for (const row of root.rows) for (const [col, cell] of [...row.cells].entries()) {
        const owner = box(cell);
        const next = row.cells[col + 1]?.getBoundingClientRect();
        const rects = [...cell.querySelectorAll("*")].filter(visible).flatMap(el => [...el.getClientRects()]);
        for (const rect of [...rects, ...textRects(cell)]) {
          if (!rect.width || !rect.height) continue;
          if (!insideX(rect, owner) || (next && rect.right > next.left + epsilon)) {
            fail("Content escaped its table cell", { row: row.rowIndex, col, rect, owner, next });
          }
          fragments++;
        }
      }
      if (!fragments) fail("Missing table content");
      return { bounds, fragments };
    }
    case "container": {
      const left = bounds.left + root.clientLeft;
      const owner = { left, right: left + root.clientWidth };
      if (root.scrollWidth > root.clientWidth + epsilon) fail("Horizontal overflow", { bounds, client: root.clientWidth, scroll: root.scrollWidth });
      for (const el of [...root.children].filter(visible)) {
        for (const rect of el.getClientRects()) {
          if (rect.width && rect.height && !insideX(rect, owner)) fail("Child crosses container edge", { target: tag(el), rect, owner });
        }
      }
      if (request.width && Math.abs(bounds.width - request.width) > epsilon) fail("Unexpected container width", bounds);
      if (request.inViewport && (!insideX(bounds, { left: 0, right: innerWidth }) || bounds.top < -epsilon || bounds.bottom > innerHeight + epsilon)) {
        fail("Container escapes viewport", bounds);
      }
      if (request.controls) {
        const peers = select(root, request.controls, request.count);
        const boxes = peers.map(box);
        for (const [i, el] of peers.entries()) {
          for (const rect of textRects(el)) if (!insideX(rect, boxes[i])) fail("Clipped control or label", { target: tag(el), rect, owner: boxes[i] });
          for (const other of boxes.slice(0, i)) {
            if (Math.min(other.right, boxes[i].right) - Math.max(other.left, boxes[i].left) > epsilon &&
                Math.min(other.bottom, boxes[i].bottom) - Math.max(other.top, boxes[i].top) > epsilon) {
              fail("Controls overlap", { other, bounds: boxes[i] });
            }
          }
        }
      }
      return { bounds, scrollWidth: root.scrollWidth };
    }
    case "copy": {
      const bad = /\$[a-z]+(?:-[a-z0-9]+)+|을\(를\)|를\(을\)|이\(가\)|가\(이\)|은\(는\)|는\(은\)|과\(와\)|와\(과\)|아\(야\)|야\(아\)|으로\(로\)|\(으\)로/u;
      const content = root.innerText.trim();
      const strings = [content];
      for (const el of [root, ...root.querySelectorAll("[aria-label],[title],[placeholder]")].filter(visible)) {
        strings.push(...["aria-label", "title", "placeholder"].map(name => el.getAttribute(name)).filter(Boolean));
      }
      for (const value of strings) {
        if (bad.test(value) || (request.title && /^\s*\$/u.test(value))) fail("Unrendered interface token", value);
      }
      if (!content || (request.includes && !content.includes(request.includes))) fail("Missing rendered copy", content);
      const label = root.getAttribute("aria-label");
      if (request.label && !label?.includes(request.includes)) fail("Missing title in accessible label", label);
      return { content, label };
    }
    case "user-select": {
      if (!root.closest("[data-testid=app-shell]")) fail("Selection target is outside the styled app shell", tag(root));
      const { userSelect, webkitUserSelect } = getComputedStyle(root);
      if (userSelect !== request.expected || webkitUserSelect !== request.expected) {
        fail("Unexpected text selection style", { userSelect, webkitUserSelect });
      }
      return { userSelect, webkitUserSelect };
    }
    default:
      fail("Unknown rendered probe", request.kind);
  }
}

// Await geometry, then inspect the observed layout once. A stable obstruction
// or shifted row should fail immediately with the state that caused it.
export async function settleRendered(selectors) {
  const measure = () => selectors.flatMap(selector => [...document.querySelectorAll(selector)].flatMap(el => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return [x, y, width, height];
  }));
  let previous = measure();
  const deadline = performance.now() + 750;
  while (performance.now() < deadline) {
    // An occluded WKWebView can suspend frames while layout is measurable.
    await new Promise(resolve => {
      const frame = requestAnimationFrame(() => { clearTimeout(timer); resolve(); });
      const timer = setTimeout(() => { cancelAnimationFrame(frame); resolve(); }, 75);
    });
    const current = measure();
    if (current.length === previous.length && current.every((value, i) => Math.abs(value - previous[i]) <= .5)) return;
    previous = current;
  }
  throw new Error(`Rendered geometry did not settle: ${selectors.join(", ")}`);
}
