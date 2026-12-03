import { describe, expect, it, afterEach } from "vitest";
import i18n from "@/i18n";
import toolCatalog from "../../agent/tool-catalog.json";
import { catalogStepLabel } from "./progressLabels";
import { actionLabel } from "./runStatus";

const catalog = toolCatalog as unknown as { tools: Array<{ name: string; progress?: { running: string; done: string } }> };

describe("tool progress labels", () => {
  afterEach(async () => { await i18n.changeLanguage("en"); });

  it("covers every catalog tool with the catalog's exact English labels", () => {
    const english = i18n.getResourceBundle("en", "chat").toolProgress as Record<string, { running: string; done: string }>;
    for (const tool of catalog.tools) {
      if (!tool.progress) continue;
      expect(english[tool.name], tool.name).toEqual({ running: tool.progress.running, done: tool.progress.done });
    }
    expect(Object.keys(english).sort()).toEqual(catalog.tools.filter((tool) => tool.progress).map((tool) => tool.name).sort());
  });

  it("labels a step by the tool it names, whatever the host wrote, and has no label for unknown tools", async () => {
    await i18n.changeLanguage("ko");
    expect(catalogStepLabel("web_search", "running")).toBe("웹 검색 중");
    expect(catalogStepLabel("chart_publish", "done")).toBe("차트 만듦");
    // Two tools share this wording; each step is localized by its own tool.
    expect(catalogStepLabel("dataset_query", "done")).toBe("분석 데이터 살펴봄");
    expect(catalogStepLabel("dataset_describe", "done")).toBe("분석 데이터 살펴봄");
    // The host's own wording ("Reading hanul.example") never reaches a Korean live line for a catalog tool.
    expect(catalogStepLabel("web_fetch", "running")).toBe("웹 자료 읽는 중");
    // Without a catalog entry there is no label here; `stepVerb` then falls back to a sentence.
    expect(catalogStepLabel("capability_load_unknown", "done")).toBeUndefined();
    expect(catalogStepLabel(undefined, "done")).toBeUndefined();
    expect(catalogStepLabel("constructor", "done")).toBeUndefined();
  });
  it("names a market-data read by what it reads in the interface language, not the host's tool words", async () => {
    const step = (status: "running" | "succeeded") => ({
      id: "read-1", kind: "tool" as const, toolName: "mcp__openbb__equity_fundamental_income", category: "finance" as const, operation: "read" as const,
      action: "Read Equity fundamental income", running: "Reading Equity fundamental income", summary: "", target: "000660.KS", href: null, status, startedAtMs: 0, finishedAtMs: null,
    });
    expect(actionLabel(step("running"))).toBe("Reading income statements");
    expect(actionLabel(step("succeeded"))).toBe("Read income statements");
    await i18n.changeLanguage("ko");
    expect(actionLabel(step("running"))).toBe("손익계산서 읽는 중");
    expect(actionLabel(step("succeeded"))).toBe("손익계산서 읽음");
    // A tool without a known noun gets a sentence in the interface language: its connection by
    // display name, else what kind of step it was. The host's English never shows.
    const unknown = (status: "running" | "succeeded") => ({ ...step(status), toolName: "mcp__acme__widget_read", action: "Read widgets", running: "Reading widgets" });
    const connected = (status: "running" | "succeeded") => ({ ...unknown(status), source: { kind: "connector" as const, name: "Acme Research" } });
    expect([actionLabel(unknown("running")), actionLabel(unknown("succeeded"))]).toEqual(["단계 진행 중", "자료 읽음"]);
    expect([actionLabel(connected("running")), actionLabel(connected("succeeded"))].join(" ")).not.toMatch(/widget/iu);
    await i18n.changeLanguage("en");
    expect([actionLabel(unknown("running")), actionLabel(unknown("succeeded"))]).toEqual(["Working on a step", "Read data"]);
    expect([actionLabel(connected("running")), actionLabel(connected("succeeded"))]).toEqual(["Using Acme Research", "Used Acme Research"]);
  });

  it("titles a market-data read by the Activity sheet's noun when the as-of table has none", async () => {
    const step = (tool: string, status: "running" | "failed") => ({
      id: "read-2", kind: "tool" as const, toolName: `mcp__openbb__${tool}`, category: "finance" as const, operation: "read" as const,
      action: "Read Equity calendar earnings", running: "Reading Equity calendar earnings", summary: "", target: null, href: null, status, startedAtMs: 0, finishedAtMs: null,
    });
    expect(actionLabel(step("equity_calendar_earnings", "failed"))).toBe("Read the earnings calendar");
    expect(actionLabel(step("equity_fundamental_metrics", "running"))).toBe("Reading key metrics");
    await i18n.changeLanguage("ko");
    expect(actionLabel(step("equity_calendar_earnings", "failed"))).toBe("실적 발표 일정 읽음");
    expect(actionLabel(step("equity_fundamental_metrics", "running"))).toBe("주요 지표 읽는 중");
    expect(actionLabel(step("fixedincome_government_yield_curve", "failed"))).toBe("수익률 곡선 읽음");
    // Every read noun has its Korean word.
    const ko = i18n.getResourceBundle("ko", "chat") as { asOf: { reads: Record<string, string> }; activitySheet: { reads: Record<string, string> } };
    const english = i18n.getResourceBundle("en", "chat") as typeof ko;
    expect(Object.keys(ko.activitySheet.reads).sort()).toEqual(Object.keys(english.activitySheet.reads).sort());
    expect(Object.keys(ko.asOf.reads).sort()).toEqual(Object.keys(english.asOf.reads).sort());
  });
});

it.each([
  ["attention_list", "Checking waiting items", "Checked waiting items", "확인 필요 항목 살피는 중", "확인 필요 항목 살핌"],
  ["attention_resolve", "Turning on the waiting item", "Turned on the waiting item", "대기 중인 항목 켜는 중", "대기 중인 항목 켬"],
  ["attention_dismiss", "Clearing the waiting item", "Cleared the waiting item", "대기 중인 항목 정리 중", "대기 중인 항목 정리함"],
])("localizes both phases of %s", async (name, running, done, runningKo, doneKo) => {
  try {
    await i18n.changeLanguage("en");
    expect([catalogStepLabel(name, "running"), catalogStepLabel(name, "done")]).toEqual([running, done]);
    await i18n.changeLanguage("ko");
    expect([catalogStepLabel(name, "running"), catalogStepLabel(name, "done")]).toEqual([runningKo, doneKo]);
  } finally {
    await i18n.changeLanguage("en");
  }
});
