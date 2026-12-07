import i18n from "@/i18n";
import type { LearningPresetId, WatchPreset } from "../contracts/generated";
import { LEARNING_PRESETS } from "./learningPresets";
import { scheduledTaskTitle } from "./scheduledLabels";

const LEARNING_CASES = {
  "asset-daily": [{ asset: "삼성전자" }, "삼성전자 일일 추적"],
  "company-filings": [{ asset: "삼성전자 (보통주)", reference: "005930" }, "삼성전자 (보통주) 공시 추적"],
  "macro-series": [{ series: "소비자물가지수" }, "소비자물가지수 지표 추적"],
  market: [{ market: "한국 주식" }, "한국 주식 시장 동향 추적"],
  question: [{ question: "금리 인하 시점은?" }, "질문 검토: 금리 인하 시점은?"],
  theme: [{ theme: "배터리 소재" }, "배터리 소재 주제 학습"],
} satisfies Record<LearningPresetId, [Record<string, string>, string]>;

const WATCH_TITLES = import.meta.glob<string>("../../agent/watch-presets/*.json", { import: "title", eager: true });
const KOREAN_WATCH_TITLES = {
  "fact-changes": "사실 변경",
  "filings-and-results": "공시 및 실적",
  "morning-summary": "아침 밤새 변화 요약",
  "price-move": "가격 변동",
  "results-follow-up": "실적 발표 후속 분석",
  "thesis-lines": "투자 가설 점검",
  "week-in-review": "주간 동향 요약",
} satisfies Record<Exclude<WatchPreset, "asset-daily">, string>;

afterEach(() => i18n.changeLanguage("en"));

it.each(Object.entries(LEARNING_CASES))("localizes the bundled %s learning title and preserves a rename", async (id, [slots, localized]) => {
  const definition = LEARNING_PRESETS[id as LearningPresetId];
  const values: Record<string, string> = slots;
  const fill = (text: string) => text.replace(/\{(\w+)\}/g, (_, slot: string) => values[slot]!);
  const task = { kind: "learning", title: fill(definition.title), prompt: fill(definition.brief), program: { preset: id } };
  expect(scheduledTaskTitle(task)).toBe(task.title);
  await i18n.changeLanguage("ko");
  expect(scheduledTaskTitle(task)).toBe(localized);
  expect(scheduledTaskTitle({ ...task, title: "  My research  " })).toBe("  My research  ");
});

it("keeps a title that looks like a preset but names a different subject", async () => {
  await i18n.changeLanguage("ko");
  const prompt = LEARNING_PRESETS["asset-daily"].brief.replace("{asset}", "삼성전자");
  expect(scheduledTaskTitle({ kind: "learning", title: "Track SK하이닉스 daily", prompt, preset: "asset-daily" })).toBe("Track SK하이닉스 daily");
  expect(scheduledTaskTitle({ kind: "learning", title: "Track 삼성전자 daily", prompt, preset: "asset-daily" })).toBe("삼성전자 일일 추적");
  expect(scheduledTaskTitle({ kind: "learning", title: "Track 삼성전자 daily", prompt, program: { preset: "retired" } })).toBe("Track 삼성전자 daily");
});

it("recovers the original slot when the host truncated a long question title", async () => {
  const question = "🧪".repeat(210);
  const title = `Answer: ${"🧪".repeat(191)}…`;
  const task = { kind: "learning", title, prompt: LEARNING_PRESETS.question.brief.replace("{question}", question), program: { preset: "question" } };
  expect(scheduledTaskTitle(task)).toBe(title);
  await i18n.changeLanguage("ko");
  expect(scheduledTaskTitle(task)).toBe(`질문 검토: ${"🧪".repeat(192)}…`);
});

it.each(Object.entries(KOREAN_WATCH_TITLES))("localizes the %s watch title only for its preset", async (preset, localized) => {
  const title = WATCH_TITLES[`../../agent/watch-presets/${preset}.json`]!;
  const task = { kind: "custom", title, preset: preset as WatchPreset };
  expect(scheduledTaskTitle(task)).toBe(title);
  await i18n.changeLanguage("ko");
  expect(scheduledTaskTitle(task)).toBe(localized);
  expect(scheduledTaskTitle({ ...task, title: "Portfolio update" })).toBe("Portfolio update");
  expect(scheduledTaskTitle({ kind: "custom", title })).toBe(title);
});

it.each([
  [{ title: "Briefings" }, "Briefing", "브리핑"],
  [{ title: "", edition: "evening" }, "Evening briefing", "저녁 브리핑"],
  [{ title: "Evening briefing" }, "Evening briefing", "저녁 브리핑"],
  [{ title: "Monday research", edition: "evening" }, "Monday research", "Monday research"],
] as const)("localizes legacy briefing defaults and preserves other titles (%j)", async (details, english, korean) => {
  const task = { kind: "briefing", ...details };
  expect(scheduledTaskTitle(task)).toBe(english);
  await i18n.changeLanguage("ko");
  expect(scheduledTaskTitle(task)).toBe(korean);
});
