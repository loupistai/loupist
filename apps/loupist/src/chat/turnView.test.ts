import i18n from "@/i18n";
import type { ChatMessage, ChatProgressItem } from "../types";
import { evidenceFixture } from "../test/evidenceFixtures";
import { answerText, deriveTurnStatus, deriveTurnView, isShortNote, receiptDuration, type TurnInput, type TurnView } from "./turnView";

const start = Date.UTC(2026, 9, 31, 9, 0, 0);
const now = start + 12_000;
const message = (extra: Partial<ChatMessage> = {}): ChatMessage =>
  ({ id: "answer", role: "assistant", status: "streaming", content: "", created_at: new Date(start).toISOString(), ...extra });
const view = (msg: ChatMessage, extra: Partial<Omit<TurnInput, "message">> = {}): TurnView =>
  deriveTurnView({ message: msg, now, lastActivityAt: now, stopping: false, retry: { attempt: 1, offered: false }, ...extra });

type Tool = Extract<ChatProgressItem, { kind: "tool" | "system" }>;
const step = (id: string, extra: Partial<Tool> = {}): Tool => ({ id, kind: "tool", toolName: "web_search", category: "web", operation: "search", action: "Searched the web", status: "succeeded", startedAtMs: start + 1_000, finishedAtMs: start + 2_000, target: null, href: null, ...extra });
const search = step("search");
const reading = step("read", { toolName: "web_fetch", operation: "read", action: "Read a web source", running: "Reading hanul.example", status: "running", resultIds: [`ev_${"a".repeat(32)}`], target: "Q3 review · hanul.example", finishedAtMs: null });
const read: Tool = { ...reading, status: "succeeded", finishedAtMs: start + 4_000 };
const draft: ChatProgressItem = { id: "commentary-9", kind: "commentary", text: "Margin fell while" };
const note = (id: string, text = "I’ll read the report first."): ChatProgressItem => ({ id, kind: "commentary", text });

const keys = (turn: TurnView) => turn.segments.map((segment) => `${segment.kind}:${segment.key}`);
const prose = (turn: TurnView) => turn.segments.flatMap((segment) => segment.kind === "prose" ? [segment] : []);
const ledger = (turn: TurnView) => turn.segments.find((segment) => segment.kind === "ledger");
const line = (turn: TurnView) => turn.footer.kind === "live" ? turn.footer.line : null;
const writing = (id: string, answerLength = 0) => ({ id, answerLength, settled: false });

afterEach(async () => { await i18n.changeLanguage("en"); });

