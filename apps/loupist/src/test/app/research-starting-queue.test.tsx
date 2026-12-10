import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { openApp } from "../renderApp";

type User = ReturnType<typeof userEvent.setup>;
const composer = () => screen.getByRole("textbox", { name: "Message Loupist" });
const conversation = () => screen.getByLabelText("Conversation");
const send = async (user: User, text: string, button = "Send") => {
  await user.type(composer(), text);
  await user.click(screen.getByRole("button", { name: button }));
};
const gate = () => {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
};

describe("an idle Research Session start", () => {
  it("draws the message in the conversation and not in Up next while chat_send is pending", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const native = bridge.chatSend.bind(bridge);
    const admission = gate();
    const chatSend = vi.spyOn(bridge, "chatSend").mockImplementationOnce(async (...args) => {
      await admission.promise;
      return native(...args);
    });
    try {
      await openApp(bridge);
      await send(user, "Hello from an idle session");
      await waitFor(() => expect(chatSend).toHaveBeenCalledOnce());
      expect(screen.queryByRole("button", { name: /Up next/ })).toBeNull();
      expect(screen.queryByRole("group", { name: "Pending chat instructions" })).toBeNull();
      expect(within(conversation()).getByText("Hello from an idle session")).toBeVisible();
      await act(async () => admission.open());
      await waitFor(() => expect(screen.getByRole("button", { name: "Stop response" })).toBeVisible());
      expect(within(conversation()).getByText("Hello from an idle session")).toBeVisible();
      expect(screen.queryByRole("button", { name: /Up next/ })).toBeNull();
    } finally {
      admission.open();
    }
  });

  it("lists only the second message in Up next while the first is still starting", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const native = bridge.chatSend.bind(bridge);
    const admission = gate();
    vi.spyOn(bridge, "chatSend").mockImplementationOnce(async (...args) => {
      await admission.promise;
      return native(...args);
    });
    try {
      await openApp(bridge);
      await send(user, "First starting message");
      await waitFor(() => expect(within(conversation()).getByText("First starting message")).toBeVisible());
      await user.type(composer(), "Second waits behind it");
      await user.click(await screen.findByRole("button", { name: "Queue next" }));
      const queue = screen.getByRole("group", { name: "Pending chat instructions" });
      expect(screen.getByRole("button", { name: /Up next/ })).toHaveTextContent("1");
      expect(within(queue).getByText("Second waits behind it")).toBeVisible();
      expect(within(queue).queryByText("First starting message")).toBeNull();
      expect(within(conversation()).getByText("First starting message")).toBeVisible();
      await act(async () => admission.open());
      await screen.findByRole("button", { name: "Stop response" });
    } finally {
      admission.open();
    }
  });

  it("returns a failed start to Up next with retry, edit, and remove", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    let rejectStart!: (error: Error) => void;
    const chatSend = vi.spyOn(bridge, "chatSend").mockImplementationOnce(() => new Promise((_resolve, reject) => {
      rejectStart = reject;
    }));
    await openApp(bridge);
    await send(user, "Rejected idle request");
    await waitFor(() => expect(chatSend).toHaveBeenCalledOnce());
    expect(screen.queryByRole("button", { name: /Up next/ })).toBeNull();
    expect(within(conversation()).getByText("Rejected idle request")).toBeVisible();
    rejectStart(new Error("Provider is unavailable"));
    const queue = await screen.findByRole("group", { name: "Pending chat instructions" });
    expect(within(queue).getByText("Rejected idle request")).toBeVisible();
    expect(within(queue).getByText(/The request was kept/)).toBeVisible();
    expect(within(queue).getByRole("button", { name: "Send next now" })).toBeVisible();
    await user.click(within(queue).getByRole("button", { name: "Queued message actions" }));
    expect(screen.getByRole("menuitem", { name: "Edit queued message" })).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Remove queued message" })).toBeVisible();
    expect(within(conversation()).queryByText("Rejected idle request")).toBeNull();
  });

  it.each(["Stop", "completion"])("holds a queued message open for editing across %s", async (settlement) => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const chatSend = vi.spyOn(bridge, "chatSend");
    const release = bridge.pauseChatStreams();
    try {
      await openApp(bridge);
      await send(user, "Start research");
      await screen.findByRole("button", { name: "Stop response" });
      await send(user, "Original follow-up", "Queue next");
      await user.click(screen.getByRole("button", { name: "Queued message actions" }));
      await user.click(screen.getByRole("menuitem", { name: "Edit queued message" }));
      const editor = screen.getByRole("textbox", { name: "Queued message text" });
      await user.clear(editor);
      await user.type(editor, "Revised follow-up");
      if (settlement === "Stop") await user.click(screen.getByRole("button", { name: "Stop response" }));
      await act(async () => release());
      await waitFor(() => expect(screen.queryByRole("button", { name: "Stop response" })).toBeNull());
      expect(editor).toHaveValue("Revised follow-up");
      expect(chatSend).toHaveBeenCalledTimes(1);
      await user.click(screen.getByRole("button", { name: "Save queued message" }));
      await waitFor(() => expect(chatSend).toHaveBeenCalledTimes(2));
      expect(within(conversation()).getByText("Revised follow-up")).toBeVisible();
      expect(within(conversation()).queryByText("Original follow-up")).toBeNull();
    } finally {
      release();
    }
  });

  it("keeps a message queued during a running reply in Up next", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const release = bridge.pauseChatStreams();
    try {
      await openApp(bridge);
      await send(user, "Running reply");
      await screen.findByRole("button", { name: "Stop response" });
      expect(screen.queryByRole("button", { name: /Up next/ })).toBeNull();
      await send(user, "Queued behind the reply", "Queue next");
      const queue = screen.getByRole("group", { name: "Pending chat instructions" });
      expect(screen.getByRole("button", { name: /Up next/ })).toHaveTextContent("1");
      expect(within(queue).getByText("Queued behind the reply")).toBeVisible();
      expect(within(queue).queryByText("Running reply")).toBeNull();
      expect(within(conversation()).getByText("Running reply")).toBeVisible();
    } finally {
      release();
    }
  });
});
