import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "@/i18n";
import "../../styles/chat.css";
import type { ChatEvidenceRef, ChatMessage, ChatProgress, ChatProgressItem } from "../../types";
import { deriveTurnView } from "../../chat/turnView";
import { hundredSteps, ownerTrail } from "../../preview/fixtures/ownerTrail";
import { destinations, renderWithOpen } from "../../test/open";
import { TurnLedger } from "./TurnLedger";

type Step = Extract<ChatProgressItem, { kind: "tool" | "system" }>;
const AT = Date.UTC(2026, 10, 13, 1);
let serial = 0;
const step = (toolName: string, fields: Partial<Step> = {}): Step => ({
  id: `step-${serial += 1}`, kind: "tool", toolName, category: "finance", operation: "read", action: `host words for ${toolName}`, target: null, href: null,
  status: "succeeded", startedAtMs: AT, finishedAtMs: AT + 1_000, ...fields,
});
const web = (fields: Partial<Step> = {}) => step("web_fetch", { category: "web", ...fields });
const running = { status: "running", finishedAtMs: null } as const;
const connector = (name: string) => ({ kind: "connector" as const, name });

/** The turn's ledger for a message with these steps, as the card derives it. */
function ledger(items: ChatProgressItem[], status: ChatMessage["status"] = "complete", extra: Partial<ChatMessage> = {}, finishedAtMs = AT + 30_000) {
  const progress: ChatProgress = { startedAtMs: AT, finishedAtMs: status === "streaming" ? null : finishedAtMs, items };
  const message: ChatMessage = { id: "answer", role: "assistant", status, content: status === "streaming" ? "" : "Done.", created_at: new Date(AT).toISOString(), progress, phase: status === "streaming" ? "tool" : undefined, ...extra };
  const view = deriveTurnView({ message, now: AT + 12_000, lastActivityAt: AT + 12_000, stopping: false, retry: { attempt: 1, offered: false } });
  return <TurnLedger segment={view.segments.find((item) => item.kind === "ledger")!} />;
}
const owner = ownerTrail(AT);
const ownerLedger = () => ledger(owner.items, "complete", { evidence_refs: owner.evidence }, owner.finishedAtMs);

const toggle = () => screen.getByTestId("chat-progress-toggle");
const all = (scope: ParentNode, selector: string) => [...scope.querySelectorAll<HTMLElement>(selector)];
const rowsIn = (scope: ParentNode) => all(scope, "[data-testid=chat-progress-row]");
const shown = (element: Element) => !element.closest("[hidden]");
const label = (fold: Element) => fold.querySelector(".trail-fold-label")!.textContent;
const groups = (scope: ParentNode) => all(scope, "[data-trail-group]");
const group = (scope: ParentNode, name: string | RegExp) => {
  const found = groups(scope).find((fold) => typeof name === "string" ? label(fold) === name : name.test(label(fold) ?? ""));
  if (!found) throw new Error(`No group ${name}; have ${groups(scope).map(label).join(" | ")}`);
  return found;
};
const region = (fold: Element) => document.getElementById(fold.getAttribute("aria-controls")!)!;
const actions = (scope: ParentNode) => all(scope, "[data-testid=chat-progress-action]").map((action) => action.textContent);

/** The declared value of one property, matching a selector or one part of a comma list. */
function declared(selector: string, property: string) {
  let value = "";
  for (const sheet of document.styleSheets) {
    let rules: CSSRuleList;
    try { rules = sheet.cssRules; } catch { continue; }
    for (const rule of rules) {
      if (!(rule instanceof CSSStyleRule) || !rule.selectorText.split(",").some((part) => part.trim() === selector)) continue;
      const next = rule.style.getPropertyValue(property);
      if (next) value = next;
    }
  }
  return value;
}

afterEach(async () => { await i18n.changeLanguage("en"); });

