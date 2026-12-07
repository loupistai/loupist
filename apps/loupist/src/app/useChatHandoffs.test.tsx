import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useLayoutEffect, useRef } from "react";
import { Conversation, ConversationContent } from "../components/ai-elements/conversation";
import { ApprovalCards } from "../components/chat/ApprovalCard";
import { QuestionCards } from "../components/chat/QuestionCard";
import { MockLoupistBridge } from "../bridge/mockBridge";
import { chatSessionKey } from "../chat/sessionRegistry";
import { lookBackDraft } from "../components/knowledge/lookBack";
import type { ChatQuestion } from "../contracts/chat";
import { attentionKey, type AttentionItem } from "../contracts/attention";
import { attentionTransport, requestRow } from "../test/attention";
import { mainTab, openApp } from "../test/renderApp";
import { ExtensionAvailabilityProvider } from "./extensionAvailability";
import type { LoupistBridge } from "../types";
import { useAppSurface } from "./useAppSurface";
import { useChatDrafts } from "./useChatDrafts";
import { useChatHandoffs, type ChatHandoffInput } from "./useChatHandoffs";
import { useThreadActions } from "./useThreadActions";

function handoffProps(overrides: Partial<ChatHandoffInput> = {}): Omit<ChatHandoffInput, "drafts"> {
  const epoch = { current: 4 };
  const setTab = vi.fn();
  const setActiveThreadForLoupist = vi.fn();
  const createThreadForLoupist = vi.fn(async () => ({ id: "created" }));
  return {
    bridge: {} as LoupistBridge,
    tab: "chat" as const,
    setTab,
    dispatchSurface: vi.fn(),
    navigationEpoch: epoch,
    showChat: vi.fn(),
    guardProfileLeave: (leave: () => void) => leave(),
    setMemoryPage: vi.fn(),
    setNoteReaderOpen: vi.fn(),
    setNoteTrail: vi.fn(),
    setScheduledFocus: vi.fn(),
    closeWorkspace: vi.fn(),
    selectedLoupistId: "lou",
    selectedLoupist: { id: "lou", availability: { status: "available" } },
    threads: [],
    activeThreadId: "thread-1",
    effectiveThreadId: "thread-1",
    effectiveChatKey: chatSessionKey("lou", "thread-1"),
    activeDraft: null,
    setActiveThreadForLoupist,
    openDraftChatForLoupist: vi.fn(async () => {}),
    createThreadForLoupist,
    refreshThreads: vi.fn(async () => {}),
    selectArtifactForChat: vi.fn(),
    userSkills: false,
    setBriefingToast: vi.fn(),
    ...overrides,
  };
}

function renderHandoff(overrides: Partial<ChatHandoffInput> = {}) {
  const props = handoffProps(overrides);
  const epoch = props.navigationEpoch;
  const { setTab, setActiveThreadForLoupist, createThreadForLoupist } = props;
  const hook = renderHook(() => {
    const drafts = useChatDrafts();
    return { drafts, handoff: useChatHandoffs({ ...props, drafts }) };
  });
  return { ...hook, epoch, setTab, setActiveThreadForLoupist, createThreadForLoupist };
}

