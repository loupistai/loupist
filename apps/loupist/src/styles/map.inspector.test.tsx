import { render } from "@testing-library/react";
import "./tokens.css";
import "./map.css";

it("keeps the kind chip inside the inspector and wraps history above an opaque footer", () => {
  const view = render(
    <aside className="map-inspector">
      <button type="button" className="map-inspector-close">Close</button>
      <div className="map-inspector-title">
        <h2>TSMC</h2>
        <div className="map-kind-chip"><span>Event · Metric</span></div>
      </div>
      <section className="map-entity-history">
        <ul>
          <li>
            <p>Bloomberg, citing multiple sources, reported on December 4, 2024 that the plant was in late construction and the schedule had slipped.</p>
            <button type="button" className="whitespace-nowrap">Open the claim</button>
          </li>
        </ul>
      </section>
      <footer>
        <button type="button">Ask in chat</button>
      </footer>
    </aside>,
  );
  const title = view.container.querySelector(".map-inspector-title") as HTMLElement;
  const history = view.container.querySelector(".map-entity-history p") as HTMLElement;
  const historyButton = view.container.querySelector(".map-entity-history button") as HTMLElement;
  const footer = view.container.querySelector("footer") as HTMLElement;
  const close = view.container.querySelector(".map-inspector-close") as HTMLElement;
  expect(getComputedStyle(title).paddingTop).toMatch(/^(4px|var\(--gg-space-1\))$/);
  expect(getComputedStyle(close).marginBottom).toBe("0px");
  for (const node of [history, historyButton]) {
    const style = getComputedStyle(node);
    expect(style.minWidth).toMatch(/^0(?:px)?$/);
    expect(style.whiteSpace).toBe("normal");
    expect(style.overflowWrap).toBe("anywhere");
  }
  const bar = getComputedStyle(footer);
  expect(bar.position).toBe("sticky");
  expect(bar.zIndex).toMatch(/^(10|var\(--gg-z-sticky\))$/);
  expect(bar.borderTopStyle).toBe("solid");
  expect(bar.borderTopWidth).toMatch(/^(1px|1)$/);
  expect(bar.getPropertyValue("background-color")).toMatch(/var\(--gg-color-bg-raised\)|rgb/);
  expect(getComputedStyle(view.container.querySelector(".map-inspector")!).scrollPaddingBottom).toMatch(/calc\(|[1-9]/);
});
