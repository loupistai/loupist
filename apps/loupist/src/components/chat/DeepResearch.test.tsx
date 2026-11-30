import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import type { ChatArtifactRef, ChatMessage } from "../../types";
import { renderWithOpen, destinations } from "../../test/open";
import { TooltipProvider } from "../ui/tooltip";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { ChatMessageCard } from "./ChatMessageCard";
import { DeepResearchAfter, DeepResearchChip, DeepResearchHeader, DeepResearchMenuItem, DeepResearchTogglePill } from "./DeepResearchControls";
import {
  deepAfter, deepPlanPath, deepResearchAvailability, deepResearchMinutes, deepResearchQuestion, keepLearningRequest, parseDeepReply, researchQuestion,
  type DeepOutcome, type DeepReply, type DeepResearchMinutes,
} from "./deepResearch";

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
    return <ul><DeepResearchChip minutes={initial} onMinutesChange={onChange} onRemove={onRemove} /></ul>;
  }

  it("reads the time limit and changes it from its menu of 15, 30 and 60 minutes", async () => {
    const onChange = vi.fn();
    render(<Chip onChange={onChange} />);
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
    await user().click(screen.getByRole("button", { name: "Remove deep research" }));
    expect(onRemove).toHaveBeenCalledOnce();
  });

  it("offers a quiet toggle pill on empty sessions and disables it without an account", async () => {
    const onSelect = vi.fn();
    const { rerender } = render(<ul><DeepResearchTogglePill availability={deepResearchAvailability({ accountConnected: true })} onSelect={onSelect} /></ul>);
    await user().click(screen.getByRole("button", { name: "Deep research" }));
    expect(onSelect).toHaveBeenCalledOnce();
    rerender(<ul><DeepResearchTogglePill availability={deepResearchAvailability({ accountConnected: false })} onSelect={onSelect} /></ul>);
    expect(screen.getByRole("button", { name: "Deep research" })).toBeDisabled();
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
    expect(within(row).getByText(status)).toBeVisible();
    const continueButton = within(row).queryByRole("button", { name: "Continue up to 30 more minutes" });
    const keepLearning = within(row).queryByRole("button", { name: "Keep learning about this" });
    const reportCard = within(row).queryByText("Mercado Andino: store economics");
    if (continues) {
      expect(keepLearning).toBeNull();
      expect(reportCard).toBeNull();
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
    expect(destinations(open)).toEqual([...continues ? [] : [{ kind: "artifact", artifact: report }], { kind: "file", path: PLAN }]);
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
    renderCard(answer({ deep: { limitMs: 30 * MINUTE, outcome: "finished" } }), { onDeepKeepLearning, onDeepContinue: vi.fn() });
    const row = screen.getByRole("region", { name: "Deep research" });
    expect(within(row).getByText("Mercado Andino: store economics")).toBeVisible();
    // The report is the row's card, not a second card in the outputs row.
    expect(screen.queryByRole("button", { name: "Open document Mercado Andino: store economics" })).toBeNull();
    expect(within(row).queryByRole("button", { name: /Continue/u })).toBeNull();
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

  it("finds the plan among the files the reply wrote, relative or absolute", () => {
    expect(deepPlanPath(["outputs/summary.md", "outputs/kr-cells/plan.md"])).toBe("outputs/kr-cells/plan.md");
    expect(deepPlanPath(["/Users/ana/Research/outputs/andes/plan.md"])).toBe("/Users/ana/Research/outputs/andes/plan.md");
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
    expect(deepResearchQuestion(thread, 7)).toBe("¿Qué margen tiene Mercado Andino frente a sus pares?");
    // A finished research before it is another research: its question is not this one's.
    expect(deepResearchQuestion([msg("user", "A"), msg("assistant", "x", { limitMs: MINUTE, outcome: "finished" }), msg("user", "B"), msg("assistant", "y")], 3)).toBe("B");
    const long = "가".repeat(700);
    const cut = researchQuestion(long);
    expect([...cut]).toHaveLength(600);
    expect(cut.endsWith("…")).toBe(true);
    expect(researchQuestion("$deep-research")).toBe("");
  });

});
