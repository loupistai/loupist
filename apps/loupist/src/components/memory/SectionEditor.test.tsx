import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { mockFileSection } from "../../bridge/mock/knowledge";
import { TooltipProvider } from "../ui/tooltip";
import { PageReader } from "./PageReader";

async function open() {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const loupistId = (await bridge.loupistList())[0].id;
  const edit = vi.spyOn(bridge, "lensSectionEdit");
  render(<TooltipProvider><PageReader bridge={bridge} loupistId={loupistId} recordId="lens-subject-tcp" catalog={await bridge.knowledgeCatalog({ loupistId })} onOpen={vi.fn()} onOpenPage={vi.fn()} onChanged={vi.fn()} /></TooltipProvider>);
  const page = await screen.findByRole("article", { name: "Page" });
  const section = (key: string) => page.querySelector<HTMLElement>(`[data-section-key="${key}"]`)!;
  return { bridge, loupistId, edit, page, section, user: userEvent.setup() };
}

it("edits a section in place with its refs as removable chips, marks it edited by you, and undoes the change from history", async () => {
  const { bridge, loupistId, edit, page, section, user } = await open();
  const undo = vi.spyOn(bridge, "memoryOpUndo");
  const before = (await bridge.knowledgeLensRead({ loupistId, recordId: "lens-subject-tcp" })).revisionId;
  await user.click(within(section("overview")).getByRole("button", { name: "Edit Overview" }));
  const form = within(section("overview")).getByRole("form", { name: "Edit Overview" });
  const text = within(form).getByRole("textbox", { name: "Section text" });
  expect(text).toHaveValue("TCP carries most web traffic. HTTP/1.1 and HTTP/2 depend on it; HTTP/3 does not.");
  const chips = within(form).getByRole("list", { name: "What this section rests on" });
  expect(within(chips).getAllByRole("listitem")).toHaveLength(2);
  await user.click(within(chips).getByRole("button", { name: "Remove Claim" }));
  expect(within(chips).getAllByRole("listitem")).toHaveLength(1);
  await user.clear(text);
  await user.type(text, "TCP still carries most web traffic.");
  await user.click(within(form).getByRole("button", { name: "Save" }));
  expect(edit).toHaveBeenCalledWith({ loupistId, recordId: "lens-subject-tcp", sectionKey: "overview", markdown: "TCP still carries most web traffic.", refs: [expect.objectContaining({ kind: "span", spanId: "span-status-codes" })], revision: before });
  expect(await within(section("overview")).findByText("TCP still carries most web traffic.")).toBeVisible();
  expect(within(section("overview")).queryByRole("form")).toBeNull();
  expect(within(section("overview")).getByText(/^Edited by you · /)).toBeVisible();
  expect(within(section("overview")).queryByRole("button", { name: "Claim" })).toBeNull();
  const history = within(page).getByTestId("page-history");
  await user.click(within(history).getByRole("button", { name: "Undo: Updated “Overview”" }));
  expect(undo).toHaveBeenCalledWith({ loupistId, opId: expect.any(String) });
  expect(await within(section("overview")).findByText(/^TCP carries most web traffic/)).toBeVisible();
  expect(within(section("overview")).queryByText(/^Edited by you/)).toBeNull();
});

it("Cancel leaves the section as it was", async () => {
  const { edit, section, user } = await open();
  await user.click(within(section("facts")).getByRole("button", { name: "Edit Facts you told me" }));
  await user.type(within(section("facts")).getByRole("textbox", { name: "Section text" }), " And more.");
  await user.click(within(section("facts")).getByRole("button", { name: "Cancel" }));
  expect(within(section("facts")).getByText("You run TCP-heavy services and care about head-of-line blocking.")).toBeVisible();
  expect(edit).not.toHaveBeenCalled();
});