describe("the live line", () => {
  it.each<[string, ChatMessage, Partial<Omit<TurnInput, "message">>, { label: string; target?: string | null; glyph: string; sheen: boolean; more?: number }]>([
    ["no signal from the host yet", message(), {}, { label: "Starting", glyph: "phase", sheen: true }],
    ["thinking", message({ phase: "thinking" }), {}, { label: "Thinking", glyph: "phase", sheen: true }],
    ["between steps, transitions to Thinking instead of holding past-tense step labels", message({ phase: "tool", progress: { startedAtMs: start, items: [search, read], finishedAtMs: null } }), {}, { label: "Thinking", glyph: "phase", sheen: true }],
    ["a step running", message({ phase: "tool", progress: { startedAtMs: start, items: [search, reading], finishedAtMs: null } }), {},
      { label: "Reading a web source", target: "Q3 review · hanul.example", glyph: "web", sheen: true }],
    ["a long step, 15 s without host activity", message({ phase: "tool", progress: { startedAtMs: start, items: [reading], finishedAtMs: null } }), { lastActivityAt: now - 16_000 },
      { label: "Reading a web source", target: "Still working", glyph: "web", sheen: true }],
    ["silence with no step", message({ phase: "thinking" }), { lastActivityAt: now - 16_000 }, { label: "Still working", glyph: "phase", sheen: true }],
    ["writing", message({ phase: "writing", draft: writing("commentary-9"), progress: { startedAtMs: start, items: [search, draft], finishedAtMs: null } }), {}, { label: "Writing", glyph: "writing", sheen: true }],
    ["the host finished but the last words are still revealed", message({ status: "complete", content: "Done." }), { holding: true }, { label: "Writing", glyph: "writing", sheen: true }],
    ["stop requested", message({ phase: "tool", progress: { startedAtMs: start, items: [reading], finishedAtMs: null } }), { stopping: true }, { label: "Stopping", glyph: "stopping", sheen: false }],
  ])("%s", (_name, msg, extra, expected) => {
    expect(line(view(msg, extra))).toMatchObject({ target: null, more: 0, ...expected });
  });

  it("names the newest of three running steps and counts the others", () => {
    const steps = ["a", "b", "c"].map((id, index) => step(id, { toolName: "dart_financials", category: "finance", operation: "read", status: "running", target: `Company ${index}`, finishedAtMs: null }));
    expect(line(view(message({ phase: "tool", progress: { startedAtMs: start, items: steps, finishedAtMs: null } })))).toMatchObject({ target: "Company 2", more: 2, glyph: "finance" });
  });

  it("waits for the reader in amber words when a question or approval waits, and never says a step failed", () => {
    const asked = view(message({ phase: "tool", progress: { startedAtMs: start, items: [reading], questions: [
      { requestId: "ask", itemId: "read", question: "Which period?", options: [{ label: "Quarterly" }], state: "waiting", requestedAtMs: now - 2_000 },
    ], finishedAtMs: null } }));
    expect(asked.state.kind).toBe("awaiting_approval");
    expect(line(asked)).toMatchObject({ kind: "waiting", label: "Waiting for you", glyph: "waiting", sheen: false });
    const failed = view(message({ phase: "tool", progress: { startedAtMs: start, items: [{ ...read, status: "failed" }], finishedAtMs: null } }));
    expect(line(failed)?.label).toBe("Thinking");
  });

  it("uses the catalog's label for a known tool, in Korean too, whatever the host wrote", async () => {
    await i18n.changeLanguage("ko");
    const live = line(view(message({ phase: "tool", progress: { startedAtMs: start, items: [reading], finishedAtMs: null } })));
    expect(live?.label).toBe("웹 자료 읽는 중");
    expect(live?.label).not.toMatch(/[A-Za-z]/u);
    expect(line(view(message()))?.label).toBe("시작하는 중");
    expect(line(view(message({ phase: "writing" })))?.label).toBe("답변 작성 중");
  });

  it("does not count or name the plan and the question tool", () => {
    const plan = step("plan", { toolName: "plan_update", category: "system", operation: "generic", status: "running", finishedAtMs: null });
    const turn = view(message({ phase: "tool", progress: { startedAtMs: start, items: [search, plan], finishedAtMs: null } }));
    expect(line(turn)?.label).toBe("Thinking");
    expect(ledger(turn)).toMatchObject({ ledger: { text: "1 step" } });
  });

  describe("between steps, shows current waiting phase or latest note", () => {
    const fetched = (id: string) => step(id, { toolName: "web_fetch", operation: "read", action: "Read hanul.example" });
    const between = (items: ChatProgressItem[], extra: Partial<Omit<TurnInput, "message">> = {}) =>
      line(view(message({ phase: "thinking", progress: { startedAtMs: start, items, finishedAtMs: null } }), extra));

    it("transitions to Thinking after finished web reads in both locales", async () => {
      const reads = Array.from({ length: 10 }, (_, index) => fetched(`r${index}`));
      expect(between([search, ...reads])).toMatchObject({ kind: "thinking", label: "Thinking", glyph: "phase", target: null, more: 0 });
      await i18n.changeLanguage("ko");
      expect(between([search, ...reads])).toMatchObject({ kind: "thinking", label: "생각하는 중", glyph: "phase" });
    });

    it("transitions to Thinking after a completed calculation", async () => {
      const calculated = step("calc", { toolName: "calculate", category: "compute", operation: "calculate", action: "Calculated the margin" });
      expect(between([fetched("r1"), calculated])).toMatchObject({ kind: "thinking", label: "Thinking", glyph: "phase" });
      await i18n.changeLanguage("ko");
      expect(between([fetched("r1"), calculated])?.label).toBe("생각하는 중");
    });

    it.each([
      ["a reference link and its definition", "Compared with [the filing][1].\n\n[1]: https://secret.example/a", "Compared with the filing."],
      ["a shortcut reference link", "Compared with [the filing].\n\n[the filing]: https://secret.example/a", "Compared with the filing."],
      ["an HTML anchor", 'Read <a href="https://secret.example/h">the filing</a>.', "Read the filing."],
      ["an autolink", "See <https://secret.example/token>.", "See secret.example."],
      ["a bare URL", "Details are at https://www.secret.example/path?token=abc.", "Details are at secret.example."],
      ["other HTML tags", "The margin<br/> fell <em>sharply</em>.", "The margin fell sharply."],
      ["a tag written around another", "Rates <<b>script>held.", "Rates held."],
      ["bold, a code span and an inline link", "The **filing** uses `EBIT` from [the review](https://secret.example/r).", "The filing uses EBIT from the review."],
      ["a heading", "## Next I’ll compare margins.", "Next I’ll compare margins."],
      ["a list marker", "- Next I’ll compare margins.", "Next I’ll compare margins."],
    ])("shows only what a reader of the note sees for %s, on the line and in the announcement", (_name, text, shown) => {
      const turn = view(message({ phase: "thinking", progress: { startedAtMs: start, items: [fetched("r1"), note("n1", text)], finishedAtMs: null } }));
      expect(line(turn)).toMatchObject({ kind: "note", label: shown });
      expect(turn.announce).toBe(shown);
      expect(turn.announce).not.toMatch(/secret\.example\/|https?:|<|\]/u);
    });

    it("shows a note's last sentence when the note came after the batch", async () => {
      const items = [fetched("r1"), fetched("r2"), note("n1", "The **filing** and [the review](https://hanul.example) agree on revenue. Next I’ll check web:abc12345 margins\nagainst last year.")];
      expect(between(items)).toMatchObject({ kind: "note", glyph: "phase", label: "Next I’ll check margins against last year.", target: null });
      await i18n.changeLanguage("ko");
      expect(between([fetched("r1"), note("n1", "공시와 보고서의 매출이 일치합니다. 다음으로 작년 대비 마진을 확인하겠습니다.")])?.label).toBe("다음으로 작년 대비 마진을 확인하겠습니다.");
    });

    it("returns to Thinking after tools that followed a note", () => {
      expect(between([note("n1", "I’ll read both reports."), fetched("r1"), fetched("r2"), step("bad", { status: "failed" })])).toMatchObject({ kind: "thinking", label: "Thinking" });
      expect(between([fetched("r1"), { ...fetched("r2"), status: "failed" }, fetched("r3")])?.label).toBe("Thinking");
      expect(between([fetched("r1"), search, fetched("r2")])?.label).toBe("Thinking");
    });

    it("returns to Thinking after steps following a note", () => {
      expect(between([fetched("r1"), note("n1", "One more source."), fetched("r2")])?.label).toBe("Thinking");
      expect(between([fetched("r1"), fetched("r2"), note("n1", "Two more sources."), fetched("r3"), fetched("r4")])?.label).toBe("Thinking");
      expect(between([fetched("r1"), note("n1", "Two more."), fetched("r2"), { ...fetched("r3"), status: "failed" }, fetched("r4")])?.label).toBe("Thinking");
    });

    it("gives a note line the working line the reply's own footer shows when the note is on the page", () => {
      const items = [fetched("r1"), note("n1", "Comparing the two now.")];
      expect(between(items)?.besideNote).toMatchObject({ kind: "thinking", label: "Thinking", glyph: "phase" });
      expect(between([fetched("r1"), fetched("r2")])?.besideNote).toBeUndefined();
    });

    it("becomes Still working after 15 s of silence after completed tools or a stalled trailing note", () => {
      const stalled = { lastActivityAt: now - 16_000 };
      expect(between([fetched("r1"), fetched("r2")], stalled)).toMatchObject({ kind: "still", label: "Still working" });
      expect(between([fetched("r1"), note("n1", "Comparing the two now.")], stalled)).toMatchObject({ kind: "still", label: "Still working" });
    });

    it("with neither, reads Thinking and then Still working, as before", () => {
      expect(between([])).toMatchObject({ kind: "thinking", label: "Thinking" });
      expect(between([], { lastActivityAt: now - 16_000 })).toMatchObject({ kind: "still", label: "Still working" });
      expect(between([{ ...search, status: "failed" }], { lastActivityAt: now - 16_000 })).toMatchObject({ kind: "still" });
    });

    it("leaves Writing, a running step and its Still working target as they were", () => {
      const live = message({ phase: "tool", progress: { startedAtMs: start, items: [note("n1", "Reading the report."), reading], finishedAtMs: null } });
      expect(line(view(live, { lastActivityAt: now - 16_000 }))).toMatchObject({ kind: "step", label: "Reading a web source", target: "Still working" });
      expect(line(view(message({ phase: "writing", draft: writing("commentary-9"), progress: { startedAtMs: start, items: [read, draft], finishedAtMs: null } })))?.label).toBe("Writing");
    });
  });

  it("agrees with the cheap status the pill redraws every second", () => {
    const msg = message({ phase: "tool", progress: { startedAtMs: start, items: [search, reading], finishedAtMs: null } });
    const turn = view(msg);
    expect(deriveTurnStatus({ message: msg, now, lastActivityAt: now, stopping: false, retry: { attempt: 1, offered: false } })).toEqual({ phase: turn.phase, state: turn.state, footer: turn.footer });
  });

  it("announces the label and target while live, and the trail's line once settled", () => {
    expect(view(message({ phase: "tool", progress: { startedAtMs: start, items: [reading], finishedAtMs: null } })).announce).toBe("Reading a web source · Q3 review · hanul.example");
    expect(view(message({ status: "complete", content: "Done.", progress: { startedAtMs: start, finishedAtMs: start + 30_000, items: [search] } })).announce).toBe("1 step · 30s");
  });
});

