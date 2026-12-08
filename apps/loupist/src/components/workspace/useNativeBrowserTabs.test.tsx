import { useCallback, useState, type FormEvent } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import i18n, { resources } from "@/i18n";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import type { BrowserTabEvent, BrowserTabState } from "../../types";
import type { ChatWorkspaceSession, ChatWorkspaceTab } from "../../chat/workspace";
import { useNativeBrowserTabs } from "./useNativeBrowserTabs";

const session: ChatWorkspaceSession = { tabs: [{ id: "local-browser", kind: "browser", url: "https://example.com/", title: "Example", loading: true }], active_tab_id: "local-browser" };
const native: BrowserTabState = { tab_id: "native-browser", url: "https://example.com/", title: "Example", loading: false };
const message = (key: keyof typeof resources.en.chat.useNativeBrowserTabs) => i18n.t(`chat:useNativeBrowserTabs.${key}`);
afterEach(async () => {
  vi.restoreAllMocks();
  await i18n.changeLanguage("en");
});
function setup(bridge: MockLoupistBridge, initial = session, threadId = "chat") {
  return renderHook(({ loupistId }) => {
    const [current, setSession] = useState(initial);
    const onUpdateTab = useCallback((id: string, update: (tab: ChatWorkspaceTab) => ChatWorkspaceTab) => {
      setSession((value) => ({ ...value, tabs: value.tabs.map((tab) => tab.id === id ? update(tab) : tab) }));
    }, []);
    const active = current.tabs.find((tab) => tab.id === current.active_tab_id);
    const browser = useNativeBrowserTabs({ bridge, loupistId, threadId, open: true, session: current, activeTab: active?.kind === "browser" ? active : undefined, menuOpen: false, placement: "side", width: 600, height: 400, onUpdateTab, onOpenLink: vi.fn() });
    return { browser, current, setSession };
  }, { initialProps: { loupistId: "loupist-a" } });
}

