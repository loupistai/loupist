import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import type { GrowthEvent, GrowthEventsPage, GrowthEventsQuery, LearningReviewFinishedEvent } from "../../contracts/knowledge";
import type { MockBridgeState } from "../../bridge/mock/state";
import { TooltipProvider } from "../ui/tooltip";
import type { ChatThread, LoupistSummary } from "../../types";
import { MemoryPage } from "./MemoryPage";

async function fixture(setup?: (bridge: MockLoupistBridge, loupist: LoupistSummary) => Promise<void>) {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const [loupist] = await bridge.loupistList();
  await setup?.(bridge, loupist);
  const threads: ChatThread[] = [{ id: "chat-margin", loupist_id: loupist.id, title: "Hanul margin review", updated_at: "2026-10-28T00:00:00Z", use_memory: true, update_memory: true, messages: [] }];
  const handlers = { onOpenLoupistSettings: vi.fn(), onOpenChat: vi.fn(), onOpenMap: vi.fn(), onLoupistUpdated: vi.fn(), onOpenLink: vi.fn(), onOpenKnowledge: vi.fn(), onAsk: vi.fn() };
  const view = (initialItem?: string) => <TooltipProvider><MemoryPage bridge={bridge} loupist={loupist} threads={threads} initialItem={initialItem} {...handlers} /></TooltipProvider>;
  return { bridge, loupist, handlers, view, user: userEvent.setup() };
}

it("opens on Pages with your principles grouped in, shows where one was used, and asks your Loupist to revise it", async () => {
  let recordId = "";
  const { handlers, view, user } = await fixture(async (bridge, loupist) => {
    recordId = (await bridge.principleCreate({ loupistId: loupist.id, statement: "Prefer companies that publish segment margins.", origin: "settings" })).recordId;
    (bridge as unknown as { state: { memoryUsage: Record<string, unknown> } }).state.memoryUsage = { [loupist.id]: [{ recordId, usedCount: 4, lastUsedAtMs: Date.UTC(2026, 9, 28), usedIn: [{ chatId: "chat-margin", atMs: Date.UTC(2026, 9, 28) }] }] };
  });

  render(view());
  const page = await screen.findByRole("region", { name: /’s Lens$/ });
  const tabs = within(page).getByRole("tablist");
  expect(within(tabs).getByRole("tab", { name: /Pages/ })).toHaveAttribute("aria-selected", "true");
  // Lens is Pages and History; what you follow lives on the Following page.
  expect(within(tabs).getAllByRole("tab").map(tab => tab.textContent)).toEqual([expect.stringMatching(/^Pages/), expect.stringMatching(/^History/)]);
  await user.click(await within(page).findByRole("button", { name: /Prefer companies that publish segment margins.*Your principle, Taught/ }));
  const reader = within(page).getByRole("complementary", { name: /Prefer companies that publish segment margins/ });
  await user.click(within(reader).getByRole("button", { name: "Hanul margin review" }));
  expect(handlers.onOpenChat).toHaveBeenCalledWith("chat-margin");
  await user.click(within(reader).getByRole("button", { name: "More actions" }));
  await user.click(await screen.findByRole("menuitem", { name: "Ask Bot to revise" }));
  expect(handlers.onAsk).toHaveBeenCalledWith(expect.objectContaining({ recordId, kind: "lens" }));
});

it("says learning is paused when nothing new is saved, and Resume turns both switches back on", async () => {
  const { bridge, loupist, view, user } = await fixture(async (bridge, loupist) => {
    const scope = { kind: "project" as const, loupistId: loupist.id };
    const current = await bridge.configRead({ scope });
    await bridge.configUpdate({ scope, expectedRevision: current.revision, set: { chat: { use_memory: false, update_memory: false } }, unset: [] });
    await bridge.memoryLearningSettingsSet({ loupistId: loupist.id, learnMethods: false });
  });
  const learn = vi.spyOn(bridge, "memoryLearningSettingsSet");
  render(view());
  const banner = await screen.findByText(/Learning is paused/);
  await user.click(within(banner.closest("[role=status]")!).getByRole("button", { name: "Resume" }));
  expect(learn).toHaveBeenCalledWith({ loupistId: loupist.id, learnMethods: true });
  await waitFor(() => expect(screen.queryByText(/Learning is paused/)).toBeNull());
  expect(screen.queryByRole("switch", { name: "Remember new conversations" })).toBeNull();
  const config = await bridge.configRead({ scope: { kind: "project", loupistId: loupist.id } });
  expect(config.effective.chat.use_memory && config.effective.chat.update_memory).toBe(true);
});