describe("the ledger", () => {
  it("is one per turn, however notes and batches of steps alternate", () => {
    const items: ChatProgressItem[] = [note("n0", "First I’ll read the notes, then the filings and the review, and check everything against the segment figures in some detail before writing anything at all, because the numbers in the review and in the filing need to agree with each other before they can be compared with anything else in a useful way, which takes a while."), step("a"), step("b"), note("n1", "Now the filings."), step("c"), note("n2", "Then the review."), step("d"), step("e")];
    const turn = view(message({ status: "complete", content: "Done.", progress: { startedAtMs: start, finishedAtMs: start + 5_000, items } }));
    expect(turn.segments.filter((segment) => segment.kind === "ledger")).toHaveLength(1);
    // The ledger stands where the first step happened; a short note gives its place to the next text.
    expect(keys(turn)).toEqual(["prose:n0", "ledger:activity", "prose:answer"]);
    expect(ledger(turn)?.progress.items.map((item) => item.id)).toEqual(["n0", "a", "b", "n1", "c", "n2", "d", "e"]);
    // Only notes replaced on the page appear in the trail's Notes group; n0 stayed on the page.
    expect(ledger(turn)?.trail.notes.map((item) => item.id)).toEqual(["n1", "n2"]);
  });

  it("leaves an empty result out of what did not work and keeps a refused value in it", () => {
    const empty = step("empty", { status: "failed", failureReason: "empty_result", toolName: "dart_financials", category: "finance", operation: "read" });
    const refused = step("refused", { status: "failed", failureReason: "invalid_input" });
    const only = view(message({ status: "complete", content: "The report is not filed.", progress: { startedAtMs: start, finishedAtMs: start + 2_000, items: [empty] } }));
    expect(ledger(only)?.trail.counts).toMatchObject({ steps: 1, read: 0, problems: 0 });
    expect(only.announce).toBe("1 step · 2s");
    const done = view(message({ status: "complete", content: "The report is not filed.", progress: { startedAtMs: start, finishedAtMs: start + 2_000, items: [empty, refused] } }));
    expect(ledger(done)?.trail.counts).toMatchObject({ steps: 2, problems: 1 });
    expect(done.announce).toBe("2 steps · 1 did not work · 2s");
  });

  it("says the same parts while running and once settled, with the duration only at the end", () => {
    const failed = step("f", { status: "failed" });
    const running = view(message({ phase: "tool", progress: { startedAtMs: start, items: [search, failed, reading], finishedAtMs: null } }));
    expect(ledger(running)).toMatchObject({ live: true, ledger: { text: "3 steps · 1 did not work", settled: false } });
    const evidence = [evidenceFixture({ id: `ev_${"a".repeat(32)}`, url: "https://hanul.example/q3" })];
    const done = view(message({ status: "complete", content: "Done.", evidence_refs: evidence, progress: { startedAtMs: start, finishedAtMs: start + 72_000, items: [search, failed, read] } }));
    // The answer's source count is the footer's Sources (n), not part of this line.
    expect(ledger(done)?.live).toBe(false);
    expect(ledger(done)?.ledger).toEqual({ text: "1 read · 1 did not work · 1m 12s", settled: true });
  });

  it("ends a stopped reply's line with how long it worked", () => {
    const stopped = view(message({ status: "aborted", content: "Margin fell", progress: { startedAtMs: start, finishedAtMs: start + 12_000, items: [search, { ...reading, status: "stopped" }] } }));
    expect(ledger(stopped)?.ledger.text).toBe("2 steps · stopped after 12s");
  });

  it("counts steps while a plan item is active: the plan is not a progress bar", () => {
    const plan = { items: [
      { id: "one", label: "Read the report", status: "done" as const, activatedAtMs: start },
      { id: "two", label: "Compare inventory", status: "active" as const, activatedAtMs: start + 1 },
      { id: "three", label: "Check your rules", status: "pending" as const },
    ] };
    expect(ledger(view(message({ phase: "tool", progress: { startedAtMs: start, plan, items: [search], finishedAtMs: null } })))?.ledger.text).toBe("1 step");
  });

  it("gathers the turn's steps by kind in a fixed order, wherever they happened, and counts them on the line", () => {
    const site = (id: string) => evidenceFixture({ id, url: "https://dart.fss.or.kr/filing" });
    const statements = step("fin", { toolName: "dart_financials", category: "finance", operation: "read" });
    const notes = step("mem", { toolName: "world_read", category: "memory", operation: "read" });
    const python = step("py", { toolName: "run_python", category: "compute", operation: "execute" });
    const first = step("s1", { toolName: "web_fetch", operation: "read", resultIds: ["e1"] });
    const second = step("s2", { toolName: "web_fetch", operation: "read", resultIds: ["e2"] });
    const turn = view(message({ phase: "tool", evidence_refs: [site("e1"), { ...site("e2"), title: "Another filing" }], progress: { startedAtMs: start, items: [notes, first, statements, second, python, { ...statements, id: "fin2", status: "failed" }], finishedAtMs: null } }));
    expect(ledger(turn)?.trail.runs).toHaveLength(1);
    expect(ledger(turn)?.trail.runs[0]?.groups.map((group) => [group.kind, group.steps.map((member) => member.item.id)])).toEqual([
      ["data", ["fin"]], ["web", ["s1", "s2"]], ["memory", ["mem"]], ["calculation", ["py"]], ["problem", ["fin2"]],
    ]);
    expect(ledger(turn)?.ledger.text).toBe("4 read · 1 computed · 1 did not work");
  });

  it("does not count loading a research tool as a read: it reads nothing the answer can cite", () => {
    const load = step("load", { toolName: "capability_load", category: "finance", operation: "read", action: "Prepared a research tool" });
    const statements = step("fin", { toolName: "dart_financials", category: "finance", operation: "read" });
    const turn = view(message({ phase: "tool", progress: { startedAtMs: start, items: [load, statements], finishedAtMs: null } }));
    expect(ledger(turn)?.trail.runs[0]?.groups.map((group) => group.kind)).toEqual(["data", "setup"]);
    expect(ledger(turn)?.ledger.text).toBe("1 read");
  });

  it("never opens by itself and has no alarm state", () => {
    const turn = view(message({ status: "complete", content: "Done.", progress: { startedAtMs: start, finishedAtMs: start + 100, items: [{ ...search, status: "failed" }] } }));
    expect(ledger(turn)).not.toHaveProperty("autoExpand");
    expect(ledger(turn)).not.toHaveProperty("tone");
  });

  it("has no ledger for a fast answer with no steps", () => {
    expect(ledger(view(message({ status: "complete", content: "Done." })))).toBeUndefined();
  });

  it("writes durations as words", async () => {
    expect([receiptDuration(400), receiptDuration(34_200), receiptDuration(72_000)]).toEqual(["1s", "34s", "1m 12s"]);
    await i18n.changeLanguage("ko");
    expect(receiptDuration(72_000)).toBe("1분 12초");
  });
});

