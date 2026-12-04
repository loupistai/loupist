import { describe, expect, it } from "vitest";
import { cleanExcerpt, cleanHandoffPreview } from "./handoffPreview";

describe("cleanHandoffPreview", () => {
  it("returns complete non-truncated previews untouched", () => {
    expect(cleanHandoffPreview("HBM4 supply widens in 2027.")).toBe("HBM4 supply widens in 2027.");
    expect(cleanHandoffPreview("  SK하이닉스의 HBM이 좋은 사례입니다.  ")).toBe("SK하이닉스의 HBM이 좋은 사례입니다.");
  });

  it("trims a dangling Korean fragment right after a finished sentence", () => {
    const raw = "반도체 산업은 후방의 장비·소재·설계 도구가 생산능력을 만들고, 전방의 스마트폰·자동차·클라우드 고객이 어떤 칩을 얼마나 만들지 결정하는 구조입니다. 반대로 클라우드 업체가 가속기 도입을 늘리면 그 수요는 메모리 팹뿐 아니라 본더·테스트 장비·패키지 기판까지 거슬러 올라갑니다. 어느...";
    expect(cleanHandoffPreview(raw)).toBe(
      "반도체 산업은 후방의 장비·소재·설계 도구가 생산능력을 만들고, 전방의 스마트폰·자동차·클라우드 고객이 어떤 칩을 얼마나 만들지 결정하는 구조입니다. 반대로 클라우드 업체가 가속기 도입을 늘리면 그 수요는 메모리 팹뿐 아니라 본더·테스트 장비·패키지 기판까지 거슬러 올라갑니다.",
    );
  });

  it("prefers the last complete English sentence when it holds a substantial share of the preview", () => {
    const raw = "SK hynix keeps the lead in HBM4 supply through 2027. Samsung Electronics is also ramping packaging capacity across its domestic fab...";
    expect(cleanHandoffPreview(raw)).toBe("SK hynix keeps the lead in HBM4 supply through 2027.");
  });

  it("drops a sliced trailing word and trailing comma when no sentence boundary fits", () => {
    const raw = "Demand across memory fabs, bonding equipment, test handlers, and advanced packaging substrates continues to accelerate rapidly, driv...";
    expect(cleanHandoffPreview(raw)).toBe(
      "Demand across memory fabs, bonding equipment, test handlers, and advanced packaging substrates continues to accelerate rapidly…",
    );
  });

  it("does not break on decimals, abbreviations, or tiny leading labels", () => {
    const decimal = "Operating margin reached 18.4% in FY2025 as cloud accelerators drove packaging utilization higher across domestic foundr...";
    expect(cleanHandoffPreview(decimal)).toBe(
      "Operating margin reached 18.4% in FY2025 as cloud accelerators drove packaging utilization higher across domestic…",
    );

    const abbrev = "Dr. Kim noted that wafer capacity expanded sharply across U.S. and Korean foundries throughout the second half of the year and...";
    expect(cleanHandoffPreview(abbrev)).toBe(
      "Dr. Kim noted that wafer capacity expanded sharply across U.S. and Korean foundries throughout the second half of the year…",
    );

    const shortLead = "Q3. A very long single sentence describing equipment makers, substrate suppliers, and hyperscaler qualification cycles without another period until midw...";
    expect(cleanHandoffPreview(shortLead)).toBe(
      "Q3. A very long single sentence describing equipment makers, substrate suppliers, and hyperscaler qualification cycles without another period until…",
    );
  });

  it("preserves whole words in host previews ending in a Unicode ellipsis", () => {
    expect(cleanHandoffPreview("net income…")).toBe("net income…");
    expect(cleanHandoffPreview("Done in 2027. Net income…")).toBe("Done in 2027. Net income…");
    expect(cleanHandoffPreview("Packaging capacity keeps expanding across domestic foundries …")).toBe(
      "Packaging capacity keeps expanding across domestic foundries…",
    );
  });
});

describe("cleanExcerpt", () => {
  it("returns short briefs intact and collapses whitespace", () => {
    expect(cleanExcerpt("  Check HBM4 packaging capacity each week.  ", 155)).toBe(
      "Check HBM4 packaging capacity each week.",
    );
  });

  it("keeps an already shortened preview at the exact budget", () => {
    expect(cleanExcerpt("  net  income…  ", 11)).toBe("net income…");
  });

  it("trims a long Korean learning brief at a sentence boundary without leaving a dangling comma", () => {
    const brief = "이 Loupist의 반도체 제조 가치사슬과 SK하이닉스에 대한 지식을 한국어로 갱신하십시오. 매번 주어진 질문을 기다리지 말고 기존 Lens의 미해결 질문과 World의 변경사항을 먼저 읽어 가장 중요한 미확인 관계나 병목 1~2개를 선정해 검증하십시오. 첫 회는 HBM의 DRAM 웨이퍼·양품 다이, 적층·테스트, 가속기 패키징을 확인하십시오.";
    const excerpt = cleanExcerpt(brief, 155);
    expect(excerpt).toBe(
      "이 Loupist의 반도체 제조 가치사슬과 SK하이닉스에 대한 지식을 한국어로 갱신하십시오. 매번 주어진 질문을 기다리지 말고 기존 Lens의 미해결 질문과 World의 변경사항을 먼저 읽어 가장 중요한 미확인 관계나 병목 1~2개를 선정해 검증하십시오.",
    );
    expect(excerpt).not.toMatch(/[,·:;…]$/);
  });

  it("falls back to a clean word boundary with no trailing comma when one sentence exceeds maxChars", () => {
    const single = "Track wafer starts, good-die yields, stacking capacity, test throughput, accelerator packaging, and customer qualification cycles across memory fabs";
    const excerpt = cleanExcerpt(single, 80);
    expect(excerpt.length).toBeLessThanOrEqual(81);
    expect(excerpt.endsWith("…")).toBe(true);
    expect(excerpt).not.toMatch(/[,·:;]…$/);
  });

  it("never keeps a sliced trailing word even when the last space falls before 40% or inside an unspaced compound (P2-4)", () => {
    expect(cleanHandoffPreview("HBM4 superlongslicedunspacedidentifierfragment...")).toBe("HBM4…");
    expect(cleanHandoffPreview("웨이퍼·양품·다이·패키징·테스트·수...")).toBe("웨이퍼·양품·다이·패키징·테스트…");
    // Exact word boundary at maxChars preserves the complete word instead of dropping it.
    expect(cleanExcerpt("Hello world next sentence here", 11)).toBe("Hello world…");
    expect(cleanExcerpt("Hello world next sentence here", 9)).toBe("Hello…");
  });
});
