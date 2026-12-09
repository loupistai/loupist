import { useState, type ComponentProps } from "react";
import { flushSync } from "react-dom";
import type { ComposerChip } from "../../chat/composerChips";
import { knowledgePinKey } from "../../knowledge/location";
import type { Chat } from "@ai-sdk/react";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { readUIMessageStream } from "ai";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { MOCK_LOUPISTS } from "../../bridge/mock/fixtures";
import { fromLoupistUIMessage, TauriChatTransport, type LoupistUIMessage } from "../../chat/ai-sdk";
import type { ChatDeepResearchContinueRequest, ChatMessage, ChatSendRequest, ChatStreamEvent, ChatThread, LoupistBridge } from "../../types";
import { LearnRequestProvider, type LearnBlock } from "../briefings/LearnRequest";
import { OpenProvider } from "../navigation/Open";
import { TooltipProvider } from "../ui/tooltip";
import { DeepResearchHeader } from "./DeepResearchControls";
import { ChatView } from "../ChatView";
import { attentionTransport, requestRow } from "../../test/attention";
import { completedRun } from "../../test/streamFixtures";

// The composer, the session header and the after-turn row mounted in the session view,
// with the reply's run stubbed at `useLoupistChat`'s boundary: what reaches `submit` is
// what the transport sends (checked against the bridge below).
const actions = vi.hoisted(() => ({
  submit: vi.fn(), steer: vi.fn(), abort: vi.fn(), retryLast: vi.fn(),
  boundChat: null as { id?: string } | null,
}));
vi.mock("../../chat/useLoupistChat", () => ({
  useLoupistChat: ({ chat, activeThread }: { chat?: { id?: string }; activeThread?: ChatThread }) => ({
    messages: activeThread?.messages ?? [],
    messageKeys: activeThread?.messages.map((message) => message.id) ?? [],
    isRunning: activeThread?.messages.at(-1)?.status === "streaming", isStopping: false, announcement: "", error: null,
    steer: actions.steer, abort: actions.abort, retryLast: actions.retryLast,
    submit: (...args: unknown[]) => {
      actions.boundChat = chat ?? null;
      return actions.submit(...args);
    },
  }),
}));
beforeEach(() => {
  actions.boundChat = null;
  actions.submit.mockReset();
  actions.submit.mockResolvedValue({ accepted: true, runId: "run-1" });
  actions.abort.mockReset();
  actions.retryLast.mockReset();
});

const MINUTE = 60_000;
const QUESTION = "¿Qué margen operativo tiene Mercado Andino frente a Nordlys Retail y 한빛마트?";
const user = () => userEvent.setup();
const composer = () => screen.getByRole("textbox", { name: "Message Loupist" });
const question: ChatMessage = { id: "q", role: "user", status: "complete", content: `$deep-research ${QUESTION}`, created_at: "2026-03-02T09:00:00Z" };
const reply = (extra: Partial<ChatMessage>): ChatMessage => ({ id: "r", role: "assistant", status: "complete", content: "Mercado Andino leads on margin.", created_at: "2026-03-02T09:30:00Z", ...extra });

async function viewProps(messages: ChatMessage[], extra: Partial<ComponentProps<typeof ChatView>> = {}): Promise<ComponentProps<typeof ChatView>> {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const thread: ChatThread = { id: "chat", loupist_id: "loupist-quality", title: "Andes retail", updated_at: "2026-03-02T09:00:00Z", use_memory: true, update_memory: true, messages };
  return {
    bridge, chat: { id: thread.id } as Chat<LoupistUIMessage>, loupist: MOCK_LOUPISTS[0]!,
    threads: [thread], setThreads: vi.fn(), activeThreadId: thread.id, setActiveThreadId: vi.fn(),
    onCreateThread: vi.fn(), knowledgePins: [], onRemoveKnowledgePin: vi.fn(),
    modelCatalog: await bridge.modelCatalogGet(), modelSelection: { model_profile_id: "model-test", thinking_level: "low", run_options: {} },
    onModelSelectionChange: vi.fn(), modelIsDefault: false, onChooseDefault: vi.fn(), onModelUsed: vi.fn(), onAbortRecoveredRun: vi.fn(),
    memoryDefaults: { use_memory: true, update_memory: true, deep_research_minutes: 30 },
    ...extra,
  };
}
/** The app keeps the composer's chips in the session's draft. */
function DraftedView(props: ComponentProps<typeof ChatView>) {
  const [chips, setChips] = useState<ComposerChip[]>([]);
  return <ChatView {...props} draft={{ prompt: "", pins: [], files: [], chips }} onChipsChange={setChips} />;
}
const renderView = (props: ComponentProps<typeof ChatView>, learn?: { block: LearnBlock; ask: (text: string) => void }) =>
  render(<TooltipProvider><LearnRequestProvider value={learn ?? null}><DraftedView {...props} /></LearnRequestProvider></TooltipProvider>);
/** `submit(threadId, text, privateChat, model, level, options, files, pins, artifact, asOf, deepResearch)` */
const submitted = (call = 0) => {
  const args = actions.submit.mock.calls[call]!;
  return { text: args[1] as string, deepResearch: args[10] };
};
const addFromPlusMenu = async () => {
  await user().click(screen.getByRole("button", { name: "Add to this message" }));
  await user().click(await screen.findByRole("menuitem", { name: /Deep research/u }));
};

