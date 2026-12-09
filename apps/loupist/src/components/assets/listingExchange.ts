import { assetExchangeLabel, type AssetReferenceFields } from "../../contracts/assets";
import directory from "../../../src-tauri/src/finance_data/openfigi/equity-exchanges.json";

const exchanges: Readonly<Record<string, (string | null)[][]>> = directory.exchanges;
const regionOptions = { type: "region", fallback: "none" } as const;
const englishRegions = new Intl.DisplayNames("en", regionOptions);

/** Stored raw board ids and the OpenFIGI codes those ids normalize to. */
const KOREAN_BOARDS: Readonly<Record<string, string>> = {
  kosdaq: "KQ",
  "kosdaq se": "KQ",
  코스닥: "KQ",
  kq: "KQ",
  kospi: "KP",
  "korea kospi se": "KP",
  코스피: "KP",
  kp: "KP",
  konex: "KE",
  코넥스: "KE",
  ke: "KE",
};

/** The directory's venue name. A name that is itself an alias is shown whole; otherwise the leading alias token is (`KONEX` from the `KE` row). */
function boardLabel(code: string, name: string) {
  const aliases = Object.keys(KOREAN_BOARDS).filter((alias) => KOREAN_BOARDS[alias] === code);
  if (aliases.includes(name.toLowerCase())) return name;
  const token = name.split(" ")[0] ?? name;
  return aliases.includes(token.toLowerCase()) ? token : name;
}

function koreanBoard(value: string | null | undefined) {
  const code = KOREAN_BOARDS[value?.trim().toLowerCase() ?? ""];
  const rows = code ? exchanges[code] : null;
  const name = rows?.length === 1 ? rows[0]?.[0] : null;
  return code && typeof name === "string" && name ? { code, label: boardLabel(code, name) } : null;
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
