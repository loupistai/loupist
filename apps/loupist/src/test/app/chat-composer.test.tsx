import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { createOwnedMockChatBridge } from "../mockChatFixture";
import { newChatButton, openApp, privateChatOn, togglePrivateChat } from "../renderApp";

type User = ReturnType<typeof userEvent.setup>;
const composer = () => screen.getByRole("textbox", { name: "Message Loupist" });
const modelMenuButton = () => screen.getByRole("button", { name: /Model settings for this message/ });
const chooseModelOption = async (user: User, name: string | RegExp) => {
  await user.click(modelMenuButton());
  if (!screen.queryByRole("menuitemradio", { name })) await user.click(screen.getByRole("menuitem", { name: "Advanced" }));
  await user.click(await screen.findByRole("menuitemradio", { name }));
  await user.keyboard("{Escape}");
};
const send = async (user: User, text: string) => {
  await user.type(composer(), text);
  await user.click(screen.getByRole("button", { name: "Send" }));
};

describe("Loupist · Chat composer", () => {
  it("shows the finished deep research report and Keep learning in the live Chat", async () => {
    const user = userEvent.setup();
    await openApp();
    await user.click(screen.getByRole("button", { name: "Add to this message" }));
    await user.click(await screen.findByRole("menuitem", { name: /^Deep research/ }));
    await send(user, "Review inventory and write a Markdown document.");

    const openReport = await screen.findByRole("button", { name: "Open report" });
    const outcome = openReport.closest<HTMLElement>("[data-deep-research-after]")!;
    expect(outcome).toHaveAttribute("data-outcome", "finished");
    expect(within(outcome).getByText("Research note")).toBeVisible();
    expect(openReport).toBeEnabled();
    expect(within(outcome).getByRole("button", { name: "Keep learning about this" })).toBeEnabled();
  });

  it("keeps a saved Chat with Memory writes disabled private when sending", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const workspace = await bridge.loupistSelect("loupist-quality");
    workspace.threads[0].update_memory = false;
    vi.spyOn(bridge, "loupistSelect").mockResolvedValue(workspace);
    const chatSend = vi.spyOn(bridge, "chatSend");
    await openApp(bridge);
    expect(privateChatOn()).toBe(true);
    await send(user, "Keep this research private");
    await waitFor(() => expect(chatSend).toHaveBeenCalled());
    expect(chatSend.mock.calls[0][0]).toMatchObject({ use_memory: false, update_memory: false });
  });

  it("does not submit while an IME composition is active", async () => {
    const user = userEvent.setup();
    const bridge = await openApp();
    const chatSend = vi.spyOn(bridge, "chatSend");
    await user.type(composer(), "Composed input");
    fireEvent.keyDown(composer(), { key: "Enter", code: "Enter", isComposing: true, keyCode: 229 });
    expect(chatSend).not.toHaveBeenCalled();
    expect(composer()).toHaveValue("Composed input");
  });

  it("steers the active response and sends an explicit follow-up afterwards", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const release = bridge.pauseChatStreams();
    try {
      const chatSteer = vi.spyOn(bridge, "chatSteer");
      const chatSend = vi.spyOn(bridge, "chatSend");
      await openApp(bridge);
      await send(user, "Start the long analysis");
      await screen.findByRole("button", { name: "Stop response" });
      expect(screen.queryByRole("button", { name: "Guide now" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Queue next" })).toBeNull();

      await user.type(composer(), "Focus on downside risk");
      await user.click(screen.getByRole("button", { name: "Guide now" }));
      await waitFor(() => expect(chatSteer).toHaveBeenCalledWith(expect.objectContaining({ prompt: "Focus on downside risk", thread_id: "thread-margin" })));
      expect(composer()).toHaveValue("");
      const delivered = await screen.findByText("Focus on downside risk");
      expect(delivered.closest(".message.user")).toHaveAttribute("data-steer-state", "delivered");
      expect(screen.getByText("Guidance applied")).toHaveAttribute("aria-live", "polite");

      await user.type(composer(), "Queue this next");
      await user.click(screen.getByRole("button", { name: "Queue next" }));
      const queue = screen.getByLabelText("Pending chat instructions");
      expect(within(queue).getByText("Queue this next")).toBeVisible();
      expect(chatSend).toHaveBeenCalledTimes(1);
      release();
      await waitFor(() => expect(chatSend).toHaveBeenCalledTimes(2), { timeout: 15_000 });
      expect(chatSend.mock.calls[1][0]).toMatchObject({ prompt: "Queue this next" });
      expect(chatSteer).toHaveBeenCalledTimes(1);
    } finally {
      release();
    }
  });

  it.each([false, true])("restores an instruction stopped before delivery without replacing a newer draft (%s)", async (newerDraft) => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const release = bridge.pauseChatStreams();
    try {
      let rejectSteer!: (cause: unknown) => void;
      const steer = vi.spyOn(bridge, "chatSteer").mockImplementation(() => new Promise((_resolve, reject) => { rejectSteer = reject; }));
      const stop = bridge.chatAbort.bind(bridge);
      vi.spyOn(bridge, "chatAbort").mockImplementation(async (runId) => {
        await stop(runId);
        rejectSteer({ code: "conflict", message: "The reply ended before delivery." });
      });
      await openApp(bridge);
      await send(user, "Start an inventory review");
      await screen.findByRole("button", { name: "Stop response" });
      await user.type(composer(), "Check inventory days");
      await user.keyboard("{Enter}");
      await waitFor(() => expect(steer).toHaveBeenCalledOnce());
      expect(composer()).toHaveValue("");
      expect(composer()).toHaveFocus();
      expect(screen.getByText("Queued · applies next step").closest(".message.user")).toHaveAttribute("data-steer-state", "queued");
      const guide = screen.getByRole("button", { name: "Guide now" });
      expect(guide).toBeDisabled();
      expect(guide).toHaveAttribute("aria-busy", "true");
      if (newerDraft) await user.type(composer(), "Read the next filing");
      await user.click(screen.getByRole("button", { name: "Stop response" }));
      if (newerDraft) {
        expect(await screen.findByText("Not sent before the reply ended: Check inventory days")).toBeVisible();
        expect(composer()).toHaveValue("Read the next filing");
        await user.click(screen.getByRole("button", { name: "Restore" }));
      }
      await waitFor(() => expect(composer()).toHaveValue(newerDraft ? "Read the next filing\n\nCheck inventory days" : "Check inventory days"));
      expect(document.querySelector("[data-steer-state]")).toBeNull();
      expect(document.querySelector(".composer-unsent-steer")).toHaveTextContent("Reply ended before this applied — restored to your draft.");
      await user.click(screen.getByRole("button", { name: "Dismiss" }));
      expect(composer()).toHaveFocus();
      expect(document.querySelector(".composer-unsent-steer")).toBeNull();
    } finally {
      release();
    }
  });

  it("freezes queued model settings, Memory authority and files before later composer changes", async () => {
    const user = userEvent.setup();
    const bridge = createOwnedMockChatBridge();
    const finishFirstTurn = bridge.pauseChatStreams();
    const chatSend = vi.spyOn(bridge, "chatSend");
    await openApp(bridge);
    await send(user, "Start analysis");
    await screen.findByRole("button", { name: "Stop response" });
    await togglePrivateChat();
    await chooseModelOption(user, "Max");
    await user.upload(screen.getByLabelText("Upload files"), new File(["original attachment"], "queued.txt", { type: "text/plain" }));
    await screen.findByRole("button", { name: "Remove queued.txt" });
    await screen.findByText("queued.txt");
    await user.type(composer(), "Use this next");
    await user.click(screen.getByRole("button", { name: "Queue next" }));
    expect(within(screen.getByLabelText("Pending chat instructions")).getByText(/Memory off/)).toHaveTextContent("1 file");
    await togglePrivateChat();
    await chooseModelOption(user, "Medium");
    finishFirstTurn();
    await waitFor(() => expect(chatSend).toHaveBeenCalledTimes(2), { timeout: 15_000 });
    expect(chatSend.mock.calls[1][0]).toMatchObject({
      prompt: "Use this next", use_memory: false, update_memory: false, thinking_level: "max",
      attachments: [{ filename: "queued.txt", media_type: "text/plain" }],
    });
  });

  it("retains a rejected submission with its files and settings while keeping the newer draft", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    let rejectStart!: (error: Error) => void;
    const chatSend = vi.spyOn(bridge, "chatSend").mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectStart = reject; }));
    await openApp(bridge);
    await togglePrivateChat();
    await user.upload(screen.getByLabelText("Upload files"), new File(["keep original"], "kept.txt", { type: "text/plain" }));
    await screen.findByRole("button", { name: "Remove kept.txt" });
    await screen.findByText("kept.txt");
    await send(user, "Rejected request");
    await waitFor(() => expect(chatSend).toHaveBeenCalledOnce());
    await user.type(composer(), "Newer unsent thought");
    rejectStart(new Error("Provider is unavailable"));
    await screen.findByRole("button", { name: "Send" });
    const queue = screen.getByLabelText("Pending chat instructions");
    expect(within(queue).getByText(/Memory off/)).toHaveTextContent("1 file");
    await user.click(within(queue).getByRole("button", { name: "Queued message actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Send queued message now" }));
    await waitFor(() => expect(chatSend).toHaveBeenCalledTimes(2));
    expect(chatSend.mock.calls[1][0]).toMatchObject({ prompt: "Rejected request", use_memory: false, update_memory: false, attachments: [{ filename: "kept.txt" }] });
    expect(composer()).toHaveValue("Newer unsent thought");
  });

  it("says only that the response stopped when nothing is queued", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 8_000 });
    await openApp(bridge);
    await send(user, "Start a long analysis");
    await user.click(await screen.findByRole("button", { name: "Stop response" }));
    const queue = await screen.findByLabelText("Pending chat instructions");
    await waitFor(() => expect(within(queue).getByRole("status").firstElementChild).toHaveTextContent(/^Response stopped\.$/));
    expect(screen.queryByText(/Queued messages were kept/)).toBeNull();
  });

  it("keeps queued follow-ups when the active response is stopped", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 8_000 });
    const chatSend = vi.spyOn(bridge, "chatSend");
    await openApp(bridge);
    await send(user, "Start a long analysis");
    await screen.findByRole("button", { name: "Stop response" });
    await user.type(composer(), "Ask this after the current turn");
    await user.keyboard("{Control>}{Enter}{/Control}");
    await user.click(screen.getByRole("button", { name: "Stop response" }));
    expect(await screen.findByText("Response stopped. Queued messages were kept.")).toBeVisible();
    expect(within(screen.getByLabelText("Pending chat instructions")).getByText("Ask this after the current turn")).toBeVisible();
    expect(chatSend).toHaveBeenCalledTimes(1);
    // The kept message is one press away, not behind its row's menu.
    await user.click(screen.getByRole("button", { name: "Send next now" }));
    await waitFor(() => expect(chatSend).toHaveBeenCalledTimes(2));
    expect(chatSend.mock.calls[1][0]).toMatchObject({ prompt: "Ask this after the current turn" });
  });

  it("adds Skills and connections from the picker and sends the mentioned connection", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    await bridge.marketplaceConnectorConfigure({ entry_id: "sec.edgar", config: { contact_email: "research@example.com" } });
    await bridge.loupistCapabilityEnable({ loupist_id: "loupist-quality", entry_id: "sec.edgar" });
    const chatSend = vi.spyOn(bridge, "chatSend");
    await openApp(bridge);
    await user.type(composer(), "@sec");
    await user.click(await screen.findByRole("option", { name: /SEC EDGAR/ }));
    await user.type(composer(), "/world");
    expect(await screen.findByRole("option", { name: /^World\b/ })).toBeVisible();
    await user.keyboard("{Enter}");
    const added = screen.getByRole("list", { name: "Added to this message" });
    expect(added).toHaveTextContent("SEC EDGAR");
    expect(screen.getByRole("list", { name: "Message modes" })).toHaveTextContent("World");
    expect(chatSend).not.toHaveBeenCalled();

    fireEvent.change(composer(), { target: { value: "$research $world @sec.edgar Samsung Electronics" } });
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(chatSend).toHaveBeenCalled());
    expect(chatSend.mock.calls[0][0]).toMatchObject({ mentioned_connection_ids: ["sec.edgar"] });
  });

  it.each(["$world", "> $lens"])("preserves explicit Memory settings when the prompt contains %s", async (selection) => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const chatSend = vi.spyOn(bridge, "chatSend");
    await openApp(bridge);
    await togglePrivateChat();
    fireEvent.change(composer(), { target: { value: `${selection} inspect the evidence` } });
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(chatSend).toHaveBeenCalled());
    expect(chatSend.mock.calls[0][0]).toMatchObject({ prompt: `${selection} inspect the evidence`, use_memory: false, update_memory: false });
  });

  it("sends the model and performance option selected for that message", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    await bridge.providerConfigure({ provider: "anthropic", api_key: "test-key" });
    const chatSend = vi.spyOn(bridge, "chatSend");
    await openApp(bridge);
    await chooseModelOption(user, "Claude Sonnet 4.5");
    await send(user, "Use this model once");
    await waitFor(() => expect(chatSend).toHaveBeenCalledTimes(1));
    expect(chatSend.mock.calls[0][0]).toMatchObject({ model_profile_id: "anthropic/claude-sonnet-4-5", thinking_level: "medium", run_options: {} });

    await screen.findByText("Response complete.");
    await chooseModelOption(user, "GPT-5.6 Luna");
    await chooseModelOption(user, "Fast");
    await send(user, "Use the fast tier");
    await waitFor(() => expect(chatSend).toHaveBeenCalledTimes(2));
    expect(chatSend.mock.calls[1][0]).toMatchObject({ model_profile_id: "model-test", thinking_level: "medium", run_options: { performance: "fast" } });
  });

  it("keeps each chat's own model through a restart and starts a new chat on the model last sent", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    await bridge.providerConfigure({ provider: "anthropic", api_key: "test-key" });
    const chatSend = vi.spyOn(bridge, "chatSend");
    await openApp(bridge);
    // Chat A (Bot) answers with Claude.
    await user.click(screen.getByRole("button", { name: "Bot" }));
    await screen.findByRole("heading", { name: "Bot" });
    await chooseModelOption(user, "Claude Sonnet 4.5");
    await send(user, "Answer in A");
    await waitFor(() => expect(chatSend).toHaveBeenCalledTimes(1));
    await screen.findByText("Response complete.");
    // A new chat starts on the model last sent; chat B then picks GPT.
    await user.click(newChatButton());
    await screen.findByRole("heading", { name: "Untitled research session" });
    expect(modelMenuButton()).toHaveAccessibleName(/^Claude Sonnet 4\.5 · /);
    await chooseModelOption(user, "GPT-5.6 Luna");
    await send(user, "Answer in B");
    await waitFor(() => expect(chatSend).toHaveBeenCalledTimes(2));
    expect(modelMenuButton()).toHaveAccessibleName(/^GPT-5\.6 Luna · /);
    // Back in A, A's model is still Claude, and it answers with it.
    await user.click(screen.getByRole("button", { name: "Bot" }));
    await screen.findByRole("heading", { name: "Bot" });
    expect(modelMenuButton()).toHaveAccessibleName(/^Claude Sonnet 4\.5 · /);
    await send(user, "Answer in A again");
    await waitFor(() => expect(chatSend).toHaveBeenCalledTimes(3));
    expect(chatSend.mock.calls.map(([request]) => request.model_profile_id)).toEqual(["anthropic/claude-sonnet-4-5", "model-test", "anthropic/claude-sonnet-4-5"]);
    // B kept GPT.
    await user.click(await screen.findByRole("button", { name: "Answer in B" }));
    await waitFor(() => expect(modelMenuButton()).toHaveAccessibleName(/^GPT-5\.6 Luna · /));
    // The next new chat starts on Claude again, what A sent last.
    await user.click(newChatButton());
    await screen.findByRole("heading", { name: "Untitled research session" });
    expect(modelMenuButton()).toHaveAccessibleName(/^Claude Sonnet 4\.5 · /);
    // Change B without sending. A was still the last chat to send on Claude.
    await user.click(await screen.findByRole("button", { name: "Answer in B" }));
    await chooseModelOption(user, "Fast");

    cleanup();
    localStorage.clear();
    await openApp(bridge);
    await user.click(screen.getByRole("button", { name: "Bot" }));
    await waitFor(() => expect(modelMenuButton()).toHaveAccessibleName(/^Claude Sonnet 4\.5 · /));
    await user.click(await screen.findByRole("button", { name: "Answer in B" }));
    await waitFor(() => expect(modelMenuButton()).toHaveAccessibleName(/^GPT-5\.6 Luna · /));
    await user.click(modelMenuButton());
    await user.click(screen.getByRole("menuitem", { name: "Advanced" }));
    expect(await screen.findByRole("menuitemradio", { name: "Fast" })).toHaveAttribute("aria-checked", "true");
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Bot" }));
    await waitFor(() => expect(modelMenuButton()).toHaveAccessibleName(/^Claude Sonnet 4\.5 · /));
    await user.click(newChatButton());
    await screen.findByRole("heading", { name: "Untitled research session" });
    expect(modelMenuButton()).toHaveAccessibleName(/^Claude Sonnet 4\.5 · /);
  });

  it("answers with the Loupist's default once the picked model's account is disconnected, in this chat and a new one", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    await bridge.providerConfigure({ provider: "anthropic", api_key: "test-key" });
    const chatSend = vi.spyOn(bridge, "chatSend");
    await openApp(bridge);
    await chooseModelOption(user, "Claude Sonnet 4.5");
    expect(modelMenuButton()).toHaveAccessibleName(/^Claude Sonnet 4\.5 · /);
    await bridge.providerDisconnect("anthropic");
    act(() => window.dispatchEvent(new Event("focus")));
    // The control names the model now in use; nothing else is added.
    await waitFor(() => expect(modelMenuButton()).toHaveAccessibleName(/^GPT-5\.6 Luna · /));
    await send(user, "Answer in this chat");
    await waitFor(() => expect(chatSend).toHaveBeenCalledTimes(1));
    await screen.findByText("Response complete.");
    await user.click(newChatButton());
    await screen.findByRole("heading", { name: "Untitled research session" });
    expect(modelMenuButton()).toHaveAccessibleName(/^GPT-5\.6 Luna · /);
    // The pick stays dropped when the account comes back.
    await bridge.providerConfigure({ provider: "anthropic", api_key: "test-key" });
    act(() => window.dispatchEvent(new Event("focus")));
    await send(user, "Answer in a new chat");
    await waitFor(() => expect(chatSend).toHaveBeenCalledTimes(2));
    expect(chatSend.mock.calls.map(([request]) => request.model_profile_id)).toEqual(["", ""]);
    expect(modelMenuButton()).toHaveAccessibleName(/^GPT-5\.6 Luna · /);
  });

  it("moves to the Loupist's default when the picked model is hidden, and leads to account setup once no account is left", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    await bridge.providerConfigure({ provider: "anthropic", api_key: "test-key" });
    await bridge.providerConfigure({ provider: "google", api_key: "test-key" });
    // This Loupist's own default is neither the picked model nor the catalog's first one.
    const scope = { kind: "project", loupistId: "loupist-quality" } as const;
    const config = await bridge.configRead({ scope });
    await bridge.configUpdate({ scope, expectedRevision: config.revision, set: { chat: { model_profile_id: "google/google-default" } }, unset: [] });
    const chatSend = vi.spyOn(bridge, "chatSend");
    await openApp(bridge);
    await chooseModelOption(user, "Claude Sonnet 4.5");
    await bridge.modelVisibilityUpdate({ model_profile_id: "anthropic/claude-sonnet-4-5", visible_in_chat: false });
    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(modelMenuButton()).toHaveAccessibleName(/^google default · /));
    await send(user, "Still sendable");
    await waitFor(() => expect(chatSend).toHaveBeenCalledOnce());
    expect(chatSend.mock.calls[0]![0]).toMatchObject({ model_profile_id: "google/google-default" });
    await screen.findByText("Response complete.");
    for (const provider of ["anthropic", "google", "openai"]) await bridge.providerDisconnect(provider);
    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(screen.getByTestId("composer-model-menu")).toHaveAccessibleName("No AI account"));
  });

  it("keeps the exact thinking level across turns when Memory authority changes", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const chatSend = vi.spyOn(bridge, "chatSend");
    await openApp(bridge);
    await chooseModelOption(user, "Max");
    await send(user, "First turn keeps Memory enabled");
    await screen.findByText("Response complete.");
    await togglePrivateChat();
    await send(user, "Second turn disables Memory");
    await waitFor(() => expect(chatSend).toHaveBeenCalledTimes(2));
    expect(chatSend.mock.calls.map(([request]) => request.thinking_level)).toEqual(["max", "max"]);
    expect(chatSend.mock.calls[1][0]).toMatchObject({ use_memory: false, update_memory: false });
  });

  it("attaches uploaded files and pasted images to a Chat message", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    await bridge.providerConfigure({ provider: "anthropic", api_key: "test-key" });
    const chatSend = vi.spyOn(bridge, "chatSend");
    await openApp(bridge);
    await chooseModelOption(user, "Claude Sonnet 4.5");
    await user.upload(screen.getByLabelText("Upload files"), new File(["margin bridge"], "notes.txt", { type: "text/plain" }));
    await screen.findByRole("button", { name: "Remove notes.txt" });
    const chart = new File([new Uint8Array([137, 80, 78, 71])], "chart.png", { type: "image/png" });
    fireEvent.paste(composer(), { clipboardData: { items: [{ kind: "file", getAsFile: () => chart }] } });
    // Each file is read into the tray before it can go.
    await screen.findByRole("img", { name: "chart.png" });
    await screen.findByText("notes.txt");
    await send(user, "Review these inputs");
    await waitFor(() => expect(chatSend).toHaveBeenCalled());
    expect(chatSend.mock.calls[0][0]).toMatchObject({
      prompt: "Review these inputs",
      attachments: [{ filename: "notes.txt", media_type: "text/plain" }, { filename: "chart.png", media_type: "image/png" }],
    });
    // A sent image is a thumbnail that opens the lightbox; other files keep their download row.
    expect(await screen.findByRole("button", { name: "Open chart.png" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Download notes.txt" })).toBeVisible();
  });

  it("keeps the draft and image when the selected model rejects images", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const chatSend = vi.spyOn(bridge, "chatSend");
    await openApp(bridge);
    await user.upload(screen.getByLabelText("Upload files"), new File([new Uint8Array([137, 80, 78, 71])], "chart.png", { type: "image/png" }));
    await screen.findByRole("img", { name: "chart.png" });
    await send(user, "Review this chart");
    expect(await screen.findByRole("alert")).toHaveTextContent("The selected model does not accept images.");
    expect(composer()).toHaveValue("Review this chart");
    expect(screen.getByRole("img", { name: "chart.png" })).toBeVisible();
    expect(chatSend).not.toHaveBeenCalled();
  });

  it("shows the generated title for a new Chat", async () => {
    const user = userEvent.setup();
    await openApp();
    await user.click(newChatButton());
    await screen.findByRole("heading", { name: "Untitled research session" });
    await send(user, "삼성전자 실적 분석해봐");
    expect(await screen.findByRole("heading", { name: "삼성전자 실적 분석해봐" }, { timeout: 15_000 })).toBeVisible();
    expect(screen.getByRole("button", { name: /^삼성전자 실적 분석해봐$/ })).toBeVisible();
  });
});
