import { formatLargeAmountsInText, formatRowPreview, isRedundantBriefItem, parseWorldSummary } from "./briefFormat";

const HANMI_RAW_SUMMARY =
  "Hanmi Semiconductor (한미반도체(주), 042700:KS, 00161383). Plant 7 (2026-11-30 corr. of 2025-06-20): 44,555,485,000 won incl. VAT, 8.24% of 2024 YE K-IFRS equity 540,887,863,389; HBM hybrid-bonder 2025-08-01–2027-06-30. SK Hynix sales; 2026-10-02 P/O Samsung Electro-Mechanics; 2026-06-08 P/O SK Hynix HBM4 TC BONDER 4.5 GRIFFIN 44,200,000,000 excl. VAT to 2026-09-02. Consol. 11012 filed 2026-08-14 as of 2026-06-30: 자본과부채총계 881,563,965,518; 지배기업 소유주 귀속 자본 746,888,948,978; 2026-01-01–2026-06-30 당기순이익 127,462,500,631. IR (filing 20261203800123, decided 2026-12-03): Macquarie Asia Conference 2026 one-on-one/group meetings with overseas institutions, sponsored by Macquarie Securities; Boston 2026-12-07, New York 12/8–12/9, San Francisco 12/10 (may change). 2027 strategy: TC bonder expansion (HBM4/4e, CoWoS) and plants 7–8; MSVP singulation for panel-level packaging, FCBGA, glass substrate; US market/new customers via TC bonder (AI package/HBM) and aerospace EMI equipment.";

const SK_HYNIX_CONTRACT_FEED =
  "Hanmi Semiconductor concluded a single other sales and supply contract with counterparty SK Hynix Inc. (SK하이닉스) for an order of HBM4 manufacturing TC BONDER 4.5 GRIFFIN equipment; contract amount 44.2 billion won (excluding VAT).";

