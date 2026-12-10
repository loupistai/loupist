import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import type { ChatArtifactRef, ChatMessage } from "../../types";
import { renderWithOpen, destinations } from "../../test/open";
import { TooltipProvider } from "../ui/tooltip";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { ChatMessageCard } from "./ChatMessageCard";
import { DeepResearchAfter, DeepResearchChip, DeepResearchHeader, DeepResearchMenuItem } from "./DeepResearchControls";
import {
  deepAfter, deepPlanPath, deepResearchAvailability, deepResearchChip, deepResearchMentionSpans, deepResearchMinutes, deepResearchOrigin, deepResearchRequest, keepLearningRequest, parseDeepReply, researchQuestion, selectsDeepResearch, withoutDeepResearchMentions,
  type DeepOutcome, type DeepReply, type DeepResearchMinutes,
} from "./deepResearch";
import { composeSubmission } from "../../chat/composerChips";
import { removeTextSpans, type ComposerInlineReference } from "../../chat/composerInlineReferences";
import { explicitSkillMentionSpans, rustTrim } from "../../chat/composerMentions";

const user = () => userEvent.setup({ skipHover: true });
const MINUTE = 60_000;
// Fictional research from several markets: a Nordic shipper, an Andean retailer, a Korean battery maker.
const PLAN = "outputs/nordlys-shipping-margins/plan.md";
const report: ChatArtifactRef = { artifact_id: "artifact-andes-retail", revision: 2, kind: "markdown", title: "Mercado Andino: store economics", digest: "d1" };

function openMenu(item: React.ReactNode) {
  return render(<DropdownMenu open><DropdownMenuTrigger>+</DropdownMenuTrigger><DropdownMenuContent>{item}</DropdownMenuContent></DropdownMenu>);
}

