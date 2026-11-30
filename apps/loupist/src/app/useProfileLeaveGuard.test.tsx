import { act, renderHook } from "@testing-library/react";
import { useProfileLeaveGuard } from "./useProfileLeaveGuard";

function hook(onDiscarded = vi.fn()) {
  return renderHook(() => useProfileLeaveGuard(onDiscarded));
}

describe("useProfileLeaveGuard", () => {
  it("leaves immediately while the profile is clean and ignores a second leave while one is pending", () => {
    const { result } = hook();
    const leave = vi.fn();
    act(() => result.current.guardProfileLeave(leave));
    expect(leave).toHaveBeenCalledOnce();
    expect(result.current.confirmProfileLeave).toBe(false);

    act(() => result.current.onProfileDirtyChange(true));
    const first = vi.fn();
    const second = vi.fn();
    const cancelSecond = vi.fn();
    act(() => result.current.guardProfileLeave(first));
    expect(result.current.confirmProfileLeave).toBe(true);
    expect(first).not.toHaveBeenCalled();
    act(() => result.current.guardProfileLeave(second, cancelSecond));
    expect(cancelSecond).toHaveBeenCalledOnce();
    expect(second).not.toHaveBeenCalled();
    expect(first).not.toHaveBeenCalled();
  });

  it("discards the dirty profile, runs the pending leave, and restores focus to the name field", () => {
    const onDiscarded = vi.fn();
    const { result } = hook(onDiscarded);
    const name = document.createElement("input");
    name.id = "loupist-profile-name";
    document.body.append(name);
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const leave = vi.fn();
    act(() => result.current.onProfileDirtyChange(true));
    act(() => result.current.guardProfileLeave(leave, undefined, opener));
    act(() => result.current.confirmDiscard());
    expect(onDiscarded).toHaveBeenCalledOnce();
    expect(leave).toHaveBeenCalledOnce();
    expect(result.current.confirmProfileLeave).toBe(false);
    const event = { preventDefault: vi.fn() };
    act(() => result.current.onDialogCloseAutoFocus(event));
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(opener);
    name.remove();
    opener.remove();
  });

  it("keeps editing when the dialog closes and focuses the profile name if the opener is gone", () => {
    const { result } = hook();
    const name = document.createElement("input");
    name.id = "loupist-profile-name";
    document.body.append(name);
    const detached = document.createElement("button");
    document.body.append(detached);
    detached.focus();
    const leave = vi.fn();
    const cancel = vi.fn();
    act(() => result.current.onProfileDirtyChange(true));
    act(() => result.current.guardProfileLeave(leave, cancel));
    detached.remove();
    act(() => result.current.cancelProfileLeave());
    expect(cancel).toHaveBeenCalledOnce();
    expect(leave).not.toHaveBeenCalled();
    expect(result.current.confirmProfileLeave).toBe(false);
    const event = { preventDefault: vi.fn() };
    act(() => result.current.onDialogCloseAutoFocus(event));
    expect(document.activeElement).toBe(name);
    name.remove();
  });
});