describe("segments, in the order they happened", () => {
  it("keys the live answer by its draft and keeps that key once it settles, in the store's copy too", () => {
    const preamble = note("commentary-0", "I’ll start with the notes. ".repeat(12));
    const live = view(message({ phase: "writing", draft: writing("commentary-9"), progress: { startedAtMs: start, items: [preamble, search, read, draft], finishedAtMs: null } }));
    expect(keys(live)).toEqual(["prose:commentary-0", "ledger:activity", "prose:commentary-9"]);
    expect(prose(live)).toMatchObject([{ tone: "note", short: false, streaming: false }, { tone: "answer", streaming: true, text: "Margin fell while" }]);
    const settled = message({ status: "complete", content: "Margin fell while revenue grew.", answer_key: "commentary-9", progress: { startedAtMs: start, finishedAtMs: start + 9_000, items: [preamble, search, read] } });
    expect(keys(view(settled))).toEqual(keys(live));
    expect(keys(view({ ...settled, answer_key: undefined }))).toEqual(["prose:commentary-0", "ledger:activity", "prose:answer"]);
  });

  it("joins a second answer turn to the settled text under the answer's key", () => {
    const second = note("commentary-4", "Then the inventory.");
    const turn = view(message({ phase: "writing", content: "First answer.", answer_key: "commentary-1", draft: writing("commentary-4", "First answer.".length), progress: { startedAtMs: start, items: [search, second], finishedAtMs: null } }));
    expect(prose(turn)).toEqual([{ kind: "prose", key: "commentary-1", text: "First answer.\n\nThen the inventory.", tone: "answer", streaming: true }]);
  });

  it("turns a draft a tool call followed into a note, in place, under the same key", () => {
    const preamble = note("commentary-1");
    const live = view(message({ phase: "writing", draft: writing("commentary-1"), progress: { startedAtMs: start, items: [preamble], finishedAtMs: null } }));
    const closed = view(message({ phase: "tool", draft: writing("commentary-1"), progress: { startedAtMs: start, items: [preamble, reading], finishedAtMs: null } }));
    expect(prose(live)[0]).toMatchObject({ key: "commentary-1", tone: "answer" });
    expect(prose(closed)[0]).toMatchObject({ key: "commentary-1", tone: "note", short: true });
  });

  it("lets a short note give its place to the text after it; a long note stays as content", () => {
    const short = note("n1", "Checking the filing.");
    const replaced = view(message({ phase: "writing", content: "Revenue rose 8%.", answer_key: "c3", draft: { id: "c3", answerLength: 0, settled: true }, progress: { startedAtMs: start, items: [search, short], finishedAtMs: null } }));
    expect(keys(replaced)).toEqual(["ledger:activity", "prose:c3"]);
    expect(ledger(replaced)?.progress.items.map((item) => item.id)).toContain("n1");
    const long = note("n1", "Checking the filing.\n\nThe segment table is on page twelve.");
    expect(keys(view(message({ status: "complete", content: "Revenue rose 8%.", progress: { startedAtMs: start, finishedAtMs: start + 1, items: [search, long] } }))))
      .toEqual(["ledger:activity", "prose:n1", "prose:answer"]);
    expect([isShortNote("One line."), isShortNote("- a list"), isShortNote("x".repeat(300)), isShortNote("| a | b |")]).toEqual([true, false, false, false]);
  });

  it("copies every note left on the page and the answer, in page order, but not a note that gave its place", () => {
    const long = note("n1", "Checking the filing.\n\nThe segment table is on page twelve.");
    const short = note("n2", "Now the margins.");
    const done = view(message({ status: "complete", content: "Revenue rose 8%.", progress: { startedAtMs: start, finishedAtMs: start + 1, items: [long, search, short, read] } }));
    expect(keys(done)).toEqual(["prose:n1", "ledger:activity", "prose:answer"]);
    expect(done.footer).toMatchObject({ copyText: "Checking the filing.\n\nThe segment table is on page twelve.\n\nRevenue rose 8%." });
    const notesOnly = view(message({ status: "aborted", content: "", progress: { startedAtMs: start, finishedAtMs: start + 1, items: [long, search] } }));
    expect(notesOnly.footer).toMatchObject({ copyText: "Checking the filing.\n\nThe segment table is on page twelve." });
  });

  it("keeps a chart publish in the ledger and keeps the transcript stable through commit", () => {
    const chart = step("chart", { toolName: "chart_publish", category: "artifact", operation: "publish", status: "running", target: "Margins", finishedAtMs: null });
    const live = view(message({ phase: "writing", draft: writing("commentary-9"), progress: { startedAtMs: start, items: [search, chart, draft], finishedAtMs: null } }));
    expect(keys(live)).toEqual(["ledger:activity", "prose:commentary-9"]);
    expect(ledger(live)?.progress.items).toContainEqual(chart);
    const settled = view(message({ status: "complete", content: "Margin fell.", answer_key: "commentary-9", progress: { startedAtMs: start, finishedAtMs: start + 1, items: [search, { ...chart, status: "succeeded" }] } }));
    expect(keys(settled)).toEqual(keys(live));
    expect(ledger(settled)?.progress.items).toContainEqual({ ...chart, status: "succeeded" });
  });

  it("places a question where it was asked and keeps it there when it settles", () => {
    const ask = step("ask-step", { toolName: "ask_user", category: "capability", operation: "generic", status: "running", finishedAtMs: null });
    const waiting = { requestId: "q", itemId: "ask-step", question: "Which period?", options: [{ label: "Quarterly" }, { label: "Annual" }], state: "waiting" as const, requestedAtMs: 1 };
    const asked = view(message({ phase: "tool", progress: { startedAtMs: start, items: [search, ask, step("after")], questions: [waiting], finishedAtMs: null } }));
    expect(keys(asked)).toEqual(["ledger:activity", "question:question:q"]);
    const answered = view(message({ status: "complete", content: "Done.", progress: { startedAtMs: start, finishedAtMs: start + 1, items: [search, { ...ask, status: "succeeded" }, step("after")], questions: [{ ...waiting, state: "answered", answer: { choice: 1 } }] } }));
    expect(keys(answered)).toEqual(["ledger:activity", "question:question:q", "prose:answer"]);
    expect(ledger(answered)?.ledger.text).toBe("2 steps · 1s");
  });

  it("places both request kinds when their registries reuse the same request ID", () => {
    const request = { requestId: "same", itemId: "read", state: "waiting" as const, requestedAtMs: now };
    const turn = message({ phase: "tool", progress: { startedAtMs: start, items: [reading], finishedAtMs: null,
      questions: [{ ...request, question: "Which period?", options: [{ label: "Annual" }] }],
      approvals: [{ ...request, connectionId: "web", connectionName: "Web", toolName: "web_fetch" }],
    } });
    expect(keys(view(turn, { customConnections: true }))).toEqual(["ledger:activity", "question:question:same", "approval:approval:same"]);
  });

  it("places an approval after the step that waits for it", () => {
    const approval = { requestId: "ok", itemId: "read", connectionId: "web", connectionName: "Web", toolName: "web_fetch", state: "waiting" as const, requestedAtMs: now };
    const turn = message({ phase: "tool", progress: { startedAtMs: start, items: [search, reading], approvals: [approval], finishedAtMs: null } });
    const enabled = view(turn, { customConnections: true });
    expect(keys(enabled)).toEqual(["ledger:activity", "approval:approval:ok"]);
    expect(enabled.state.kind).toBe("awaiting_approval");
    expect(keys(view(turn))).toEqual(["ledger:activity"]);
    expect(view(turn).state.kind).toBe("running");
  });

  it("places a plan-only ledger before the live answer, where it stays once the answer settles", () => {
    const live: ChatProgressItem = { id: "commentary-5", kind: "commentary", text: "Revenue rose" };
    const plan = { items: [{ id: "read", label: "Read the report", status: "active" as const, activatedAtMs: start + 1 }] };
    const running = view(message({ phase: "writing", draft: writing("commentary-5"), progress: { startedAtMs: start, plan, items: [live], finishedAtMs: null } }));
    expect(keys(running)).toEqual(["ledger:activity", "prose:commentary-5"]);
    const settled = view(message({ status: "complete", content: "Revenue rose 8%.", answer_key: "commentary-5", progress: { startedAtMs: start, finishedAtMs: start + 100, plan: { items: [{ ...plan.items[0]!, status: "done" }] }, items: [] } }));
    expect(keys(settled)).toEqual(keys(running));
  });

  it("keeps each source with the ledger, excluding search hits and command output from the count", () => {
    const original = evidenceFixture({ id: "source" });
    const hit = evidenceFixture({ id: "hit", kind: "discovery" });
    const output = evidenceFixture({ id: "result", kind: "derived", tool_name: "calculate" });
    const fetch = step("fetch", { operation: "read", resultIds: ["hit", "result", "source"] });
    const turn = view(message({ status: "complete", content: "Done.", evidence_refs: [hit, original, output], progress: { startedAtMs: start, finishedAtMs: start + 100, items: [fetch] } }));
    expect(ledger(turn)).toMatchObject({ sources: [{ evidence: original }], evidence: [hit, output] });
  });

  it("counts distinct cited Source objects with the same title in the footer and ledger", () => {
    const evidence = evidenceFixture({ id: "ev_a", kind: "saved_context", tool_name: "world_read", read_ref: "first" });
    const ref = { kind: "source" as const, recordId: "library", revisionId: "rev", objectId: "first-source" };
    const memory = { kind: "source" as const, read_ref: "first", title: "Annual report", excerpt: "", as_of: null, section: null, access: "exact_read" as const, knowledge: ref };
    const turn = view(message({ status: "complete", content: "[1](#evidence-ev_a) [1](#evidence-ev_a) [2](#evidence-ev_b)",
      evidence_refs: [evidence, { ...evidence, id: "ev_b", read_ref: "second" }],
      memory_refs: [memory, { ...memory, read_ref: "second", knowledge: { ...ref, objectId: "second-source" } }],
    }));
    const sources = [{ saved: { citations: 2, reference: { objectId: "first-source" } } }, { saved: { citations: 1, reference: { objectId: "second-source" } } }];
    expect(turn.footer).toMatchObject({ kind: "settled", sources });
    expect(ledger(turn)).toMatchObject({ sources });
  });

  it("keeps with the ledger the sources the footer lists, including one no step's results name, and leaves their count to the footer", () => {
    const linked = evidenceFixture({ id: "linked", url: "https://hanul.example/q3", title: "Q3 review" });
    const unlinked = evidenceFixture({ id: "unlinked", url: "https://hanul.example/ir", title: "IR deck" });
    const fetch = step("fetch", { operation: "read", resultIds: ["linked"] });
    const turn = view(message({ status: "complete", content: "Done.", evidence_refs: [linked, unlinked], progress: { startedAtMs: start, finishedAtMs: start + 100, items: [fetch] } }));
    expect(turn.footer).toMatchObject({ kind: "settled", sources: [{ evidence: linked }, { evidence: unlinked }] });
    expect(ledger(turn)).toMatchObject({ sources: [{ evidence: linked }, { evidence: unlinked }], ledger: { text: "1 step · 1s" } });
  });
});

