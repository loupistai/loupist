import { assetExchangeLabel, type AssetReferenceFields } from "../../contracts/assets";
import directory from "../../../src-tauri/src/finance_data/openfigi/equity-exchanges.json";

const exchanges: Readonly<Record<string, (string | null)[][]>> = directory.exchanges;
const regionOptions = { type: "region", fallback: "none" } as const;
const englishRegions = new Intl.DisplayNames("en", regionOptions);

/** Stored raw board ids. Canonical codes stay on the OpenFIGI directory. */
const KOREAN_BOARDS: Readonly<Record<string, { code: string; label: string }>> = {
  kosdaq: { code: "KQ", label: "KOSDAQ SE" },
  "kosdaq se": { code: "KQ", label: "KOSDAQ SE" },
  코스닥: { code: "KQ", label: "KOSDAQ SE" },
  kospi: { code: "KP", label: "Korea KOSPI SE" },
  "korea kospi se": { code: "KP", label: "Korea KOSPI SE" },
  코스피: { code: "KP", label: "Korea KOSPI SE" },
  konex: { code: "KONEX", label: "KONEX" },
  코넥스: { code: "KONEX", label: "KONEX" },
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
  const board = exchangeBoard ?? (rawExchange ? null : nameBoard);
  const venue = board ? (rawName && !nameBoard ? rawName : board.label) : assetExchangeLabel(reference);
  const matches = exchanges[board?.code ?? rawExchange];
  const code = matches?.length === 1 ? matches[0]?.[1] : null;
  const country = code && /^[A-Z]{2}$/u.test(code)
    ? new Intl.DisplayNames(language, regionOptions).of(code) ?? venue
    : null;
  return { exchange: code && country && venue === englishRegions.of(code) ? country : venue, country };
}