describe("the collapsed line", () => {
  it("says the same parts while running and once settled, with no chips, and never opens by itself", () => {
    const items = [web(), web(), step("calculate", { category: "compute", operation: "calculate" }), step("run_python", { category: "compute", operation: "execute", status: "failed", failureReason: "timeout" })];
    const view = render(ledger([...items, step("kis_read", { ...running, source: connector("Korea Investment") })], "streaming"));
    expect(screen.getByRole("button", { name: "2 read · 1 computed · 1 did not work" })).toBe(toggle());
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByTestId("chat-progress")).toHaveAttribute("aria-busy", "true");
    expect(view.container.querySelector(".turn-ledger-chip, .turn-ledger-chips")).toBeNull();
    expect(view.container.querySelector("[data-trail]")).toBeNull();

    view.rerender(ledger([...items, step("kis_read", { source: connector("Korea Investment") })]));
    expect(screen.getByRole("button", { name: "3 read · 1 computed · 1 did not work · 30s" })).toBe(toggle());
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    expect(toggle()).not.toHaveAttribute("aria-controls");
    expect(view.container.querySelector(".turn-ledger-chip, .turn-ledger-chips")).toBeNull();
    expect(view.container.querySelector("[data-trail]")).toBeNull();
  });

  it("counts every attempt of the owner's reply and says how long it took", () => {
    render(ownerLedger());
    expect(toggle()).toHaveAccessibleName("31 read · 3 computed · 3 kept · 1 did not work · 2 attempts · 1m 48s");
  });

  it("says N steps for a reply that only searched, and how a stopped reply ended", () => {
    const search = (target: string) => step("web_search", { category: "web", operation: "search", target });
    const view = render(ledger([search("Zinssenkung Dezember"), search("利下げ 見通し")], "streaming"));
    expect(toggle()).toHaveAccessibleName("2 steps");
    view.rerender(ledger([web(), web({ status: "stopped" })], "aborted", {}, AT + 12_000));
    expect(toggle()).toHaveAccessibleName("1 read · stopped after 12s");
  });
});