describe("the composer", () => {
  it("selects the Skill from the + menu and sends the chip's limit, starting at Chat defaults", async () => {
    renderView(await viewProps([], { memoryDefaults: { use_memory: true, update_memory: true, deep_research_minutes: 15 } }));
    await waitFor(() => expect(composer()).toBeVisible());
    expect(screen.queryByRole("button", { name: "Deep research" })).toBeNull();
    await addFromPlusMenu();
    expect(screen.getByRole("button", { name: "Deep research · up to 15 min · Time limit" })).toBeVisible();
    await user().type(composer(), `${QUESTION}{Enter}`);
    await waitFor(() => expect(actions.submit).toHaveBeenCalledOnce());
    expect(submitted()).toEqual({ text: `$deep-research\n\n${QUESTION}`, deepResearch: { kind: "request", request: { minutes: 15 } } });
  });

  it("selects it from the Skill list too, and sends the limit changed on the chip", async () => {
    renderView(await viewProps([]));
    await waitFor(() => expect(composer()).toBeVisible());
    await user().type(composer(), "/deep");
    await user().click(await screen.findByRole("option", { name: "Deep research" }));
    await user().click(screen.getByRole("button", { name: "Deep research · up to 30 min · Time limit" }));
    await user().click(await screen.findByRole("menuitemradio", { name: "Up to 60 min" }));
    expect(screen.getByRole("button", { name: "Deep research · up to 60 min · Time limit" })).toBeVisible();
    await user().type(composer(), "Nordlys charter book{Enter}");
    await waitFor(() => expect(actions.submit).toHaveBeenCalledOnce());
    expect(submitted()).toEqual({ text: "$deep-research\n\nNordlys charter book", deepResearch: { kind: "request", request: { minutes: 60 } } });
  });

  it("returns to an ordinary request, with no deep research field, once the chip is removed", async () => {
    renderView(await viewProps([]));
    await waitFor(() => expect(composer()).toBeVisible());
    await addFromPlusMenu();
    await user().click(screen.getByRole("button", { name: "Remove deep research" }));
    expect(screen.queryByRole("button", { name: /Deep research · up to/u })).toBeNull();
    await user().type(composer(), `${QUESTION}{Enter}`);
    await waitFor(() => expect(actions.submit).toHaveBeenCalledOnce());
    expect(submitted()).toEqual({ text: QUESTION, deepResearch: undefined });
  });

  it("is disabled with its reason in the + menu and the Skill list without an AI account", async () => {
    renderView(await viewProps([], { noAccount: true }));
    await waitFor(() => expect(composer()).toBeVisible());
    expect(screen.queryByRole("button", { name: "Deep research" })).toBeNull();
    await user().click(screen.getByRole("button", { name: "Add to this message" }));
    const item = await screen.findByRole("menuitem", { name: /Deep research/u });
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(item).toHaveAccessibleDescription("Connect an AI account to use deep research.");
    await user().keyboard("{Escape}");
    await user().type(composer(), "/deep");
    const option = screen.getByRole("option", { name: "Deep research" });
    expect(option).toHaveAttribute("aria-disabled", "true");
    expect(option).toHaveAccessibleDescription("Connect an AI account to use deep research.");
    await user().click(option);
    expect(screen.queryByRole("button", { name: /Deep research · up to/u })).toBeNull();
  });

  it("hides Deep research and clears a stale chip when the deep-research Skill is disabled", async () => {
    const props = await viewProps([]);
    const original = props.bridge.skillsList.bind(props.bridge);
    vi.spyOn(props.bridge, "skillsList").mockImplementation(async (req) => {
      const catalog = await original(req);
      return { ...catalog, skills: catalog.skills.map((s) => (s.id === "deep-research" ? { ...s, enabled: false } : s)) };
    });
    const staleChip: ComposerChip = { key: "skill:deep-research", kind: "skill", id: "deep-research", label: "Deep research", minutes: 60 };
    const onChipsChange = vi.fn();
    render(<TooltipProvider><ChatView {...props} draft={{ prompt: "", pins: [], files: [], chips: [staleChip] }} onChipsChange={onChipsChange} /></TooltipProvider>);
    await waitFor(() => expect(onChipsChange).toHaveBeenCalledWith([]));
    await user().click(screen.getByRole("button", { name: "Add to this message" }));
    expect(screen.queryByRole("menuitem", { name: /Deep research/u })).toBeNull();
  });

  it("auto-creates a new Research session when Deep research is sent from Bot", async () => {
    const props = await viewProps([]);
    const botThread: ChatThread = { ...props.threads[0]!, id: "home-loupist-quality", home: true };
    const created: ChatThread = { ...props.threads[0]!, id: "session-deep-1", home: false, messages: [] };
    function Harness() {
      const [threads, setThreads] = useState<ChatThread[]>([botThread]);
      const [activeThreadId, setActiveThreadId] = useState<string>(botThread.id);
      const [chips, setChips] = useState<ComposerChip[]>([]);
      const onCreateThread = vi.fn(async () => {
        setThreads((prev) => [created, ...prev]);
        setActiveThreadId(created.id);
        return created;
      });
      return <TooltipProvider><ChatView
        {...props}
        threads={threads}
        setThreads={setThreads}
        activeThreadId={activeThreadId}
        setActiveThreadId={setActiveThreadId}
        onCreateThread={onCreateThread}
        draft={{ prompt: "", pins: [], files: [], chips }}
        onChipsChange={setChips}
      /></TooltipProvider>;
    }
    render(<Harness />);
    // Borderless Deep research launcher is only shown on non-home Research sessions, not Bot.
    expect(screen.queryByRole("button", { name: "Deep research" })).toBeNull();
    await addFromPlusMenu();
    await user().type(composer(), "Investigate Nordic shipping{Enter}");
    await waitFor(() => expect(actions.submit).toHaveBeenCalledOnce());
    expect(actions.submit.mock.calls[0]![0]).toBe("session-deep-1");
    expect(submitted()).toEqual({ text: "$deep-research\n\nInvestigate Nordic shipping", deepResearch: { kind: "request", request: { minutes: 30 } } });
  });

  it("sends the first deep research turn on the new session's chat after that session commits", async () => {
    const props = await viewProps([]);
    const created: ChatThread = { ...props.threads[0]!, id: "session-deep-clock", home: false, messages: [] };
    const draftChat = { id: "draft-chat" } as Chat<LoupistUIMessage>;
    const sessionChat = { id: "session-chat" } as Chat<LoupistUIMessage>;
    function Harness() {
      const [threads, setThreads] = useState<ChatThread[]>([]);
      const [activeThreadId, setActiveThreadId] = useState("__empty-chat__");
      const [chips, setChips] = useState<ComposerChip[]>([]);
      const onCreateThread = vi.fn(async () => {
        // React commits the new session before the awaited send resumes.
        flushSync(() => {
          setThreads([created]);
          setActiveThreadId(created.id);
        });
        return created;
      });
      return <TooltipProvider><ChatView
        {...props}
        chat={activeThreadId === created.id ? sessionChat : draftChat}
        threads={threads}
        setThreads={setThreads}
        activeThreadId={activeThreadId}
        setActiveThreadId={setActiveThreadId}
        onCreateThread={onCreateThread}
        draft={{ prompt: "", pins: [], files: [], chips }}
        onChipsChange={setChips}
      /></TooltipProvider>;
    }
    render(<Harness />);
    await addFromPlusMenu();
    await user().type(composer(), "Lamppost capacity: which periods can we compare?{Enter}");
    await waitFor(() => expect(actions.submit).toHaveBeenCalledOnce());
    expect(actions.submit.mock.calls[0]![0]).toBe("session-deep-clock");
    expect(actions.boundChat?.id).toBe("session-chat");
    expect(submitted()).toEqual({
      text: "$deep-research\n\nLamppost capacity: which periods can we compare?",
      deepResearch: { kind: "request", request: { minutes: 30 } },
    });
  });

  it("preserves newer Bot draft text and chips typed while Bot-to-Research promotion awaits settings resolution", async () => {
    const props = await viewProps([]);
    const botThread: ChatThread = { ...props.threads[0]!, id: "home-loupist-quality", home: true };
    const created: ChatThread = { ...props.threads[0]!, id: "session-deep-delayed", home: false, messages: [] };
    let resolveSettings!: (value: { model_profile_id: string; thinking_level: string; run_options: Record<string, string> }) => void;
    const onResolveModelSelection = vi.fn(() => new Promise<{ model_profile_id: string; thinking_level: string; run_options: Record<string, string> }>((resolve) => {
      resolveSettings = resolve;
    }));
    const botDraft = { prompt: "", pins: [], files: [], chips: [] as ComposerChip[] };
    const sessionDraft = { prompt: "", pins: [], files: [], chips: [] as ComposerChip[] };
    function Harness() {
      const [threads, setThreads] = useState<ChatThread[]>([botThread]);
      const [activeThreadId, setActiveThreadId] = useState<string>(botThread.id);
      const [, redraw] = useState(0);
      const activeDraft = activeThreadId === botThread.id ? botDraft : sessionDraft;
      const onCreateThread = vi.fn(async () => {
        setThreads((prev) => [created, ...prev]);
        setActiveThreadId(created.id);
        return created;
      });
      return <TooltipProvider>
        <button type="button" onClick={() => setActiveThreadId(botThread.id)}>Return to Bot</button>
        <ChatView
          {...props}
          threads={threads}
          setThreads={setThreads}
          activeThreadId={activeThreadId}
          setActiveThreadId={setActiveThreadId}
          onCreateThread={onCreateThread}
          onResolveModelSelection={onResolveModelSelection}
          draft={activeDraft}
          initialPrompt={activeDraft.prompt}
          onDraftChange={(next) => { activeDraft.prompt = next; redraw((v) => v + 1); }}
          onChipsChange={(next) => { activeDraft.chips = next; redraw((v) => v + 1); }}
        />
      </TooltipProvider>;
    }
    render(<Harness />);
    await addFromPlusMenu();
    await user().type(composer(), "Investigate Nordic shipping{Enter}");
    await waitFor(() => expect(onResolveModelSelection).toHaveBeenCalledOnce());
    // User keeps typing into Bot's composer while settings resolution is still pending.
    await user().type(composer(), "\nFollow up on Baltic rates");
    expect(botDraft.prompt).toBe("Investigate Nordic shipping\nFollow up on Baltic rates");

    await act(async () => {
      resolveSettings({ model_profile_id: "model-test", thinking_level: "low", run_options: {} });
    });
    await waitFor(() => expect(actions.submit).toHaveBeenCalledOnce());
    expect(actions.submit.mock.calls[0]![0]).toBe("session-deep-delayed");
    expect(submitted()).toEqual({ text: "$deep-research\n\nInvestigate Nordic shipping", deepResearch: { kind: "request", request: { minutes: 30 } } });
    // Returning to Bot keeps the text typed while promotion was pending, while consuming the submitted text and chip.
    expect(botDraft.prompt).toBe("Follow up on Baltic rates");
    expect(botDraft.chips).toEqual([]);
    await user().click(screen.getByRole("button", { name: "Return to Bot" }));
    expect(composer()).toHaveValue("Follow up on Baltic rates");
  });

  it("freezes Bot prompt and chips before awaiting delayed attachment reads so intervening edits and chips survive promotion", async () => {
    const props = await viewProps([]);
    const botThread: ChatThread = { ...props.threads[0]!, id: "home-loupist-quality", home: true };
    const created: ChatThread = { ...props.threads[0]!, id: "session-deep-attach", home: false, messages: [] };
    const held: Array<() => void> = [];
    const originalRead = FileReader.prototype.readAsDataURL;
    const readSpy = vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(function (this: FileReader, blob: Blob) {
      held.push(() => originalRead.call(this, blob));
    });
    const botDraft = { prompt: "", pins: [], files: [], chips: [] as ComposerChip[] };
    const sessionDraft = { prompt: "", pins: [], files: [], chips: [] as ComposerChip[] };
    function Harness() {
      const [threads, setThreads] = useState<ChatThread[]>([botThread]);
      const [activeThreadId, setActiveThreadId] = useState<string>(botThread.id);
      const [, redraw] = useState(0);
      const activeDraft = activeThreadId === botThread.id ? botDraft : sessionDraft;
      const onCreateThread = vi.fn(async () => {
        setThreads((prev) => [created, ...prev]);
        setActiveThreadId(created.id);
        return created;
      });
      return <TooltipProvider>
        <button type="button" onClick={() => setActiveThreadId(botThread.id)}>Return to Bot</button>
        <ChatView
          {...props}
          threads={threads}
          setThreads={setThreads}
          activeThreadId={activeThreadId}
          setActiveThreadId={setActiveThreadId}
          onCreateThread={onCreateThread}
          draft={activeDraft}
          initialPrompt={activeDraft.prompt}
          onDraftChange={(next) => { activeDraft.prompt = next; redraw((v) => v + 1); }}
          onChipsChange={(next) => { activeDraft.chips = next; redraw((v) => v + 1); }}
        />
      </TooltipProvider>;
    }
    try {
      render(<Harness />);
      await addFromPlusMenu();
      await user().type(composer(), "Investigate Nordic shipping");
      await user().upload(screen.getByLabelText("Upload files"), new File(["notes"], "notes.txt", { type: "text/plain" }));
      await user().type(composer(), "{Enter}");
      expect(actions.submit).not.toHaveBeenCalled();

      // While attachment reading is still pending, user types additional text and adds another Skill chip.
      await user().type(composer(), "\nCheck Q4 valuation /world");
      const worldOption = await screen.findByRole("option", { name: "World" });
      await user().click(worldOption);

      await act(async () => { for (const finish of held.splice(0)) finish(); });
      await waitFor(() => expect(actions.submit).toHaveBeenCalledOnce());
      expect(actions.submit.mock.calls[0]![0]).toBe("session-deep-attach");
      // The promoted Research request uses ONLY the frozen text and Deep Research chip from submission time.
      expect(submitted()).toEqual({ text: "$deep-research\n\nInvestigate Nordic shipping", deepResearch: { kind: "request", request: { minutes: 30 } } });
      expect(actions.submit.mock.calls[0]![6]).toEqual([expect.objectContaining({ filename: "notes.txt" })]);
      // The text and World chip added during attachment reading survive intact on Bot's draft.
      expect(botDraft.prompt.trim()).toBe("Check Q4 valuation");
      expect(botDraft.chips).toEqual([expect.objectContaining({ id: "world", kind: "skill" })]);
      await user().click(screen.getByRole("button", { name: "Return to Bot" }));
      expect(composer()).toHaveValue(botDraft.prompt);
      expect(screen.getByRole("button", { name: "Remove World" })).toBeVisible();
    } finally {
      readSpy.mockRestore();
    }
  });

  it("keeps the frozen Bot submission snapshot isolated when an interleaved retry send fires during delayed attachment reads", async () => {
    const props = await viewProps([]);
    const failedPrompt: ChatMessage = {
      id: "failed-q-1",
      role: "user",
      status: "complete",
      content: "Check morning margins",
      created_at: "2026-03-02T08:00:00Z",
    };
    const failedReply: ChatMessage = {
      id: "failed-a-1",
      role: "assistant",
      status: "error",
      failure_kind: "provider_error",
      content: "",
      created_at: "2026-03-02T08:00:05Z",
    };
    const botThread: ChatThread = { ...props.threads[0]!, id: "home-loupist-quality", home: true, messages: [failedPrompt, failedReply] };
    const created: ChatThread = { ...props.threads[0]!, id: "session-deep-interleaved", home: false, messages: [] };
    const held: Array<() => void> = [];
    const originalRead = FileReader.prototype.readAsDataURL;
    const readSpy = vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(function (this: FileReader, blob: Blob) {
      held.push(() => originalRead.call(this, blob));
    });
    const botDraft = { prompt: "", pins: [], files: [], chips: [] as ComposerChip[] };
    const sessionDraft = { prompt: "", pins: [], files: [], chips: [] as ComposerChip[] };
    function Harness() {
      const [threads, setThreads] = useState<ChatThread[]>([botThread]);
      const [activeThreadId, setActiveThreadId] = useState<string>(botThread.id);
      const [, redraw] = useState(0);
      const activeDraft = activeThreadId === botThread.id ? botDraft : sessionDraft;
      const onCreateThread = vi.fn(async () => {
        setThreads((prev) => [created, ...prev]);
        setActiveThreadId(created.id);
        return created;
      });
      return <OpenProvider open={vi.fn(async () => {})}><TooltipProvider>
        <button type="button" onClick={() => setActiveThreadId(botThread.id)}>Return to Bot</button>
        <ChatView
          {...props}
          threads={threads}
          setThreads={setThreads}
          activeThreadId={activeThreadId}
          setActiveThreadId={setActiveThreadId}
          onCreateThread={onCreateThread}
          draft={activeDraft}
          initialPrompt={activeDraft.prompt}
          onDraftChange={(next) => { activeDraft.prompt = next; redraw((v) => v + 1); }}
          onChipsChange={(next) => { activeDraft.chips = next; redraw((v) => v + 1); }}
        />
      </TooltipProvider></OpenProvider>;
    }
    try {
      render(<Harness />);
      await addFromPlusMenu();
      await user().type(composer(), "Investigate Nordic shipping");
      await user().upload(screen.getByLabelText("Upload files"), new File(["notes"], "notes.txt", { type: "text/plain" }));
      await user().type(composer(), "{Enter}");
      expect(actions.submit).not.toHaveBeenCalled();

      // Interleaved preserveDraft retry send fires on Bot while the attachment read is still pending.
      actions.retryLast.mockResolvedValueOnce({ prompt: "Check morning margins", files: [], replaceLastExchange: true });
      await user().click(await screen.findByRole("button", { name: "Try again" }));
      await waitFor(() => expect(actions.submit).toHaveBeenCalledTimes(1));
      expect(actions.submit.mock.calls[0]![0]).toBe(botThread.id);

      // User also types new text and adds a new Skill chip to Bot while the file read is still pending.
      await user().type(composer(), "\nFollow up after retry /world");
      await user().click(await screen.findByRole("option", { name: "World" }));

      // Finish the delayed attachment read: the original Deep Research submission must keep its own frozen snapshot.
      await act(async () => { for (const finish of held.splice(0)) finish(); });
      await waitFor(() => expect(actions.submit).toHaveBeenCalledTimes(2));
      expect(actions.submit.mock.calls[1]![0]).toBe("session-deep-interleaved");
      expect(submitted(1)).toEqual({
        text: "$deep-research\n\nInvestigate Nordic shipping",
        deepResearch: { kind: "request", request: { minutes: 30 } },
      });
      // The interleaved retry send did NOT steal the snapshot: newly added Bot text and World chip survive.
      expect(botDraft.prompt.trim()).toBe("Follow up after retry");
      expect(botDraft.chips).toEqual([expect.objectContaining({ id: "world", kind: "skill" })]);
      await user().click(screen.getByRole("button", { name: "Return to Bot" }));
      expect(composer()).toHaveValue(botDraft.prompt);
      expect(screen.getByRole("button", { name: "Remove World" })).toBeVisible();
    } finally {
      readSpy.mockRestore();
    }
  });

  it("queues a deep research message sent while a reply runs, rather than guiding that reply", async () => {
    const props = await viewProps([question, reply({ status: "streaming", content: "" })]);
    renderView(props);
    await addFromPlusMenu();
    await user().type(composer(), "Next: Nordlys{Enter}");
    expect(actions.steer).not.toHaveBeenCalled();
    expect(actions.submit).not.toHaveBeenCalled();
    expect(screen.getAllByText("Next: Nordlys", { exact: false }).length).toBeGreaterThan(0);
  });

  it("hides the OFF-state pill on turn 2+ of a populated Research session, enables via + menu, sends on the existing thread, and returns to OFF after removal", async () => {
    const earlierQuestion: ChatMessage = { id: "q0", role: "user", status: "complete", content: "Summarize Q3 revenue.", created_at: "2026-03-02T08:00:00Z" };
    const earlierReply: ChatMessage = { id: "r0", role: "assistant", status: "complete", content: "Revenue grew 11%.", created_at: "2026-03-02T08:01:00Z" };
    renderView(await viewProps([earlierQuestion, earlierReply]));
    await waitFor(() => expect(composer()).toBeVisible());
    expect(screen.queryByRole("button", { name: "Deep research" })).toBeNull();

    await addFromPlusMenu();
    await user().click(screen.getByRole("button", { name: "Deep research · up to 30 min · Time limit" }));
    await user().click(await screen.findByRole("menuitemradio", { name: "Up to 60 min" }));
    await user().type(composer(), "Deep dive into margin drivers{Enter}");
    await waitFor(() => expect(actions.submit).toHaveBeenCalledOnce());
    expect(actions.submit.mock.calls[0]![0]).toBe("chat");
    expect(submitted(0)).toEqual({
      text: "$deep-research\n\nDeep dive into margin drivers",
      deepResearch: { kind: "request", request: { minutes: 60 } },
    });

    // After send cleanup, the active chip clears without leaving an OFF launcher; toggling and removing sends an ordinary prompt.
    await waitFor(() => expect(screen.queryByRole("group", { name: "Deep research" })).toBeNull());
    await addFromPlusMenu();
    await user().click(screen.getByRole("button", { name: "Remove deep research" }));
    expect(screen.queryByRole("group", { name: "Deep research" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Deep research" })).toBeNull();
    await user().type(composer(), "Quick follow-up{Enter}");
    await waitFor(() => expect(actions.submit).toHaveBeenCalledTimes(2));
    expect(actions.submit.mock.calls[1]![0]).toBe("chat");
    expect(submitted(1)).toEqual({ text: "Quick follow-up", deepResearch: undefined });
  });

  it("promotes Deep research sent from a running Bot into a new Research session rather than queuing on Bot", async () => {
    const props = await viewProps([question, reply({ status: "streaming", content: "" })]);
    const botThread: ChatThread = { ...props.threads[0]!, id: "home-loupist-quality", home: true };
    const created: ChatThread = { ...props.threads[0]!, id: "session-deep-running-bot", home: false, messages: [] };
    function Harness() {
      const [threads, setThreads] = useState<ChatThread[]>([botThread]);
      const [activeThreadId, setActiveThreadId] = useState<string>(botThread.id);
      const [chips, setChips] = useState<ComposerChip[]>([]);
      const onCreateThread = vi.fn(async () => {
        setThreads((prev) => [created, ...prev]);
        setActiveThreadId(created.id);
        return created;
      });
      return <TooltipProvider><ChatView
        {...props}
        threads={threads}
        setThreads={setThreads}
        activeThreadId={activeThreadId}
        setActiveThreadId={setActiveThreadId}
        onCreateThread={onCreateThread}
        draft={{ prompt: "", pins: [], files: [], chips }}
        onChipsChange={setChips}
      /></TooltipProvider>;
    }
    render(<Harness />);
    expect(screen.queryByRole("button", { name: "Deep research" })).toBeNull();
    await addFromPlusMenu();
    await user().type(composer(), "Promote from busy Bot{Enter}");
    await waitFor(() => expect(actions.submit).toHaveBeenCalledOnce());
    expect(actions.submit.mock.calls[0]![0]).toBe("session-deep-running-bot");
    expect(submitted(0)).toEqual({
      text: "$deep-research\n\nPromote from busy Bot",
      deepResearch: { kind: "request", request: { minutes: 30 } },
    });
  });

  it("hides the Deep research launcher while activeThread is temporarily unresolved", async () => {
    const props = await viewProps([]);
    renderView({ ...props, activeThreadId: "missing-thread-id" });
    await waitFor(() => expect(composer()).toBeVisible());
    expect(screen.queryByRole("button", { name: "Deep research" })).toBeNull();
  });

  it("keeps first-line indented $deep-research ordinary on both Research and idle Bot without promoting Bot", async () => {
    // Research session stays ordinary.
    const researchView = renderView(await viewProps([]));
    await waitFor(() => expect(composer()).toBeVisible());
    await user().click(composer());
    await user().paste("    $deep-research compare");
    expect(screen.queryByRole("group", { name: "Deep research" })).toBeNull();
    await user().keyboard("{Enter}");
    await waitFor(() => expect(actions.submit).toHaveBeenCalledOnce());
    expect(actions.submit.mock.calls[0]![0]).toBe("chat");
    expect(submitted(0)).toEqual({ text: "```\n$deep-research compare\n```", deepResearch: undefined });
    researchView.unmount();

    // Idle Bot stays on Bot (durable botSubmit, no promotion to a new Research session).
    actions.submit.mockClear();
    const props = await viewProps([]);
    const botSubmit = vi.spyOn(props.bridge, "botSubmit");
    const botThread: ChatThread = { ...props.threads[0]!, id: "home-loupist-quality", home: true, messages: [] };
    const onCreateThread = vi.fn();
    renderView({ ...props, threads: [botThread], activeThreadId: botThread.id, onCreateThread });
    await user().click(composer());
    await user().paste("\t$deep-research compare");
    await user().keyboard("{Enter}");
    await waitFor(() => expect(botSubmit).toHaveBeenCalledOnce());
    expect(onCreateThread).not.toHaveBeenCalled();
    expect(actions.submit).not.toHaveBeenCalled();
    expect(botSubmit.mock.calls[0]![0]).toMatchObject({
      loupist_id: "loupist-quality",
      draft: { prompt: "```\n$deep-research compare\n```" },
    });
    expect(botSubmit.mock.calls[0]![0].draft.deepResearch).toBeUndefined();
  });

  it("keeps leading U+FEFF and U+0085+indented examples ordinary on Bot without promoting", async () => {
    const props = await viewProps([]);
    const botSubmit = vi.spyOn(props.bridge, "botSubmit");
    const botThread: ChatThread = { ...props.threads[0]!, id: "home-loupist-quality", home: true, messages: [] };
    const onCreateThread = vi.fn();
    renderView({ ...props, threads: [botThread], activeThreadId: botThread.id, onCreateThread });

    await user().click(composer());
    await user().paste("\uFEFF$deep-research compare");
    await user().keyboard("{Enter}");
    await waitFor(() => expect(botSubmit).toHaveBeenCalledTimes(1));
    expect(onCreateThread).not.toHaveBeenCalled();
    expect(actions.submit).not.toHaveBeenCalled();
    expect(botSubmit.mock.calls[0]![0]).toMatchObject({
      loupist_id: "loupist-quality",
      draft: { prompt: "\uFEFF$deep-research compare" },
    });
    expect(botSubmit.mock.calls[0]![0].draft.deepResearch).toBeUndefined();

    await user().click(composer());
    await user().paste("\u0085\n    $deep-research compare");
    await user().keyboard("{Enter}");
    await waitFor(() => expect(botSubmit).toHaveBeenCalledTimes(2));
    expect(onCreateThread).not.toHaveBeenCalled();
    expect(actions.submit).not.toHaveBeenCalled();
    expect(botSubmit.mock.calls[1]![0]).toMatchObject({
      loupist_id: "loupist-quality",
      draft: { prompt: "```\n$deep-research compare\n```" },
    });
    expect(botSubmit.mock.calls[1]![0].draft.deepResearch).toBeUndefined();
  });

  it("keeps a curly-quoted source title example ordinary on Bot without promoting", async () => {
    const props = await viewProps([]);
    const botSubmit = vi.spyOn(props.bridge, "botSubmit");
    const botThread: ChatThread = { ...props.threads[0]!, id: "home-loupist-quality", home: true, messages: [] };
    const pin = { kind: "source" as const, loupistId: "loupist-quality", recordId: "src-f", revisionId: "rev-1", objectId: "obj-f", label: 'Forecast 12"' };
    const initial = 'Please explain “Use ⟦Forecast 12"⟧ $deep-research example”';
    const start = initial.indexOf('⟦Forecast 12"⟧');
    const botDraft = {
      prompt: initial,
      pins: [pin],
      files: [],
      chips: [] as ComposerChip[],
      inlineReferences: [{ key: `pin:${knowledgePinKey(pin)}`, kind: "source", text: '⟦Forecast 12"⟧', start, end: start + '⟦Forecast 12"⟧'.length }],
    };
    const onCreateThread = vi.fn();
    function Harness() {
      const [, redraw] = useState(0);
      return <TooltipProvider><ChatView
        {...props}
        threads={[botThread]}
        activeThreadId={botThread.id}
        onCreateThread={onCreateThread}
        knowledgePins={botDraft.pins}
        draft={botDraft}
        initialPrompt={botDraft.prompt}
        onDraftChange={(next) => { botDraft.prompt = next; redraw((v) => v + 1); }}
        onChipsChange={(next) => { botDraft.chips = next; redraw((v) => v + 1); }}
      /></TooltipProvider>;
    }
    render(<Harness />);
    await waitFor(() => expect(composer()).toHaveValue(initial));
    await user().click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(botSubmit).toHaveBeenCalledOnce());
    expect(onCreateThread).not.toHaveBeenCalled();
    expect(actions.submit).not.toHaveBeenCalled();
    expect(botSubmit.mock.calls[0]![0]).toMatchObject({
      loupist_id: "loupist-quality",
      draft: { prompt: 'Please explain “Use Forecast 12" $deep-research example”' },
    });
    expect(botSubmit.mock.calls[0]![0].draft.deepResearch).toBeUndefined();
  });

  it("promotes Bot when a source title with an unmatched double quote precedes a deliberate $deep-research mention", async () => {
    const props = await viewProps([]);
    const botThread: ChatThread = { ...props.threads[0]!, id: "home-loupist-quality", home: true, messages: [] };
    const created: ChatThread = { ...props.threads[0]!, id: "session-deep-forecast", home: false, messages: [] };
    const pin = { kind: "source" as const, loupistId: "loupist-quality", recordId: "src-f", revisionId: "rev-1", objectId: "obj-f", label: 'Forecast 12"' };
    const botDraft = { prompt: "", pins: [pin], files: [], chips: [] as ComposerChip[] };
    const sessionDraft = { prompt: "", pins: [], files: [], chips: [] as ComposerChip[] };
    function Harness() {
      const [threads, setThreads] = useState<ChatThread[]>([botThread]);
      const [activeThreadId, setActiveThreadId] = useState<string>(botThread.id);
      const [, redraw] = useState(0);
      const activeDraft = activeThreadId === botThread.id ? botDraft : sessionDraft;
      const onCreateThread = vi.fn(async () => {
        setThreads((prev) => [created, ...prev]);
        setActiveThreadId(created.id);
        return created;
      });
      return <TooltipProvider><ChatView
        {...props}
        threads={threads}
        setThreads={setThreads}
        activeThreadId={activeThreadId}
        setActiveThreadId={setActiveThreadId}
        onCreateThread={onCreateThread}
        knowledgePins={activeDraft.pins}
        draft={activeDraft}
        initialPrompt={activeDraft.prompt}
        onDraftChange={(next) => { activeDraft.prompt = next; redraw((v) => v + 1); }}
        onChipsChange={(next) => { activeDraft.chips = next; redraw((v) => v + 1); }}
      /></TooltipProvider>;
    }
    render(<Harness />);
    await waitFor(() => expect(composer()).toHaveValue('⟦Forecast 12"⟧ '));
    await user().type(composer(), "$deep-research compare{Enter}");
    await waitFor(() => expect(actions.submit).toHaveBeenCalledOnce());
    expect(actions.submit.mock.calls[0]![0]).toBe("session-deep-forecast");
    expect(submitted(0)).toEqual({
      text: '“Forecast 12"” $deep-research compare',
      deepResearch: { kind: "request", request: { minutes: 30 } },
    });
  });
});

describe("the session header while such a reply runs", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] }); vi.setSystemTime(new Date("2026-03-02T09:12:04Z")); });
  afterEach(() => { vi.useRealTimers(); });

  it("shows the clock from the stream's turn budget, the current step, live plan link and Stop", async () => {
    const running = reply({
      status: "streaming",
      content: "",
      turn_budget: { startedAtMs: Date.parse("2026-03-02T09:00:00Z"), limitMs: 30 * MINUTE },
      progress: {
        startedAtMs: 1,
        finishedAtMs: null,
        activePlanPath: "outputs/nordlys/plan.md",
        items: [{
          kind: "tool",
          id: "read",
          toolName: "read",
          category: "files",
          operation: "read",
          action: "Read the 2025 annual report",
          target: "annual.md",
          href: null,
          status: "running",
          startedAtMs: 2,
          finishedAtMs: null,
        }, {
          kind: "tool", id: "read-b", toolName: "read", category: "files", operation: "read",
          action: "Read B", target: "completed.md", href: null, status: "succeeded",
          startedAtMs: 3, finishedAtMs: 4,
        }],
      },
    });
    renderView(await viewProps([question, running]));
    const header = screen.getByRole("region", { name: "Deep research" });
    expect(within(header).getByRole("timer")).toHaveTextContent("12:04 of 30 min");
    act(() => { vi.advanceTimersByTime(MINUTE); });
    expect(within(header).getByRole("timer")).toHaveTextContent("13:04 of 30 min");
    expect(header.querySelector(".deep-research-header-step")).toHaveTextContent("annual.md");
    expect(within(header).getByRole("button", { name: "Open the plan" })).toBeVisible();
    expect(screen.getByTestId("turn-live")).toHaveTextContent("Reading a file");
    within(header).getByRole("button", { name: "Stop" }).click();
    expect(actions.abort).toHaveBeenCalledOnce();
  });

  it("jumps focus from the header waiting button directly to the waiting question card", async () => {
    const liveQuestion = {
      requestId: "q-live",
      question: "Which fiscal year should be the baseline?",
      options: [{ label: "FY2025" }, { label: "FY2024" }],
      state: "waiting" as const,
      requestedAtMs: Date.parse("2026-03-02T09:12:00Z"),
    };
    const running = reply({
      status: "streaming",
      content: "",
      turn_budget: {
        startedAtMs: Date.parse("2026-03-02T09:00:00Z"),
        limitMs: 30 * MINUTE,
        pausedAtMs: Date.parse("2026-03-02T09:12:00Z"),
      },
      progress: {
        startedAtMs: 1,
        finishedAtMs: null,
        activePlanPath: "outputs/nordlys/plan.md",
        questions: [liveQuestion],
        items: [],
      },
    });
    const props = await viewProps([question, running]);
    const host = attentionTransport([requestRow(props.loupist.id, "chat", "r", liveQuestion)]);
    Object.assign(props.bridge, host.transport);
    renderView(props);
    const header = screen.getByRole("region", { name: "Deep research" });
    expect(within(header).getByRole("timer")).toHaveTextContent("Paused · 12:00 of 30 min");
    const card = await screen.findByRole("region", { name: "Question: Which fiscal year should be the baseline?" });
    const waitButton = within(header).getByRole("button", { name: "Waiting for your answer" });
    await user().click(waitButton);
    expect(card).toHaveFocus();
  });

  it("is absent for an ordinary reply in progress", async () => {
    renderView(await viewProps([question, reply({ status: "streaming", content: "" })]));
    expect(document.querySelector("[data-deep-research-header]")).toBeNull();
  });
});

