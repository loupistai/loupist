import type { DraftAttachment } from "../../contracts/workspace";
import { headerAction } from "../renderApp";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { App } from "../../App";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { mockAssetId } from "../../bridge/mock/assets";
import userEvent from "@testing-library/user-event";
import { chooseLoupist, mainTab, newChatButton, openApp } from "../renderApp";

const composer = () => screen.getByRole("textbox", { name: "Message Loupist" });

describe("Loupist · New Chat", () => {
  it("returns to the unsent new Chat when switching back to its Loupist", async () => {
    const user = userEvent.setup();
    const bridge = await openApp();
    const create = vi.spyOn(bridge, "chatCreate");
    await user.click(newChatButton());
    await user.type(composer(), "Compare the next earnings report");
    await chooseLoupist(user, "Contrarian Value");
    await screen.findByRole("heading", { name: "Bot" });
    expect(composer()).toHaveValue("");
    await chooseLoupist(user, "Quality Compounder");
    await user.click(newChatButton());
    expect(await screen.findByRole("heading", { name: "Untitled research session", level: 1 })).toBeVisible();
    expect(composer()).toHaveValue("Compare the next earnings report");
    expect(create).not.toHaveBeenCalled();
  });

  it("lands on Bot's greeting, whose questions fill the composer, and a new Chat offers only questions", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const create = vi.spyOn(bridge, "chatCreate");
    render(<App bridge={bridge} />);
    expect(await screen.findByRole("heading", { name: "Bot" })).toBeVisible();
    const greeting = await screen.findByRole("region", { name: "Quality Compounder greets you" });
    await waitFor(() => expect(greeting).toHaveAttribute("aria-busy", "false"));
    // A new user's cards are first steps; with assets followed they are questions.
    const ask = within(within(greeting).getByRole("region", { name: /^(Start here|Suggested questions)$/ })).getAllByRole("button")
      .find((button) => button.dataset.ask === "markets" || button.dataset.ask === "status")!;
    await user.click(ask);
    // The card names the question; the composer gets it as the user's own request.
    expect((composer() as HTMLTextAreaElement).value).toMatch(ask.dataset.ask === "markets" ? /^What matters in markets this week\? List the dates and figures to watch\.$/ : /^Where does .+ stand\? /);
    // The Thread already exists, so writing in it never creates a Chat.
    await user.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText("Response complete.");
    expect(create).not.toHaveBeenCalled();
    // The first message replaces the greeting; nothing about setup stays under the conversation.
    expect(screen.queryByRole("region", { name: "Quality Compounder greets you" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Get set up" })).not.toBeInTheDocument();

    await user.click(newChatButton());
    const questions = await screen.findByRole("region", { name: "You could ask" });
    expect(screen.queryByRole("region", { name: "Quality Compounder greets you" })).not.toBeInTheDocument();
    await user.click(within(questions).getAllByRole("button")[0]!);
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(create).toHaveBeenCalledWith({ loupist_id: "loupist-quality" }));
  });

  it("shows the followed asset's stored price with its date and provider", async () => {
    const user = userEvent.setup();
    const bridge = await openApp();
    const assetId = mockAssetId("NVIDIA");
    bridge.assets.installAsset({ assetId, name: "NVIDIA" });
    bridge.assets.installPrice("loupist-quality", assetId, { price: { value: 162.85, date: "2026-11-13", currency: "USD", currencySource: "result", provider: "yfinance", sourceUrl: null, dataset: { dataset_id: "chat-empty", revision: 1, digest: "test" } } });
    await user.click(screen.getByRole("button", { name: "Bot" }));
    const greeting = await screen.findByRole("region", { name: "Quality Compounder greets you" });
    expect(within(greeting).getByRole("button", { name: /Where NVIDIA stands/ })).toBeVisible();
    const tile = await within(greeting).findByRole("button", { name: "Open NVIDIA" });
    expect(tile).toHaveTextContent("$162.85");
    expect(tile).toHaveTextContent("As of Nov 13 · Yahoo Finance");
  });

  it("opens model settings and the central Loupist page while preserving the draft", async () => {
    const user = userEvent.setup();
    await openApp();
    await user.type(composer(), "Keep this question");
    await user.click(screen.getByRole("button", { name: /Model settings for this message/ }));
    await user.click(screen.getByRole("menuitem", { name: "Manage AI accounts" }));
    expect(await screen.findByRole("heading", { name: "AI accounts", level: 1 })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.queryByRole("button", { name: "Chat defaults for this Loupist" })).toBeNull();
    await user.click(headerAction("Loupist settings"));
    expect(await screen.findByRole("textbox", { name: "Name" })).toHaveValue("Quality Compounder");
    await user.click(screen.getByRole("button", { name: "Chat defaults" }));
    expect(await screen.findByRole("switch", { name: "Remember new conversations" })).toBeVisible();
    await user.click(await mainTab(/Chat/));
    expect(composer()).toHaveValue("Keep this question");
    await user.type(composer(), " /");
    expect(screen.queryByRole("option", { name: "Manage skills and connections" })).toBeNull();
  });

  it("keeps a stored attachment when its read finishes after the first send creates the chat", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const empty = { loupist_id: "loupist-quality", thread_id: "__empty-chat__" };
    await bridge.chatDraftFilesWrite(empty, [{ id: "stored-file", filename: "stored.txt", mediaType: "text/plain", url: "data:text/plain;base64,aGk=" }]);
    const nativeRead = bridge.chatDraftFilesRead.bind(bridge);
    let release!: () => void;
    let markStarted!: () => void;
    const releaseRead = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    vi.spyOn(bridge, "chatDraftFilesRead").mockImplementation(async (identity) => {
      if (identity.thread_id !== empty.thread_id) return nativeRead(identity);
      const files = await nativeRead(identity);
      markStarted();
      await releaseRead;
      return files;
    });
    const outgoing = vi.spyOn(bridge, "chatSend");
    await openApp(bridge);
    await user.click(newChatButton());
    await started;
    await user.type(composer(), "Text before the restored files load");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(outgoing).toHaveBeenCalledOnce());
    expect(outgoing.mock.calls[0]?.[0].attachments ?? []).toHaveLength(0);
    const saved = { ...empty, thread_id: outgoing.mock.calls[0]![0].thread_id };
    await act(async () => { release(); });
    await waitFor(async () => expect(await nativeRead(empty)).toEqual([]));
    expect((await nativeRead(saved)).map((file) => file.filename)).toEqual(["stored.txt"]);
    expect(screen.getByRole("button", { name: "Remove stored.txt" })).toBeVisible();
  });

  it("moves a newer attachment despite an earlier failed empty-draft read", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const empty = { loupist_id: "loupist-quality", thread_id: "__empty-chat__" };
    const nativeRead = bridge.chatDraftFilesRead.bind(bridge);
    let failed = false;
    let markSeen!: () => void;
    const seenRead = new Promise<void>((resolve) => { markSeen = resolve; });
    vi.spyOn(bridge, "chatDraftFilesRead").mockImplementation(async (identity) => {
      if (identity.thread_id !== empty.thread_id || failed) return nativeRead(identity);
      failed = true;
      markSeen();
      throw new Error("temporary source read failure");
    });
    let releaseCreate!: () => void;
    const gateCreate = new Promise<void>((resolve) => { releaseCreate = resolve; });
    const nativeCreate = bridge.chatCreate.bind(bridge);
    const create = vi.spyOn(bridge, "chatCreate").mockImplementationOnce(async (request) => {
      await gateCreate;
      return nativeCreate(request);
    });
    const outgoing = vi.spyOn(bridge, "chatSend");
    await openApp(bridge);
    await user.click(newChatButton());
    await seenRead;
    await user.type(composer(), "Create the thread");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(create).toHaveBeenCalledOnce());
    await user.upload(screen.getByLabelText("Upload files"), new File(["data"], "next-turn.txt", { type: "text/plain" }));
    await screen.findByRole("button", { name: "Remove next-turn.txt" });
    await waitFor(async () => expect((await nativeRead(empty)).map((file) => file.filename)).toEqual(["next-turn.txt"]));
    await act(async () => { releaseCreate(); });
    await waitFor(() => expect(outgoing).toHaveBeenCalledOnce());
    const saved = { ...empty, thread_id: outgoing.mock.calls[0]![0].thread_id };
    expect(outgoing.mock.calls[0]?.[0].attachments ?? []).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Remove next-turn.txt" })).toBeVisible();
    expect({
      saved: (await nativeRead(saved)).map((file) => file.filename),
      empty: (await nativeRead(empty)).map((file) => file.filename),
    }).toEqual({ saved: ["next-turn.txt"], empty: [] });
  });

  it("recovers a pre-existing attachment on promotion after a single source read failure", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const empty = { loupist_id: "loupist-quality", thread_id: "__empty-chat__" };
    const stored = { id: "restored", filename: "stored.txt", mediaType: "text/plain", url: "data:text/plain;base64,aGk=" };
    await bridge.chatDraftFilesWrite(empty, [stored]);
    const nativeRead = bridge.chatDraftFilesRead.bind(bridge);
    let failed = false;
    const read = vi.spyOn(bridge, "chatDraftFilesRead").mockImplementation(async (identity) => {
      if (identity.thread_id === empty.thread_id && !failed) {
        failed = true;
        throw new Error("one transient source read failure");
      }
      return nativeRead(identity);
    });
    const outgoing = vi.spyOn(bridge, "chatSend");
    await openApp(bridge);
    await user.click(newChatButton());
    await waitFor(() => expect(failed).toBe(true));
    await user.type(composer(), "First text only");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(outgoing).toHaveBeenCalledOnce());
    const saved = { ...empty, thread_id: outgoing.mock.calls[0]![0].thread_id };
    expect(outgoing.mock.calls[0]?.[0].attachments ?? []).toEqual([]);
    await waitFor(() => expect(read.mock.calls.some(([identity]) => identity.thread_id === saved.thread_id)).toBe(true));
    const visibleInSaved = Boolean(screen.queryByRole("button", { name: "Remove stored.txt" }));
    await user.click(newChatButton());
    await waitFor(() => expect(read.mock.calls.filter(([identity]) => identity.thread_id === empty.thread_id).length).toBeGreaterThanOrEqual(2));
    await act(async () => {});
    expect({
      saved: (await nativeRead(saved)).map((file) => file.filename),
      empty: (await nativeRead(empty)).map((file) => file.filename),
      visibleInSaved,
      visibleOnFresh: Boolean(screen.queryByRole("button", { name: "Remove stored.txt" })),
    }).toEqual({ saved: ["stored.txt"], empty: [], visibleInSaved: true, visibleOnFresh: false });
  });

  it.each(["successful retry", "failed retry"])("keeps later edits with the correct chat and the fresh chat empty after a %s", async (mode) => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const empty = { loupist_id: "loupist-quality", thread_id: "__empty-chat__" };
    const stored = { id: "restored", filename: "original.txt", mediaType: "text/plain", url: "data:text/plain;base64,aGk=" };
    await bridge.chatDraftFilesWrite(empty, [stored]);
    const nativeRead = bridge.chatDraftFilesRead.bind(bridge);
    let releaseRetry!: (files: DraftAttachment[]) => void;
    let rejectRetry!: (reason: unknown) => void;
    const retry = new Promise<DraftAttachment[]>((resolve, reject) => { releaseRetry = resolve; rejectRetry = reject; });
    let emptyReads = 0;
    const read = vi.spyOn(bridge, "chatDraftFilesRead").mockImplementation(async (identity) => {
      if (identity.thread_id === empty.thread_id) {
        emptyReads += 1;
        if (emptyReads === 1) throw new Error("first read failed");
        if (emptyReads === 2) return retry;
      }
      return nativeRead(identity);
    });
    const outgoing = vi.spyOn(bridge, "chatSend");
    await openApp(bridge);
    await user.click(newChatButton());
    await waitFor(() => expect(emptyReads).toBe(1));
    await user.type(composer(), "First text only");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(outgoing).toHaveBeenCalledOnce());
    await waitFor(() => expect(emptyReads).toBe(2));
    const saved = { ...empty, thread_id: outgoing.mock.calls[0]![0].thread_id };
    await user.upload(screen.getByLabelText("Upload files"), new File(["new"], "new.txt", { type: "text/plain" }));
    await screen.findByRole("button", { name: "Remove new.txt" });
    await act(async () => {
      if (mode === "successful retry") releaseRetry([stored]);
      else rejectRetry(new Error("second read failed"));
    });
    await waitFor(async () => expect((await nativeRead(saved)).map((file) => file.filename)).toEqual(["new.txt"]));
    const warned = Boolean(screen.queryByText("Could not save draft attachments on this computer."));
    await user.click(newChatButton());
    await waitFor(() => expect(read.mock.calls.filter(([identity]) => identity.thread_id === empty.thread_id).length).toBeGreaterThanOrEqual(3));
    await act(async () => {});
    const tray = Boolean(screen.queryByRole("button", { name: "Remove original.txt" }));
    const persistedEmpty = (await nativeRead(empty)).map((file) => file.filename);
    const persistedSaved = (await nativeRead(saved)).map((file) => file.filename);
    await user.type(composer(), "Ask an unrelated question");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(outgoing).toHaveBeenCalledTimes(2));
    const attachedToDifferentChat = outgoing.mock.calls[1]![0].attachments?.map((file) => file.filename) ?? [];
    expect(outgoing.mock.calls[1]![0].thread_id).not.toBe(saved.thread_id);
    expect({ warned, freshFile: tray, empty: persistedEmpty, saved: persistedSaved, attachedToDifferentChat }).toEqual({
      warned: false, freshFile: false, empty: [], saved: ["new.txt"], attachedToDifferentChat: [],
    });
  });
});