describe("the expanded trail", () => {
  it("shows one line per kind with its count and the steps one level down", async () => {
    const user = userEvent.setup();
    const { container } = render(ledger([
      step("kis_read", { source: connector("Korea Investment"), target: "Korea Investment · domestic_index_daily_by_sector" }),
      web({ target: "Chipwerte unter Druck · rheinkurier.example" }),
      step("kis_read", { source: connector("Korea Investment") }),
      step("worldbank_series", { source: connector("World Bank") }),
      web({ target: "Les taux longs pèsent sur la tech · lecourrierdesmarches.example" }),
      step("worldbank_series", { source: connector("World Bank") }),
      step("capability_load", { category: "capability" }),
      web({ target: "半導体株が続落 · asahikabu.example" }),
    ]));
    await user.click(toggle());
    expect(toggle()).toHaveAttribute("aria-expanded", "true");
    expect(document.getElementById(toggle().getAttribute("aria-controls")!)).toContainElement(container.querySelector<HTMLElement>("[data-trail]"));
    expect(groups(container).map(label)).toEqual(["Read 2 market data series from Korea Investment", "Read 2 market data series from World Bank", "Read 3 web sources"]);
    for (const fold of groups(container)) {
      expect(fold.tagName).toBe("BUTTON");
      expect(fold).toHaveAttribute("aria-expanded", "false");
      expect(region(fold)).toHaveAttribute("hidden");
      expect(region(fold)).toHaveAttribute("aria-label", label(fold)!);
    }
    // Closed groups keep their rows in the document for the native progress dump.
    expect(rowsIn(container)).toHaveLength(8);
    expect(rowsIn(container).filter(shown)).toHaveLength(1);

    // A kind with one step is that step's row, with no disclosure.
    const single = container.querySelector<HTMLElement>("[data-trail-kind=setup]")!;
    expect(single).toHaveAttribute("data-single");
    expect(single.querySelector("button")).toBeNull();
    expect(actions(single)).toEqual(["Prepared a research tool"]);

    const webGroup = group(container, "Read 3 web sources");
    await user.click(webGroup);
    expect(webGroup).toHaveAttribute("aria-expanded", "true");
    expect(region(webGroup)).not.toHaveAttribute("hidden");
    expect(rowsIn(region(webGroup)).filter(shown)).toHaveLength(3);
    expect(all(region(webGroup), "[data-testid=chat-progress-target]").map((target) => target.textContent)).toEqual(["Chipwerte unter Druck", "Les taux longs pèsent sur la tech", "半導体株が続落"]);
    expect(within(region(webGroup)).getByText("lecourrierdesmarches.example")).toHaveClass("trail-row-detail");
    expect(region(webGroup).querySelector("[data-trail-show-all]")).toBeNull();
    expect(rowsIn(region(group(container, /Korea Investment/))).every((row) => !shown(row))).toBe(true);

    await user.click(group(container, /Korea Investment/));
    // The operation id reads as words; the connection is named by the group, not again in the row.
    expect(region(group(container, /Korea Investment/)).textContent).toContain("domestic index daily by sector");
    expect(region(group(container, /Korea Investment/)).textContent).not.toContain("Korea Investment");
    expect(container.textContent).not.toMatch(/_|host words|web_fetch|kis/);
  });

  it("counts steps with nothing to say in one line and keeps their rows for the dump", async () => {
    const user = userEvent.setup();
    const kis = (target: string | null) => step("kis_read", { source: connector("Korea Investment"), target });
    const { container } = render(ledger([
      kis("Korea Investment · domestic_index_daily_by_sector"), kis(null), kis(null),
      step("worldbank_series", { source: connector("World Bank") }), step("worldbank_series", { source: connector("World Bank") }),
      web({ target: "Chipwerte unter Druck · rheinkurier.example" }), web({ target: "半導体株が続落 · asahikabu.example" }),
    ]));
    await user.click(toggle());
    const some = group(container, "Read 3 market data series from Korea Investment");
    const none = group(container, "Read 2 market data series from World Bank");
    const told = group(container, "Read 2 web sources");
    for (const fold of [some, none, told]) await user.click(fold);
    expect(rowsIn(region(some)).map((row) => row.hidden)).toEqual([false, true, true]);
    expect(region(some).querySelector("[data-trail-bare]")).toHaveTextContent("2 more steps, with no detail recorded");
    expect(rowsIn(region(none)).map((row) => row.hidden)).toEqual([true, true]);
    expect(region(none).querySelector("[data-trail-bare]")).toHaveTextContent("No detail was recorded for these 2 steps.");
    expect(actions(region(none))).toEqual(["Read macro data", "Read macro data"]);
    expect(region(told).querySelector("[data-trail-bare]")).toBeNull();
    expect(container.querySelector("[data-trail-show-all]")).toBeNull();
  });

  it("gives every row the step's words and the attributes the native dump reads", async () => {
    const { container } = render(ownerLedger());
    await userEvent.setup().click(toggle());
    const rows = rowsIn(container);
    expect(rows).toHaveLength(44);
    const steps = new Set<string>(owner.items.flatMap((item) => item.kind === "commentary" ? [] : [`${item.category}/${item.operation}/${item.status}`]));
    for (const row of rows) {
      const action = row.querySelector("[data-testid=chat-progress-action]");
      expect(action?.textContent?.trim()).toBeTruthy();
      expect(action!.textContent).not.toMatch(/_/);
      expect(steps.has(`${row.dataset.progressCategory}/${row.dataset.progressOperation}/${row.dataset.progressStatus}`)).toBe(true);
    }
    expect(new Set(actions(container))).toEqual(new Set(["Read market data", "Read price history", "Read a web source", "Read Lens", "Searched market operations", "Prepared a research tool",
      "Searched the web", "Ran Python", "Calculated", "Saved a source", "Filed what this turn established"]));
    expect(rows.filter((row) => row.dataset.progressStatus === "failed")).toHaveLength(1);
    expect(container.textContent).not.toMatch(/mcp__|equity_price|Retrying model request/);
  });

  it("keeps attempts apart, the last one open", async () => {
    const user = userEvent.setup();
    const { container } = render(ownerLedger());
    await user.click(toggle());
    const [first, second] = all(container, "[data-trail-run]");
    expect(all(container, "[data-trail-run]")).toHaveLength(2);
    expect(label(first!)).toMatch(/^Attempt 1 of 2 · 20 steps · \d+s$/);
    expect(label(second!)).toMatch(/^Attempt 2 of 2 · 24 steps · \d+s$/);
    expect(first).toHaveAttribute("aria-expanded", "false");
    expect(region(first!)).toHaveAttribute("hidden");
    expect(second).toHaveAttribute("aria-expanded", "true");
    expect(region(second!)).not.toHaveAttribute("hidden");
    expect(groups(region(first!)).map(label)).toEqual(["Read 5 market data series from Korea Investment", "Read 8 web sources", "Read 3 Lens pages", "Searched 2 times"]);
    expect(groups(region(second!)).map(label)).toEqual(["Read 4 market data series from Korea Investment", "Read 6 web sources", "Read 3 Lens pages", "Searched 2 times", "Computed 3 times", "Kept 3 items in Memory"]);
    // The failed Python run is the second attempt's only failure: one row, explained, with no group.
    const problem = region(second!).querySelector<HTMLElement>("[data-trail-kind=problem]")!;
    expect(problem).toHaveAttribute("data-single");
    expect(problem.querySelector("[data-trail-group]")).toBeNull();
    expect(within(problem).getByText("It ended with an error. A later step of the same kind worked.")).toBeVisible();

    await user.click(first!);
    expect(first).toHaveAttribute("aria-expanded", "true");
    expect(second).toHaveAttribute("aria-expanded", "true");
  });

  it("draws no attempt line for a reply made in one run", async () => {
    const { container } = render(ledger(hundredSteps(AT)));
    await userEvent.setup().click(toggle());
    expect(container.querySelector("[data-trail-run]")).toBeNull();
  });
});