describe("after the turn", () => {
  it.each(["limit", "stopped", "failed"] as const)("Continue after %s asks the host to continue, with nothing composed here", async (outcome) => {
    renderView(await viewProps([question, reply({ status: outcome === "failed" ? "error" : "aborted", deep: { limitMs: 15 * MINUTE, outcome } })]));
    await user().click(screen.getByRole("button", { name: "Continue up to 15 more minutes" }));
    await waitFor(() => expect(actions.submit).toHaveBeenCalledOnce());
    const args = actions.submit.mock.calls[0]!;
    expect({ files: args[6], pins: args[7], artifact: args[8], asOf: args[9], deepResearch: args[10] })
      .toEqual({ files: [], pins: [], artifact: undefined, asOf: undefined, deepResearch: { kind: "continue" } });
    expect(args[1]).toBe("$deep-research Continue this deep research from its plan file: keep the finished steps, go on from the first unfinished one, and read again what the report will cite.");
  });

  it("offers Continue only on the session's last reply", async () => {
    renderView(await viewProps([question, reply({ id: "r1", status: "aborted", deep: { limitMs: 15 * MINUTE, outcome: "stopped" } }),
      { ...question, id: "q2", content: "Thanks" }, reply({ id: "r2" })]));
    expect(screen.getByText("Deep research was stopped.")).toBeVisible();
    expect(screen.queryByRole("button", { name: /Continue up to/u })).toBeNull();
  });

  it("Continue stays visible, disabled, with its reason without an AI account", async () => {
    renderView(await viewProps([question, reply({ status: "aborted", deep: { limitMs: 30 * MINUTE, outcome: "limit" } })], { noAccount: true }));
    const button = screen.getByRole("button", { name: "Continue up to 30 more minutes" });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription("Connect an AI account to use deep research.");
  });

  it("offers nothing while a reply runs", async () => {
    renderView(await viewProps([question, reply({ id: "r1", status: "aborted", deep: { limitMs: 15 * MINUTE, outcome: "limit" } }),
      { ...question, id: "q2" }, reply({ id: "r2", status: "streaming", content: "" })]), { block: null, ask: vi.fn() });
    expect(screen.queryByRole("button", { name: /Continue up to/u })).toBeNull();
    expect(screen.queryByRole("button", { name: "Keep learning about this" })).toBeNull();
  });

  it("renders a reply without deep as today", async () => {
    renderView(await viewProps([question, reply({})]), { block: null, ask: vi.fn() });
    expect(screen.queryByRole("region", { name: "Deep research" })).toBeNull();
    expect(document.querySelector("[data-deep-research-after]")).toBeNull();
  });

  it("Keep learning about this asks Bot with the lead, the question and the report's title", async () => {
    const ask = vi.fn();
    const report = { artifact_id: "artifact-andes", revision: 1, kind: "markdown" as const, title: "Mercado Andino: margins against peers", digest: "d" };
    renderView(await viewProps([question, reply({ deep: { limitMs: 30 * MINUTE, outcome: "finished" }, artifact_refs: [report] })]), { block: null, ask });
    await user().click(screen.getByRole("button", { name: "Keep learning about this" }));
    expect(ask).toHaveBeenCalledExactlyOnceWith([
      "Propose a learning program that keeps this deep research current: follow what is new on the question it researched, and tell me when something changes the report's conclusion.", "", "The question I asked:", QUESTION, "", "The report it ended with: Mercado Andino: margins against peers",
    ].join("\n"));
  });

  it("Keep learning about this stays, disabled, with Bot's reason while Memory saving is off", async () => {
    renderView(await viewProps([question, reply({ deep: { limitMs: 30 * MINUTE, outcome: "finished" } })]), { block: "memoryOff", ask: vi.fn() });
    expect(screen.getByRole("button", { name: "Keep learning about this" })).toBeDisabled();
  });
});

