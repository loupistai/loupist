import i18n from "@/i18n";
import type { AssetStoredPrice } from "@/contracts/assets";
import { formatDate, formatDay, formatTime } from "@/i18n/format";

const t = i18n.getFixedT(null, "common");
const DAY = /^\d{4}-\d{2}-\d{2}$/u;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T/u;

export function normalizePriceDate(date: string) {
  return date.trim().replace(/^(\d{4})(\d{2})(\d{2})$/u, "$1-$2-$3").replace(/^(\d{4})\/(\d{2})\/(\d{2})$/u, "$1-$2-$3");
}

function calendarDay(day: string) {
  const [year, month, date] = day.split("-").map(Number);
  return year === new Date().getFullYear() ? formatDay(day)
    : formatDate(new Date(year!, month! - 1, date!), { year: "numeric", month: "short", day: "numeric" });
}

/**
 * The provider's stated date or time: a calendar day reads "Nov 18" without a time-zone
 * shift, a time uses that instant's local day and local clock together, and anything
 * else stays as given.
 */
export function statedDate(date: string) {
  const text = normalizePriceDate(date);
  if (DAY.test(text)) return calendarDay(text);
  const ms = DATE_TIME.test(text) ? Date.parse(text) : Number.NaN;
  if (!Number.isFinite(ms)) return text;
  const instant = new Date(ms);
  const day = [instant.getFullYear(), String(instant.getMonth() + 1).padStart(2, "0"), String(instant.getDate()).padStart(2, "0")].join("-");
  return `${calendarDay(day)} ${formatTime(ms)}`;
}

/** A stated price kind precedes its date. Older or generic price reads use "As of". */
export function priceAsOf(date: string, kind?: AssetStoredPrice["kind"]) {
  const when = statedDate(date);
  return kind ? i18n.t("assets:price.statedKind", { kind: i18n.t(`assets:price.kind.${kind}`), date: when }) : t("market.asOf", { date: when });
}