it("shows each learning input limit in History alongside an ordinary deferral", async () => {
  const { bridge, view, user } = await fixture();
  vi.spyOn(bridge, "learningReviewList").mockResolvedValue([
    { reviewId: "principles", status: "deferred", reason: "principles_exceed_input_limit", evidenceCount: 0, createdAtMs: 3 },
    { reviewId: "methods", status: "deferred", reason: "methods_exceed_input_limit", evidenceCount: 0, createdAtMs: 2 },
    { reviewId: "no-pattern", status: "deferred", reason: "no_reusable_pattern", evidenceCount: 0, createdAtMs: 1 },
  ]);
  render(view());
  await user.click(await screen.findByRole("tab", { name: /History/ }));
  expect(await screen.findByRole("button", { name: /Skipped automatic review because too many principles are saved/ })).toBeVisible();
  await user.click(screen.getByRole("button", { name: /Skipped automatic review because too many methods are saved/ }));
  expect(screen.getByRole("article", { name: /Skipped automatic review because too many methods are saved/ })).toBeVisible();
  expect(screen.getAllByRole("button", { name: /Nothing worth keeping/ })).toHaveLength(1);
});

it("shows the reset audit in History without treating it as an archived method", async () => {
  const { bridge, loupist, view, user } = await fixture();
  vi.spyOn(bridge, "knowledgeGrowthEvents").mockResolvedValue({ events: [{
    eventId: "reset-1", loupistId: loupist.id, atMs: Date.now(), kind: "lens_archived",
    actor: "user", recordId: null, subjectId: null, originChatId: null, originMessageId: null,
    origin: { kind: "memory_reset", counts: { principles: 0, pages: 1, sections: 0, names: 2, relationships: 1, sources: 1 } },
    summary: "Reset by you", beforeSummary: null, afterSummary: null,
  }], nextCursor: null });
  render(view());
  await user.click(await screen.findByRole("tab", { name: /History/ }));
  expect(await screen.findByRole("button", { name: /Reset by you/ })).toBeVisible();
});

it("opens straight on an item from a receipt or a saved chip", async () => {
  let recordId = "";
  const { view } = await fixture(async (bridge, loupist) => {
    recordId = (await bridge.principleCreate({ loupistId: loupist.id, statement: "Treat one customer above 40% of revenue as a concentration risk.", origin: "feedback", originChatId: "chat-margin", originMessageId: "answer-1" })).recordId;
  });
  render(view(recordId));
  const reader = await screen.findByRole("complementary", { name: /Treat one customer above 40%/ });
  expect(within(reader).getByText(/You wrote this after marking an answer “Not helpful”/)).toBeVisible();
});

it("pauses and resumes a principle and a method in answers through the host, saying what it pauses", async () => {
  let principleId = "";
  const { bridge, loupist, view, user } = await fixture(async (bridge, loupist) => {
    principleId = (await bridge.principleCreate({ loupistId: loupist.id, statement: "Check cash before profit.", origin: "settings" })).recordId;
  });
  const pause = vi.spyOn(bridge, "knowledgeLensPause");
  render(view(principleId));
  const rule = await screen.findByRole("complementary", { name: "Check cash before profit." });
  await user.click(within(rule).getByRole("button", { name: "Leave out of answers" }));
  expect(await within(rule).findByText("Left out of answers. Your Loupist will not consult this until you turn it back on.")).toBeVisible();
  await user.click(await within(rule).findByRole("button", { name: "Use in answers again" }));
  await waitFor(() => expect(pause).toHaveBeenLastCalledWith({ loupistId: loupist.id, recordId: principleId, paused: false }));
  const catalog = await bridge.knowledgeCatalog({ loupistId: loupist.id });
  const method = catalog.lenses.find(item => item.lensKind === "method")!;
  await user.click(await screen.findByRole("button", { name: new RegExp(method.title) }));
  const reader = await screen.findByRole("complementary", { name: method.title });
  await user.click(await within(reader).findByRole("button", { name: "Leave out of answers" }));
  expect(pause).toHaveBeenLastCalledWith({ loupistId: loupist.id, recordId: method.recordId, paused: true });
  await user.click(await within(reader).findByRole("button", { name: "Use in answers again" }));
  await waitFor(() => expect(pause).toHaveBeenLastCalledWith({ loupistId: loupist.id, recordId: method.recordId, paused: false }));
});

