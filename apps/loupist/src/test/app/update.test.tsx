import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "@/i18n";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { UpdateSettingsCard } from "../../components/settings/UpdateSettingsCard";
import { useAppUpdate } from "../../components/settings/useAppUpdate";
import type { UpdateState } from "../../types";
import { mainTab, openApp } from "../renderApp";

const OFFER_ID = "d7fb1bc8-0678-42f5-a20c-2ec5dc953728";
const current: UpdateState = {
  supported: true, current_version: "0.0.1", phase: "idle", offer: null, downloaded_bytes: 0, total_bytes: null,
  last_checked_at_ms: 1_786_233_600_000, next_auto_check_at_ms: 1_786_320_000_000, error: null, blockers: [],
};
const available: UpdateState = {
  ...current,
  offer: { offer_id: OFFER_ID, version: "1.1.0", notes: "Adds signed updates and improves Memory history.", published_at: "2026-08-09T00:00:00Z" },
};
const openUpdates = async (status: UpdateState) => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const statusSpy = vi.spyOn(bridge, "updateStatus").mockResolvedValue(status);
  const check = vi.spyOn(bridge, "updateCheck").mockResolvedValue(current);
  await openApp(bridge);
  await waitFor(() => expect(statusSpy).toHaveBeenCalled());
  expect(check).not.toHaveBeenCalled();
  await user.click(await mainTab(/Settings/));
  await user.click(await screen.findByRole("button", { name: /^Updates/ }));
  return { user, bridge, check };
};

