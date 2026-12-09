import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { PanelResizeHandle } from "./PanelResizeHandle";
import { useResizablePanel } from "./useResizablePanel";

const storageKey = "loupist.panelWidth.testPanel";

function Panel({ maxWidth = 720, enabled = true, panelKey = "testPanel" }: {
  maxWidth?: number;
  enabled?: boolean;
  panelKey?: string;
}) {
  const { width, handleProps } = useResizablePanel({
    panelKey, minWidth: 300, maxWidth, defaultWidth: 360, enabled,
  });
  return <div id={panelKey} data-testid="panel" style={{ width }}>
    <PanelResizeHandle label="Resize details" controls={panelKey} {...handleProps} />
  </div>;
}

const handle = () => screen.getByRole("separator", { name: "Resize details" });
const width = (value: number) => {
  expect(handle()).toHaveAttribute("aria-valuenow", String(value));
  expect(screen.getByTestId("panel")).toHaveStyle({ width: `${value}px` });
};

function pointer(target: Element | Window, type: string, clientX: number, pointerId = 1) {
  const event = new MouseEvent(type, { clientX, button: 0, cancelable: true, bubbles: true });
  fireEvent(target, Object.assign(event, { pointerId }));
}

it("captures the left-edge drag, previews its width, and saves once on release", async () => {
  render(<Panel />);
  pointer(handle(), "pointerdown", 640);
  expect(handle().setPointerCapture).toHaveBeenCalledWith(1);
  expect(document.body).toHaveStyle({ cursor: "col-resize", userSelect: "none" });
  pointer(handle(), "pointermove", 520);
  await waitFor(() => width(480));
  expect(localStorage.getItem(storageKey)).toBeNull();
  pointer(window, "pointerup", 100, 2);
  expect(handle()).toHaveAttribute("data-resizing");
  pointer(window, "pointerup", 520);
  expect(localStorage.getItem(storageKey)).toBe("480");
  expect(document.body.style.cursor).toBe("");
  expect(document.body.style.userSelect).toBe("");
  expect(handle()).not.toHaveAttribute("data-resizing");
});

it("saves the release coordinate when it differs from the last preview", async () => {
  render(<Panel />);
  pointer(handle(), "pointerdown", 640);
  pointer(window, "pointermove", 520);
  await waitFor(() => width(480));
  pointer(window, "pointerup", 475);
  width(525);
  expect(localStorage.getItem(storageKey)).toBe("525");
});

it("clamps drag adjustments and finishes a pending frame when capture is unavailable", () => {
  render(<Panel maxWidth={530} />);
  const capture = vi.spyOn(handle(), "setPointerCapture").mockImplementation(() => { throw new Error("No capture"); });
  try {
    pointer(handle(), "pointerdown", 640);
    pointer(window, "pointermove", 250);
    pointer(window, "pointerup", 250);
    width(530);
    pointer(handle(), "pointerdown", 470);
    pointer(window, "pointermove", 980);
    pointer(window, "pointerup", 980);
    width(300);
    fireEvent.doubleClick(handle());
    width(360);
    expect(localStorage.getItem(storageKey)).toBeNull();
  } finally {
    capture.mockRestore();
  }
});

it("cancels the drag on pointer cancellation, overlay entry and unmount", async () => {
  const view = render(<Panel />);
  pointer(handle(), "pointerdown", 640);
  pointer(window, "pointermove", 460);
  await waitFor(() => width(540));
  pointer(window, "pointercancel", 460);
  width(360);
  expect(localStorage.getItem(storageKey)).toBeNull();
  pointer(handle(), "pointerdown", 640);
  view.rerender(<Panel enabled={false} />);
  expect(screen.queryByRole("separator")).not.toBeInTheDocument();
  expect(document.body.style.userSelect).toBe("");
  view.rerender(<Panel />);
  pointer(handle(), "pointerdown", 640);
  pointer(window, "pointermove", 460);
  view.unmount();
  pointer(window, "pointerup", 460);
  expect(document.body.style.cursor).toBe("");
  expect(localStorage.getItem(storageKey)).toBeNull();
});

it("exposes a keyboard separator and remembers the chosen width per panel", () => {
  const panel = render(<Panel />);
  expect(handle()).toHaveAttribute("aria-orientation", "vertical");
  expect(handle()).toHaveAttribute("aria-controls", "testPanel");
  expect(handle()).toHaveAttribute("tabindex", "0");
  expect(handle()).toHaveAttribute("aria-valuemin", "300");
  expect(handle()).toHaveAttribute("aria-valuemax", "720");
  fireEvent.keyDown(handle(), { key: "ArrowLeft" });
  width(384);
  fireEvent.keyDown(handle(), { key: "ArrowRight" });
  width(360);
  fireEvent.keyDown(handle(), { key: "Home" });
  width(300);
  fireEvent.keyDown(handle(), { key: "End" });
  width(720);
  panel.unmount();
  const other = render(<Panel panelKey="anotherPanel" />);
  width(360);
  other.unmount();
  render(<Panel />);
  width(720);
  fireEvent.keyDown(handle(), { key: "Enter" });
  width(360);
  expect(localStorage.getItem(storageKey)).toBeNull();
});

it.each([
  ["broken", 360], ["Infinity", 360], ["  ", 360], ["120", 300], ["950", 560], ["455.6", 456],
])("restores stored value %j as %d pixels within current bounds", (stored, expectedWidth) => {
  localStorage.setItem(storageKey, stored);
  render(<Panel maxWidth={560} />);
  width(expectedWidth);
});

it("restores the preferred width after a temporary container constraint", () => {
  localStorage.setItem(storageKey, "640");
  const { rerender } = render(<Panel maxWidth={400} />);
  width(400);
  fireEvent.keyDown(handle(), { key: "ArrowLeft" });
  expect(localStorage.getItem(storageKey)).toBe("640");
  rerender(<Panel maxWidth={720} />);
  width(640);
});

it("supports resizing when storage reads and writes are denied", () => {
  const read = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("Denied"); });
  const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Denied"); });
  try {
    render(<Panel />);
    width(360);
    fireEvent.keyDown(handle(), { key: "ArrowLeft" });
    width(384);
  } finally {
    read.mockRestore();
    write.mockRestore();
  }
});