describe("useChatHandoffs", () => {
  afterEach(() => { document.body.replaceChildren(); });

  it("focuses the open composer after a handoff seeds its draft", () => {
    const panel = document.createElement("div");
    panel.id = "main-panel-chat";
    const composer = document.createElement("textarea");
    composer.dataset.chatComposer = "";
    panel.append(composer);
    document.body.append(panel);
    const { result } = renderHandoff();
    act(() => { result.current.handoff.askInChat("What changed?"); });
    const draft = result.current.drafts.get(chatSessionKey("lou", "thread-1"));
    expect(draft.prompt).toBe("What changed?");
    expect(document.activeElement).toBe(composer);
  });

  it("drops a chat jump whose surface epoch is no longer current", () => {
    const panel = document.createElement("div");
    panel.id = "main-panel-chat";
    const message = document.createElement("div");
    message.dataset.messageId = "message-1";
    const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    panel.append(message);
    document.body.append(panel);
    const { result, epoch } = renderHandoff();
    act(() => { result.current.handoff.rememberChatMessage({ loupistId: "lou", threadId: "thread-1", messageId: "message-1", epoch: 1 }); });
    expect(scroll).not.toHaveBeenCalled();
    act(() => { result.current.handoff.rememberChatMessage({ loupistId: "lou", threadId: "thread-1", messageId: "message-1", epoch: epoch.current }); });
    expect(scroll).toHaveBeenCalledOnce();
    scroll.mockRestore();
  });

  it("attaches the exact forwarded question to the existing Bot draft before its post arrives", () => {
    const panel = document.createElement("div");
    panel.id = "main-panel-chat";
    const composer = document.createElement("textarea");
    composer.dataset.chatComposer = "";
    panel.append(composer);
    document.body.append(panel);
    const activeDraft = { prompt: "Keep this draft", files: [], pins: [], chips: [] };
    const { result, epoch } = renderHandoff({ activeDraft, effectiveThreadId: "home-lou", effectiveChatKey: chatSessionKey("lou", "home-lou") });
    act(() => result.current.handoff.rememberChatMessage({
      loupistId: "lou", threadId: "home-lou", messageId: "post-2", questionDraft: { id: "forward-2", text: "Which quarter?" },
      epoch: epoch.current, focusInteractive: true,
    }));
    expect(activeDraft.prompt).toBe("Keep this draft");
    expect(activeDraft.chips).toEqual([expect.objectContaining({ id: "forward-2", text: "Which quarter?" })]);
    expect(composer).toHaveFocus();
  });

  it("seeds a look-back draft and never sends it", async () => {
    const { result, createThreadForLoupist, setTab, setActiveThreadForLoupist } = renderHandoff();
    await act(async () => {
      result.current.handoff.lookBack({ loupistId: "lou", journalId: "journal-1", judgment: "Hold the line", createdAtMs: Date.UTC(2024, 0, 2) });
      await Promise.resolve();
    });
    expect(createThreadForLoupist).toHaveBeenCalledOnce();
    const draft = result.current.drafts.get(chatSessionKey("lou", "created"));
    expect(draft.prompt.length).toBeGreaterThan(0);
    expect(draft.asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(draft.pins.map((pin) => pin.kind)).toEqual(["journal"]);
    expect(setActiveThreadForLoupist).toHaveBeenCalledWith("lou", "created");
    expect(setTab).toHaveBeenCalledWith("chat");
  });

  it("closes overlays when askInChat targets the Loupist's Bot thread", () => {
    const dispatchSurface = vi.fn();
    const setMemoryPage = vi.fn();
    const { result, setTab, setActiveThreadForLoupist } = renderHandoff({ dispatchSurface, setMemoryPage });
    act(() => { result.current.handoff.askInChat("Watch bitcoin.", "home-lou"); });
    expect(dispatchSurface).toHaveBeenCalledWith({ type: "closeFollowingAsset" });
    expect(setMemoryPage).toHaveBeenCalledWith(null);
    expect(setActiveThreadForLoupist).toHaveBeenCalledWith("lou", "home-lou");
    expect(setTab).toHaveBeenCalledWith("chat");
    expect(result.current.drafts.get(chatSessionKey("lou", "home-lou")).prompt).toBe("Watch bitcoin.");
  });

  it("restores the owner's saved Bot draft and appends one editable asset subject from research", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const stored = { prompt: "Compare Q3", context: { pins: [], chips: [], inlineReferences: [], asOf: "2026-12-01" } };
    vi.spyOn(bridge, "chatDraftRead").mockResolvedValue(stored);
    const { result, setActiveThreadForLoupist } = renderHandoff({ bridge });
    const research = result.current.drafts.get(chatSessionKey("lou", "thread-1"));
    research.prompt = "My research";
    const text = "삼성전기 (009150, KRX) ";
    await act(() => result.current.handoff.askBotDraft(text));
    await act(() => result.current.handoff.askBotDraft(text));
    expect(bridge.chatDraftRead).toHaveBeenCalledExactlyOnceWith({ loupist_id: "lou", thread_id: "home-lou" });
    expect(result.current.drafts.get(chatSessionKey("lou", "home-lou"))).toMatchObject({ prompt: "Compare Q3\n\n" + text, asOf: stored.context.asOf });
    expect(research.prompt).toBe("My research");
    expect(setActiveThreadForLoupist).toHaveBeenLastCalledWith("lou", "home-lou");
  });

  it("discards an outstanding Bot draft read after switching owners", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    let finish!: (stored: { prompt: string }) => void;
    vi.spyOn(bridge, "chatDraftRead").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const props = handoffProps({ bridge });
    const { result, rerender } = renderHook(({ owner }) => {
      const drafts = useChatDrafts();
      return { drafts, handoff: useChatHandoffs({ ...props, drafts, selectedLoupistId: owner }) };
    }, { initialProps: { owner: "lou" } });
    const pending = result.current.handoff.askBotDraft("Look at this asset");
    rerender({ owner: "second" });
    await act(async () => { finish({ prompt: "Private prompt" }); await pending; });
    expect(result.current.drafts.get(chatSessionKey("lou", "home-lou")).prompt).toBe("");
    expect(result.current.drafts.get(chatSessionKey("second", "home-second")).prompt).toBe("");
    expect(props.setActiveThreadForLoupist).not.toHaveBeenCalled();
  });

  it("keeps the active research session on Fix and Discuss in chat without injecting boilerplate on Discuss", () => {
    const pin = { kind: "lens" as const, loupistId: "lou", recordId: "lens-1", objectId: "lens-1", label: "NVIDIA" };
    const { result, setActiveThreadForLoupist } = renderHandoff({ tab: "chat", effectiveThreadId: "session-42" });

    act(() => { result.current.handoff.addKnowledgeToChat(pin); });
    const sessionDraft = result.current.drafts.get(chatSessionKey("lou", "session-42"));
    expect(setActiveThreadForLoupist).toHaveBeenLastCalledWith("lou", "session-42");
    expect(sessionDraft.pins).toEqual([pin]);
    expect(sessionDraft.prompt).toBe("");

    act(() => { result.current.handoff.fixMemory(pin); });
    expect(setActiveThreadForLoupist).toHaveBeenLastCalledWith("lou", "session-42");
    expect(sessionDraft.prompt).toContain("Correct this:");

    const fromLens = renderHandoff({ tab: "lens", effectiveThreadId: "session-42" });
    act(() => { fromLens.result.current.handoff.addKnowledgeToChat(pin); });
    expect(fromLens.setActiveThreadForLoupist).toHaveBeenLastCalledWith("lou", "home-lou");
    expect(fromLens.result.current.drafts.get(chatSessionKey("lou", "home-lou")).prompt).toBe("");
  });

  it("routes World tab Ask in Chat, World pins, claim corrections, and Following asks to Bot instead of hijacking an active research session", () => {
    const worldPin = { kind: "world_node" as const, loupistId: "lou", recordId: "world", revisionId: "rev-1", objectId: "ent-nvda", label: "NVIDIA" };
    const sessionThread = { id: "session-42", loupist_id: "lou", title: "Margin research", created_at: "2026-11-30T08:00:00Z", updated_at: "2026-11-30T08:00:00Z", use_memory: true, update_memory: true, messages: [] };

    const fromWorld = renderHandoff({
      tab: "map",
      threads: [sessionThread],
      activeThreadId: "session-42",
      effectiveThreadId: "session-42",
      effectiveChatKey: chatSessionKey("lou", "session-42"),
    });
    act(() => { fromWorld.result.current.handoff.addKnowledgeToChat(worldPin); });
    expect(fromWorld.setActiveThreadForLoupist).toHaveBeenLastCalledWith("lou", "home-lou");
    expect(fromWorld.setTab).toHaveBeenLastCalledWith("chat");
    expect(fromWorld.result.current.drafts.get(chatSessionKey("lou", "home-lou")).pins).toEqual([worldPin]);
    expect(fromWorld.result.current.drafts.get(chatSessionKey("lou", "session-42")).pins).toEqual([]);

    const fromWorldAsk = renderHandoff({
      tab: "map",
      threads: [sessionThread],
      activeThreadId: "session-42",
      effectiveThreadId: "session-42",
      effectiveChatKey: chatSessionKey("lou", "session-42"),
    });
    act(() => { fromWorldAsk.result.current.handoff.focusOpenChat(); });
    expect(fromWorldAsk.setActiveThreadForLoupist).toHaveBeenLastCalledWith("lou", "home-lou");
    expect(fromWorldAsk.setTab).toHaveBeenLastCalledWith("chat");

    act(() => { fromWorldAsk.result.current.handoff.correctClaim("Update this claim."); });
    expect(fromWorldAsk.setActiveThreadForLoupist).toHaveBeenLastCalledWith("lou", "home-lou");
    expect(fromWorldAsk.result.current.drafts.get(chatSessionKey("lou", "home-lou")).prompt).toBe("Update this claim.");
    expect(fromWorldAsk.result.current.drafts.get(chatSessionKey("lou", "session-42")).prompt).toBe("");

    const fromFollowing = renderHandoff({
      tab: "following",
      threads: [sessionThread],
      activeThreadId: "session-42",
      effectiveThreadId: "session-42",
      effectiveChatKey: chatSessionKey("lou", "session-42"),
    });
    act(() => { fromFollowing.result.current.handoff.askInChat("Follow Samsung Electronics."); });
    expect(fromFollowing.setActiveThreadForLoupist).toHaveBeenLastCalledWith("lou", "home-lou");
    expect(fromFollowing.result.current.drafts.get(chatSessionKey("lou", "home-lou")).prompt).toBe("Follow Samsung Electronics.");
    expect(fromFollowing.result.current.drafts.get(chatSessionKey("lou", "session-42")).prompt).toBe("");

    // From inside an active research session on the Chat tab, World pins stay in that research session.
    const fromChat = renderHandoff({ tab: "chat", effectiveThreadId: "session-42" });
    act(() => { fromChat.result.current.handoff.addKnowledgeToChat(worldPin); });
    expect(fromChat.setActiveThreadForLoupist).toHaveBeenLastCalledWith("lou", "session-42");
    expect(fromChat.result.current.drafts.get(chatSessionKey("lou", "session-42")).pins).toEqual([worldPin]);
  });

  it("holds a jumped ask on the production scroller when the thread mounts and then resizes", () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance", "setTimeout", "clearTimeout"] });
    const observers = new Set<() => void>();
    vi.stubGlobal("ResizeObserver", class {
      constructor(private readonly callback: () => void) { void this.callback; }
      observe() { observers.add(this.callback); }
      disconnect() { observers.delete(this.callback); }
    });
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduce"), media: query, addEventListener() {}, removeEventListener() {} }));
    let height = 1400;
    let top = 0;
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    const descriptors = {
      clientHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight"),
      clientWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth"),
      scrollHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight"),
      scrollTop: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTop"),
      offsetHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight"),
      offsetTop: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetTop"),
    };
    const isLog = (element: Element) => element.getAttribute("role") === "log";
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get() { return isLog(this) ? 400 : 0; } });
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get() { return isLog(this) ? 600 : 0; } });
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, get() { return isLog(this) ? height : 0; } });
    Object.defineProperty(HTMLElement.prototype, "scrollTop", {
      configurable: true,
      get() { return isLog(this) ? top : 0; },
      set(value: number) { if (isLog(this)) top = Math.max(0, Math.min(value, height - 400)); },
    });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get() { return 40; } });
    Object.defineProperty(HTMLElement.prototype, "offsetTop", { configurable: true, get() { return 0; } });
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (isLog(this)) return { top: 0, bottom: 400, height: 400, left: 0, right: 600, width: 600, x: 0, y: 0, toJSON() {} } as DOMRect;
      return originalRect.call(this);
    };
    const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => { top = 100; });
    function MountAndJump() {
      const drafts = useChatDrafts();
      const handoff = useChatHandoffs({ ...handoffProps(), drafts });
      const once = useRef(false);
      useLayoutEffect(() => {
        if (once.current) return;
        once.current = true;
        handoff.rememberChatMessage({ loupistId: "lou", threadId: "thread-1", selector: '[data-ask="a"]', focusInteractive: true, epoch: 4 });
      });
      return <div id="main-panel-chat">
        <Conversation aria-label="Conversation" scrollResetKey="first">
          <ConversationContent>
            <section data-turn="" data-turn-latest=""><div id="block" data-ask="a"><button type="button">Yes</button></div></section>
          </ConversationContent>
        </Conversation>
      </div>;
    }
    try {
      render(<MountAndJump />);
      const card = document.querySelector<HTMLElement>('[data-ask="a"]')!;
      expect(scroll).toHaveBeenCalledWith({ block: "center" });
      expect(top).toBe(100);
      expect(card).toHaveAttribute("data-target-turn", "true");
      expect(document.activeElement).toBe(card.querySelector("button"));
      height = 1600;
      act(() => { for (const callback of observers) callback(); });
      act(() => { vi.advanceTimersByTime(32); });
      expect(top).toBe(100);
    } finally {
      scroll.mockRestore();
      HTMLElement.prototype.getBoundingClientRect = originalRect;
      for (const [key, descriptor] of Object.entries(descriptors)) {
        if (descriptor) Object.defineProperty(HTMLElement.prototype, key, descriptor);
        else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[key];
      }
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("seeds drafts without hijacking navigation when lookBack resolves after a surface change", async () => {
    let resolveCreate: (value: { id: string }) => void = () => {};
    const createThreadForLoupist = vi.fn(() => new Promise<{ id: string }>((resolve) => { resolveCreate = resolve; }));
    const { result, epoch, setTab, setActiveThreadForLoupist } = renderHandoff({ createThreadForLoupist });

    act(() => {
      result.current.handoff.lookBack({ loupistId: "lou", journalId: "journal-2", judgment: "Watch cash", createdAtMs: Date.UTC(2024, 5, 1) });
    });
    epoch.current += 1;
    await act(async () => {
      resolveCreate({ id: "late-thread" });
      await Promise.resolve();
    });

    const draft = result.current.drafts.get(chatSessionKey("lou", "late-thread"));
    expect(draft.prompt.length).toBeGreaterThan(0);
    expect(setTab).not.toHaveBeenCalled();
    expect(setActiveThreadForLoupist).not.toHaveBeenCalled();
  });

  it.each([
    ["tab", "lookBack"],
    ["thread", "lookBack"],
    ["owner", "lookBack"],
    ["owner", "explainDisagreement"],
  ] as const)("keeps the populated draft and does not select when %s changes during %s", async (change, caller) => {
    let fulfill: (created: { id: string; loupist_id: string }) => void = () => {};
    const bridge = { chatCreate: () => new Promise((resolve) => { fulfill = resolve; }) } as unknown as LoupistBridge;
    const owner = { current: "lou" };
    const epochs = { current: { lou: 0 } };
    const active = vi.fn();
    const actions = renderHook(() => useThreadActions(bridge, {
      chat: { chatRegistry: { ensure: vi.fn() }, setThreadsForLoupist: vi.fn(), setActiveThreadForLoupist: active, activeThreadEpochsRef: epochs },
      loupist: { desiredLoupistIdRef: owner, setError: vi.fn() },
      workspace: { adoptSession: vi.fn() },
    } as unknown as Parameters<typeof useThreadActions>[1]));
    const { result, epoch } = renderHandoff({
      navigationEpoch: { current: 4 },
      createThreadForLoupist: (...args) => actions.result.current.createThreadForLoupist(...args),
    });
    const pin = { kind: "lens" as const, loupistId: "lou", recordId: "lens-1", objectId: "lens-1", label: "NVIDIA" };
    act(() => {
      if (caller === "lookBack") result.current.handoff.lookBack({ loupistId: "lou", journalId: "j", judgment: "cash", createdAtMs: 1 });
      else result.current.handoff.explainDisagreement([pin]);
    });
    epoch.current += 1;
    if (change === "thread") epochs.current.lou += 1;
    if (change === "owner") owner.current = "elsewhere";
    await act(async () => { fulfill({ id: "new", loupist_id: "lou" }); await Promise.resolve(); });
    expect(active).not.toHaveBeenCalled();
    expect(result.current.drafts.get(chatSessionKey("lou", "new")).pins).toHaveLength(1);
  });

  it("does not close an asset the user opened while a look-back thread was being created", async () => {
    let fulfill: (created: { id: string; loupist_id: string }) => void = () => {};
    const bridge = { chatCreate: () => new Promise((resolve) => { fulfill = resolve; }) } as unknown as LoupistBridge;
    const active = vi.fn();
    const actions = renderHook(() => useThreadActions(bridge, {
      chat: { chatRegistry: { ensure: vi.fn() }, setThreadsForLoupist: vi.fn(), setActiveThreadForLoupist: active, activeThreadEpochsRef: { current: { lou: 0 } } },
      loupist: { desiredLoupistIdRef: { current: "lou" }, setError: vi.fn() },
      workspace: { adoptSession: vi.fn() },
    } as unknown as Parameters<typeof useThreadActions>[1]));
    const surface = renderHook(() => useAppSurface());
    const { result, setActiveThreadForLoupist } = renderHandoff({
      navigationEpoch: surface.result.current.navigationEpoch,
      dispatchSurface: (action) => surface.result.current.dispatch(action),
      createThreadForLoupist: (...args) => actions.result.current.createThreadForLoupist(...args),
    });
    act(() => { result.current.handoff.lookBack({ loupistId: "lou", journalId: "j", judgment: "cash", createdAtMs: 1 }); });
    act(() => { surface.result.current.dispatch({ type: "openFollowingAsset", target: { loupistId: "lou", assetId: "nvda", key: 1 } }); });
    await act(async () => { fulfill({ id: "new", loupist_id: "lou" }); await Promise.resolve(); });
    expect(surface.result.current.surface.followingAsset?.assetId).toBe("nvda");
    expect(active).not.toHaveBeenCalled();
    expect(setActiveThreadForLoupist).not.toHaveBeenCalled();
    expect(result.current.drafts.get(chatSessionKey("lou", "new")).pins).toHaveLength(1);
  });

  it("lands on the selected question when a later request has identical wording", async () => {
    const question = (requestId: string, state: "waiting" | "answered"): ChatQuestion => ({
      requestId, question: state === "waiting" ? "Which period?" : "Settled period?", state, recommended: 0,
      options: [{ label: "Last 4 quarters" }, { label: "Last 3 years" }],
      ...(state === "answered" ? { answer: { choice: 1 } } : {}),
      requestedAtMs: Date.now() - 5_000,
    });
    const first = question("q-1", "waiting");
    const second = question("q-2", "waiting");
    const rows = [first, second].map(q => requestRow("lou", "thread-1", q.requestId + "-message", q));
    const bridge = attentionTransport(rows).transport as LoupistBridge;
    const { result, epoch } = renderHandoff();
    render(<div id="main-panel-chat">
      <div data-turn-item="ask"><QuestionCards questions={[question("old", "answered")]} bridge={bridge} loupistId="lou" /></div>
      <div data-turn-item="prose">Later prose</div>
      <div data-turn-item="ask"><QuestionCards questions={[first]} bridge={bridge} loupistId="lou" /></div>
      <div data-turn-item="ask"><QuestionCards questions={[second]} bridge={bridge} loupistId="lou" /></div>
    </div>);
    const [waiting, other] = await screen.findAllByRole("region", { name: "Question: Which period?" });
    act(() => {
      result.current.handoff.rememberChatMessage({
        loupistId: "lou", threadId: "thread-1", selector: `[data-attention-key="${CSS.escape(attentionKey(rows[0]!))}"]`, focusInteractive: true, epoch: epoch.current,
      });
    });
    expect(waiting).toHaveAttribute("data-target-turn", "true");
    expect(document.querySelector('[data-request-id="old"]')).not.toHaveAttribute("data-target-turn");
    expect(other).not.toHaveAttribute("data-target-turn");
    expect(document.activeElement).toBe(waiting!.querySelector("button"));
  });

  it("lands on the permission review linked to the original refused tool and message", async () => {
    const row: AttentionItem = { kind: "approval", scope: { loupist: "lou" }, loupistId: "lou", loupistName: "Lou",
      chatId: "thread-1", recordId: "refusal-1", messageId: "origin", title: "Read filings", atMs: 2,
      connectionId: "c1", toolName: "read_filings" };
    const bridge = attentionTransport([row]).transport as LoupistBridge;
    const { result, epoch } = renderHandoff();
    render(<ExtensionAvailabilityProvider value={{ userSkills: false, customConnections: true }}>
      <div id="main-panel-chat">
        <div data-turn-item="ask"><p className="approval-line" data-state="declined">Skipped earlier</p></div>
        <ApprovalCards approvals={[]} refusals={[{ connection_id: "c1", connection_name: "Company research", tool_name: "read_filings", reason: "needs_approval" }]} bridge={bridge} loupistId="lou" messageId="origin" />
      </div>
    </ExtensionAvailabilityProvider>);
    const control = await screen.findByRole("button", { name: /review/i });
    const refusal = control.closest<HTMLElement>(".approval-line")!;
    act(() => {
      result.current.handoff.rememberChatMessage({
        loupistId: "lou", threadId: "thread-1",
        selector: `[data-attention-key="${CSS.escape(attentionKey(row))}"]`,
        focusInteractive: true, epoch: epoch.current,
      });
    });
    expect(refusal).toHaveAttribute("data-target-turn", "true");
    expect(document.querySelector('[data-turn-item="ask"]')).not.toHaveAttribute("data-target-turn");
    expect(document.activeElement).toBe(refusal.querySelector("button"));
  });

  it("persists an explain-disagreement draft when the reader leaves before the new chat is selected", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    let release: (created: { id: string }) => void = () => {};
    const { result, epoch } = renderHandoff({
      bridge,
      createThreadForLoupist: () => new Promise((resolve) => { release = resolve; }),
    });
    const pin = { kind: "lens" as const, loupistId: "lou", recordId: "lens-1", objectId: "lens-1", label: "NVIDIA" };
    act(() => { result.current.handoff.explainDisagreement([pin]); });
    epoch.current += 1;
    await act(async () => { release({ id: "disputed" }); });
    await waitFor(async () => {
      const stored = await bridge.chatDraftRead({ loupist_id: "lou", thread_id: "disputed" });
      expect(stored?.context?.pins).toEqual([pin]);
      expect(stored?.prompt.length).toBeGreaterThan(0);
    });
  });

  it("persists a Look back draft when Settings is opened before the new chat exists", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const entry = (await bridge.journalList({ loupistId: "loupist-quality" })).find((item) => item.journalId === "journal-http");
    if (!entry) throw new Error("Seeded journal entry is missing.");
    const expected = lookBackDraft({ loupistId: entry.loupistId, journalId: entry.journalId, judgment: entry.judgment, createdAtMs: entry.createdAtMs });
    const nativeCreate = bridge.chatCreate.bind(bridge);
    let createdId = "";
    let release: () => Promise<void> = async () => {};
    vi.spyOn(bridge, "chatCreate").mockImplementation((request) => {
      if (!request.title?.startsWith("Looking back")) return nativeCreate(request);
      return new Promise((resolve, reject) => {
        release = async () => {
          try {
            const thread = await nativeCreate(request);
            createdId = thread.id;
            resolve(thread);
          } catch (error) { reject(error); }
        };
      });
    });
    await openApp(bridge);
    await user.click(await mainTab(/World/));
    await user.click(await screen.findByRole("button", { name: "Library" }));
    await user.click(screen.getByRole("tab", { name: "Journal" }));
    await user.click(await screen.findByRole("button", { name: new RegExp(entry.judgment.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")) }));
    await user.click(await screen.findByRole("button", { name: "Look back with only what was known then" }));
    await waitFor(() => expect(bridge.chatCreate).toHaveBeenCalledWith(expect.objectContaining({ title: expected.title })));
    await user.click(document.getElementById("main-tab-settings")!);
    expect(await screen.findByRole("navigation", { name: "Settings sections" })).toBeVisible();
    await waitFor(() => expect(document.getElementById("main-panel-settings")).not.toBeNull());
    expect(document.getElementById("main-panel-chat")).toBeNull();
    expect(document.getElementById("current-location")).toHaveTextContent("Settings");
    await act(async () => { await release(); });
    const identity = { loupist_id: "loupist-quality", thread_id: "" };
    await waitFor(async () => {
      identity.thread_id = createdId;
      const stored = await bridge.chatDraftRead(identity);
      expect(stored?.prompt).toBe(expected.prompt);
    });
    const stored = await bridge.chatDraftRead(identity);
    expect(stored?.context).toMatchObject({ pins: [expected.pin], asOf: expected.asOf, chips: [], inlineReferences: [] });
    expect(document.getElementById("main-panel-settings")).not.toBeNull();
    expect(document.getElementById("main-panel-chat")).toBeNull();
    expect(document.getElementById("current-location")).toHaveTextContent("Settings");
    expect(screen.queryByDisplayValue(expected.prompt)).toBeNull();
  });
});
