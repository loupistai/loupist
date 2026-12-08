import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { openSpy } from "../../test/open";
import { OpenProvider } from "../navigation/Open";
import { TooltipProvider } from "../ui/tooltip";
import type { ReactNode } from "react";
import type { ChartDataset, ChatArtifactRef, ChatArtifactView, ChatMessage, LoupistBridge } from "../../types";
import { ChatArtifactBlock } from "./ChatArtifactBlock";
import { ChatExecutionProvider } from "./ChatExecutionContext";
import { CARD_LEAVE_MS, ChatMessageCard } from "./ChatMessageCard";

const scroll = vi.hoisted(() => ({ holdScrollPosition: vi.fn(), jumpToLatest: vi.fn(), blockAppended: vi.fn() }));
vi.mock("../ai-elements/conversation", async (load) => ({ ...(await load<typeof import("../ai-elements/conversation")>()), useConversationScroll: () => scroll }));

// The stand-in chart leaves a snapshot the way the real engines do: a 320 × 160 CSS-pixel drawing.
vi.mock("../artifacts/ArtifactChart", async () => {
  const { useChartSnapshotSlot } = await import("../charts/chartSnapshot");
  return { default: function Chart({ compact }: { compact?: boolean }) {
    const slot = useChartSnapshotSlot();
    if (slot) slot.current = async (scale: number) => {
      const canvas = document.createElement("canvas");
      canvas.width = 320 * scale;
      canvas.height = 160 * scale;
      return { canvas, scale };
    };
    return <div>{compact ? "compact-chart" : "full-chart"}</div>;
  } };
});

const dataset: ChartDataset = {
  id: "dataset-1",
  columns: [{ id: "quarter", label: "Quarter", kind: "string" }, { id: "margin", label: "Margin", kind: "number" }],
  rows: [["Q2", 16.2], ["Q3", 14.8]],
  lineage: { kind: "agent_authored", upstream_receipts: [] },
  digest: "a".repeat(64),
};
const ref: ChatArtifactRef = { artifact_id: "chart-1", revision: 2, kind: "chart", title: "Operating margin", digest: "b".repeat(64) };
const view: ChatArtifactView = {
  artifact: { id: "chart-1", chat_session_id: "chat", kind: "chart", title: "Operating margin", current_revision: 2, created_at_ms: 0, updated_at_ms: 0 },
  revision: {
    artifact_id: "chart-1", revision: 2, digest: "b".repeat(64), source_message_id: "answer", created_at_ms: 0,
    payload: { kind: "chart", schema: "loupist-chart/1", chart: { dataset_id: dataset.id, dataset_digest: dataset.digest, studies: [], drawings: [],
      view: { kind: "bar", x: "quarter", y: ["margin"], semantic_types: { quarter: "Period", margin: "Percent" }, color: null, title: null, subtitle: null }, custom_series: [], note: null } },
  },
  chart_dataset: dataset,
};

function withScope(children: ReactNode, read = vi.fn().mockResolvedValue(view), exportSave = vi.fn().mockResolvedValue("/Users/me/chart.png")) {
  const bridge = { chatArtifactRead: read, exportSave } as unknown as LoupistBridge;
  return <ChatExecutionProvider value={{ bridge, loupistId: "loupist", threadId: "chat", surface: "session", theme: "light", active: true }}>{children}</ChatExecutionProvider>;
}

it("reserves the card with its title and Preparing while the chart is being built, on still ruled paper, without actions", () => {
  const { container } = render(withScope(<ChatArtifactBlock block={{ kind: "building", key: "b", title: "Operating margin", stepId: "step" }} onAsk={vi.fn()} />));
  const card = screen.getByRole("region", { name: "Chart: Operating margin" });
  expect(card).toHaveAttribute("aria-busy", "true");
  expect(card).toHaveAttribute("data-state", "building");
  expect(screen.getByRole("status")).toHaveTextContent("Preparing");
  expect(container.querySelector(".chat-artifact-block-ruled")).toHaveAttribute("aria-hidden", "true");
  expect(container.querySelector("[class*='skeleton'], [class*='shimmer']")).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
});

