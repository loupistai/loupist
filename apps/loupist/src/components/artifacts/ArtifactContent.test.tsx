import userEvent from "@testing-library/user-event";
import { render, screen, within } from "@testing-library/react";
import type { ChartDataset, ChatArtifactView } from "../../types";
import { ArtifactContent, ArtifactStatus } from "./ArtifactContent";

vi.mock("./ArtifactChart", () => ({
  default: () => <div>financial-engine</div>,
}));

const chartDataset: ChartDataset = {
  id: "dataset-1",
  columns: [{ id: "date", label: "Date", kind: "date" }, { id: "close", label: "Close", kind: "number" }],
  rows: [["2026-08-01", 2]],
  lineage: { kind: "agent_authored", upstream_receipts: [] },
  digest: "a".repeat(64),
};

const chartView: ChatArtifactView = {
  artifact: {
    id: "artifact-1",
    chat_session_id: "session-1",
    kind: "chart",
    title: "KOSPI chart",
    current_revision: 1,
    created_at_ms: 1_754_000_000_000,
    updated_at_ms: 1_754_000_000_000,
  },
  revision: {
    artifact_id: "artifact-1",
    revision: 1,
    payload: {
      kind: "chart",
      schema: "loupist-chart/1",
      chart: {
        dataset_id: chartDataset.id,
        dataset_digest: chartDataset.digest,
        view: { kind: "candlestick", symbol: "KOSPI", interval: "1d", time: "date", open: "close", high: "close", low: "close", close: "close", volume: null, turnover: null, price_precision: null },
        studies: [],
        drawings: [],
        custom_series: [],
        note: null,
      },
    },
    digest: "b".repeat(64),
    source_message_id: "message-1",
    created_at_ms: 1_754_000_000_000,
  },
  chart_dataset: chartDataset,
};