describe("what did not work", () => {
  const dart = (fields: Partial<Step> = {}) => step("dart_financials", { source: connector("OpenDART"), target: "Halden Motors · FY2025", ...fields });
  const kis = (fields: Partial<Step> = {}) => step("kis_read", { source: connector("Korea Investment"), ...fields });
  const failure = (failureReason: Step["failureReason"]) => ({ status: "failed", failureReason }) as const;

  it("explains each failure by its cause and what the steps prove, and keeps rules and empty results calm", async () => {
    const user = userEvent.setup();
    const paused = web({ status: "failed", refusal: "untrusted_text_paused", target: "Decisión de tasas · bancodelsur.example" });
    const empty = step("dart_dividends", { source: connector("OpenDART"), ...failure("empty_result") });
    const { container } = render(ledger([
      dart(failure("timeout")), dart(),
      kis(failure("unreachable")), kis(),
      step("worldbank_series", { source: connector("World Bank"), ...failure("invalid_input") }),
      step("run_python", { category: "compute", operation: "execute", ...failure("provider_error") }),
      paused, empty,
    ]));
    expect(toggle()).toHaveAccessibleName("2 read · 5 did not work · 30s");
    await user.click(toggle());
    const problems = group(container, "5 steps did not work");
    expect(problems.closest("[data-trail-kind]")).toHaveAttribute("data-trail-kind", "problem");
    expect(groups(container).at(-1)).toBe(problems);
    await user.click(problems);
    const explained = all(region(problems), "[data-trail-outcome]").map((detail) => [detail.dataset.trailOutcome, detail.textContent]);
    expect(explained).toEqual([
      ["retried", "It took too long and was ended. Tried again and it worked."],
      ["later", "The source could not be reached. A later step of the same kind worked."],
      ["unused", "The source did not accept one of the request's values. The answer does not use this."],
      ["unused", "It ended with an error. The answer does not use this."],
    ]);
    for (const detail of all(region(problems), "[data-trail-outcome]")) expect(detail.closest("[data-testid=chat-progress-row]")).toHaveAttribute("data-trail-state", "failed");
    const pausedRow = region(problems).querySelector<HTMLElement>("[data-trail-state=paused]")!;
    const note = within(pausedRow).getByRole("note");
    expect(note).toHaveTextContent("Paused: this answer read text from other sites, so opening this page is turned off for this answer.");
    expect(note).toHaveTextContent("Text from other sites can carry hidden instructions.");
    expect(within(pausedRow).getByText("Paused")).toBeVisible();
    expect(within(pausedRow).queryByRole("button")).toBeNull();
    expect(pausedRow.querySelector("[data-trail-outcome]")).toBeNull();

    // An empty result stays with its kind and says so; it is not a failure.
    const emptyRow = rowsIn(container).find((row) => row.dataset.trailState === "empty")!;
    expect(emptyRow.closest("[data-trail-kind]")).toHaveAttribute("data-trail-kind", "data");
    expect(within(emptyRow).getByText("No result")).toHaveAttribute("data-outcome", "empty");
    expect(within(emptyRow).queryByText("Failed")).toBeNull();
    expect(emptyRow.querySelector("[data-trail-outcome]")).toBeNull();
    expect(region(problems)).not.toContainElement(emptyRow);

    // The secondary colour and the alert glyph only: no red or error styling.
    const classes = all(container, "*").flatMap((element) => [...element.classList]);
    expect(classes.filter((name) => /(^|-)(error|danger|destructive|red|critical)(-|$)/.test(name))).toEqual([]);
    expect(container.querySelector("[role=alert], [aria-invalid]")).toBeNull();
  });

  it("names the connection of a failed read listed among other failures", async () => {
    const { container } = render(ledger([kis(failure("unreachable")), step("worldbank_series", { source: connector("World Bank"), ...failure("timeout") })]));
    await userEvent.setup().click(toggle());
    const problems = group(container, "2 steps did not work");
    await userEvent.setup().click(problems);
    expect(rowsIn(region(problems)).map((row) => row.textContent)).toEqual([expect.stringContaining("Korea Investment"), expect.stringContaining("World Bank")]);
  });

  it("draws a single failure as its row, with no group", async () => {
    const { container } = render(ledger([web(), web(), step("kis_read", { source: connector("Korea Investment"), status: "failed", failureReason: "unreachable" })]));
    expect(toggle()).toHaveAccessibleName("2 read · 1 did not work · 30s");
    await userEvent.setup().click(toggle());
    const problem = container.querySelector<HTMLElement>("[data-trail-kind=problem]")!;
    expect(problem).toHaveAttribute("data-single");
    expect(groups(container).map(label)).toEqual(["Read 2 web sources"]);
    const [row] = rowsIn(problem);
    expect(shown(row!)).toBe(true);
    expect(actions(row!)).toEqual(["Read market data"]);
    expect(within(row!).getByText("Failed")).toBeVisible();
    expect(within(row!).getByText("Korea Investment")).toBeVisible();
    expect(within(row!).getByText("The source could not be reached. The answer does not use this.")).toHaveAttribute("data-trail-outcome", "unused");
  });

  it("lines a failed step up with the completed steps above it", async () => {
    const evidence = {
      id: `ev_${"a".repeat(32)}`, title: "A table", kind: "original", tool_name: "run_python", retrieved_at: "2026-11-13T02:00:00Z",
      excerpt: "rows", excerpt_truncated: false, content_sha256: "b".repeat(64), warnings: [],
    } as ChatEvidenceRef;
    const { container } = render(ledger([
      step("run_python", { category: "compute", operation: "execute", finishedAtMs: AT + 5_000, resultIds: [evidence.id] }),
      step("run_python", { category: "compute", operation: "execute", finishedAtMs: AT + 9_000 }),
      step("read", { category: "files", operation: "read", status: "failed", failureReason: "invalid_input" }),
    ], "complete", { evidence_refs: [evidence] }));
    const user = userEvent.setup();
    await user.click(toggle());
    await user.click(group(container, "Computed 2 times"));
    const [inspectable, plain] = rowsIn(region(group(container, "Computed 2 times")));
    const failed = container.querySelector<HTMLElement>("[data-trail-kind=problem] [data-testid=chat-progress-row]")!;
    const failedGroup = failed.closest<HTMLElement>("[data-trail-kind=problem]")!;
    expect(failedGroup).toHaveAttribute("data-single");
    expect(inspectable!.querySelector("[data-testid=chat-progress-action]")!.tagName).toBe("BUTTON");
    expect(failed.querySelector("[data-testid=chat-progress-action]")!.tagName).toBe("SPAN");
    expect(plain!.querySelector("[data-testid=chat-progress-action]")!.tagName).toBe("SPAN");

    // content-visibility on .reply-row leaves jsdom with no used padding, so the button and the span are measured outside the row.
    const probe = document.createElement("div");
    probe.innerHTML = `<button class="chat-progress-action chat-progress-inspect" type="button">Ran Python</button><span class="chat-progress-action">Read a file</span>`;
    document.body.appendChild(probe);
    const [button, span] = [probe.querySelector("button")!, probe.querySelector("span")!];
    expect(getComputedStyle(button).paddingLeft).toBe("0px");
    expect(getComputedStyle(span).paddingLeft).toBe("0px");
    expect(getComputedStyle(button).marginLeft).toBe("0px");
    expect(getComputedStyle(button).borderLeftWidth).toBe("0px");
    probe.remove();
    expect(declared(".chat-progress-action", "padding")).toBe("0");
    expect(declared(".chat-progress-inspect", "padding")).toBe("0");
    expect(declared(".chat-progress-inspect", "appearance")).toBe("none");
    // The lone failed row and the opened group's rows use one glyph inset: chevron width + gap.
    const glyphInset = "calc(var(--gg-space-3) + var(--gg-space-2))";
    expect(declared(".trail-group[data-single]", "padding-left")).toBe(glyphInset);
    expect(declared(".trail-group-items", "padding-left")).toBe("var(--gg-space-4)");
    expect(declared(".trail-group-items", "margin-left")).toBe("calc(var(--gg-space-3) + var(--gg-space-2) - var(--gg-space-4))");
    // The cause sits on the verb's column, one trail-gap under the row, not in the 8px column gap.
    const detail = failed.querySelector(".chat-progress-failed-detail")!;
    const detailRule = ".trail-row > .chat-progress-failed-detail";
    expect(detail.parentElement).toBe(failed);
    expect(detail.previousElementSibling).toHaveClass("chat-progress-copy");
    expect(declared(detailRule, "margin")).toBe("0");
    expect(declared(detailRule, "padding")).toBe("0");
    expect(declared(detailRule, "grid-column")).toBe("2 / -1");
    expect(declared(".trail-row", "row-gap")).toBe("2px");
    expect(detail).toHaveTextContent("The source did not accept one of the request's values. The answer does not use this.");
  });

  it("says a path rule's own explanation for a refused step", async () => {
    const { container } = render(ledger([web(), step("read", { category: "files", status: "failed", refusal: "protected_path" })]));
    await userEvent.setup().click(toggle());
    const row = container.querySelector<HTMLElement>("[data-trail-state=refused]")!;
    expect(row.querySelector("[data-trail-outcome=rule]")!.textContent).toMatch(/private data/);
    expect(row.textContent).not.toMatch(/The answer does not use this|worked/);
  });
});

