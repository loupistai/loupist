import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { LoupistRunRegistry } from "../../chat/loupistRunRegistry";
import { openApp } from "../renderApp";

const sessions = vi.hoisted(() => [] as Array<{ getSnapshot: () => { terminalGeneration: Record<string, number> } }>);
vi.mock("../../chat/draftSession", async (load) => {
  const actual = await load<typeof import("../../chat/draftSession")>();
  return {
    ...actual,
    createChatDraftSession: () => {
      const session = actual.createChatDraftSession();
      sessions.push(session);
      return session;
    },
  };
});

const composer = () => screen.getByRole("textbox", { name: "Message Loupist" });

it("dispatches an explicit post-Stop Send when a separate outbox retry is refused during its model write", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 8000 });
  const requests = vi.spyOn(bridge, "chatSend");
  try {
    await openApp(bridge);
    await user.type(composer(), "First long reply");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByRole("button", { name: "Stop response" });
    await user.type(composer(), "Earlier queued instruction");
    await user.click(screen.getByRole("button", { name: "Queue next" }));
    await screen.findByText("Earlier queued instruction");
    await user.click(screen.getByRole("button", { name: "Stop response" }));
    await screen.findByText("Response stopped. Queued messages were kept.");
    expect(requests).toHaveBeenCalledOnce();
    bridge.setStreamDelay(0);
    let releaseWrite!: () => void;
    const write = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const nativeWrite = bridge.chatComposerModelWrite.bind(bridge);
    const pref = vi.spyOn(bridge, "chatComposerModelWrite").mockImplementationOnce(async (request) => {
      await write;
      return nativeWrite(request);
    });
    await user.type(composer(), "Explicit message after Stop");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(pref).toHaveBeenCalledOnce());
    let rejectAdmission!: (reason: unknown) => void;
    const receipt = new Promise<never>((_resolve, reject) => { rejectAdmission = reject; });
    requests.mockImplementationOnce(() => receipt);
    await user.click(screen.getByRole("button", { name: "Send next now" }));
    await waitFor(() => expect(requests).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Send next now" })).toBeNull());
    await act(async () => { rejectAdmission(new Error("Temporary admission refusal")); });
    const queue = await screen.findByLabelText("Pending chat instructions");
    await waitFor(() => expect(within(queue).getByRole("status")).toHaveTextContent(/Temporary admission refusal/));
    await act(async () => { releaseWrite(); });
    await waitFor(() => expect(composer()).toHaveValue(""));
    await act(async () => {});
    expect(requests.mock.calls.map(([request]) => request.prompt)).toEqual([
      "First long reply",
      "Earlier queued instruction",
      "Explicit message after Stop",
    ]);
  } finally {
    bridge.setStreamDelay(0);
  }
});

it("retries a new explicit Send when Memory becomes free after a previous reply was stopped", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 8000 });
  const requests = vi.spyOn(bridge, "chatSend");
  const hydrate = vi.spyOn(LoupistRunRegistry.prototype, "hydrateActivities");
  const send = async (text: string) => {
    await user.type(composer(), text);
    await user.click(screen.getByRole("button", { name: "Send" }));
  };
  try {
    await openApp(bridge);
    await send("First instruction");
    await user.click(await screen.findByRole("button", { name: "Stop response" }));
    const queue = await screen.findByLabelText("Pending chat instructions");
    await waitFor(() => expect(within(queue).getByRole("status").firstElementChild).toHaveTextContent(/^Response stopped\.$/));
    const threadId = requests.mock.calls[0]![0].thread_id;
    const session = sessions.find((candidate) => candidate.getSnapshot().terminalGeneration[threadId] === 1);
    expect(session).toBeDefined();
    bridge.setStreamDelay(0);
    const writer = { run_id: "writer", loupist_id: "loupist-quality", kind: "memory_write" as const, target: "memory", started_at_ms: 1 };
    const activities = vi.spyOn(bridge, "runActivityList").mockResolvedValue([writer]);
    let rejectAdmission!: (reason: unknown) => void;
    const admission = new Promise<never>((_resolve, reject) => { rejectAdmission = reject; });
    requests.mockImplementationOnce(() => admission);
    await send("Fresh explicit instruction");
    await waitFor(() => expect(requests).toHaveBeenCalledTimes(2));
    await screen.findByRole("button", { name: "Stop response" });
    await act(async () => { rejectAdmission({ code: "memory_busy", message: "writer active" }); });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop response" })).toBeNull());
    const holdBeforePoll = within(screen.getByLabelText("Pending chat instructions")).getByRole("status").textContent;
    activities.mockResolvedValue([]);
    const registry = hydrate.mock.contexts[0] as LoupistRunRegistry;
    await act(async () => { await registry.hydrateActivities(["loupist-quality"]); });
    await act(async () => {});
    expect({
      generation: session!.getSnapshot().terminalGeneration[threadId],
      holdBeforePoll,
      prompts: requests.mock.calls.map(([request]) => request.prompt),
    }).toEqual({
      generation: 1,
      holdBeforePoll: expect.stringContaining("Waiting for another task"),
      prompts: ["First instruction", "Fresh explicit instruction", "Fresh explicit instruction"],
    });
  } finally {
    bridge.setStreamDelay(0);
  }
});
