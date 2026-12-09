import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import type { UpdateInstallResult, UpdateState } from "../../types";
import { UpdateSettingsCard } from "./UpdateSettingsCard";
import { useAppUpdate } from "./useAppUpdate";

const idle: UpdateState = {
  supported: true, current_version: "0.0.1", phase: "idle", offer: null,
  downloaded_bytes: 0, total_bytes: null, last_checked_at_ms: null,
  next_auto_check_at_ms: null, error: null, blockers: [],
};
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
};

function InitiatingWindow({ bridge }: { bridge: MockLoupistBridge }) {
  const update = useAppUpdate(bridge);
  return <UpdateSettingsCard {...update} onCheck={update.checkForUpdates} onInstall={update.installUpdate} />;
}

describe("update request lifecycle", () => {
  it("does not let an earlier status response erase a newer checked offer", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const initial = deferred<UpdateState>();
    vi.spyOn(bridge, "updateStatus").mockReturnValue(initial.promise);
    const available = { ...idle, offer: { offer_id: "current-offer", version: "0.0.2", notes: null, published_at: null } };
    vi.spyOn(bridge, "updateCheck").mockResolvedValue(available);
    const { result } = renderHook(() => useAppUpdate(bridge));
    await act(() => result.current.checkForUpdates());
    await act(async () => initial.resolve(idle));
    expect(result.current.status?.offer?.offer_id).toBe("current-offer");
  });

  it("keeps the host phase when a manual check finds the updater busy", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const status = vi.spyOn(bridge, "updateStatus").mockResolvedValue(idle);
    vi.spyOn(bridge, "updateCheck").mockRejectedValue({ code: "update_busy", message: "another update operation is already active" });
    const { result } = renderHook(() => useAppUpdate(bridge));
    await waitFor(() => expect(result.current.status?.phase).toBe("idle"));
    status.mockResolvedValue({ ...idle, phase: "checking" });
    await act(() => result.current.checkForUpdates());
    expect(result.current.phase).toBe("checking");
    expect(result.current.status?.phase).toBe("checking");
    expect(result.current.error).toBeNull();
  });

  it("does not start another check while the host is already checking or downloading", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    vi.spyOn(bridge, "updateStatus").mockResolvedValue({ ...idle, phase: "downloading", downloaded_bytes: 1, total_bytes: 4 });
    const check = vi.spyOn(bridge, "updateCheck");
    const { result } = renderHook(() => useAppUpdate(bridge));
    await waitFor(() => expect(result.current.phase).toBe("downloading"));
    await act(() => result.current.checkForUpdates());
    expect(check).not.toHaveBeenCalled();
    expect(result.current.phase).toBe("downloading");
    expect(result.current.error).toBeNull();
  });

  it("does not call the host when Microsoft Store manages updates", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const storeManaged = { ...idle, supported: false, error: "microsoft_store_managed" };
    vi.spyOn(bridge, "updateStatus").mockResolvedValue(storeManaged);
    const check = vi.spyOn(bridge, "updateCheck");
    const { result } = renderHook(() => useAppUpdate(bridge));
    await waitFor(() => expect(result.current.status?.error).toBe("microsoft_store_managed"));
    await act(() => result.current.checkForUpdates());
    expect(check).not.toHaveBeenCalled();
    expect(result.current.phase).toBe("idle");
  });

  it("exposes busy state before initial status arrives and prevents overlapping actions", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    vi.spyOn(bridge, "updateStatus").mockResolvedValue(idle);
    const pending = deferred<UpdateState>();
    const check = vi.spyOn(bridge, "updateCheck").mockReturnValue(pending.promise);
    const install = vi.spyOn(bridge, "updateInstall");
    const { result } = renderHook(() => useAppUpdate(bridge));
    act(() => {
      void result.current.checkForUpdates();
      void result.current.checkForUpdates();
      void result.current.installUpdate("current-offer");
    });
    expect(result.current.phase).toBe("checking");
    expect(check).toHaveBeenCalledTimes(1);
    expect(install).not.toHaveBeenCalled();
    await act(async () => pending.resolve(idle));
    expect(result.current.phase).toBe("idle");
  });

  it("clears a manual check error after a later status recovers", async () => {
    vi.useFakeTimers();
    try {
      const bridge = new MockLoupistBridge({ delay_ms: 0 });
      const failing = { ...idle, error: "Could not check for updates. Loupist will retry." };
      const status = vi.spyOn(bridge, "updateStatus").mockResolvedValue(failing);
      vi.spyOn(bridge, "updateCheck").mockRejectedValue(new Error("update check failed"));
      const { result } = renderHook(() => useAppUpdate(bridge));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      await act(() => result.current.checkForUpdates());
      expect(result.current.error).toBe("Couldn't check for updates. Check your internet connection and try again.");
      status.mockResolvedValue({ ...idle, last_checked_at_ms: 20, error: null });
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
      expect(result.current.error).toBeNull();
      expect(result.current.status?.last_checked_at_ms).toBe(20);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows download progress while install is pending and ignores a stale pre-install poll", async () => {
    vi.useFakeTimers();
    try {
      const bridge = new MockLoupistBridge({ delay_ms: 0 });
      const offer = { offer_id: "offer-1", version: "0.0.2", notes: null, published_at: null };
      const available = { ...idle, offer };
      const stalePoll = deferred<UpdateState>();
      const install = deferred<UpdateInstallResult>();
      const status = vi.spyOn(bridge, "updateStatus");
      status.mockResolvedValueOnce(available);
      vi.spyOn(bridge, "updateInstall").mockReturnValue(install.promise);

      const { unmount } = render(<InitiatingWindow bridge={bridge} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(screen.getByRole("button", { name: "Install and restart" })).toBeEnabled();

      status.mockReturnValueOnce(stalePoll.promise);
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
      expect(status).toHaveBeenCalledTimes(2);

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Install and restart" }));
      });
      expect(screen.getByText("Confirm in the dialog that just opened.")).toBeVisible();
      expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();

      await act(async () => {
        stalePoll.resolve({
          ...idle,
          phase: "idle",
          offer: { offer_id: "stale-offer", version: "9.9.9", notes: null, published_at: null },
          blockers: [{ id: "stale-run", kind: "chat", label: "stale" }],
        });
      });
      expect(screen.getByText("Confirm in the dialog that just opened.")).toBeVisible();
      expect(screen.getByText("Loupist 0.0.2 is available")).toBeVisible();
      expect(screen.queryByText("Loupist 9.9.9 is available")).not.toBeInTheDocument();
      expect(screen.queryByText("A reply in progress")).not.toBeInTheDocument();
      expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();

      status.mockResolvedValue({
        ...available,
        phase: "downloading",
        downloaded_bytes: 2000,
        total_bytes: 4000,
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      const bar = screen.getByRole("progressbar");
      expect(bar).toHaveAttribute("aria-valuenow", "50");
      expect(bar.querySelector(".update-progress-fill")).toHaveStyle({ width: "50%" });
      expect(screen.getByText("Downloading and verifying the update… 50%")).toBeVisible();
      expect(screen.queryByText("Confirm in the dialog that just opened.")).not.toBeInTheDocument();

      status.mockResolvedValue({ ...available, phase: "idle", downloaded_bytes: 0, total_bytes: null });
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "50");
      expect(screen.getByText("Downloading and verifying the update… 50%")).toBeVisible();

      const callsWhileInstalling = status.mock.calls.length;
      await act(async () => { install.resolve({ outcome: "cancelled", blockers: [] }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect(status.mock.calls.length).toBe(callsWhileInstalling);
      expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();

      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
      expect(status.mock.calls.length).toBe(callsWhileInstalling + 1);
      const callsBeforeUnmount = status.mock.calls.length;
      unmount();
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
      expect(status.mock.calls.length).toBe(callsBeforeUnmount);
    } finally {
      vi.useRealTimers();
    }
  });
});


it("retains status identity when background polling returns the same update state", async () => {
  vi.useFakeTimers();
  try {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const status = vi.spyOn(bridge, "updateStatus").mockImplementation(async () => structuredClone(idle));
    const { result, unmount } = renderHook(() => useAppUpdate(bridge));
    await act(async () => {});
    const first = result.current.status;
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(status).toHaveBeenCalledTimes(2);
    expect(result.current.status).toBe(first);
    unmount();
  } finally { vi.useRealTimers(); }
});