describe("the + menu item", () => {
  it("selects deep research for the next message when an AI account is connected", async () => {
    const onSelect = vi.fn();
    openMenu(<DeepResearchMenuItem availability={deepResearchAvailability({ accountConnected: true })} onSelect={onSelect} />);
    const item = screen.getByRole("menuitem", { name: /Deep research/u });
    expect(item).not.toHaveAttribute("aria-disabled");
    await user().click(item);
    expect(onSelect).toHaveBeenCalledOnce();
  });

  it("stays in the menu, disabled, with the reason as visible text without an AI account", async () => {
    const onSelect = vi.fn();
    openMenu(<DeepResearchMenuItem availability={deepResearchAvailability({ accountConnected: false })} onSelect={onSelect} />);
    const item = screen.getByRole("menuitem", { name: /Deep research/u });
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(item).toHaveAccessibleDescription("Connect an AI account to use deep research.");
    expect(within(item).getByText("Connect an AI account to use deep research.")).toBeVisible();
    await user().click(item);
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe("the chip", () => {
  function Chip({ initial = 30 as DeepResearchMinutes, onRemove = vi.fn(), onChange = vi.fn() }) {
    return <DeepResearchChip minutes={initial} onMinutesChange={onChange} onRemove={onRemove} />;
  }

  it("reads the time limit and changes it from its menu of 15, 30 and 60 minutes", async () => {
    const onChange = vi.fn();
    render(<Chip onChange={onChange} />);
    const group = screen.getByRole("group", { name: "Deep research" });
    expect(group).toHaveAttribute("data-deep-research-chip");
    const label = screen.getByRole("button", { name: "Deep research · up to 30 min · Time limit" });
    await user().click(label);
    const options = screen.getAllByRole("menuitemradio");
    expect(options.map((option) => option.textContent)).toEqual(["Up to 15 min", "Up to 30 min", "Up to 60 min"]);
    expect(options[1]).toHaveAttribute("aria-checked", "true");
    await user().click(options[2]!);
    expect(onChange).toHaveBeenCalledWith(60);
  });

  it("returns the message to an ordinary reply when removed", async () => {
    const onRemove = vi.fn();
    render(<Chip initial={15} onRemove={onRemove} />);
    const button = screen.getByRole("button", { name: "Deep research · up to 15 min · Time limit" });
    expect(button).toBeVisible();
    expect(button.querySelector(".composer-deep-name")).toHaveTextContent("Deep research");
    expect(button.querySelector(".composer-deep-duration")).toHaveTextContent("· up to 15 min");
    expect(button.querySelector(".composer-deep-duration-short")).toHaveTextContent("15m");
    await user().click(screen.getByRole("button", { name: "Remove deep research" }));
    expect(onRemove).toHaveBeenCalledOnce();
  });
});

describe("the session header while the turn runs", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] }); vi.setSystemTime(new Date("2026-03-02T09:00:00Z")); });
  afterEach(() => { vi.useRealTimers(); });

  it("shows elapsed time against the limit, the activity steps and Stop", async () => {
    const onStop = vi.fn();
    const startedAtMs = Date.now() - (12 * MINUTE + 4_000);
    render(<DeepResearchHeader budget={{ startedAtMs, limitMs: 30 * MINUTE }} onStop={onStop}><p>Reading the 2025 annual report</p></DeepResearchHeader>);
    const header = screen.getByRole("region", { name: "Deep research" });
    expect(within(header).getByRole("timer")).toHaveTextContent("12:04 of 30 min");
    expect(within(header).getByText("Reading the 2025 annual report")).toBeVisible();
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(within(header).getByRole("timer")).toHaveTextContent("13:04 of 30 min");
    within(header).getByRole("button", { name: "Stop" }).click();
    expect(onStop).toHaveBeenCalledOnce();
  });

  it("says it is finishing once the limit has passed, and holds Stop while a stop is pending", () => {
    const { rerender } = render(<DeepResearchHeader budget={{ startedAtMs: Date.now() - 16 * MINUTE, limitMs: 15 * MINUTE }} onStop={vi.fn()} />);
    expect(screen.getByRole("timer")).toHaveTextContent("Time is up · finishing with what it found");
    rerender(<DeepResearchHeader budget={{ startedAtMs: Date.now() - 16 * MINUTE, limitMs: 15 * MINUTE }} stopping waiting onStop={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Stop" })).toBeDisabled();
    expect(screen.getByText("Waiting for your answer")).toBeVisible();
  });

  it("freezes the clock while paused, opens the live plan, and jumps to the waiting card", async () => {
    const pausedAtMs = Date.now() - 3 * MINUTE;
    const startedAtMs = Date.now() - (15 * MINUTE + 4_000);
    const onJumpToWaiting = vi.fn();
    const { open, rerender } = renderWithOpen(
      <DeepResearchHeader
        budget={{ startedAtMs, limitMs: 30 * MINUTE, pausedMs: MINUTE, pausedAtMs }}
        waiting
        planPath={PLAN}
        onJumpToWaiting={onJumpToWaiting}
        onStop={vi.fn()}
      />,
    );
    const header = screen.getByRole("region", { name: "Deep research" });
    expect(header).toHaveAttribute("data-paused", "true");
    // Effective elapsed: (now - 3m) - (now - 15m04s) - 1m = 11:04
    expect(within(header).getByRole("timer")).toHaveTextContent("Paused · 11:04 of 30 min");
    act(() => { vi.advanceTimersByTime(60_000); });
    // Clock stays frozen while paused.
    expect(within(header).getByRole("timer")).toHaveTextContent("Paused · 11:04 of 30 min");

    await user().click(within(header).getByRole("button", { name: "Waiting for your answer" }));
    expect(onJumpToWaiting).toHaveBeenCalledOnce();
    await user().click(within(header).getByRole("button", { name: "Open the plan" }));
    expect(destinations(open)).toEqual([{ kind: "file", path: PLAN }]);

    // After resuming, cumulative 4m paused (1m prior + 3m just ended) stays excluded.
    rerender(
      <DeepResearchHeader
        budget={{ startedAtMs, limitMs: 30 * MINUTE, pausedMs: 4 * MINUTE }}
        onStop={vi.fn()}
      />,
    );
    expect(header).not.toHaveAttribute("data-paused");
    expect(within(header).getByRole("timer")).toHaveTextContent("12:04 of 30 min");
  });
});

