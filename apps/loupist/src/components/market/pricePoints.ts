import type { AssetPricePoint, AssetStoredPrice } from "../../contracts/assets";

const exchangeZones: Record<string, string> = Object.fromEntries(
  Object.entries({
    "America/New_York": [
      "US", "USA", "UA", "UN", "UQ", "UW", "NASDAQ", "NYSE", "AMEX", "ARCA", "NYSEARCA",
      "BATS", "CBOE", "NMS", "NGM", "NCM", "NYQ", "ASE", "PCX", "XNAS", "XNYS", "XASE", "ARCX",
    ],
    "Asia/Seoul": ["KR", "KS", "KP", "KQ", "KRX", "KOSPI", "KOSDAQ", "KONEX", "KSC", "KOE", "XKRX"],
    "Asia/Tokyo": ["JP", "JT", "XTKS"],
    "Europe/London": ["LN", "XLON"],
  }).flatMap(([zone, exchanges]) => exchanges.map(exchange => [exchange, zone])),
);

function tradingDay(date: string, exchange?: string | null) {
  const civil = /^(\d{4})[-/]?(\d{2})[-/]?(\d{2})(?:$|[T ])/u.exec(date);
  if (!civil) return "";
  const zone = exchangeZones[exchange?.trim().toUpperCase() ?? ""];
  if (zone && /(?:Z|[+-]\d{2}:?\d{2})$/iu.test(date)) {
    const instant = Date.parse(date);
    if (!Number.isFinite(instant)) return "";
    const parts = new Intl.DateTimeFormat("en", {
      timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(instant);
    return ["year", "month", "day"].map(key => parts.find(part => part.type === key)?.value).join("-");
  }
  return civil.slice(1).join("-");
}

/** Find the last available close strictly before the quote's listing session. */
export function priceChange(price: Pick<AssetStoredPrice, "value" | "date">, points: readonly AssetPricePoint[], exchange?: string | null) {
  const day = tradingDay(price.date, exchange);
  let previous: { value: number; date: string } | undefined;
  let previousDay = "";
  for (const point of points) {
    const candidate = tradingDay(point.date, exchange);
    if (candidate && candidate >= previousDay && candidate < day && point.close !== undefined && Number.isFinite(point.close)) {
      previous = { date: point.date, value: point.close };
      previousDay = candidate;
    }
  }
  if (!previous) return null;
  const delta = price.value - previous.value;
  const percent = previous.value === 0 ? null : delta / Math.abs(previous.value);
  return { delta, percent, date: previous.date };
}
