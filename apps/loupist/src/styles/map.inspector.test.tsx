import { render } from "@testing-library/react";
import { Button } from "../components/ui/button";
import "./tokens.css";
import "./map.css";

const historyText = "Bloomberg, citing multiple sources, reported on December 4, 2024 that the plant was in late construction and the schedule had slipped past the next quarter.";

function inspector(width: number, height: number) {
  const view = render(
    <aside className="map-inspector" style={{ width, height }}>
      <div className="map-inspector-body">
        <button type="button" className="map-inspector-close">Close</button>
        <div className="map-inspector-title">
          <h2>TSMC</h2>
          <div className="map-kind-chip"><span>Event · Metric</span></div>
        </div>
        <section className="map-entity-history">
          <ul>
            <li>
              <Button variant="link" className="h-8 items-center whitespace-nowrap">{historyText}</Button>
              <small>Added · Dec 4, 2024 · Bloomberg</small>
            </li>
          </ul>
        </section>
      </div>
      <footer>
        <button type="button">Ask in chat</button>
      </footer>
    </aside>,
  );
  return view.container.querySelector(".map-inspector") as HTMLElement;
}

it.each([
  ["1280×820", 360, 820],
  ["700×560", 700, 403],
])("keeps history inside the scrolling body and off the footer at %s", (_label, width, height) => {
  const column = inspector(width, height);
  const body = column.querySelector(".map-inspector-body") as HTMLElement;
  const footer = column.querySelector(":scope > footer") as HTMLElement;
  const history = body.querySelector(".map-entity-history") as HTMLElement;
  const columnStyle = getComputedStyle(column);
  const bodyStyle = getComputedStyle(body);
  const footerStyle = getComputedStyle(footer);
  expect(columnStyle.display).toBe("flex");
  expect(columnStyle.flexDirection).toBe("column");
  expect(columnStyle.overflow === "hidden" || (columnStyle.overflowX === "hidden" && columnStyle.overflowY === "hidden")).toBe(true);
  expect(columnStyle.paddingBottom).toMatch(/^(0px|0)$/);
  expect(bodyStyle.overflowY).toBe("auto");
  expect(bodyStyle.minHeight).toMatch(/^(0px|0)$/);
  expect(body.contains(history)).toBe(true);
  expect(body.contains(footer)).toBe(false);
  expect(footerStyle.position).toBe("static");
  expect(footerStyle.flexShrink).toMatch(/^(0|0px)$/);
  expect(footerStyle.marginBottom).toMatch(/^(0px|0)$/);
  expect(footerStyle.borderTopStyle).toBe("solid");
  expect(footerStyle.borderTopWidth).toMatch(/^(1px|1)$/);
  expect(footerStyle.getPropertyValue("background-color")).toMatch(/var\(--gg-color-bg-raised\)|rgb/);
  expect(columnStyle.paddingTop).toMatch(/^(0px|0)$/);
  expect(Number.parseFloat(getComputedStyle(column.querySelector(".map-inspector-title")!).paddingTop)).not.toBe(0);
});

it.each([
  ["1280×820", 360],
  ["700×560", 700],
])("lets a linked history row grow past 32px without covering the next line at %s", (_label, width) => {
  const utilities = document.createElement("style");
  utilities.textContent = "@layer utilities{.h-8{height:32px}.whitespace-nowrap{white-space:nowrap}.items-center{align-items:center}}";
  document.head.appendChild(utilities);
  try {
    const column = inspector(width, 820);
    const button = column.querySelector(".map-entity-history button") as HTMLElement;
    const meta = column.querySelector(".map-entity-history small") as HTMLElement;
    const style = getComputedStyle(button);
    expect(style.height).toBe("auto");
    expect(style.height).not.toBe("32px");
    expect(style.minHeight).toMatch(/^(0px|0)$/);
    expect(style.whiteSpace).toBe("normal");
    expect(style.textAlign).toBe("left");
    expect(style.alignItems).toBe("flex-start");
    expect(style.overflowWrap).toBe("anywhere");
    expect(["", "static"]).toContain(getComputedStyle(meta).position);
    expect(button.compareDocumentPosition(meta) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(button.nextElementSibling).toBe(meta);
  } finally {
    utilities.remove();
  }
});
