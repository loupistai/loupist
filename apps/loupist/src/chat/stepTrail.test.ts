import { afterEach, describe, expect, it } from "vitest";
import i18n from "@/i18n";
import toolCatalog from "../../agent/tool-catalog.json";
import type { ChatEvidenceRef, ChatMessage, ChatProgressItem } from "../types";
import { hundredSteps, ownerTrail } from "../preview/fixtures/ownerTrail";
import { stepVerb } from "./progressLabels";
import { actionLabel } from "./runStatus";
import { SLOW_STEP_MS, TOOL_KINDS, TRAIL_KINDS, buildTrail, describeStep, stepKind, trailDuration, trailSummary, type TrailStep, type TrailView } from "./stepTrail";

const catalog = toolCatalog as unknown as {
  tools: Array<{ name: string; component?: string; progress?: { running: string; done: string } }>;
  components: Array<{ id: string; name: string; connection?: string }>;
};
const labelled = catalog.tools.filter((tool) => tool.progress);
const t = i18n.getFixedT(null, "chat") as unknown as (key: string) => string;

type Step = Extract<ChatProgressItem, { kind: "tool" | "system" }>;
const AT = Date.UTC(2026, 10, 13, 1);
let serial = 0;
const step = (toolName: string | undefined, fields: Partial<Step> = {}): Step => ({
  id: `step-${serial += 1}`, kind: "tool", toolName, category: "finance", operation: "read", action: "Read", target: null, href: null,
  status: "succeeded", startedAtMs: AT, finishedAtMs: AT + 1_000, ...fields,
});
const failed = (toolName: string, fields: Partial<Step> = {}) => step(toolName, { status: "failed", failureReason: "provider_error", ...fields });
const connector = (name: string) => ({ kind: "connector" as const, name });
const unknown = (fields: Partial<Step> = {}) => step("mcp__acme__widget_fetch", { action: "Read Widget fetch", source: connector("Acme Research"), ...fields });

const reply = (items: ChatProgressItem[], extra: Partial<ChatMessage> = {}) => ({
  id: "reply", role: "assistant", status: "complete", content: "x", created_at: new Date(AT).toISOString(),
  progress: { startedAtMs: AT, finishedAtMs: AT + 60_000, items }, ...extra,
}) as ChatMessage;
const trailOf = (items: ChatProgressItem[], extra: Partial<ChatMessage> = {}) => buildTrail(reply(items, extra));
const groupsOf = (trail: TrailView) => trail.runs.flatMap((run) => run.groups);
const stepsOf = (trail: TrailView) => groupsOf(trail).flatMap((group) => group.steps);
const stepOf = (trail: TrailView, id: string) => stepsOf(trail).find((candidate) => candidate.item.id === id) as TrailStep;
const groupOf = (trail: TrailView, id: string) => groupsOf(trail).find((group) => group.steps.some((candidate) => candidate.item.id === id))!;

const owner = ownerTrail(AT);
const ownerReply = reply(owner.items, { progress: { startedAtMs: AT, finishedAtMs: owner.finishedAtMs, items: owner.items }, evidence_refs: owner.evidence });

afterEach(async () => { await i18n.changeLanguage("en"); });

describe("every catalog tool has a kind and words", () => {
  it("lists exactly the catalog's tools in TOOL_KINDS", () => {
    expect(labelled.length).toBeGreaterThan(50);
    expect(labelled.filter((tool) => !TOOL_KINDS.has(tool.name)).map((tool) => tool.name)).toEqual([]);
    const names = new Set(catalog.tools.map((tool) => tool.name));
    expect([...TOOL_KINDS.keys()].filter((name) => !names.has(name))).toEqual([]);
  });

  it.each(["en", "ko"])("names every catalog tool in %s without its tool name", async (language) => {
    await i18n.changeLanguage(language);
    for (const tool of labelled) for (const status of ["running", "succeeded"] as const) {
      const item = step(tool.name, { status, action: `host ${tool.name}` });
      const verb = stepVerb(item);
      const description = describeStep(item);
      expect(verb.fallback, tool.name).toBe(false);
      expect(description.fallback, tool.name).toBe(false);
      expect(description.verb, tool.name).toBe(verb.text);
      expect(description.kind, tool.name).toBe(TOOL_KINDS.get(tool.name));
      expect(verb.text.trim(), tool.name).not.toBe("");
      expect(verb.text, tool.name).not.toContain("_");
      expect(verb.text, tool.name).not.toBe(tool.name);
      expect(verb.text, tool.name).not.toContain("host ");
    }
  });

  it("says each catalog tool in Korean, not in the English it has", async () => {
    const english = new Map(labelled.map((tool) => [tool.name, stepVerb(step(tool.name)).text]));
    await i18n.changeLanguage("ko");
    expect(labelled.filter((tool) => stepVerb(step(tool.name)).text === english.get(tool.name)).map((tool) => tool.name)).toEqual([]);
  });
});