it("keeps the draft when the page changed meanwhile, and saves it against the newer page", async () => {
  const { bridge, loupistId, edit, section, user } = await open();
  await user.click(within(section("risks")).getByRole("button", { name: "Edit Risks" }));
  const text = within(section("risks")).getByRole("textbox", { name: "Section text" });
  await user.clear(text);
  await user.type(text, "Middleboxes drop unfamiliar transports.");
  const updated = mockFileSection(bridge["state"], loupistId, "lens-subject-tcp", { key: "views", heading: "Where it is heading", markdown: "A newer view." });
  await user.click(within(section("risks")).getByRole("button", { name: "Save" }));
  expect(await within(section("risks")).findByRole("alert")).toHaveTextContent("This page changed while you were editing.");
  expect(within(section("risks")).getByRole("textbox", { name: "Section text" })).toHaveValue("Middleboxes drop unfamiliar transports.");
  await waitFor(() => expect(within(section("views")).getByText("A newer view.")).toBeVisible());
  await user.click(within(section("risks")).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(edit).toHaveBeenCalledTimes(2));
  await expect(edit.mock.results[0]!.value).rejects.toMatchObject({ code: "conflict" });
  expect(edit.mock.calls[0]![0].revision).not.toBe(updated.revisionId);
  expect(edit.mock.lastCall?.[0].revision).toBe(updated.revisionId);
  expect(await within(section("risks")).findByText("Middleboxes drop unfamiliar transports.")).toBeVisible();
  // The state rule runs on the refs the user kept: the disputed claim is still cited, so the section stays Contested.
  expect(section("risks")).toHaveAttribute("data-contested");
});

it("merges independent text and requires a choice only for overlapping edits, even on a second conflict", async () => {
  const { bridge, loupistId, edit, section, user } = await open();
  await user.click(within(section("overview")).getByRole("button", { name: "Edit Overview" }));
  const form = within(section("overview"));
  const text = form.getByRole("textbox", { name: "Section text" });
  const original = (text as HTMLTextAreaElement).value;
  const draft = original.replace("most", "some").replace("HTTP/2", "HTTP/8");
  const latest = original.replace("most", "all").replace("HTTP/3", "HTTP/4");
  fireEvent.change(text, { target: { value: draft } });
  const file = (markdown: string) => mockFileSection(bridge["state"], loupistId, "lens-subject-tcp", { key: "overview", heading: "Overview", markdown });
  file(latest);
  const save = form.getByRole("button", { name: "Save" });
  await user.click(save);
  expect(save).toBeDisabled();
  expect(text).not.toHaveAttribute("readonly");
  expect(form.getByText("all")).toBeVisible();
  expect(form.getByRole("button", { name: "Replace with latest" })).toBeVisible();
  await user.click(form.getByText("Original text"));
  expect(form.getByText("most")).toBeVisible();
  await user.click(form.getByRole("button", { name: "Keep my text" }));
  expect(text).toHaveValue(draft.replace("HTTP/3", "HTTP/4"));
  file(latest.replace("HTTP/4", "HTTP/5"));
  await user.click(save);
  expect(text).toHaveValue(draft.replace("HTTP/3", "HTTP/5"));
  expect(form.queryByRole("button", { name: "Keep my text" })).toBeNull();
  await user.click(save);
  expect(edit.mock.lastCall?.[0].markdown).toBe(draft.replace("HTTP/3", "HTTP/5"));
});

it("keeps a deleted section's draft available to copy until Cancel", async () => {
  const { bridge, loupistId, edit, section, user } = await open();
  await user.click(within(section("overview")).getByRole("button", { name: "Edit Overview" }));
  const text = within(section("overview")).getByRole("textbox");
  fireEvent.change(text, { target: { value: "Unsaved draft." } });
  mockFileSection(bridge["state"], loupistId, "lens-subject-tcp", { key: "views", heading: "Views", markdown: "Changed." });
  await bridge.memorySectionForget({ loupistId, recordId: "lens-subject-tcp", key: "overview" });
  await user.click(within(section("overview")).getByRole("button", { name: "Save" }));
  expect(text).toBeVisible();
  expect(text).toHaveValue("Unsaved draft.");
  expect(within(section("overview")).getByRole("button", { name: "Save" })).toBeDisabled();
  await user.click(within(section("overview")).getByRole("button", { name: "Cancel" }));
  expect(section("overview")).toBeNull();
  expect(edit).toHaveBeenCalledTimes(1);
});