describe("the wire", () => {
  const body = { loupist_id: "loupist-a", thread_id: "chat-a", privateChat: false, model_profile_id: "model-a", thinking_level: "medium", run_options: { verbosity: "low" } };
  const request = (text: string) => ({ trigger: "submit-message" as const, chatId: "chat-a", messageId: undefined, abortSignal: undefined,
    messages: [{ id: "user-1", role: "user" as const, parts: [{ type: "text" as const, text }] }] });
  const run = (sent: (args: ChatSendRequest | ChatDeepResearchContinueRequest) => void) => async (args: ChatSendRequest | ChatDeepResearchContinueRequest, emit: (event: ChatStreamEvent) => void) => {
    sent(args);
    emit({ type: "started", run_id: args.run_id });
    emit({ type: "turn_budget", run_id: args.run_id, budget: { startedAtMs: 1_000, limitMs: 15 * MINUTE } });
    emit({ type: "delta", run_id: args.run_id, text: "Plan written." });
    emit({ type: "completed", run_id: args.run_id, message_id: "m", final_text: "Plan written.", created_at: "2026-03-02T09:00:00Z", ...completedRun } as ChatStreamEvent);
    return { run_id: args.run_id };
  };
  const last = async (stream: ReadableStream<never>) => {
    let message: ChatMessage | undefined;
    for await (const ui of readUIMessageStream<LoupistUIMessage>({ stream })) message = fromLoupistUIMessage(ui);
    return message;
  };

  it("sends the chip's limit in `deepResearch` and gives the running reply its turn budget", async () => {
    const sent: unknown[] = [];
    const chatSend = vi.fn(run((args) => sent.push(args)));
    const transport = new TauriChatTransport({ chatSend, chatAbort: vi.fn() } as unknown as LoupistBridge);
    const stream = await transport.sendMessages({ ...request("$deep-research Nordlys"), body: { ...body, deepResearch: { minutes: 15 } } });
    const message = await last(stream as ReadableStream<never>);
    expect(sent[0]).toMatchObject({ prompt: "$deep-research Nordlys", deepResearch: { minutes: 15 } });
    expect(message?.turn_budget).toEqual({ startedAtMs: 1_000, limitMs: 15 * MINUTE });
  });

  it("resumes the header from the host sample across system clock corrections", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setInterval", "clearInterval"] });
    try {
      const chatSend = async (args: ChatSendRequest, emit: (event: ChatStreamEvent) => void) => {
        emit({ type: "started", run_id: args.run_id });
        const transition = (elapsedMs: number, pausedAtMs: number | null, pausedMs: number) =>
          emit({ type: "turn_budget", run_id: args.run_id, budget: { startedAtMs: 1_000, limitMs: 15 * MINUTE, elapsedMs, pausedAtMs, pausedMs } });
        transition(0, null, 0);
        transition(60_000, 61_000, 0);
        transition(60_000, null, 30_000);
        emit({ type: "completed", run_id: args.run_id, message_id: "m", final_text: "", created_at: "2026-03-02T09:00:00Z", ...completedRun } as ChatStreamEvent);
        return {run_id: args.run_id};
      };
      const transport = new TauriChatTransport({chatSend, chatAbort: vi.fn()} as unknown as LoupistBridge);
      const message = await last(await transport.sendMessages({...request("Research"), body}) as ReadableStream<never>);
      render(<DeepResearchHeader budget={message!.turn_budget!} onStop={vi.fn()} />);
      for (const [correction, expected] of [[3_600_000, "1:05"], [-7_200_000, "1:10"]] as const) {
        vi.setSystemTime(Date.now() + correction);
        act(() => { vi.advanceTimersByTime(5_000); });
        expect(screen.getByRole("timer")).toHaveTextContent(expected);
      }
      expect(screen.getByRole("timer")).toHaveTextContent("1:10 of 15 min");
      expect(screen.getByRole("timer")).not.toHaveTextContent(/paused/i);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends an ordinary request without the field", async () => {
    const sent: ChatSendRequest[] = [];
    const transport = new TauriChatTransport({ chatSend: vi.fn(run((args) => sent.push(args as ChatSendRequest))), chatAbort: vi.fn() } as unknown as LoupistBridge);
    await last(await transport.sendMessages({ ...request("Nordlys"), body }) as ReadableStream<never>);
    expect(sent[0]).not.toHaveProperty("deepResearch");
  });

  it("Continue calls the host's command with only the composer's choices", async () => {
    const sent: unknown[] = [];
    const chatSend = vi.fn();
    const chatDeepResearchContinue = vi.fn(run((args) => sent.push(args)));
    const transport = new TauriChatTransport({ chatSend, chatDeepResearchContinue, chatAbort: vi.fn() } as unknown as LoupistBridge);
    await last(await transport.sendMessages({ ...request("$deep-research Continue this deep research from its plan file: keep the finished steps, go on from the first unfinished one, and read again what the report will cite."),
      body: { ...body, as_of: "2025-12-31", pins: [], deep_research_continue: true } }) as ReadableStream<never>);
    expect(chatSend).not.toHaveBeenCalled();
    expect(sent).toEqual([{ run_id: expect.any(String), loupist_id: "loupist-a", thread_id: "chat-a", use_memory: true, update_memory: true,
      model_profile_id: "model-a", thinking_level: "medium", run_options: { verbosity: "low" } } satisfies ChatDeepResearchContinueRequest]);
  });
});