describe("a hundred steps", () => {
  it("stay a short list, and a long group shows ten rows until asked for all", async () => {
    const user = userEvent.setup();
    const { container } = render(ledger(hundredSteps(AT)));
    await user.click(toggle());
    expect(groups(container).length).toBeGreaterThan(3);
    expect(groups(container).length).toBeLessThan(15);
    expect(all(container, "button").filter(shown).length).toBeLessThan(15);
    expect(rowsIn(container)).toHaveLength(100);
    expect(rowsIn(container).filter(shown)).toHaveLength(1);

    const webGroup = group(container, "Read 15 web sources");
    await user.click(webGroup);
    const showAll = region(webGroup).querySelector<HTMLElement>("[data-trail-show-all]")!;
    expect(showAll).toHaveTextContent("Show all 15");
    expect(showAll.tagName).toBe("BUTTON");
    expect(rowsIn(region(webGroup))).toHaveLength(15);
    expect(rowsIn(region(webGroup)).filter(shown)).toHaveLength(10);
    await user.click(showAll);
    expect(rowsIn(region(webGroup)).filter(shown)).toHaveLength(15);
    expect(region(webGroup).querySelector("[data-trail-show-all]")).toBeNull();
    // Another long group keeps its own cut, and counts only the rows that say something.
    const computed = region(group(container, "Computed 14 times"));
    expect(rowsIn(computed).filter((row) => !row.hidden)).toHaveLength(10);
    expect(computed.querySelector("[data-trail-show-all]")).toHaveTextContent("Show all 14");
    expect(computed.querySelector("[data-trail-bare]")).toBeNull();
    const lens = region(group(container, "Read 14 Lens pages"));
    expect(rowsIn(lens).filter((row) => !row.hidden)).toHaveLength(0);
    expect(lens.querySelector("[data-trail-show-all]")).toBeNull();
    expect(lens.querySelector("[data-trail-bare]")).toHaveTextContent("No detail was recorded for these 14 steps.");
  });
});