it("preserves a removed citation and newly filed evidence through a failed refresh and retry", async () => {
  const { bridge, loupistId, edit, section, user } = await open();
  await user.click(within(section("overview")).getByRole("button", { name: "Edit Overview" }));
  const form = within(section("overview"));
  await user.click(form.getByRole("button", { name: "Remove Claim" }));
  const latest = await bridge.knowledgeLensRead({ loupistId, recordId: "lens-subject-tcp" });
  if (latest.body.kind === "principle") throw new Error("expected subject");
  const target = latest.body.sections.find(s => s.key === "overview")!;
  target.basis.refs.push({ kind: "said", messageId: "new-evidence" });
  const read = vi.spyOn(bridge, "knowledgeLensRead").mockRejectedValueOnce(new Error("Unavailable")).mockResolvedValue(latest);
  edit.mockRejectedValueOnce({ code: "conflict" }).mockRejectedValueOnce({ code: "conflict" }).mockResolvedValueOnce();
  fireEvent.change(form.getByRole("textbox"), { target: { value: "Keep this draft" } });
  const save = form.getByRole("button", { name: "Save" });
  await user.click(save);
  expect(form.getByRole("textbox")).toHaveValue("Keep this draft");
  await user.click(save);
  expect(read).toHaveBeenCalledTimes(2);
  await user.click(save);
  expect(edit.mock.lastCall?.[0].refs).toEqual(target.basis.refs.filter(ref => ref.kind !== "claim"));
});

it("disables Forget on other sections while editing a section", async () => {
  const { section, user } = await open();
  await user.click(within(section("overview")).getByRole("button", { name: "Edit Overview" }));
  expect(within(section("risks")).getByRole("button", { name: "Forget Risks" })).toBeDisabled();
  await user.click(within(section("overview")).getByRole("button", { name: "Cancel" }));
  expect(within(section("risks")).getByRole("button", { name: "Forget Risks" })).toBeEnabled();
});

it("keeps Save blocked across unrelated edits until every conflicting passage is explicitly resolved", async () => {
  const { bridge, loupistId, edit, section, user } = await open();
  await user.click(within(section("overview")).getByRole("button", { name: "Edit Overview" }));
  const form = within(section("overview"));
  const text = form.getByRole("textbox", { name: "Section text" });
  const original = (text as HTMLTextAreaElement).value;
  // Two separate conflicting words ("most" and "HTTP/3") with an unchanged span ("HTTP/1.1 and HTTP/2 depend on it;") between them.
  const draft = original.replace("most", "some").replace("HTTP/3", "QUIC");
  const latest = original.replace("most", "all").replace("HTTP/3", "HTTP/4");
  fireEvent.change(text, { target: { value: draft } });
  const updated = mockFileSection(bridge["state"], loupistId, "lens-subject-tcp", { key: "overview", heading: "Overview", markdown: latest });
  const save = form.getByRole("button", { name: "Save" });
  await user.click(save);
  expect(save).toBeDisabled();
  expect(form.getAllByRole("group", { name: "Choose the text to keep" })).toHaveLength(2);
  // Typing in an unrelated sentence must not clear unresolved conflicts or enable Save.
  fireEvent.change(text, { target: { value: (text as HTMLTextAreaElement).value.replace("depend on it", "still rely on it") } });
  expect(form.getAllByRole("group", { name: "Choose the text to keep" })).toHaveLength(2);
  expect(save).toBeDisabled();
  // Resolving only the first conflict keeps the second conflict and Save blocked.
  await user.click(form.getAllByRole("button", { name: "Keep my text" })[0]!);
  expect(form.getAllByRole("group", { name: "Choose the text to keep" })).toHaveLength(1);
  expect(save).toBeDisabled();
  // Resolving the second conflict with the remote text preserves the unrelated edit and enables Save.
  await user.click(form.getByRole("button", { name: "Replace with latest" }));
  expect(form.queryByRole("group", { name: "Choose the text to keep" })).toBeNull();
  expect(save).toBeEnabled();
  const expected = original.replace("most", "some").replace("depend on it", "still rely on it").replace("HTTP/3", "HTTP/4");
  expect(text).toHaveValue(expected);
  await user.click(save);
  await waitFor(() => expect(edit).toHaveBeenCalledTimes(2));
  expect(edit.mock.lastCall?.[0]).toMatchObject({ markdown: expected, revision: updated.revisionId });
});

