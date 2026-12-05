import { act, renderHook, waitFor } from "@testing-library/react";
import { useOnboardingGate } from "./useOnboardingGate";

const setTab = vi.fn();
const setActiveThreadForLoupist = vi.fn();

function gate(overrides: Partial<Parameters<typeof useOnboardingGate>[0]> = {}) {
  const bridge = {
    noticeSettingsGet: async () => ({ notice_acknowledged_version: 0 }),
    noticeAcknowledge: async () => ({ notice_acknowledged_version: 1 }),
    ...overrides.bridge,
  };
  return {
    catalogRead: true,
    needsProviderSetup: false,
    loupistLoading: false,
    recovering: false,
    loupistCount: 1,
    selectedLoupistId: "lou-1" as string | null,
    setActiveThreadForLoupist,
    setTab,
    ...overrides,
    bridge,
  };
}

afterEach(() => {
  setTab.mockClear();
  setActiveThreadForLoupist.mockClear();
});

describe("useOnboardingGate", () => {
  it("stays closed for a returning profile that already accepted the notice", async () => {
    const { result } = renderHook(() => useOnboardingGate(gate({
      bridge: { noticeSettingsGet: async () => ({ notice_acknowledged_version: 3 }), noticeAcknowledge: async () => ({ notice_acknowledged_version: 3 }) },
      catalogRead: false,
      loupistCount: 2,
    })));
    await waitFor(() => expect(result.current.noticeAcknowledgedVersion).toBe(3));
    expect(result.current.needsOnboarding).toBe(false);
    expect(result.current.onboardingActive).toBe(false);
    expect(result.current.shellMenuReady).toBe(true);
    expect(result.current.launchPending).toBe(false);
  });

  it("opens on the first run when the notice has never been accepted", async () => {
    const { result } = renderHook(() => useOnboardingGate(gate({
      loupistCount: 0,
      selectedLoupistId: null,
    })));
    expect(result.current.launchPending).toBe(false);
    await waitFor(() => expect(result.current.noticeAcknowledgedVersion).toBe(0));
    expect(result.current.needsOnboarding).toBe(true);
    expect(result.current.onboardingActive).toBe(true);
    expect(result.current.shellMenuReady).toBe(false);
  });

  it("treats a failed notice read as unacknowledged", async () => {
    const { result } = renderHook(() => useOnboardingGate(gate({
      bridge: {
        noticeSettingsGet: async () => { throw new Error("unread"); },
        noticeAcknowledge: async () => ({ notice_acknowledged_version: 1 }),
      },
      loupistCount: 0,
      selectedLoupistId: null,
    })));
    await waitFor(() => expect(result.current.noticeAcknowledgedVersion).toBe(0));
    expect(result.current.needsOnboarding).toBe(true);
    expect(result.current.onboardingActive).toBe(true);
  });

  it("does not reopen the name step after finish when no AI account is connected", async () => {
    const props = gate({
      needsProviderSetup: true,
      bridge: {
        noticeSettingsGet: async () => ({ notice_acknowledged_version: 0 }),
        noticeAcknowledge: async () => { throw new Error("not saved"); },
      },
    });
    const { result, rerender } = renderHook((next: typeof props) => useOnboardingGate(next), { initialProps: props });
    await waitFor(() => expect(result.current.onboardingActive).toBe(true));
    expect(result.current.needsOnboarding).toBe(true);
    await act(async () => { await result.current.finishOnboarding(); });
    expect(result.current.onboardingActive).toBe(false);
    expect(result.current.needsOnboarding).toBe(false);
    expect(result.current.onboardingFinished).toBe(true);
    expect(setTab).toHaveBeenCalledWith("chat");
    expect(setActiveThreadForLoupist).toHaveBeenCalledWith("lou-1", "home-lou-1");
    rerender(props);
    expect(result.current.onboardingActive).toBe(false);
    expect(result.current.needsOnboarding).toBe(false);
  });
});