it("groups pages by kind and narrows them with search", async () => {
  const { view, user } = await fixture();
  render(view());
  await screen.findByRole("region", { name: /’s Lens$/ });
  const groups = await screen.findAllByRole("region", { name: /^(Topics|Ideas|Methods|Your principles|Perspective)$/ });
  expect(groups.map(group => group.getAttribute("aria-label"))).toEqual(["Your principles", "Perspective", "Methods", "Topics", "Ideas"]);
  const header = within(groups[3]!).getByRole("heading", { level: 2 });
  expect(header.children).toHaveLength(3);
  expect(header.children[0]).toHaveTextContent(/^Topics$/);
  expect(header.children[1]).toHaveAttribute("aria-hidden", "true");
  expect(header.children[2]).toHaveTextContent(/^1 item$/);
  expect(within(groups[3]!).getByRole("button", { name: /^TCP, Topic/ })).toBeVisible();
  expect(within(groups[4]!).getByRole("button", { name: /QUIC could displace TCP/ })).toBeVisible();
  await user.click(within(groups[3]!).getByRole("button", { name: /^TCP, Topic/ }));
  await user.type(screen.getByRole("searchbox", { name: "Search the Lens" }), "head-of-line");
  expect(await screen.findByRole("button", { name: /^TCP, Topic/ })).toBeVisible();
  expect(screen.queryByRole("button", { name: /Compare independent accounts/ })).toBeNull();
  await user.clear(screen.getByRole("searchbox", { name: "Search the Lens" }));
  await user.type(screen.getByRole("searchbox", { name: "Search the Lens" }), "zzzz");
  expect(await screen.findByText("Nothing in the Lens matches “zzzz”.")).toBeVisible();
  expect(screen.queryByRole("button", { name: /Forget|Remove from Lens/ })).toBeNull();
  expect(screen.getByTestId("memory-reader")).toHaveTextContent("Clear the search to return to the open page.");
  await user.clear(screen.getByRole("searchbox"));
  expect(await within(screen.getByTestId("memory-reader")).findByRole("heading", { name: "TCP" })).toBeVisible();
});

it("shows the home Thread as Bot in Used in and in History, never its stored title", async () => {
  let recordId = "";
  const { bridge, loupist, handlers, user } = await fixture(async (bridge, loupist) => {
    recordId = (await bridge.principleCreate({ loupistId: loupist.id, statement: "Check cash before profit.", origin: "settings" })).recordId;
    (bridge as unknown as { state: { memoryUsage: Record<string, unknown> } }).state.memoryUsage = { [loupist.id]: [{ recordId, usedCount: 1, lastUsedAtMs: Date.UTC(2026, 9, 28), usedIn: [{ chatId: "home-chat", atMs: Date.UTC(2026, 9, 28) }] }] };
  });
  vi.spyOn(bridge, "knowledgeGrowthEvents").mockResolvedValue({ events: [{
    eventId: "filed-1", loupistId: loupist.id, atMs: Date.UTC(2026, 9, 28), kind: "lens_revised", actor: "loupist", recordId: "lens-subject-tcp", subjectId: null,
    originChatId: "home-chat", originMessageId: "answer-1", summary: "TCP", beforeSummary: null, afterSummary: null,
  }], nextCursor: null });
  const threads = [{ id: "home-chat", loupist_id: loupist.id, home: true, title: "Thread", updated_at: "2026-10-28T00:00:00Z", use_memory: true, update_memory: true, messages: [] }];
  render(<TooltipProvider><MemoryPage bridge={bridge} loupist={loupist} threads={threads} initialItem={recordId} {...handlers} /></TooltipProvider>);
  const reader = await screen.findByRole("complementary", { name: "Check cash before profit." });
  await user.click(within(reader).getByRole("button", { name: "Bot" }));
  expect(handlers.onOpenChat).toHaveBeenCalledWith("home-chat");
  expect(within(reader).queryByText("Thread")).toBeNull();
  await user.click(screen.getByRole("tab", { name: /History/ }));
  expect(await screen.findByRole("button", { name: /Filed after: Bot/ })).toBeVisible();
  expect(screen.queryByText(/Thread/)).toBeNull();
});