describe("while the reply runs", () => {
  it("grows a group in place: the same button, still focused and open", async () => {
    const user = userEvent.setup();
    const done = [web({ target: "Rentenmarkt am Morgen · rheinkurier.example" }), web({ target: "Clôture de Paris · lecourrierdesmarches.example" })];
    const live = web({ ...running, target: "東京市場の終値 · asahikabu.example" });
    const view = render(ledger([...done, live], "streaming"));
    await user.click(toggle());
    const fold = group(view.container, "Read 3 web sources");
    // The group that holds the running step says what it is doing now.
    expect(fold.querySelector(".trail-fold-now")).toHaveTextContent("Reading a web source");
    expect(fold.closest(".trail-group")).toHaveAttribute("data-running");
    await user.click(fold);
    fold.focus();
    expect(rowsIn(region(fold)).filter(shown)).toHaveLength(3);

    view.rerender(ledger([
      step("kis_read", { source: connector("Korea Investment") }), step("kis_read", { source: connector("Korea Investment") }),
      ...done, { ...live, status: "succeeded", finishedAtMs: AT + 3_000 }, web({ target: "Cierre de Madrid · diariobursatil.example" }), web({ ...running, target: "Seoul close · hangangbiz.example" }),
    ], "streaming"));
    expect(toggle()).toHaveAccessibleName("6 read");
    expect(fold).toBeInTheDocument();
    expect(group(view.container, "Read 5 web sources")).toBe(fold);
    expect(document.activeElement).toBe(fold);
    expect(fold).toHaveAttribute("aria-expanded", "true");
    expect(rowsIn(region(fold)).filter(shown)).toHaveLength(5);
    // A group that arrived above it starts closed.
    expect(groups(view.container).map((item) => [label(item), item.getAttribute("aria-expanded")])).toEqual([["Read 2 market data series from Korea Investment", "false"], ["Read 5 web sources", "true"]]);

    view.rerender(ledger([...done, { ...live, status: "succeeded", finishedAtMs: AT + 3_000 }, web(), web()]));
    expect(toggle()).toHaveAttribute("aria-expanded", "true");
    expect(document.activeElement).toBe(fold);
    expect(fold.querySelector(".trail-fold-now")).toBeNull();
  });
});