it("fills the same card in place with the compact chart, copy and ask", async () => {
  const onAsk = vi.fn();
  const read = vi.fn().mockResolvedValue(view);
  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  render(withScope(<ChatArtifactBlock block={{ kind: "ready", key: "r", artifact: ref, updating: false }} onAsk={onAsk} />, read));
  expect(await screen.findByText("compact-chart")).toBeVisible();
  expect(read).toHaveBeenCalledWith("loupist", "chat", "chart-1", 2);
  expect(screen.getByRole("region", { name: "Chart: Operating margin" })).toHaveAttribute("data-state", "ready");
  expect(screen.queryByRole("button", { name: /Expand/ })).toBeNull();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Copy data" })); });
  expect(writeText).toHaveBeenCalledWith("Quarter\tMargin\nQ2\t16.2\nQ3\t14.8");
  expect(screen.getByRole("button", { name: "Copied" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Ask about Operating margin" }));
  expect(onAsk).toHaveBeenCalledWith({ artifact_id: "chart-1", revision: 2, kind: "chart", title: "Operating margin", digest: "b".repeat(64) });
});

it("shows a staged chart once the prose settles and holds the turn height if the save is stopped", async () => {
  const read = vi.fn();
  const live: ChatMessage = {
    id: "answer", role: "assistant", status: "streaming", created_at: new Date().toISOString(),
    content: "The chart compares operating margins.", staged_artifacts: [view],
  };
  const answer = (message: ChatMessage) => withScope(<section className="turn" data-turn-reserve="">
    <ChatMessageCard loupistName="Research" loupistId="loupist" onReadAttachment={vi.fn()} message={message} />
  </section>, read);
  const { container, rerender } = render(answer(live), { wrapper: TooltipProvider });
  expect(screen.queryByRole("region", { name: "Chart: Operating margin" })).toBeNull();
  rerender(answer({ ...live, memorySaving: { run_id: "run", waiting_for_other_chat: true } }));
  const card = await screen.findByRole("region", { name: "Chart: Operating margin" });
  expect(card).toHaveAttribute("data-state", "ready");
  expect(screen.getByRole("button", { name: "Copy data" })).toBeEnabled();
  expect(read).not.toHaveBeenCalled();

  const turn = container.querySelector<HTMLElement>(".turn")!;
  const frame = card.closest('[data-turn-item="card"]');
  vi.spyOn(turn, "getBoundingClientRect").mockReturnValue({ height: 840.2 } as DOMRect);
  vi.useFakeTimers();
  try {
    rerender(answer({ ...live, staged_artifacts: undefined, status: "aborted" }));
    expect(frame).toHaveAttribute("data-leaving");
    expect(frame).toHaveAttribute("inert");
    expect(frame).toContainElement(card);
    expect(turn.style.getPropertyValue("--turn-hold")).toBe("841px");
    await act(async () => { await vi.advanceTimersByTimeAsync(CARD_LEAVE_MS); });
    expect(frame).not.toBeInTheDocument();
    expect(turn.style.getPropertyValue("--turn-hold")).toBe("841px");
  } finally { vi.useRealTimers(); }
});

it("offers Expand in a wide window and names the button by what a press does next", async () => {
  vi.mocked(window.matchMedia).mockImplementation((query: string) => ({ matches: query.includes("min-width: 1440px"), media: query, onchange: null, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn() }) as MediaQueryList);
  try {
    render(withScope(<ChatArtifactBlock block={{ kind: "ready", key: "r", artifact: ref, updating: false }} />));
    expect(await screen.findByText("compact-chart")).toBeVisible();
    const expand = screen.getByRole("button", { name: "Expand" });
    expect(expand).not.toHaveAttribute("aria-pressed");
    fireEvent.click(expand);
    expect(screen.getByRole("button", { name: "Collapse" })).not.toHaveAttribute("aria-pressed");
    expect(screen.getByRole("region", { name: "Chart: Operating margin" })).toHaveAttribute("data-expanded", "true");
  } finally {
    vi.mocked(window.matchMedia).mockImplementation((query: string) => ({ matches: false, media: query, onchange: null, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn() }) as MediaQueryList);
  }
});

it("draws a chart the host delivered before the commit at once, and keeps it when the stored copy is read after the commit", async () => {
  const read = vi.fn().mockResolvedValue(view);
  const { rerender } = render(withScope(<ChatArtifactBlock block={{ kind: "building", key: "chart:chart-1", title: "Operating margin", stepId: "step" }} />, read));
  rerender(withScope(<ChatArtifactBlock block={{ kind: "ready", key: "chart:chart-1", artifact: ref, updating: false, staged: view }} />, read));
  expect(await screen.findByText("compact-chart")).toBeVisible();
  // Nothing is stored before the commit, so the card never asks the store.
  expect(read).not.toHaveBeenCalled();
  // A refresh from the store drops the staged copy: the drawn chart stays while the stored one is read.
  rerender(withScope(<ChatArtifactBlock block={{ kind: "ready", key: "chart:chart-1", artifact: ref, updating: false }} />, read));
  expect(screen.getByText("compact-chart")).toBeVisible();
  expect(screen.queryByText("Loading…")).toBeNull();
  expect(read).toHaveBeenCalledWith("loupist", "chat", "chart-1", 2);
  expect(await screen.findByText("compact-chart")).toBeVisible();
});

it("never draws a Loading frame between a preparing card and its delivered chart", async () => {
  const { container, rerender } = render(withScope(<ChatArtifactBlock block={{ kind: "building", key: "chart:chart-1", title: "Operating margin", stepId: "step" }} />, vi.fn()));
  const added: string[] = [];
  const observer = new MutationObserver((records) => { for (const record of records) for (const node of record.addedNodes) added.push(node.textContent ?? ""); });
  observer.observe(container, { childList: true, subtree: true, characterData: true });
  rerender(withScope(<ChatArtifactBlock block={{ kind: "ready", key: "chart:chart-1", artifact: ref, updating: false, staged: view }} />, vi.fn()));
  await Promise.resolve();
  observer.disconnect();
  expect(added.join("|")).not.toMatch(/Loading/);
  expect(await screen.findByText("compact-chart")).toBeVisible();
});

it("copies prices a provider stored as 32-bit floats with their real digits, not the widening noise", async () => {
  const widened = { ...dataset, rows: [["Q2", Math.fround(225.3)], ["Q3", 1234.5678], ["Q4", 394_328_000_000]] };
  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  render(withScope(<ChatArtifactBlock block={{ kind: "ready", key: "r", artifact: ref, updating: false }} onAsk={vi.fn()} />, vi.fn().mockResolvedValue({ ...view, chart_dataset: widened })));
  expect(await screen.findByText("compact-chart")).toBeVisible();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Copy data" })); });
  expect(writeText).toHaveBeenCalledWith("Quarter\tMargin\nQ2\t225.3\nQ3\t1234.5678\nQ4\t394328000000");
});

it("disables Ask while a reply is running and explains a missing chart with a retry", async () => {
  const read = vi.fn().mockRejectedValueOnce(new Error("gone")).mockResolvedValue(view);
  render(withScope(<ChatArtifactBlock block={{ kind: "ready", key: "r", artifact: ref, updating: false }} onAsk={vi.fn()} askDisabled />, read));
  expect(await screen.findByRole("alert")).toHaveTextContent("This chart is no longer available.");
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("compact-chart")).toBeVisible();
  expect(screen.getByRole("button", { name: "Ask about Operating margin" })).toBeDisabled();
});

describe("Save as PNG… (X9)", () => {
  const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(`data:image/png;base64,${btoa(String.fromCharCode(...PNG_SIGNATURE))}`);
  });
  afterEach(() => vi.restoreAllMocks());

  it("saves the drawn chart as a 2× PNG with its footer through Rust export_save", async () => {
    const exportSave = vi.fn().mockResolvedValue("/Users/me/Operating margin.png");
    const drawn: HTMLCanvasElement[] = [];
    const toDataURL = vi.mocked(HTMLCanvasElement.prototype.toDataURL);
    toDataURL.mockImplementation(function (this: HTMLCanvasElement) { drawn.push(this); return `data:image/png;base64,${btoa(String.fromCharCode(...PNG_SIGNATURE))}`; });
    render(withScope(<ChatArtifactBlock block={{ kind: "ready", key: "r", artifact: ref, updating: false }} />, undefined, exportSave));
    await screen.findByText("compact-chart");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Save as PNG…" })); });
    expect(exportSave).toHaveBeenCalledExactlyOnceWith({ suggestedName: "Operating margin.png", kind: "png", bytes: PNG_SIGNATURE, title: "Save image" });
    // The file is the chart at twice its size, with a footer band under it.
    expect(drawn).toHaveLength(1);
    expect(drawn[0]!.width).toBe(640);
    expect(drawn[0]!.height).toBeGreaterThan(320);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("treats a cancelled dialog as nothing, and a failed save as a retryable error", async () => {
    const exportSave = vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("disk full"));
    render(withScope(<ChatArtifactBlock block={{ kind: "ready", key: "r", artifact: ref, updating: false }} />, undefined, exportSave));
    await screen.findByText("compact-chart");
    const save = screen.getByRole("button", { name: "Save as PNG…" });
    await act(async () => { fireEvent.click(save); });
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => { fireEvent.click(save); });
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t save the picture. Try again.");
    expect(exportSave).toHaveBeenCalledTimes(2);
  });

  it("keeps a failed save from the narrow card's … menu on the card after the menu closes", async () => {
    const user = userEvent.setup();
    const exportSave = vi.fn().mockRejectedValue(new Error("disk full"));
    render(withScope(<ChatArtifactBlock block={{ kind: "ready", key: "r", artifact: ref, updating: false }} />, undefined, exportSave));
    await screen.findByText("compact-chart");
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Save as PNG…" }));
    expect(screen.queryByRole("menu")).toBeNull();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Couldn’t save the picture. Try again.");
    // Under 720 px the action bar is hidden; the message is not inside it.
    expect(alert.closest(".chat-artifact-block-actions")).toBeNull();
    expect(exportSave).toHaveBeenCalledOnce();
  });
});