it("names historical section edits even when the page no longer contains the section", async () => {
  const { bridge, loupist, view, user } = await fixture();
  const recordId = "lens-subject-tcp";
  const read = bridge.knowledgeLensRead.bind(bridge);
  vi.spyOn(bridge, "knowledgeLensRead").mockImplementation(async request => ({
    ...await read(request), history: [
      { opId: "1", key: "facts", sectionHeading: "Annual results", origin: "turn", op: "put", outcome: "added", createdAtMs: 1 },
      { opId: "2", key: "facts", sectionHeading: "Revised results", origin: "turn", op: "put", outcome: "replaced", createdAtMs: 2 },
      { opId: "3", key: "facts", origin: "user", op: "retire", outcome: "retired", createdAtMs: 3 },
    ],
  }));
  vi.spyOn(bridge, "knowledgeGrowthEvents").mockResolvedValue({ events: [{
    eventId: "revision", loupistId: loupist.id, atMs: 3, kind: "lens_revised", actor: "user", recordId, subjectId: null,
    originChatId: null, originMessageId: null, summary: "", beforeSummary: null, afterSummary: null,
  }], nextCursor: null });
  render(view());
  await user.click(await screen.findByRole("tab", { name: /History/ }));
  for (const text of ["Added “Annual results” on TCP", "Updated “Revised results” on TCP", "You forgot “Facts” on TCP"]) {
    expect(await screen.findByRole("button", { name: new RegExp(text) })).toBeVisible();
  }
});

it("returns to the page after opening a Source from its sources list", async () => {
  const { handlers, view, user } = await fixture();
  render(view("lens-subject-tcp"));
  await screen.findByRole("heading", { name: "TCP" });
  const overview = (await screen.findByRole("heading", { name: "Overview" })).closest("section")!;
  await user.click(within(overview).getByText("Sources 1"));
  await user.click(within(overview).getByRole("link", { name: /RFC 9110 HTTP semantics/ }));
  expect(await screen.findByRole("button", { name: "Back to page" })).toBeVisible();
  expect(handlers.onOpenKnowledge).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Back to page" }));
  expect(await screen.findByRole("heading", { name: "TCP" })).toBeVisible();
  expect(screen.getByRole("tab", { name: /Pages/, selected: true })).toBeVisible();
});

it("never takes focus for the page it opens by itself, and focuses the page you open", async () => {
  const { view, user } = await fixture();
  render(<><button type="button">Elsewhere</button>{view()}</>);
  const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
  elsewhere.focus();
  expect(await screen.findByRole("heading", { level: 2, name: /Check operating cash flow/ })).toBeVisible();
  expect(elsewhere).toHaveFocus();
  await user.click(screen.getByRole("button", { name: /^QUIC could displace TCP for mobile traffic, Idea/ }));
  await waitFor(() => expect(screen.getByRole("heading", { level: 2, name: /QUIC could displace TCP/ })).toHaveFocus());
});