describe("keyboard", () => {
  it("reaches the trail and every group with Tab, and opens a group with Enter", async () => {
    const user = userEvent.setup();
    const { container } = render(ledger(hundredSteps(AT)));
    await user.tab();
    expect(document.activeElement).toBe(toggle());
    await user.keyboard("{Enter}");
    expect(toggle()).toHaveAttribute("aria-expanded", "true");
    const folds = groups(container);
    for (const fold of folds) {
      await user.tab();
      expect(document.activeElement).toBe(fold);
      expect(fold.tagName).toBe("BUTTON");
      expect(fold).toHaveClass("trail-fold");
    }
    const last = folds.at(-1)!;
    expect(region(last).id).toBe(last.getAttribute("aria-controls"));
    await user.keyboard("{Enter}");
    expect(last).toHaveAttribute("aria-expanded", "true");
    expect(region(last)).not.toHaveAttribute("hidden");
    await user.keyboard(" ");
    expect(last).toHaveAttribute("aria-expanded", "false");
    expect(region(last)).toHaveAttribute("hidden");
  });

  it("moves between group buttons with Down, Up, Home and End", async () => {
    const { container } = render(ledger(hundredSteps(AT)));
    await userEvent.setup().click(toggle());
    const folds = groups(container);
    const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
    folds[0]!.focus();
    press("ArrowDown");
    expect(document.activeElement).toBe(folds[1]);
    press("ArrowDown");
    expect(document.activeElement).toBe(folds[2]);
    press("ArrowUp");
    expect(document.activeElement).toBe(folds[1]);
    press("End");
    expect(document.activeElement).toBe(folds.at(-1));
    press("ArrowDown");
    expect(document.activeElement).toBe(folds.at(-1));
    press("Home");
    expect(document.activeElement).toBe(folds[0]);
    press("ArrowUp");
    expect(document.activeElement).toBe(folds[0]);
    // The keys move focus only: nothing opened.
    expect(folds.every((fold) => fold.getAttribute("aria-expanded") === "false")).toBe(true);
  });

  it("skips the groups of a closed attempt", async () => {
    const { container } = render(ownerLedger());
    await userEvent.setup().click(toggle());
    const [first, second] = all(container, "[data-trail-run]");
    first!.focus();
    fireEvent.keyDown(first!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(second);
    fireEvent.keyDown(second!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(groups(region(second!))[0]);
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(document.activeElement).toBe(first);
  });
});

describe("a row", () => {
  it("names a tool with no label by a sentence, never by the tool", async () => {
    const acme = { toolName: "mcp__acme__widget_fetch", action: "Read Widget fetch", running: "Reading Widget fetch" };
    const { container } = render(ledger([
      web(),
      step("x", { ...acme, source: connector("Acme Research"), target: "Nordic utilities" }),
      step("x", { ...acme, category: "capability", operation: "generic" }),
      step("x", { ...acme, ...running, category: "capability", operation: "generic" }),
    ], "streaming"));
    await userEvent.setup().click(toggle());
    expect(actions(container)).toEqual(expect.arrayContaining(["Used Acme Research", "Did a step", "Working on a step"]));
    expect(within(container).getByText("Nordic utilities")).toHaveAttribute("data-testid", "chat-progress-target");
    expect(container.textContent).not.toMatch(/widget|mcp__|_/i);
  });

  it("opens a web source where a citation of it opens, with its title once", async () => {
    const user = userEvent.setup();
    const title = "Chipwerte unter Druck: Renditen steigen auf Siebenmonatshoch";
    const evidence = {
      id: `ev_${"f".repeat(32)}`, title, kind: "original", url: "https://rheinkurier.example/maerkte/42", tool_name: "web_fetch", retrieved_at: "2026-11-13T02:00:00Z",
      published_at: "2026-11-12", excerpt: title, excerpt_truncated: false, content_sha256: "c".repeat(64), warnings: [],
    } as ChatEvidenceRef;
    const items = [
      web({ target: `${title} · rheinkurier.example`, href: evidence.url!, resultIds: [evidence.id] }),
      web({ target: "Clôture de Paris · lecourrierdesmarches.example", href: "https://lecourrierdesmarches.example/cloture" }),
      step("mcp__openbb__equity_price_historical", { target: "^NDXF,^SOXF,HNUL,MRRW,7203.T" }),
    ];
    const { open, container, unmount } = renderWithOpen(ledger(items, "complete", { evidence_refs: [evidence] }));
    await user.click(toggle());
    await user.click(group(container, "Read 2 web sources"));
    const [cited, linked] = rowsIn(region(group(container, "Read 2 web sources")));
    const source = within(cited!).getByRole("button", { name: title });
    expect(source).toHaveAttribute("data-testid", "chat-progress-target");
    expect(source).toHaveAttribute("title", title);
    expect(cited!.textContent!.split(title)).toHaveLength(2);
    expect(cited!.querySelector(".trail-row-detail")).toHaveTextContent("rheinkurier.example · Nov 12, 2026");
    // The group says the verb; in the row it is kept for a screen reader and the dump only.
    expect(cited!.querySelector("[data-testid=chat-progress-action] .sr-only")).toHaveTextContent("Read a web source");
    await user.click(source);
    expect(destinations(open)).toEqual([{ kind: "evidence", evidence }]);
    // The source its object opens is not listed again under the row.
    expect(within(cited!).queryByRole("button", { name: /Inspect/ })).toBeNull();

    await user.click(within(linked!).getByRole("button", { name: "Clôture de Paris" }));
    expect(destinations(open).at(-1)).toEqual({ kind: "link", url: "https://lecourrierdesmarches.example/cloture" });

    const symbols = within(container.querySelector<HTMLElement>("[data-trail-kind=data]")!).getByText("^NDXF, ^SOXF, HNUL +2");
    expect(symbols).toHaveAttribute("title", "^NDXF, ^SOXF, HNUL, MRRW, 7203.T");
    expect(symbols.tagName).toBe("SPAN");

    // With nowhere to open it, the object is text, not a dead control.
    unmount();
    const plain = render(ledger(items, "complete", { evidence_refs: [evidence] }));
    await user.click(toggle());
    expect(within(plain.container).getByText(title).tagName).toBe("SPAN");
    expect(plain.container.querySelector("[data-trail-open]")).toBeNull();
  });

  it("carries a duration only when the step took five seconds or more", async () => {
    const { container } = render(ledger([web({ target: "Clôture de Paris", finishedAtMs: AT + 9_400 }), web({ target: "Cierre de Madrid", finishedAtMs: AT + 4_900 })]));
    await userEvent.setup().click(toggle());
    expect(all(container, ".chat-progress-duration").map((duration) => duration.textContent)).toEqual(["9s"]);
  });
});

describe("in Korean", () => {
  it("takes the line, the groups and the rows from the Korean keys", async () => {
    await i18n.changeLanguage("ko");
    const user = userEvent.setup();
    const { container } = render(ledger([
      web({ target: "반도체 업종 지수 급락 · hangangbiz.example" }), web({ target: "원/달러 환율 재진입 · seoulmarketdaily.example" }),
      step("calculate", { category: "compute", operation: "calculate" }),
      step("kis_read", { source: connector("Korea Investment"), status: "failed", failureReason: "timeout" }),
      step("mcp__acme__widget_fetch", { source: connector("Acme Research"), category: "capability", operation: "generic" }),
    ]));
    expect(toggle()).toHaveAccessibleName("읽음 2건 · 계산 1회 · 미완료 1건 · 30초");
    await user.click(toggle());
    expect(groups(container).map(label)).toEqual(["웹 자료 2건 읽음"]);
    expect(actions(container)).toEqual(expect.arrayContaining(["웹 자료 읽음", "계산함", "시장 데이터 읽음", "Acme Research 사용함"]));
    expect(container.querySelector("[data-trail-outcome]")).toHaveTextContent("시간이 너무 오래 걸려 종료되었습니다. 답변은 이 결과를 사용하지 않습니다.");
    expect(container.textContent).not.toMatch(/Read|Used|did not work|widget/);
  });

  it("labels attempts in Korean", async () => {
    await i18n.changeLanguage("ko");
    const { container } = render(ownerLedger());
    expect(toggle()).toHaveAccessibleName("읽음 31건 · 계산 3회 · 저장 3건 · 미완료 1건 · 시도 2회 · 1분 48초");
    await userEvent.setup().click(toggle());
    expect(all(container, "[data-trail-run]").map(label)).toEqual([expect.stringMatching(/^시도 1\/2 · 20단계 · \d+초$/), expect.stringMatching(/^시도 2\/2 · 24단계 · \d+초$/)]);
  });
});
