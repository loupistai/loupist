import { act, renderHook } from "@testing-library/react";
import type { KnowledgeMapNode } from "../types";
import type { ChatSessions } from "./useChatSessions";
import type { LoupistDirectory } from "./useLoupistDirectory";
import { RELEASE_CHAT_COVER } from "./releaseChatCover";
import { useShellNavigation, type ShellNavigationInput } from "./useShellNavigation";

const node = { id: "node-1", recordId: "record-1" } as KnowledgeMapNode;

function input(overrides: Partial<ShellNavigationInput> = {}): ShellNavigationInput {
  const selectLoupist = vi.fn(async () => true);
  return {
    bridge: { onInboxOpen: vi.fn(() => () => {}), loupistList: vi.fn(async () => []) } as unknown as ShellNavigationInput["bridge"],
    guardProfileLeave: (leave) => leave(),
    userSkills: false,
    loupist: {
      loupists: [{ id: "lou" }],
      selectedLoupist: { id: "lou", availability: { status: "available" } },
      loading: false,
      selectLoupist,
      keepCurrentLoupist: vi.fn(),
      adoptLoupist: vi.fn(async () => true),
    } as unknown as LoupistDirectory,
    chat: { setActiveThreadForLoupist: vi.fn() } as unknown as ChatSessions,
    refreshKnowledge: vi.fn(),
    clearDeepLink: vi.fn(),
    closePackLink: vi.fn(),
    ...overrides,
  };
}