describe("a connection's reads", () => {
  const connections = catalog.components.filter((component) => component.connection);
  const tools = catalog.tools.filter((tool) => connections.some((component) => component.id === tool.component));

  it("resolves every connection tool to its connection's display name", () => {
    expect(tools.length).toBeGreaterThan(10);
    for (const tool of tools) {
      const component = connections.find((candidate) => candidate.id === tool.component)!;
      const description = describeStep(step(tool.name, { source: connector(component.name), target: `${component.name} · some_operation_id` }));
      // A web source is read through the Web Research connection and stays a web source.
      expect(component.id === "web-research" ? ["web", "search"] : ["data", "search"], tool.name).toContain(description.kind);
      expect(description.source, tool.name).toBe(component.name);
      // The operation id reads as words; the connection is named once, by the group.
      expect(description.object, tool.name).toBe("some operation id");
      expect(description.detail, tool.name).toBeUndefined();
      expect(description.fallback, tool.name).toBe(false);
    }
  });

  it("names the group of data reads by the connection, one group per source", () => {
    const trail = trailOf([
      step("kis_read", { source: connector("Korea Investment") }),
      step("worldbank_series", { source: connector("World Bank") }),
      step("kis_read", { source: connector("Korea Investment") }),
      step("mcp__openbb__equity_price_historical", { target: "NVRA,TKSM" }),
      step("mcp__openbb__equity_price_historical", { target: "SIE9.DE" }),
    ]);
    expect(groupsOf(trail).map((group) => [group.key, group.label])).toEqual([
      ["data:Korea Investment", "Read 2 market data series from Korea Investment"],
      ["data:World Bank", "Read 1 market data series from World Bank"],
      ["data:", "Read 2 market data series"],
    ]);
  });

  it("treats a connector read of an unknown tool as market data from that connection", () => {
    expect(stepKind(unknown({ category: "capability" }))).toBe("data");
    expect(stepKind(unknown({ category: "capability", operation: "execute" }))).toBe("setup");
  });
});

describe("a step with no label", () => {
  it("falls back to a sentence, never the host's words or the tool name", () => {
    const used = describeStep(unknown());
    // This is what the completeness test above asserts against for catalog tools.
    expect(used.fallback).toBe(true);
    expect(stepVerb(unknown()).fallback).toBe(true);
    expect(used.verb).toBe("Used Acme Research");
    expect(describeStep(unknown({ status: "running" })).verb).toBe("Using Acme Research");
    expect(describeStep(unknown({ source: undefined })).verb).toBe("Read data");
    expect(describeStep(unknown({ source: undefined, operation: "generic" })).verb).toBe("Did a step");
    expect(describeStep(unknown({ source: undefined, status: "running" }))).toMatchObject({ verb: t("trail.working"), fallback: true });
    expect(describeStep(step(undefined, { action: "Did the host thing" })).verb).toBe("Read data");
    for (const item of [unknown(), unknown({ status: "running", running: "Reading Widget fetch" }), unknown({ source: undefined }), unknown({ source: undefined, status: "running" })]) {
      const words = Object.values(describeStep(item)).filter((value) => typeof value === "string").join(" ");
      expect(words).not.toMatch(/widget|mcp__|_/i);
      expect(actionLabel(item)).toBe(describeStep(item).verb);
    }
  });

  it("falls back in Korean too", async () => {
    await i18n.changeLanguage("ko");
    expect(describeStep(unknown()).verb).toBe("Acme Research 사용함");
    expect(describeStep(unknown({ source: undefined, status: "running" })).verb).toBe("단계 진행 중");
  });

  it("names a bundled market-data route by what it reads", () => {
    expect(describeStep(step("mcp__openbb__equity_fundamental_income", { action: "Read Equity fundamental income" }))).toMatchObject({ verb: "Read income statements", fallback: false, kind: "data" });
  });
});

