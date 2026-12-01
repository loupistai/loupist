import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Chat } from "@ai-sdk/react";
import { useRef, useState } from "react";
import i18n from "@/i18n";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { usePersistedChatDraft } from "../../app/usePersistedChatDraft";
import { useAppSurface } from "../../app/useAppSurface";
import { useChatHandoffs } from "../../app/useChatHandoffs";
import {
  filesWorkspaceTab,
  workFileTab,
  workNoteTab,
  workWorkspaceTab,
  type ChatWorkspaceSession,
  type FilesOpenTarget,
} from "../../chat/workspace";
import { TauriChatTransport, toLoupistUIMessage, type LoupistUIMessage } from "../../chat/ai-sdk";
import { publishWorkspaceFileWrites, resetWorkspaceFileWriteVersionsForTest } from "../../chat/deliveredFiles";
import { answerMarkdown, chatMarkdown, publicMessageText, resolveThreadExportContext } from "../../chat/exportChat";
import { keepNumberParticles } from "../../chat/keepParticles";
import { deriveTurnView, useLastActivity } from "../../chat/turnView";
import { Conversation, ConversationContent, useConversationState } from "../ai-elements/conversation";
import { OpenProvider } from "../navigation/Open";
import { endPrint, printView } from "../print/printView";
import { TooltipProvider } from "../ui/tooltip";
import { ChatWorkingNoteProvider, useChatWorkingNote } from "../workspace/ChatWorkingNoteContext";
import { ChatWorkspacePanel } from "../workspace/ChatWorkspacePanel";
import { WorkspaceFiles } from "../workspace/WorkspaceFiles";
import { WorkspaceSources } from "../workspace/WorkspaceSources";
import { ChatConversation } from "./ChatConversation";
import { ChatExecutionProvider } from "./ChatExecutionContext";
import { resolveDeepPlanPath, isQualifyingPlanPath } from "./deepResearch";
import { LearningProgramCard } from "./LearningProgramCard";
import { ThreadDelivery } from "./ThreadDelivery";
import { TriggerCard } from "./TriggerCard";
import { resolveCanonicalEditMessage, useChatSubmission } from "./useChatSubmission";
import type { ChatDraft } from "../../app/useChatDrafts";
import type { ChatMessage, ChatThread, KnowledgePin, LoupistSummary, ScheduledTask, WorkingNote } from "../../types";

const loupistSummary = {
  id: "loupist-a",
  name: "Quality Compounder",
  avatar: "loupist-01",
  workspace_path: "/tmp/workspace",
  availability: { status: "available" },
  updated_at: "2026-10-01T00:00:00Z",
} as unknown as LoupistSummary;

const readAttachmentStub = async () => "";
const execScope = (bridge: MockLoupistBridge, loupistId: string, surface: "bot" | "session" = "session") => ({
  bridge,
  loupistId,
  threadId: surface === "bot" ? `home-${loupistId}` : "session-1",
  surface,
  theme: "light" as const,
  active: true,
});

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeLearningId(hexSuffix: string): string {
  return `bot-learning-${hexSuffix.padStart(32, "0")}`;
}

