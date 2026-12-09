import { assetExchangeLabel, type AssetReferenceFields } from "../../contracts/assets";
import directory from "../../../src-tauri/src/finance_data/openfigi/equity-exchanges.json";

const exchanges: Readonly<Record<string, (string | null)[][]>> = directory.exchanges;
const regionOptions = { type: "region", fallback: "none" } as const;
const englishRegions = new Intl.DisplayNames("en", regionOptions);

/** Stored raw board ids and the canonical codes those ids normalize to. */
const KOREAN_BOARDS: Readonly<Record<string, { code: string; label: string }>> = {
  kosdaq: { code: "KQ", label: "KOSDAQ SE" },
  "kosdaq se": { code: "KQ", label: "KOSDAQ SE" },
  코스닥: { code: "KQ", label: "KOSDAQ SE" },
  kq: { code: "KQ", label: "KOSDAQ SE" },
  kospi: { code: "KP", label: "Korea KOSPI SE" },
  "korea kospi se": { code: "KP", label: "Korea KOSPI SE" },
  코스피: { code: "KP", label: "Korea KOSPI SE" },
  kp: { code: "KP", label: "Korea KOSPI SE" },
  konex: { code: "KE", label: "KONEX" },
  코넥스: { code: "KE", label: "KONEX" },
  ke: { code: "KE", label: "KONEX" },
};

function koreanBoard(value: string | null | undefined) {
  return KOREAN_BOARDS[value?.trim().toLowerCase() ?? ""] ?? null;
}

/** Country-wide OpenFIGI listings use a region name. Venue names retain the provider's spelling. */
export function listingExchange(reference: AssetReferenceFields | null | undefined, language: string) {
  const rawExchange = reference?.exchange?.trim() ?? "";
  const rawName = reference?.exchangeName?.trim() ?? "";
  const exchangeBoard = koreanBoard(rawExchange);
  const nameBoard = koreanBoard(rawName);
  // A canonical code can still carry a raw alias in exchangeName (`KQ` + `kosdaq`).
  const board = exchangeBoard ?? nameBoard;
  const venue = board ? (rawName && !nameBoard ? rawName : board.label) : assetExchangeLabel(reference);
  const matches = exchanges[board?.code ?? rawExchange];
  const code = matches?.length === 1 ? matches[0]?.[1] : null;
  const country = code && /^[A-Z]{2}$/u.test(code)
    ? new Intl.DisplayNames(language, regionOptions).of(code) ?? venue
    : null;
  return { exchange: code && country && venue === englishRegions.of(code) ? country : venue, country };
}