describe("describeStep", () => {
  it("reads symbols as a short list with the whole list in the title", () => {
    expect(describeStep(unknown({ target: "^A,^B,C,D,E" }))).toMatchObject({ object: "^A, ^B, C +2", objectTitle: "^A, ^B, C, D, E" });
    expect(describeStep(unknown({ target: "7203.T,SAP.DE" }))).toMatchObject({ object: "7203.T, SAP.DE", objectTitle: "7203.T, SAP.DE" });
    expect(describeStep(unknown({ target: "Five-day return, by sector" })).object).toBe("Five-day return, by sector");
  });

  it("reads a connection's operation id as words and does not repeat the connection's name", () => {
    const read = describeStep(step("kis_read", { target: "Korea Investment · domestic_index_daily_by_sector", source: connector("Korea Investment") }));
    expect(read).toMatchObject({ kind: "data", source: "Korea Investment", verb: "Read market data", object: "domestic index daily by sector" });
    expect(read.detail).toBeUndefined();
    // With no connection to name the dataset, an identifier is not drawn at all.
    expect(describeStep(step("mcp__acme__widget_fetch", { target: "widget_daily_by_region" })).object).toBeUndefined();
    expect(describeStep(step("mcp__acme__widget_fetch", { target: "widget_daily_by_region · Nordics" })).object).toBe("Nordics");
    expect(describeStep(step("kis_operation_search", { operation: "search", target: "Korea Investment · investor flows by market", source: connector("Korea Investment") })).object).toBe("investor flows by market");
  });

  it("never draws a web: hash", () => {
    expect(describeStep(step("web_fetch", { category: "web", target: "web:abc123" })).object).toBeUndefined();
    const titled = describeStep(step("web_fetch", { category: "web", target: "Quarterly outlook web:abc123 · rheinkurier.example" }));
    expect(titled).toMatchObject({ object: "Quarterly outlook", detail: "rheinkurier.example" });
    expect(JSON.stringify(titled)).not.toContain("web:");
  });

  it("describes a web source by its evidence: the title once, publisher and date, and where it opens", () => {
    const evidence = {
      id: `ev_${"e".repeat(32)}`, title: "Aktienmarkt: Halbleiterwerte unter Druck", kind: "original", url: "https://rheinkurier.example/maerkte/42", tool_name: "web_fetch",
      retrieved_at: "2026-11-13T02:00:00Z", published_at: "2026-11-12", excerpt: "", excerpt_truncated: false, content_sha256: "c".repeat(64), warnings: [],
    } as ChatEvidenceRef;
    const description = describeStep(step("web_fetch", { category: "web", target: "Aktienmarkt: Halbleiterwerte unter Druck · rheinkurier.example", resultIds: [evidence.id] }), [evidence]);
    expect(description).toMatchObject({ kind: "web", verb: "Read a web source", object: evidence.title });
    expect(description.opens).toBe(evidence);
    expect(description.detail).toContain("rheinkurier.example");
    expect(description.detail).toContain("Nov 12, 2026");
    expect(description.detail).not.toContain(evidence.title);
  });

  it("says where a Lens page was read from", () => {
    const lens = stepOf(buildTrail(ownerReply), "owner-lens-0").description;
    expect(lens).toMatchObject({ kind: "lens", object: "Semiconductor cycle: what moved it before" });
    expect(lens.detail).toMatch(/Lens.*Oct 30, 2026/);
  });
});

