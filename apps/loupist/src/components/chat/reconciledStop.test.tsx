import { act, renderHook, waitFor } from "@testing-library/react";
import { emptyChatThread } from "../../app/emptyChat";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { MOCK_LOUPISTS } from "../../bridge/mock/fixtures";
import { fromLoupistUIMessage } from "../../chat/ai-sdk";
import { createChatDraftSession } from "../../chat/draftSession";
import { ChatSessionRegistry } from "../../chat/sessionRegistry";
import type { ChatStreamEvent } from "../../contracts/chat";
import type { ChatThread, ModelCatalog } from "../../types";
import { useChatRunState } from "./useChatRunState";
import { useChatSubmission } from "./useChatSubmission";

const loupist = MOCK_LOUPISTS[0]!;
const catalog = {
  models: [{ id: "m", credential_source: "saved" }],
  providers: [],
  custom_providers: [],
  hidden_model_profile_ids: [],
  model_notice: null,
} as unknown as ModelCatalog;
const modelSelection = { model_profile_id: "m", thinking_level: "low", run_options: {} };

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

function thread(id: string): ChatThread {
  return { ...emptyChatThread(loupist.id), id, title: id };
}

describe("reconciled Stop", () => {
  it.each(["native event", "Stop button with one unavailable reconciliation read"])(
    "counts one abort after stored ID reconciliation via %s",
    async (entry) => {
      const threadA = thread("a");
      const threadB = thread("b");
      const oldWrite = gate();
      const freshWrite = gate();
      const onStoreComposerModel = vi.fn()
        .mockImplementationOnce(() => oldWrite.promise)
        .mockImplementationOnce(() => freshWrite.promise);
      const submit = vi.fn(async (_threadId: string, text: string) => ({ accepted: true as const, runId: "run", text }));
      const session = createChatDraftSession();
      const bridge = new MockLoupistBridge({ delay_ms: 0 });
      let stopNative: (() => void) | undefined;
      vi.spyOn(bridge, "chatSend").mockImplementationOnce(async (request, emit) => {
        emit({ type: "started", run_id: request.run_id });
        emit({ type: "delta", run_id: request.run_id, text: "partial reply" } satisfies ChatStreamEvent);
        stopNative = () => emit({ type: "aborted", run_id: request.run_id });
        return { run_id: request.run_id };
      });
      const registry = new ChatSessionRegistry(bridge, { onStatus: vi.fn(), onMessages: vi.fn(), onTitle: vi.fn(), onArtifact: vi.fn() });
      const chat = registry.ensure(threadA);
      const otherChat = registry.ensure(threadB);
      const view = renderHook(({ other }: { other: boolean }) => {
        const activeThread = other ? threadB : threadA;
        const activeChat = other ? otherChat : chat;
        const run = useChatRunState({
          bridge, chat: activeChat, loupistId: loupist.id, activeThread, threads: [threadA, threadB],
          setThreads: vi.fn(), onAbortRecoveredRun: vi.fn(),
        });
        const submission = useChatSubmission({
          bridge, chat: activeChat, loupist, threads: [threadA, threadB], activeThread, activeThreadId: activeThread.id,
          messages: run.messages, isRunning: run.isRunning, memorySaving: false, submit, steer: vi.fn(),
          commitSteers: vi.fn(), retryLast: vi.fn(), replaceThread: vi.fn(), deepSkillEnabled: false,
          onOpenChat: vi.fn(), onCreateThread: vi.fn(), knowledgePins: [], modelCatalog: catalog,
          modelSelection, onModelUsed: vi.fn(), onStoreComposerModel, sessionDrafts: session,
        });
        return { run, submission };
      }, { initialProps: { other: false } });
      try {
        let stream: Promise<unknown> = Promise.resolve();
        let follow: Promise<boolean> = Promise.resolve(false);
        let fresh: Promise<boolean> = Promise.resolve(false);
        act(() => {
          stream = chat.sendMessage(
            { text: "Original question" },
            { body: { loupist_id: loupist.id, thread_id: threadA.id, privateChat: true, model_profile_id: "m", thinking_level: "low", run_options: {} } },
          );
        });
        await waitFor(() => expect(view.result.current.run.messages.at(-1)?.content).toBe("partial reply"));
        act(() => { follow = view.result.current.submission.enqueueFollowUp("Old follow-up"); });
        if (entry === "native event") {
          await act(async () => { stopNative?.(); await stream; });
        } else {
          vi.spyOn(bridge, "runActivityList").mockRejectedValueOnce(new Error("transient activity read failure"));
          vi.spyOn(bridge, "chatAbort").mockResolvedValue(undefined);
          await act(async () => { view.result.current.run.abortActiveRun(); await stream; });
        }
        await waitFor(() => expect(session.getSnapshot().terminalGeneration[threadA.id]).toBe(1));
        const before = view.result.current.run.messages.at(-1);
        expect(before?.status).toBe("aborted");
        const store = chat.messages.map((ui, index) => ({ ...fromLoupistUIMessage(ui), id: index === 0 ? "stored-question" : "stored-answer" }));
        view.rerender({ other: true });
        act(() => { registry.reconcile({ ...threadA, messages: store }); });
        view.rerender({ other: false });
        await waitFor(() => expect(view.result.current.run.messages.at(-1)?.id).toBe("stored-answer"));
        expect(before?.id).not.toBe("stored-answer");
        act(() => { fresh = view.result.current.submission.send("Explicit instruction after Stop"); });
        expect(onStoreComposerModel).toHaveBeenCalledTimes(2);
        await act(async () => { oldWrite.open(); await follow; });
        expect(session.getSnapshot().terminalGeneration[threadA.id]).toBe(1);
        expect(session.getSnapshot().queued[threadA.id]?.map((item) => item.text)).toContain("Old follow-up");
        await act(async () => { freshWrite.open(); await fresh; });
        expect(session.getSnapshot().terminalGeneration[threadA.id]).toBe(1);
        expect(submit.mock.calls.map((call) => call[1])).toEqual(["Explicit instruction after Stop"]);
        expect(session.getSnapshot().queued[threadA.id]?.map((item) => item.text)).toEqual(["Old follow-up"]);
      } finally {
        view.unmount();
        registry.dispose();
      }
    },
  );
});
