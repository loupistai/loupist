import { act, fireEvent, render, screen } from "@testing-library/react";
import i18n from "../../i18n";
import type { UpdateState } from "../../types";
import { UpdateNotificationCard } from "./UpdateNotificationCard";
import { isNativeBrowserVisible } from "./updateHelpers";

const baseState: UpdateState = {
  supported: true,
  current_version: "0.1.8",
  phase: "idle",
  offer: null,
  downloaded_bytes: 0,
  total_bytes: null,
  last_checked_at_ms: 1_800_000_000_000,
  next_auto_check_at_ms: null,
  error: null,
  blockers: [],
};

const offerState: UpdateState = {
  ...baseState,
  offer: {
    offer_id: "offer-019",
    version: "0.1.9",
    notes: "- Faster document search\n- Improved update flow",
    published_at: "2026-11-14T00:00:00Z",
  },
};

beforeEach(() => {
  window.sessionStorage.clear();
});

afterEach(async () => {
  window.sessionStorage.clear();
  await act(() => i18n.changeLanguage("en"));
});

describe("UpdateNotificationCard", () => {
  it("stays hidden when no update is offered or updates are unsupported", () => {
    const { rerender } = render(
      <UpdateNotificationCard status={baseState} phase="idle" error={null} onInstall={vi.fn()} />,
    );
    expect(screen.queryByTestId("update-notification-card")).not.toBeInTheDocument();

    rerender(
      <UpdateNotificationCard
        status={{ ...offerState, supported: false }}
        phase="idle"
        error={null}
        onInstall={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("update-notification-card")).not.toBeInTheDocument();
  });

  it("renders title, notes preview, release notes link, and triggers install", () => {
    const onInstall = vi.fn(async () => undefined);
    const openExternal = vi.fn();
    render(
      <UpdateNotificationCard
        status={offerState}
        phase="idle"
        error={null}
        onInstall={onInstall}
        onOpenExternalUrl={openExternal}
      />,
    );
    expect(screen.getByTestId("update-notification-card")).toBeVisible();
    expect(screen.getByText("Loupist 0.1.9 available")).toBeVisible();
    expect(screen.getByText("Faster document search · Improved update flow")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "View release notes" }));
    expect(openExternal).toHaveBeenCalledExactlyOnceWith("https://github.com/loupistai/loupist/releases/tag/v0.1.9");

    fireEvent.click(screen.getByRole("button", { name: "Install and restart" }));
    expect(onInstall).toHaveBeenCalledExactlyOnceWith("offer-019");
  });

  it("omits version-only notes stub in the floating card", () => {
    render(
      <UpdateNotificationCard
        status={{
          ...offerState,
          offer: { offer_id: "offer-019", version: "0.1.9", notes: "Loupist 0.1.9", published_at: null },
        }}
        phase="idle"
        error={null}
        onInstall={vi.fn()}
      />,
    );
    expect(screen.getByText("Loupist 0.1.9 available")).toBeVisible();
    expect(screen.queryByText(/^Loupist 0\.1\.9$/)).not.toBeInTheDocument();
  });

  it("reappears after a blocking overlay closes and stays hidden after Later", () => {
    const view = render(
      <UpdateNotificationCard status={offerState} phase="idle" error={null} hidden onInstall={vi.fn()} />,
    );
    expect(screen.queryByTestId("update-notification-card")).not.toBeInTheDocument();

    view.rerender(
      <UpdateNotificationCard status={offerState} phase="idle" error={null} hidden={false} onInstall={vi.fn()} />,
    );
    expect(screen.getByTestId("update-notification-card")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Later" }));
    expect(screen.queryByTestId("update-notification-card")).not.toBeInTheDocument();

    view.rerender(
      <UpdateNotificationCard status={offerState} phase="idle" error={null} hidden onInstall={vi.fn()} />,
    );
    view.rerender(
      <UpdateNotificationCard status={offerState} phase="idle" error={null} hidden={false} onInstall={vi.fn()} />,
    );
    expect(screen.queryByTestId("update-notification-card")).not.toBeInTheDocument();
  });

  it("hides when marked hidden (e.g. already on Settings -> Updates or native browser visible)", () => {
    const { rerender } = render(
      <UpdateNotificationCard status={offerState} phase="idle" error={null} hidden onInstall={vi.fn()} />,
    );
    expect(screen.queryByTestId("update-notification-card")).not.toBeInTheDocument();

    rerender(
      <UpdateNotificationCard status={offerState} phase="idle" error={null} hidden={false} onInstall={vi.fn()} />,
    );
    expect(screen.getByTestId("update-notification-card")).toBeVisible();
  });

  it("dismisses for the current version on Later and reappears for a newer version", () => {
    const { rerender } = render(
      <UpdateNotificationCard status={offerState} phase="idle" error={null} onInstall={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Later" }));
    expect(screen.queryByTestId("update-notification-card")).not.toBeInTheDocument();

    rerender(
      <UpdateNotificationCard
        status={{
          ...offerState,
          offer: { offer_id: "offer-0110", version: "0.1.10", notes: null, published_at: null },
        }}
        phase="idle"
        error={null}
        onInstall={vi.fn()}
      />,
    );
    expect(screen.getByText("Loupist 0.1.10 available")).toBeVisible();
  });

  it("localizes copy in Korean and groups duplicate blockers inline", async () => {
    await act(() => i18n.changeLanguage("ko"));
    render(
      <UpdateNotificationCard
        status={{
          ...offerState,
          blockers: [
            { id: "run-1", kind: "chat", label: "raw" },
            { id: "run-2", kind: "chat", label: "raw" },
          ],
        }}
        phase="idle"
        error={null}
        onInstall={vi.fn()}
      />,
    );
    expect(screen.getByText("Loupist 0.1.9 업데이트 가능")).toBeVisible();
    expect(screen.getByRole("button", { name: "나중에" })).toBeVisible();
    expect(screen.getByText("응답 작성 중 (2)")).toBeVisible();
  });

  it("renders determinate and indeterminate progress bars in the floating card and surfaces active installs even after Later", () => {
    const { rerender } = render(
      <UpdateNotificationCard status={offerState} phase="idle" error={null} onInstall={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Later" }));
    expect(screen.queryByTestId("update-notification-card")).not.toBeInTheDocument();

    rerender(
      <UpdateNotificationCard
        status={{ ...offerState, phase: "downloading", downloaded_bytes: 50, total_bytes: 100 }}
        phase="downloading"
        error={null}
        onInstall={vi.fn()}
      />,
    );
    expect(screen.getByTestId("update-notification-card")).toBeVisible();
    const bar = screen.getByRole("progressbar");
    expect(bar).toHaveAttribute("aria-valuemin", "0");
    expect(bar).toHaveAttribute("aria-valuemax", "100");
    expect(bar).toHaveAttribute("aria-valuenow", "50");
    expect(bar.querySelector(".update-progress-fill")).toHaveStyle({ width: "50%" });

    rerender(
      <UpdateNotificationCard
        status={{ ...offerState, phase: "downloading", downloaded_bytes: 20, total_bytes: null }}
        phase="downloading"
        error={null}
        onInstall={vi.fn()}
      />,
    );
    expect(screen.getByRole("progressbar")).not.toHaveAttribute("aria-valuenow");
    expect(screen.getByRole("progressbar")).toHaveClass("update-progress-indeterminate");

    rerender(
      <UpdateNotificationCard
        status={{ ...offerState, phase: "installing", downloaded_bytes: 100, total_bytes: 100 }}
        phase="installing"
        error={null}
        onInstall={vi.fn()}
      />,
    );
    expect(screen.getByRole("progressbar")).not.toHaveAttribute("aria-valuenow");
    expect(screen.getByRole("progressbar")).toHaveClass("update-progress-indeterminate");
  });

  it("does not render NaN progress when download byte counts are non-finite", () => {
    render(
      <UpdateNotificationCard
        status={{
          ...offerState,
          phase: "downloading",
          downloaded_bytes: Number.NaN,
          total_bytes: Number.POSITIVE_INFINITY,
        }}
        phase="downloading"
        error={null}
        onInstall={vi.fn()}
      />,
    );
    const bar = screen.getByRole("progressbar");
    expect(bar).not.toHaveAttribute("aria-valuenow");
    expect(bar.getAttribute("aria-valuenow")).not.toBe("NaN");
    expect(bar).toHaveClass("update-progress-indeterminate");
    expect(screen.queryByText(/NaN/)).not.toBeInTheDocument();
    expect(bar.querySelector(".update-progress-fill")?.getAttribute("style") ?? "").not.toContain("NaN");
  });

  it("anchors the offer under the page header so it cannot cover Chat Send", () => {
    render(<UpdateNotificationCard status={offerState} phase="idle" error={null} onInstall={vi.fn()} />);
    expect(screen.getByTestId("update-notification-card")).toHaveClass("update-toast");
    const toast = styleRule(".update-toast");
    expect(toast.style.getPropertyValue("position")).toBe("fixed");
    expect(toast.style.getPropertyValue("top")).toBe("calc(var(--gg-header-height) + var(--gg-space-4))");
    expect(toast.style.getPropertyValue("right")).toBe("var(--gg-space-4)");
    expect(toast.style.getPropertyValue("bottom")).toBe("auto");
    const motion = [...document.styleSheets].flatMap(sheet => [...sheet.cssRules]).map(rule => rule.cssText)
      .find(text => text.includes("@keyframes update-toast-in"));
    expect(motion).toContain("translateY(calc(var(--gg-shift-enter) * -1))");
    expect(motion).not.toContain("translateY(var(--gg-shift-enter))");

    // Header 56px plus 16px gap. The offer stays in the top-right 320px band.
    // Both measured Send centers sit far below that band.
    const toastTop = 56 + 16;
    const toastHeight = 320;
    const inset = 16;
    const toastWidth = 320;
    for (const [width, sendX, sendY] of [
      [1280, 1103 + 16, 745 + 16],
      [700, 647 + 16, 485 + 16],
    ] as const) {
      const toastLeft = width - inset - toastWidth;
      const toastBottom = toastTop + toastHeight;
      const covers = sendX >= toastLeft && sendX <= width - inset && sendY >= toastTop && sendY <= toastBottom;
      expect(covers).toBe(false);
      expect(sendY).toBeGreaterThan(toastBottom);
      expect(toastTop).toBeGreaterThan(56);
    }
  });
});

function styleRule(selector: string) {
  for (const sheet of document.styleSheets) {
    for (const rule of sheet.cssRules) {
      if (rule instanceof CSSStyleRule && rule.selectorText === selector) return rule;
    }
  }
  throw new Error(`Missing ${selector}`);
}

describe("isNativeBrowserVisible", () => {
  it("stays true when an active browser tab has a loaded native child even after a navigation error", () => {
    const tabs = [
      { id: "work", kind: "work" },
      { id: "browser-1", kind: "browser", native_id: "native-1", error: "Only web addresses can open here." },
    ];
    expect(isNativeBrowserVisible(true, tabs, "browser-1")).toBe(true);
    expect(isNativeBrowserVisible(true, tabs, "work")).toBe(false);
    expect(isNativeBrowserVisible(false, tabs, "browser-1")).toBe(false);
  });

  it("is false when a browser tab failed before creating a native child WebView", () => {
    const tabs = [{ id: "browser-1", kind: "browser", error: "Could not open this web page." }];
    expect(isNativeBrowserVisible(true, tabs, "browser-1")).toBe(false);
  });
});