describe("after the turn: every outcome", () => {
  const rows: Array<{ outcome: DeepOutcome; status: string; continues: boolean }> = [
    { outcome: "finished", status: "Deep research finished.", continues: false },
    { outcome: "limit", status: "Deep research reached its 30-minute limit.", continues: true },
    { outcome: "stopped", status: "Deep research was stopped.", continues: true },
    { outcome: "failed", status: "Deep research didn't finish.", continues: true },
  ];

  it.each(rows)("$outcome: $status", async ({ outcome, status, continues }) => {
    const onContinue = vi.fn();
    const onKeepLearning = vi.fn();
    const { open } = renderWithOpen(<DeepResearchAfter deep={{ limitMs: 30 * MINUTE, outcome }} report={report} planPath={PLAN}
      onContinue={onContinue} onKeepLearning={onKeepLearning} />);
    const row = screen.getByRole("region", { name: "Deep research" });
    if (outcome === "finished") {
      expect(within(row).queryByText(status)).toBeNull();
    } else {
      expect(within(row).getByText(status)).toBeVisible();
    }
    const continueButton = within(row).queryByRole("button", { name: "Continue up to 30 more minutes" });
    const keepLearning = within(row).queryByRole("button", { name: "Keep learning about this" });
    const reportCard = within(row).queryByText("Mercado Andino: store economics");
    if (continues) {
      expect(keepLearning).toBeVisible();
      expect(reportCard).toBeVisible();
      await user().click(continueButton!);
      expect(onContinue).toHaveBeenCalledWith(30);
    } else {
      expect(continueButton).toBeNull();
      expect(reportCard).toBeVisible();
      await user().click(within(row).getByRole("button", { name: "Open report" }));
      await user().click(keepLearning!);
      expect(onKeepLearning).toHaveBeenCalledOnce();
    }
    await user().click(within(row).getByRole("button", { name: "Open the plan" }));
    expect(destinations(open)).toEqual([...continues ? [] : [{ kind: "artifact", artifact: report, threadId: undefined, pinned: true }], { kind: "file", path: PLAN }]);
  });

  it("offers Continue for the reply's own limit, and keeps it visible with the reason when it cannot go", () => {
    const onContinue = vi.fn();
    render(<DeepResearchAfter deep={{ limitMs: 60 * MINUTE, outcome: "limit" }} continueBlocked="Wait for the current reply to finish." onContinue={onContinue} />);
    const button = screen.getByRole("button", { name: "Continue up to 60 more minutes" });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription("Wait for the current reply to finish.");
  });

  it("renders the plan link as a sm sibling button in the after-turn action row", () => {
    renderWithOpen(<DeepResearchAfter deep={{ limitMs: 30 * MINUTE, outcome: "finished" }} report={report} planPath={PLAN} onKeepLearning={vi.fn()} />);
    const keepLearning = screen.getByRole("button", { name: "Keep learning about this" });
    const openPlan = screen.getByRole("button", { name: "Open the plan" });
    expect(keepLearning.getAttribute("data-size")).toBe("sm");
    expect(openPlan.getAttribute("data-size")).toBe("sm");
    expect(keepLearning.parentElement).toBe(openPlan.parentElement);
    expect(keepLearning.parentElement).toHaveClass("deep-research-after-actions");
  });
});

