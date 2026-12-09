import { CITED_MARK_MS, citationInAnswer, citedSentenceSpan, showCitedSentence } from "./citedSentence";

/** A small seeded generator, so a failure names the seed that reproduces it. */
function seeded(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ["margin", "Umsatz", "受注", "매출", "récolte", "backlog", "鋼材", "utilidad", "dividend", "수주"];
const ENDS = [". ", "! ", "? ", "。", "다. "];

describe("citedSentenceSpan", () => {
  it("takes the sentence before a citation written after the full stop", () => {
    const text = "Orders rose. Margin fell to 14.8%. [2] Inventory stayed flat.";
    const at = text.indexOf("[2]");
    const span = citedSentenceSpan(text, at, at + 3, "en");
    expect(text.slice(span.start, span.end)).toBe("Margin fell to 14.8%. [2]");
  });

  it("takes the citation's own sentence when the citation sits inside it", () => {
    const text = "受注は増えた。営業利益率は14.8% [1] に低下した。在庫は横ばい。";
    const at = text.indexOf("[1]");
    const span = citedSentenceSpan(text, at, at + 3, "ja");
    expect(text.slice(span.start, span.end)).toBe("営業利益率は14.8% [1] に低下した。");
  });

  it("always covers the citation and at least one word of text, for sentences in several languages", () => {
    for (let seed = 1; seed <= 200; seed += 1) {
      const next = seeded(seed);
      const pick = <T,>(items: readonly T[]) => items[Math.floor(next() * items.length)]!;
      const sentences = Array.from({ length: 1 + Math.floor(next() * 5) }, () =>
        Array.from({ length: 2 + Math.floor(next() * 6) }, () => pick(WORDS)).join(" ") + pick(ENDS));
      const cited = Math.floor(next() * sentences.length);
      const chip = `[${1 + Math.floor(next() * 60)}]`;
      const before = sentences.slice(0, cited + 1).join("");
      const text = `${before}${chip} ${sentences.slice(cited + 1).join("")}`;
      const span = citedSentenceSpan(text, before.length, before.length + chip.length, "en");
      const marked = text.slice(span.start, span.end);
      const report = `seed ${seed}: ${JSON.stringify({ text, marked })}`;
      expect(span.start, report).toBeGreaterThanOrEqual(0);
      expect(span.end, report).toBeLessThanOrEqual(text.length);
      expect(marked, report).toContain(chip);
      expect(marked.replace(chip, "").trim().length, report).toBeGreaterThan(0);
    }
  });
});

describe("showCitedSentence", () => {
  afterEach(() => { vi.useRealTimers(); document.body.innerHTML = ""; });

  it("focuses the citation in the conversation, marks it, and clears the mark", () => {
    vi.useFakeTimers();
    document.body.innerHTML = `<main><p>Marża spadła do 14,8%. <button class="loupist-citation" data-evidence-id="ev-margin">1</button></p></main>
      <aside id="workspace-panel"><button class="loupist-citation" data-evidence-id="ev-margin">1</button></aside>`;
    const chip = document.querySelector<HTMLElement>("main .loupist-citation")!;
    const scrollIntoView = vi.fn();
    Object.defineProperty(chip, "scrollIntoView", { configurable: true, value: scrollIntoView });
    expect(citationInAnswer("ev-margin")).toBe(chip);
    expect(showCitedSentence("ev-margin", "pl")).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "center" });
    expect(document.activeElement).toBe(chip);
    expect(chip).toHaveAttribute("data-cited-return");
    vi.advanceTimersByTime(CITED_MARK_MS);
    expect(chip).not.toHaveAttribute("data-cited-return");
  });

  it("finds a citation in the report reader", () => {
    document.body.innerHTML = '<aside id="workspace-panel"><article class="artifact-markdown"><button class="loupist-citation" data-evidence-id="report">1</button></article></aside>';
    expect(showCitedSentence("report")).toBe(true);
    expect(document.activeElement).toHaveAttribute("data-evidence-id", "report");
  });

  it("reports that nothing in the conversation cites the source", () => {
    document.body.innerHTML = `<aside id="workspace-panel"><button class="loupist-citation" data-evidence-id="ev-only-panel">1</button></aside>`;
    expect(showCitedSentence("ev-only-panel")).toBe(false);
    expect(showCitedSentence("ev-missing")).toBe(false);
  });
});
