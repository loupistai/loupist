import { act, renderHook } from "@testing-library/react";
import { chatSessionKey } from "../chat/sessionRegistry";
import type { LoupistBridge } from "../types";
import { useChatDrafts } from "./useChatDrafts";
import { useChatHandoffs, type ChatHandoffInput } from "./useChatHandoffs";

function renderHandoff(overrides: Partial<ChatHandoffInput> = {}) {
  const epoch = { current: 4 };
  const setTab = vi.fn();
  const setActiveThreadForLoupist = vi.fn();
  const createThreadForLoupist = vi.fn(async () => ({ id: "created" }));
  const props = {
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
});