describe("the owner's reply", () => {
  const trail = buildTrail(ownerReply);
  const [first, second] = trail.runs;
  const labels = (run: typeof first) => run!.groups.map((group) => [group.key, group.kind, group.label, group.steps.length]);

  it("groups each attempt's steps by kind in the fixed order, with counts", () => {
    expect(trail.runs.map((run) => [run.key, run.stepCount])).toEqual([["run:0", 20], ["run:1", 24]]);
    expect(labels(first)).toEqual([
      ["data:Korea Investment", "data", "Read 5 market data series from Korea Investment", 5],
      ["data:", "data", "Read 1 market data series", 1],
      ["web", "web", "Read 8 web sources", 8],
      ["lens", "lens", "Read 3 Lens pages", 3],
      ["search", "search", "Searched 2 times", 2],
      ["setup", "setup", "Prepared tools (1 step)", 1],
    ]);
    expect(labels(second)).toEqual([
      ["data:Korea Investment", "data", "Read 4 market data series from Korea Investment", 4],
      ["data:", "data", "Read 1 market data series", 1],
      ["web", "web", "Read 6 web sources", 6],
      ["lens", "lens", "Read 3 Lens pages", 3],
      ["search", "search", "Searched 2 times", 2],
      ["calculation", "calculation", "Computed 3 times", 3],
      ["kept", "kept", "Kept 3 items in Memory", 3],
      ["setup", "setup", "Prepared tools (1 step)", 1],
      ["problem", "problem", "1 step did not work", 1],
    ]);
    for (const run of trail.runs) {
      const ranks = run.groups.map((group) => TRAIL_KINDS.indexOf(group.kind));
      expect(ranks).toEqual([...ranks].sort((left, right) => left - right));
      expect(new Set(run.groups.map((group) => group.key)).size).toBe(run.groups.length);
    }
  });

  it("puts every step where an investor looks for it", () => {
    const ids = (run: typeof first, key: string) => run!.groups.find((group) => group.key === key)!.steps.map((member) => member.item.id);
    expect([...ids(first, "data:Korea Investment"), ...ids(second, "data:Korea Investment")]).toEqual(Array.from({ length: 9 }, (_, index) => `owner-kis-${index}`));
    expect([...ids(first, "data:"), ...ids(second, "data:")]).toEqual(["owner-symbols-0", "owner-symbols-1"]);
    expect(stepOf(trail, "owner-symbols-0").description).toMatchObject({ object: "^NDXF, ^SOXF, HNUL +5", source: undefined, verb: "Read price history" });
    expect([...ids(first, "web"), ...ids(second, "web")]).toEqual(Array.from({ length: 14 }, (_, index) => `owner-web-${index}`));
    expect([...ids(first, "lens"), ...ids(second, "lens")]).toHaveLength(6);
    expect(ids(second, "kept")).toEqual(["owner-save-0", "owner-save-1", "owner-file"]);
    expect(ids(second, "calculation")).toEqual(["owner-python-1", "owner-calc-0", "owner-calc-1"]);
    expect(ids(second, "problem")).toEqual(["owner-python-0"]);
    expect(stepOf(trail, "owner-python-0")).toMatchObject({ state: "failed", problem: { cause: "It ended with an error.", outcome: "later", consequence: "A later step of the same kind worked." } });
    // The retry is the boundary between attempts, not a row.
    expect(stepsOf(trail).some((member) => member.item.id === "owner-retry")).toBe(false);
  });

  it("counts what was read, computed and kept and what did not work", () => {
    expect(trail.counts).toEqual({ steps: 44, read: 9 + 2 + 14 + 6, computed: 3, kept: 3, problems: 1 });
  });

  it("stamps a duration on each step and on each attempt", () => {
    expect(stepOf(trail, "owner-web-4").durationMs).toBe(9_400);
    expect(stepsOf(trail).filter((member) => (member.durationMs ?? 0) >= SLOW_STEP_MS).map((member) => member.item.id)).toEqual(["owner-web-4", "owner-python-1"]);
    for (const run of trail.runs) expect(run.durationMs).toBeGreaterThan(30_000);
  });

  it("reads on one line once settled, and without the duration while it runs", () => {
    const durationMs = owner.finishedAtMs - AT;
    expect(trailDuration(durationMs)).toBe("1m 48s");
    expect(trailSummary(trail, { kind: "settled", durationMs })).toBe("31 read · 3 computed · 3 kept · 1 did not work · 2 attempts · 1m 48s");
    expect(trailSummary(trail, { kind: "running" })).toBe("31 read · 3 computed · 3 kept · 1 did not work · 2 attempts");
    expect(trailSummary(trail, { kind: "stopped", durationMs: 12_000 })).toBe("31 read · 3 computed · 3 kept · 1 did not work · 2 attempts · stopped after 12s");
  });

  it("reads in Korean from the Korean keys", async () => {
    await i18n.changeLanguage("ko");
    const korean = buildTrail(ownerReply);
    expect(trailSummary(korean, { kind: "settled", durationMs: owner.finishedAtMs - AT })).toBe("읽음 31건 · 계산 3회 · 저장 3건 · 미완료 1건 · 시도 2회 · 1분 48초");
    expect(trailSummary(korean, { kind: "stopped", durationMs: 12_000 })).toMatch(/ · 12초 후 중지$/);
    expect(korean.runs[1]!.groups.map((group) => group.label)).toEqual([
      `${korean.runs[1]!.groups[0]!.steps[0]!.description.source}에서 시장 데이터 4건 읽음`, "시장 데이터 1건 읽음", "웹 자료 6건 읽음", "렌즈 페이지 3개 읽음", "검색 2회", "계산 3회",
      "기억에 3건 저장함", "도구 준비 (1단계)", "1단계가 완료되지 않음",
    ]);
    expect(stepOf(korean, "owner-python-0").problem).toMatchObject({ cause: "오류로 끝났습니다.", consequence: "이후 같은 종류의 단계가 성공했습니다." });
  });
});

