import { formatDateTime } from "@/i18n/format";

export function ResolutionTime({ at }: { at?: number }) {
  return at === undefined ? null : <time className="briefings-meta" dateTime={new Date(at).toISOString()}>{formatDateTime(at)}</time>;
}
