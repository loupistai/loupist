import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import i18n from "../../i18n";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import type { JournalRecord, JournalSourceRead, KnowledgeLocation, WorkingNote } from "../../types";
import { ResearchReader } from "./ResearchReader";

const note: WorkingNote = { researchId: "old-note", chatId: "deleted-chat", title: "Earlier research", markdown: "The original assumption was conditional.", changeSummary: "Saved before new evidence", recordedAtMs: 1, previousNoteIds: ["preceding-note"] };
const noteLocation: KnowledgeLocation = { loupistId: "loupist-quality", surface: "note", selection: { kind: "research", recordId: "old-note" } };
const journalLocation: KnowledgeLocation = { loupistId: "loupist-quality", surface: "note", selection: { kind: "journal", journalId: "journal-http" } };
const check: JournalRecord["check"] = { claim: "Evidence coverage will exceed one reference.", metric: "References", direction: "above", threshold: 1, byDate: "2027-01-01", confidence: 70 };
const source: JournalSourceRead["pinned"] = { receiptId: "receipt-1", recordId: "source-1", revisionId: "source-rev-1", spanId: "span-1", coverage: "included_excerpt", attribution: "Original statement" };
const deferred = <T,>() => { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; };
const setup = () => ({ bridge: new MockLoupistBridge({ delay_ms: 0 }), location: noteLocation, onOpen: vi.fn(), onAsk: vi.fn() });

it("reads the saved note and continues its original chat", async () => {
  const props = setup();
  const read = vi.spyOn(props.bridge, "knowledgeWorkingNoteRead").mockResolvedValue(note);
  render(<ResearchReader {...props} />);
  expect(await screen.findByRole("article", { name: "Saved research note" })).toHaveTextContent(note.markdown);
  expect(read).toHaveBeenCalledExactlyOnceWith({ loupistId: "loupist-quality", noteId: "old-note" });
  fireEvent.click(screen.getByRole("button", { name: "Continue chat" }));
  expect(props.onAsk).toHaveBeenCalledWith(expect.objectContaining({ kind: "research", objectId: "old-note" }), "deleted-chat");
  fireEvent.click(screen.getByRole("button", { name: "Earlier note 1" }));
  expect(props.onOpen).toHaveBeenLastCalledWith(expect.objectContaining({ surface: "note", selection: { kind: "research", recordId: "preceding-note", sectionId: undefined } }));
});

it("opens an exact journal inline with source, World, and Lens revision links", async () => {
  const props = setup();
  const read = vi.spyOn(props.bridge, "knowledgeJournalRead");
  render(<ResearchReader {...props} location={journalLocation} />);
  const journal = await screen.findByRole("article", { name: "Journal entry" });
  expect(read).toHaveBeenCalledExactlyOnceWith({ loupistId: "loupist-quality", journalId: "journal-http" });
  expect(within(journal).getByRole("region", { name: "Why" })).toHaveTextContent("The retained excerpt states the dependency.");
  fireEvent.click(screen.getByRole("button", { name: "Open source 1" }));
  expect(props.onOpen).toHaveBeenLastCalledWith(expect.objectContaining({ surface: "source", recordId: "source-pack", revisionId: "rev-source-1", selection: expect.objectContaining({ spanId: "span-status-codes" }) }));
  fireEvent.click(screen.getByRole("button", { name: "Open World version 1" }));
  expect(props.onOpen).toHaveBeenLastCalledWith(expect.objectContaining({ surface: "world", recordId: "world-protocols", revisionId: expect.any(String) }));
  fireEvent.click(screen.getByRole("button", { name: "Open Lens 1" }));
  expect(props.onOpen).toHaveBeenLastCalledWith(expect.objectContaining({ surface: "lens", recordId: "lens-compare-accounts", revisionId: "rev-lens-1" }));
  fireEvent.click(screen.getByRole("button", { name: "Open originating conversation" }));
  expect(props.onAsk).toHaveBeenCalledWith(expect.objectContaining({ kind: "journal", loupistId: "loupist-quality", objectId: "journal-http" }), "chat-quality-1");
});

