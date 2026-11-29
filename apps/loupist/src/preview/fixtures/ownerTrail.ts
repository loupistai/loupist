import type { ChatEvidenceRef, ChatProgressItem } from "../../types";

type Tool = Record<string, unknown>;

const ARTICLES: { title: string; host: string; published: string }[] = [
  { title: "Chip index slides as long yields climb to a seven-month high", host: "harbourledger.example", published: "2026-11-12" },
  { title: "Northbank: market prices in December and January cuts after the labour report", host: "fxdeskwire.example", published: "2026-11-12" },
  { title: "Memory makers lead the sell-off; foreign investors net sellers for a fourth day", host: "meridianpost.example", published: "2026-11-13" },
  { title: "Why the dollar index matters more than earnings this week", host: "harbourledger.example", published: "2026-11-11" },
  { title: "Semiconductor equipment orders: the quarter in five charts", host: "foundrynotes.example", published: "2026-11-10" },
  { title: "반도체 업종 지수 급락, 외국인 나흘째 순매도", host: "hangangbiz.example", published: "2026-11-13" },
  { title: "원/달러 환율 1,400원대 재진입… 수출주 엇갈린 반응", host: "hangangbiz.example", published: "2026-11-13" },
  { title: "국채 10년물 금리 상승, 성장주 밸류에이션 부담", host: "seoulmarketdaily.example", published: "2026-11-12" },
  { title: "메모리 가격 전망 하향… 증권가 목표주가 줄줄이 조정", host: "seoulmarketdaily.example", published: "2026-11-12" },
  { title: "코스피 2% 하락 마감, 업종별 등락 정리", host: "hangangbiz.example", published: "2026-11-13" },
  { title: "半導体株が急落、長期金利の上昇が重荷に", host: "asahikabu.example", published: "2026-11-13" },
  { title: "円安一服、輸出関連株に売り広がる", host: "asahikabu.example", published: "2026-11-13" },
  { title: "海外投資家、アジア株を4日連続で売り越し", host: "kaigaimarket.example", published: "2026-11-12" },
  { title: "メモリー市況の見通し、主要証券が相次ぎ引き下げ", host: "kaigaimarket.example", published: "2026-11-11" },
];

const LENS_PAGES = ["Semiconductor cycle: what moved it before", "Rates and growth-stock multiples", "Sell-off checklist"];

const SYMBOLS = ["^NDXF,^SOXF,HNUL,MRRW,AVLN,^TNXF,DXF.NYB,KRW=X", "^KSPF,^KSDF,HNUL.KS,MRRW.KS,SLSP.KS"];

/**
 * The owner's reply, as a fixture: a research answer about a market sell-off made in
 * two attempts. Nine connection reads, two symbol-list reads, fourteen web sources in
 * three languages, six Lens reads, two saved Sources, a failed Python run and one that
 * worked, two calculations and a Lens filing. Every name is fictional.
 */