it.each(["memoryLearningSettingsSet", "configUpdate"] as const)("reports a failed %s when resuming learning", async method => {
  const { bridge, view, user } = await fixture(async (bridge, loupist) => {
    const scope = { kind: "project" as const, loupistId: loupist.id };
    const current = await bridge.configRead({ scope });
    await bridge.configUpdate({ scope, expectedRevision: current.revision, set: { chat: { use_memory: false, update_memory: false } }, unset: [] });
    await bridge.memoryLearningSettingsSet({ loupistId: loupist.id, learnMethods: false });
  });
  vi.spyOn(bridge, method).mockRejectedValueOnce(new Error("write failed"));
  render(view());
  await user.click(await screen.findByRole("button", { name: "Resume" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't resume learning. Check the learning settings and try again.");
});


it("debounces Lens search while the user types and cancels a cleared query", async () => {
  const { bridge, view } = await fixture();
  const search = vi.spyOn(bridge, "knowledgeLensSearch").mockResolvedValue([]);
  const rendered = render(view());
  const input = await screen.findByRole("searchbox");
  vi.useFakeTimers();
  try {
    fireEvent.change(input, { target: { value: "cash" } });
    fireEvent.change(input, { target: { value: "cash flow" } });
    expect(search).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(search).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ query: "cash flow" }));
    fireEvent.change(input, { target: { value: "margin" } });
    fireEvent.change(input, { target: { value: "" } });
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(search).toHaveBeenCalledTimes(1);
    rendered.unmount();
  } finally { vi.useRealTimers(); }
});

it("offers + Add principle on an empty Lens and opens the principle it saves", async () => {
  const { bridge, loupist, view, user } = await fixture();
  // A new Loupist: no methods or pages yet.
  const catalog = bridge.knowledgeCatalog.bind(bridge);
  vi.spyOn(bridge, "knowledgeCatalog").mockImplementation(async request => ({ ...await catalog(request), lenses: [] }));
  for (const principle of await bridge.principleList({ loupistId: loupist.id })) await bridge.principleArchive({ loupistId: loupist.id, recordId: principle.recordId, archived: true });
  render(view());
  const page = await screen.findByRole("region", { name: /’s Lens$/ });
  await within(page).findByText(/None yet\. Tell it a rule in a chat, or add one here\./);
  // Nothing to search yet.
  expect(within(page).queryByRole("searchbox")).toBeNull();
  await user.click(within(page).getByRole("button", { name: "+ Add principle" }));
  await user.type(within(page).getByRole("textbox", { name: "Statement" }), "Check capacity costs before trusting a margin recovery.");
  await user.click(within(page).getByRole("button", { name: "Save" }));
  expect(await within(page).findByRole("complementary", { name: /Check capacity costs before trusting a margin recovery/ })).toBeVisible();
  expect((await bridge.principleList({ loupistId: loupist.id })).map(item => item.statement)).toContain("Check capacity costs before trusting a margin recovery.");
});

it("edits, copies as Markdown, and removes a principle without showing mechanical usage counters", async () => {
  let recordId = "";
  const { bridge, loupist, view, user } = await fixture(async (bridge, loupist) => {
    recordId = (await bridge.principleCreate({ loupistId: loupist.id, statement: "Check cash before profit.", origin: "settings" })).recordId;
    (bridge as unknown as { state: { memoryUsage: Record<string, unknown> } }).state.memoryUsage = {
      [loupist.id]: [{ recordId, usedCount: 1, lastUsedAtMs: Date.UTC(2026, 9, 28), usedIn: [{ chatId: "chat-margin", atMs: Date.UTC(2026, 9, 28) }] }],
    };
  });
  const update = vi.spyOn(bridge, "principleUpdate");
  const archive = vi.spyOn(bridge, "principleArchive");
  render(view(recordId));
  const reader = await screen.findByRole("complementary", { name: "Check cash before profit." });
  expect(within(reader).queryByText(/Counted once per completed reply/)).toBeNull();
  expect(within(reader).queryByText("View Markdown")).toBeNull();
  expect(reader).not.toHaveTextContent(/does not (?:mean|prove)/i);
  await user.click(within(reader).getByRole("button", { name: "Edit" }));
  const statement = within(reader).getByRole("textbox", { name: "Statement" });
  await user.clear(statement);
  await user.type(statement, "Check cash. Then the story.");
  await user.click(within(reader).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(update).toHaveBeenCalledWith(expect.objectContaining({ recordId, statement: "Check cash. Then the story." })));
  const reread = await screen.findByRole("complementary", { name: /Check cash/ });
  await user.click(within(reread).getByRole("button", { name: "More actions" }));
  expect(await screen.findByRole("menuitem", { name: "Copy as Markdown" })).toBeVisible();
  await user.keyboard("{Escape}");
  await user.click(within(reread).getByRole("button", { name: "Remove from Lens" }));
  await waitFor(() => expect(archive).toHaveBeenCalledWith({ loupistId: loupist.id, recordId, archived: true }));
});