it("keeps a stale draft through reload and applies it only on a separate save against the latest entry", async () => {
  const props = { ...setup(), location: journalLocation, onChanged: vi.fn() };
  const request = { loupistId: props.location.loupistId, journalId: "journal-http" };
  const read = vi.spyOn(props.bridge, "knowledgeJournalRead");
  const initial = await props.bridge.knowledgeJournalRead(request);
  const view = render(<ResearchReader {...props} />);
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  const draft = within(screen.getByRole("form", { name: "Edit journal entry" }));
  const judgment = draft.getByRole("textbox", { name: "What do you think?" });
  const reasoning = draft.getByRole("textbox", { name: "Why? (optional)" });
  const threshold = draft.getByRole("spinbutton", { name: "Threshold" });
  fireEvent.change(judgment, { target: { value: "My draft judgment" } });
  fireEvent.change(reasoning, { target: { value: "My draft reasoning" } });
  fireEvent.change(threshold, { target: { value: "45" } });

  const latest = await props.bridge.journalUpdate({ ...request, expectedUpdatedAtMs: initial.updatedAtMs, judgment: "New saved judgment", reasoning: "New saved reasoning", check: initial.check, entities: [] });
  const update = vi.spyOn(props.bridge, "journalUpdate");
  view.rerender(<ResearchReader {...props} refreshKey={1} />);
  expect(await screen.findByRole("heading", { name: latest.judgment })).toBeVisible();
  fireEvent.click(draft.getByRole("button", { name: "Save entry" }));
  expect(await draft.findByRole("alert")).toHaveTextContent("This entry changed while you were editing.");
  expect(update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ expectedUpdatedAtMs: initial.updatedAtMs }));
  expect(await props.bridge.knowledgeJournalRead(request)).toEqual(latest);

  read.mockRejectedValueOnce(new Error("Read unavailable"));
  fireEvent.click(draft.getByRole("button", { name: "Load latest entry" }));
  await waitFor(() => expect(draft.getByRole("alert")).toHaveTextContent("Couldn't load the latest entry. Your draft is still here."));
  expect(judgment).toHaveValue("My draft judgment");
  expect(reasoning).toHaveValue("My draft reasoning");
  fireEvent.submit(screen.getByRole("form", { name: "Edit journal entry" }));
  expect(update).toHaveBeenCalledTimes(1);

  fireEvent.click(draft.getByRole("button", { name: "Load latest entry" }));
  const apply = await draft.findByRole("button", { name: "Apply draft" });
  expect(judgment).toHaveValue("My draft judgment");
  expect(reasoning).toHaveValue("My draft reasoning");
  expect(threshold).toHaveValue(45);
  expect(update).toHaveBeenCalledTimes(1);
  expect(await props.bridge.knowledgeJournalRead(request)).toEqual(latest);
  expect(props.onChanged).not.toHaveBeenCalled();

  fireEvent.click(apply);
  expect(await screen.findByRole("heading", { name: "My draft judgment" })).toBeVisible();
  expect(update).toHaveBeenLastCalledWith({ ...request, expectedUpdatedAtMs: latest.updatedAtMs, judgment: "My draft judgment", reasoning: "My draft reasoning", check: { ...initial.check, threshold: 45 }, entities: latest.entities });
  expect(await props.bridge.knowledgeJournalRead(request)).toMatchObject({ judgment: "My draft judgment", reasoning: "My draft reasoning", check: { threshold: 45 } });
  expect(props.onChanged).toHaveBeenCalledOnce();
});