describe("the reply card", () => {
  const written = (path: string) => ({ id: `write-${path}`, kind: "tool" as const, toolName: "write", category: "files" as const, operation: "write" as const,
    action: "Wrote a file", filePath: path, status: "succeeded" as const, target: null, href: null, startedAtMs: 0, finishedAtMs: 1 });
  const answer = (extra: Partial<ChatMessage> & { deep?: unknown } = {}): ChatMessage => ({
    id: "answer", role: "assistant", status: "complete", content: "Store economics improved in four of five regions.", created_at: "2026-03-02T09:31:00Z",
    artifact_refs: [report], progress: { startedAtMs: 1, finishedAtMs: 2, items: [written("outputs/notes.md"), written(PLAN)] }, ...extra,
  } as ChatMessage);
  const renderCard = (message: ChatMessage, extra: Partial<ComponentProps<typeof ChatMessageCard>> = {}) =>
    renderWithOpen(<TooltipProvider><ChatMessageCard message={message} loupistId="loupist-a" chatId="chat-a" loupistName="Lumi" onReadAttachment={vi.fn()} {...extra} /></TooltipProvider>);

  it("shows nothing of deep research on an ordinary reply", () => {
    renderCard(answer());
    expect(screen.queryByRole("region", { name: "Deep research" })).toBeNull();
    expect(screen.getByRole("button", { name: "Open document Mercado Andino: store economics" })).toBeVisible();
  });

  it("leads a finished reply's row with its report and hands Keep learning the report's title", async () => {
    const onDeepKeepLearning = vi.fn();
    renderCard(answer({ artifact_refs: [report, {...report, artifact_id: "appendix", title: "Appendix"}], deep: { limitMs: 30 * MINUTE, outcome: "limit", primaryReportRef: report } }), { onDeepKeepLearning, onDeepContinue: vi.fn() });
    const row = screen.getByRole("region", { name: "Deep research" });
    expect(within(row).getByText("Mercado Andino: store economics")).toBeVisible();
    // The report is the row's card, not a second card in the outputs row.
    expect(screen.queryByRole("button", { name: "Open document Mercado Andino: store economics" })).toBeNull();
    expect(within(row).getByRole("button", { name: /Continue/u })).toBeVisible();
    await user().click(within(row).getByRole("button", { name: "Keep learning about this" }));
    expect(onDeepKeepLearning).toHaveBeenCalledWith("Mercado Andino: store economics");
  });

  it("offers Continue on a reply that reached its limit", async () => {
    const onDeepContinue = vi.fn();
    renderCard(answer({ status: "aborted", deep: { limitMs: 15 * MINUTE, outcome: "limit" } }), { onDeepContinue });
    await user().click(screen.getByRole("button", { name: "Continue up to 15 more minutes" }));
    expect(onDeepContinue).toHaveBeenCalledWith(15);
  });

  it("waits for the reply to end before offering anything", () => {
    renderCard(answer({ status: "streaming", deep: { limitMs: 30 * MINUTE, outcome: "finished" } }), { onDeepKeepLearning: vi.fn() });
    expect(screen.queryByRole("region", { name: "Deep research" })).toBeNull();
  });
});