it("keeps a conflict unresolved instead of applying a no-op or replacing an unrelated copy after manual alteration", async () => {
  const { bridge, loupistId, section, user } = await open();
  await user.click(within(section("overview")).getByRole("button", { name: "Edit Overview" }));
  const form = within(section("overview"));
  const text = form.getByRole("textbox", { name: "Section text" });
  const original = (text as HTMLTextAreaElement).value;
  const draft = original.replace("most", "some").replace("HTTP/3", "QUIC");
  const latest = original.replace("most", "all").replace("HTTP/3", "HTTP/4");
  fireEvent.change(text, { target: { value: draft } });
  mockFileSection(bridge["state"], loupistId, "lens-subject-tcp", { key: "overview", heading: "Overview", markdown: latest });
  const save = form.getByRole("button", { name: "Save" });
  await user.click(save);
  expect(form.getAllByRole("group", { name: "Choose the text to keep" })).toHaveLength(2);

  // Add an identical word ("some") in another sentence, then alter conflict #1's own span ("some" -> "several").
  const withCopy = (text as HTMLTextAreaElement).value.replace("depend on it", "depend on some proxies");
  fireEvent.change(text, { target: { value: withCopy } });
  const altered = withCopy.replace("carries some web", "carries several web");
  fireEvent.change(text, { target: { value: altered } });

  // Clicking "Replace with latest" on conflict #1 must neither touch the other "some" nor mark conflict #1 resolved.
  await user.click(form.getAllByRole("button", { name: "Replace with latest" })[0]!);
  expect(text).toHaveValue(altered);
  expect(form.getAllByRole("group", { name: "Choose the text to keep" })).toHaveLength(2);
  expect(save).toBeDisabled();

  // Conflict #2 still tracks its exact span and replaces only "QUIC" -> "HTTP/4".
  await user.click(form.getAllByRole("button", { name: "Replace with latest" })[1]!);
  expect(text).toHaveValue(altered.replace("QUIC", "HTTP/4"));
  expect(form.getAllByRole("group", { name: "Choose the text to keep" })).toHaveLength(1);
  expect(save).toBeDisabled();

  // Explicitly choosing "Keep my text" accepts the manually altered first passage and enables Save.
  await user.click(form.getByRole("button", { name: "Keep my text" }));
  expect(form.queryByRole("group", { name: "Choose the text to keep" })).toBeNull();
  expect(save).toBeEnabled();
});

it("replaces only the tracked conflict span when identical text appears in another passage", async () => {
  const { bridge, loupistId, section, user } = await open();
  await user.click(within(section("overview")).getByRole("button", { name: "Edit Overview" }));
  const form = within(section("overview"));
  const text = form.getByRole("textbox", { name: "Section text" });
  const original = (text as HTMLTextAreaElement).value;
  const draft = original.replace("most", "some").replace("HTTP/3", "QUIC");
  const latest = original.replace("most", "all").replace("HTTP/3", "HTTP/4");
  fireEvent.change(text, { target: { value: draft } });
  mockFileSection(bridge["state"], loupistId, "lens-subject-tcp", { key: "overview", heading: "Overview", markdown: latest });
  await user.click(form.getByRole("button", { name: "Save" }));
  expect(form.getAllByRole("group", { name: "Choose the text to keep" })).toHaveLength(2);

  // Prepend another passage containing the exact same word "some" before conflict #1.
  const prepended = `Note: some context. ${(text as HTMLTextAreaElement).value}`;
  fireEvent.change(text, { target: { value: prepended } });

  // Resolving conflict #1 with latest must replace only conflict #1's tracked span, not the prepended "some".
  await user.click(form.getAllByRole("button", { name: "Replace with latest" })[0]!);
  expect(text).toHaveValue(`Note: some context. ${original.replace("most", "all").replace("HTTP/3", "QUIC")}`);
  expect(form.getAllByRole("group", { name: "Choose the text to keep" })).toHaveLength(1);
  await user.click(form.getByRole("button", { name: "Replace with latest" }));
  expect(text).toHaveValue(`Note: some context. ${original.replace("most", "all").replace("HTTP/3", "HTTP/4")}`);
  expect(form.getByRole("button", { name: "Save" })).toBeEnabled();
});

