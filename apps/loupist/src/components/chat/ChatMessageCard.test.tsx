import type { ComponentProps } from "react";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "@/i18n";
// Citation links open a delayed HoverCard; skipping hover keeps its timer from firing after teardown.
import type { ChatArtifactView, ChatMessage, ChatPerformance, KnowledgeReference, MemoryRef } from "../../types";
import { evidenceFixture } from "../../test/evidenceFixtures";
import { TooltipProvider } from "../ui/tooltip";
import { attentionTransport, requestRow } from "../../test/attention";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { ChatMessageCard } from "./ChatMessageCard";
import { ChatSurfaceProvider } from "./turnMotion";
import { ChatExecutionProvider } from "./ChatExecutionContext";
import { BotScheduleTasks, useBotScheduleTasks } from "./BotScheduleTasks";
import { MOCK_LOUPISTS } from "../../bridge/mock/fixtures";
import { ExtensionAvailabilityProvider } from "../../app/extensionAvailability";
import { renderWithOpen, destinations } from "../../test/open";
import type { ChatDestination, Open } from "../../chat/navigation";
import { onTestFinished, type Mock } from "vitest";
import { previewGridLinkAnswer, SENSITIVITY_EVIDENCE } from "../../preview/korea";
import { endPrint } from "../print/printView";
import { DRAIN_LIMIT_MS } from "../../chat/usePacedText";

const source: KnowledgeReference = { kind: "source", recordId: "source-record", revisionId: "source-v1", objectId: "source-original", spanId: "passage-1", receiptId: "selected-receipt" };
const read = (read_ref: string, knowledge = source): MemoryRef => ({ read_ref, kind: "source", title: "Annual report", excerpt: "Original passage", access: "exact_read", knowledge, as_of: null, section: null });
const answer = (extra: Partial<ChatMessage> = {}): ChatMessage => ({ id: "answer", role: "assistant", status: "complete", content: "Answer.", created_at: "2026-10-10T00:00:00Z", ...extra });
const user = () => userEvent.setup({ skipHover: true });

function renderAnswer(message: ChatMessage, extra: Partial<ComponentProps<typeof ChatMessageCard>> = {}) {
  const props = { message, loupistId: "loupist-a", chatId: "chat-a", loupistName: "Loupist", onReadAttachment: vi.fn(), ...extra };
  const { open, ...view } = renderWithOpen(<TooltipProvider><ChatMessageCard {...props} /></TooltipProvider>);
  return { ...props, view, open };
}

/** What the answer handed up to the app, of one kind. */
const opened = <K extends ChatDestination["kind"]>(open: Mock<Open>, kind: K) =>
  open.mock.calls.map(([to]) => to).filter((to): to is Extract<ChatDestination, { kind: K }> => to.kind === kind);

it("shows the checked range when the host reports additional figures", () => {
  renderAnswer(answer({ checks_overflow: true }));
  expect(screen.getByText(i18n.t("chat:artifactContent.checkLimit"))).toBeVisible();
});

it("leaves Cmd+C and the copy event alone for selected answer text", async () => {
  const reader = user();
  const text = "매출은 전년 동기 대비 증가했습니다.";
  renderAnswer(answer({ content: text }));
  const paragraph = await screen.findByText(text);
  const selection = window.getSelection()!;
  const range = document.createRange();
  range.selectNodeContents(paragraph);
  selection.addRange(range);
  try {
    expect(selection.toString()).toBe(text);
    expect(fireEvent.keyDown(paragraph, { key: "c", code: "KeyC", metaKey: true })).toBe(true);
    expect(fireEvent.keyDown(paragraph, { key: "ㅊ", code: "KeyC", metaKey: true, isComposing: true, keyCode: 229 })).toBe(true);
    expect(fireEvent.copy(paragraph)).toBe(true);
    expect(selection.toString()).toBe(text);
    expect((await reader.copy())?.getData("text/plain")).toBe(text);
  } finally {
    selection.removeAllRanges();
  }
});

it("clears successful copy feedback after two seconds", async () => {
  renderAnswer(answer());
  const copy = await screen.findByRole("button", { name: "Copy answer" });
  vi.useFakeTimers();
  try {
    vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    await act(async () => { fireEvent.click(copy); });
    expect(screen.getByRole("button", { name: "Answer copied" })).toBeVisible();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(screen.getByRole("button", { name: "Copy answer" })).toBeVisible();
  } finally {
    vi.useRealTimers();
  }
});

it("copies the answer as written, keeping the indentation that makes its first block code", async () => {
  const calc = evidenceFixture({ id: "ev_calc", kind: "derived", tool_name: "calculate", calc_operation: "dcf_grid", url: undefined, title: "DCF grid" });
  const content = "    cash_flow = 110.25\n    shares = 34,560,000\n\n[Cash flow](#evidence-ev_calc)\n";
  const { view } = renderAnswer(answer({ content, evidence_refs: [calc] }));
  expect(view.container.querySelector(".message-content pre")).toHaveTextContent("cash_flow = 110.25");
  // user-event replaces the clipboard when it is set up: spy on the one the click writes to.
  const reader = user();
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await reader.click(await screen.findByRole("button", { name: "Copy answer" }));
  expect(write).toHaveBeenCalledWith(content);
});

it.each(["bot", "session"] as const)("renders all rows of a saved %s answer before its following paragraph", async kind => {
  const companies = ["AMD", "엔비디아", "삼성전자", "브로드컴", "앤트로픽"];
  const content = [
    "| 회사 | 확인한 내용 |", "| --- | --- |",
    ...companies.map(company => `| ${company} | ${company}의 발표를 확인했습니다. |`),
    "", "위 내용은 최근 발표를 기준으로 정리했습니다.",
  ].join("\n");
  renderWithOpen(<TooltipProvider><ChatSurfaceProvider value={{ kind, loupist: { id: "loupist-a", name: "Lumi" } }}>
    <ChatMessageCard message={answer({ content })} loupistId="loupist-a" chatId="chat-a" loupistName="Lumi" onReadAttachment={vi.fn()} />
  </ChatSurfaceProvider></TooltipProvider>);
  const table = await screen.findByRole("table");
  expect(within(table).getAllByRole("cell").map(cell => cell.textContent))
    .toEqual(companies.flatMap(company => [company, `${company}의 발표를 확인했습니다.`]));
  expect(table).toAppearBefore(screen.getByText("위 내용은 최근 발표를 기준으로 정리했습니다."));
  expect(["", "none"]).toContain(getComputedStyle(table.parentElement!).maxHeight);
});

it("keeps a pending copy across message snapshots with the same id", async () => {
  let resolve!: () => void;
  vi.spyOn(navigator.clipboard, "writeText").mockImplementationOnce(() => new Promise<void>(done => { resolve = done; }));
  const message = answer();
  const { view, ...props } = renderAnswer(message);
  fireEvent.click(await screen.findByRole("button", { name: "Copy answer" }));
  view.rerender(<TooltipProvider><ChatMessageCard {...props} message={{ ...message }} /></TooltipProvider>);
  await act(async () => { resolve(); });
  expect(screen.getByRole("button", { name: "Answer copied" })).toBeVisible();
  view.rerender(<TooltipProvider><ChatMessageCard {...props} message={{ ...message, id: "another-answer" }} /></TooltipProvider>);
  expect(screen.getByRole("button", { name: "Copy answer" })).toBeVisible();
});

it("draws a setup card from a completed connection_setup step and asks the question again once ready", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  await bridge.loupistCapabilityDisable({ loupist_id: "loupist-a", entry_id: "world-bank.indicators" });
  const onFillComposer = vi.fn();
  renderAnswer(answer({ content: "World Bank data can be added; finish the card below.", progress: { startedAtMs: 0, items: [
    { id: "setup", kind: "tool", toolName: "connection_setup", category: "capability", operation: "generic", action: "Prepared a connection", target: "world-bank.indicators", source: { kind: "connector", name: "World Bank Indicators" }, status: "succeeded", href: null, startedAtMs: 0, finishedAtMs: null },
    { id: "failed", kind: "tool", toolName: "connection_setup", category: "capability", operation: "generic", action: "Prepared a connection", target: "Bloomberg", status: "failed", href: null, startedAtMs: 0, finishedAtMs: null },
  ], finishedAtMs: null } }), { bridge, onFillComposer, previousQuestion: "How did Korea's GDP grow last year?" });
  const card = await screen.findByRole("region", { name: "Set up World Bank Indicators" });
  expect(screen.getAllByRole("region", { name: /^Set up / })).toHaveLength(1);
  await user().click(await within(card).findByRole("button", { name: "Use in this Loupist" }));
  await user().click(await within(card).findByRole("button", { name: "Ask again" }));
  expect(onFillComposer).toHaveBeenCalledWith("How did Korea's GDP grow last year?");
});

describe("a note as the reply's last action", () => {
  const between = (status: "streaming") => answer({ status, content: "", phase: "thinking", progress: { startedAtMs: 1, finishedAtMs: null, items: [
    { id: "read", kind: "tool", toolName: "web_fetch", category: "web", operation: "read", action: "Read a web source", status: "succeeded", target: null, href: null, startedAtMs: 1, finishedAtMs: 2 },
    { id: "note", kind: "commentary", text: "Revenue matches in both filings. Next I’ll compare margins." },
  ] } });

  it("is not repeated under the note in a session reply: the line reads Thinking", () => {
    renderAnswer(between("streaming"));
    expect(document.querySelector("article")).toHaveTextContent("Revenue matches in both filings. Next I’ll compare margins.");
    expect(screen.getByLabelText("Response status")).toHaveTextContent("Thinking");
    expect(screen.getByLabelText("Response status")).not.toHaveTextContent("compare margins");
  });

  it("does not duplicate an on-page streaming note inside the expanded step trail, and moves it there once replaced", async () => {
    const koreanNote = "확인한 자료에서는 AI 인프라의 강세와 소비자 기기의 약세가 뚜렷하게 갈립니다. 결론의 범위를 구분하겠습니다.";
    const streamingNote = answer({
      status: "streaming",
      content: "",
      phase: "tool",
      progress: {
        startedAtMs: 1,
        finishedAtMs: null,
        items: [
          { id: "read", kind: "tool", toolName: "web_fetch", category: "web", operation: "read", action: "Read a web source", status: "succeeded", target: null, href: null, startedAtMs: 1, finishedAtMs: 2 },
          { id: "note-ko", kind: "commentary", text: koreanNote },
          { id: "calc", kind: "tool", toolName: "calculate", category: "compute", operation: "calculate", action: "Calculated", status: "running", target: null, href: null, startedAtMs: 3, finishedAtMs: null },
        ],
      },
    });
    const { view, ...props } = renderAnswer(streamingNote);
    await user().click(screen.getByTestId("chat-progress-toggle"));
    const article = view.container.querySelector("article")!;
    // While the note is on the page below the trail, the trail does not show a duplicate Notes row.
    expect(article.querySelector('[data-trail-kind="notes"]')).toBeNull();
    expect(screen.getAllByText(koreanNote)).toHaveLength(1);

    // Once the final answer replaces the short note on the page, the note moves into the trail's Notes group.
    view.rerender(<TooltipProvider><ChatMessageCard {...props} message={answer({
      status: "complete",
      content: "최종 결론입니다.",
      progress: {
        startedAtMs: 1,
        finishedAtMs: 5,
        items: [
          { id: "read", kind: "tool", toolName: "web_fetch", category: "web", operation: "read", action: "Read a web source", status: "succeeded", target: null, href: null, startedAtMs: 1, finishedAtMs: 2 },
          { id: "note-ko", kind: "commentary", text: koreanNote },
          { id: "calc", kind: "tool", toolName: "calculate", category: "compute", operation: "calculate", action: "Calculated", status: "succeeded", target: null, href: null, startedAtMs: 3, finishedAtMs: 4 },
        ],
      },
    })} /></TooltipProvider>);
    expect(article.querySelector('[data-trail-kind="notes"]')).not.toBeNull();
    expect(screen.getAllByText(koreanNote)).toHaveLength(1);
    expect(screen.getByText("최종 결론입니다.")).toBeVisible();
  });

  it("is named on Bot's working line, which does not show the note", () => {
    renderWithOpen(<TooltipProvider><ChatSurfaceProvider value={{ kind: "bot", loupist: { id: "loupist-a", name: "Lumi" } }}>
      <ChatMessageCard message={between("streaming")} loupistId="loupist-a" chatId="chat-a" loupistName="Lumi" onReadAttachment={vi.fn()} />
    </ChatSurfaceProvider></TooltipProvider>);
    const working = screen.getByTestId("turn-live");
    expect(working).toHaveAttribute("data-kind", "note");
    expect(working).toHaveTextContent("Next I’ll compare margins.");
    expect(document.querySelector("article")!.querySelector(".message-content")).toBeNull();
  });
});