export function ownerTrail(at: number): { items: ChatProgressItem[]; evidence: ChatEvidenceRef[]; finishedAtMs: number } {
  const items: ChatProgressItem[] = [];
  const evidence: ChatEvidenceRef[] = [];
  let clock = at;
  const step = (id: string, toolName: string, fields: Partial<Tool>, ms = 1_200) => {
    const startedAtMs = clock;
    clock += ms + 300;
    items.push({
      id, kind: "tool", toolName, category: "finance", operation: "read", action: "Read", target: null, href: null,
      status: "succeeded", startedAtMs, finishedAtMs: startedAtMs + ms, ...fields,
    } as ChatProgressItem);
  };
  const connection = { kind: "connector" as const, name: "Korea Investment" };
  const article = (index: number) => {
    const { title, host, published } = ARTICLES[index]!;
    const id = `ev_${String(index).padStart(2, "0")}${"a".repeat(30)}`;
    evidence.push({
      id, title, kind: "original", url: `https://${host}/markets/${index + 1}`, tool_name: "web_fetch",
      retrieved_at: new Date(clock).toISOString(), published_at: published, excerpt: title, excerpt_truncated: false,
      content_sha256: "c".repeat(64), warnings: [],
    } as ChatEvidenceRef);
    step(`owner-web-${index}`, "web_fetch", { category: "web", action: "Read a web source", target: `${title} · ${host}`, href: `https://${host}/markets/${index + 1}`, source: { kind: "web", name: "Web" }, resultIds: [id] },
      index === 4 ? 9_400 : 2_100);
  };
  const lens = (index: number, withTitle: boolean) => {
    const id = `ev_lens${index}${"b".repeat(27)}`;
    if (withTitle) evidence.push({
      id, title: LENS_PAGES[index % LENS_PAGES.length]!, kind: "saved_context", tool_name: "lens_read", retrieved_at: new Date(clock).toISOString(),
      excerpt: "", excerpt_truncated: false, content_sha256: "d".repeat(64), warnings: [],
      memory_origin: { route: "lens", saved_at: "2026-10-30T09:00:00Z" },
    } as ChatEvidenceRef);
    step(`owner-lens-${index}`, "lens_read", { category: "memory", action: "Read Lens", source: { kind: "memory", name: "Memory" }, ...(withTitle ? { resultIds: [id] } : {}) }, 400);
  };
  const market = (index: number) => step(`owner-kis-${index}`, "kis_read", { action: "Read market data", target: "Korea Investment · domestic_index_daily_by_sector", source: connection });

  // The first attempt.
  step("owner-load-0", "capability_load", { category: "capability", action: "Prepared a research tool" }, 300);
  for (let index = 0; index < 2; index += 1) step(`owner-kis-search-${index}`, "kis_operation_search", { operation: "search", action: "Searched market operations", target: `Korea Investment · ${index ? "investor flows by market" : "daily index by sector"}`, source: connection }, 700);
  for (let index = 0; index < 5; index += 1) market(index);
  step("owner-symbols-0", "mcp__openbb__equity_price_historical", { action: "Read Equity price historical", target: SYMBOLS[0]! });
  for (let index = 0; index < 8; index += 1) article(index);
  for (let index = 0; index < 3; index += 1) lens(index, index < 2);
  items.push({ id: "owner-retry", kind: "system", category: "system", operation: "retry", action: "Retrying model request", target: "attempt 2 of 3", href: null, status: "succeeded", startedAtMs: clock, finishedAtMs: clock + 4_000 });
  clock += 4_300;

  // The second attempt.
  step("owner-load-1", "capability_load", { category: "capability", action: "Prepared a research tool" }, 300);
  for (let index = 5; index < 9; index += 1) market(index);
  step("owner-symbols-1", "mcp__openbb__equity_price_historical", { action: "Read Equity price historical", target: SYMBOLS[1]! });
  for (let index = 0; index < 2; index += 1) step(`owner-search-${index}`, "web_search", { category: "web", operation: "search", action: "Searched the web", target: index ? "반도체 지수 하락 원인" : "semiconductor index sell-off long yields", source: { kind: "web", name: "Web" } }, 1_800);
  for (let index = 8; index < ARTICLES.length; index += 1) article(index);
  for (let index = 3; index < 6; index += 1) lens(index, index < 5);
  for (let index = 0; index < 2; index += 1) step(`owner-save-${index}`, "source_save", { category: "memory", operation: "publish", action: "Saved a source", target: `${ARTICLES[index + 1]!.host.replace(".example", "")} — ${ARTICLES[index + 1]!.title}`, source: { kind: "memory", name: "Memory" } }, 600);
  step("owner-python-0", "run_python", { category: "compute", operation: "execute", action: "Ran Python", status: "failed", failureReason: "provider_error" }, 3_200);
  step("owner-python-1", "run_python", { category: "compute", operation: "execute", action: "Ran Python" }, 6_800);
  for (let index = 0; index < 2; index += 1) step(`owner-calc-${index}`, "calculate", { category: "compute", operation: "calculate", action: "Calculated", target: index ? "Drawdown from the October high" : "Five-day return by sector" }, 100);
  step("owner-file", "lens_file", { category: "memory", operation: "write", action: "Filed what this turn established", source: { kind: "memory", name: "Memory" } }, 900);
  return { items, evidence, finishedAtMs: clock + 20_000 };
}

/** A hundred steps of mixed kinds, for the expanded trail's scan and scroll. */
export function hundredSteps(at: number): ChatProgressItem[] {
  const tools: [string, Partial<Tool>][] = [
    ["web_fetch", { category: "web", action: "Read a web source" }],
    ["kis_read", { action: "Read market data", source: { kind: "connector", name: "Korea Investment" } }],
    ["worldbank_series", { action: "Read macro data", source: { kind: "connector", name: "World Bank Indicators" } }],
    ["web_search", { category: "web", operation: "search", action: "Searched the web" }],
    ["calculate", { category: "compute", operation: "calculate", action: "Calculated" }],
    ["lens_read", { category: "memory", action: "Read Lens" }],
    ["source_save", { category: "memory", operation: "publish", action: "Saved a source" }],
  ];
  return Array.from({ length: 100 }, (_, index) => {
    const [toolName, fields] = tools[index % tools.length]!;
    const target = toolName === "web_fetch" ? `Market note ${index + 1} · notes${index % 5}.example` : toolName === "calculate" ? `Ratio ${index + 1}` : null;
    return {
      id: `hundred-${index}`, kind: "tool", toolName, category: "finance", operation: "read", action: "Read", target,
      href: toolName === "web_fetch" ? `https://notes${index % 5}.example/${index + 1}` : null,
      status: index === 41 ? "failed" : "succeeded", ...(index === 41 ? { failureReason: "timeout" } : {}),
      startedAtMs: at + index * 1_500, finishedAtMs: at + index * 1_500 + 1_200, ...fields,
    } as ChatProgressItem;
  });
}