describe("Loupist · Updates", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });

  afterEach(() => {
    window.sessionStorage.clear();
  });

  it("does not call the app up to date before a successful check", async () => {
    await openUpdates({ ...current, last_checked_at_ms: null });
    await screen.findByRole("button", { name: "Check for updates" });
    expect(screen.queryByText("Loupist is up to date")).not.toBeInTheDocument();
    expect(screen.getByText("Check for updates to see the installed and latest versions.")).toBeVisible();
  });

  it("does not call a failed check up to date", async () => {
    await openUpdates({ ...current, error: "Could not check for updates. Loupist will retry." });
    await screen.findByRole("button", { name: "Check for updates" });
    expect(screen.queryByText("Loupist is up to date")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't check for updates. Loupist will try again later.");
  });

  it("loads native status and checks manually from Settings", async () => {
    const { user, check } = await openUpdates(current);
    await user.click(await screen.findByRole("button", { name: "Check for updates" }));
    await waitFor(() => expect(check).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Loupist is up to date")).toBeVisible();
  });

  it("shows availability without auto-installing and submits only the opaque offer on intent", async () => {
    const { user, bridge } = await openUpdates(available);
    const install = vi.spyOn(bridge, "updateInstall").mockResolvedValue({ outcome: "cancelled", blockers: [] });
    expect((await screen.findAllByLabelText("Update available"))[0]).toBeVisible();
    expect(await screen.findByText("Loupist 1.1.0 is available")).toBeVisible();
    expect(install).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Install and restart" }));
    await waitFor(() => expect(install).toHaveBeenCalledWith({
      offer_id: OFFER_ID,
      confirmation: {
        title: "Install Loupist update",
        message: "Update Loupist from 0.0.1 to 1.1.0? Active work has been checked. Loupist will download the signed update, install it and restart right away.",
        install: "Install and restart",
        cancel: "Not now",
      },
    }));
  });

  it("words the native confirmation in Korean", async () => {
    await act(async () => { await i18n.changeLanguage("ko"); });
    try {
      const bridge = new MockLoupistBridge({ delay_ms: 0 });
      vi.spyOn(bridge, "updateStatus").mockResolvedValue(available);
      const install = vi.spyOn(bridge, "updateInstall").mockResolvedValue({ outcome: "cancelled", blockers: [] });
      const { result } = renderHook(() => useAppUpdate(bridge));
      await waitFor(() => expect(result.current.status?.offer?.offer_id).toBe(OFFER_ID));
      await act(() => result.current.installUpdate(OFFER_ID));
      expect(install).toHaveBeenCalledWith({
        offer_id: OFFER_ID,
        confirmation: {
          title: "Loupist 업데이트 설치",
          message: "Loupist를 업데이트하시겠습니까? 현재 버전 0.0.1, 새 버전 1.1.0. 진행 중인 작업을 확인했습니다. 서명된 업데이트를 내려받아 설치한 뒤 바로 다시 시작합니다.",
          install: "설치 후 다시 시작",
          cancel: "나중에",
        },
      });
      render(<UpdateSettingsCard status={available} phase="confirming" error={null} onCheck={vi.fn()} onInstall={vi.fn()} />);
      expect(screen.getByText("방금 열린 확인 창에서 선택하십시오.")).toBeVisible();
    } finally { await act(async () => { await i18n.changeLanguage("en"); }); }
  });

  it("says where to confirm while the native dialog is open", () => {
    render(<UpdateSettingsCard status={available} phase="confirming" error={null} onCheck={vi.fn()} onInstall={vi.fn()} />);
    expect(screen.getByText("Confirm in the dialog that just opened.")).toBeVisible();
  });

  it("dates a release the updater sent in its own form, never the raw text", async () => {
    await act(async () => { await i18n.changeLanguage("ko"); });
    try {
      const raw = { ...available, offer: { ...available.offer!, published_at: "2026-11-14 8:50:41.0 +00:00:00" } };
      render(<UpdateSettingsCard status={raw} phase="idle" error={null} onCheck={vi.fn()} onInstall={vi.fn()} />);
      expect(screen.getByText("2026년 11월 14일")).toBeVisible();
      expect(screen.queryByText(/8:50:41/)).not.toBeInTheDocument();
    } finally { await act(async () => { await i18n.changeLanguage("en"); }); }
  });

  it("leaves out a release date it cannot read", () => {
    const unreadable = { ...available, offer: { ...available.offer!, published_at: "soon" } };
    render(<UpdateSettingsCard status={unreadable} phase="idle" error={null} onCheck={vi.fn()} onInstall={vi.fn()} />);
    expect(screen.queryByText(/Released/)).not.toBeInTheDocument();
    expect(screen.queryByText("soon")).not.toBeInTheDocument();
  });

  it("dates a Korean release in the long form", async () => {
    await act(async () => { await i18n.changeLanguage("ko"); });
    try {
      render(<UpdateSettingsCard status={available} phase="idle" error={null} onCheck={vi.fn()} onInstall={vi.fn()} />);
      expect(screen.getByText("2026년 8월 9일")).toBeVisible();
    } finally { await act(async () => { await i18n.changeLanguage("en"); }); }
  });

  it("shows active-work blockers without offering force quit", async () => {
    const { user, bridge } = await openUpdates(available);
    vi.spyOn(bridge, "updateInstall").mockResolvedValue({ outcome: "blocked", blockers: [{ id: "run-1", kind: "memory_mutation", label: "memory update for Loupist value (session-1)" }] });
    await user.click(await screen.findByRole("button", { name: "Install and restart" }));
    expect(await screen.findByText("Waiting for 1 thing to finish")).toBeVisible();
    expect(screen.getByText("Changing Memory")).toBeVisible();
    expect(screen.queryByText(/session-1/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /force/i })).not.toBeInTheDocument();
  });

  it("renders native download progress", async () => {
    await openUpdates({ ...available, phase: "downloading", downloaded_bytes: 50, total_bytes: 100 });
    expect(await screen.findByText("Downloading and verifying the update… 50%")).toBeVisible();
  });

  it("opens GitHub release notes from Settings -> Updates", async () => {
    const { user, bridge } = await openUpdates(available);
    const external = vi.spyOn(bridge, "openExternalUrl").mockResolvedValue(undefined);
    await user.click(await screen.findByRole("button", { name: "View release notes" }));
    expect(external).toHaveBeenCalledWith("https://github.com/loupistai/loupist/releases/tag/v1.1.0");
  });

  it("shows the bottom-right update card on detected updates, hides it on Settings -> Updates, and keeps the sidebar badge on Later", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    vi.spyOn(bridge, "updateStatus").mockResolvedValue(available);
    const install = vi.spyOn(bridge, "updateInstall").mockResolvedValue({ outcome: "cancelled", blockers: [] });
    await openApp(bridge);

    const card = await screen.findByTestId("update-notification-card");
    expect(card).toBeVisible();
    expect(card).toHaveTextContent("Loupist 1.1.0 available");

    // Clicking Install from the floating card uses the exact same safe confirmation contract.
    await user.click(screen.getByRole("button", { name: "Install and restart" }));
    await waitFor(() => expect(install).toHaveBeenCalledWith({
      offer_id: OFFER_ID,
      confirmation: {
        title: "Install Loupist update",
        message: "Update Loupist from 0.0.1 to 1.1.0? Active work has been checked. Loupist will download the signed update, install it and restart right away.",
        install: "Install and restart",
        cancel: "Not now",
      },
    }));

    // Visiting Settings -> Updates hides the floating card while Settings shows the full card.
    await user.click(await mainTab(/Settings/));
    await user.click(await screen.findByRole("button", { name: /^Updates/ }));
    expect(screen.queryByTestId("update-notification-card")).not.toBeInTheDocument();

    // Returning to the workspace shows the floating card until Later is clicked, which keeps the sidebar indicator.
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByTestId("update-notification-card")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Later" }));
    expect(screen.queryByTestId("update-notification-card")).not.toBeInTheDocument();
    const settingsTab = await mainTab(/Settings/);
    expect(settingsTab.querySelector(".shell-update-badge")).toHaveTextContent("Update");
    expect(settingsTab.querySelector(".shell-update-dot")).toBeNull();
  });

  it("runs a check from Check for Updates and ignores a second click while that check is in flight", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    vi.spyOn(bridge, "updateStatus").mockResolvedValue(current);
    let resolveCheck!: (value: UpdateState) => void;
    const check = vi.spyOn(bridge, "updateCheck").mockReturnValue(new Promise((resolve) => { resolveCheck = resolve; }));
    await openApp(bridge);
    await waitFor(() => expect(bridge.updateStatus).toHaveBeenCalled());

    act(() => {
      bridge.emitMenuAction("check-updates");
      bridge.emitMenuAction("check-updates");
    });

    expect(await screen.findByRole("button", { name: /^Updates/ })).toHaveAttribute("aria-current", "page");
    expect(await screen.findByRole("button", { name: "Checking…" })).toBeDisabled();
    expect(check).toHaveBeenCalledTimes(1);
    await act(async () => resolveCheck(current));
    expect(await screen.findByText("Loupist is up to date")).toBeVisible();
  });

  it("keeps Checking when Check for Updates meets an in-progress host check", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const status = vi.spyOn(bridge, "updateStatus").mockResolvedValue(current);
    const check = vi.spyOn(bridge, "updateCheck").mockRejectedValue({
      code: "update_busy",
      message: "another update operation is already active",
    });
    await openApp(bridge);
    await waitFor(() => expect(status).toHaveBeenCalled());
    await act(async () => {});
    status.mockResolvedValue({ ...current, phase: "checking" });

    await act(async () => { bridge.emitMenuAction("check-updates"); });

    expect(await screen.findByRole("button", { name: /^Updates/ })).toHaveAttribute("aria-current", "page");
    expect(await screen.findByRole("button", { name: "Checking…" })).toBeDisabled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText("Another update is in progress. Try again when it finishes.")).not.toBeInTheDocument();
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("opens Updates from the menu without checking when Microsoft Store manages updates", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    vi.spyOn(bridge, "updateStatus").mockResolvedValue({
      ...current,
      supported: false,
      offer: null,
      error: "microsoft_store_managed",
    });
    const check = vi.spyOn(bridge, "updateCheck");
    await openApp(bridge);
    await waitFor(() => expect(bridge.updateStatus).toHaveBeenCalled());
    await act(async () => {});

    act(() => bridge.emitMenuAction("check-updates"));

    expect(await screen.findByRole("heading", { name: "Updates come from Microsoft Store" })).toBeVisible();
    expect(check).not.toHaveBeenCalled();
  });

  it("keeps the floating update card hidden when no update is offered", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    vi.spyOn(bridge, "updateStatus").mockResolvedValue(current);
    await openApp(bridge);
    expect(screen.queryByTestId("update-notification-card")).not.toBeInTheDocument();
  });

  it("defers the floating update card while a loaded native browser tab stays visible after a navigation error", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    vi.spyOn(bridge, "updateStatus").mockResolvedValue(available);
    const open = vi.spyOn(bridge, "browserTabOpen");
    vi.spyOn(bridge, "browserTabNavigate").mockRejectedValueOnce(new Error("Navigation failed"));
    await openApp(bridge);

    expect(await screen.findByTestId("update-notification-card")).toBeVisible();

    fireEvent.change(screen.getByRole("textbox", { name: "Message Loupist" }), {
      target: { value: "Read [Example source](https://example.com/report)" },
    });
    await user.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText("Response complete.");
    await user.click(await screen.findByRole("link", { name: /Example source/ }));

    const workspace = await screen.findByLabelText("Side panel");
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByTestId("update-notification-card")).not.toBeInTheDocument());

    // Trigger a navigation error while the loaded native child WebView remains mounted.
    const address = within(workspace).getByRole("textbox", { name: "Web address" });
    await user.clear(address);
    await user.type(address, "https://example.org/broken");
    await user.click(within(workspace).getByRole("button", { name: "Open" }));
    expect(await within(workspace).findByRole("alert")).toBeVisible();
    expect(screen.queryByTestId("update-notification-card")).not.toBeInTheDocument();

    // Closing the side panel hides the native child and allows the floating card to reappear.
    await user.click(within(workspace).getByRole("button", { name: "Close panel" }));
    expect(await screen.findByTestId("update-notification-card")).toBeVisible();
  });

  it("defers the floating update card while a bottom-right learning notification is visible so they never overlap", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    vi.spyOn(bridge, "updateStatus").mockResolvedValue(available);
    const subscribe = vi.spyOn(bridge, "onLearningReviewFinished");
    await openApp(bridge);

    expect(await screen.findByTestId("update-notification-card")).toBeVisible();

    act(() => subscribe.mock.lastCall?.[0]({
      loupistId: "loupist-value",
      review: { reviewId: "method-ready", status: "created", lensRecordId: "lens-compare-accounts", evidenceCount: 2, createdAtMs: Date.now() },
    }));

    const dismissLearning = await screen.findByRole("button", { name: "Dismiss" });
    expect(dismissLearning).toBeVisible();
    expect(screen.queryByTestId("update-notification-card")).not.toBeInTheDocument();

    await user.click(dismissLearning);
    expect(await screen.findByTestId("update-notification-card")).toBeVisible();
  });
});