async function computeLegacyLearningId(loupistId: string, sourceMessageId: string, request: string): Promise<string> {
  const bytes = new TextEncoder().encode(`${loupistId}\0${sourceMessageId}\0${request}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const short = [...digest.subarray(0, 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `bot-learning-${short}`;
}

describe("Astra review regressions (P0, all 10 P1s, all 11 P2s)", () => {
  afterEach(async () => {
    endPrint();
    resetWorkspaceFileWriteVersionsForTest();
    await i18n.changeLanguage("en");
  });

  // ---------------------------------------------------------------------------
  // P0: Draft persistence Undo / A->B->A / stale rejection / thread switch
  // ---------------------------------------------------------------------------
  it("P0: drains Undo, A->B->A, stale rejection, and mid-write thread switches so host converges to latest desired draft", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const writeLog: Array<{ thread: string; prompt: string }> = [];
    const gates: Array<ReturnType<typeof deferred<void>>> = [];
    const storedByThread = new Map<string, string>();

    vi.spyOn(bridge, "chatDraftRead").mockImplementation(async ({ thread_id }) => {
      const prompt = storedByThread.get(thread_id);
      return prompt !== undefined ? { prompt } : null;
    });
    vi.spyOn(bridge, "chatDraftWrite").mockImplementation(async ({ thread_id }, draft) => {
      writeLog.push({ thread: thread_id, prompt: draft.prompt });
      const gate = gates.shift();
      if (gate) await gate.promise;
      storedByThread.set(thread_id, draft.prompt);
    });

    function Harness({ threadId, prompt }: { threadId: string; prompt: string }) {
      const writes = useRef(Promise.resolve());
      const draft: ChatDraft = { prompt, pins: [], files: [], chips: [] };
      const err = usePersistedChatDraft(
        bridge,
        draft,
        `loupist-a:${threadId}`,
        "loupist-a",
        threadId,
        undefined,
        vi.fn(),
        vi.fn(),
        writes,
      );
      return <div data-testid="draft-err">{err?.kind ?? "ok"}</div>;
    }

    // 1. Save "A", hold clear "", Undo back to "A", release "" -> sequence ["A", "", "A"], host ends with "A".
    const { rerender, unmount } = render(<Harness threadId="t1" prompt="A" />);
    await waitFor(() => expect(storedByThread.get("t1")).toBe("A"));

    const holdEmpty = deferred();
    gates.push(holdEmpty);
    rerender(<Harness threadId="t1" prompt="" />);
    await waitFor(() => expect(writeLog.map((w) => w.prompt)).toEqual(["A", ""]));

    // Undo back to "A" while "" is still in flight.
    rerender(<Harness threadId="t1" prompt="A" />);
    holdEmpty.resolve();
    await waitFor(() => expect(writeLog.map((w) => w.prompt)).toEqual(["A", "", "A"]));
    expect(storedByThread.get("t1")).toBe("A");

    // 2. A -> B (held + rejects stale) -> A: stale rejection must not leave an error and host stays "A".
    const holdFailB = deferred();
    gates.push(holdFailB);
    rerender(<Harness threadId="t1" prompt="B" />);
    await waitFor(() => expect(writeLog.at(-1)?.prompt).toBe("B"));
    rerender(<Harness threadId="t1" prompt="A" />);
    holdFailB.reject(new Error("transient io"));
    await waitFor(() => expect(screen.getByTestId("draft-err")).toHaveTextContent("ok"));
    expect(storedByThread.get("t1")).toBe("A");

    // 3. Switch threads mid-write: t1 writes "A2" (held), then "A3", then switches to t2 -> t1 still drains "A3".
    const holdA2 = deferred();
    gates.push(holdA2);
    rerender(<Harness threadId="t1" prompt="A2" />);
    await waitFor(() => expect(writeLog.at(-1)).toEqual({ thread: "t1", prompt: "A2" }));
    rerender(<Harness threadId="t1" prompt="A3" />);
    rerender(<Harness threadId="t2" prompt="T2" />);
    holdA2.resolve();
    await waitFor(() => expect(storedByThread.get("t1")).toBe("A3"));
    await waitFor(() => expect(storedByThread.get("t2")).toBe("T2"));

    // 4. Cold reopen reads "A3" back from host.
    unmount();
    const reopenedDraft: ChatDraft = { prompt: "", pins: [], files: [], chips: [] };
    const refreshed = vi.fn();
    function ReopenHarness() {
      const writes = useRef(Promise.resolve());
      usePersistedChatDraft(bridge, reopenedDraft, "loupist-a:t1", "loupist-a", "t1", undefined, vi.fn(), refreshed, writes);
      return null;
    }
    render(<ReopenHarness />);
    await waitFor(() => expect(refreshed).toHaveBeenCalled());
    expect(reopenedDraft.prompt).toBe("A3");
  });

  // ---------------------------------------------------------------------------
  // P1 #1: Edit cross-SDK session / Cancel / replace-edit / A->B->A fence
  // ---------------------------------------------------------------------------
  it("P1-1: fences edit send against thread switch (A->B, A->B->A), Cancel, and replace-edit during held model lookup", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const threadA: ChatThread = {
      id: "thread-a", loupist_id: loupistSummary.id, title: "A", updated_at: "2026-10-01T00:00:00Z",
      use_memory: true, update_memory: true,
      messages: [
        { id: "u-a1", role: "user", content: "Original A1", status: "complete", created_at: "2026-10-01T00:00:00Z" },
        { id: "a-a1", role: "assistant", content: "Reply A1", status: "complete", created_at: "2026-10-01T00:00:01Z" },
        { id: "u-a2", role: "user", content: "Original A2", status: "complete", created_at: "2026-10-01T00:00:02Z" },
        { id: "a-a2", role: "assistant", content: "Reply A2", status: "complete", created_at: "2026-10-01T00:00:03Z" },
      ],
    };
    const threadB: ChatThread = {
      id: "thread-b", loupist_id: loupistSummary.id, title: "B", updated_at: "2026-10-01T00:00:00Z",
      use_memory: true, update_memory: true,
      messages: [{ id: "u-b1", role: "user", content: "Original B1", status: "complete", created_at: "2026-10-01T00:00:00Z" }],
    };
    vi.spyOn(bridge, "loupistSelect").mockResolvedValue({
      loupist: loupistSummary, threads: [threadA, threadB],
    });
    const catalog = await bridge.modelCatalogGet();
    const submitA = vi.fn(async () => ({ accepted: true as const, runId: "r-a" }));
    const submitB = vi.fn(async () => ({ accepted: true as const, runId: "r-b" }));
    const chatA = new Chat<LoupistUIMessage>({ transport: new TauriChatTransport(bridge), messages: threadA.messages.map(toLoupistUIMessage) });
    const chatB = new Chat<LoupistUIMessage>({ transport: new TauriChatTransport(bridge), messages: threadB.messages.map(toLoupistUIMessage) });

    let modelGate = deferred<{ model_profile_id: string; thinking_level: string; run_options: Record<string, string> }>();
    const makeProps = (which: "a" | "b"): Parameters<typeof useChatSubmission>[0] => ({
      bridge,
      loupist: loupistSummary,
      threads: [threadA, threadB],
      activeThread: which === "a" ? threadA : threadB,
      activeThreadId: which === "a" ? "thread-a" : "thread-b",
      messages: which === "a" ? threadA.messages : threadB.messages,
      chat: which === "a" ? chatA : chatB,
      isRunning: false,
      memorySaving: false,
      configurationReady: true,
      modelCatalog: catalog,
      modelSelection: { model_profile_id: catalog.models[0]!.id, thinking_level: "medium", run_options: {} },
      hostAuto: false,
      deepSkillEnabled: true,
      knowledgePins: [] as KnowledgePin[],
      submit: which === "a" ? submitA : submitB,
      steer: vi.fn(async () => null),
      commitSteers: vi.fn(),
      retryLast: vi.fn(async () => null),
      replaceThread: vi.fn(),
      onCreateThread: vi.fn(async () => null),
      onModelUsed: vi.fn(),
      onResolveModelSelection: () => modelGate.promise,
      onRunQueued: vi.fn(),
      onOpenLink: vi.fn(),
    } as unknown as Parameters<typeof useChatSubmission>[0]);

    const { result, rerender } = renderHook((props) => useChatSubmission(props), { initialProps: makeProps("a") });

    // Case 1: Switch A -> B while model lookup is pending -> zero submits on A or B.
    modelGate = deferred();
    act(() => result.current.editUser(threadA.messages[0]!, 0));
    let sendPromise!: Promise<boolean>;
    act(() => { sendPromise = result.current.send("Edited A1", []); });
    rerender(makeProps("b"));
    modelGate.resolve({ model_profile_id: catalog.models[0]!.id, thinking_level: "medium", run_options: {} });
    expect(await sendPromise).toBe(false);
    expect(submitA).not.toHaveBeenCalled();
    expect(submitB).not.toHaveBeenCalled();

    // Case 2: Switch A -> B -> A while model lookup is pending -> visitEpoch changed, zero submits.
    rerender(makeProps("a"));
    modelGate = deferred();
    act(() => result.current.editUser(threadA.messages[0]!, 0));
    act(() => { sendPromise = result.current.send("Edited A1 again", []); });
    rerender(makeProps("b"));
    rerender(makeProps("a"));
    modelGate.resolve({ model_profile_id: catalog.models[0]!.id, thinking_level: "medium", run_options: {} });
    expect(await sendPromise).toBe(false);
    expect(submitA).not.toHaveBeenCalled();

    // Case 3: Cancel during model lookup -> zero submits.
    modelGate = deferred();
    act(() => result.current.editUser(threadA.messages[0]!, 0));
    act(() => { sendPromise = result.current.send("Edited then cancelled", []); });
    act(() => result.current.cancelEditing());
    modelGate.resolve({ model_profile_id: catalog.models[0]!.id, thinking_level: "medium", run_options: {} });
    expect(await sendPromise).toBe(false);
    expect(submitA).not.toHaveBeenCalled();

    // Case 4: Replace edit (click Edit on turn 2 while turn 1 lookup is pending) -> first send aborted.
    modelGate = deferred();
    act(() => result.current.editUser(threadA.messages[0]!, 0));
    act(() => { sendPromise = result.current.send("Turn 1 edit", []); });
    act(() => result.current.editUser(threadA.messages[2]!, 2));
    modelGate.resolve({ model_profile_id: catalog.models[0]!.id, thinking_level: "medium", run_options: {} });
    expect(await sendPromise).toBe(false);
    expect(submitA).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // P1 #2: SDK-only user ID right after terminal delivery + identical text + branch change
  // ---------------------------------------------------------------------------
  it("P1-2: resolves canonical SQLite message ID for SDK-only user turn, identical text turns, attachment bytes, and rejects intervening branch switches", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const storedMessages: ChatMessage[] = [
      { id: "sql-u1", role: "user", content: "Analyze AAPL", status: "complete", created_at: "2026-10-01T00:00:00Z" },
      { id: "sql-a1", role: "assistant", content: "First analysis", status: "complete", created_at: "2026-10-01T00:00:01Z" },
      {
        id: "sql-u2", role: "user", content: "Analyze AAPL", status: "complete", created_at: "2026-10-01T00:00:02Z",
        attachments: [{ id: "att-2", filename: "q3.pdf", media_type: "application/pdf", size_bytes: 12 }],
      },
      { id: "sql-a2", role: "assistant", content: "Second analysis", status: "complete", created_at: "2026-10-01T00:00:03Z" },
    ];
    let currentStored = [...storedMessages];
    vi.spyOn(bridge, "loupistSelect").mockImplementation(async () => ({
      loupist: loupistSummary,
      threads: [{
        id: "thread-sdk", loupist_id: loupistSummary.id, title: "AAPL", updated_at: "2026-10-01T00:00:03Z",
        use_memory: true, update_memory: true, messages: currentStored,
      }],
    }));
    const readAtt = vi.spyOn(bridge, "chatAttachmentRead").mockResolvedValue({ data_url: "data:application/pdf;base64,JVBERi0x" });

    // Unreconciled SDK list: turn 2 has local SDK ID `local-sdk-u2` (no native_message_id), while assistant has real `sql-a2`.
    const sdkUiMessages: LoupistUIMessage[] = [
      toLoupistUIMessage(storedMessages[0]!),
      toLoupistUIMessage(storedMessages[1]!),
      {
        id: "local-sdk-u2",
        role: "user",
        parts: [{ type: "text", text: "Analyze AAPL" }],
        metadata: { status: "complete", created_at: "2026-10-01T00:00:02Z" },
      },
      toLoupistUIMessage(storedMessages[3]!),
    ];
    const displayedMessages: ChatMessage[] = [
      storedMessages[0]!,
      storedMessages[1]!,
      { ...storedMessages[2]!, id: "local-sdk-u2" },
      storedMessages[3]!,
    ];

    const catalog = await bridge.modelCatalogGet();
    const submit = vi.fn(async () => ({ accepted: true as const, runId: "r-edit" }));
    const chat = new Chat<LoupistUIMessage>({ transport: new TauriChatTransport(bridge), messages: sdkUiMessages });
    const activeThread: ChatThread = {
      id: "thread-sdk", loupist_id: loupistSummary.id, title: "AAPL", updated_at: "2026-10-01T00:00:03Z",
      use_memory: true, update_memory: true, messages: displayedMessages,
    };

    const { result } = renderHook(() => useChatSubmission({
      bridge, loupist: loupistSummary, threads: [activeThread], activeThread, activeThreadId: activeThread.id,
      messages: displayedMessages, chat, isRunning: false, memorySaving: false, configurationReady: true,
      modelCatalog: catalog, modelSelection: { model_profile_id: catalog.models[0]!.id, thinking_level: "medium", run_options: {} },
      hostAuto: false, deepSkillEnabled: true, knowledgePins: [], submit, steer: vi.fn(async () => null),
      commitSteers: vi.fn(), retryLast: vi.fn(async () => null), replaceThread: vi.fn(),
      onCreateThread: vi.fn(async () => null), onModelUsed: vi.fn(),
    } as unknown as Parameters<typeof useChatSubmission>[0]));

    act(() => result.current.editUser(displayedMessages[2]!, 2));
    await waitFor(() => expect(result.current.editing?.loadingAttachments).toBe(false));
    // Must read attachments via canonical `sql-u2`, NOT `local-sdk-u2` or identical-text `sql-u1`!
    expect(readAtt).toHaveBeenCalledWith(loupistSummary.id, "thread-sdk", "sql-u2", "att-2");
    expect(result.current.editing?.draft.files[0]?.url).toBe("data:application/pdf;base64,JVBERi0x");

    // Simulate intervening branch switch before Send -> must refuse cleanly without calling submit!
    const editSnapshot = result.current.editing!;
    currentStored = [
      storedMessages[0]!,
      storedMessages[1]!,
      { id: "sql-u2-alt", role: "user", content: "Analyze AAPL", status: "complete", created_at: "2026-10-01T00:00:02Z" },
      { id: "sql-a2-alt", role: "assistant", content: "Different branch", status: "complete", created_at: "2026-10-01T00:00:03Z" },
    ];
    expect(resolveCanonicalEditMessage(currentStored, editSnapshot)).toBeNull();
    let ok = true;
    await act(async () => { ok = await result.current.send("Updated AAPL", editSnapshot.draft.files); });
    expect(ok).toBe(false);
    expect(submit).not.toHaveBeenCalled();

    // Restore original branch -> Send resolves `sql-u2` and passes visual ID `local-sdk-u2`.
    currentStored = [...storedMessages];
    await act(async () => { ok = await result.current.send("Updated AAPL", editSnapshot.draft.files); });
    expect(ok).toBe(true);
    expect(submit).toHaveBeenCalledOnce();
    const call = submit.mock.calls[0] as unknown[];
    expect(call[12]).toBe("sql-u2");
    expect(call[13]).toBe("local-sdk-u2");
  });

  // ---------------------------------------------------------------------------
  // P1 #3: Ordinary chart context leak, Bot Deep edit bypass, and run starting during edit
  // ---------------------------------------------------------------------------
  it("P1-3: isolates edits from ordinary chart range/pins/date, prevents Bot Deep promotion on edit, and blocks edit send if a run starts", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const botThread: ChatThread = {
      id: "home-loupist-a", loupist_id: loupistSummary.id, title: "Bot", home: true, updated_at: "2026-10-01T00:00:00Z",
      use_memory: true, update_memory: true,
      messages: [
        { id: "bot-u1", role: "user", content: "Check Nvidia", status: "complete", created_at: "2026-10-01T00:00:00Z", as_of: "2025-12-31" },
        { id: "bot-a1", role: "assistant", content: "Done", status: "complete", created_at: "2026-10-01T00:00:01Z" },
      ],
    };
    vi.spyOn(bridge, "loupistSelect").mockResolvedValue({
      loupist: loupistSummary, threads: [botThread],
    });
    const catalog = await bridge.modelCatalogGet();
    const submit = vi.fn(async () => ({ accepted: true as const, runId: "r-bot-edit" }));
    const onCreateThread = vi.fn(async () => null);
    const onConsumeSelectedArtifact = vi.fn();
    const onConsumeKnowledgePins = vi.fn();
    const ordinaryDraft: ChatDraft = { prompt: "Unrelated ordinary draft", pins: [], files: [], chips: [], asOf: "2026-06-30" };
    const chat = new Chat<LoupistUIMessage>({ transport: new TauriChatTransport(bridge), messages: botThread.messages.map(toLoupistUIMessage) });
    const pin: KnowledgePin = { kind: "world_node", loupistId: loupistSummary.id, objectId: "ent-1", label: "Apple" };

    const makeProps = (isRunning: boolean): Parameters<typeof useChatSubmission>[0] => ({
      bridge, loupist: loupistSummary, threads: [botThread], activeThread: botThread, activeThreadId: botThread.id,
      messages: botThread.messages, chat, isRunning, memorySaving: false, configurationReady: true,
      modelCatalog: catalog, modelSelection: { model_profile_id: catalog.models[0]!.id, thinking_level: "medium", run_options: {} },
      hostAuto: false, deepSkillEnabled: true,
      draft: ordinaryDraft,
      knowledgePins: [pin],
      selectedArtifact: {
        artifact_id: "chart-1", revision: 1, digest: "d1", kind: "chart" as const, title: "Price",
        selected_range: { from: "2025-01-01", to: "2025-06-01" },
      },
      onConsumeSelectedArtifact,
      onConsumeKnowledgePins,
      submit, steer: vi.fn(async () => null), commitSteers: vi.fn(), retryLast: vi.fn(async () => null),
      replaceThread: vi.fn(), onCreateThread, onModelUsed: vi.fn(),
    } as unknown as Parameters<typeof useChatSubmission>[0]);

    const { result, rerender } = renderHook((props) => useChatSubmission(props), { initialProps: makeProps(false) });
    act(() => result.current.editUser(botThread.messages[0]!, 0));

    // If a run starts during edit, send must refuse cleanly without queuing/steering.
    rerender(makeProps(true));
    let accepted = true;
    await act(async () => { accepted = await result.current.send("$deep-research Check Nvidia margins", []); });
    expect(accepted).toBe(false);
    expect(submit).not.toHaveBeenCalled();
    expect(onCreateThread).not.toHaveBeenCalled();

    // When idle, editing a Bot message with typed Deep Research stays an atomic edit on Bot,
    // without chart range decoration, without creating a new thread, and without consuming ordinary draft/pins/chart.
    rerender(makeProps(false));
    await act(async () => {
      accepted = await result.current.send("$deep-research Check Nvidia margins", [], {
        deepResearch: { kind: "request", request: { minutes: 15 } },
      });
    });
    expect(accepted).toBe(true);
    expect(onCreateThread).not.toHaveBeenCalled();
    expect(onConsumeSelectedArtifact).not.toHaveBeenCalled();
    expect(onConsumeKnowledgePins).not.toHaveBeenCalled();
    expect(ordinaryDraft.prompt).toBe("Unrelated ordinary draft");
    expect(submit).toHaveBeenCalledOnce();
    const call = submit.mock.calls[0] as unknown[];
    expect(call[0]).toBe("home-loupist-a");
    expect(call[1]).toBe("$deep-research Check Nvidia margins");
    expect(String(call[1])).not.toContain("2025-01-01");
    expect(call[7]).toEqual([]); // pins empty
    expect(call[8]).toBeUndefined(); // selectedArtifact absent
    expect(call[9]).toBe("2025-12-31"); // original edit asOf preserved, not ordinary 2026-06-30
    expect(call[12]).toBe("bot-u1"); // atomic edit_message_id preserved
  });

  // ---------------------------------------------------------------------------
  // P1 #4: Attachment hydration merges newly added files & survives failed Retry
  // ---------------------------------------------------------------------------
  it("P1-4: merges hydrated original attachments with newly added files without remounting and preserves them across failed Retry", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const msg: ChatMessage = {
      id: "u-att", role: "user", content: "See attached", status: "complete", created_at: "2026-10-01T00:00:00Z",
      attachments: [{ id: "orig-1", filename: "original.pdf", media_type: "application/pdf", size_bytes: 10 }],
    };
    const thread: ChatThread = {
      id: "thread-att", loupist_id: loupistSummary.id, title: "Att", updated_at: "2026-10-01T00:00:00Z",
      use_memory: true, update_memory: true, messages: [msg],
    };
    vi.spyOn(bridge, "loupistSelect").mockResolvedValue({ loupist: loupistSummary, threads: [thread] });

    let readGate = deferred<{ data_url: string }>();
    vi.spyOn(bridge, "chatAttachmentRead").mockImplementation(() => readGate.promise);

    const catalog = await bridge.modelCatalogGet();
    const ordinaryDraft: ChatDraft = { prompt: "Keep my ordinary draft", pins: [], files: [], chips: [] };
    const chat = new Chat<LoupistUIMessage>({ transport: new TauriChatTransport(bridge), messages: [toLoupistUIMessage(msg)] });
    const { result } = renderHook(() => useChatSubmission({
      bridge, loupist: loupistSummary, threads: [thread], activeThread: thread, activeThreadId: thread.id,
      messages: [msg], chat, isRunning: false, memorySaving: false, configurationReady: true,
      modelCatalog: catalog, modelSelection: { model_profile_id: catalog.models[0]!.id, thinking_level: "medium", run_options: {} },
      hostAuto: false, deepSkillEnabled: true, draft: ordinaryDraft, knowledgePins: [],
      submit: vi.fn(async () => ({ accepted: true as const, runId: "r1" })),
      steer: vi.fn(async () => null), commitSteers: vi.fn(), retryLast: vi.fn(async () => null),
      replaceThread: vi.fn(), onCreateThread: vi.fn(async () => null), onModelUsed: vi.fn(),
    } as unknown as Parameters<typeof useChatSubmission>[0]));

    act(() => result.current.editUser(msg, 0));
    const initialToken = result.current.editing!.editToken;

    // User adds a second file while original attachment hydration is still pending.
    const addedFile = { id: "new-2", type: "file" as const, filename: "extra.csv", mediaType: "text/csv", url: "data:text/csv;base64,YSxi" };
    act(() => {
      result.current.editing!.draft.files = [addedFile];
      result.current.editing!.draft.onFilesChanged?.([addedFile]);
    });

    // First hydration fails -> added file must remain intact.
    readGate.reject(new Error("disk busy"));
    await waitFor(() => expect(result.current.editing?.attachmentError).toBeTruthy());
    expect(result.current.editing?.draft.files.map((f) => f.filename)).toEqual(["extra.csv"]);
    expect(result.current.editing?.editToken).toBe(initialToken);

    // Retry succeeds -> both original.pdf and extra.csv merge with exact bytes, stable editToken, ordinary draft intact.
    readGate = deferred();
    act(() => result.current.retryEditAttachments());
    readGate.resolve({ data_url: "data:application/pdf;base64,T1JJRw==" });
    await waitFor(() => expect(result.current.editing?.loadingAttachments).toBe(false));
    expect(result.current.editing?.editToken).toBe(initialToken);
    expect(result.current.editing?.draft.files.map((f) => ({ name: f.filename, url: f.url }))).toEqual([
      { name: "original.pdf", url: "data:application/pdf;base64,T1JJRw==" },
      { name: "extra.csv", url: "data:text/csv;base64,YSxi" },
    ]);
    expect(ordinaryDraft.prompt).toBe("Keep my ordinary draft");
  });

  // ---------------------------------------------------------------------------
  // P1 #5 + P2 #7 (focus): Answer-in-Bot real shell epoch + scroll + focus + cancel on later nav
  // ---------------------------------------------------------------------------
  it("P1-5 & P2-7: Answer in Bot survives its own setTab('chat') epoch increment, scrolls & focuses delayed target post, and cancels on subsequent user navigation", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const postId = makeLearningId("aaaa");
    const scrolled = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, writable: true, value: scrolled });

    function ShellHarness() {
      const { surface, dispatch: dispatchSurface, navigationEpoch, setTab } = useAppSurface();
      const [activeThreadId, setActiveThreadId] = useState("research-1");
      const [hasLoadedBotPost, setHasLoadedBotPost] = useState(false);
      const threads: ChatThread[] = hasLoadedBotPost
        ? [{ id: "home-loupist-a", loupist_id: loupistSummary.id, title: "Bot", home: true, updated_at: "", use_memory: true, update_memory: true, messages: [{ id: postId, role: "assistant", content: "Handoff", status: "complete", created_at: "2026-10-01T00:00:00Z" }] }]
        : [];
      const handoffs = useChatHandoffs({
        bridge,
        tab: surface.tab,
        setTab,
        dispatchSurface,
        navigationEpoch,
        showChat: () => setTab("chat"),
        guardProfileLeave: (action: () => void) => action(),
        selectedLoupist: loupistSummary,
        selectedLoupistId: loupistSummary.id,
        threads,
        activeThreadId,
        effectiveThreadId: activeThreadId,
        effectiveChatKey: `${loupistSummary.id}:${activeThreadId}`,
        activeDraft: null,
        drafts: { get: vi.fn(), addPin: vi.fn(), refresh: vi.fn() } as unknown as Parameters<typeof useChatHandoffs>[0]["drafts"],
        openDraftChatForLoupist: vi.fn(),
        setActiveThreadForLoupist: (_id: string, tid: string) => setActiveThreadId(tid),
        setScheduledFocus: vi.fn(),
        setMemoryPage: vi.fn(),
        setNoteTrail: vi.fn(),
        setNoteReaderOpen: vi.fn(),
        closeWorkspace: vi.fn(),
        requestComposerFocus: vi.fn(),
        refreshThreads: vi.fn(async () => undefined),
        createSession: vi.fn(async () => null),
        onFailure: vi.fn(),
      } as unknown as Parameters<typeof useChatHandoffs>[0]);
      return (
        <div>
          <button type="button" onClick={() => handoffs.openBotPost(postId)}>Answer in Bot</button>
          <button type="button" onClick={() => setHasLoadedBotPost(true)}>Load Bot History</button>
          <button type="button" onClick={() => setTab("schedule")}>Go Schedule</button>
          <div data-testid="shell-tab">{surface.tab}</div>
          <div data-testid="shell-thread">{activeThreadId}</div>
          {hasLoadedBotPost && surface.tab === "chat" && activeThreadId === "home-loupist-a" ? (
            <article data-message-id={postId}>Learning post</article>
          ) : null}
        </div>
      );
    }

    const user = userEvent.setup();
    const { unmount } = render(<ShellHarness />);
    // Start while Chat tab is ALREADY selected (the exact case where setTab("chat") still increments epoch).
    await user.click(screen.getByRole("button", { name: "Answer in Bot" }));
    expect(screen.getByTestId("shell-thread")).toHaveTextContent("home-loupist-a");
    // Delayed Bot history arrives later.
    await user.click(screen.getByRole("button", { name: "Load Bot History" }));
    const postEl = await screen.findByText("Learning post");
    await waitFor(() => expect(scrolled).toHaveBeenCalled());
    expect(document.activeElement).toBe(postEl);

    // Second run: user navigates to Schedule before Bot history loads -> cancels target.
    unmount();
    scrolled.mockClear();
    render(<ShellHarness />);
    await user.click(screen.getByRole("button", { name: "Answer in Bot" }));
    await user.click(screen.getByRole("button", { name: "Go Schedule" }));
    await user.click(screen.getByRole("button", { name: "Load Bot History" }));
    expect(scrolled).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // P1 #6: Mixed ordinary + learning handoffs & 101 learning IDs against strict mockBridge
  // ---------------------------------------------------------------------------
  it("P1-6: strict mockBridge rejects non-learning and >100 IDs, while ChatConversation filters to learning handoffs and chunks at 100", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const loupistId = (await bridge.loupistList())[0]!.id;
    const learningId = makeLearningId("1");

    // Verify strict mockBridge parity.
    await expect(bridge.scheduledHandoffResolutions({ loupist_id: loupistId, handoff_ids: ["bot-handoff-ordinary"] })).rejects.toThrow(/invalid_request/);
    const tooMany = Array.from({ length: 101 }, (_, i) => makeLearningId(i.toString(16)));
    await expect(bridge.scheduledHandoffResolutions({ loupist_id: loupistId, handoff_ids: tooMany })).rejects.toThrow(/100/);

    // 1. Mixed ordinary + learning receipt in Research: only learning ID is sent, and live update settles while open.
    const spy = vi.spyOn(bridge, "scheduledHandoffResolutions");
    bridge.setHandoffResolution(loupistId, { handoff_id: learningId, outcome: "pending", post_id: learningId });
    const mixedMessage: ChatMessage = {
      id: "ans-mixed", role: "assistant", content: "Done.", status: "complete", created_at: "2026-10-01T00:00:00Z",
      schedule_receipts: [
        { task_id: "bot-handoff-ordinary", title: "Missing detail", question: "Which day?" },
        { task_id: learningId, title: "Learning program request", question: "Shall I draft?", question_kind: "learning" },
      ],
    };
    const open = vi.fn(async () => undefined);
    const { unmount } = render(
      <TooltipProvider>
        <OpenProvider open={open}>
          <ChatExecutionProvider value={execScope(bridge, loupistId, "session")}>
            <ChatConversation
              bridge={bridge}
              loupistId={loupistId}
              chatId="session-1"
              loupistName="Quality"
              messages={[mixedMessage]}
              messageKeys={[mixedMessage.id]}
              onSuggestion={vi.fn()}
              onReadAttachment={readAttachmentStub}
            />
          </ChatExecutionProvider>
        </OpenProvider>
      </TooltipProvider>,
    );
    await waitFor(() => expect(spy).toHaveBeenCalledWith({ loupist_id: loupistId, handoff_ids: [learningId] }));
    expect(screen.getByRole("button", { name: /Learning program request.*Answer in Bot/ })).toBeVisible();

    // Live acceptance in Bot pushes inbox-changed while Research stays open.
    act(() => {
      bridge.setHandoffResolution(loupistId, { handoff_id: learningId, outcome: "active", task_id: "task-live", post_id: learningId });
    });
    await waitFor(() => expect(screen.getByRole("button", { name: /Learning program request.*Active/ })).toBeVisible());
    unmount();

    // 2. 101 learning handoffs chunk cleanly into 100 + 1 batches.
    spy.mockClear();
    const bigMessage: ChatMessage = {
      id: "ans-101", role: "assistant", content: "Many.", status: "complete", created_at: "2026-10-01T00:00:00Z",
      schedule_receipts: tooMany.map((id) => ({
        task_id: id, title: "Learning program request", question: "Shall I draft?", question_kind: "learning" as const,
      })),
    };
    render(
      <TooltipProvider>
        <OpenProvider open={open}>
          <ChatExecutionProvider value={execScope(bridge, loupistId, "session")}>
            <ChatConversation bridge={bridge} loupistId={loupistId} chatId="session-2" loupistName="Quality" messages={[bigMessage]} messageKeys={[bigMessage.id]} onSuggestion={vi.fn()} onReadAttachment={readAttachmentStub} />
          </ChatExecutionProvider>
        </OpenProvider>
      </TooltipProvider>,
    );
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
    expect(spy.mock.calls[0]![0].handoff_ids).toHaveLength(100);
    expect(spy.mock.calls[1]![0].handoff_ids).toHaveLength(1);
  });

  // ---------------------------------------------------------------------------
  // P1 #7: LearningProgramCard transient error recovery + revision protection
  // ---------------------------------------------------------------------------
  it("P1-7: clears transient LearningProgramCard confirm error after Retry at same revision, while protecting a newer revision", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const loupistId = (await bridge.loupistList())[0]!.id;
    let currentTask = {
      id: "lp-1", loupist_id: loupistId, kind: "learning", title: "Semiconductor learning", prompt: "Track wafer starts.",
      status: "paused", awaiting_confirmation: true, revision: 3, schedule: { kind: "weekly", days: [1], hour: 9, minute: 0, timezone: "UTC" },
      program: { depth: "standard", scope: { connections: "all_enabled", web: true }, keeps: { sources: true, lens: true, asset_reads: true } },
      created_at_ms: 1, updated_at_ms: 1, target: "home", model_profile_id: "m1", thinking_level: "medium", run_options: {}, use_memory: true, update_memory: true,
    } as unknown as ScheduledTask;
    vi.spyOn(bridge, "scheduledTaskGet").mockImplementation(async () => ({ ...currentTask }));
    const confirm = vi.spyOn(bridge, "scheduledTaskConfirm")
      .mockRejectedValueOnce(new Error("temporary lock"))
      .mockResolvedValueOnce({ ...currentTask, awaiting_confirmation: false, status: "active" });

    const receipt = {
      task_id: "lp-1", action: "created", title: "Semiconductor learning", status: "paused",
      awaiting_confirmation: true, revision: 3, schedule: currentTask.schedule, program: currentTask.program,
      next_run_at_ms: null, target: "home", use_memory: true, update_memory: true,
    } as unknown as Exclude<import("../../types").ScheduleReceipt, { question: string }>;

    const user = userEvent.setup();
    const { unmount } = render(
      <ChatExecutionProvider value={execScope(bridge, loupistId, "bot")}>
        <LearningProgramCard receipt={receipt} />
      </ChatExecutionProvider>,
    );

    const turnOn = await screen.findByRole("button", { name: "Turn on" });
    await user.click(turnOn);
    // Transient error disables Turn on and offers Try again.
    const retryBtn = await screen.findByRole("button", { name: "Try again" });
    expect(screen.queryByRole("button", { name: "Turn on" })).toBeNull();

    // Clicking Try again refreshes at the SAME revision -> clears failure and restores Turn on for explicit confirmation.
    await user.click(retryBtn);
    const restoredTurnOn = await screen.findByRole("button", { name: "Turn on" });
    await user.click(restoredTurnOn);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(confirm).toHaveBeenLastCalledWith({ loupist_id: loupistId, task_id: "lp-1", expected_revision: 3 });
    unmount();

    // When Try again observes a NEW revision (4 != 3), card marks replaced and keeps Turn on disabled.
    confirm.mockReset().mockRejectedValueOnce(new Error("stale"));
    render(
      <ChatExecutionProvider value={execScope(bridge, loupistId, "bot")}>
        <LearningProgramCard receipt={receipt} />
      </ChatExecutionProvider>,
    );
    await user.click(await screen.findByRole("button", { name: "Turn on" }));
    currentTask = { ...currentTask, revision: 4 };
    await user.click(await screen.findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByText("A newer revision replaced this program.")).toBeVisible());
    expect(screen.queryByRole("button", { name: "Turn on" })).toBeNull();
  });

  // ---------------------------------------------------------------------------
  // P1 #8: Public output parity (Korean alert/vocab/link, empty delivery, learning labels)
  // ---------------------------------------------------------------------------
  it("P1-8: projects Korean alert, vocabulary, link, empty delivery, and resolved typed/verified-legacy learning posts without leaking host English", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const loupistId = (await bridge.loupistList())[0]!.id;
    vi.spyOn(bridge, "assetsList").mockResolvedValue([
      { assetId: "asset-hanul", name: "한울정밀", reference: { ticker: "005930", exchange: "KRX" } } as Awaited<ReturnType<MockLoupistBridge["assetsList"]>>[number],
    ]);

    await i18n.changeLanguage("ko");
    const alertMsg: ChatMessage = {
      id: "m-alert", role: "assistant", content: "English fallback alert", status: "complete", created_at: "2026-10-01T00:00:00Z",
      alert: { asset_id: "asset-hanul", name: "Hanul", symbol: "005930", market: "KRX", source_title: "DART", claim: "마진 10% 하회", value: "8.2%", fact_date: "2026-10-01", set_at_ms: Date.parse("2026-09-01T00:00:00Z"), move_id: "mv-1" },
    };
    const vocabMsg: ChatMessage = {
      id: "m-vocab", role: "assistant", content: "Added English vocabulary", status: "complete", created_at: "2026-10-01T00:00:01Z",
      vocabulary: { changeId: "vc-1", producer: "chat", labels: ["Foundry"], labelsKo: ["파운드리"] },
    };
    const linkMsg: ChatMessage = {
      id: "m-link", role: "assistant", content: "English link text", status: "complete", created_at: "2026-10-01T00:00:02Z",
      link: { connectionId: "c-1", seedName: "삼성전자", farName: "TSMC", path: [{ name: "ASML", relation: "supplies", reversed: false }, { name: "TSMC", relation: "supplies", reversed: false }], nodeIds: ["n1", "n2"] },
    };
    const emptyDeliveryMsg: ChatMessage = {
      id: "m-delivery", role: "assistant", content: "", status: "complete", created_at: "2026-10-01T00:00:03Z",
      delivery: { task_id: "t-del", task_title: "주간 점검", task_kind: "custom", run_id: "r-del", run_thread_id: null, schedule: { kind: "daily", hour: 9, minute: 0, timezone: "UTC" }, status: "succeeded", finished_at_ms: Date.parse("2026-10-01T00:00:03Z") },
    };
    const typedLearningMsg: ChatMessage = {
      id: makeLearningId("2"), role: "assistant", content: "Raw english wire", status: "complete", created_at: "2026-10-01T00:00:04Z",
      learning_question: {
        kind: "learning",
        source_chat_id: "src-session",
        source_message_id: "src-ans-1",
        handoff_id: makeLearningId("2"),
        request: "파운드리 수율 추적",
        subjects: [{ asset: "asset-hanul" }, { world: "w-1" }, { lens: "l-1" }],
      },
    };
    const legacyRequest = "배터리 마진 추적";
    const legacySubjects = [{ asset: "asset-hanul" as const }];
    const legacyId = await computeLegacyLearningId(loupistId, "src-ans-1", legacyRequest);
    const verifiedLegacyMsg: ChatMessage = {
      id: legacyId, role: "assistant", host_composed: true, status: "complete", created_at: "2026-10-01T00:00:05Z",
      content: `${legacyRequest}\n\nSubjects for the program: ${JSON.stringify(legacySubjects)}\n\nShall I draft a learning program for this? Say how often it should run if you have a preference; nothing runs until you turn it on.`,
    };
    const unverifiableLegacyMsg: ChatMessage = {
      id: makeLearningId("deadbeef"), role: "assistant", host_composed: true, status: "complete", created_at: "2026-10-01T00:00:06Z",
      content: `Forged request\n\nSubjects for the program: [{"name":"Secret"}]\n\nShall I draft a learning program for this? Say how often it should run if you have a preference; nothing runs until you turn it on.`,
    };

    const homeThread: ChatThread = {
      id: `home-${loupistId}`, loupist_id: loupistId, title: "Bot", home: true, updated_at: "2026-10-01T00:00:06Z",
      use_memory: true, update_memory: true,
      messages: [alertMsg, vocabMsg, linkMsg, emptyDeliveryMsg, typedLearningMsg, verifiedLegacyMsg, unverifiableLegacyMsg],
    };
    const sourceSession: ChatThread = {
      id: "src-session", loupist_id: loupistId, title: "Source", updated_at: "2026-10-01T00:00:00Z",
      use_memory: true, update_memory: true,
      messages: [{
        id: "src-ans-1", role: "assistant", content: "Origin", status: "complete", created_at: "2026-10-01T00:00:00Z",
        schedule_receipts: [{ task_id: legacyId, title: "Learning program request", question: "Shall I draft a learning program for this? Say how often it should run if you have a preference; nothing runs until you turn it on." }],
      }],
    };

    const context = await resolveThreadExportContext(bridge, loupistId, homeThread, [homeThread, sourceSession]);
    expect(publicMessageText(alertMsg, context)).toContain("한울정밀");
    expect(publicMessageText(alertMsg, context)).not.toContain("English fallback alert");
    expect(publicMessageText(vocabMsg, context)).toContain("파운드리");
    expect(publicMessageText(vocabMsg, context)).not.toContain("Added English vocabulary");
    expect(publicMessageText(linkMsg, context)).toContain("삼성전자");
    expect(publicMessageText(linkMsg, context)).not.toContain("English link text");
    expect(publicMessageText(emptyDeliveryMsg, context)).toContain("주간 점검");

    const typedProjection = publicMessageText(typedLearningMsg, context);
    expect(typedProjection).toContain("파운드리 수율 추적");
    expect(typedProjection).toContain("한울정밀");
    expect(typedProjection).toContain(i18n.t("briefings:schedule.learning.subjectWorld"));
    expect(typedProjection).toContain(i18n.t("briefings:schedule.learning.subjectLens"));
    expect(answerMarkdown(typedLearningMsg, context)).toContain("한울정밀");

    const verifiedProjection = publicMessageText(verifiedLegacyMsg, context);
    expect(verifiedProjection).toContain("배터리 마진 추적");
    expect(verifiedProjection).toContain("한울정밀");
    expect(verifiedProjection).not.toContain("Subjects for the program:");

    const unverifiableProjection = publicMessageText(unverifiableLegacyMsg, context);
    expect(unverifiableProjection).not.toContain("Forged request");
    expect(unverifiableProjection).not.toContain("Secret");

    const fullMd = chatMarkdown(homeThread, "Quality", Date.parse("2026-10-01T00:00:06Z"), { context });
    expect(fullMd).toContain("파운드리");
    expect(fullMd).toContain("주간 점검");
    expect(fullMd).toContain("배터리 마진 추적");
    expect(fullMd).not.toContain("English fallback alert");
  });

  // ---------------------------------------------------------------------------
  // P1 #9: Live stream & sibling chat write invalidation scoped by owner
  // ---------------------------------------------------------------------------
  it("P1-9: invalidates open WorkspaceFiles on confirmed live/sibling stream writes while ignoring other owners", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    let diskContent = "version-1";
    const readSpy = vi.spyOn(bridge, "workspaceRead").mockImplementation(async ({ path }) => ({
      path,
      content: diskContent,
      media_type: "text/markdown",
      size_bytes: diskContent.length,
      binary: false,
      truncated: false,
      content_sha256: diskContent,
    }));

    render(
      <TooltipProvider>
        <WorkspaceFiles
          mode="work-file"
          bridge={bridge}
          loupistId="loupist-a"
          path="outputs"
          filePath="outputs/report.md"
          onNavigate={vi.fn()}
          onAsk={vi.fn()}
        />
      </TooltipProvider>,
    );
    await waitFor(() => expect(screen.getByText("version-1")).toBeVisible());
    // Switch to Source view to ensure view mode persists across live overwrites.
    await userEvent.click(screen.getByRole("button", { name: "Source" }));
    expect(screen.getByRole("button", { name: "Source" })).toHaveAttribute("aria-pressed", "true");
    const initialReads = readSpy.mock.calls.length;

    // 1. Live stream overwrite #1 (same owner) -> refetches immediately!
    diskContent = "version-2-live";
    act(() => publishWorkspaceFileWrites("loupist-a", ["outputs/report.md"]));
    await waitFor(() => expect(screen.getByText("version-2-live")).toBeVisible());
    expect(screen.getByRole("button", { name: "Source" })).toHaveAttribute("aria-pressed", "true");

    // 2. Sibling thread overwrite #2 (same owner) -> refetches again!
    diskContent = "version-3-sibling";
    act(() => publishWorkspaceFileWrites("loupist-a", ["./outputs/report.md"]));
    await waitFor(() => expect(screen.getByText("version-3-sibling")).toBeVisible());
    const readsAfterOwnerWrites = readSpy.mock.calls.length;
    expect(readsAfterOwnerWrites).toBeGreaterThanOrEqual(initialReads + 2);

    // 3. Different owner writes exact same path -> ZERO extra reads on loupist-a!
    diskContent = "other-owner-write";
    act(() => publishWorkspaceFileWrites("loupist-b", ["outputs/report.md"]));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(readSpy.mock.calls.length).toBe(readsAfterOwnerWrites);
  });

  // ---------------------------------------------------------------------------
  // P1 #10: Open containing folder opens directory listing (nested & root)
  // ---------------------------------------------------------------------------
  it("P1-10: Open containing folder sends typed directory intent and calls workspaceList (nested and root)", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const listSpy = vi.spyOn(bridge, "workspaceList").mockResolvedValue({
      path: "outputs/column-themes",
      truncated: false,
      entries: [{ path: "outputs/column-themes/plan.md", name: "plan.md", kind: "file", size_bytes: 42 }],
    });
    const readSpy = vi.spyOn(bridge, "workspaceRead").mockResolvedValue({
      path: "outputs/column-themes/plan.md", content: "# Plan", media_type: "text/markdown",
      size_bytes: 6, binary: false, truncated: false, content_sha256: "h1",
    });

    const openedTargets: Array<string | FilesOpenTarget | undefined> = [];
    const session: ChatWorkspaceSession = { active_tab_id: "work", tabs: [workFileTab("outputs/column-themes/plan.md")] };
    const { unmount } = render(
      <TooltipProvider>
        <ChatWorkspacePanel
          bridge={bridge} loupistId="loupist-a" threadId="t1" workspacePath="/tmp/w"
          open session={session} theme="light" width={420} height={400} placement="side"
          onWidthChange={vi.fn()} onHeightChange={vi.fn()} onPlacementToggle={vi.fn()}
          onSelectTab={vi.fn()} onUpdateTab={vi.fn()} onCloseTab={vi.fn()}
          onOpenArtifact={vi.fn()} onAskArtifact={vi.fn()} onNewBrowser={vi.fn()}
          onOpenKnowledge={vi.fn()} onOpenKnowledgePage={vi.fn()} onAskKnowledge={vi.fn()}
          onOpenLink={vi.fn()} onClose={vi.fn()}
          onOpenFiles={(target) => openedTargets.push(target)}
        />
      </TooltipProvider>,
    );
    await waitFor(() => expect(readSpy).toHaveBeenCalled());
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "File actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Open containing folder" }));

    expect(openedTargets).toEqual([{ kind: "directory", path: "outputs/column-themes" }]);
    const dirTab = filesWorkspaceTab(openedTargets[0]);
    expect(dirTab.path).toBe("outputs/column-themes");
    expect(dirTab.filePath).toBeUndefined();
    unmount();

    // Render resulting directory tab -> calls workspaceList, NOT workspaceRead!
    readSpy.mockClear();
    render(
      <TooltipProvider>
        <WorkspaceFiles bridge={bridge} loupistId="loupist-a" path={dirTab.path} filePath={dirTab.filePath} onNavigate={vi.fn()} onAsk={vi.fn()} />
      </TooltipProvider>,
    );
    await waitFor(() => expect(listSpy).toHaveBeenCalledWith({ loupist_id: "loupist-a", path: "outputs/column-themes" }));
    expect(readSpy).not.toHaveBeenCalled();

    // Root-level file opens root directory "".
    const rootTab = filesWorkspaceTab({ kind: "directory", path: "" });
    expect(rootTab.path).toBe("");
    expect(rootTab.filePath).toBeUndefined();
  });

  // ---------------------------------------------------------------------------
  // P2 #1: Legacy resolveDeepPlanPath matches Rust path validation & finish order
  // ---------------------------------------------------------------------------
  it("P2-1: enforces exact 3-part root-relative non-dot plan path and picks max finishedAtMs", () => {
    expect(isQualifyingPlanPath("outputs/theme-a/plan.md")).toBe(true);
    expect(isQualifyingPlanPath("archive/outputs/theme-a/plan.md")).toBe(false);
    expect(isQualifyingPlanPath("/outputs/theme-a/plan.md")).toBe(false);
    expect(isQualifyingPlanPath("outputs/.retired/plan.md")).toBe(false);
    expect(isQualifyingPlanPath("outputs/../plan.md")).toBe(false);

    // Finish time (200 vs 100) beats array order!
    expect(resolveDeepPlanPath({
      items: [
        { kind: "tool", status: "succeeded", operation: "write", filePath: "outputs/newer-finish/plan.md", finishedAtMs: 200 },
        { kind: "tool", status: "succeeded", operation: "write", filePath: "outputs/older-finish/plan.md", finishedAtMs: 100 },
      ],
    })).toBe("outputs/newer-finish/plan.md");

    // Edit-only fallback uses max finish time; Python dual-create refuses to guess.
    expect(resolveDeepPlanPath({
      items: [
        { kind: "tool", status: "succeeded", operation: "edit", filePath: "outputs/edit-late/plan.md", finishedAtMs: 500 },
        { kind: "tool", status: "succeeded", operation: "edit", filePath: "outputs/edit-early/plan.md", finishedAtMs: 300 },
      ],
    })).toBe("outputs/edit-late/plan.md");
    expect(resolveDeepPlanPath({
      items: [
        { kind: "tool", status: "succeeded", toolName: "run_python", createdPaths: ["outputs/a/plan.md", "outputs/b/plan.md"], finishedAtMs: 400 },
      ],
    })).toBeUndefined();
  });

  // ---------------------------------------------------------------------------
  // P2 #2: Late Work-row artifact read does not displace newer file choice
  // ---------------------------------------------------------------------------
  it("P2-2: ignores a late Work-row artifact read after the user selects a file row instead", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    vi.spyOn(bridge, "chatArtifactList").mockResolvedValue([{
      id: "art-1", chat_session_id: "t1", kind: "markdown", title: "Slow Report", revision: 1, updated_at: "2026-10-01T00:00:00Z",
    } as unknown as Awaited<ReturnType<MockLoupistBridge["chatArtifactList"]>>[number]]);
    const artGate = deferred<Awaited<ReturnType<MockLoupistBridge["chatArtifactRead"]>>>();
    vi.spyOn(bridge, "chatArtifactRead").mockImplementation(() => artGate.promise);

    const onOpenArtifact = vi.fn();
    const onUpdateTab = vi.fn();
    const msgWithFile: ChatMessage = {
      id: "m-file", role: "assistant", content: "Done", status: "complete", created_at: "2026-10-01T00:00:00Z",
      progress: {
        startedAtMs: 1, finishedAtMs: 2,
        items: [{ kind: "tool", id: "w1", toolName: "write", operation: "write", status: "succeeded", filePath: "outputs/notes.md", startedAtMs: 1, finishedAtMs: 2 } as unknown as NonNullable<ChatMessage["progress"]>["items"][number]],
      },
    };
    const session: ChatWorkspaceSession = { active_tab_id: "work", tabs: [workWorkspaceTab()] };

    render(
      <TooltipProvider>
        <ChatWorkspacePanel
          bridge={bridge} loupistId="loupist-a" threadId="t1" workspacePath="/tmp/w"
          open session={session} workMessages={[msgWithFile]} theme="light" width={420} height={400} placement="side"
          onWidthChange={vi.fn()} onHeightChange={vi.fn()} onPlacementToggle={vi.fn()}
          onSelectTab={vi.fn()} onUpdateTab={onUpdateTab} onCloseTab={vi.fn()}
          onOpenArtifact={onOpenArtifact} onAskArtifact={vi.fn()} onNewBrowser={vi.fn()}
          onOpenKnowledge={vi.fn()} onOpenKnowledgePage={vi.fn()} onAskKnowledge={vi.fn()}
          onOpenLink={vi.fn()} onClose={vi.fn()}
        />
      </TooltipProvider>,
    );

    const user = userEvent.setup();
    const slowBtn = await screen.findByRole("button", { name: /Slow Report/ });
    const fileBtn = await screen.findByRole("button", { name: /notes\.md/ });
    await user.click(slowBtn);
    await user.click(fileBtn);
    expect(onUpdateTab).toHaveBeenCalled();

    artGate.resolve({
      id: "art-1", chat_session_id: "t1", kind: "markdown", title: "Slow Report", revision: 1,
      digest: "d1", content: "# Slow", updated_at: "2026-10-01T00:00:00Z",
    } as unknown as Awaited<ReturnType<MockLoupistBridge["chatArtifactRead"]>>);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onOpenArtifact).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // P2 #3: Working Note record identity & overlay/expanded composer focus handoff
  // ---------------------------------------------------------------------------
  it("P2-3: resolves persisted Working Note by recordId without substituting successor and releases expanded covering panel before Ask-for-a-change focus", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const noteA: WorkingNote = {
      researchId: "note-a", chatId: "t1", title: "Old Note A", markdown: "Alpha body", changeSummary: "",
      previousNoteIds: [], recordedAtMs: Date.parse("2026-10-01T00:00:00Z"),
    };
    const noteB: WorkingNote = {
      researchId: "note-b", chatId: "t1", title: "Current Note B", markdown: "Beta body", changeSummary: "",
      previousNoteIds: ["note-a"], recordedAtMs: Date.parse("2026-10-02T00:00:00Z"),
    };
    vi.spyOn(bridge, "knowledgeWorkingNotes").mockResolvedValue({ current: noteB });
    const readNote = vi.spyOn(bridge, "knowledgeWorkingNoteRead").mockResolvedValue(noteA);

    const onUpdateTab = vi.fn();
    const onClose = vi.fn();
    const session: ChatWorkspaceSession = { active_tab_id: "work", tabs: [workNoteTab("note-a")] };

    function ComposerAndAsk() {
      const ctx = useChatWorkingNote();
      const [draftText, setDraftText] = useState("");
      const inputRef = useRef<HTMLTextAreaElement>(null);
      ctx?.registerAskForChange(() => {
        setDraftText("Update this working note: ");
        inputRef.current?.focus();
      });
      return <textarea ref={inputRef} data-chat-composer="" aria-label="Composer" value={draftText} onChange={(e) => setDraftText(e.target.value)} />;
    }

    const { rerender } = render(
      <TooltipProvider>
        <ChatWorkingNoteProvider bridge={bridge} loupistId="loupist-a" chatId="t1" isRunning={false} updateKey="1">
          <div id="main-panel-chat">
            <ComposerAndAsk />
          </div>
          <ChatWorkspacePanel
            bridge={bridge} loupistId="loupist-a" threadId="t1" workspacePath="/tmp/w"
            open session={session} theme="light" width={420} height={400} placement="side"
            onWidthChange={vi.fn()} onHeightChange={vi.fn()} onPlacementToggle={vi.fn()}
            onSelectTab={vi.fn()} onUpdateTab={onUpdateTab} onCloseTab={vi.fn()}
            onOpenArtifact={vi.fn()} onAskArtifact={vi.fn()} onNewBrowser={vi.fn()}
            onOpenKnowledge={vi.fn()} onOpenKnowledgePage={vi.fn()} onAskKnowledge={vi.fn()}
            onOpenLink={vi.fn()} onClose={onClose}
          />
        </ChatWorkingNoteProvider>
      </TooltipProvider>,
    );

    // Must fetch exact persisted `note-a`, NOT silently show successor `note-b`.
    await waitFor(() => expect(readNote).toHaveBeenCalledWith({ loupistId: "loupist-a", noteId: "note-a" }));
    expect(await screen.findByText("Old Note A")).toBeVisible();
    // Ask for a change fills the composer and focuses it cleanly.
    await userEvent.click(screen.getByRole("button", { name: "Ask for a change" }));
    const composerEl = screen.getByRole("textbox", { name: "Composer" });
    await waitFor(() => expect(composerEl).toHaveValue("Update this working note: "));
    expect(document.activeElement).toBe(composerEl);
    // Offers explicit Back to current button that advances selection to `note-b`.
    await userEvent.click(screen.getByRole("button", { name: "Back to current" }));
    expect(onUpdateTab).toHaveBeenCalled();

    // Missing note shows error + Back to current rather than silently substituting `note-b`.
    readNote.mockRejectedValueOnce(new Error("Working note not found."));
    rerender(
      <TooltipProvider>
        <ChatWorkingNoteProvider bridge={bridge} loupistId="loupist-a" chatId="t1" isRunning={false} updateKey="2">
          <div id="main-panel-chat">
            <ComposerAndAsk />
          </div>
          <ChatWorkspacePanel
            bridge={bridge} loupistId="loupist-a" threadId="t1" workspacePath="/tmp/w"
            open session={{ active_tab_id: "work", tabs: [workNoteTab("note-missing")] }} theme="light" width={420} height={400} placement="side"
            onWidthChange={vi.fn()} onHeightChange={vi.fn()} onPlacementToggle={vi.fn()}
            onSelectTab={vi.fn()} onUpdateTab={onUpdateTab} onCloseTab={vi.fn()}
            onOpenArtifact={vi.fn()} onAskArtifact={vi.fn()} onNewBrowser={vi.fn()}
            onOpenKnowledge={vi.fn()} onOpenKnowledgePage={vi.fn()} onAskKnowledge={vi.fn()}
            onOpenLink={vi.fn()} onClose={onClose}
          />
        </ChatWorkingNoteProvider>
      </TooltipProvider>,
    );
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/not found/i));
    expect(screen.queryByText("Current Note B")).toBeNull();
  });

  // ---------------------------------------------------------------------------
  // P2 #4: WorkspaceSources clears conflicting filter on explicit focus request
  // ---------------------------------------------------------------------------
  it("P2-4: clears a conflicting Sources filter when an answer footer asks to focus another answer's source group", async () => {
    const mkEvidence = (id: string, title: string): NonNullable<ChatMessage["evidence_refs"]>[number] => ({
      id, title, url: `https://example.com/${id}`, tool_name: "web_search", kind: "web", content_sha256: id,
    } as unknown as NonNullable<ChatMessage["evidence_refs"]>[number]);
    const alphaRefs = Array.from({ length: 6 }, (_, i) => mkEvidence(`ea${i + 1}`, `Alpha Filing ${i + 1}`));
    const betaRefs = Array.from({ length: 6 }, (_, i) => mkEvidence(`eb${i + 1}`, `Beta Filing ${i + 1}`));
    const messages: ChatMessage[] = [
      { id: "u-a", role: "user", content: "Question A", status: "complete", created_at: "2026-10-01T00:00:00Z" },
      {
        id: "ans-a", role: "assistant", content: alphaRefs.map((e, i) => `[${i + 1}](#evidence-${e.id})`).join(" "),
        status: "complete", created_at: "2026-10-01T00:00:01Z", evidence_refs: alphaRefs,
      },
      { id: "u-b", role: "user", content: "Question B", status: "complete", created_at: "2026-10-01T00:00:02Z" },
      {
        id: "ans-b", role: "assistant", content: betaRefs.map((e, i) => `[${i + 1}](#evidence-${e.id})`).join(" "),
        status: "complete", created_at: "2026-10-01T00:00:03Z", evidence_refs: betaRefs,
      },
    ];
    const open = vi.fn(async () => undefined);
    const { rerender } = render(
      <OpenProvider open={open}>
        <WorkspaceSources messages={messages} loupistId="loupist-a" />
      </OpenProvider>,
    );
    const filter = screen.getByRole("searchbox");
    await userEvent.type(filter, "Alpha");
    expect(screen.queryByText("Beta Filing 1")).toBeNull();

    // Now answer B's footer requests focus on ans-b -> clears filter and focuses B's row!
    rerender(
      <OpenProvider open={open}>
        <WorkspaceSources messages={messages} loupistId="loupist-a" focusMessageId="ans-b" focusNonce={1} />
      </OpenProvider>,
    );
    const betaButton = await screen.findByRole("button", { name: /Beta Filing 1/ });
    expect(betaButton).toBeVisible();
    expect(filter).toHaveValue("");
    await waitFor(() => expect(document.activeElement).toBe(betaButton));
  });

  // ---------------------------------------------------------------------------
  // P2 #5: Current phase expires stalled writing/note and tracks prose deltas
  // ---------------------------------------------------------------------------
  it("P2-5: advances activity timestamp on prose/commentary growth and expires stalled writing or trailing note to Still working", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(100_000);
      const base: ChatMessage = {
        id: "live-1", role: "assistant", status: "streaming", phase: "writing", content: "Hello",
        created_at: "2026-10-01T00:00:00Z",
        progress: { startedAtMs: 90_000, finishedAtMs: null, items: [] },
      };
      const { result, rerender } = renderHook(({ msg }) => useLastActivity(msg), { initialProps: { msg: base } });
      const t0 = result.current;

      // Slow continuous prose tokens advance lastActivityAt -> stays Writing!
      vi.advanceTimersByTime(10_000);
      rerender({ msg: { ...base, content: "Hello world" } });
      expect(result.current).toBeGreaterThan(t0);
      const activeView = deriveTurnView({
        message: { ...base, content: "Hello world" }, now: result.current + 5_000, lastActivityAt: result.current,
        stopping: false, retry: { attempt: 1, offered: false },
      });
      expect(activeView.footer.kind === "live" && activeView.footer.line.label).toBe("Writing");

      // Stalled writing after 16s of silence -> expires to Still working!
      const stalledWriting = deriveTurnView({
        message: { ...base, content: "Hello world" }, now: result.current + 16_000, lastActivityAt: result.current,
        stopping: false, retry: { attempt: 1, offered: false },
      });
      expect(stalledWriting.footer.kind === "live" && stalledWriting.footer.line.label).toBe("Still working");

      // Stalled trailing commentary note -> expires to Still working even in Bot (`noteOnPage = false`).
      const noteMsg: ChatMessage = {
        id: "live-2", role: "assistant", status: "streaming", phase: "thinking", content: "",
        created_at: "2026-10-01T00:00:00Z",
        progress: { startedAtMs: 90_000, finishedAtMs: null, items: [{ kind: "commentary", id: "c1", text: "Checking margins." }] },
      };
      const stalledNote = deriveTurnView({
        message: noteMsg, now: 120_000, lastActivityAt: 100_000, stopping: false, retry: { attempt: 1, offered: false },
      });
      expect(stalledNote.footer.kind === "live" && stalledNote.footer.line.label).toBe("Still working");

      // Stopping and awaiting_approval always override stalled.
      const stoppingView = deriveTurnView({
        message: noteMsg, now: 120_000, lastActivityAt: 100_000, stopping: true, retry: { attempt: 1, offered: false },
      });
      expect(stoppingView.footer.kind === "live" && stoppingView.footer.line.kind).toBe("stopping");
    } finally {
      vi.useRealTimers();
    }
  });

  // ---------------------------------------------------------------------------
  // P2 #6: ThreadDelivery routing + single running status
  // ---------------------------------------------------------------------------
  it("P2-6: routes an explanation-free delivery to its task, keeps failed run IDs, and renders running status once", async () => {
    const open = vi.fn(async () => undefined);
    const legacyPost: ChatMessage = {
      id: "post-legacy-1", role: "assistant", content: "", status: "complete", created_at: "2026-10-01T00:00:00Z",
      delivery: {
        task_id: "task-chk", task_title: "Price alert", task_kind: "custom",
        run_id: "check-post-legacy-1", run_thread_id: null, schedule: { kind: "daily", hour: 9, minute: 0, timezone: "UTC" }, status: "succeeded", finished_at_ms: Date.parse("2026-10-01T00:00:00Z"),
        trigger: { reading: "NVDA $140", sources: [], as_of: "", coalesced: false, checked_at_ms: 1, explained: false, has_explanation_run: false, reason: "No summary" },
      },
    };
    const runningPost: ChatMessage = {
      id: "post-running-1", role: "assistant", content: "", status: "complete", created_at: "2026-10-01T00:00:01Z",
      delivery: {
        task_id: "task-chk", task_title: "Price alert", task_kind: "custom",
        run_id: "run-live-1", run_thread_id: null, schedule: { kind: "daily", hour: 9, minute: 0, timezone: "UTC" }, status: "succeeded", finished_at_ms: Date.parse("2026-10-01T00:00:01Z"),
        trigger: { reading: "NVDA $140", sources: [], as_of: "", coalesced: false, checked_at_ms: 1, explained: false, state: "running", has_explanation_run: true },
      },
    };
    const failedRealRun: ChatMessage = {
      id: "post-failed-1", role: "assistant", content: "", status: "complete", created_at: "2026-10-01T00:00:02Z",
      delivery: {
        task_id: "task-chk", task_title: "Price alert", task_kind: "custom",
        run_id: "run-real-99", run_thread_id: null, schedule: { kind: "daily", hour: 9, minute: 0, timezone: "UTC" }, status: "failed", finished_at_ms: Date.parse("2026-10-01T00:00:02Z"),
        trigger: { reading: "NVDA $140", sources: [], as_of: "", coalesced: false, checked_at_ms: 1, explained: false, state: "failed", has_explanation_run: true },
      },
    };

    const user = userEvent.setup();
    render(
      <OpenProvider open={open}>
        <ThreadDelivery message={legacyPost} loupistName="Quality" />
        <ThreadDelivery message={runningPost} loupistName="Quality" />
        <ThreadDelivery message={failedRealRun} loupistName="Quality" />
      </OpenProvider>,
    );

    const openButtons = screen.getAllByRole("button", { name: "Open" });
    await user.click(openButtons[0]!);
    expect(open).toHaveBeenLastCalledWith({ kind: "schedule", taskId: "task-chk" });

    await user.click(openButtons[2]!);
    expect(open).toHaveBeenLastCalledWith({ kind: "run", runId: "run-real-99", taskId: "task-chk" });
    expect(screen.getByText(i18n.t("chat:thread.couldNotFinish"))).toBeVisible();

    // Running status appears ONCE (in role="status", NOT duplicated in data-trigger-reading).
    const runningTexts = screen.getAllByText(i18n.t("chat:thread.trigger.running"));
    expect(runningTexts).toHaveLength(1);
    expect(runningTexts[0]).toHaveAttribute("role", "status");
  });

  // ---------------------------------------------------------------------------
  // P2 #7: Declined program lookup in Research before/after discard
  // ---------------------------------------------------------------------------
  it("P2-7: resolves declined task existence in Research sessions before and after discard", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const loupistId = (await bridge.loupistList())[0]!.id;
    const handoffId = makeLearningId("d1");
    let hasDeclinedTask = true;
    vi.spyOn(bridge, "scheduledTasksList").mockImplementation(async () =>
      hasDeclinedTask
        ? [{
          id: "task-dec-1", loupist_id: loupistId, kind: "learning", title: "Track HBM", status: "paused",
          awaiting_confirmation: true, declined_in_visit: 100, revision: 1,
          schedule: { kind: "weekly", days: [1], hour: 9, minute: 0 },
        } as Awaited<ReturnType<MockLoupistBridge["scheduledTasksList"]>>[number]]
        : [],
    );
    bridge.setHandoffResolution(loupistId, { handoff_id: handoffId, outcome: "declined", task_id: "task-dec-1", post_id: handoffId });
    const msg: ChatMessage = {
      id: "ans-dec", role: "assistant", content: "Done.", status: "complete", created_at: "2026-10-01T00:00:00Z",
      schedule_receipts: [{ task_id: handoffId, title: "Learning program request", question: "Shall I draft?", question_kind: "learning" }],
    };
    const open = vi.fn(async () => undefined);
    render(
      <TooltipProvider>
        <OpenProvider open={open}>
          <ChatExecutionProvider value={execScope(bridge, loupistId, "session")}>
            <ChatConversation bridge={bridge} loupistId={loupistId} chatId="res-1" loupistName="Quality" messages={[msg]} messageKeys={[msg.id]} onSuggestion={vi.fn()} onReadAttachment={readAttachmentStub} />
          </ChatExecutionProvider>
        </OpenProvider>
      </TooltipProvider>,
    );

    const user = userEvent.setup();
    const btn = await screen.findByRole("button", { name: /Learning program request.*Not turned on/ });
    // Before discard: task exists -> opens Schedule at `task-dec-1`.
    await waitFor(async () => {
      open.mockClear();
      await user.click(btn);
      expect(open).toHaveBeenCalledWith({ kind: "schedule", taskId: "task-dec-1" }, expect.anything());
    });

    // After discard + inbox-changed: task is gone -> falls back to Bot post `handoffId`.
    hasDeclinedTask = false;
    act(() => {
      bridge.setHandoffResolution(loupistId, { handoff_id: handoffId, outcome: "declined", task_id: "task-dec-1", post_id: handoffId });
    });
    await waitFor(async () => {
      open.mockClear();
      await user.click(btn);
      expect(open).toHaveBeenCalledWith({ kind: "bot-post", postId: handoffId }, expect.anything());
    });
  });

  // ---------------------------------------------------------------------------
  // P2 #8: Jump pill sees below-fold host cards & grouped away deliveries
  // ---------------------------------------------------------------------------
  it("P2-8: shows Jump when a below-fold host delivery or away group extends past an earlier visible footer", async () => {
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => { cb(performance.now()); return 1; });
    function JumpProbe() {
      const state = useConversationState();
      return state?.away ? <button type="button">Jump to latest</button> : null;
    }
    try {
      const { container } = render(
        <Conversation autoScroll={false} footer={<JumpProbe />}>
          <ConversationContent className="conversation-content">
            <section className="turn" data-turn="" data-turn-latest="true" data-turn-reserve="true">
              <article data-turn-message=""><div className="turn-footer">Footer</div></article>
              <article className="thread-delivery" data-bot-post="">Below-fold host alert</article>
            </section>
            <details className="bot-away-group"><summary>2 away results</summary></details>
            <div className="thread-selection-end" />
          </ConversationContent>
        </Conversation>,
      );

      const scroller = container.querySelector<HTMLElement>('[data-slot="conversation-scroll"]')!;
      Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 400 });
      Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 1200 });
      Object.defineProperty(scroller, "scrollTop", { configurable: true, writable: true, value: 100 });
      scroller.getBoundingClientRect = () => ({ top: 0, bottom: 400, left: 0, right: 600, width: 600, height: 400, x: 0, y: 0, toJSON: () => ({}) });
      const turnMsg = container.querySelector<HTMLElement>("[data-turn-message]")!;
      turnMsg.getBoundingClientRect = () => ({ top: 0, bottom: 300, left: 0, right: 600, width: 600, height: 300, x: 0, y: 0, toJSON: () => ({}) });
      const hostCard = container.querySelector<HTMLElement>("[data-bot-post]")!;
      hostCard.getBoundingClientRect = () => ({ top: 320, bottom: 650, left: 0, right: 600, width: 600, height: 330, x: 0, y: 320, toJSON: () => ({}) });
      const awayGroup = container.querySelector<HTMLElement>(".bot-away-group")!;
      awayGroup.getBoundingClientRect = () => ({ top: 660, bottom: 900, left: 0, right: 600, width: 600, height: 240, x: 0, y: 660, toJSON: () => ({}) });

      // Simulate user scrolling up slightly so followRule enters reading mode.
      act(() => {
        scroller.scrollTop = 50;
        fireEvent.scroll(scroller);
      });
      await waitFor(() => expect(screen.getByRole("button", { name: /Jump/i })).toBeVisible());
    } finally {
      raf.mockRestore();
    }
  });

  // ---------------------------------------------------------------------------
  // P2 #9: Late afterprint from print A cannot tear down print B
  // ---------------------------------------------------------------------------
  it("P2-9: serializes native print dialog ownership so a delayed afterprint from A closes A and leaves B intact", async () => {
    const originalTitle = document.title;
    const printSpy = vi.spyOn(window, "print").mockImplementation(() => undefined);
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => { cb(performance.now()); return 1; });
    try {
      const sheetA = document.createElement("div");
      sheetA.textContent = "Sheet A";
      const sheetB = document.createElement("div");
      sheetB.textContent = "Sheet B";

      // Print A opens native dialog and stays displayed.
      await printView("Title A", sheetA);
      expect(printSpy).toHaveBeenCalledTimes(1);
      expect(document.title).toBe("Title A");

      // Print B is requested while A's native dialog is still open: B waits for A to close.
      const pendingB = printView("Title B", sheetB);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(printSpy).toHaveBeenCalledTimes(1);
      expect(document.title).toBe("Title A");

      // Delayed afterprint from A fires -> closes A ONLY, then B mounts, sets Title B, and calls print once!
      window.dispatchEvent(new Event("afterprint"));
      await pendingB;
      expect(printSpy).toHaveBeenCalledTimes(2);
      expect(document.title).toBe("Title B");
      expect(document.querySelector(".print-sheet")?.textContent).toBe("Sheet B");
      expect(document.documentElement.dataset.printing).toBe("");

      endPrint();
      expect(document.title).toBe(originalTitle);
    } finally {
      printSpy.mockRestore();
      raf.mockRestore();
    }
  });

  // ---------------------------------------------------------------------------
  // P2 #10: TriggerCard hides raw nested JSON from primary grid & handles failed asset lookup in KO
  // ---------------------------------------------------------------------------
  it("P2-10: renders bounded human summaries for nested trigger args and Korean unavailable label on failed asset lookup", async () => {
    await i18n.changeLanguage("ko");
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    vi.spyOn(bridge, "assetsList").mockRejectedValue(new Error("offline"));
    vi.spyOn(bridge, "scheduledTriggerGet").mockResolvedValue({ version: 1, sha256: "abc", code: "print(1)", summary: "마진 변화 확인", task: "t-trig" } as unknown as Awaited<ReturnType<MockLoupistBridge["scheduledTriggerGet"]>>);

    render(
      <TriggerCard
        bridge={bridge}
        loupistId="loupist-a"
        taskId="t-trig"
        revision={1}
        schedule={{ kind: "daily", hour: 9, minute: 0, timezone: "UTC" }}
        trigger={{
          state: "proposed",
          summary: "마진 변화 확인",
          when_met_summary: "변화 시 알림",
          args: {
            asset_ids: ["a1", "a2"],
            filters: { region: "KR", nested: { min_cap: 100, currency: "KRW" } },
          },
          tools: [],
          reads_per_check: 1,
          script: { name: "check.py", version: 1, sha256: "abc" },
          approved_versions: [],
          script_state: {},
          evaluations: [],
          counters: { evaluated: 0, met: 0, failed: 0, no_data: 0, rate_limited: 0, stale: 0 },
          stale_after_days: 7,
        } as unknown as import("../../contracts/generated").TaskTrigger}
      />,
    );

    // Failed asset lookup transitions out of loading to Korean unavailable label.
    await waitFor(() => expect(screen.getByText("종목 2개(이름을 불러올 수 없음)")).toBeVisible());
    expect(screen.queryByText(/불러오는 중/)).toBeNull();
    // Primary <dl> grid contains NO raw JSON braces.
    const grid = document.querySelector("dl.schedule-delivery")!;
    expect(grid.textContent).not.toContain("{");
    expect(grid.textContent).not.toContain("}");
    expect(grid.textContent).toContain("설정 2개");
  });

  // ---------------------------------------------------------------------------
  // P2 #11: keepNumberParticles leaves long links/code outside nowrap citation cluster
  // ---------------------------------------------------------------------------
  it("P2-11: leaves long multiword links and inline code outside .citation-keep while preserving a single focus target", () => {
    const makeCit = (n: string) => ({
      type: "element" as const, tagName: "a", properties: { href: `#evidence-e${n}` },
      children: [{ type: "text" as const, value: n }],
    });
    const longLink = {
      type: "element" as const, tagName: "a", properties: { href: "https://example.com/report" },
      children: [{ type: "text" as const, value: "Quarterly Revenue Breakdown Report" }],
    };
    const longCode = {
      type: "element" as const, tagName: "code", properties: {},
      children: [{ type: "text" as const, value: "calculate_adjusted_operating_margin(fy2025)" }],
    };
    const tree = {
      type: "root" as const,
      children: [
        {
          type: "element" as const, tagName: "p", properties: {},
          children: [
            { type: "text" as const, value: "See " }, longLink, { type: "text" as const, value: " " },
            makeCit("1"), { type: "text" as const, value: " " }, makeCit("2"), { type: "text" as const, value: " " }, makeCit("3"),
          ],
        },
        {
          type: "element" as const, tagName: "p", properties: {},
          children: [
            { type: "text" as const, value: "Run " }, longCode, { type: "text" as const, value: " " },
            makeCit("1"), { type: "text" as const, value: " " }, makeCit("2"),
          ],
        },
      ],
    };
    keepNumberParticles()(tree);

    const p1 = tree.children[0]!;
    const p2 = tree.children[1]!;
    const findCitationKeep = (node: typeof p1) =>
      node.children.find((child) => child.type === "element" && String((child.properties as Record<string, unknown>).className ?? "") === "citation-keep");

    const keep1 = findCitationKeep(p1);
    const keep2 = findCitationKeep(p2);
    expect(keep1).toBeDefined();
    expect(keep2).toBeDefined();
    // Long link stays outside .citation-keep as its own single <a> element!
    expect(p1.children.includes(longLink)).toBe(true);
    expect(JSON.stringify(keep1)).not.toContain("Quarterly Revenue Breakdown Report");
    // Long inline code stays outside .citation-keep!
    expect(p2.children.includes(longCode)).toBe(true);
    expect(JSON.stringify(keep2)).not.toContain("calculate_adjusted_operating_margin");
  });
});