it("does not rewrite a surviving identical passage or clear the conflict when the first identical passage is deleted", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const loupistId = (await bridge.loupistList())[0]!.id;
  const repeated = "TCP carries most web traffic.\nTCP carries most web traffic.\nHTTP/3 is separate.";
  mockFileSection(bridge["state"], loupistId, "lens-subject-tcp", { key: "overview", heading: "Overview", markdown: repeated });
  render(<TooltipProvider><PageReader bridge={bridge} loupistId={loupistId} recordId="lens-subject-tcp" catalog={await bridge.knowledgeCatalog({ loupistId })} onOpen={vi.fn()} onOpenPage={vi.fn()} onChanged={vi.fn()} /></TooltipProvider>);
  const page = await screen.findByRole("article", { name: "Page" });
  const overview = page.querySelector<HTMLElement>('[data-section-key="overview"]')!;
  const user = userEvent.setup();
  await user.click(within(overview).getByRole("button", { name: "Edit Overview" }));
  const form = within(overview);
  const text = form.getByRole("textbox", { name: "Section text" });
  expect(text).toHaveValue(repeated);
  // Trigger a conflict where the first identical passage conflicts ("most" -> "some" vs "all") and a second identical passage stays intact.
  const draft = "TCP carries some web traffic.\nTCP carries some web traffic.\nQUIC is separate.";
  const latest = "TCP carries all web traffic.\nTCP carries some web traffic.\nHTTP/4 is separate.";
  fireEvent.change(text, { target: { value: draft } });
  mockFileSection(bridge["state"], loupistId, "lens-subject-tcp", { key: "overview", heading: "Overview", markdown: latest });
  const save = form.getByRole("button", { name: "Save" });
  await user.click(save);
  expect(form.getAllByRole("group", { name: "Choose the text to keep" })).toHaveLength(2);
  expect(text).toHaveValue(draft);

  // Manually delete the FIRST identical passage so only the surviving second passage remains.
  const surviving = "TCP carries some web traffic.\nQUIC is separate.";
  fireEvent.change(text, { target: { value: surviving } });

  // Clicking "Replace with latest" on conflict #1 must NOT rewrite the surviving passage or clear conflict #1.
  await user.click(form.getAllByRole("button", { name: "Replace with latest" })[0]!);
  expect(text).toHaveValue(surviving);
  expect(form.getAllByRole("group", { name: "Choose the text to keep" })).toHaveLength(2);
  expect(save).toBeDisabled();

  // Conflict #2 (outside the ambiguous duplicate range) still resolves cleanly.
  await user.click(form.getAllByRole("button", { name: "Replace with latest" })[1]!);
  expect(text).toHaveValue("TCP carries some web traffic.\nHTTP/4 is separate.");
  expect(form.getAllByRole("group", { name: "Choose the text to keep" })).toHaveLength(1);
  expect(save).toBeDisabled();
});

it.each([true, false])("does not let a paste over a disputed span rewrite a surviving value (with prior selection=%s)", async (recordPriorSelection) => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const loupistId = (await bridge.loupistList())[0]!.id;
  const initial = "4% for A; 5% for B";
  mockFileSection(bridge["state"], loupistId, "lens-subject-tcp", { key: "overview", heading: "Overview", markdown: initial });
  render(<TooltipProvider><PageReader bridge={bridge} loupistId={loupistId} recordId="lens-subject-tcp" catalog={await bridge.knowledgeCatalog({ loupistId })} onOpen={vi.fn()} onOpenPage={vi.fn()} onChanged={vi.fn()} /></TooltipProvider>);
  const page = await screen.findByRole("article", { name: "Page" });
  const overview = page.querySelector<HTMLElement>('[data-section-key="overview"]')!;
  const user = userEvent.setup();
  await user.click(within(overview).getByRole("button", { name: "Edit Overview" }));
  const form = within(overview);
  const text = form.getByRole("textbox", { name: "Section text" }) as HTMLTextAreaElement;
  fireEvent.change(text, { target: { value: "5% for A; 5% for B" } });
  mockFileSection(bridge["state"], loupistId, "lens-subject-tcp", { key: "overview", heading: "Overview", markdown: "6% for A; 5% for B" });
  const save = form.getByRole("button", { name: "Save" });
  await user.click(save);
  expect(form.getAllByRole("group", { name: "Choose the text to keep" })).toHaveLength(1);
  expect(text).toHaveValue("5% for A; 5% for B");

  // Select "5% for A; 5%" ([0, 12)) and paste "5%", resulting in "5% for B" with post-edit caret at 2.
  if (recordPriorSelection) {
    text.setSelectionRange(0, 12);
    fireEvent.select(text);
  }
  fireEvent.change(text, { target: { value: "5% for B", selectionStart: 2, selectionEnd: 2 } });

  // Clicking "Replace with latest" on conflict A must NOT rewrite B's "5%" to "6%" or clear conflict A.
  await user.click(form.getByRole("button", { name: "Replace with latest" }));
  expect(text).toHaveValue("5% for B");
  expect(form.getAllByRole("group", { name: "Choose the text to keep" })).toHaveLength(1);
  expect(save).toBeDisabled();
});
