import i18n from "@/i18n";
import { displayWidth } from "@/i18n/localized";
import type { ChatThread } from "../../types";
import { LENS_GROUPS } from "./lensGroups";
import { conversationLinks, holdsLine, rowLine, sortItems, type LensItem } from "./lensRows";

const item = (over: Partial<LensItem>): LensItem => ({ kind: "subject", id: "a", revisionId: "r", title: "A", summary: "", paused: false, archived: false, ...over });
const thread = (id: string, title: string, extra: Partial<ChatThread> = {}): ChatThread => ({ id, loupist_id: "l", title, updated_at: "2026-10-28T00:00:00Z", use_memory: true, update_memory: true, messages: [], ...extra });

describe("rowLine", () => {
  it("drops a leading date stamp and keeps whole sentences while they fit", () => {
    expect(rowLine("2026-10-24: Renewal held at 91%. Guidance may reset next quarter. Two large customers left, which looks like a one-off but needs another look before the call.")).toBe("Renewal held at 91%. Guidance may reset next quarter.");
    expect(rowLine("A short note.")).toBe("A short note.");
  });

  it("shortens one long sentence at a word, with an ellipsis", () => {
    const line = rowLine("Operating margin fell from 16.2% to 14.8% while revenue grew 11% to 184.2 billion and inventory stood at 54 days, so demand has not turned into cash", 60);
    expect(line.endsWith("…")).toBe(true);
    expect(displayWidth(line)).toBeLessThanOrEqual(60);
    expect("Operating margin fell from 16.2% to 14.8% while revenue grew 11% to 184.2 billion".startsWith(line.slice(0, -1))).toBe(true);
  });

  // [oracle] Seeded: text in several scripts with numbers in several formats is never cut inside a number or past its room.
  it("never cuts inside a number, whatever the script and number format", () => {
    const words = ["margin", "수주잔고", "売上高", "Auftragseingang", "receita", "utilization", "재고일수", "利益率", "à", "is", "of"];
    const numbers = ["16.2%", "1,842", "184.2", "2026-10-24", "14,8", "1.234.567", "54", "3:1", "１２３"];
    for (let seed = 1; seed <= 400; seed++) {
      let state = seed;
      const next = (n: number) => { state = (state * 1103515245 + 12345) & 0x7fffffff; return state % n; };
      const spaced = next(4) !== 0;
      const parts = Array.from({ length: 12 + next(30) }, () => next(3) === 0 ? numbers[next(numbers.length)]! : words[next(words.length)]!);
      // The line is cut from the text without its leading date stamp.
      let text = parts.join(spaced ? " " : "");
      while (rowLine(text, Infinity) !== text) text = rowLine(text, Infinity);
      const width = 20 + next(80);
      const line = rowLine(text, width);
      const fail = `seed ${seed}: ${JSON.stringify({ text, width, line })}`;
      expect(displayWidth(line), fail).toBeLessThanOrEqual(width);
      if (line === text) continue;
      expect(line.endsWith("…"), fail).toBe(true);
      const kept = line.slice(0, -1);
      expect(text.startsWith(kept), fail).toBe(true);
      const before = kept.at(-1) ?? "", after = text.slice(kept.length).trimStart()[0] ?? "";
      const cutInside = text[kept.length] !== " " && /[\p{Nd}.,:%-]/u.test(before) && /[\p{Nd}.,:%-]/u.test(after) && (/\p{Nd}/u.test(before) || /\p{Nd}/u.test(after));
      expect(cutInside, fail).toBe(false);
    }
  });
});

describe("what a row holds", () => {
  it("is the summary, else the page's section headings, else that nothing is written", () => {
    expect(holdsLine(item({ summary: "2026-10-12: Inventory weeks are falling." }), undefined)).toBe("Inventory weeks are falling.");
    expect(holdsLine(item({}), undefined)).toBeUndefined();
    const heading = (key: string) => ({ key, heading: (key[0]!.toUpperCase() + key.slice(1)).replaceAll("-", " ") });
    expect(holdsLine(item({}), { headings: ["overview", "risks", "views", "facts", "drivers"].map(heading), changed: 0 })).toBe("Overview · Risks · Views · +2");
    expect(holdsLine(item({}), { headings: [], changed: 0 })).toBe("Nothing written yet");
  });
});

describe("order and names", () => {
  it("sorts by last change, newest first, or by name in the interface language", () => {
    const rows = [item({ id: "1", title: "Zeta", updatedAtMs: 3 }), item({ id: "2", title: "alpha 10", updatedAtMs: 1 }), item({ id: "3", title: "Alpha 2", updatedAtMs: 2 })];
    expect(sortItems(rows, "recent").map(row => row.id)).toEqual(["1", "3", "2"]);
    expect(sortItems(rows, "name").map(row => row.id)).toEqual(["3", "2", "1"]);
  });

  it("names a conversation by its title, its request or its date, and tells two with one title apart", () => {
    const threads = [thread("a", "Order check"), thread("b", "Order check"), thread("c", "", { messages: [{ id: "m", role: "user", status: "complete", content: "Summarize the third quarter", created_at: "2026-10-25T00:00:00Z" }] }), thread("d", "")];
    const usedIn = ["a", "b", "c", "d", "gone"].map((chatId, index) => ({ chatId, atMs: Date.UTC(2026, 9, 27 - index, 9) }));
    const links = conversationLinks({ recordId: "x", usedCount: 5, lastUsedAtMs: 0, usedIn }, threads);
    expect(links.map(link => link.name)).toEqual(["Order check", "Order check", "Summarize the third quarter", "Conversation on Oct 24"]);
    expect(links[0]!.when).not.toBe(links[1]!.when);
    expect(links[0]!.when).toMatch(/Oct 27.+\d/);
    expect(links[2]!.when).toBe("Oct 25");
  });
});

it("has a name, an explanation, an empty line and a kind for every group in every locale", () => {
  for (const language of ["en", "ko"]) for (const group of LENS_GROUPS) {
    expect(i18n.exists(`knowledge:memoryPage.groups.${group.id}`, { lng: language }), `${language} ${group.id} name`).toBe(true);
    for (const key of ["explain", "empty", "kind"]) expect(i18n.exists(`knowledge:lensPage.groups.${group.id}.${key}`, { lng: language }), `${language} ${group.id}.${key}`).toBe(true);
  }
});