describe("trailSummary", () => {
  it("says N steps when the reply read, computed and kept nothing", () => {
    const searches = trailOf([
      step("web_search", { category: "web", operation: "search", target: "tasas de interés Banco Central" }),
      step("web_search", { category: "web", operation: "search", target: "日銀 金利 見通し" }),
      step("lens_search", { category: "memory", operation: "search" }),
    ]);
    expect(searches.counts).toEqual({ steps: 3, read: 0, computed: 0, kept: 0, problems: 0 });
    expect(trailSummary(searches, { kind: "settled", durationMs: 4_400 })).toBe("3 steps · 4s");
    expect(trailSummary(trailOf([step("web_search", { category: "web", operation: "search" })]), { kind: "running" })).toBe("1 step");
  });

  it("shows only the parts that are not zero and no attempts for one run", () => {
    const trail = trailOf([step("web_fetch", { category: "web" }), step("calculate", { category: "compute", operation: "calculate" })]);
    expect(trailSummary(trail, { kind: "settled", durationMs: 75_000 })).toBe("1 read · 1 computed · 1m 15s");
    expect(trailSummary(trail, { kind: "settled" })).toBe("1 read · 1 computed");
    expect(trailSummary(trail, { kind: "stopped", durationMs: 12_000 })).toBe("1 read · 1 computed · stopped after 12s");
  });

  it("does not count a step that is still running", () => {
    const trail = trailOf([step("web_fetch", { category: "web" }), step("web_fetch", { category: "web", status: "running", finishedAtMs: null })]);
    expect(trail.counts).toMatchObject({ steps: 2, read: 1 });
    const [group] = groupsOf(trail);
    expect(group).toMatchObject({ key: "web", label: "Read 2 web sources" });
    expect(group!.running?.description.verb).toBe("Reading a web source");
  });
});