describe("decisions", () => {
  it("reads a stored deep object only when it has a positive limit and a known outcome", () => {
    expect(parseDeepReply({ limitMs: 1_800_000, outcome: "stopped" })).toEqual<DeepReply>({ limitMs: 1_800_000, outcome: "stopped" });
    for (const bad of [undefined, null, "finished", { limitMs: 0, outcome: "finished" }, { limitMs: Number.NaN, outcome: "limit" }, { limitMs: 60_000, outcome: "cancelled" }, { outcome: "finished" }]) {
      expect(parseDeepReply(bad)).toBeUndefined();
    }
  });

  it("continues every outcome but finished, for the same number of minutes", () => {
    expect(deepAfter({ limitMs: 30 * MINUTE, outcome: "finished" })).toEqual({ outcome: "finished", continueMinutes: null, finished: true });
    for (const outcome of ["limit", "stopped", "failed"] as const) {
      expect(deepAfter({ limitMs: 60 * MINUTE, outcome })).toEqual({ outcome, continueMinutes: 60, finished: false });
    }
  });

  it("uses the stored minutes only when they are one of the chip's limits", () => {
    expect([15, 30, 60, undefined, null, 45, "60", 0].map(deepResearchMinutes)).toEqual([15, 30, 60, 30, 30, 30, 30, 30]);
  });

  it("finds the plan among the files the reply wrote, enforcing exact 3-part root-relative non-dot paths", () => {
    expect(deepPlanPath(["outputs/summary.md", "outputs/kr-cells/plan.md"])).toBe("outputs/kr-cells/plan.md");
    expect(deepPlanPath(["/Users/ana/Research/outputs/andes/plan.md", "archive/outputs/andes/plan.md", "outputs/.retired/plan.md"])).toBeUndefined();
    expect(deepPlanPath(["outputs/plan.md", "outputs/a/b/plan.md", "notes/andes/plan.md"])).toBeUndefined();
  });

  it("asks Bot with the lead, the question it researched and the report, and lists subjects and open questions once each", () => {
    expect(keepLearningRequest({
      subjects: ["Nordlys Shipping ASA", "  Mercado  Andino ", "Mercado Andino", "한빛배터리"],
      openQuestions: ["Does the 2026 charter book hold at current rates?", ""],
      question: "How exposed is Nordlys to spot charter rates?", reportTitle: " Nordlys:  charter exposure ",
    })).toBe([
      "Propose a learning program that keeps this deep research current: follow what is new on the question it researched, and tell me when something changes the report's conclusion.",
      "", "The question I asked:", "How exposed is Nordlys to spot charter rates?",
      "", "The report it ended with: Nordlys: charter exposure",
      "", "Subjects to follow:", "- Nordlys Shipping ASA", "- Mercado Andino", "- 한빛배터리",
      "", "Questions it left open:", "- Does the 2026 charter book hold at current rates?",
    ].join("\n"));
    expect(keepLearningRequest({ subjects: [], openQuestions: [] })).toBe("Propose a learning program that keeps this deep research current: follow what is new on the question it researched, and tell me when something changes the report's conclusion.");
  });

  it("quotes the question that started the research, across Continues, without the Skill's mention and cut at 600 characters", () => {
    const msg = (role: "user" | "assistant", content: string, deep?: DeepReply) => ({ role, content, ...(deep ? { deep } : {}) });
    const thread = [
      msg("user", "Earlier question"), msg("assistant", "Earlier answer."),
      msg("user", "$deep-research ¿Qué margen tiene Mercado Andino frente a sus pares?"),
      msg("assistant", "Partial.", { limitMs: 15 * MINUTE, outcome: "limit" }),
      msg("user", "$deep-research Continue this deep research from its plan file: keep the finished steps, go on from the first unfinished one, and read again what the report will cite."),
      msg("assistant", "Stopped.", { limitMs: 15 * MINUTE, outcome: "stopped" }),
      msg("user", "$deep-research Continue this deep research from its plan file: keep the finished steps, go on from the first unfinished one, and read again what the report will cite."),
      msg("assistant", "Done.", { limitMs: 15 * MINUTE, outcome: "finished" }),
    ];
    const continued = thread.map((m, i) => ({ ...m, id: String(i), continued_from: i === 4 || i === 6 ? String(i - 1) : undefined }));
    expect(deepResearchOrigin("thread", continued, 7, report)).toEqual({source_thread_id: "thread", origin_user_message_id: "2", report_artifact_ref: report});
    // A finished research before it is another research: its question is not this one's.
    expect(deepResearchOrigin("thread", [msg("user", "A"), msg("assistant", "x", { limitMs: MINUTE, outcome: "stopped" }), { ...msg("user", "B"), id: "b" }, msg("assistant", "y")], 3, report)?.origin_user_message_id).toBe("b");
    const long = "가".repeat(700);
    const cut = researchQuestion(long);
    expect([...cut]).toHaveLength(600);
    expect(cut.endsWith("…")).toBe(true);
    expect(researchQuestion("$deep-research")).toBe("");
  });

  it("aligns explicit mention detection, serialization and removal with Rust skill_mentions.rs", () => {
    // Comma-terminated and $skill: prefixed mentions are admitted by the host.
    expect(deepResearchMentionSpans("$deep-research, compare filings")).toEqual([{ start: 0, end: 14 }]);
    expect(selectsDeepResearch("$deep-research, compare filings")).toBe(true);
    expect(deepResearchRequest("$deep-research, compare filings", 30)).toEqual({ minutes: 30 });
    expect(composeSubmission("$deep-research, compare filings", [deepResearchChip(60)])).toBe("$deep-research, compare filings");
    expect(deepResearchMentionSpans("Use $skill:deep-research.")).toEqual([{ start: 4, end: 24 }]);

    // Blockquotes, indented/fenced/inline code, quotes, escapes and links are skipped.
    const nonMentions = [
      "> $deep-research",
      "   > $deep-research",
      "    $deep-research",
      "\t$deep-research",
      "Use `$deep-research` as an example",
      "```text\n$deep-research\n```",
      "~~~\n$deep-research\n~~~",
      'Explain "$deep-research" and ‘$deep-research’',
      "Escaped \\$deep-research stays text",
      "[$deep-research](https://example.test/$deep-research)",
      "Explain $deep-researcher",
      "$deep-research한국",
    ];
    for (const sample of nonMentions) {
      expect(selectsDeepResearch(sample), sample).toBe(false);
      expect(deepResearchRequest(sample, 30), sample).toBeUndefined();
    }

    // Explicit chip beside $deep-researcher or blockquote must NOT suppress the $deep-research prefix.
    const prefixed = composeSubmission("Explain $deep-researcher", [deepResearchChip(30)]);
    expect(prefixed).toBe("$deep-research\n\nExplain $deep-researcher");
    expect(explicitSkillMentionSpans(prefixed).map((s) => s.name)).toEqual(["deep-research", "deep-researcher"]);
    expect(deepResearchRequest(prefixed, 30)).toEqual({ minutes: 30 });
    expect(composeSubmission("> $deep-research", [deepResearchChip(15)])).toBe("$deep-research\n\n> $deep-research");

    // Protected inline reference containing $deep-research neither triggers ON nor breaks serialization.
    const refText = "⟦$deep-research report⟧";
    const refPrompt = `Compare ${refText}`;
    const ref: ComposerInlineReference = { key: "pin:source:1", kind: "source", text: refText, start: 8, end: 8 + refText.length };
    expect(selectsDeepResearch(refPrompt, [ref])).toBe(false);
    expect(withoutDeepResearchMentions(refPrompt, [ref])).toBe(refPrompt);
    const plainPayload = composeSubmission(refPrompt, [], [ref]);
    expect(plainPayload).toBe("Compare “$deep-research report”");
    expect(selectsDeepResearch(plainPayload)).toBe(false);
    const deepPayload = composeSubmission(refPrompt, [deepResearchChip(60)], [ref]);
    expect(deepPayload).toBe("$deep-research\n\nCompare “$deep-research report”");
    expect(selectsDeepResearch(deepPayload)).toBe(true);

    // First-line indented code examples stay literal across trim normalization (JS and Rust setup.rs:401).
    for (const indented of ["    $deep-research compare", "\t$deep-research compare"]) {
      expect(selectsDeepResearch(indented), indented).toBe(false);
      const serialized = composeSubmission(indented);
      expect(selectsDeepResearch(serialized), serialized).toBe(false);
      expect(selectsDeepResearch(serialized.trim()), serialized).toBe(false);
      expect(deepResearchRequest(serialized, 30), serialized).toBeUndefined();
      const withChip = composeSubmission(indented, [deepResearchChip(60)]);
      expect(selectsDeepResearch(withChip), withChip).toBe(true);
      expect(withChip.startsWith("$deep-research\n\n```")).toBe(true);
    }
    const laterIndented = composeSubmission("Example:\n    $deep-research compare");
    expect(laterIndented).toBe("Example:\n    $deep-research compare");
    expect(selectsDeepResearch(laterIndented)).toBe(false);

    // Protected inline file names, curly-quoted selections and titles with unmatched quotes preserve intent.
    const fileChip = { key: "file:notes", kind: "file" as const, id: "notes $deep-research FY.md", label: "notes $deep-research FY.md" };
    const filePrompt = "Check @notes $deep-research FY.md";
    const fileRef: ComposerInlineReference = { key: `chip:${fileChip.key}`, kind: "file", text: "@notes $deep-research FY.md", start: 6, end: filePrompt.length };
    const filePayload = composeSubmission(filePrompt, [fileChip], [fileRef]);
    expect(filePayload).toBe("Check `notes $deep-research FY.md`");
    expect(selectsDeepResearch(filePayload)).toBe(false);

    const quoteChipObj = { key: "quote:s1", kind: "quote" as const, id: "s1", label: "quote", text: "He said “steady” before $deep-research choice" };
    const quoteText = `“${quoteChipObj.text}”`;
    const quotePrompt = `Explain ${quoteText}`;
    const quoteRef: ComposerInlineReference = { key: `chip:${quoteChipObj.key}`, kind: "quote", text: quoteText, start: 8, end: quotePrompt.length };
    const quotePayload = composeSubmission(quotePrompt, [quoteChipObj], [quoteRef]);
    expect(selectsDeepResearch(quotePayload)).toBe(false);
    expect(selectsDeepResearch(`${quotePayload} $deep-research now`)).toBe(true);
    // Legacy tray-only quote chip and source_span pin selection stay ordinary too.
    const trayQuotePayload = composeSubmission("Explain", [{ key: "quote:s:prior", kind: "quote", id: "s", label: "“prior $deep-research choice”", text: "prior $deep-research choice" }]);
    expect(trayQuotePayload).toBe("> prior $deep-research choice\n\nExplain");
    expect(selectsDeepResearch(trayQuotePayload)).toBe(false);
    const spanQuoteRef: ComposerInlineReference = { key: "pin:source:span-1", kind: "source_span", text: quoteText, start: 8, end: quotePrompt.length };
    const spanQuotePayload = composeSubmission(quotePrompt, [], [spanQuoteRef]);
    expect(selectsDeepResearch(spanQuotePayload)).toBe(false);
    expect(selectsDeepResearch(`${spanQuotePayload} $deep-research now`)).toBe(true);

    const titleText = '⟦Forecast 12"⟧';
    const titlePrompt = `${titleText} $deep-research compare`;
    const titleRef: ComposerInlineReference = { key: "pin:source:forecast", kind: "source", text: titleText, start: 0, end: titleText.length };
    expect(selectsDeepResearch(titlePrompt, [titleRef])).toBe(true);
    const titlePayload = composeSubmission(titlePrompt, [], [titleRef]);
    expect(titlePayload).toBe('“Forecast 12"” $deep-research compare');
    expect(selectsDeepResearch(titlePayload)).toBe(true);

    // Rust Unicode White_Space and Alphabetic|Number boundaries.
    expect(selectsDeepResearch("x\u0085$deep-research compare")).toBe(true);
    expect(selectsDeepResearch("x\uFEFF$deep-research compare")).toBe(false);
    expect(selectsDeepResearch("$deep-research\u05B0")).toBe(false);

    // Leading Unicode whitespace normalization matches Rust trim() (U+FEFF preserved; U+0085 + indented code fenced).
    const bomPrompt = "\uFEFF$deep-research compare";
    expect(selectsDeepResearch(bomPrompt)).toBe(false);
    const bomPayload = composeSubmission(bomPrompt);
    expect(bomPayload).toBe(bomPrompt);
    expect(selectsDeepResearch(bomPayload)).toBe(false);
    expect(selectsDeepResearch(rustTrim(bomPayload))).toBe(false);

    const nelIndentedPrompt = "\u0085\n    $deep-research compare";
    expect(selectsDeepResearch(nelIndentedPrompt)).toBe(false);
    const nelIndentedPayload = composeSubmission(nelIndentedPrompt);
    expect(nelIndentedPayload).toBe("```\n$deep-research compare\n```");
    expect(selectsDeepResearch(nelIndentedPayload)).toBe(false);
    expect(selectsDeepResearch(rustTrim(nelIndentedPayload))).toBe(false);

    // Protected inline references inside editable inline-code or curly-quoted Markdown never prematurely close surrounding spans.
    const inlineCodePrompt = "Explain `the file @notes $deep-research FY.md`";
    const inlineCodeStart = inlineCodePrompt.indexOf("@notes $deep-research FY.md");
    const inlineCodeRef: ComposerInlineReference = {
      key: `chip:${fileChip.key}`, kind: "file", text: "@notes $deep-research FY.md",
      start: inlineCodeStart, end: inlineCodeStart + "@notes $deep-research FY.md".length,
    };
    expect(selectsDeepResearch(inlineCodePrompt, [inlineCodeRef])).toBe(false);
    const inlineCodePayload = composeSubmission(inlineCodePrompt, [fileChip], [inlineCodeRef]);
    expect(inlineCodePayload).toBe("Explain `the file notes $deep-research FY.md`");
    expect(selectsDeepResearch(inlineCodePayload)).toBe(false);

    const quotedTitlePrompt = 'Please explain “Use ⟦Forecast 12"⟧ $deep-research example”';
    const quotedTitleStart = quotedTitlePrompt.indexOf(titleText);
    const quotedTitleRef: ComposerInlineReference = {
      key: "pin:source:forecast", kind: "source", text: titleText,
      start: quotedTitleStart, end: quotedTitleStart + titleText.length,
    };
    expect(selectsDeepResearch(quotedTitlePrompt, [quotedTitleRef])).toBe(false);
    const quotedTitlePayload = composeSubmission(quotedTitlePrompt, [], [quotedTitleRef]);
    expect(quotedTitlePayload).toBe('Please explain “Use Forecast 12" $deep-research example”');
    expect(selectsDeepResearch(quotedTitlePayload)).toBe(false);

    // Multi-mention removal rebases each deletion right-to-left so inline references between mentions survive.
    const multiPrompt = "$deep-research ⟦Quarterly report⟧ $deep-research Compare margins";
    const qrStart = multiPrompt.indexOf("⟦Quarterly report⟧");
    const qrRef: ComposerInlineReference = {
      key: "pin:source:q3", kind: "source", text: "⟦Quarterly report⟧",
      start: qrStart, end: qrStart + "⟦Quarterly report⟧".length,
    };
    const spans = deepResearchMentionSpans(multiPrompt, [qrRef]);
    expect(spans).toHaveLength(2);
    const removed = removeTextSpans(multiPrompt, spans, [qrRef], { collapseSpace: true });
    expect(removed.prompt).toBe("⟦Quarterly report⟧ Compare margins");
    expect(removed.references).toEqual([{ ...qrRef, start: 0, end: "⟦Quarterly report⟧".length }]);
    expect(composeSubmission(removed.prompt, [], removed.references)).toBe("Quarterly report Compare margins");
  });

  it("scans a 32 KiB line of list markers within 20 ms", () => {
    const longListLine = `${"- ".repeat(16_384)}compare`;
    // Time only the scanner. The median tolerates one pause in the test worker.
    const durations = Array.from({ length: 3 }, () => {
      const start = performance.now();
      const spans = explicitSkillMentionSpans(longListLine);
      const elapsed = performance.now() - start;
      expect(spans).toEqual([]);
      return elapsed;
    });
    expect(durations.sort((a, b) => a - b)[1]).toBeLessThan(20);
  });
});
