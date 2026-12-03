import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { chooseLoupist, mainTab, newChatButton, openApp } from "../renderApp";

type User = ReturnType<typeof userEvent.setup>;
const composer = () => screen.getByRole("textbox", { name: "Message Loupist" });
async function attachSource(user: User) {
  await user.click(await mainTab(/World/));
  await user.click(await screen.findByRole("button", { name: "Library" }));
  await user.click(await screen.findByRole("tab", { name: "Sources" }));
  await user.click(await screen.findByRole("button", { name: /RFC 9110 HTTP semantics/ }));
  await user.click(await screen.findByRole("button", { name: "Add to question" }));
}
async function discussLens(user: User) {
  await user.click(await mainTab(/Lens/));
  const lens = await screen.findByRole("region", { name: /’s Lens$/ });
  await user.click(await within(lens).findByRole("button", {name:/Compare independent accounts/}));
  await user.click(await within(lens).findByRole("button", { name: "Ask Bot to revise" }));
}

describe("World and Lens in the single Chat flow", () => {
  it("opens a World reader's original in the default browser without leaving a Chat tab queued", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const url = "https://issuer.example/filing";
    const read = bridge.knowledgeSourceRead.bind(bridge);
    vi.spyOn(bridge, "knowledgeSourceRead").mockImplementation(async request => ({ ...await read(request), originLabel: url }));
    const external = vi.spyOn(bridge, "openExternalUrl").mockRejectedValueOnce(new Error("Browser unavailable"));
    const panel = vi.spyOn(bridge, "browserTabOpen");
    await openApp(bridge);
    await user.click(await mainTab(/World/));
    await user.click(await screen.findByRole("button", { name: "Library" }));
    await user.click(await screen.findByRole("tab", { name: "Sources" }));
    await user.click(await screen.findByRole("button", { name: /RFC 9110 HTTP semantics/ }));
    const link = await screen.findByRole("button", { name: /Open original/ });
    expect(link.querySelector(".lucide-external-link")).toBeInTheDocument();
    await user.click(link);
    await waitFor(() => expect(external).toHaveBeenCalledExactlyOnceWith(url));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Couldn’t open the link in your browser.");
    expect(alert).toHaveTextContent(url);
    await user.click(screen.getByRole("button", { name: "How should we read the margin decline?" }));
    expect(screen.queryByLabelText("Side panel")).toBeNull();
    expect(panel).not.toHaveBeenCalled();
  });

  it("opens a Lens prose link in the default browser without leaving a Chat tab queued", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const url = "https://issuer.example/method";
    const read = bridge.knowledgeLensRead.bind(bridge);
    vi.spyOn(bridge, "knowledgeLensRead").mockImplementation(async request => {
      const page = await read(request);
      if (page.body.kind === "method" && page.body.sections[0]) {
        page.body.sections[0].markdown = `Read the [source method](${url}).`;
      }
      return page;
    });
    const external = vi.spyOn(bridge, "openExternalUrl").mockResolvedValue(undefined);
    const panel = vi.spyOn(bridge, "browserTabOpen");
    await openApp(bridge);
    await user.click(await mainTab(/Lens/));
    const lens = await screen.findByRole("region", { name: /’s Lens$/ });
    await user.click(await within(lens).findByRole("button", { name: /Compare independent accounts/ }));
    await user.click(await within(lens).findByRole("link", { name: "source method" }));
    await waitFor(() => expect(external).toHaveBeenCalledExactlyOnceWith(url));
    await user.click(screen.getByRole("button", { name: "How should we read the margin decline?" }));
    expect(screen.queryByLabelText("Side panel")).toBeNull();
    expect(panel).not.toHaveBeenCalled();
  });

  it("attaches an exact source from World to the Bot draft and sends it only with the next message", async () => {
    const user = userEvent.setup();
    const bridge = await openApp();
    const create = vi.spyOn(bridge, "chatCreate");
    const chatSend = vi.spyOn(bridge, "chatSend");
    await user.click(screen.getByRole("button", { name: "Bot" }));
    await user.type(composer(), "Keep my draft");
    await attachSource(user);
    expect((composer() as HTMLTextAreaElement).value).toContain("Keep my draft");
    expect(document.querySelector('.composer-prompt-highlight [data-inline-reference="source"], .composer-prompt-highlight [data-inline-reference="source_span"]')).toHaveTextContent("RFC 9110");
    expect(composer()).toHaveFocus();
    expect(screen.getByRole("list", { name: "Added to this message" })).toHaveTextContent("RFC 9110");
    expect(create).not.toHaveBeenCalled();
    expect(chatSend).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(chatSend).toHaveBeenCalledOnce());
    expect(chatSend.mock.calls[0][0]).toEqual(expect.objectContaining({ thread_id: "home-loupist-quality", pins: [expect.objectContaining({ kind: "source", objectId: "source-rfc-9110" })] }));
  });

  it("routes World source handoff to Bot without creating a new Research session", async () => {
    const user = userEvent.setup();
    const bridge = await openApp();
    const create = vi.spyOn(bridge, "chatCreate");
    const chatSend = vi.spyOn(bridge, "chatSend");
    await user.click(newChatButton());
    await attachSource(user);
    expect(create).not.toHaveBeenCalled();
    await user.type(composer(), "Read this source");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(chatSend).toHaveBeenCalledOnce());
    expect(create).not.toHaveBeenCalled();
    expect(chatSend.mock.calls[0][0]).toEqual(expect.objectContaining({ thread_id: "home-loupist-quality", pins: [expect.objectContaining({ objectId: "source-rfc-9110" })] }));
  });

  it("isolates and restores unsent text, files and references across Chats and Loupists", async () => {
    const user = userEvent.setup();
    await openApp();
    await user.click(screen.getByRole("button", { name: "Bot" }));
    await user.type(composer(), "First draft");
    await user.upload(screen.getByLabelText("Upload files"), new File(["source"], "draft.txt", { type: "text/plain" }));
    await screen.findByRole("button", { name: "Remove draft.txt" });
    await screen.findByRole("button", { name: "Remove draft.txt" });
    await attachSource(user);
    const firstDraft = (composer() as HTMLTextAreaElement).value;
    expect(firstDraft).toContain("First draft");
    await user.click(newChatButton());
    expect(composer()).toHaveValue("");
    expect(screen.queryByRole("list", { name: "Added to this message" })).toBeNull();
    await user.type(composer(), "Second draft");
    await user.click(screen.getByRole("button", { name: "Bot" }));
    expect(composer()).toHaveValue(firstDraft);
    expect(screen.getByRole("list", { name: "Added to this message" })).toHaveTextContent("RFC 9110");
    await chooseLoupist(user, "Contrarian Value");
    expect(composer()).toHaveValue("");
    expect(screen.queryByRole("list", { name: "Added to this message" })).toBeNull();
    await chooseLoupist(user, "Quality Compounder");
    await user.click(screen.getByRole("button", { name: "Bot" }));
    expect(composer()).toHaveValue(firstDraft);
    expect(screen.getByRole("button", { name: "Remove draft.txt" })).toBeVisible();
  });

  it("queues attached references for the next response instead of steering the live one", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    await openApp(bridge);
    const steer = vi.spyOn(bridge, "chatSteer");
    const chatSend = vi.spyOn(bridge, "chatSend");
    const resume = bridge.pauseChatStreams();
    try {
      await user.click(screen.getByRole("button", { name: "Bot" }));
      fireEvent.change(composer(), { target: { value: "Start research" } });
      await user.click(screen.getByRole("button", { name: "Send" }));
      await screen.findByRole("button", { name: "Stop response" });
      await attachSource(user);
      await user.type(composer(), "Include this source");
      await user.keyboard("{Enter}");
      expect(steer).not.toHaveBeenCalled();
      expect(screen.queryByLabelText("Pending chat instructions")).toBeNull();
      const log = screen.getByRole("log", { name: "Conversation" });
      expect(log.querySelector("[data-bot-queued]")).toHaveTextContent("Include this source");
      expect(chatSend).toHaveBeenCalledOnce();
      await user.click(screen.getByRole("button", { name: "Stop response" }));
    } finally { resume(); }
  });

  it("opens a page's source link at its exact Source and returns to the page", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const catalog = await bridge.knowledgeCatalog({ loupistId: "loupist-quality" });
    const source = catalog.sources[0];
    const read = vi.spyOn(bridge, "knowledgeSourceRead");
    await openApp(bridge);
    await user.click(await mainTab(/Lens/));
    await user.click(await screen.findByRole("button", { name: /^TCP, Topic/ }));
    const overview = (await screen.findByRole("heading", { name: "Overview" })).closest("section")!;
    await user.click(within(overview).getByText("Sources 1"));
    await user.click(within(overview).getByRole("link", { name: source.title }));
    expect(await screen.findByRole("button", { name: "Add to question" })).toBeVisible();
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ recordId: source.recordId, revisionId: source.revisionId }));
    const page = screen.getByRole("region", { name: /’s Lens$/ });
    await user.click(within(page).getByRole("button", { name: /Back to/ }));
    expect(await screen.findByRole("heading", { name: "Overview" })).toBeVisible();
  });

  it("appends a Lens revision question once without replacing or sending the draft", async () => {
    const user = userEvent.setup();
    const bridge = await openApp();
    const chatSend = vi.spyOn(bridge, "chatSend");
    await user.click(screen.getByRole("button",{name:"Bot"}));
    await user.type(composer(), "Keep this research question.");
    await discussLens(user);
    const first = (composer() as HTMLTextAreaElement).value;
    expect(first).toContain("Keep this research question.");
    expect(first).not.toContain("Discuss this Lens:");
    expect(document.querySelector('.composer-prompt-highlight [data-inline-reference="lens"]')).toHaveTextContent("Compare independent accounts");
    await discussLens(user);
    expect(composer()).toHaveValue(first);
    expect(chatSend).not.toHaveBeenCalled();
  });
});
