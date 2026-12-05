import { afterEach, beforeEach, vi, describe, expect, it } from "vitest";
import i18n from "@/i18n";
import { formatDay, formatTime } from "@/i18n/format";
import { priceAsOf, statedDate } from "./priceAsOf";

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(2026, 11, 6)); });
afterEach(async () => { vi.useRealTimers(); await i18n.changeLanguage("en"); });

const localStamp = (year: number, month: number, day: number, hour: number, minute: number) => {
  const instant = new Date(year, month - 1, day, hour, minute);
  const isoDay = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return { instant, text: instant.toISOString(), isoDay };
};

describe("statedDate", () => {
  it("keeps a calendar day where it was written", () => {
    expect(statedDate("2026-10-27")).toBe(formatDay("2026-10-27"));
    expect(statedDate(" 2026-11-18 ")).toBe(formatDay("2026-11-18"));
    expect(statedDate("not a date")).toBe("not a date");
  });

  it("localizes compact and slash-separated KIS dates with their stated year", async () => {
    await i18n.changeLanguage("ko");
    expect(statedDate("20261204")).toBe("12월 4일");
    expect(statedDate("2026/12/04")).toBe("12월 4일");
    expect(statedDate("2025-12-04")).toBe("2025년 12월 4일");
  });

  it("reads a timestamp's date and time on the same local side of midnight", async () => {
    const before = localStamp(2026, 10, 27, 23, 30);
    const after = localStamp(2026, 10, 28, 0, 30);
    for (const locale of ["en", "ko"] as const) {
      await i18n.changeLanguage(locale);
      expect(statedDate(before.text)).toBe(`${formatDay(before.isoDay)} ${formatTime(before.instant)}`);
      expect(statedDate(after.text)).toBe(`${formatDay(after.isoDay)} ${formatTime(after.instant)}`);
      for (const side of [before, after]) {
        const utcDay = side.text.slice(0, 10);
        if (utcDay !== side.isoDay) expect(statedDate(side.text).startsWith(formatDay(utcDay))).toBe(false);
      }
    }
    if (new Date().getTimezoneOffset() !== 0) {
      expect([before, after].some(side => side.text.slice(0, 10) !== side.isoDay)).toBe(true);
    }
  });
});

describe("priceAsOf", () => {
  it("keeps the price kind and the as-of wording in English and Korean", async () => {
    expect(priceAsOf("2026-11-18")).toBe(`As of ${formatDay("2026-11-18")}`);
    expect(priceAsOf("2026-11-18", "close")).toBe(`Close · ${formatDay("2026-11-18")}`);
    const close = localStamp(2026, 11, 18, 21, 0);
    expect(priceAsOf(close.text, "close")).toBe(`Close · ${formatDay(close.isoDay)} ${formatTime(close.instant)}`);

    await i18n.changeLanguage("ko");
    expect(priceAsOf("2026-11-18")).toBe(`${formatDay("2026-11-18")} 기준`);
    expect(priceAsOf("2026-11-18", "close")).toBe(`${formatDay("2026-11-18")} 종가`);
    expect(priceAsOf(close.text, "close")).toBe(`${formatDay(close.isoDay)} ${formatTime(close.instant)} 종가`);
  });
});