it("shows a failed Copy data outside the action bar a narrow card hides", async () => {
  vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
  render(withScope(<ChatArtifactBlock block={{ kind: "ready", key: "r", artifact: ref, updating: false }} />));
  await screen.findByText("compact-chart");
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Copy data" })); });
  const alert = await screen.findByRole("alert");
  expect(alert.closest(".chat-artifact-block-actions")).toBeNull();
  expect(alert.closest("section")).toHaveAttribute("aria-label", "Chart: Operating margin");
});

it("holds a chart publish while the reply streams, then draws a valid chart or the failure once it settles", async () => {
  const failedStep = { id: "chart-step", kind: "tool" as const, toolName: "chart_publish" as const, category: "artifact" as const, operation: "publish" as const, action: "Made a chart", running: "Making a chart", target: "Operating margin", status: "failed" as const, href: null, startedAtMs: 1, finishedAtMs: null };
  const progress = { startedAtMs: 0, finishedAtMs: null, items: [failedStep] };
  const message = (extra: Partial<ChatMessage>): ChatMessage => ({
    id: "answer", role: "assistant", status: "streaming", content: "```chart\n{\"view\":{\"kind\":\"line\"", created_at: "2026-10-28T00:00:00Z", progress, ...extra,
  });
  const shown = (extra: Partial<ChatMessage>) => withScope(
    <ChatMessageCard loupistName="Research" loupistId="loupist" onReadAttachment={vi.fn()} message={message(extra)} />,
  );
  const card = () => screen.getByRole("region", { name: "Chart: Operating margin" });
  const { rerender } = render(shown({}), { wrapper: TooltipProvider });
  expect(screen.queryByRole("region", { name: "Chart: Operating margin" })).toBeNull();
  expect(screen.queryByText("Couldn't build this chart.")).toBeNull();
  expect(screen.queryByText("Could not create chart.")).toBeNull();

  rerender(<TooltipProvider>{shown({
    status: "complete", content: "Margin fell while utilization rose.", artifact_refs: [ref],
    progress: { ...progress, finishedAtMs: 9, items: [{ ...failedStep, status: "succeeded" }] },
  })}</TooltipProvider>);
  expect(await screen.findByText("compact-chart")).toBeVisible();
  expect(card()).toHaveAttribute("data-state", "ready");
  expect(screen.queryByText("Couldn't build this chart.")).toBeNull();

  cleanup();
  render(shown({
    status: "complete", content: "```chart\n{not json}\n```",
    progress: { ...progress, finishedAtMs: 9 },
  }), { wrapper: TooltipProvider });
  expect(screen.getByRole("alert")).toHaveTextContent("Couldn't build this chart.");
  expect(screen.queryByText("compact-chart")).toBeNull();
});

