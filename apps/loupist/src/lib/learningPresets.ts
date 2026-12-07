import assetDaily from "../../agent/learning-presets/asset-daily.json";
import companyFilings from "../../agent/learning-presets/company-filings.json";
import macroSeries from "../../agent/learning-presets/macro-series.json";
import market from "../../agent/learning-presets/market.json";
import question from "../../agent/learning-presets/question.json";
import theme from "../../agent/learning-presets/theme.json";
import type { LearningPresetId } from "../contracts/generated";

export const LEARNING_PRESETS = {
  "asset-daily": assetDaily, "company-filings": companyFilings, "macro-series": macroSeries, market, question, theme,
} satisfies Record<LearningPresetId, { id: string; title: string; brief: string } & Record<string, unknown>>;

/** Match the host's 200-character title limit, counting Unicode code points. */
export function limitLearningPresetTitle(title: string): string {
  const characters = [...title];
  return characters.length > 200 ? `${characters.slice(0, 199).join("").trimEnd()}…` : title;
}