describe("endings", () => {
  it("counts a busy answer down to its own retry, then calls it failed", () => {
    const busy = message({ status: "error", content: "", failure_kind: "rate_limited" });
    expect(view(busy, { retry: { attempt: 1, offered: true } }).footer).toMatchObject({ runState: { kind: "failed", failure: "rate_limited", retryInSeconds: 20 } });
    expect(view(busy, { retry: { attempt: 2, offered: true } }).footer).toMatchObject({ runState: { retryInSeconds: 40 } });
    expect(view({ ...busy, retry_after_seconds: 12 }, { retry: { attempt: 2, offered: true } }).footer).toMatchObject({ runState: { retryInSeconds: 12 } });
    expect(view(busy, { retry: { attempt: 3, offered: true } }).footer).toMatchObject({ runState: { kind: "failed", retryInSeconds: undefined } });
  });

  it("words what a stopped reply kept", () => {
    const steps = [search, read];
    expect(view(message({ status: "aborted", content: "Margin fell while", progress: { startedAtMs: start, items: steps, finishedAtMs: null } })).footer).toMatchObject({ runState: { kind: "stopped", label: "Stopped · kept 2 steps and the text so far" } });
    expect(view(message({ status: "aborted", content: "Response stopped.", progress: { startedAtMs: start, items: [...steps, draft], finishedAtMs: null } })).state).toEqual({ kind: "stopped", kept: "steps_and_draft" });
    expect(view(message({ status: "aborted", content: "" })).state).toEqual({ kind: "stopped", kept: "nothing" });
  });

  it("hides the failure placeholder, keeps a partial answer, and says what was kept", () => {
    expect(prose(view(message({ status: "error", content: "Response could not be completed.", placeholder: true, failure_kind: "other" })))).toEqual([]);
    for (const failure of ["output_limit", "offline", "provider_timeout"] as const) {
      const partial = view(message({ status: "error", content: "The observed revenue increased.", failure_kind: failure }));
      expect(prose(partial)).toMatchObject([{ text: "The observed revenue increased.", tone: "answer", streaming: false }]);
      expect(partial.footer).toMatchObject({ copyText: "The observed revenue increased.", runState: { kind: "failed", failure, keptLabel: "The text so far was kept." } });
    }
  });

  it.each([["en", "Your steps so far were kept."], ["ko", "지금까지의 단계는 남겨 두었습니다."]])("describes only saved steps for an empty failed reply in %s", async (language, label) => {
    await i18n.changeLanguage(language);
    const empty = message({ status: "error", content: "x", placeholder: true, failure_kind: "output_limit" });
    expect(view(empty).footer).toMatchObject({ runState: { keptLabel: null } });
    expect(view({ ...empty, progress: { startedAtMs: start, items: [read], finishedAtMs: null } }).footer)
      .toMatchObject({ runState: { keptLabel: label } });
  });
});