describe("useShellNavigation", () => {
  it("broadcasts a surface change only after the restored page is already mounted", () => {
    const heard: string[] = [];
    const onChange = () => heard.push("change");
    window.addEventListener("loupist:surface-change", onChange);
    const { result, unmount } = renderHook(() => useShellNavigation(input()));
    expect(heard).toEqual([]);
    act(() => result.current.setTab("map"));
    act(() => result.current.dispatchSurface({ type: "openGallery" }));
    expect(heard).toEqual(["change", "change"]);
    unmount();
    window.removeEventListener("loupist:surface-change", onChange);
  });

  it("keeps the inbox listener across Loupist changes and reads the current id", async () => {
    let handler: (event: { loupistId: string; runId: string | null }) => void = () => {};
    const onInboxOpen = vi.fn((next: typeof handler) => { handler = next; return () => {}; });
    const selectLoupist = vi.fn(async () => true);
    const first = input();
    first.bridge = { ...first.bridge, onInboxOpen } as ShellNavigationInput["bridge"];
    first.loupist = { ...first.loupist, selectLoupist, selectedLoupist: { id: "a", availability: { status: "available" } } } as unknown as LoupistDirectory;
    const { result, rerender } = renderHook((props: ShellNavigationInput) => useShellNavigation(props), { initialProps: first });
    const next = input();
    next.bridge = first.bridge;
    next.loupist = { ...first.loupist, selectedLoupist: { id: "b", availability: { status: "available" } } } as unknown as LoupistDirectory;
    rerender(next);
    expect(onInboxOpen).toHaveBeenCalledTimes(1);
    await act(async () => { handler({ loupistId: "b", runId: "run-1" }); });
    expect(selectLoupist).not.toHaveBeenCalled();
    expect(result.current.inboxFocus).toEqual({ loupistId: "b", runId: "run-1" });
    expect(result.current.tab).toBe("schedule");
  });

  it("does not land a palette or briefing target when the Loupist switch fails or goes stale", async () => {
    let resolveSelect: (opened: boolean) => void = () => {};
    const selectLoupist = vi.fn(() => new Promise<boolean>((resolve) => { resolveSelect = resolve; }));
    const props = input();
    props.loupist = { ...props.loupist, selectLoupist } as unknown as LoupistDirectory;
    const { result } = renderHook(() => useShellNavigation(props));
    let pending: Promise<void> = Promise.resolve();
    act(() => { pending = result.current.openPaletteMapNode("other", node); });
    act(() => { result.current.setTab("following"); });
    await act(async () => { resolveSelect(true); await pending; });
    expect(result.current.tab).toBe("following");
    expect(result.current.pendingLearningLocation).toBeUndefined();

    selectLoupist.mockResolvedValue(false);
    await act(async () => { await result.current.openScheduledResult("other", "run-2"); });
    expect(result.current.tab).toBe("following");
    expect(result.current.inboxFocus).toBeNull();

    await act(async () => { await result.current.openScheduledResult("lou", "run-3"); });
    expect(result.current.tab).toBe("schedule");
    expect(result.current.inboxFocus).toEqual({ loupistId: "lou", runId: "run-3" });
    expect(selectLoupist).toHaveBeenCalledTimes(2);
  });

  it("does not open chat or schedule when a cross-Loupist thread or attention selection fails or goes stale", async () => {
    let resolveSelect: (opened: boolean) => void = () => {};
    const selectLoupist = vi.fn(() => new Promise<boolean>((resolve) => { resolveSelect = resolve; }));
    const setActiveThreadForLoupist = vi.fn();
    const props = input();
    props.loupist = { ...props.loupist, selectLoupist } as unknown as LoupistDirectory;
    props.chat = { setActiveThreadForLoupist } as unknown as ChatSessions;
    const { result } = renderHook(() => useShellNavigation(props));

    await act(async () => { await result.current.openPaletteThread("lou", "thread-home"); });
    expect(selectLoupist).not.toHaveBeenCalled();
    expect(setActiveThreadForLoupist).toHaveBeenCalledWith("lou", "thread-home");
    expect(result.current.tab).toBe("chat");

    act(() => { result.current.setTab("following"); });
    let pending: Promise<void> = Promise.resolve();
    act(() => { pending = result.current.openPaletteThread("other", "thread-1"); });
    await act(async () => { resolveSelect(false); await pending; });
    expect(result.current.tab).toBe("following");

    const question = { kind: "question" as const, scope: { loupist: "other" }, loupistId: "other", loupistName: "Other", chatId: "chat-1", recordId: "other-question", title: "Ask", atMs: 1 };
    act(() => { pending = result.current.openAttention(question); });
    await act(async () => { resolveSelect(false); await pending; });
    expect(result.current.tab).toBe("following");

    const proposal = { kind: "proposal" as const, scope: { loupist: "other" }, loupistId: "other", loupistName: "Other", recordId: "task-1", title: "Proposal", atMs: 2 };
    act(() => { pending = result.current.openAttention(proposal); });
    await act(async () => { resolveSelect(false); await pending; });
    expect(result.current.tab).toBe("following");
    expect(result.current.scheduledFocus).toBeNull();

    act(() => { pending = result.current.openPaletteThread("other", "thread-2"); });
    act(() => { result.current.setTab("map"); });
    await act(async () => { resolveSelect(true); await pending; });
    expect(result.current.tab).toBe("map");
    expect(result.current.scheduledFocus).toBeNull();
  });

  it("does not open an asset or the map when a price or due alert loses the navigation race", async () => {
    let resolveSelect: (opened: boolean) => void = () => {};
    const selectLoupist = vi.fn(() => new Promise<boolean>((resolve) => { resolveSelect = resolve; }));
    const props = input();
    props.loupist = { ...props.loupist, selectLoupist } as unknown as LoupistDirectory;
    const { result } = renderHook(() => useShellNavigation(props));

    const price = { kind: "lineCrossed" as const, scope: { loupist: "other" }, loupistId: "other", loupistName: "Other", recordId: "asset-1", title: "Price", atMs: 1 };
    let pending: Promise<void> = Promise.resolve();
    act(() => { pending = result.current.openAttention(price); });
    act(() => { result.current.setTab("following"); });
    await act(async () => { resolveSelect(true); await pending; });
    expect(result.current.tab).toBe("following");
    expect(result.current.followingAsset).toBeNull();

    const due = { kind: "checkDue" as const, scope: { loupist: "other" }, loupistId: "other", loupistName: "Other", recordId: "note-1", title: "Due", atMs: 2 };
    act(() => { pending = result.current.openAttention(due); });
    act(() => { result.current.setTab("following"); });
    await act(async () => { resolveSelect(true); await pending; });
    expect(result.current.tab).toBe("following");
    expect(result.current.pendingLearningLocation).toBeUndefined();
  });

  it("closes covering layers and emits a focusable ask card target when opening an ask attention item", async () => {
    const onAttentionChatTarget = vi.fn();
    const { result } = renderHook(() => useShellNavigation(input({ onAttentionChatTarget })));

    act(() => {
      result.current.openAssetPage({ loupistId: "lou", assetId: "asset-1", name: "NVIDIA" });
    });
    expect(result.current.tab).toBe("following");
    expect(result.current.followingAsset).not.toBeNull();

    await act(async () => {
      await result.current.openAttention({
        kind: "ask", scope: { loupist: "lou" },
        loupistId: "lou",
        loupistName: "Crypto",
        chatId: "home-lou",
        recordId: "ask-42",
        title: "Which exchange should I use?",
        atMs: 100,
      });
    });

    expect(result.current.tab).toBe("chat");
    expect(result.current.followingAsset).toBeNull();
    expect(onAttentionChatTarget).toHaveBeenCalledWith({
      loupistId: "lou",
      threadId: "home-lou",
      selector: '[data-ask="ask-42"]',
      focusInteractive: true,
      epoch: result.current.navigationEpoch.current,
    });
  });

  it("releases a covering workspace sheet before the ask card is focused", async () => {
    const order: string[] = [];
    const onCover = () => order.push("release");
    window.addEventListener(RELEASE_CHAT_COVER, onCover);
    const onAttentionChatTarget = vi.fn(() => order.push("target"));
    const { result, unmount } = renderHook(() => useShellNavigation(input({ onAttentionChatTarget })));
    await act(async () => {
      await result.current.openAttention({
        kind: "ask", scope: { loupist: "lou" }, loupistId: "lou", loupistName: "Crypto", chatId: "home-lou", recordId: "ask-42", title: "Which exchange?", atMs: 100,
      });
    });
    expect(order).toEqual(["release", "target"]);
    unmount();
    window.removeEventListener(RELEASE_CHAT_COVER, onCover);
  });

  it("targets the waiting question card rather than a settled turn", async () => {
    const onAttentionChatTarget = vi.fn();
    const { result } = renderHook(() => useShellNavigation(input({ onAttentionChatTarget })));
    await act(async () => {
      await result.current.openAttention({
        kind: "question", scope: { loupist: "lou" }, loupistId: "lou", loupistName: "Crypto", chatId: "home-lou", recordId: "question-2", title: "Which period?", atMs: 100,
      });
    });
    expect(onAttentionChatTarget).toHaveBeenCalledWith(expect.objectContaining({
      selector: expect.stringContaining("question-2"),
      focusInteractive: true,
    }));
  });

  it("targets a settings-only approval refusal when custom connections are on", async () => {
    const onAttentionChatTarget = vi.fn();
    const { result } = renderHook(() => useShellNavigation(input({ onAttentionChatTarget })));
    await act(async () => {
      await result.current.openAttention({
        kind: "approval", scope: { loupist: "lou" }, loupistId: "lou", loupistName: "Crypto", chatId: "home-lou", recordId: "refusal-42", title: "Company filings", atMs: 100,
      });
    });
    expect(onAttentionChatTarget).toHaveBeenCalledWith(expect.objectContaining({
      selector: expect.stringContaining("refusal-42"),
      focusInteractive: true,
    }));
  });

  it("preserves pageFromChat across Following, World, and Lens, and clears it from Schedule", () => {
    const { result } = renderHook(() => useShellNavigation(input()));
    expect(result.current.tab).toBe("chat");
    act(() => { result.current.setTab("following"); });
    expect(result.current.pageFromChat).toBe(true);
    act(() => { result.current.setTab("map"); });
    expect(result.current.pageFromChat).toBe(true);
    act(() => { result.current.setTab("lens"); });
    expect(result.current.pageFromChat).toBe(true);
    act(() => { result.current.setTab("schedule"); });
    expect(result.current.pageFromChat).toBe(false);
    act(() => { result.current.setTab("following"); });
    expect(result.current.pageFromChat).toBe(false);
  });
});