it("says when a chart could not be built and offers the question again", () => {
  const onAskAgain = vi.fn();
  render(withScope(<ChatArtifactBlock block={{ kind: "failed", key: "f", title: "Operating margin", stepId: "step" }} onAskAgain={onAskAgain} />));
  expect(screen.getByRole("alert")).toHaveTextContent("Couldn't build this chart.");
  fireEvent.click(screen.getByRole("button", { name: "Ask again" }));
  expect(onAskAgain).toHaveBeenCalledOnce();
});

it("draws the older answer's revision, keeps the update note, and opens the latest on request", async () => {
  const onOpen = openSpy();
  const onAsk = vi.fn();
  const original = { ...view, revision: { ...view.revision, revision: 1, digest: "c".repeat(64) } };
  const read = vi.fn().mockImplementation((_loupist, _chat, _artifact, revisionId) => Promise.resolve(revisionId === 1 ? original : view));
  render(<OpenProvider open={onOpen}>{withScope(<ChatArtifactBlock block={{ kind: "ready", key: "r", artifact: { ...ref, revision: 1 }, updating: false }} onAsk={onAsk} />, read)}</OpenProvider>);
  expect(await screen.findByText("Updated since this answer.")).toBeVisible();
  expect(await screen.findByText("compact-chart")).toBeVisible();
  expect(read).toHaveBeenCalledWith("loupist", "chat", "chart-1", 1);
  expect(screen.getByRole("region", { name: "Chart: Operating margin" })).toHaveAttribute("data-state", "revised");
  expect(screen.getByRole("button", { name: "Copy data" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: /Ask about/ }));
  expect(onAsk).toHaveBeenCalledWith({ ...ref, revision: 1, digest: "c".repeat(64) });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Open latest" })); });
  expect(onOpen).toHaveBeenCalledWith({ kind: "artifact", artifact: ref });
});