it.each([false, true])("keeps one stable research summary from first call to settlement (expanded: %s)", async (expanded) => {
  const first = { id: "a", kind: "tool" as const, category: "files" as const, operation: "read" as const, action: "Read file", running: "Reading file", target: "q1.csv", status: "running" as const, startedAtMs: 2, href: null, finishedAtMs: null };
  const second = { ...first, id: "b", target: "q2.csv", startedAtMs: 3 };
  const plan = { items: [{ id: "compare", label: "Compare quarters", status: "active" as const, activatedAtMs: 1 }] };
  const message = (status: "streaming" | "complete", items: NonNullable<ChatMessage["progress"]>["items"]) =>
    answer({ content: status === "complete" ? "Done." : "", status, phase: "tool", progress: { startedAtMs: 1, plan, items, finishedAtMs: null } });
  const { view, ...props } = renderAnswer(message("streaming", [first]));
  // One ledger line: the step count while it runs, even with a plan, the receipt once the run settles; the live line names the step.
  const digest = screen.getByRole("button", { name: "1 step" });
  expect(digest).toHaveAttribute("aria-expanded", "false");
  expect(screen.getByLabelText("Response status")).toHaveTextContent("Working on a step");
  expect(within(digest.closest<HTMLElement>("section")!).queryByText("q1.csv")).toBeNull();
  if (expanded) await user().click(digest);
  const both = [{ ...first, status: "succeeded" as const }, second];
  view.rerender(<TooltipProvider><ChatMessageCard {...props} message={message("streaming", both)} /></TooltipProvider>);
  expect(screen.getByRole("button", { name: "1 read" })).toBe(digest);
  view.rerender(<TooltipProvider><ChatMessageCard {...props} message={message("complete", both.map(item => ({ ...item, status: "succeeded" })))} /></TooltipProvider>);
  expect(screen.getByRole("button", { name: /2 read/ })).toBe(digest);
  expect(digest).toHaveAttribute("aria-expanded", String(expanded));
  if (!expanded) {
    expect(screen.queryByText("q2.csv")).toBeNull();
    await user().click(digest);
  }
  const details = within(digest.closest<HTMLElement>("section")!);
  expect(details.getByText("q1.csv").compareDocumentPosition(details.getByText("q2.csv")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("foregrounds the source of a settled multi-stage answer and opens it without fetching tool output", async () => {
  const report = evidenceFixture();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const loadDetail = vi.spyOn(bridge, "chatActivityRead");
  const { open } = renderAnswer(answer({ content: "Operating cash flow increased.", evidence_refs: [report], progress: {
    startedAtMs: 0, finishedAtMs: 5,
    plan: { items: [
      { id: "read", label: "Review the filing", status: "done", activatedAtMs: 1 },
      { id: "calc", label: "Reconcile the change", status: "done", activatedAtMs: 3 },
    ] },
    items: [
      { id: "filing", startedAtMs: 2, kind: "tool", operation: "read", category: "web", action: "Read report", status: "succeeded", resultIds: [report.id], target: null, href: null, finishedAtMs: null },
      { id: "cmd", startedAtMs: 4, kind: "tool", operation: "execute", category: "compute", action: "Ran command", status: "succeeded", target: "private-analysis.sh", detailId: "raw-output", href: null, finishedAtMs: null },
    ],
  } }), { bridge });
  const digest = within(screen.getByLabelText("Work progress"));
  const toggle = digest.getByRole("button");
  expect(toggle).toHaveAccessibleName("1 read · 1 computed · 1s");
  expect(screen.getByText("Operating cash flow increased.")).toBeVisible();
  expect(digest.queryByText("Reconcile the change")).toBeNull();
  expect(digest.queryByText("private-analysis.sh")).toBeNull();
  await user().click(toggle);
  expect(digest.getByText("Reconcile the change")).toBeVisible();
  await user().click(digest.getByRole("button", { name: report.title }));
  expect(opened(open, "evidence")[0]?.evidence).toBe(report);
  expect(loadDetail).not.toHaveBeenCalled();
});

it("lists distinct exact Memory reads in progress without changing the saved receipts", async () => {
  const refs = [
    { ...read("search-result"), access: "search_discovered" as const, title: "Search hit" },
    read("selected-read"),
    read("explicit-read", { ...source, receiptId: "explicit-receipt" }),
    read("other-version", { ...source, revisionId: "source-v2" }),
  ];
  const before = structuredClone(refs);
  const { message, open } = renderAnswer(answer({ memory_refs: refs }));
  // Notes read with no step of their own: the ledger's line says so, and its timeline lists them.
  const toggle = within(screen.getByLabelText("Work progress")).getByRole("button", { name: "Consulted 2 saved notes" });
  await user().click(toggle);
  await user().click(screen.getAllByText("Consulted 2 saved notes").find((element) => !toggle.contains(element))!);
  const used = screen.getByLabelText("Used in this answer");
  expect(within(used).getAllByRole("listitem")).toHaveLength(2);
  expect(within(used).queryByText("Search hit")).toBeNull();
  expect(open).not.toHaveBeenCalled();
  expect(message.memory_refs).toEqual(before);
});

it.each(["error", "aborted"] as const)("keeps Try again beside an inline %s notice", async (status) => {
  const onRetry = vi.fn();
  renderAnswer(answer({ id: "failed", content: "", status }), { onRetry });
  const notice = screen.getByRole(status === "error" ? "alert" : "status");
  await user().click(within(notice).getByRole("button", { name: "Try again" }));
  expect(onRetry).toHaveBeenCalledOnce();
});

it("says the general failure sentence for a failure kind this build does not know", () => {
  const failed = answer({ content: "Response could not be completed.", placeholder: true, status: "error", failure_kind: "quota_reset" as ChatMessage["failure_kind"] });
  renderAnswer(failed, { onRetry: vi.fn() });
  expect(screen.getByRole("alert")).toHaveTextContent(i18n.t("chat:chatMessageCard.other"));
});

it.each(["en", "ko"])("shows one localized failure notice in %s and preserves a partial answer", async (language) => {
  await i18n.changeLanguage(language);
  try {
    const failed = answer({ content: "Response could not be completed.", placeholder: true, status: "error", failure_kind: "other" });
    const { view, ...props } = renderAnswer(failed, { onRetry: vi.fn() });
    expect(screen.getByRole("alert")).toHaveTextContent(i18n.t("chat:chatMessageCard.other"));
    expect(screen.queryByText(failed.content)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: i18n.t("chat:chatMessageCard.copyAnswer") })).not.toBeInTheDocument();
    await user().click(screen.getByRole("button", { name: i18n.t("chat:chatMessageCard.tryAgain") }));
    expect(props.onRetry).toHaveBeenCalledOnce();
    const partial = { ...failed, content: "The observed revenue increased.", placeholder: undefined };
    view.rerender(<TooltipProvider><ChatMessageCard {...props} message={partial} /></TooltipProvider>);
    expect(screen.getByText(partial.content)).toBeVisible();
    expect(screen.getByRole("button", { name: i18n.t("chat:chatMessageCard.copyAnswer") })).toBeVisible();
    expect(screen.getByRole("alert")).toBeVisible();
  } finally {
    await i18n.changeLanguage("en");
  }
});

it.each([
  ["en", "The model reached its response length limit.", "Your steps so far were kept."],
  ["ko", "모델이 응답 길이 한도에 도달했습니다.", "지금까지의 단계는 남겨 두었습니다."],
])("describes an output limit with saved steps and an empty answer in %s", async (language, limit, steps) => {
  await i18n.changeLanguage(language);
  try {
    const failed = answer({ status: "error", failure_kind: "output_limit", content: "Response could not be completed.", placeholder: true,
      progress: { startedAtMs: 0, finishedAtMs: 2000, items: [{ id: "read", kind: "tool", toolName: "read", category: "files", operation: "read", action: "Read a file", status: "succeeded", target: null, href: null, startedAtMs: 0, finishedAtMs: 1000 }] },
    });
    renderAnswer(failed);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(limit);
    expect(alert).toHaveTextContent(steps);
    expect(alert).not.toHaveTextContent(i18n.t("chat:chatMessageCard.failedKept"));
    expect(screen.queryByText(failed.content)).toBeNull();
  } finally {
    await i18n.changeLanguage("en");
  }
});

it("keeps stopped text without exposing the runtime's English stop marker", async () => {
  await i18n.changeLanguage("ko");
  try {
    const { view, ...props } = renderAnswer(answer({ status: "aborted", content: "첫 문장.\n\nResponse stopped." }), { onRetry: vi.fn() });
    expect(screen.getByText("첫 문장.")).toBeVisible();
    expect(screen.queryByText("Response stopped.")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("중지됨 · 지금까지의 글을 남겼습니다");
    view.rerender(<TooltipProvider><ChatMessageCard {...props} message={answer({ status: "aborted", content: "Response stopped." })} /></TooltipProvider>);
    expect(screen.queryByText("Response stopped.")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("답변이 끝나기 전에 중지되었습니다.");
    expect(screen.queryByRole("button", { name: "답변 복사" })).not.toBeInTheDocument();
    view.rerender(<TooltipProvider><ChatMessageCard {...props} message={answer({ status: "aborted", content: "Response stopped.", progress: { startedAtMs: 1, items: [{ id: "draft", kind: "commentary", text: "쓰다 멈춘 문장" }], finishedAtMs: null } })} /></TooltipProvider>);
    expect(screen.getByRole("status")).toHaveTextContent("중지됨 · 쓰던 글을 남겼습니다");
  } finally {
    await i18n.changeLanguage("en");
  }
});

it.each([
  ["/research", "reports/summary.md"],
  [String.raw`\\?\C:\Research`, "c:/research/reports/summary.md"],
  [String.raw`\\?\UNC\Server\Share\Research`, "//server/share/research/reports/summary.md"],
])("opens workspace file links for %s and keeps external links separate", async (workspacePath, href) => {
  const { open } = renderAnswer(answer({ content: `[Report](${href}) and [Source](https://example.com/report).` }), { workspacePath });
  await user().click(await screen.findByRole("link", { name: "Report" }));
  expect(destinations(open)).toEqual([{ kind: "file", path: "reports/summary.md" }]);
  await user().click(screen.getByRole("link", { name: "Source" }));
  expect(destinations(open).at(-1)).toEqual({ kind: "link", url: "https://example.com/report" });
});

it("opens a Lens link from the answer as a Lens record, the one way chat opens Lens", async () => {
  const { open } = renderAnswer(answer({ content: "Use [Cash conversion](lens:rec_0123456789abcdef0123456789abcdef)." }));
  await user().click(await screen.findByRole("link", { name: "Cash conversion" }));
  expect(destinations(open)).toContainEqual({ kind: "lens", recordId: "rec_0123456789abcdef0123456789abcdef" });
});

describe("response details", () => {
  const performance: ChatPerformance = { setupMs: 100, firstTextMs: 400, generationMs: 800, totalMs: 900, sessionCache: "warm", inputTokens: 25, outputTokens: 30, cacheReadTokens: 150, cacheWriteTokens: 25 };
  async function details(measurement?: ChatPerformance) {
    renderAnswer(answer({ execution_model: { profile_id: "model", name: "Model", provider: "provider", model: "model", thinking_level: "none", run_options: {} }, performance: measurement }));
    await user().click(screen.getByRole("button", { name: "Response details" }));
    return screen.findByRole("dialog", { name: "Response details" });
  }

  it("shows total usage including cache reads and writes, without internal diagnostics", async () => {
    const dialog = await details(performance);
    expect(dialog).toHaveTextContent("Input: 200 tokens");
    expect(dialog).toHaveTextContent("Output: 30 tokens");
    expect(dialog).not.toHaveTextContent(/cache|session|setup|first text/);
  });

  it("counts reported tokens when cache fields are absent and preserves unknown required counts", async () => {
    expect(await details({ ...performance, cacheWriteTokens: undefined } as unknown as ChatPerformance)).toHaveTextContent("Input: 175 tokens");
    cleanup();
    expect(await details({ ...performance, inputTokens: undefined } as unknown as ChatPerformance)).toHaveTextContent("Input: unavailable");
    cleanup();
    expect(await details({ ...performance, outputTokens: Infinity })).toHaveTextContent("Output: unavailable");
    cleanup();
    expect(await details({ ...performance, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })).toHaveTextContent("Input: 0 tokens");
  });

  it.each([
    [{ microusd: 3_100_000, fromProvider: false }, "about $3.10 (estimate)"],
    [{ microusd: 3_100_000, fromProvider: true }, "billed $3.10"],
    [{ microusd: 120, fromProvider: false }, "< $0.01"],
  ] as const)("shows requests and the available cost for the answer", async (costEstimate, label) => {
    const dialog = await details({ ...performance, modelRequests: 4, costEstimate });
    expect(dialog).toHaveTextContent("4 model requests");
    expect(dialog).toHaveTextContent(label);
  });
});

it.each([["MacIntel", "Show in Finder"], ["Win32", "Show in File Explorer"]])("opens and reveals only explicitly delivered, successfully written files on %s", async (platform, revealLabel) => {
  const navigatorPlatform = vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
  const progress = { startedAtMs: 1, finishedAtMs: 20, items: [
    { id: "script", kind: "tool", toolName: "write", category: "files", operation: "write", action: "Wrote a file", filePath: "analysis.py", status: "succeeded", target: null, href: null, startedAtMs: 0, finishedAtMs: null },
    { id: "report", kind: "tool", toolName: "write", category: "files", operation: "write", action: "Wrote a file", filePath: "reports/summary.csv", status: "succeeded", target: null, href: null, startedAtMs: 0, finishedAtMs: null },
    { id: "failed", kind: "tool", toolName: "write", category: "files", operation: "write", action: "Wrote a file", filePath: "reports/failed.csv", status: "failed", target: null, href: null, startedAtMs: 0, finishedAtMs: null },
  ] } as ChatMessage["progress"];
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const reveal = vi.spyOn(bridge, "workspaceReveal").mockResolvedValueOnce().mockRejectedValueOnce(new Error("File not found."));
  const { open } = renderAnswer(answer({
    content: "analysis.py\n\n`[Script](analysis.py)`\n\n![Preview](analysis.py)\n\n[Failed](reports/failed.csv)\n\n[Report][download]\n\n[download]: reports/summary.csv",
    progress,
  }), { workspacePath: "/research", bridge });
  const files = screen.getByRole("group", { name: "Files" });
  expect(screen.queryByLabelText("Outputs")).toBeNull();
  await user().click(within(files).getByRole("button", { name: "summary.csv" }));
  expect(within(files).queryByRole("button", { name: /analysis.py|failed.csv/ })).toBeNull();
  expect(destinations(open)).toEqual([{ kind: "file", path: "reports/summary.csv" }]);
  // The ⋯ menu reveals the file through the workspace command, scoped to this Loupist.
  await user().click(within(files).getByRole("button", { name: "More for summary.csv" }));
  await user().click(await screen.findByRole("menuitem", { name: revealLabel }));
  expect(reveal).toHaveBeenCalledExactlyOnceWith({ loupist_id: "loupist-a", path: "reports/summary.csv" });
  expect(within(files).queryByRole("status")).toBeNull();
  // A file that moved since the answer says so instead of failing silently.
  await user().click(within(files).getByRole("button", { name: "More for summary.csv" }));
  await user().click(await screen.findByRole("menuitem", { name: revealLabel }));
  expect(await within(files).findByRole("status")).toHaveTextContent("Could not show summary.csv.");
  navigatorPlatform.mockRestore();
});

it("keeps documents as output cards and adds no file row when the answer delivered no file", () => {
  renderAnswer(answer({ artifact_refs: [{ artifact_id: "doc", revision: 1, kind: "markdown", title: "Margin memo", digest: "d" }] }));
  expect(within(screen.getByLabelText("Outputs")).getByRole("button", { name: "Open document Margin memo" })).toBeVisible();
  expect(screen.queryByRole("group", { name: "Files" })).toBeNull();
});

it("summarizes a saved Source and opens it", async () => {
  const props = renderAnswer(answer({
    memory_refs: [read("selected-read")],
    memory_update: { status: "applied", commitId: "saved", changes: [
      { recordId: "source-1", kind: "Source", operation: "create", title: "Filing excerpt", knowledge: { kind: "source", recordId: "source-record", revisionId: "source-v1", objectId: "source-1" }, lesson: "Captured.", basis: "Filing", futureUse: "Later." },
    ] },
  }));
  const receipt = screen.getByRole("navigation", { name: "What this answer used and saved" });
  expect(receipt).toHaveTextContent("Memory · 1 learned");
  await user().click(within(receipt).getByRole("button", { name: "Memory · 1 learned" }));
  const expandedReceipt = screen.getByRole("navigation", { name: "What this answer used and saved" });
  expect(expandedReceipt).toHaveTextContent("Saved 1 source");
  // A single saved Source opens directly from its receipt segment; the list stays open for the rest.
  await user().click(within(expandedReceipt).getByRole("button", { name: "Saved 1 source" }));
  expect(screen.getByRole("list", { name: "Saved in this answer" })).toBeVisible();
  expect(destinations(props.open)).toEqual([{ kind: "memory", location: expect.objectContaining({ surface: "source", recordId: "source-record" }), title: "Filing excerpt" }]);
});

it("says when nothing new was saved, and adds no receipt to a private chat or a running answer", () => {
  const { view } = renderAnswer(answer({ memory_update: { status: "no_change", commitId: null, changes: [] } }));
  expect(screen.getByRole("navigation", { name: "What this answer used and saved" })).toHaveTextContent("Nothing new saved");
  view.unmount();
  const privateAnswer = renderAnswer(answer({ id: "private" }));
  expect(screen.queryByRole("navigation", { name: "What this answer used and saved" })).toBeNull();
  privateAnswer.view.unmount();
  renderAnswer(answer({ id: "live", status: "streaming", memory_refs: [read("selected-read")], evidence_refs: [evidenceFixture()] }));
  expect(screen.queryByRole("navigation", { name: "What this answer used and saved" })).toBeNull();
  // Sources arrive with the settled answer, in the row where its actions appear.
  expect(screen.queryByLabelText("Research sources")).toBeNull();
});

it("lists external sources and a cited saved Source, and opens the saved reader", async () => {
  const web = evidenceFixture({ id: `ev_${"1".repeat(32)}`, title: "Rates outlook", tool_name: "web_fetch", kind: "original" });
  const connection = evidenceFixture({ id: `ev_${"2".repeat(32)}`, title: "Market quote", tool_name: "krx_daily_quote", kind: "original", url: undefined, provider: "KRX" });
  const sourceRead = evidenceFixture({ id: `ev_${"3".repeat(32)}`, title: "world read", tool_name: "world_read", kind: "saved_context", url: undefined, read_ref: "source-read" });
  const search = evidenceFixture({ id: `ev_${"5".repeat(32)}`, title: "world search", tool_name: "world_search", kind: "saved_context", url: undefined, excerpt: "Search hits for the filing." });
  const evidence = [web, connection, sourceRead, search];
  const props = renderAnswer(answer({
    content: evidence.map((item) => `[${item.title}](#evidence-${item.id})`).join(" "),
    evidence_refs: [...evidence, web],
    memory_refs: [read("source-read")],
  }));

  const sources = screen.getByLabelText("Research sources");
  await user().click(within(sources).getByText("3 sources"));
  expect(within(sources).getAllByRole("listitem")).toHaveLength(3);
  const saved = within(sources).getByRole("button", { name: /Annual report/ });
  expect(saved).toHaveTextContent("Saved source");
  expect(saved).toHaveTextContent("1 citation");
  await user().click(saved);
  expect(destinations(props.open).at(-1)).toMatchObject({ kind: "memory", location: { surface: "source", recordId: "source-record" } });
  // Source rows open in the side panel, and say so with the panel icon.
  for (const row of within(sources).getAllByRole("button")) expect(row.querySelector("[data-open-icon]")).toHaveAttribute("data-open-icon", "panel");
  expect(screen.queryByRole("button", { name: /^Source 3:/ })).toBeNull();
  await user().click(screen.getByRole("button", { name: "Source 2: Market quote" }));
  expect(opened(props.open, "evidence")).toEqual([expect.objectContaining({ evidence: expect.objectContaining({ id: connection.id }) })]);
  await user().click(screen.getByRole("button", { name: "world read · Memory: Annual report" }));
  expect(destinations(props.open).at(-1)).toEqual({ kind: "memory", location: expect.objectContaining({ surface: "source", recordId: "source-record" }), title: "Annual report" });
  await user().click(await screen.findByRole("button", { name: "Result: World search" }));
  expect(opened(props.open, "evidence")).toHaveLength(1);
  expect(within(screen.getByLabelText("Work progress")).getByLabelText("Tool result")).toHaveTextContent(search.excerpt);
});

it("dates a source row as its citation card does: published, else read", async () => {
  const filing = evidenceFixture({ id: `ev_${"7".repeat(32)}`, title: "Annual filing", published_at: "2026-10-27", retrieved_at: "2026-10-28T03:00:00Z" });
  const page = evidenceFixture({ id: `ev_${"8".repeat(32)}`, title: "Rates page", url: "https://rates.example/today", published_at: undefined, retrieved_at: "2026-10-28T03:00:00Z" });
  renderAnswer(answer({ content: `Margins rose [1](#evidence-${filing.id}) and rates held [2](#evidence-${page.id}).`, evidence_refs: [filing, page] }));
  const sources = screen.getByLabelText("Research sources");
  await user().click(within(sources).getByText("2 sources"));
  const [first, second] = within(sources).getAllByRole("listitem");
  expect(first).toHaveTextContent(/Oct 27, 2026/u);
  expect(first).not.toHaveTextContent(/Oct 28, 2026/u);
  expect(second).toHaveTextContent(/Oct 28, 2026/u);
});

it("keeps a numbered citation on the line of the word before it, but leaves code as written", async () => {
  const filing = evidenceFixture({ id: `ev_${"6".repeat(32)}`, title: "Annual filing" });
  const cite = `[1](#evidence-${filing.id})`;
  renderAnswer(answer({
    content: `Margins rose ${cite}.\n\nRun \`total   ${cite}\` here.\n\n\`\`\`text\nrow  ${cite}\n\`\`\`\n\n    indented   ${cite}\n`,
    evidence_refs: [filing],
  }));
  const citation = await screen.findByRole("button", { name: /Source 1: Annual filing/u });
  expect(citation.closest(".citation-keep")?.textContent).toBe("se 1.");
  expect(citation.closest("p")?.textContent).toBe("Margins rose 1.");
  const code = [...document.querySelectorAll(".message-content code")].map((node) => node.textContent);
  expect(code).toEqual(expect.arrayContaining([`total   ${cite}`]));
  const blocks = [...document.querySelectorAll(".message-content pre")].map((node) => node.textContent ?? "");
  expect(blocks.some((text) => text.includes(`row  ${cite}`))).toBe(true);
  expect(blocks.some((text) => text.includes(`indented   ${cite}`))).toBe(true);
  expect(document.querySelector(".message-content")!.textContent).not.toMatch(/ \[1\]/u);
});

it("opens a quote basket from the source list and the citation without the raw reader", async () => {
  const excerpt = JSON.stringify({ content: [{ type: "text", text: JSON.stringify({ results: [
    { symbol: "AAPL", name: "Apple", currency: "USD", last_price: 271.4 },
    { symbol: "MSFT", name: "Microsoft", currency: "USD", last_price: 415.2 },
  ] }) }] });
  const quote = evidenceFixture({
    id: "ev_quote", title: "Equity price quote", tool_name: "mcp__openbb__equity_price_quote", provider: "Yahoo Finance",
    url: "https://finance.example/quotes", retrieved_at: "2026-10-11T15:04:00Z", published_at: undefined, excerpt,
  });
  const cut = excerpt.slice(0, excerpt.indexOf("MSFT"));
  const truncated = evidenceFixture({
    id: "ev_cut", title: "Cut quote", tool_name: "equity_price_quote", provider: "Yahoo Finance", url: undefined,
    excerpt: cut, excerpt_truncated: true,
  });
  const props = renderAnswer(answer({
    content: `Quotes [Equity price quote](#evidence-${quote.id}) and [Cut quote](#evidence-${truncated.id}).`,
    evidence_refs: [quote, truncated],
  }));

  const sources = screen.getByLabelText("Research sources");
  await user().click(within(sources).getByText("2 sources"));
  await user().click(within(sources).getByRole("button", { name: /Equity price quote/ }));
  let receipt = await screen.findByRole("dialog", { name: "Price quotes" });
  expect(receipt).toHaveTextContent("AAPL");
  await user().keyboard("{Escape}");

  await user().click(screen.getByRole("button", { name: "Source 1: Equity price quote" }));
  receipt = await screen.findByRole("dialog", { name: "Price quotes" });
  expect(receipt).toHaveTextContent("AAPL");
  expect(receipt).toHaveTextContent("271.4 USD");
  expect(receipt).toHaveTextContent("MSFT");
  expect(receipt).toHaveTextContent("415.2 USD");
  expect(receipt).toHaveTextContent("Retrieved");
  expect(receipt).toHaveTextContent("Yahoo Finance");
  expect(receipt).not.toHaveTextContent("Quote time");
  expect(opened(props.open, "evidence")).toHaveLength(0);
  await user().keyboard("{Escape}");

  await user().click(within(sources).getByRole("button", { name: /Cut quote/ }));
  const cutReceipt = await screen.findByRole("dialog", { name: "Price quotes" });
  expect(cutReceipt).toHaveTextContent("No complete quote was in the saved result.");
  expect(within(cutReceipt).queryByRole("term", { name: "Last price" })).toBeNull();
  expect(opened(props.open, "evidence")).toHaveLength(0);
  await user().keyboard("{Escape}");

  // A pointer click in WKWebView can leave focus on the page. The receipt still measures the button.
  document.body.tabIndex = -1;
  // Later tests move focus with Tab, which never leaves a page whose body is out of the tab order.
  onTestFinished(() => document.body.removeAttribute("tabindex"));
  document.body.focus();
  const citation = screen.getByRole("button", { name: "Source 1: Equity price quote" });
  let focusedAtClick: Element | null = null;
  citation.addEventListener("click", () => { focusedAtClick = document.activeElement; });
  vi.spyOn(citation, "getBoundingClientRect").mockReturnValue(new DOMRect(80, 180, 36, 18));
  vi.spyOn(document.body, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1280, 820));
  fireEvent.click(citation);
  expect(focusedAtClick).toBe(document.body);
  const anchored = await screen.findByRole("dialog", { name: "Price quotes" });
  await waitFor(() => expect(anchored.parentElement?.style.getPropertyValue("--radix-popper-anchor-width")).toBe("36px"));
});

it.each([
  [{ failure_kind: "provider_error", status: "error" }],
  [{ host_composed: true, status: "complete" }],
] as const)("explains host-authored response metadata without a model receipt: %o", async (metadata) => {
  renderAnswer(answer({ id: "host-answer", content: "Saved Memory.", ...metadata }));
  if (metadata.status === "error") {
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Response details" })).toBeNull();
  } else {
    await user().click(screen.getByRole("button", { name: "Response details" }));
    expect(await screen.findByRole("dialog", { name: "Response details" })).toHaveTextContent("returned no text");
  }
});

it("does not call a busy answer failed while it still counts down to its own retry", () => {
  const busy = answer({ id: "busy", content: "", status: "error", failure_kind: "rate_limited" });
  const { view, ...props } = renderAnswer(busy, { onRetry: vi.fn(), retryAttempt: 1 });
  expect(screen.getByRole("alert")).toHaveTextContent(/Retrying in 20 s/);
  expect(screen.queryByText(/Try again later/)).toBeNull();
  view.rerender(<TooltipProvider><ChatMessageCard {...props} message={busy} retryAttempt={3} /></TooltipProvider>);
  expect(screen.getByRole("alert")).toHaveTextContent(/Try again later/);
  expect(screen.queryByText(/Retrying in/)).toBeNull();
});

it("counts a busy answer down from the wait its provider asked for", () => {
  renderAnswer(answer({ id: "busy", content: "", status: "error", failure_kind: "rate_limited", retry_after_seconds: 12 }), { onRetry: vi.fn(), retryAttempt: 1 });
  expect(screen.getByText(/Retrying in 12 s/)).toBeInTheDocument();
});

it.each([false, true])("shows a save failure without promising retention (placeholder=%s)", (placeholder) => {
  const content = placeholder ? "Response could not be completed." : "The generated answer.";
  renderAnswer(answer({ status: "error", failure_kind: "store_failed", content, placeholder,
    progress: { startedAtMs: 0, finishedAtMs: 2, items: [
      { id: "s1", kind: "tool", toolName: "web_search", category: "web", operation: "search", action: "Searched the web", status: "succeeded", target: null, href: null, startedAtMs: 0, finishedAtMs: 1 },
    ] },
  }));
  expect(screen.getByRole("alert")).toHaveTextContent("The response could not be saved.");
  expect(screen.queryByText("The steps and the text so far were kept.")).toBeNull();
  if (placeholder) {
    expect(screen.queryByText(content)).toBeNull();
  } else {
    expect(screen.getByText(content)).toBeVisible();
    expect(screen.getByRole("button", { name: "Copy answer" })).toBeVisible();
  }
});

it("uses the regular user bubble for a legacy instruction and omits editing", () => {
  const steer: ChatMessage = { id: "steer", role: "user", status: "complete", content: "Focus on margins", created_at: "2026-10-10T00:00:00Z", steer: true };
  const { view } = renderAnswer(steer, {});
  const bubble = view.container.querySelector("article.message.user");
  expect(bubble).toHaveAttribute("data-steer-state", "delivered");
  expect(bubble).toHaveTextContent(steer.content);
  expect(bubble?.querySelector(".steer-meta, .message-actions")).toBeNull();
});

it("keeps saved schedule cards current, even after a stopped reply, and opens the exact task", async () => {
  const receipt = { task_id: "task-a", title: "Morning review", revision: 1, action: "created" as const, status: "active" as const,
    schedule: { kind: "daily" as const, hour: 9, minute: 0, timezone: "Asia/Seoul" }, target: { kind: "dedicated_chat" as const },
    next_run_at_ms: 1799973000000, use_memory: false, update_memory: false, awaiting_confirmation: false };
  const message = answer({ status: "aborted", content: "", schedule_receipts: [receipt, { ...receipt, task_id: "task-b", title: "Evening review", target: { kind: "new_chat" } }] });
  const { view, open, ...props } = renderAnswer(message);
  const paused = { ...message, schedule_receipts: [{ ...receipt, revision: 2, action: "paused" as const, status: "paused" as const }, message.schedule_receipts![1]] };
  view.rerender(<TooltipProvider><ChatMessageCard {...props} message={paused} /></TooltipProvider>);
  expect(screen.getAllByRole("article", { name: /Scheduled task:/ })).toHaveLength(2);
  expect(screen.getByRole("article", { name: "Scheduled task: Morning review" })).toHaveTextContent("Paused");
  await user().click(screen.getByRole("button", { name: /Evening review/ }));
  expect(destinations(open)).toEqual([{ kind: "schedule", taskId: "task-b" }]);
});

it("says what a stopped reply kept: finished steps and the text so far", () => {
  const steps = { startedAtMs: 0, finishedAtMs: null, items: [
    { id: "s1", kind: "tool" as const, toolName: "web_search", category: "web" as const, operation: "search" as const, action: "Searched the web", status: "succeeded" as const, target: null, href: null, startedAtMs: 0, finishedAtMs: null },
    { id: "s2", kind: "tool" as const, toolName: "web_fetch", category: "web" as const, operation: "read" as const, action: "Read a web source", status: "succeeded" as const, target: null, href: null, startedAtMs: 0, finishedAtMs: null },
    { id: "s3", kind: "tool" as const, toolName: "web_fetch", category: "web" as const, operation: "read" as const, action: "Read a web source", status: "stopped" as const, target: null, href: null, startedAtMs: 0, finishedAtMs: null },
  ] };
  renderAnswer(answer({ status: "aborted", content: "Margin fell while", progress: steps }));
  expect(screen.getByText("Stopped · kept 2 steps and the text so far")).toBeVisible();
  cleanup();
  renderAnswer(answer({ status: "aborted", content: "" }));
  expect(screen.getByText("Stopped before the answer finished.")).toBeVisible();
});

it("places a waiting approval in the turn after the step that asked, and keeps its settled line there", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const decide = vi.spyOn(bridge, "chatApprovalDecide").mockResolvedValue();
  const approval = (state: "waiting" | "allowed_once") => ({
    requestId: "req-1", itemId: "step-filings", connectionId: "custom-morrow", connectionName: "Morrow research tools",
    toolName: "read_company_filings", target: "Hanul Precision · 2026 Q3", state, requestedAtMs: Date.now() - 12_000,
  });
  const host = attentionTransport([requestRow("loupist-a", "chat-a", "answer", approval("waiting"))]);
  Object.assign(bridge, host.transport);
  const items = (status: "running" | "succeeded") => [
    { id: "step-notes", kind: "tool" as const, toolName: "world_read", category: "memory" as const, operation: "read" as const, action: "Read saved notes", status: "succeeded" as const, startedAtMs: 1, finishedAtMs: 2, target: null, href: null },
    { id: "step-filings", kind: "tool" as const, toolName: "mcp__custom-morrow__read_company_filings", category: "finance" as const, operation: "read" as const, action: "Read Read company filings", running: "Reading company filings", status, startedAtMs: 3, finishedAtMs: status === "succeeded" ? 4 : null, target: null, href: null },
  ];
  const running = answer({ status: "streaming", content: "", progress: { startedAtMs: 0, items: items("running"), approvals: [approval("waiting")], finishedAtMs: null } });
  const turn = (message: ChatMessage) => <ExtensionAvailabilityProvider value={{ userSkills: false, customConnections: true }}>
    <TooltipProvider><ChatMessageCard message={message} loupistId="loupist-a" chatId="chat-a" loupistName="Loupist" bridge={bridge} onReadAttachment={vi.fn()} /></TooltipProvider>
  </ExtensionAvailabilityProvider>;
  const view = renderWithOpen(turn(running));
  const card = await screen.findByRole("region", { name: "Approval for Read company filings" });
  // The card is a block of the turn, not inside the folded ledger; amber waits in the live line.
  expect(card.closest(".chat-progress")).toBeNull();
  const ledger = screen.getByLabelText("Work progress");
  expect(ledger.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByLabelText("Response status")).toHaveTextContent("Waiting for you");
  await user().click(within(card).getByRole("button", { name: "Allow once" }));
  expect(decide).toHaveBeenCalledWith(expect.objectContaining({ loupist_id: "loupist-a", request_id: "req-1", decision: "once" }));

  // A decision settles into one line at the same place.
  const done = answer({ progress: { startedAtMs: 0, finishedAtMs: 5_000, items: items("succeeded"), approvals: [approval("allowed_once")] } });
  act(() => host.publish({ items: [] }));
  view.rerender(turn(done));
  const line = screen.getByText("Allowed once · Read company filings");
  expect(screen.getAllByText("Allowed once · Read company filings")).toHaveLength(1);
  expect(screen.getByLabelText("Work progress").compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("places a waiting question where it was asked and settles it into one line at the same place", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const answerQuestion = vi.spyOn(bridge, "chatQuestionAnswer").mockResolvedValue();
  const question = (state: "waiting" | "answered") => ({
    requestId: "q-1", itemId: "step-ask", question: "Compare on which period?", recommended: 0, state,
    options: [{ label: "Last 4 quarters" }, { label: "Last 3 years" }],
    ...(state === "answered" ? { answer: { choice: 1 } } : {}), requestedAtMs: Date.now() - 5_000,
  });
  const host = attentionTransport([requestRow("loupist-a", "chat-a", "answer", question("waiting"))]);
  Object.assign(bridge, host.transport);
  const items = (status: "running" | "succeeded") => [
    { id: "step-ask", kind: "tool" as const, toolName: "ask_user", category: "capability" as const, operation: "generic" as const, action: "Asked you a question", running: "Asking you a question", status, startedAtMs: 1, finishedAtMs: status === "succeeded" ? 4 : null, target: null, href: null },
  ];
  const planPath = "outputs/margins/plan.md";
  const running = answer({ status: "streaming", content: "", progress: { startedAtMs: 0, items: items("running"), questions: [question("waiting")], activePlanPath: planPath, finishedAtMs: null } });
  const { view, open } = renderAnswer(running, { bridge });
  const card = await screen.findByRole("region", { name: "Question: Compare on which period?" });
  expect(card.closest(".chat-progress")).toBeNull();
  // The question tool is not a step: no ledger for a turn that only asked.
  expect(screen.queryByLabelText("Work progress")).toBeNull();
  await user().click(screen.getByRole("button", { name: "Open the plan" }));
  expect(destinations(open)).toContainEqual({ kind: "file", path: planPath });
  await user().click(within(card).getByRole("button", { name: /^Last 3 years/ }));
  expect(answerQuestion).toHaveBeenCalledWith(expect.objectContaining({ loupist_id: "loupist-a", request_id: "q-1", choice: 1 }));

  const done = answer({ progress: { startedAtMs: 0, finishedAtMs: 5_000, items: items("succeeded"), questions: [question("answered")] } });
  act(() => host.publish({ items: [] }));
  view.rerender(<TooltipProvider><ChatMessageCard message={done} loupistId="loupist-a" chatId="chat-a" loupistName="Loupist" bridge={bridge} onReadAttachment={vi.fn()} /></TooltipProvider>);
  const lines = view.container.querySelectorAll<HTMLElement>('.question-line[data-request-id="q-1"]');
  expect(lines).toHaveLength(1);
  expect(lines[0]).toHaveTextContent("Answered");
  expect(lines[0]).toHaveTextContent("Last 3 years");
  expect(lines[0].compareDocumentPosition(screen.getByText("Answer.")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("keeps inline references in the question and shows saved tool and date selections below it", () => {
  const { view } = renderAnswer(answer({
    role: "user", as_of: "2026-03-05",
    content: "$lens\n\nCompare @filings across periods.\n\nKeep this second paragraph.",
  }), { mentionSkills: [{ id: "lens", name: "Lens" }], mentionPlugins: [{ id: "filings", name: "Filings" }] });
  const body = view.container.querySelector(".message-user-text")!;
  expect(body.textContent).toBe("Compare Filings across periods.\n\nKeep this second paragraph.");
  expect(body.nextElementSibling).toHaveTextContent("Lens");
  expect(body.nextElementSibling?.querySelector('[data-kind="request"]')).toBeTruthy();
});

it("opens a cited document read as saved work instead of expanding the old JSON receipt", async () => {
  const artifactId = `artifact-${"a".repeat(32)}`;
  const receipt = evidenceFixture({ id: "ev_document", kind: "derived", tool_name: "artifact_read", url: undefined, excerpt: JSON.stringify({ artifact: { id: artifactId, kind: "markdown", current_revision: 1, title: "Analysis" }, revision: { payload: "old body" } }) });
  const { open } = renderAnswer(answer({ content: "[Final analysis](#evidence-ev_document)", evidence_refs: [receipt] }));
  await user().click(screen.getByRole("button", { name: /Final analysis/ }));
  expect(opened(open, "artifact-link")).toEqual([{ kind: "artifact-link", artifactId }]);
  expect(screen.queryByText("old body")).toBeNull();
});

describe("the in-progress reply", () => {
  const chartStep = (status: "running" | "succeeded") => ({ id: "chart-step", kind: "tool" as const, toolName: "chart_publish", category: "artifact" as const, operation: "publish" as const, action: "Made a chart", running: "Making a chart", target: "Margins", status, startedAtMs: 1, finishedAtMs: null, href: null });
  const chartRef = { artifact_id: "chart-1", revision: 1, kind: "chart", title: "Margins", digest: "a".repeat(64) } as const;
  const taskReceipt = { task_id: "weekly-review", title: "Weekly review", revision: 1, action: "created", status: "paused",
    schedule: { kind: "weekly", days: [1], hour: 9, minute: 0, timezone: "UTC" }, target: { kind: "new_chat" },
    next_run_at_ms: null, use_memory: false, update_memory: false, awaiting_confirmation: true } satisfies NonNullable<ChatMessage["schedule_receipts"]>[number];

  it.each(["bot", "session"] as const)("reveals result cards after the last words commit in %s", async (kind) => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const { catalog } = await bridge.marketplaceSnapshot();
    const connection = catalog.entries.find(entry => entry.name === "World Bank Indicators")!;
    const owner = { id: "loupist-a", name: "Loupist" };
    const initial = "Margin fell. [Download the data](reports/summary.csv).";
    const content = `${initial}\n\n${"More words follow here. ".repeat(20)}\n\nLast words.`;
    const items = [
      chartStep("succeeded"),
      { ...chartStep("succeeded"), id: "grid-step", toolName: "grid_publish", target: "Quarterly data" },
      { ...chartStep("succeeded"), id: "setup", toolName: "connection_setup", target: connection.id },
      { ...chartStep("succeeded"), id: "file", toolName: "write", category: "files", operation: "write", filePath: "reports/summary.csv" },
    ] satisfies NonNullable<ChatMessage["progress"]>["items"];
    const live = answer({ status: "streaming", phase: "writing", content: initial,
      artifact_refs: [
        chartRef,
        { ...chartRef, artifact_id: "grid-1", kind: "grid", title: "Quarterly data" },
        { ...chartRef, artifact_id: "doc-1", kind: "markdown", title: "Margin memo" },
      ],
      schedule_receipts: [taskReceipt],
      offers: [{ id: "offer", preset: "filings-and-results", assetId: "asset", assetName: "Solsup Foods",
        reason: "Upcoming earnings", createdAtMs: Date.now(), expiresAtMs: Date.now() + 60_000 }],
      progress: { startedAtMs: 0, finishedAtMs: null, items },
    });
    const wrap = (message: ChatMessage) => <ChatSurfaceProvider value={kind === "bot" ? { kind, loupist: owner } : { kind }}>
      <TooltipProvider><ChatMessageCard message={message} bridge={bridge} loupistId={owner.id} loupistName={owner.name} chatId="chat-a"
        workspacePath="/research" onReadAttachment={vi.fn()} researchSessions={[{ chatId: "child", title: "Margin research" }]} /></TooltipProvider>
    </ChatSurfaceProvider>;
    const resultNames = [
      ["region", "Chart: Margins"], ["region", "Table: Quarterly data"], ["region", /^Set up /u],
      ["button", "Margin research"], ["article", "Scheduled task: Weekly review"], ["group", "Files"], ["button", "Open document Margin memo"],
    ] as const;
    const noResults = () => {
      for (const [role, name] of resultNames) expect(screen.queryByRole(role, { name })).toBeNull();
      expect(screen.queryByText("Upcoming earnings")).toBeNull();
    };

    vi.useFakeTimers();
    try {
      const view = renderWithOpen(wrap(live));
      await act(async () => {});
      const prose = screen.getByText(/Margin fell\./u).closest('[data-turn-item="prose"]')!;
      expect(prose).toBeVisible();
      noResults();
      view.rerender(wrap({ ...live, content }));
      view.rerender(wrap({ ...live, status: "complete", content, progress: { ...live.progress!, finishedAtMs: 8 } }));
      expect(screen.getByTestId("turn-live")).toHaveTextContent("Writing");
      expect(screen.queryByText("Last words.")).toBeNull();
      noResults();
      await act(async () => { await vi.advanceTimersByTimeAsync(450); });

      const last = screen.getByText("Last words.");
      expect(last.closest('[data-turn-item="prose"]')).toBe(prose);
      if (kind === "bot") expect(prose.closest("article")).not.toHaveAttribute("data-has-card");
      const results = [...resultNames.map(([role, name]) => screen.getByRole(role, { name })), screen.getByText("Upcoming earnings")];
      for (const result of results) {
        expect(last.compareDocumentPosition(result) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(result.closest('[data-turn-item="card"]')).toHaveAttribute("data-enter", "true");
      }
      for (const [index, result] of results.slice(1).entries()) {
        expect(results[index]!.compareDocumentPosition(result) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      }
    } finally { vi.useRealTimers(); }
  });

  /** The settled answer as the reply streamed it: its text arriving in the draft, its results already retained. */
  const streamingOf = (settled: ChatMessage): ChatMessage => {
    const progress = settled.progress!;
    return { ...settled, status: "streaming", phase: "writing", content: "", number_checks: undefined, answer_key: undefined,
      draft: { id: "c9", answerLength: 0, settled: false }, progress: { ...progress, finishedAtMs: null, items: [...progress.items, { id: "c9", kind: "commentary", text: settled.content }] } };
  };

  it("keeps a paragraph that is only a calculation link where it was written and operable, streaming and settled, and copies the answer as written", async () => {
    const settled = { ...previewGridLinkAnswer(), answer_key: "c9" };
    const grid = SENSITIVITY_EVIDENCE.grid;
    // The grid as Rust retained it: the operation the retired renderer held the paragraph for.
    expect(grid.calc_operation).toBe("reverse_dcf");
    const { view, open, ...props } = renderAnswer(streamingOf(settled));
    const article = view.container.querySelector("article")!;
    const prose = () => [...article.querySelectorAll<HTMLElement>(':scope > [data-turn-item="prose"]')];
    const paragraphs = () => [...prose()[0]!.querySelectorAll<HTMLElement>(".message-content p")];
    const ledger = () => article.querySelector<HTMLElement>(':scope > [data-turn-item="tools"]')!;
    const citation = () => within(paragraphs()[1]!).getByRole("button", { name: "Solsup Foods · Result: Value at different growth and discount rates" });
    const expectThreeParagraphs = () => {
      expect(prose()).toHaveLength(1);
      expect(paragraphs().map((paragraph) => paragraph.textContent?.trim())).toEqual([
        expect.stringMatching(/^Solsup Foods’ price already assumes/u), "Solsup Foods", expect.stringMatching(/^The middle case needs about 7\.3% a year/u),
      ]);
      // No frame is held for the link while it streams, and no card stands in for it when it settles.
      expect(article.querySelector(".sensitivity-slot, .sensitivity-card, .earnings-card")).toBeNull();
    };
    expectThreeParagraphs();
    // While the answer streams, the written link is already the citation of the grid's result:
    // it opens at its own step in the turn, with the grid the turn retained.
    expect(citation()).toHaveAttribute("data-evidence-id", grid.id);
    await user().click(citation());
    const output = await within(ledger()).findByLabelText("Result output");
    expect(output).toHaveTextContent('"measure": "implied annual growth for 5 years"');
    // The middle row of the grid, with the 7.3% base case the prose quotes.
    expect(output.textContent).toMatch(/\[\s*8\.4,\s*7\.9,\s*7\.3,\s*6\.6,\s*5\.8\s*\]/u);
    expect(open).not.toHaveBeenCalled();
    const shown = prose()[0];
    view.rerender(<TooltipProvider><ChatMessageCard {...props} message={settled} /></TooltipProvider>);
    // The same prose element, before and after the commit: nothing read moved or was replaced.
    await waitFor(() => expect(article.querySelector('[data-testid="number-chip"]')).not.toBeNull());
    expect(prose()[0]).toBe(shown);
    expectThreeParagraphs();
    // Settled, the link is the same citation; the number after it keeps its own check.
    expect(citation()).toHaveAttribute("data-evidence-id", grid.id);
    expect(await within(paragraphs()[2]!).findByRole("button", { name: /^8 percent, calculated/u })).toHaveAttribute("data-kind", "calculated");
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    await user().click(screen.getByRole("button", { name: "Copy answer" }));
    expect(write).toHaveBeenCalledWith(settled.content);
  });

  it("keeps the Korean answer's lone calculation link as its own paragraph, streaming and settled", async () => {
    const lang = document.documentElement.lang;
    await i18n.changeLanguage("ko");
    try {
      // The fixture writes the Korean answer under a Korean document, as the preview does.
      document.documentElement.lang = "ko";
      const settled = { ...previewGridLinkAnswer(), answer_key: "c9" };
      const { view, ...props } = renderAnswer(streamingOf(settled));
      const paragraphs = () => [...view.container.querySelectorAll<HTMLElement>(".message-content p")];
      const expectThreeParagraphs = () => {
        expect(paragraphs().map((paragraph) => paragraph.textContent?.trim())).toEqual([
          expect.stringMatching(/^현재 주가는/u), "솔숲식품", expect.stringMatching(/^가운데 경우에는 연 7\.3% 성장이 필요합니다\./u),
        ]);
        expect(paragraphs()[1]!.querySelector(".loupist-citation")).toHaveAttribute("data-evidence-id", SENSITIVITY_EVIDENCE.grid.id);
      };
      expectThreeParagraphs();
      view.rerender(<TooltipProvider><ChatMessageCard {...props} message={settled} /></TooltipProvider>);
      expect(await within(paragraphs()[2]!).findByTestId("number-chip")).toHaveTextContent("8.0%");
      expectThreeParagraphs();
    } finally {
      document.documentElement.lang = lang;
      await i18n.changeLanguage("en");
    }
  });

  it.each(["complete", "aborted"] as const)("shows retained cards on a %s turn with no answer prose", (status) => {
    const staged: ChatArtifactView = {
      artifact: { id: "draft-chart", chat_session_id: "chat-a", kind: "chart", title: "Draft chart", current_revision: 1, created_at_ms: 0, updated_at_ms: 0 },
      revision: { artifact_id: "draft-chart", revision: 1, digest: "b".repeat(64), source_message_id: "answer", created_at_ms: 0,
        payload: { kind: "chart", schema: "loupist-chart/1", chart: {} as never } },
      chart_dataset: null,
    };
    const live = answer({ status: "streaming", content: "", staged_artifacts: [staged], artifact_refs: [chartRef], schedule_receipts: [taskReceipt],
      progress: { startedAtMs: 0, finishedAtMs: null, items: [{ ...chartStep("running"), target: "Draft chart" }] } });
    const retry = vi.fn();
    const props = { loupistId: "loupist-a", loupistName: "Loupist", chatId: "chat-a", onReadAttachment: vi.fn(), onRetry: retry };
    const wrap = (message: ChatMessage) => <TooltipProvider><section data-turn=""><ChatMessageCard {...props} message={message} /></section></TooltipProvider>;
    const view = renderWithOpen(wrap(live));
    const cardBlocks = () => view.container.querySelectorAll('[data-turn-item="card"]');
    expect(cardBlocks()).toHaveLength(0);
    view.rerender(wrap({ ...live, progress: { ...live.progress!, items: [{ ...chartStep("succeeded"), target: "Draft chart" }] } }));
    expect(cardBlocks()).toHaveLength(0);
    view.rerender(wrap({ ...live, status, progress: { ...live.progress!, finishedAtMs: 5, items: [{ ...chartStep("succeeded"), target: "Draft chart" }] } }));
    expect(cardBlocks()).toHaveLength(2);
    expect(screen.queryByRole("region", { name: "Chart: Draft chart", hidden: true })).toBeNull();
    expect(screen.getByRole("region", { name: "Chart: Margins" }).closest("[data-enter]")).toBeInTheDocument();
    expect(screen.getByRole("article", { name: "Scheduled task: Weekly review" })).toBeVisible();
    expect(view.container.querySelector('[data-turn-item="prose"]')).toBeNull();
    expect(view.container.querySelector<HTMLElement>("[data-turn]")!.style.getPropertyValue("--turn-hold")).toBe("");
    if (status === "aborted") {
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(retry).toHaveBeenCalledOnce();
    }
  });

  it("flushes the final word at the drain deadline before showing cards, even without an animation frame", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance", "Date"] });
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    try {
      const long = `Margin fell. ${"More words follow here. ".repeat(480)}\n\nThe final word is Reconciled.`;
      const streaming = (text: string) => answer({ status: "streaming", phase: "writing", content: "", draft: { id: "c9", answerLength: 0, settled: false }, progress: { startedAtMs: 0, finishedAtMs: null, items: [{ id: "c9", kind: "commentary", text }] } });
      const { view, ...props } = renderAnswer(streaming("Margin"));
      view.rerender(<TooltipProvider><ChatMessageCard {...props} message={streaming(long)} /></TooltipProvider>);
      view.rerender(<TooltipProvider><ChatMessageCard {...props} message={answer({ content: long, answer_key: "c9", schedule_receipts: [taskReceipt] })} /></TooltipProvider>);
      await act(async () => { await vi.advanceTimersByTimeAsync(DRAIN_LIMIT_MS - 1); });
      expect(screen.getByLabelText("Response status")).toHaveTextContent("Writing");
      expect(screen.queryByText("The final word is Reconciled.")).toBeNull();
      expect(screen.queryByRole("article", { name: "Scheduled task: Weekly review" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Copy answer" })).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(screen.queryByLabelText("Response status")).toBeNull();
      const finalWord = screen.getByText("The final word is Reconciled.");
      const card = screen.getByRole("article", { name: "Scheduled task: Weekly review" });
      expect(finalWord.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.getByRole("button", { name: "Copy answer" })).toBeVisible();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("settles cards immediately when all prose is in an earlier answer slice", () => {
    const content = "Margins held.";
    const { view, ...props } = renderAnswer(answer({ status: "streaming", content }), {
      answerSlice: { text: "", startByte: content.length, segmentKey: "final", first: false, isFinalSegment: true },
    });
    view.rerender(<TooltipProvider><ChatMessageCard {...props} message={answer({ content, schedule_receipts: [taskReceipt] })} /></TooltipProvider>);
    expect(screen.getByRole("article", { name: "Scheduled task: Weekly review" })).toBeVisible();
    expect(screen.queryByTestId("turn-live")).toBeNull();
  });

  it("says a stop in one quiet line with Try again, and keeps a failure's text with a hint", () => {
    const steps = [{ id: "s", kind: "tool" as const, toolName: "web_search", category: "web" as const, operation: "search" as const, action: "Searched the web", status: "succeeded" as const, startedAtMs: 0, finishedAtMs: 1, target: null, href: null }];
    renderAnswer(answer({ status: "aborted", content: "", progress: { startedAtMs: 0, finishedAtMs: 12_000, items: steps } }), { onRetry: vi.fn() });
    const stopped = screen.getByRole("status");
    expect(stopped).toHaveAttribute("data-kind", "stopped");
    expect(stopped).toHaveTextContent("Stopped · kept 1 step");
    expect(within(stopped).getByRole("button", { name: "Try again" })).toBeVisible();
    expect(screen.getByRole("button", { name: "1 step · stopped after 12s" })).toBeVisible();
    cleanup();
    renderAnswer(answer({ status: "error", failure_kind: "other", content: "Margin fell while", progress: { startedAtMs: 0, finishedAtMs: 12_000, items: steps } }), { onRetry: vi.fn() });
    expect(screen.getByRole("alert")).toHaveTextContent("The steps and the text so far were kept.");
    expect(screen.getByText("Margin fell while")).toBeVisible();
  });
});

describe("a Bot answer that read a quote", () => {
  const read = evidenceFixture({ id: "ev_nvda", title: "NVDA · Quote", tool_name: "mcp__openbb__equity_price_quote", provider: "yfinance", url: undefined, published_at: undefined, as_of: undefined,
    retrieved_at: "2026-11-14T15:00:00Z", excerpt: "NVDA last 162.85 change_pct -2.01" });
  const snapshotAnswer = answer({
    content: `NVIDIA closed at [$162.85](#evidence-${read.id}) on Friday, [-2.01%](#evidence-${read.id}) on the day.`,
    evidence_refs: [read],
    number_checks: [
      { link_index: 0, text: "$162.85", evidence_id: read.id, kind: "data", status: "matched", pointer: "/price/last", fields: [{ key: "last", value: "162.85", matched: true }] },
      { link_index: 1, text: "-2.01%", evidence_id: read.id, kind: "data", status: "matched", pointer: "/price/change_pct", fields: [{ key: "change_pct", value: "-2.01", matched: true }] },
    ],
  });
  const renderBot = (message: ChatMessage) => renderWithOpen(<TooltipProvider><ChatSurfaceProvider value={{ kind: "bot", loupist: { id: "loupist-a", name: "Lumi" } }}>
    <ChatMessageCard message={message} loupistId="loupist-a" chatId="chat-a" loupistName="Lumi" onReadAttachment={vi.fn()} bridge={new MockLoupistBridge({ delay_ms: 0 })} previousQuestion="Where NVIDIA stands" />
  </ChatSurfaceProvider></TooltipProvider>);
  const expectProseOnly = async () => {
    const article = document.querySelector("article[data-bot-message]")!;
    expect(article).toHaveTextContent("NVIDIA closed at $162.85 on Friday, -2.01% on the day.");
    expect(within(article as HTMLElement).getAllByTestId("number-chip").map((chip) => chip.textContent)).toEqual(["$162.85", "-2.01%"]);
    expect(await screen.findByRole("group", { name: "Sources and checked figures for this answer" })).toHaveTextContent("2 figures checked · 1 source");
    // The answer is what the agent wrote: no card of the read under it, and nothing to take it elsewhere.
    expect(article.querySelector(".bot-card, .snapshot-card")).toBeNull();
    expect(screen.queryByRole("button", { name: "Take to research" })).toBeNull();
  };

  it("shows the prose with its number chips and the trace line, and no card", async () => {
    renderBot(snapshotAnswer);
    await expectProseOnly();
  });

});

describe("a paragraph that is only one link", () => {
  const results = evidenceFixture({ id: `ev_${"e".repeat(32)}`, kind: "saved_context", tool_name: "source_read", url: undefined, title: "Results · Q3 2026 · Morrow Components",
    excerpt: "{\n  \"period\": \"Q3 2026\",\n  \"status\": \"final\"\n}" });
  const release = evidenceFixture({ id: `ev_${"a".repeat(32)}`, title: "Q3 2026 results release" });

  it("to a saved read stays a citation of what the answer read", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const content = `Revenue rose to [1.27bn](#evidence-${release.id}).\n\n[Results · Q3 2026](#evidence-${results.id})\n\nMargin was [14.8%](#evidence-${release.id}).`;
    // Rust counted every link of the answer as written: the lone link is link 1.
    const { view, open } = renderAnswer(answer({ content, evidence_refs: [release, results], number_checks: [
      { link_index: 0, text: "1.27bn", evidence_id: release.id, kind: "data", status: "matched" },
      { link_index: 2, text: "14.8%", evidence_id: release.id, kind: "data", status: "matched" },
    ] }), { bridge });
    const paragraphs = [...view.container.querySelectorAll<HTMLElement>(".message-content p")];
    expect(paragraphs.map((paragraph) => paragraph.textContent?.trim())).toEqual(["Revenue rose to 1.27bn.", "Results · Q3 2026", "Margin was 14.8%."]);
    expect(within(paragraphs[0]!).getByTestId("number-chip")).toHaveTextContent("1.27bn");
    expect(within(paragraphs[2]!).getByTestId("number-chip")).toHaveTextContent("14.8%");
    const link = within(paragraphs[1]!).getByRole("button", { name: /^Source \d+: Results · Q3 2026 · Morrow Components/u });
    // From the keyboard: Tab from the start of the page reaches the citation after the figure before it
    // and that figure's card, Shift+Tab from the figure after it comes back to it, and Enter opens it.
    const reader = user();
    const [before, after] = [paragraphs[0]!, paragraphs[2]!].map((paragraph) => within(paragraph).getByTestId("number-chip"));
    const stops: Element[] = [];
    for (let step = 0; step < 20 && document.activeElement !== link; step += 1) {
      await reader.tab();
      stops.push(document.activeElement!);
    }
    expect(link).toHaveFocus();
    expect(stops).toContain(before);
    await reader.tab();
    expect(after).toHaveFocus();
    await reader.tab({ shift: true });
    expect(link).toHaveFocus();
    await reader.keyboard("{Enter}");
    expect(destinations(open).at(-1)).toEqual({ kind: "evidence", evidence: results });
  });

  it("keeps each number in the answer on its own check when a chart was published", async () => {
    const chart = { id: "chart-step", kind: "tool" as const, toolName: "chart_publish", category: "artifact" as const, operation: "publish" as const, action: "Made a chart", target: "Margins", status: "succeeded" as const, startedAtMs: 1, finishedAtMs: 2, href: null };
    const content = `[Q3 2026 results release](#evidence-${release.id})\n\nMargin was [14.8%](#evidence-${release.id}), down from [15.1%](#evidence-${release.id}).`;
    const { view } = renderAnswer(answer({ content, evidence_refs: [release],
      artifact_refs: [{ artifact_id: "chart-1", revision: 1, kind: "chart", title: "Margins", digest: "a".repeat(64) }], progress: { startedAtMs: 0, finishedAtMs: 9, items: [chart] },
      number_checks: [
        { link_index: 1, text: "14.8%", evidence_id: release.id, kind: "data", status: "matched" },
        { link_index: 2, text: "15.1%", evidence_id: release.id, kind: "data", status: "differs", nearest: "15.2%" },
      ] }));
    const article = view.container.querySelector("article")!;
    expect([...article.querySelectorAll(":scope > [data-turn-item]")].map((block) => block.getAttribute("data-turn-item"))).toEqual(["tools", "prose", "card"]);
    const chips = within(article.querySelector<HTMLElement>(':scope > [data-turn-item="prose"]')!).getAllByTestId("number-chip");
    expect(chips.map((chip) => [chip.textContent, chip.getAttribute("data-status")])).toEqual([["14.8%", "matched"]]);
    expect(article).toHaveTextContent("Margin was 14.8%, down from 15.1%.");
  });

  it("past the 200 checks Rust keeps, and a plain date citation, stay text as written", () => {
    const links = Array.from({ length: 201 }, (_, index) => `[${index}.5%](#evidence-${release.id})`);
    const content = `${links.join(" ")}\n\n[Mar 18, 2026](#evidence-${release.id})`;
    const number_checks = links.slice(0, 200).map((_, index) => ({ link_index: index, text: `${index}.5%`, evidence_id: release.id, kind: "data" as const, status: "matched" as const }));
    const { view } = renderAnswer(answer({ content, evidence_refs: [release], number_checks }));
    const [figures, dated] = [...view.container.querySelectorAll<HTMLElement>(".message-content p")];
    expect(within(figures!).getAllByTestId("number-chip")).toHaveLength(200);
    // The 201st figure has no check: a citation with its own text, never a chip or a changed number.
    const unchecked = within(figures!).getByRole("button", { name: /^200\.5% · Source \d+: Q3 2026 results release/u });
    expect(unchecked).toHaveTextContent(/^200\.5%/u);
    expect(unchecked).not.toHaveAttribute("data-testid", "number-chip");
    expect(figures!.textContent).toContain(links.map((_, index) => `${index}.5%`).join(" "));
    expect(dated!.textContent?.trim()).toBe("Mar 18, 2026");
    expect(within(dated!).queryByTestId("number-chip")).toBeNull();
    expect(within(dated!).getByRole("button", { name: /^Mar 18, 2026 · Source \d+: Q3 2026 results release/u })).toBeVisible();
  });

  it("a repeated figure keeps its own check, and past the 200 checks it borrows none", () => {
    const link = (text: string) => `[${text}](#evidence-${release.id})`;
    const figures = Array.from({ length: 199 }, (_, index) => link(`${index + 1}.5%`));
    // Link 1 repeats link 0 with a check of its own; link 201 repeats link 0 past the bound, with none.
    const content = `Margin was ${link("0.5%")}, then ${link("0.5%")}.\n\n${figures.join(" ")}\n\nAgain ${link("0.5%")}.`;
    const check = (link_index: number, text: string, status: "matched" | "differs") => ({ link_index, text, evidence_id: release.id, kind: "data" as const, status });
    const number_checks = [check(0, "0.5%", "matched"), check(1, "0.5%", "differs"), ...figures.slice(0, 198).map((_, index) => check(index + 2, `${index + 1}.5%`, "matched"))];
    expect(number_checks).toHaveLength(200);
    const { view } = renderAnswer(answer({ content, evidence_refs: [release], number_checks }));
    const [repeated, listed, again] = [...view.container.querySelectorAll<HTMLElement>(".message-content p")];
    expect(within(repeated!).getAllByTestId("number-chip").map((chip) => chip.getAttribute("data-status"))).toEqual(["matched"]);
    expect(repeated).toHaveTextContent("Margin was 0.5%, then 0.5%.");
    expect(within(listed!).getAllByTestId("number-chip")).toHaveLength(198);
    expect(view.container.querySelectorAll('[data-testid="number-chip"]')).toHaveLength(199);
    expect(within(again!).queryByTestId("number-chip")).toBeNull();
    expect(within(again!).getByRole("button", { name: /^0\.5% · Source \d+: Q3 2026 results release/u })).toHaveTextContent(/^0\.5%$/u);
  });
});

it("opens an asset page citation by the id and name it stored", async () => {
  const read = evidenceFixture({ id: `ev_${"d".repeat(32)}`, kind: "saved_context", tool_name: "asset_page_read", url: undefined, title: "Asset page: Alpha",
    excerpt: JSON.stringify({ asset: { assetId: "ast_00000000000a1fa0", name: "Alpha Inc.", reference: { ticker: "QRS" } } }, null, 2) });
  const { open } = renderAnswer(answer({ content: `[Asset page: Alpha](#evidence-${read.id})`, evidence_refs: [read] }));
  await user().click(screen.getByRole("button", { name: "Source 1: Asset page: Alpha" }));
  expect(opened(open, "asset")).toEqual([{ kind: "asset", target: { loupistId: "loupist-a", assetId: "ast_00000000000a1fa0", name: "Alpha Inc." } }]);
});

describe("answer export (plan 4.7)", () => {
  const filing = evidenceFixture({ id: "ev_filing", title: "Bộ báo cáo thường niên 2025", url: "https://investors.example.vn/ar-2025.pdf" });
  const release = evidenceFixture({ id: "ev_release", title: "Résultats annuels", url: "https://example.fr/resultats" });
  const cited = answer({ content: "Revenue rose [1](#evidence-ev_filing) while margins held [2](#evidence-ev_release).", evidence_refs: [filing, release] });

  it("offers neither Print nor Copy as Markdown while the answer streams", () => {
    renderAnswer(answer({ ...cited, status: "streaming" }));
    expect(screen.queryByRole("button", { name: "More for this answer" })).toBeNull();
  });

  it("copies the answer as Markdown with its Sources as numbered footnotes", async () => {
    renderAnswer(cited);
    const reader = user();
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    await reader.click(screen.getByRole("button", { name: "More for this answer" }));
    await reader.click(await screen.findByRole("menuitem", { name: "Copy as Markdown" }));
    const markdown = write.mock.calls[0]![0];
    expect(markdown).toContain("Revenue rose [^1] while margins held [^2].");
    expect(markdown).toContain("[^1]: Bộ báo cáo thường niên 2025 — https://investors.example.vn/ar-2025.pdf");
    expect(markdown).toContain("[^2]: Résultats annuels — https://example.fr/resultats");
    expect(markdown.trim().endsWith("_AI can be wrong. Not a licensed financial adviser._")).toBe(true);
  });

  it("prints the answer as drawn with its Sources as numbered URLs, under the question's words", async () => {
    const print = vi.spyOn(window, "print").mockImplementation(() => undefined);
    onTestFinished(() => { endPrint(); print.mockRestore(); });
    renderAnswer(cited, { previousQuestion: "Why did revenue rise?" });
    const reader = user();
    await reader.click(screen.getByRole("button", { name: "More for this answer" }));
    await reader.click(await screen.findByRole("menuitem", { name: "Print or save as PDF…" }));
    await waitFor(() => expect(print).toHaveBeenCalledOnce());
    const paper = document.querySelector<HTMLElement>(".print-sheet")!;
    expect(paper).toHaveTextContent("Revenue rose");
    expect([...paper.querySelectorAll(".print-sources li")].map((item) => item.textContent)).toEqual([
      "Bộ báo cáo thường niên 2025 — https://investors.example.vn/ar-2025.pdf",
      "Résultats annuels — https://example.fr/resultats",
    ]);
    // The answer's controls and the Sources fold stay on screen only.
    expect(paper.querySelector(".message-actions, .message-sources, button")).toBeNull();
    expect(document.title.startsWith("Why did revenue rise? · ")).toBe(true);
  });
});

it("shows a forwarded question receipt once its Bot reply settles", () => {
  const pending = answer({ status: "streaming", content: "", schedule_receipts: [{ task_id: "bot-handoff-future", title: "Choose a day",
    question: "Which day?" }] });
  const wrap = (message: ChatMessage) => <ChatSurfaceProvider value={{ kind: "bot", loupist: { id: "desk", name: "Desk" } }}>
    <TooltipProvider><ChatMessageCard message={message} loupistId="desk" chatId="home" loupistName="Desk" onReadAttachment={vi.fn()} /></TooltipProvider>
  </ChatSurfaceProvider>;
  const view = renderWithOpen(wrap(pending));
  expect(screen.queryByText("Choose a day")).toBeNull();
  view.rerender(wrap({ ...pending, status: "complete" }));
  expect(screen.getByText("Choose a day")).toBeVisible();
});

it("holds a committed Bot proposal until its reply settles, then enables its action", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const owner = MOCK_LOUPISTS[0]!;
  const task = await bridge.proposeScheduledTask({
    loupist_id: owner.id, title: "Check inventory", prompt: "Review inventory.", schedule: { kind: "weekly", days: [1], hour: 8, minute: 0, timezone: "UTC" },
    target: { kind: "new_chat" }, model_profile_id: "model", thinking_level: "medium", run_options: {}, use_memory: true, update_memory: false, status: "active",
  });
  const pending = answer({ status: "streaming", content: "", schedule_receipts: [{
    task_id: task.id, title: task.title, action: "created", revision: task.revision, schedule: task.schedule, target: task.target, next_run_at_ms: null,
    awaiting_confirmation: true, status: "paused", use_memory: true, update_memory: false,
  }] });
  function BotTurn({ message }: { message: ChatMessage }) {
    const tasks = useBotScheduleTasks(bridge, owner.id);
    return <ChatExecutionProvider value={{ bridge, loupistId: owner.id, threadId: "home", surface: "bot", theme: "light", active: true }}>
      <ChatSurfaceProvider value={{ kind: "bot", loupist: { id: owner.id, name: owner.name } }}>
        <BotScheduleTasks.Provider value={tasks}>
          <TooltipProvider><ChatMessageCard message={message} loupistId={owner.id} chatId="home" loupistName={owner.name} bridge={bridge} onReadAttachment={vi.fn()} /></TooltipProvider>
        </BotScheduleTasks.Provider>
      </ChatSurfaceProvider>
    </ChatExecutionProvider>;
  }
  const view = renderWithOpen(<BotTurn message={pending} />);
  await act(async () => {});
  expect(screen.queryByRole("article", { name: "Scheduled task: Check inventory" })).toBeNull();
  view.rerender(<BotTurn message={{ ...pending, status: "complete" }} />);
  expect(await screen.findByRole("button", { name: "Turn on" })).toBeEnabled();
});

it("shows a learning handoff post only when its Bot turn has settled", () => {
  const pending = answer({ status: "streaming", content: "Track margins.", learning_question: {
    kind: "learning", request: "Track margins.", subjects: [], source_chat_id: "research", source_message_id: "request", handoff_id: "answer",
  } });
  const wrap = (message: ChatMessage) => <ChatSurfaceProvider value={{ kind: "bot", loupist: { id: "desk", name: "Desk" } }}>
    <TooltipProvider><ChatMessageCard message={message} loupistId="desk" chatId="home" loupistName="Desk" onReadAttachment={vi.fn()} /></TooltipProvider>
  </ChatSurfaceProvider>;
  const view = renderWithOpen(wrap(pending));
  expect(screen.queryByText("Learning program request")).toBeNull();
  expect(screen.getByText("Track margins.")).toBeVisible();
  view.rerender(wrap({ ...pending, status: "complete" }));
  expect(screen.getByText("Learning program request")).toBeVisible();
});

it("marks Bot turns with attached offer or ask cards as data-has-card for borderless prose while leaving plain Bot turns bubbled (P2-7)", () => {
  const plain = answer({ id: "bot-plain", content: "Just prose." });
  const withOffer = answer({
    id: "bot-offer",
    content: "Should I track filings?",
    offers: [{
      id: "offer-1",
      preset: "filings-and-results",
      assetId: "ast-1",
      assetName: "SK hynix",
      reason: "Upcoming earnings",
      createdAtMs: Date.now() - 1000,
      expiresAtMs: Date.now() + 60_000,
    }],
  });
  const withAsk = answer({
    id: "bot-ask",
    content: "Choose a cadence.",
    ask: {
      id: "ask-1",
      question: "How often?",
      options: [{ label: "Weekly" }],
      recommended: 0,
      createdAtMs: Date.now() - 1000,
      expiresAtMs: Date.now() + 60_000,
    },
  });
  const wrap = (message: ChatMessage) => (
    <TooltipProvider>
      <ChatSurfaceProvider value={{ kind: "bot", loupist: { id: "loupist-a", name: "Lumi" } }}>
        <ChatMessageCard message={message} loupistId="loupist-a" chatId="home-loupist-a" loupistName="Lumi" onReadAttachment={vi.fn()} />
      </ChatSurfaceProvider>
    </TooltipProvider>
  );

  const view = renderWithOpen(wrap(plain));
  expect(document.querySelector('article[data-message-id="bot-plain"]')).not.toHaveAttribute("data-has-card");
  view.rerender(wrap(withOffer));
  expect(document.querySelector('article[data-message-id="bot-offer"]')).toHaveAttribute("data-has-card", "true");
  view.rerender(wrap(withAsk));
  expect(document.querySelector('article[data-message-id="bot-ask"]')).toHaveAttribute("data-has-card", "true");
});

it.each([
  ["en", "Copy", "Copied", "Edit"],
  ["ko", "복사", "복사했습니다", "편집"],
])("copies a sent user message without offering an edit in %s", async (locale, label, copied, edit) => {
  await i18n.changeLanguage(locale);
  try {
    const reader = user();
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    const content = "Compare the two filings.\nKeep the original dates.";
    renderAnswer(answer({ role: "user", content }));
    expect(screen.queryByRole("button", { name: edit })).toBeNull();
    await reader.click(screen.getByRole("button", { name: label }));
    expect(write).toHaveBeenCalledExactlyOnceWith(content);
    expect(await screen.findByRole("button", { name: copied })).toBeVisible();
  } finally {
    await i18n.changeLanguage("en");
  }
});