describe("the answer's text", () => {
  const fragmentText = "English names likely.";
  const fragment = note("n7", fragmentText);
  const answer = "매출은 전년 대비 12% 늘었습니다.";
  const calculate = (id: string) => step(id, { toolName: "calculate", category: "compute", operation: "calculate", action: "Calculated" });

  it("draws and copies the final message as the answer; working text between tool calls stays in the timeline", () => {
    const items = [search, fragment, calculate("c1"), calculate("c2")];
    // Live: the fragment closed when its tool call followed; the final message is written after it.
    const live = view(message({ phase: "writing", answer_key: "commentary-9", draft: writing("commentary-9"),
      progress: { startedAtMs: start, items: [...items, { ...draft, text: answer }], finishedAtMs: null } }));
    expect(prose(live).map((segment) => [segment.tone, segment.text])).toEqual([["answer", answer]]);
    const done = view(message({ status: "complete", content: answer, progress: { startedAtMs: start, finishedAtMs: start + 9_000, items } }));
    expect(prose(done).map((segment) => [segment.tone, segment.text])).toEqual([["answer", answer]]);
    expect(ledger(done)?.progress.items.map((item) => item.id)).toContain("n7");
    expect(done.footer).toMatchObject({ copyText: answer });
  });

  // An earlier build stored the fragment in `content`, joined to the answer by a blank line. The stored
  // message keeps no place for its tool calls inside that text (the note was removed when it settled),
  // so a paragraph the model wrote cannot be told from a fragment: the reply shows as stored.
  it("shows an older reply as it was stored", () => {
    const stored = `${fragmentText}\n\n${answer}`;
    const older = view(message({ status: "complete", content: stored, progress: { startedAtMs: start, finishedAtMs: start + 9_000, items: [search, calculate("c1")] } }));
    expect(prose(older).map((segment) => segment.text)).toEqual([stored]);
    expect(older.footer).toMatchObject({ copyText: stored });
  });

  it("leaves the host's stop marker and failure placeholder out of the answer", () => {
    expect(answerText(message({ status: "aborted", content: "Die Umsätze stiegen um 4 %.\n\nResponse stopped." }))).toBe("Die Umsätze stiegen um 4 %.");
    expect(answerText(message({ status: "aborted", content: "Response stopped." }))).toBe("");
    expect(answerText(message({ status: "error", content: "Response could not be completed.", placeholder: true }))).toBe("");
    expect(answerText(message({ status: "complete", content: answer }))).toBe(answer);
  });

  it("never duplicates a commentary note in both the trail and the page, mid-stream or once settled", () => {
    const koreanNote = "확인한 자료에서는 AI 인프라의 강세와 소비자 기기의 약세가 뚜렷하게 갈립니다. 결론의 범위를 구분하겠습니다.";
    const midStream = view(message({
      phase: "tool",
      progress: { startedAtMs: start, finishedAtMs: null, items: [search, note("n-ko", koreanNote), reading] },
    }));
    // Mid-stream: the note is on the page below the trail, so it must NOT also appear in trail.notes.
    expect(prose(midStream).map((segment) => [segment.tone, segment.text])).toEqual([["note", koreanNote]]);
    expect(ledger(midStream)?.trail.notes).toEqual([]);

    // Once the final answer replaces that short note on the page, it moves into trail.notes (still rendered once).
    const settled = view(message({
      status: "complete",
      content: answer,
      progress: { startedAtMs: start, finishedAtMs: start + 5_000, items: [search, note("n-ko", koreanNote), read] },
    }));
    expect(prose(settled).map((segment) => [segment.tone, segment.text])).toEqual([["answer", answer]]);
    expect(ledger(settled)?.trail.notes.map((item) => item.id)).toEqual(["n-ko"]);

    // If a trailing commentary item's text already equals the answer body (e.g. settled without `settles`), render it only once as the answer.
    const matchingBody = view(message({
      status: "streaming",
      phase: "thinking",
      content: koreanNote,
      progress: { startedAtMs: start, finishedAtMs: null, items: [search, note("n-same", koreanNote)] },
    }));
    expect(prose(matchingBody).map((segment) => [segment.tone, segment.text])).toEqual([["answer", koreanNote]]);
    expect(ledger(matchingBody)?.trail.notes).toEqual([]);

    // A distinct earlier note followed by a tool call must NOT be dropped from the timeline even if its text matches the final answer.
    const earlierBeforeTool = view(message({
      status: "complete",
      content: koreanNote,
      progress: { startedAtMs: start, finishedAtMs: start + 5_000, items: [search, note("n-before-tool", koreanNote), read] },
    }));
    expect(prose(earlierBeforeTool).map((segment) => [segment.tone, segment.text])).toEqual([["answer", koreanNote]]);
    expect(ledger(earlierBeforeTool)?.trail.notes.map((item) => item.id)).toEqual(["n-before-tool"]);
  });
});