it("opens this chart in the side panel, and focuses the panel when that chart is already open", async () => {
  scroll.holdScrollPosition.mockClear();
  const onOpen = openSpy();
  render(<OpenProvider open={onOpen}>{withScope(<ChatArtifactBlock block={{ kind: "ready", key: "r", artifact: ref, updating: false }} />)}</OpenProvider>);
  const openPanel = await screen.findByRole("button", { name: "Open in side panel" });
  expect(openPanel).toHaveAttribute("title", "Open in side panel");
  expect(openPanel.compareDocumentPosition(screen.getByRole("button", { name: "Copy data" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(openPanel);
  expect(onOpen).toHaveBeenCalledExactlyOnceWith({ kind: "artifact", artifact: ref });
  expect(scroll.holdScrollPosition).toHaveBeenCalledOnce();
  const panel = document.createElement("aside");
  panel.id = "workspace-panel";
  panel.tabIndex = -1;
  panel.dataset.openArtifact = ref.artifact_id;
  panel.dataset.openRevision = String(ref.revision);
  document.body.append(panel);
  const focus = vi.spyOn(panel, "focus");
  fireEvent.click(openPanel);
  expect(onOpen).toHaveBeenCalledOnce();
  expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
  expect(scroll.holdScrollPosition).toHaveBeenCalledTimes(2);
  panel.remove();
});

it("hides Open in side panel while the chart card is expanded, and does not draw it on the panel chart", async () => {
  vi.mocked(window.matchMedia).mockImplementation((query: string) => ({ matches: query.includes("min-width: 1440px"), media: query, onchange: null, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn() }) as MediaQueryList);
  try {
    const onOpen = openSpy();
    render(<OpenProvider open={onOpen}>{withScope(<ChatArtifactBlock block={{ kind: "ready", key: "r", artifact: ref, updating: false }} />)}</OpenProvider>);
    expect(await screen.findByRole("button", { name: "Open in side panel" })).toBeVisible();
    const actions = document.querySelector(".chat-artifact-block-actions");
    expect(actions?.querySelector("button")).toHaveAccessibleName("Open in side panel");
    fireEvent.click(screen.getByRole("button", { name: "Expand" }));
    expect(screen.queryByRole("button", { name: "Open in side panel" })).toBeNull();
    expect(screen.getByRole("region", { name: "Chart: Operating margin" })).toHaveAttribute("data-expanded", "true");
  } finally {
    vi.mocked(window.matchMedia).mockImplementation((query: string) => ({ matches: false, media: query, onchange: null, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn() }) as MediaQueryList);
  }
});