const growthEvent = (loupistId: string, index: number, kind: GrowthEvent["kind"], extra: Partial<GrowthEvent> = {}): GrowthEvent => ({
  eventId: `growth-${String(index).padStart(5, "0")}`, loupistId, atMs: Date.UTC(2026, 0, 1) + index * 60_000, kind, actor: "loupist",
  recordId: null, subjectId: `node-${index}`, originChatId: null, originMessageId: null, summary: "", beforeSummary: null, afterSummary: null, ...extra,
});

async function hostGrowth(bridge: MockLoupistBridge, loupistId: string, growth: GrowthEvent[]) {
  const { knowledgeGrowthEvents } = await import("../../bridge/mock/knowledge");
  const state = (bridge as unknown as { state: MockBridgeState }).state;
  await knowledgeGrowthEvents(state, { loupistId });
  (state.knowledgeStores[loupistId] as { growth: GrowthEvent[] }).growth = growth;
  return { state, knowledgeGrowthEvents };
}

it("shows the newest History and the Lens pages it changed once the record takes more than one page", async () => {
  const { bridge, loupist, view, user } = await fixture();
  const total = 6_201;
  const events = Array.from({ length: total }, (_, index) => growthEvent(loupist.id, index, "entity_added"));
  const windowStart = total - 500;
  events[0] = growthEvent(loupist.id, 0, "lens_created", { recordId: "lens-idea-quic", summary: "QUIC" });
  events[windowStart] = growthEvent(loupist.id, windowStart, "lens_revised", { recordId: "decoy-oldest" });
  for (let offset = 1; offset <= 19; offset += 1) events[windowStart + offset] = growthEvent(loupist.id, windowStart + offset, "lens_revised", { recordId: `decoy-${offset}` });
  events[total - 2] = growthEvent(loupist.id, total - 2, "schema_extended", { summary: "Shipping routes", recordId: null, subjectId: null });
  events[total - 1] = growthEvent(loupist.id, total - 1, "lens_revised", { recordId: "lens-subject-tcp", summary: "TCP" });
  const { state, knowledgeGrowthEvents } = await hostGrowth(bridge, loupist.id, events);
  const readGrowth = vi.fn((request: GrowthEventsQuery) => knowledgeGrowthEvents(state, request));
  bridge.knowledgeGrowthEvents = readGrowth;
  const readLens = vi.spyOn(bridge, "knowledgeLensRead");
  render(view());
  await user.click(await screen.findByRole("tab", { name: /History/ }));
  expect(await screen.findByRole("button", { name: /The World now also tracks Shipping routes/ })).toBeVisible();
  expect(screen.getByRole("button", { name: /Added “Overview” on TCP/ })).toBeVisible();
  expect(screen.queryByRole("button", { name: /on QUIC could displace/ })).toBeNull();
  expect(readGrowth).toHaveBeenCalledTimes(2);
  expect(readGrowth.mock.calls[0]![0]).toEqual(expect.objectContaining({ limit: 5000 }));
  expect(readGrowth.mock.calls[0]![0].cursor).toBeUndefined();
  expect(readGrowth.mock.calls[1]![0].cursor).toEqual(expect.any(String));
  // The first 20 reads are History's attached lenses (before Pages' usePageFacts reads visible rows).
  const attached = readLens.mock.calls.slice(0, 20).map(call => call[0].recordId);
  expect(attached).toContain("lens-subject-tcp");
  expect(attached).toContain("decoy-19");
  expect(attached).not.toContain("decoy-oldest");
  expect(attached).not.toContain("lens-idea-quic");
  await user.click(screen.getByRole("tab", { name: /Pages/ }));
  expect(await screen.findByRole("button", { name: /^TCP, Topic/ })).toBeVisible();
});

