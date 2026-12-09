import { render } from "@testing-library/react";
import "./tokens.css";
import "./artifacts.css";

function frame(wide: boolean) {
  const view = render(
    <aside className="artifact-panel" data-expanded="true">
      <div className="workspace-reading-column">
        {wide ? <div className="artifact-chart-shell" /> : <div className="artifact-markdown">Prose</div>}
      </div>
    </aside>,
  );
  return {
    column: view.container.querySelector(".workspace-reading-column") as HTMLElement,
    shell: view.container.querySelector(".artifact-chart-shell") as HTMLElement | null,
  };
}

it("gives an expanded chart a wide column and a horizontal frame", () => {
  const { column, shell } = frame(true);
  const width = getComputedStyle(column).maxWidth;
  expect(width).not.toBe("720px");
  expect(width).toMatch(/1200px|100%/);
  expect(getComputedStyle(shell!).aspectRatio.replaceAll(" ", "")).toMatch(/16\/9|1\.777/);
  expect(getComputedStyle(shell!).maxHeight).not.toBe("");
});

it("keeps expanded prose on the reading column", () => {
  const { column } = frame(false);
  expect(getComputedStyle(column).maxWidth).toMatch(/720px|var\(--gg-size-reading-column\)/);
});

it("gives an expanded table the same wide column", () => {
  const view = render(
    <aside className="artifact-panel" data-expanded="true">
      <div className="workspace-reading-column"><table><tbody><tr><td>wide</td></tr></tbody></table></div>
    </aside>,
  );
  expect(getComputedStyle(view.container.querySelector(".workspace-reading-column")!).maxWidth).toMatch(/1200px|100%/);
});