describe("what did not work", () => {
  const target = "Halden Motors · FY2025";
  const read = (fields: Partial<Step> = {}) => step("dart_financials", { source: connector("OpenDART"), target, ...fields });

  it("says a later step of the same tool and target worked", () => {
    const first = failed("dart_financials", { source: connector("OpenDART"), target, failureReason: "timeout" });
    const trail = trailOf([first, read()]);
    expect(stepOf(trail, first.id)).toMatchObject({ state: "failed", problem: { cause: "It took too long and was ended.", outcome: "retried", consequence: "Tried again and it worked." } });
    expect(groupOf(trail, first.id)).toMatchObject({ key: "problem", kind: "problem", label: "1 step did not work" });
    expect(trail.counts).toMatchObject({ steps: 2, read: 1, problems: 1 });
  });

  it("says a later step of the same kind and source worked", () => {
    const first = failed("dart_financials", { source: connector("OpenDART"), target, failureReason: "unreachable" });
    const trail = trailOf([first, read({ target: "Orsund Shipping · FY2025" })]);
    expect(stepOf(trail, first.id).problem).toEqual({ cause: "The source could not be reached.", outcome: "later", consequence: "A later step of the same kind worked." });
  });

  it("says the answer does not use it when nothing later worked", () => {
    const earlier = read();
    const alone = failed("dart_financials", { source: connector("OpenDART"), target, failureReason: "invalid_input" });
    const elsewhere = step("kis_read", { source: connector("Korea Investment") });
    const stillFailing = failed("dart_financials", { source: connector("OpenDART"), target });
    const trail = trailOf([earlier, alone, elsewhere, stillFailing]);
    expect(stepOf(trail, alone.id).problem).toEqual({ cause: "The source did not accept one of the request's values.", outcome: "unused", consequence: "The answer does not use this." });
    expect(stepOf(trail, stillFailing.id).problem).toEqual({ cause: "It ended with an error.", outcome: "unused", consequence: "The answer does not use this." });
    expect(groupOf(trail, alone.id)).toMatchObject({ key: "problem", label: "2 steps did not work" });
    expect(groupsOf(trail).at(-1)!.kind).toBe("problem");
  });

  it("reads an offline reply's unexplained read failure as an unreachable source", () => {
    const item = failed("kis_read", { source: connector("Korea Investment"), failureReason: undefined });
    expect(stepOf(trailOf([item], { offline_reads: true } as Partial<ChatMessage>), item.id).problem?.cause).toBe("The source could not be reached.");
  });

  it("keeps an empty result in its kind: it is not a failure", () => {
    const empty = failed("dart_dividends", { source: connector("OpenDART"), failureReason: "empty_result" });
    const trail = trailOf([read(), empty]);
    expect(stepOf(trail, empty.id).state).toBe("empty");
    expect(stepOf(trail, empty.id).problem).toBeUndefined();
    expect(groupsOf(trail).map((group) => [group.key, group.steps.length])).toEqual([["data:OpenDART", 2]]);
    expect(trail.counts).toEqual({ steps: 2, read: 1, computed: 0, kept: 0, problems: 0 });
  });

  it("lists a step a safety rule paused or refused with the rule's words and no consequence", () => {
    const paused = failed("web_fetch", { category: "web", refusal: "untrusted_text_paused", target: "Rate decision · bancodelsur.example" });
    const refused = failed("read", { category: "files", refusal: "protected_path" });
    const outside = failed("read", { category: "files", refusal: "outside_workspace" });
    const trail = trailOf([paused, refused, outside, step("web_fetch", { category: "web", target: "Rate decision · bancodelsur.example" })]);
    expect(stepOf(trail, paused.id)).toMatchObject({ state: "paused", problem: { outcome: "rule", cause: t("activitySheet.reason.paused") } });
    expect(stepOf(trail, refused.id)).toMatchObject({ state: "refused", problem: { outcome: "rule", cause: t("chatProgressTimeline.refused.protectedPath") } });
    expect(stepOf(trail, outside.id)).toMatchObject({ state: "refused", problem: { outcome: "rule", cause: t("chatProgressTimeline.refused.outsideWorkspace") } });
    for (const item of [paused, refused, outside]) {
      expect(stepOf(trail, item.id).problem).not.toHaveProperty("consequence");
      expect(groupOf(trail, item.id).key).toBe("problem");
    }
    expect(trail.counts).toMatchObject({ read: 1, problems: 3 });
  });

  it("explains a connection the reply was not allowed to use by its refusal", () => {
    const item = failed("mcp__acme__widget_fetch", { source: connector("Acme Research") });
    const trail = trailOf([item], { tool_refusals: [{ tool_name: "widget_fetch", reason: "declined" }] } as Partial<ChatMessage>);
    expect(stepOf(trail, item.id).problem).toEqual({ cause: "You did not allow this connection.", outcome: "rule" });
  });

  it("keeps a stopped or skipped step in its kind", () => {
    const stopped = step("web_fetch", { category: "web", status: "stopped" });
    const skipped = step("kis_read", { source: connector("Korea Investment"), status: "skipped" });
    const trail = trailOf([stopped, skipped]);
    expect(stepOf(trail, stopped.id).state).toBe("stopped");
    expect(stepOf(trail, skipped.id).state).toBe("skipped");
    expect(stepsOf(trail).filter((member) => member.problem)).toEqual([]);
    expect(groupsOf(trail).map((group) => group.key)).toEqual(["data:Korea Investment", "web"]);
    expect(trail.counts).toEqual({ steps: 2, read: 0, computed: 0, kept: 0, problems: 0 });
  });
});