describe("briefFormat", () => {
  it("compacts large comma-grouped monetary figures while leaving dates and filing IDs untouched", () => {
    const ko = formatLargeAmountsInText(
      "Plant 7 (2026-11-30): 44,555,485,000 won, equity 540,887,863,389, filing 20261203800123.",
      "ko",
    );
    expect(ko).toContain("445.6억");
    expect(ko).toContain("5408.9억");
    expect(ko).toContain("2026-11-30");
    expect(ko).toContain("20261203800123");
    expect(ko).not.toContain("44,555,485,000");

    const en = formatLargeAmountsInText(
      "Contract amount $1,250,000,000 and 44,555,485,000 won.",
      "en",
    );
    expect(en).toContain("$1.3B");
    expect(en).toContain("44.6B");
  });

  it("parses legacy semicolon-packed World dumps into structured scannable bullets without the identity header", () => {
    const parsed = parseWorldSummary(HANMI_RAW_SUMMARY, "ko", ["Hanmi Semiconductor"]);
    expect(parsed.prose).toBeNull();
    expect(parsed.bullets.length).toBeGreaterThanOrEqual(6);
    expect(parsed.bullets[0]?.lead).toBe("Plant 7 (2026-11-30 corr. of 2025-06-20)");
    expect(parsed.bullets[0]?.text).toContain("445.6억");
    expect(parsed.bullets.some(b => b.lead === "Consol. 11012 filed 2026-08-14 as of 2026-06-30" && b.text.includes("8815.6억"))).toBe(true);
    expect(parsed.bullets.some(b => b.lead === "IR (filing 20261203800123, decided 2026-12-03)")).toBe(true);
    expect(parsed.bullets.some(b => b.lead === "2027 strategy")).toBe(true);
    expect(parsed.bullets.some(b => b.text.includes("00161383"))).toBe(false);
  });

  it("parses newline-delimited bullet summaries and preserves concise single-paragraph prose", () => {
    const multi = parseWorldSummary("- 사업: HBM 본더 주력\n- 최근 수주: SK하이닉스향 44,200,000,000원", "ko");
    expect(multi.prose).toBeNull();
    expect(multi.bullets).toEqual([
      { lead: "사업", text: "HBM 본더 주력" },
      { lead: "최근 수주", text: "SK하이닉스향 ₩442억" },
    ]);

    const short = parseWorldSummary("Global memory semiconductor and foundry leader.", "en");
    expect(short).toEqual({ prose: "Global memory semiconductor and foundry leader.", bullets: [] });
  });

  it("keeps paraphrases and drops only an identical normalized fact", () => {
    expect(isRedundantBriefItem(SK_HYNIX_CONTRACT_FEED, HANMI_RAW_SUMMARY)).toBe(false);
    expect(isRedundantBriefItem("Macquarie Asia Conference 2026 meetings in Boston, New York, San Francisco.", HANMI_RAW_SUMMARY)).toBe(false);
    expect(isRedundantBriefItem("  sk HYNIX   sales.", HANMI_RAW_SUMMARY)).toBe(true);
    expect(isRedundantBriefItem("Company delayed Plant 8 groundbreaking by two quarters due to permitting.", HANMI_RAW_SUMMARY)).toBe(false);
  });

  it.each([
    ["Annual revenue guidance is 5% for the memory segment.", "Annual revenue guidance is 50% for the memory segment."],
    ["Company is selling a plant in Seoul this year.", "Company is buying a plant in Seoul this year."],
    ["올해 메모리 부문 매출 가이던스는 5%입니다.", "올해 메모리 부문 매출 가이던스는 50%입니다."],
    ["회사가 올해 서울 공장을 매각한다고 발표했다.", "회사가 올해 서울 공장을 매입한다고 발표했다."],
    ["Net margin: -5%.", "Net margin: +5%."],
    ["5% annual guidance.", "- 5% annual guidance."],
  ])("preserves distinct financial facts: %s", (first, second) => {
    expect(isRedundantBriefItem(first, second)).toBe(false);
  });

  it.each([
    ["삼성전자가 배당금을 지급했다 (005930:KS).", "삼성전자"],
    ["애플 배당금 지급 (AAPL:US).", "애플"],
    ["Apple Paid Dividends (AAPL:US).", "Apple"],
  ])("keeps a dividend sentence followed by ticker metadata: %s", (sentence, name) => {
    const parsed = parseWorldSummary(sentence + " Revenue: 5%; guidance unchanged.", "ko", [name]);
    expect(parsed.bullets[0]?.text).toBe(sentence.slice(0, -1));
  });

  it("keeps a distinct event despite shared project, amount and counterparty", () => {
    const approval = "On 2026-11-30, Hanmi approved the Orion packaging plant expansion with Daehan Engineering for 44.2 billion won.";
    expect(isRedundantBriefItem(approval, approval)).toBe(true);
    expect(isRedundantBriefItem(approval.replace("approved", "cancelled"), approval)).toBe(false);
    expect(isRedundantBriefItem(approval.replace("approved", "did not approve"), approval)).toBe(false);
    expect(isRedundantBriefItem(approval.replace("2026-11-30", "2026-12-01"), approval)).toBe(false);
    expect(isRedundantBriefItem(
      "Hanmi cut annual sales guidance for advanced packaging systems to 44.2 billion won.",
      "Hanmi raised annual sales guidance for advanced packaging systems to 44.2 billion won.",
    )).toBe(false);
  });

  it.each(["12,345", "15000"])("keeps a sales decline and its parenthesized quantity (%s)", quantity => {
    const sales = `Sales declined (${quantity})`;
    expect(parseWorldSummary(`${sales}. Revenue: fell in Asia; rose in Europe.`).bullets).toEqual([
      { text: sales },
      { lead: "Revenue", text: "fell in Asia · rose in Europe" },
    ]);
    expect(formatRowPreview(sales)).toBe(sales);
    expect(formatRowPreview(`Revenue declined (00161383 won), see filing (DART filing 20261203800123).`))
      .toBe("Revenue declined (00161383 won), see filing.");
  });

  it("keeps semicolons inside reference URLs in legacy and newline summaries", () => {
    const url = "https://example.test/report(a);full?period=2026;currency=KRW";
    expect(parseWorldSummary(`Read ${url}; Sales declined.`).bullets).toEqual([
      { text: `Read ${url}` },
      { text: "Sales declined" },
    ]);
    expect(parseWorldSummary(`- Filing: Read ${url}; available today\n- Sales: Declined`).bullets).toEqual([
      { lead: "Filing", text: `Read ${url} · available today` },
      { lead: "Sales", text: "Declined" },
    ]);
    expect(parseWorldSummary(`Filing: ${url};`).prose).toBe(`Filing: ${url};`);
  });

  it("cleans noisy identifier codes and huge integers from Following row previews", () => {
    expect(formatRowPreview("SK Hynix Inc. (000660, 00164770) expanded HBM4 supply.", { language: "ko" }))
      .toBe("SK Hynix Inc. expanded HBM4 supply.");
    expect(formatRowPreview("Hanmi Semiconductor (한미반도체(주), 042700:KS, 00161383).", { assetNames: ["한미반도체", "Hanmi Semiconductor"], language: "ko" }))
      .toBeNull();
    expect(formatRowPreview("Signed 44,200,000,000 won supply contract.", { language: "ko" }))
      .toBe("Signed ₩442억 supply contract.");
  });
});
