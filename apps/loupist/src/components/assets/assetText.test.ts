import i18n from "@/i18n";
import type { AssetEvidence } from "../../contracts/assets";
import { citationNumbers, moveSentence } from "./assetText";
import { isAllCapsBrokerName, localAssetName, normalizeCompanyKey, stripKoreanCorporateTag } from "./assetName";

afterEach(async () => { await i18n.changeLanguage("en"); });

it("words a thesis move and a crossed condition mid-sentence", async () => {
  const line = { journalId: "j", claim: "One customer above 25% of revenue", metric: "Largest customer", direction: "above" as const, threshold: 25, unit: "%", observed: 27.4, crossed: true, setAtMs: 0 };
  expect(moveSentence({ from: "weakening", to: "broken", reason: "Crossed your line", line, factDate: "2026-10-30" }))
    .toBe("Weakening → Broken · crossed condition: One customer above 25% of revenue (27.4%, Oct 30)");
  expect(moveSentence({ from: "holding", to: "weakening", reason: "The 10-Q shows a lower margin.", factDate: "2026-10-30" }))
    .toBe("Holding up → Weakening · the 10-Q shows a lower margin.");
});

it("gives each source one number, in reading order, across rows", () => {
  const filed: AssetEvidence = { tool: "dart_filing_search", title: "분기보고서 (2026.09)", url: "https://dart.fss.or.kr/dsaf001/main.do?rcpNo=1" };
  const close = (date: string): AssetEvidence => ({ tool: "krx_daily_quote", title: "KRX", dataset: { dataset_id: "krx", revision: 1, digest: "e" }, pointer: "/data/bars/0", date });
  const numbers = citationNumbers([[filed], [{ ...filed, date: "2026-10-30" }], [close("2026-10-27"), close("2026-10-30")]]);
  expect(numbers(filed)).toBe(1);
  expect(numbers({ ...filed, title: "OpenDART" })).toBe(1);
  expect(numbers(close("2026-10-27"))).toBe(2);
  expect(numbers(close("2026-10-30"))).toBe(3);
  expect(numbers({ tool: "world", title: "Morrow supplies Hanul", worldId: "claim-1" })).toBe(4);
  // A stored price cites the turn result its saved read came from.
  expect(numbers({ tool: "equity_quote", title: "Yahoo Finance", citationUrl: "#evidence-a" })).toBe(5);
  expect(numbers({ tool: "equity_quote", title: "yfinance", citationUrl: "#evidence-a" })).toBe(5);
});

it("uses the Korean name for a Korean listing in Korean, and the followed name otherwise", () => {
  const nodes = [{ id: "e1", kind: "entity" as const, label: "Hanul Precision", localNames: ["한울정밀"] }, { id: "e2", kind: "entity" as const, label: "Morrow Components", localNames: ["모로우 부품"] }];
  const pages = [{ assetId: "a1", symbol: "HNP", market: "KS", entityId: "e1" }, { assetId: "a2", symbol: "MORR", market: "US", entityId: "e2" }];
  expect(localAssetName({ name: "Hanul Precision", assetId: "a1" }, { nodes, pages }, "ko")).toBe("한울정밀");
  expect(localAssetName({ name: "Morrow Components", assetId: "a2" }, { nodes, pages }, "ko")).toBe("Morrow Components");
  expect(localAssetName({ name: "Hanul Precision", assetId: "a1" }, { nodes, pages }, "en")).toBe("Hanul Precision");
  // Matched by name when the page has no entity yet.
  expect(localAssetName({ name: "Hanul Precision", symbol: "HNP", market: "KS" }, { nodes }, "ko")).toBe("한울정밀");
});

it("resolves ALL-CAPS broker names with legal suffixes cleanly across Korean and English surfaces", () => {
  const nodes = [
    { id: "e-hanmi", kind: "entity" as const, label: "Hanmi Semiconductor", localNames: ["한미반도체(주)", "한미반도체"] },
    { id: "e-semco", kind: "entity" as const, label: "Samsung Electro-Mechanics", localNames: ["삼성전기"] },
    { id: "e-skh", kind: "entity" as const, label: "SK Hynix", localNames: ["SK하이닉스"] },
  ];
  expect(normalizeCompanyKey("HANMI SEMICONDUCTOR CO LTD")).toBe("hanmi semiconductor");
  expect(normalizeCompanyKey("SAMSUNG ELECTRO-MECHANICS CO")).toBe("samsung electro mechanics");
  expect(normalizeCompanyKey("SK HYNIX INC")).toBe("sk hynix");
  expect(stripKoreanCorporateTag("한미반도체(주)")).toBe("한미반도체");
  expect(isAllCapsBrokerName("HANMI SEMICONDUCTOR CO LTD")).toBe(true);
  expect(isAllCapsBrokerName("AMD")).toBe(false);

  // Korean UI with KR-listed ALL-CAPS broker names and NO explicit entityId yet:
  expect(localAssetName({ name: "HANMI SEMICONDUCTOR CO LTD", symbol: "042700", market: "KP" }, { nodes }, "ko")).toBe("한미반도체");
  expect(localAssetName({ name: "SAMSUNG ELECTRO-MECHANICS CO", symbol: "009150", market: "KP" }, { nodes }, "ko")).toBe("삼성전기");
  expect(localAssetName({ name: "SK HYNIX INC", symbol: "000660", market: "KP" }, { nodes }, "ko")).toBe("SK하이닉스");

  // Strips (주) when that is the only Hangul localName:
  const corpTagOnly = [{ id: "e-hanmi-tag", kind: "entity" as const, label: "Hanmi Semiconductor", localNames: ["한미반도체(주)"] }];
  expect(localAssetName({ name: "HANMI SEMICONDUCTOR CO LTD", symbol: "042700", market: "KS" }, { nodes: corpTagOnly }, "ko")).toBe("한미반도체");

  // Shared entityIds cache lets left-list rows match right-drawer canonical names even before name matching:
  expect(localAssetName({ name: "HANMI SEMICONDUCTOR CO LTD", assetId: "ast-hanmi", symbol: "042700", market: "KP" }, {
    nodes,
    entityIds: { "ast-hanmi": "e-hanmi" },
  }, "ko")).toBe("한미반도체");

  // English UI upgrades shouting ALL-CAPS broker names only when a mixed-case canonical entity label exists.
  const withAllCapsNvda = [...nodes, { id: "e-nvda", kind: "entity" as const, label: "NVIDIA" }];
  expect(localAssetName({ name: "HANMI SEMICONDUCTOR CO LTD", symbol: "042700", market: "KP" }, { nodes: withAllCapsNvda }, "en")).toBe("Hanmi Semiconductor");
  expect(localAssetName({ name: "SK HYNIX INC", symbol: "000660", market: "KP" }, { nodes: withAllCapsNvda }, "en")).toBe("SK Hynix");
  expect(localAssetName({ name: "NVIDIA CORP", symbol: "NVDA", market: "US" }, { nodes: withAllCapsNvda }, "en")).toBe("NVIDIA CORP");
  expect(localAssetName({ name: "AMD", symbol: "AMD", market: "US" }, { nodes: withAllCapsNvda }, "en")).toBe("AMD");
});