it.each(["repeated cursor", "rejected page"] as const)("does not treat a %s as the latest History, and leaves the rest of Lens usable", async (failure) => {
  const { bridge, loupist, view, user } = await fixture();
  const events = Array.from({ length: 5001 }, (_, index) => growthEvent(loupist.id, index, "entity_added"));
  events[4999] = growthEvent(loupist.id, 4999, "schema_extended", { summary: "Partial vocabulary", recordId: null, subjectId: null });
  events[5000] = growthEvent(loupist.id, 5000, "schema_extended", { summary: "Shipping routes", recordId: null, subjectId: null });
  const { state, knowledgeGrowthEvents } = await hostGrowth(bridge, loupist.id, events);
  let calls = 0;
  bridge.knowledgeGrowthEvents = async request => {
    calls += 1;
    const page = await knowledgeGrowthEvents(state, request);
    if (!request.cursor) return page;
    if (failure === "rejected page") throw new Error("growth event cursor is invalid");
    return { ...page, nextCursor: request.cursor };
  };
  render(view());
  expect(await screen.findByRole("button", { name: /^TCP, Topic/ })).toBeVisible();
  expect(screen.queryByText("Couldn’t load the Lens.")).toBeNull();
  await user.click(screen.getByRole("tab", { name: /History/ }));
  expect(await screen.findByRole("button", { name: /You taught a principle: Check operating cash flow/ })).toBeVisible();
  expect(screen.queryByText(/Partial vocabulary|Shipping routes/)).toBeNull();
  expect(calls).toBe(2);
});

it("drops a growth page that arrives after History has been read again", async () => {
  const { bridge, loupist, view, user } = await fixture();
  const total = 6_201;
  const events = Array.from({ length: total }, (_, index) => growthEvent(loupist.id, index, "entity_added"));
  events[total - 1] = growthEvent(loupist.id, total - 1, "schema_extended", { summary: "Shipping routes", recordId: null, subjectId: null });
  const { state, knowledgeGrowthEvents } = await hostGrowth(bridge, loupist.id, events);
  let sawCursor = false;
  let releaseStale: ((page: GrowthEventsPage) => void) | undefined;
  bridge.knowledgeGrowthEvents = request => {
    const page = knowledgeGrowthEvents(state, request);
    if (!request.cursor || sawCursor) return page;
    sawCursor = true;
    return new Promise(resolve => { releaseStale = resolve; });
  };
  let finished: ((event: LearningReviewFinishedEvent) => void) | undefined;
  vi.spyOn(bridge, "onLearningReviewFinished").mockImplementation(handler => { finished = handler; return () => {}; });
  render(view());
  await waitFor(() => expect(sawCursor).toBe(true));
  await act(async () => {
    finished!({ loupistId: loupist.id, review: { reviewId: "again", status: "deferred", reason: "no_reusable_pattern", evidenceCount: 0, createdAtMs: 1 } });
  });
  expect(await screen.findByRole("button", { name: /^TCP, Topic/ })).toBeVisible();
  await user.click(screen.getByRole("tab", { name: /History/ }));
  expect(await screen.findByRole("button", { name: /The World now also tracks Shipping routes/ })).toBeVisible();
  if (!releaseStale) throw new Error("the first cursor page was not still in flight");
  const stalePage = releaseStale;
  await act(async () => { stalePage({ events: [growthEvent(loupist.id, 9_999, "schema_extended", { summary: "Stale vocabulary", recordId: null, subjectId: null })], nextCursor: null }); });
  expect(screen.getByRole("button", { name: /The World now also tracks Shipping routes/ })).toBeVisible();
  expect(screen.queryByText(/Stale vocabulary/)).toBeNull();
});
