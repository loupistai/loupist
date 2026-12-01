import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { openApp } from "../renderApp";

const composer = () => screen.getByRole("textbox", { name: "Message Loupist" });
const userMessages = () => [...document.querySelectorAll<HTMLElement>("article.message.user")];
const shown = (text: string) => userMessages().some((article) => article.textContent?.includes(text));
const waitForReply = () => waitFor(() => {
  expect(screen.queryByRole("button", { name: /^(Stop response|Skip saving)$/u })).not.toBeInTheDocument();
}, { timeout: 30_000 });

describe("Loupist · Edit forks (X18)", () => {
  it("edits a sent message into a new version and switches back to the earlier one", async () => {
    const user = userEvent.setup();
    const bridge = await openApp();
    const send = vi.spyOn(bridge, "chatSend");
    await user.type(composer(), "Why did the margin fall?");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(shown("Why did the margin fall?")).toBe(true));
    await waitForReply();

    const [request] = send.mock.calls[0]!;
    const workspace = await bridge.loupistSelect(request.loupist_id);
    const thread = workspace.threads.find(({ id }) => id === request.thread_id)!;
    const stored = thread.messages.find((message) => message.role === "user" && message.content === "Why did the margin fall?")!;
    const original = userMessages().find((article) => article.textContent?.includes("Why did the margin fall?"))!;
    await user.click(within(original).getByRole("button", { name: "Edit message" }));
    expect(screen.getByText("Editing your message. Sending keeps the earlier version.")).toBeVisible();
    await user.clear(composer());
    await user.type(composer(), "Is the margin decline temporary?");
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(send).toHaveBeenNthCalledWith(2, expect.objectContaining({
      edit_message_id: stored.id,
      prompt: "Is the margin decline temporary?",
    }), expect.any(Function)));
    await waitFor(() => expect(shown("Is the margin decline temporary?")).toBe(true));
    // The original message is set aside as an earlier version, not shown.
    expect(shown("Why did the margin fall?")).toBe(false);
    await waitForReply();

    const editedWorkspace = await bridge.loupistSelect(request.loupist_id);
    const savedEdit = editedWorkspace.threads.find(({ id }) => id === request.thread_id)!.messages
      .find((message) => message.role === "user" && message.content === "Is the margin decline temporary?")!;
    const earlier = await waitFor(() => {
      const edited = userMessages().find((article) => article.textContent?.includes("Is the margin decline temporary?"))!;
      expect(edited).toHaveAttribute("data-message-id", savedEdit.id);
      return within(edited).getByRole("button", { name: "Earlier version" });
    });
    await user.click(earlier);
    await waitFor(() => expect(shown("Why did the margin fall?")).toBe(true));
    expect(shown("Is the margin decline temporary?")).toBe(false);
    const restored = userMessages().find((article) => article.textContent?.includes("Why did the margin fall?"))!;
    expect(within(restored).getByRole("button", { name: "Later version" })).toBeVisible();
    // Two full mock replies stream in this test; under a loaded suite that takes longer than the default.
  }, 60_000);

  it("cancels an edit back to an empty message that keeps focus", async () => {
    const user = userEvent.setup();
    await openApp(new MockLoupistBridge({ delay_ms: 0 }));
    await user.type(composer(), "Why did the margin fall?");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument(), { timeout: 30_000 });
    const original = userMessages().find((article) => article.textContent?.includes("Why did the margin fall?"))!;
    await user.click(within(original).getByRole("button", { name: "Edit message" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText("Editing your message. Sending keeps the earlier version.")).toBeNull();
    expect(composer()).toHaveValue("");
    await waitFor(() => expect(composer()).toHaveFocus());
  }, 60_000);
});