describe("Native browser lifecycle", () => {
  it("keeps newer native events when a stale open snapshot arrives", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    let resolve!: (value: BrowserTabState) => void;
    let emit!: (event: BrowserTabEvent) => void;
    vi.spyOn(bridge, "browserTabOpen").mockImplementation((_request, observer) => {
      emit = observer;
      return new Promise(done => { resolve = done; });
    });
    const { result } = setup(bridge);
    const url = "https://example.com/redirect";
    act(() => {
      emit({ type: "load_started", tab_id: native.tab_id, url });
      emit({ type: "title_changed", tab_id: native.tab_id, title: "Results" });
      emit({ type: "history_changed", tab_id: native.tab_id, can_go_back: false, can_go_forward: true });
    });
    await act(async () => resolve({ ...native, can_go_back: true, can_go_forward: false }));
    expect(result.current.current.tabs[0]).toMatchObject({ native_id: native.tab_id, url, title: "Results",
      loading: true, can_go_back: false, can_go_forward: true, error: undefined });
  });

  it("keeps a creation failure visible until explicit retry", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const open = vi.spyOn(bridge, "browserTabOpen").mockRejectedValueOnce(new Error("Native creation failed")).mockResolvedValue(native);
    const { result } = setup(bridge);
    await waitFor(() => expect(result.current.current.tabs[0]).toMatchObject({ error: message("couldNotOpenThisWebPage"), loading: false }));
    expect(open).toHaveBeenCalledOnce();
    await act(async () => result.current.browser.retry());
    await waitFor(() => expect(result.current.current.tabs[0]).toMatchObject({ native_id: "native-browser", error: undefined }));
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("retries the current URL on the existing child and exposes external-open failures", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const open = vi.spyOn(bridge, "browserTabOpen").mockResolvedValue(native);
    const navigate = vi.spyOn(bridge, "browserTabNavigate").mockRejectedValueOnce(new Error("Navigation failed")).mockResolvedValue(undefined);
    vi.spyOn(bridge, "openExternalUrl").mockRejectedValue(new Error("System browser unavailable"));
    const { result } = setup(bridge);
    await waitFor(() => expect(result.current.current.tabs[0]).toMatchObject({ native_id: native.tab_id }));
    act(() => result.current.browser.setAddress("https://unsent.example/"));
    await act(async () => result.current.browser.retry());
    expect(navigate).toHaveBeenLastCalledWith(native.tab_id, native.url);
    expect(result.current.current.tabs[0]).toMatchObject({ error: message("couldNotOpenThisWebPage"), loading: false });
    await act(async () => result.current.browser.retry());
    expect(result.current.current.tabs[0]).toMatchObject({ error: undefined, loading: true });
    expect(open).toHaveBeenCalledOnce();
    await act(async () => result.current.browser.openExternal(native.url));
    expect(result.current.current.tabs[0]).toMatchObject({ error: message("couldNotOpenTheSystemBrowser") });
  });

  it.each(["en", "ko"])("localizes blocked links and keeps the loaded page in %s", async (locale) => {
    await i18n.changeLanguage(locale);
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    let emit!: (event: BrowserTabEvent) => void;
    vi.spyOn(bridge, "browserTabOpen").mockImplementation(async (_request, observer) => {
      emit = observer;
      return native;
    });
    const { result } = setup(bridge);
    await waitFor(() => expect(result.current.current.tabs[0]).toMatchObject({ native_id: native.tab_id }));
    act(() => emit({ type: "navigation_blocked", tab_id: native.tab_id, reason: "unsupported_protocol" }));
    expect(result.current.current.tabs[0]).toMatchObject({ url: native.url, title: native.title, error: message("onlyWebAddresses") });
    // A placeholder must never replace the committed page or erase its recovery message.
    act(() => {
      emit({ type: "load_started", tab_id: native.tab_id, url: "about:blank" });
      emit({ type: "load_finished", tab_id: native.tab_id, url: "about:blank" });
      emit({ type: "load_finished", tab_id: native.tab_id, url: native.url });
    });
    expect(result.current.current.tabs[0]).toMatchObject({ url: native.url, title: native.title, loading: false, error: message("onlyWebAddresses") });
    // A subsequent real main-document navigation recovers normally, including redirects.
    act(() => {
      emit({ type: "load_started", tab_id: native.tab_id, url: "https://example.com/report" });
      emit({ type: "load_finished", tab_id: native.tab_id, url: "https://example.com/final-report" });
    });
    expect(result.current.current.tabs[0]).toMatchObject({ url: "https://example.com/final-report", loading: false, error: undefined });
  });

  it.each([
    ["browser_url_credentials", "addressContainsSignInDetails"],
    ["browser_url_too_long", "addressTooLong"],
    ["browser_url_invalid", "invalidWebAddress"],
    ["browser_url_unsupported_protocol", "onlyWebAddresses"],
    ["internal", "couldNotOpenThisWebPage"],
  ] as const)("localizes the host's %s failure instead of showing its internal message", async (code, key) => {
    await i18n.changeLanguage("ko");
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    vi.spyOn(bridge, "browserTabOpen").mockRejectedValue({ code, message: "Raw internal WebKit failure" });
    const { result } = setup(bridge);
    await waitFor(() => expect(result.current.current.tabs[0]).toMatchObject({ error: message(key), loading: false }));
  });

  it.each([
    ["file:///tmp/report", "onlyWebAddresses"],
    ["javascript:alert(1)", "onlyWebAddresses"],
    ["data:text/html,report", "onlyWebAddresses"],
    ["ftp://example.com/report", "onlyWebAddresses"],
    ["about:blank", "onlyWebAddresses"],
    ["https://user:secret@example.com/report", "addressContainsSignInDetails"],
    ["https://user@example.com/report", "addressContainsSignInDetails"],
    ["not a web address", "enterAWebAddressNotASearchQuery"],
    [`https://example.com/${"x".repeat(8 * 1024)}`, "addressTooLong"],
  ] as const)("rejects an unsafe or invalid address before navigating (%#)", async (address, key) => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    vi.spyOn(bridge, "browserTabOpen").mockResolvedValue(native);
    const navigate = vi.spyOn(bridge, "browserTabNavigate");
    const { result } = setup(bridge);
    await waitFor(() => expect(result.current.current.tabs[0]).toMatchObject({ native_id: native.tab_id }));
    act(() => result.current.browser.setAddress(address));
    await act(async () => result.current.browser.navigate({ preventDefault: vi.fn() } as unknown as FormEvent));
    expect(navigate).not.toHaveBeenCalled();
    expect(result.current.current.tabs[0]).toMatchObject({ url: native.url, error: message(key) });
  });

  it.each([
    ["newsroom.arm.com/news/results", "https://newsroom.arm.com/news/results"],
    ["http://localhost:1420/report", "http://localhost:1420/report"],
    ["localhost:1420/report", "https://localhost:1420/report"],
    ["example.com:8080/report", "https://example.com:8080/report"],
    ["https://example.com/report%20notes#results", "https://example.com/report%20notes#results"],
  ])("navigates a valid web address (%s)", async (address, expected) => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    vi.spyOn(bridge, "browserTabOpen").mockResolvedValue(native);
    const navigate = vi.spyOn(bridge, "browserTabNavigate").mockResolvedValue(undefined);
    const { result } = setup(bridge);
    await waitFor(() => expect(result.current.current.tabs[0]).toMatchObject({ native_id: native.tab_id }));
    act(() => result.current.browser.setAddress(address));
    await act(async () => result.current.browser.navigate({ preventDefault: vi.fn() } as unknown as FormEvent));
    expect(navigate).toHaveBeenCalledWith(native.tab_id, expected);
    expect(result.current.current.tabs[0]).toMatchObject({ url: expected, error: undefined });
  });

  it.each(["close", "switch", "unmount"])("closes a late child after %s", async (action) => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    let resolve!: (value: BrowserTabState) => void;
    vi.spyOn(bridge, "browserTabOpen").mockImplementation(() => new Promise((done) => { resolve = done; }));
    const close = vi.spyOn(bridge, "browserTabClose").mockResolvedValue(undefined);
    const hook = setup(bridge);
    const resolveOriginal = resolve;
    if (action === "close") act(() => hook.result.current.setSession({ tabs: [] }));
    else if (action === "switch") hook.rerender({ loupistId: "loupist-b" });
    else hook.unmount();
    await act(async () => resolveOriginal(native));
    await waitFor(() => expect(close).toHaveBeenCalledWith("native-browser"));
    if (action !== "unmount") expect(hook.result.current.current.tabs.every((tab) => tab.kind !== "browser" || !tab.native_id)).toBe(true);
  });

  it("hides native browser bounds while a floating dialog is mounted and restores them when it closes", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    vi.spyOn(bridge, "browserTabOpen").mockResolvedValue(native);
    const setBounds = vi.spyOn(bridge, "browserTabSetBounds").mockResolvedValue(undefined);
    const { result } = setup(bridge);

    await waitFor(() => expect(result.current.current.tabs[0]).toMatchObject({ native_id: native.tab_id }));
    await waitFor(() => expect(setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ tab_id: native.tab_id, visible: true })));

    const dialog = document.createElement("div");
    dialog.setAttribute("data-slot", "dialog-content");
    dialog.setAttribute("data-state", "open");
    document.body.appendChild(dialog);
    try {
      await waitFor(() => expect(setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ tab_id: native.tab_id, visible: false })));
      dialog.remove();
      await waitFor(() => expect(setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ tab_id: native.tab_id, visible: true })));
    } finally {
      dialog.remove();
    }
  });

  it("keeps an open article visible under chat link hover until the preview actually crosses the article", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const open = vi.spyOn(bridge, "browserTabOpen").mockResolvedValue(native);
    const bounds = vi.spyOn(bridge, "browserTabSetBounds").mockResolvedValue(undefined);
    const { result } = setup(bridge);
    const viewport = document.createElement("div");
    viewport.getBoundingClientRect = () => new DOMRect(600, 50, 300, 500);
    result.current.browser.viewportRef.current = viewport;
    await waitFor(() => expect(bounds).toHaveBeenLastCalledWith(expect.objectContaining({ visible: true })));
    const preview = document.createElement("div");
    preview.className = "citation-preview";
    let x = 100;
    preview.getBoundingClientRect = () => new DOMRect(x, 100, 120, 40);
    document.body.append(preview);
    try {
      await act(async () => { await new Promise(requestAnimationFrame); });
      expect(bounds.mock.calls.every(([request]) => request.visible)).toBe(true);
      x = 550;
      preview.style.left = "550px";
      await waitFor(() => expect(bounds).toHaveBeenLastCalledWith(expect.objectContaining({ visible: false })));
      preview.remove();
      await waitFor(() => expect(bounds).toHaveBeenLastCalledWith(expect.objectContaining({ visible: true })));
      expect(open).toHaveBeenCalledOnce();
    } finally { preview.remove(); }
  });

  it.each([
    ["raw citation popover", () => {
      const node = document.createElement("div");
      node.className = "citation-preview";
      node.setAttribute("data-state", "open");
      return node;
    }],
    ["raw number-chip popover", () => {
      const node = document.createElement("div");
      node.className = "number-chip-popover";
      node.setAttribute("data-state", "open");
      return node;
    }],
    ["raw quote-evidence popover", () => {
      const node = document.createElement("div");
      node.className = "quote-evidence";
      node.setAttribute("data-state", "open");
      return node;
    }],
    ["raw grid-card note popover", () => {
      const node = document.createElement("div");
      node.className = "grid-card-note";
      node.setAttribute("data-state", "open");
      return node;
    }],
    ["mobile sidebar sheet", () => {
      const node = document.createElement("div");
      node.setAttribute("data-slot", "sidebar");
      node.setAttribute("data-mobile", "true");
      node.setAttribute("data-state", "open");
      return node;
    }],
  ])("hides native browser bounds for an open %s and restores when closed", async (_label, makeNode) => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    vi.spyOn(bridge, "browserTabOpen").mockResolvedValue(native);
    const setBounds = vi.spyOn(bridge, "browserTabSetBounds").mockResolvedValue(undefined);
    const { result } = setup(bridge);

    await waitFor(() => expect(result.current.current.tabs[0]).toMatchObject({ native_id: native.tab_id }));
    await waitFor(() => expect(setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ tab_id: native.tab_id, visible: true })));

    const overlay = makeNode();
    document.body.appendChild(overlay);
    try {
      await waitFor(() => expect(setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ tab_id: native.tab_id, visible: false })));
      overlay.setAttribute("data-state", "closed");
      await waitFor(() => expect(setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ tab_id: native.tab_id, visible: true })));
    } finally {
      overlay.remove();
    }
  });

  it("hides active native browser bounds when the document becomes hidden and restores when visible", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    vi.spyOn(bridge, "browserTabOpen").mockResolvedValue(native);
    const setBounds = vi.spyOn(bridge, "browserTabSetBounds").mockResolvedValue(undefined);
    let hidden = false;
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    const { result } = setup(bridge);

    await waitFor(() => expect(result.current.current.tabs[0]).toMatchObject({ native_id: native.tab_id }));
    await waitFor(() => expect(setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ tab_id: native.tab_id, visible: true })));

    hidden = true;
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await waitFor(() => expect(setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ tab_id: native.tab_id, visible: false })));

    hidden = false;
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await waitFor(() => expect(setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ tab_id: native.tab_id, visible: true })));
  });

  it("transparently reopens a native browser tab if its child webview was reaped while hidden", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const reopened: BrowserTabState = { ...native, tab_id: "reopened-browser" };
    let hidden = false;
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    const open = vi.spyOn(bridge, "browserTabOpen")
      .mockResolvedValueOnce(native)
      .mockResolvedValueOnce(reopened);
    const setBounds = vi.spyOn(bridge, "browserTabSetBounds")
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce({ code: "not_found", message: "Browser tab was not found" })
      .mockResolvedValue(undefined);
    const { result } = setup(bridge);

    await waitFor(() => expect(result.current.current.tabs[0]).toMatchObject({ native_id: native.tab_id }));
    await waitFor(() => expect(setBounds).toHaveBeenCalledWith(expect.objectContaining({ tab_id: native.tab_id, visible: true })));

    // Hide while idle, then return after the host reaped the hidden child webview.
    hidden = true;
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await waitFor(() => expect(setBounds).toHaveBeenCalledWith(expect.objectContaining({ tab_id: native.tab_id, visible: false })));

    hidden = false;
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await waitFor(() => expect(open).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.current.tabs[0]).toMatchObject({ native_id: reopened.tab_id, error: undefined }));
    await waitFor(() => expect(setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ tab_id: reopened.tab_id, visible: true })));
  });

  it("keeps the selected native browser tab visible across ordinary re-renders with fresh inline callbacks", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    vi.spyOn(bridge, "browserTabOpen").mockResolvedValue(native);
    const setBounds = vi.spyOn(bridge, "browserTabSetBounds").mockResolvedValue(undefined);
    const view = renderHook(({ tick }) => {
      const [current, setSession] = useState(session);
      const active = current.tabs.find((tab) => tab.id === current.active_tab_id);
      const browser = useNativeBrowserTabs({
        bridge,
        loupistId: "loupist-a",
        threadId: "chat",
        open: true,
        session: current,
        activeTab: active?.kind === "browser" ? active : undefined,
        menuOpen: false,
        placement: "side",
        width: 600,
        height: 400,
        onUpdateTab: (id, update) => {
          setSession((value) => ({ ...value, tabs: value.tabs.map((tab) => (tab.id === id ? update(tab) : tab)) }));
        },
        onOpenLink: () => undefined,
      });
      return { browser, current, tick };
    }, { initialProps: { tick: 0 } });

    await waitFor(() => expect(view.result.current.current.tabs[0]).toMatchObject({ native_id: native.tab_id }));
    await waitFor(() => expect(setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ tab_id: native.tab_id, visible: true })));
    const callsBeforeRerender = setBounds.mock.calls.length;

    view.rerender({ tick: 1 });
    view.rerender({ tick: 2 });
    await act(async () => { await new Promise(requestAnimationFrame); });
    const callsDuringRerenders = setBounds.mock.calls.slice(callsBeforeRerender);
    expect(callsDuringRerenders.some(([request]) => !request.visible)).toBe(false);

    view.unmount();
    expect(setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ tab_id: native.tab_id, visible: false }));
  });

  it("sends the departing panel's hide before the same tab is shown after a chat round trip", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const tab = {
      id: "local-browser", kind: "browser" as const, native_id: native.tab_id,
      url: native.url, title: native.title, loading: false,
    };
    const retained = { tabs: [tab], active_tab_id: tab.id };
    let finishFirstShow!: () => void;
    let finishHide!: () => void;
    const firstShow = new Promise<void>((resolve) => { finishFirstShow = resolve; });
    const hide = new Promise<void>((resolve) => { finishHide = resolve; });
    const setBounds = vi.spyOn(bridge, "browserTabSetBounds")
      .mockReturnValueOnce(firstShow)
      .mockImplementation(({ visible }) => visible ? Promise.resolve() : hide);
    const visibilityCalls = () => setBounds.mock.calls.map(([request]) => request.visible);

    const firstPanel = setup(bridge, retained, "chat-a");
    await waitFor(() => expect(visibilityCalls()).toEqual([true]));
    firstPanel.unmount();
    setup(bridge, { tabs: [] }, "chat-b").unmount();
    setup(bridge, retained, "chat-a");
    await act(async () => { await new Promise(requestAnimationFrame); });
    expect(visibilityCalls()).toEqual([true]);

    await act(async () => finishFirstShow());
    expect(visibilityCalls()).toEqual([true, false]);

    await act(async () => finishHide());
    expect(visibilityCalls()).toEqual([true, false, true]);
  });

  it("delivers hide immediately without waiting on rAF when the document becomes hidden", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    vi.spyOn(bridge, "browserTabOpen").mockResolvedValue(native);
    const setBounds = vi.spyOn(bridge, "browserTabSetBounds").mockResolvedValue(undefined);
    let hidden = false;
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    const { result } = setup(bridge);

    await waitFor(() => expect(result.current.current.tabs[0]).toMatchObject({ native_id: native.tab_id }));
    await waitFor(() => expect(setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ tab_id: native.tab_id, visible: true })));

    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 999);
    try {
      hidden = true;
      act(() => { document.dispatchEvent(new Event("visibilitychange")); });
      await waitFor(() => expect(setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ tab_id: native.tab_id, visible: false })));
      expect(rafSpy).not.toHaveBeenCalled();
    } finally {
      rafSpy.mockRestore();
    }
  });

  it("bounds transparent reopen on persistent not_found until an explicit user retry", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const open = vi.spyOn(bridge, "browserTabOpen")
      .mockResolvedValueOnce({ ...native, tab_id: "native-1" })
      .mockResolvedValueOnce({ ...native, tab_id: "native-2" })
      .mockResolvedValueOnce({ ...native, tab_id: "native-3" });
    const setBounds = vi.spyOn(bridge, "browserTabSetBounds")
      .mockRejectedValueOnce({ code: "not_found", message: "missing 1" })
      .mockRejectedValueOnce({ code: "not_found", message: "missing 2" })
      .mockResolvedValue(undefined);
    const { result } = setup(bridge);

    await waitFor(() => expect(result.current.current.tabs[0]).toMatchObject({
      native_id: undefined,
      loading: false,
      error: message("couldNotOpenThisWebPage"),
    }));
    expect(open).toHaveBeenCalledTimes(2);

    // Extra animation frames must not trigger further auto-reopens once tripped.
    for (let frame = 0; frame < 12; frame += 1) {
      await act(async () => { await new Promise(requestAnimationFrame); });
    }
    expect(open).toHaveBeenCalledTimes(2);

    // Explicit user retry clears the circuit breaker and recovers cleanly.
    await act(async () => { await result.current.browser.retry(); });
    await waitFor(() => expect(open).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(result.current.current.tabs[0]).toMatchObject({
      native_id: "native-3",
      error: undefined,
    }));
    await waitFor(() => expect(setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ tab_id: "native-3", visible: true })));
  });
});