it("reports archive and restore failures separately and keeps Undo after a failed restore", async () => {
  const props = { ...setup(), location: journalLocation, onChanged: vi.fn() };
  const archive = vi.spyOn(props.bridge, "journalArchive").mockRejectedValueOnce(new Error("Archive failed"));
  render(<ResearchReader {...props} />);
  fireEvent.click(await screen.findByRole("button", { name: "Archive" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't archive this entry.");
  expect(screen.queryByRole("button", { name: "Undo archive" })).toBeNull();
  expect(props.onChanged).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Archive" }));
  const undo = await screen.findByRole("button", { name: "Undo archive" });
  archive.mockRejectedValueOnce(new Error("Restore failed"));
  fireEvent.click(undo);
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't restore this entry.");
  expect(undo).toBeEnabled();
  expect(props.onChanged).toHaveBeenCalledOnce();

  fireEvent.click(undo);
  expect(await screen.findByRole("button", { name: "Archive" })).toBeVisible();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(props.onOpen).not.toHaveBeenCalled();
  expect(props.onChanged).toHaveBeenCalledTimes(2);
});

it("retries the same note identity and focuses its restored reader", async () => {
  const props = setup();
  const read = vi.spyOn(props.bridge, "knowledgeWorkingNoteRead").mockRejectedValueOnce(new Error("Read unavailable")).mockResolvedValue(note);
  render(<ResearchReader {...props} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Read unavailable");
  fireEvent.click(screen.getByRole("button", { name: "Retry saved record" }));
  // Focus moves in an effect after the reader mounts, so wait for it rather than for the element alone.
  await waitFor(() => expect(screen.getByRole("article", { name: "Saved research note" })).toHaveFocus());
  expect(read).toHaveBeenCalledTimes(2);
  expect(read.mock.calls[1]).toEqual(read.mock.calls[0]);
});

it("does not show a late exact-note read in another Loupist", async () => {
  const props = setup();
  const pending = deferred<WorkingNote>();
  vi.spyOn(props.bridge, "knowledgeWorkingNoteRead").mockReturnValue(pending.promise);
  const view = render(<ResearchReader {...props} />);
  view.rerender(<ResearchReader {...props} location={{ loupistId: "loupist-value", surface: "note" }} />);
  await act(async () => pending.resolve(note));
  expect(screen.queryByText(note.markdown)).not.toBeInTheDocument();
  expect(screen.getByText("Open a research note or journal entry from Chat.")).toBeVisible();
});

it("rejects mismatched exact record and source receipt identities", async () => {
  const props = setup();
  vi.spyOn(props.bridge, "knowledgeWorkingNoteRead").mockResolvedValue({ ...note, researchId: "another-note" });
  const view = render(<ResearchReader {...props} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("The requested research note was not returned.");
  vi.spyOn(props.bridge, "knowledgeJournalRead").mockResolvedValue({ loupistId: "loupist-quality", researchId: "research", entities: [], createdAtMs: 1, updatedAtMs: 1, archived: false, inputDigest: "mock", journalId: "journal-http", check, judgment: "Saved conclusion", reasoning: "", inputs: { sources: [source], worlds: [], lenses: [], earlier: [] }, originChatId: null });
  vi.spyOn(props.bridge, "knowledgeJournalSourceRead").mockResolvedValue({ mediaType: "text/plain", byteLength: 3, text: "wrong receipt", pinned: { ...source, revisionId: "other-revision" } });
  view.rerender(<ResearchReader {...props} location={journalLocation} />);
  fireEvent.click(await screen.findByRole("button", { name: "Read saved source" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("The requested saved source was not returned.");
  expect(screen.queryByText("wrong receipt")).not.toBeInTheDocument();
});

it("retries receipt reads without reloading or replacing the saved journal", async () => {
  const props = setup();
  const readJournal = vi.spyOn(props.bridge, "knowledgeJournalRead");
  const original = props.bridge.knowledgeJournalSourceRead.bind(props.bridge);
  const readReceipt = vi.spyOn(props.bridge, "knowledgeJournalSourceRead").mockRejectedValueOnce(new Error("Receipt unavailable")).mockImplementation(original);
  render(<ResearchReader {...props} location={journalLocation} />);
  const trigger = await screen.findByRole("button", { name: "Read saved source" });
  trigger.focus();
  fireEvent.click(trigger);
  expect(await screen.findByRole("alert")).toHaveTextContent("Receipt unavailable");
  fireEvent.click(screen.getByRole("button", { name: "Retry saved source" }));
  expect(await screen.findByRole("article", { name: "Source saved with this entry" })).toHaveTextContent("three-digit integer code");
  expect(readJournal).toHaveBeenCalledTimes(1);
  expect(readReceipt).toHaveBeenCalledTimes(2);
  expect(readReceipt.mock.calls[1]).toEqual(readReceipt.mock.calls[0]);
  fireEvent.click(screen.getByRole("button", { name: "Close saved source" }));
  expect(trigger).toHaveFocus();
});

it("switches cleanly from a newer journal to an older journal and then to a working note without leaking state (P1-01)", async () => {
  const props = { ...setup(), onChanged: vi.fn() };
  const newerJournal: JournalRecord = {
    journalId: "journal-newer",
    researchId: "res-newer",
    loupistId: "loupist-quality",
    judgment: "Newer thesis A",
    reasoning: "Newer reasoning",
    entities: [],
    originChatId: null,
    createdAtMs: 5000,
    updatedAtMs: 5000,
    archived: false,
    inputDigest: "d-newer",
    inputs: { sources: [], worlds: [], lenses: [], earlier: [] },
  };
  const olderJournal: JournalRecord = {
    journalId: "journal-older",
    researchId: "res-older",
    loupistId: "loupist-quality",
    judgment: "Older thesis B",
    reasoning: "Older reasoning",
    entities: [],
    originChatId: null,
    createdAtMs: 1000,
    updatedAtMs: 1000,
    archived: false,
    inputDigest: "d-older",
    inputs: { sources: [], worlds: [], lenses: [], earlier: [] },
  };
  vi.spyOn(props.bridge, "knowledgeJournalRead").mockImplementation(async ({ journalId }) =>
    journalId === "journal-newer" ? newerJournal : olderJournal,
  );
  const archive = vi.spyOn(props.bridge, "journalArchive").mockResolvedValue({ ...olderJournal, archived: true });
  vi.spyOn(props.bridge, "knowledgeWorkingNoteRead").mockResolvedValue(note);

  const view = render(<ResearchReader {...props} location={{ loupistId: "loupist-quality", surface: "note", selection: { kind: "journal", journalId: "journal-newer" } }} />);
  expect(await screen.findByRole("heading", { name: "Newer thesis A" })).toBeVisible();

  view.rerender(<ResearchReader {...props} location={{ loupistId: "loupist-quality", surface: "note", selection: { kind: "journal", journalId: "journal-older" } }} />);
  expect(await screen.findByRole("heading", { name: "Older thesis B" })).toBeVisible();
  expect(screen.queryByRole("heading", { name: "Newer thesis A" })).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Archive" }));
  await waitFor(() => expect(archive).toHaveBeenCalledWith({ loupistId: "loupist-quality", journalId: "journal-older", archived: true }));

  view.rerender(<ResearchReader {...props} location={noteLocation} />);
  expect(await screen.findByRole("article", { name: "Saved research note" })).toHaveTextContent(note.markdown);
  expect(screen.queryByRole("heading", { name: "Older thesis B" })).not.toBeInTheDocument();
});

it("localizes World and Lens disclosure headings reactively across EN and KO switches (P2-12)", async () => {
  const props = setup();
  try {
    render(<ResearchReader {...props} location={journalLocation} />);
    const journal = await screen.findByRole("article", { name: "Journal entry" });
    expect(within(journal).getByText("World")).toBeVisible();
    expect(within(journal).getByText("Lens")).toBeVisible();

    await act(() => i18n.changeLanguage("ko"));
    expect(within(journal).getByText("월드")).toBeVisible();
    expect(within(journal).getByText("렌즈")).toBeVisible();
    expect(within(journal).queryByText("World")).not.toBeInTheDocument();
    expect(within(journal).queryByText("Lens")).not.toBeInTheDocument();

    await act(() => i18n.changeLanguage("en"));
    expect(within(journal).getByText("World")).toBeVisible();
    expect(within(journal).getByText("Lens")).toBeVisible();
  } finally {
    await act(() => i18n.changeLanguage("en"));
  }
});

it("keeps Edit and Archive responsive and reconciles writes across same-record refreshes (Finding 3)", async () => {
  const props = { ...setup(), location: journalLocation, onChanged: vi.fn() };
  const initial = await props.bridge.knowledgeJournalRead({ loupistId: props.location.loupistId, journalId: "journal-http" });
  const pendingArchive = deferred<JournalRecord>();
  const archiveSpy = vi.spyOn(props.bridge, "journalArchive").mockReturnValueOnce(pendingArchive.promise);

  const view = render(<ResearchReader {...props} refreshKey={0} />);
  const archiveButton = await screen.findByRole("button", { name: "Archive" });
  fireEvent.click(archiveButton);
  expect(archiveButton).toBeDisabled();

  // Trigger a live shell refreshKey update on the same open journal while Archive is in flight.
  view.rerender(<ResearchReader {...props} refreshKey={1} />);
  await act(async () => {
    pendingArchive.resolve({ ...initial, archived: true, updatedAtMs: initial.updatedAtMs + 10 });
  });

  // Archive must commit cleanly and Undo archive + Edit must be enabled (not stuck disabled!).
  const undo = await screen.findByRole("button", { name: "Undo archive" });
  expect(undo).toBeEnabled();
  expect(props.onChanged).toHaveBeenCalledTimes(1);

  // Also verify rejected write during a same-record refresh clears busy state and surfaces restore error.
  let rejectRestore!: (err: Error) => void;
  archiveSpy.mockReturnValueOnce(new Promise<JournalRecord>((_res, rej) => { rejectRestore = rej; }));
  fireEvent.click(undo);
  expect(undo).toBeDisabled();
  view.rerender(<ResearchReader {...props} refreshKey={2} />);
  await act(async () => { rejectRestore(new Error("Restore failed")); });
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't restore this entry.");
  expect(screen.getByRole("button", { name: "Undo archive" })).toBeEnabled();
});