describe("ArtifactContent", () => {
  it("recovers from a clipboard failure", async () => {
    const user = userEvent.setup();
    const view: ChatArtifactView = {
      artifact: { ...chartView.artifact, kind: "markdown", title: "Research note" },
      revision: { ...chartView.revision, payload: { kind: "markdown", schema: "loupist-markdown/1", markdown: "# Research note\n\nSaved findings." } },
      chart_dataset: null,
    };
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValueOnce(new Error("Clipboard blocked")).mockResolvedValue();
    render(<ArtifactContent view={view} theme="light" />);
    await user.click(screen.getByRole("button", { name: "Copy" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Copy" }));
    expect(await screen.findByRole("button", { name: "Copied" })).toBeVisible();
    expect(writeText).toHaveBeenLastCalledWith("# Research note\n\nSaved findings.");
  });
  it("pages chart data but copies all rows and resets the view on a new revision", async () => {
    const user = userEvent.setup();
    const onAsk = vi.fn();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const rows = Array.from({ length: 60 }, (_, i) => [new Date(Date.UTC(2026, 7, i + 1)).toISOString().slice(0, 10), i]);
    const view = { ...chartView, chart_dataset: { ...chartDataset, rows } };
    const { rerender } = render(<ArtifactContent view={view} theme="light" onAsk={onAsk} />);
    await user.click(screen.getByRole("tab", { name: "Data" }));
    expect(within(screen.getByRole("table")).getAllByRole("row")).toHaveLength(26);
    await user.click(screen.getByRole("button", { name: "Next data rows" }));
    expect(screen.getByText("26–50 of 60")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Copy all rows" }));
    expect(writeText).toHaveBeenCalledExactlyOnceWith(["Date\tClose", ...rows.map(row => row.join("\t"))].join("\n"));
    expect(screen.getByText("26–50 of 60")).toBeVisible();
    expect(onAsk).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Ask about this" }));
    expect(onAsk).toHaveBeenCalledWith({ artifact_id: "artifact-1", revision: 1, kind: "chart", title: "KOSPI chart", digest: "b".repeat(64) });
    rerender(<ArtifactContent view={{ ...view, revision: { ...view.revision, revision: 2 } }} theme="dark" onAsk={onAsk} askDisabled />);
    expect(await screen.findByText("financial-engine")).toBeVisible();
    expect(screen.getByRole("button", { name: "Ask about this" })).toBeDisabled();
    await user.click(screen.getByRole("tab", { name: "Data" }));
    expect(screen.getByText("1–25 of 60")).toBeVisible();
  });

});


it("does not offer Open in side panel on the panel's chart", () => {
  render(<ArtifactContent view={chartView} theme="light" />);
  expect(screen.getByText("financial-engine")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Open in side panel" })).toBeNull();
});

it("omits the duplicate title in ArtifactStatus for markdown reports while keeping it for charts", () => {
  const markdownView: ChatArtifactView = {
    artifact: { ...chartView.artifact, kind: "markdown", title: "Quarterly Margin Report" },
    revision: { ...chartView.revision, payload: { kind: "markdown", schema: "loupist-markdown/1", markdown: "# Quarterly Margin Report\n\nBody." } },
    chart_dataset: null,
  };
  const { rerender } = render(<ArtifactStatus view={markdownView} version={<span>Version 1</span>} />);
  expect(screen.queryByText("Quarterly Margin Report")).toBeNull();
  expect(screen.getByText("Document")).toBeVisible();

  rerender(<ArtifactStatus view={chartView} version={<span>Version 1</span>} />);
  expect(screen.getByText("KOSPI chart")).toBeVisible();
});

it("rejects an unsupported schema even when its view kind is still supported", () => {
  const view = structuredClone(chartView);
  (view.revision.payload as { schema: string }).schema = "loupist-chart/2";
  render(<ArtifactContent view={view} theme="light" />);
  expect(screen.getByRole("alert")).toHaveTextContent(/unsupported/);
  expect(screen.queryByText("financial-engine")).not.toBeInTheDocument();
});

it("opens generated file links from a document inside its workspace", async () => {
  const user = userEvent.setup();
  const { renderWithOpen, destinations } = await import("../../test/open");
  const view: ChatArtifactView = {
    artifact: { ...chartView.artifact, kind: "markdown", title: "Research note" },
    revision: { ...chartView.revision, payload: { kind: "markdown", schema: "loupist-markdown/1", markdown: "[Corrected CSV](outputs/corrected.csv) · [Chart](outputs/chart.png) · [Outside](../private.txt)" } },
    chart_dataset: null,
  };
  const { open } = renderWithOpen(<ArtifactContent view={view} theme="light" workspacePath="/research" />);
  await user.click(await screen.findByRole("link", { name: "Corrected CSV" }));
  await user.click(screen.getByRole("link", { name: "Chart" }));
  expect(destinations(open)).toEqual([{ kind: "file", path: "outputs/corrected.csv" }, { kind: "file", path: "outputs/chart.png" }]);
  expect(screen.queryByRole("link", { name: "Outside" })).not.toBeInTheDocument();
});

it("renders markdown #evidence-<id> links as interactive CitationChip buttons and opens their evidence", async () => {
  const user = userEvent.setup();
  const { renderWithOpen, destinations } = await import("../../test/open");
  const ev1 = {
    id: "ev_doc_1",
    title: "Reuters Q3 Governance Report",
    kind: "original" as const,
    url: "https://example.com/reuters-q3",
    provider: "reuters",
    tool_name: "web_search",
    retrieved_at: "2026-11-30T08:00:00Z",
    published_at: "2026-11-30",
    excerpt: "Independent directors continue the review.",
    excerpt_truncated: false,
    content_sha256: "1".repeat(64),
    warnings: [],
  };
  const ev2 = {
    ...ev1,
    id: "ev_doc_2",
    title: "SEC Form 8-K Filing",
    url: "https://sec.gov/filing/8k",
    provider: "sec",
    excerpt: "Board reinstated CEO effective November 22.",
    content_sha256: "2".repeat(64),
  };
  const view: ChatArtifactView = {
    artifact: { ...chartView.artifact, kind: "markdown", title: "Governance report" },
    revision: {
      ...chartView.revision,
      payload: {
        kind: "markdown",
        schema: "loupist-markdown/1",
        markdown: "Board reinstated CEO [1](#evidence-ev_doc_1) [2](#evidence-ev_doc_2).",
      },
    },
    chart_dataset: null,
    evidence_refs: [ev1],
  };
  const sourceMessage = {
    id: "message-1",
    role: "assistant" as const,
    status: "complete" as const,
    created_at: "2026-11-30T08:05:00Z",
    content: "Summary",
    evidence_refs: [ev1, ev2],
  };
  const { open, container } = renderWithOpen(
    <ArtifactContent view={view} theme="light" loupistId="loupist-1" sourceMessage={sourceMessage} />,
  );
  const chips = await screen.findAllByRole("button", { name: /Reuters Q3 Governance Report|SEC Form 8-K Filing/ });
  expect(chips).toHaveLength(2);
  for (const chip of chips) expect(chip).toHaveClass("loupist-citation");
  expect(container.querySelector(".loupist-unavailable-citation")).toBeNull();

  // Keyboard focus opens the source preview popover cleanly.
  chips[0]!.focus();
  expect(await screen.findByRole("dialog", { name: "Reuters Q3 Governance Report" })).toHaveTextContent("Independent directors continue the review.");

  await user.click(chips[0]!);
  await user.click(chips[1]!);
  expect(destinations(open)).toEqual([
    expect.objectContaining({ kind: "evidence", evidence: expect.objectContaining({ id: "ev_doc_1" }) }),
    expect.objectContaining({ kind: "evidence", evidence: expect.objectContaining({ id: "ev_doc_2" }) }),
  ]);
});

it("preserves sourceMessage evidence numbering when view.evidence_refs retains only a later source [B]", async () => {
  const { renderWithOpen } = await import("../../test/open");
  const evA = {
    id: "ev_order_a",
    title: "Source A",
    kind: "original" as const,
    url: "https://example.com/a",
    provider: "reuters",
    tool_name: "web_search",
    retrieved_at: "2026-11-30T08:00:00Z",
    published_at: "2026-11-30",
    excerpt: "First source.",
    excerpt_truncated: false,
    content_sha256: "a".repeat(64),
    warnings: [],
  };
  const evB = {
    ...evA,
    id: "ev_order_b",
    title: "Source B",
    url: "https://sec.gov/filing/b",
    provider: "sec",
    excerpt: "Second source.",
    content_sha256: "b".repeat(64),
  };
  const view: ChatArtifactView = {
    artifact: { ...chartView.artifact, kind: "markdown", title: "Order check" },
    revision: {
      ...chartView.revision,
      payload: {
        kind: "markdown",
        schema: "loupist-markdown/1",
        markdown: "Only cites second source [2](#evidence-ev_order_b).",
      },
    },
    chart_dataset: null,
    evidence_refs: [evB],
  };
  const sourceMessage = {
    id: "message-order",
    role: "assistant" as const,
    status: "complete" as const,
    created_at: "2026-11-30T08:05:00Z",
    content: "Summary",
    evidence_refs: [evA, evB],
  };
  renderWithOpen(
    <ArtifactContent view={view} theme="light" loupistId="loupist-1" sourceMessage={sourceMessage} />,
  );
  const chip = await screen.findByRole("button", { name: /Source B/ });
  // B is index 2 in sourceMessage [A, B], so it must NOT be renumbered to 1.
  expect(chip).toHaveTextContent("2");
  expect(chip).not.toHaveTextContent("1");
});

it("opens inline-work citations from markdown documents in the evidence reader instead of no-oping", async () => {
  const user = userEvent.setup();
  const { renderWithOpen, destinations } = await import("../../test/open");
  const calcEvidence = {
    id: "ev_doc_python",
    title: "Python margin check",
    kind: "derived" as const,
    provider: "python",
    tool_name: "run_python",
    retrieved_at: "2026-11-30T08:00:00Z",
    excerpt: "gross_margin = 74.8%",
    excerpt_truncated: false,
    content_sha256: "3".repeat(64),
    warnings: [],
  };
  const view: ChatArtifactView = {
    artifact: { ...chartView.artifact, kind: "markdown", title: "Margin report" },
    revision: {
      ...chartView.revision,
      payload: { kind: "markdown", schema: "loupist-markdown/1", markdown: "Gross margin reached 74.8% [1](#evidence-ev_doc_python)." },
    },
    chart_dataset: null,
    evidence_refs: [calcEvidence],
  };
  const { open } = renderWithOpen(<ArtifactContent view={view} theme="light" loupistId="loupist-1" />);
  const chip = await screen.findByRole("button", { name: /Python margin check/ });
  await user.click(chip);
  expect(destinations(open)).toEqual([
    expect.objectContaining({ kind: "evidence", evidence: expect.objectContaining({ id: "ev_doc_python" }) }),
  ]);
});

it("shows a draft's own checked figure and reports missing sources and unchecked overflow", async () => {
  const { renderWithOpen } = await import("../../test/open");
  const { evidenceFixture } = await import("../../test/evidenceFixtures");
  const evidence = evidenceFixture({ id: "ev_margin", title: "Quarterly filing" });
  const view: ChatArtifactView = {
    artifact: { ...chartView.artifact, kind: "markdown" },
    revision: { ...chartView.revision, payload: {
      kind: "markdown", schema: "loupist-markdown/1", markdown: "Margin [12%](#evidence-ev_margin). [2](#evidence-ev_missing)",
      draft: true, checks_overflow: true,
      number_checks: [{ link_index: 0, evidence_id: evidence.id, text: "12%", kind: "passage", status: "matched" }],
    } },
    evidence_refs: [evidence], missing_evidence_ids: ["ev_missing"], chart_dataset: null,
  };
  renderWithOpen(<ArtifactContent view={view} theme="light" />);
  expect(await screen.findByTestId("number-chip")).toHaveAttribute("data-status", "matched");
  expect(screen.getByText("Local draft")).toBeVisible();
  expect(screen.getByText("A cited source is unavailable.")).toBeVisible();
  expect(screen.getByText(/Later figures are unchecked/u)).toBeVisible();
});
