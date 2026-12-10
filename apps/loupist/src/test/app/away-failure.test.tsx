import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { pauseFailingChat } from "../mockChatFixture";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { newChatButton, openApp } from "../renderApp";

const composer = () => screen.getByRole("textbox", { name: "Message Loupist" });

it("holds an explicit Send when the admitted outbox retry fails while another chat is visible", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const { release, requests } = pauseFailingChat(bridge);
  try {
    await openApp(bridge);
    await user.type(composer(), "First long reply");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByRole("button", { name: "Stop response" });
    await user.type(composer(), "Earlier queued instruction");
    await user.click(screen.getByRole("button", { name: "Queue next" }));
    await screen.findByText("Earlier queued instruction");
    await act(async () => { release(); });
    await screen.findByText("Response failed. Queued messages were kept.");
    expect(requests).toHaveBeenCalledOnce();
    bridge.setStreamDelay(0);
    let releaseWrite!: () => void;
    const write = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const nativeWrite = bridge.chatComposerModelWrite.bind(bridge);
    const pref = vi.spyOn(bridge, "chatComposerModelWrite").mockImplementationOnce(async (request) => {
      await write;
      return nativeWrite(request);
    });
    await user.type(composer(), "Explicit message after failure");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(pref).toHaveBeenCalledOnce());
    let fail!: () => void;
    requests.mockImplementationOnce(async ({ run_id: runId }, emit) => {
      emit({ type: "started", run_id: runId });
      emit({ type: "delta", run_id: runId, text: "A visible partial response" });
      fail = () => emit({
        type: "error",
        run_id: runId,
        failure_kind: "other",
        message: "Native provider failed.",
        message_id: "canonical-failure-message",
        final_text: "Native provider failed.",
        placeholder: true,
        created_at: new Date().toISOString(),
        execution_model: { profile_id: "model-test", name: "Test model", provider: "test", model: "test-model", thinking_level: "medium", run_options: {} },
        agent_harness: { schema: "loupist-harness/1", mode: "chat", skill_ids: [], capability_ids: [], digest: "a".repeat(64) },
      });
      return { run_id: runId };
    });
    await user.click(screen.getByRole("button", { name: "Send next now" }));
    await waitFor(() => expect(requests).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Send next now" })).toBeNull());
    const partial = "A visible partial response";
    const streamingReply = () => document.querySelector(".message.assistant.streaming .message-content");
    await waitFor(() => {
      expect(streamingReply()).toBeVisible();
      expect(streamingReply()).toHaveTextContent(partial);
    });
    await user.click(newChatButton());
    await waitFor(() => expect(streamingReply()?.textContent ?? "").not.toContain(partial));
    await act(async () => { fail(); });
    await user.click(screen.getByRole("button", { name: "How should we read the margin decline?" }));
    await waitFor(() => expect(screen.getAllByText(/The response could not be completed\. Try again/)).toHaveLength(2));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop response" })).toBeNull());
    await screen.findByRole("button", { name: "Send" });
    await act(async () => { releaseWrite(); });
    await waitFor(() => expect(composer()).toHaveValue(""));
    await act(async () => {});
    expect(requests.mock.calls.map(([request]) => request.prompt)).toEqual([
      "First long reply",
      "Earlier queued instruction",
    ]);
  } finally {
    release();
  }
});