describe("attempts", () => {
  const retry: ChatProgressItem = { id: "retry", kind: "system", category: "system", operation: "retry", action: "Retrying model request", target: "attempt 2 of 3", href: null, status: "succeeded", startedAtMs: AT + 5_000, finishedAtMs: AT + 9_000 };
  const before = step("web_fetch", { category: "web", startedAtMs: AT, finishedAtMs: AT + 4_000 });
  const after = step("web_fetch", { category: "web", startedAtMs: AT + 10_000, finishedAtMs: AT + 12_500 });

  it("splits at a retry, which is not itself a row", () => {
    const trail = trailOf([before, retry, after]);
    expect(trail.runs.map((run) => [run.key, run.stepCount, run.durationMs])).toEqual([["run:0", 1, 4_000], ["run:1", 1, 2_500]]);
    expect(stepsOf(trail).map((member) => member.item.id)).toEqual([before.id, after.id]);
    expect(trail.counts.steps).toBe(2);
    expect(trailSummary(trail, { kind: "running" })).toBe("2 read · 2 attempts");
  });

  it("is one run with no retry, and a retry before any step opens no empty attempt", () => {
    const one = trailOf([before, after]);
    expect(one.runs).toHaveLength(1);
    expect(one.runs[0]).toMatchObject({ key: "run:0", stepCount: 2, durationMs: undefined });
    expect(trailOf([retry, before]).runs).toHaveLength(1);
  });

  it("leaves out the plan, a question and a Python run's own reads, which it lists under the run", () => {
    const python = step("run_python", { category: "compute", operation: "execute" });
    const trail = trailOf([
      step("plan_update", { category: "system", operation: "generic" }), step("ask_user", { category: "system", operation: "generic" }), python,
      step("fx_rate", { origin: "python", parentStep: python.id }),
      { id: "note", kind: "commentary", text: "Checking the won against the yen first." }, { id: "blank", kind: "commentary", text: " web:abc123 " },
    ]);
    expect(stepsOf(trail).map((member) => member.item.id)).toEqual([python.id]);
    expect(stepOf(trail, python.id).children).toEqual([expect.objectContaining({ label: "Read the exchange rate", status: "succeeded" })]);
    expect(trail.notes.map((note) => note.id)).toEqual(["note"]);
  });
});

describe("a hundred steps", () => {
  it("stay a short list of groups in one run", () => {
    const trail = trailOf(hundredSteps(AT));
    expect(trail.runs).toHaveLength(1);
    expect(trail.counts.steps).toBe(100);
    expect(trail.runs[0]!.groups.length).toBeLessThan(10);
    expect(trail.runs[0]!.groups.reduce((sum, group) => sum + group.steps.length, 0)).toBe(100);
    expect(trail.runs[0]!.groups.map((group) => group.label)).toEqual([
      "Read 15 market data series from Korea Investment", "Read 14 market data series from World Bank Indicators", "Read 15 web sources", "Read 14 Lens pages",
      "Searched 14 times", "Computed 14 times", "Kept 13 items in Memory", "1 step did not work",
    ]);
    expect(stepsOf(trail).find((member) => member.problem)).toMatchObject({ item: { id: "hundred-41" }, problem: { cause: "It took too long and was ended.", outcome: "later" } });
    expect(trail.counts).toEqual({ steps: 100, read: 58, computed: 14, kept: 13, problems: 1 });
  });
});
