import { memo, type ComponentType, type ReactNode } from "react";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { App } from "../../App";
import { openApp } from "../renderApp";
import { CHART_SCHEMA } from "../../contracts/chat";
import type { ChatArtifactView } from "../../types";
import * as datasetModule from "../../components/charts/dataset";
import * as formatModule from "../../i18n/format";

const { klineInstance, klineInit, vegaEmbedSpy, vegaResizeSpy } = vi.hoisted(() => {
  const klineInstance = {
    setDataLoader: vi.fn(),
    setSymbol: vi.fn(),
    setPeriod: vi.fn(),
    setTimezone: vi.fn(),
    setStyles: vi.fn(),
    setLocale: vi.fn(),
    createIndicator: vi.fn(),
    createOverlay: vi.fn().mockReturnValue("overlay-1"),
    removeOverlay: vi.fn(),
    getOverlays: vi.fn(() => []),
    overrideOverlay: vi.fn(),
    zoomAtCoordinate: vi.fn(),
    scrollToRealTime: vi.fn(),
    resize: vi.fn(),
    setPaneOptions: vi.fn(),
    overrideYAxis: vi.fn(),
    getSize: vi.fn(() => ({ width: 480, height: 320, x: 0, y: 0 })),
    setBarSpace: vi.fn(),
    setOffsetRightDistance: vi.fn(),
    overrideXAxis: vi.fn(),
    setLeftMinVisibleBarCount: vi.fn(),
    setRightMinVisibleBarCount: vi.fn(),
  };
  const vegaResizeSpy = vi.fn().mockReturnThis();
  const vegaView = {
    width: vi.fn().mockReturnThis(),
    height: vi.fn().mockReturnThis(),
    resize: vegaResizeSpy,
    runAsync: vi.fn().mockResolvedValue(undefined),
    toCanvas: vi.fn(),
  };
  return {
    klineInstance,
    klineInit: vi.fn(() => klineInstance),
    vegaResizeSpy,
    vegaEmbedSpy: vi.fn().mockResolvedValue({ view: vegaView, finalize: vi.fn() }),
  };
});

vi.mock("klinecharts", () => ({
  init: klineInit,
  dispose: vi.fn(),
  registerOverlay: vi.fn(),
  registerIndicator: vi.fn(),
  registerLocale: vi.fn(),
}));
vi.mock("@klinecharts/extension", () => ({
  rect: { name: "rect" },
  arrow: { name: "arrow" },
  measure: { name: "measure" },
  fibonacciExtension: { name: "fibonacciExtension" },
}));
vi.mock("vega-embed", () => ({
  default: vegaEmbedSpy,
  vega: { expressionFunction: vi.fn() },
}));

const renderCounts = vi.hoisted(() => ({
  workspacePanel: 0,
  artifactChart: 0,
  financialChart: 0,
  analyticChart: 0,
  conversation: 0,
}));

function trackComponent<P extends object>(
  component: ComponentType<P> | { $$typeof?: symbol; type: ComponentType<P>; compare?: ((prev: P, next: P) => boolean) | null },
  onRender: () => void,
) {
  if (typeof component === "object" && component !== null && "type" in component && typeof component.type === "function") {
    const Inner = component.type as (props: P) => ReactNode;
    const Wrapped = (props: P) => {
      onRender();
      return Inner(props);
    };
    return memo(Wrapped, component.compare ?? undefined);
  }
  const Fn = component as (props: P) => ReactNode;
  return (props: P) => {
    onRender();
    return Fn(props);
  };
}

vi.mock("../../components/workspace/ChatWorkspacePanel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../components/workspace/ChatWorkspacePanel")>();
  return {
    ...actual,
    ChatWorkspacePanel: trackComponent(actual.ChatWorkspacePanel as never, () => {
      renderCounts.workspacePanel += 1;
    }),
  };
});

vi.mock("../../components/artifacts/ArtifactChart", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../components/artifacts/ArtifactChart")>();
  return {
    ...actual,
    default: trackComponent(actual.default as never, () => {
      renderCounts.artifactChart += 1;
    }),
  };
});

vi.mock("../../components/charts/FinancialChart", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../components/charts/FinancialChart")>();
  return {
    ...actual,
    default: trackComponent(actual.default as never, () => {
      renderCounts.financialChart += 1;
    }),
  };
});

vi.mock("../../components/charts/AnalyticChart", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../components/charts/AnalyticChart")>();
  return {
    ...actual,
    default: trackComponent(actual.default as never, () => {
      renderCounts.analyticChart += 1;
    }),
  };
});

vi.mock("../../components/chat/ChatConversation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../components/chat/ChatConversation")>();
  return {
    ...actual,
    ChatConversation: trackComponent(actual.ChatConversation as never, () => {
      renderCounts.conversation += 1;
    }),
  };
});

function makeCandlestickArtifact(threadId: string, barCount = 120): ChatArtifactView {
  const rows = Array.from({ length: barCount }, (_, index) => {
    const day = new Date(Date.UTC(2025, 0, 1 + index)).toISOString().slice(0, 10);
    return [day, 100 + index * 0.5, 105 + index * 0.5, 98 + index * 0.5, 102 + index * 0.5];
  });
  const digest = "c".repeat(64);
  return {
    artifact: {
      id: "artifact-price-chart",
      kind: "chart",
      title: "AAPL Daily Price",
      current_revision: 1,
      created_at_ms: 1_750_000_000_000,
      updated_at_ms: 1_750_000_000_000,
      chat_session_id: threadId,
    },
    revision: {
      artifact_id: "artifact-price-chart",
      revision: 1,
      digest,
      created_at_ms: 1_750_000_000_000,
      source_message_id: "msg-1",
      payload: {
        kind: "chart",
        schema: CHART_SCHEMA,
        chart: {
          dataset_id: "ds-price",
          dataset_digest: digest,
          view: {
            kind: "candlestick",
            symbol: "AAPL",
            interval: "1d",
            time: "date",
            open: "open",
            high: "high",
            low: "low",
            close: "close",
            volume: null,
            turnover: null,
            price_precision: 2,
          },
          studies: [],
          drawings: [],
          custom_series: [],
          note: null,
        },
      },
    },
    chart_dataset: {
      id: "ds-price",
      columns: [
        { id: "date", label: "Date", kind: "date" },
        { id: "open", label: "Open", kind: "number" },
        { id: "high", label: "High", kind: "number" },
        { id: "low", label: "Low", kind: "number" },
        { id: "close", label: "Close", kind: "number" },
      ],
      rows,
      lineage: { kind: "agent_authored", upstream_receipts: [] },
      digest,
    },
  } as ChatArtifactView;
}

function makeAnalyticArtifact(threadId: string): ChatArtifactView {
  const rows = Array.from({ length: 40 }, (_, index) => {
    const day = new Date(Date.UTC(2025, 0, 1 + index)).toISOString().slice(0, 10);
    return [day, 15 + index * 0.25];
  });
  const digest = "d".repeat(64);
  return {
    artifact: {
      id: "artifact-margin-chart",
      kind: "chart",
      title: "Gross Margin Trend",
      current_revision: 1,
      created_at_ms: 1_750_000_000_000,
      updated_at_ms: 1_750_000_000_000,
      chat_session_id: threadId,
    },
    revision: {
      artifact_id: "artifact-margin-chart",
      revision: 1,
      digest,
      created_at_ms: 1_750_000_000_000,
      source_message_id: "msg-1",
      payload: {
        kind: "chart",
        schema: CHART_SCHEMA,
        chart: {
          dataset_id: "ds-margin",
          dataset_digest: digest,
          view: {
            kind: "line",
            x: "date",
            y: ["margin"],
            semantic_types: { date: "Date", margin: "Percent" },
            color: null,
            title: "Gross Margin Trend",
            subtitle: null,
          },
          studies: [],
          drawings: [],
          custom_series: [],
          note: null,
        },
      },
    },
    chart_dataset: {
      id: "ds-margin",
      columns: [
        { id: "date", label: "Date", kind: "date" },
        { id: "margin", label: "Gross Margin", kind: "number" },
      ],
      rows,
      lineage: { kind: "agent_authored", upstream_receipts: [] },
      digest,
    },
  } as ChatArtifactView;
}

async function openWithChartInSidePanel(
  threadId: string,
  artifactView: ChatArtifactView,
) {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const loupistId = "loupist-quality";
  await bridge.workspaceUiWrite({
    version: 1,
    open: true,
    placement: "side",
    width: 540,
    height: 360,
    sessions: [
      {
        loupist_id: loupistId,
        thread_id: threadId,
        active_tab_id: "work",
        tabs: [
          {
            id: "work",
            kind: "work",
            selection: {
              kind: "artifact",
              producer_thread_id: threadId,
              artifact_id: artifactView.artifact.id,
              revision: artifactView.revision.revision,
              digest: artifactView.revision.digest,
              pinned: false,
            },
            artifact_thread_id: threadId,
            artifact: {
              artifact_id: artifactView.artifact.id,
              kind: "chart",
              title: artifactView.artifact.title,
              revision: artifactView.revision.revision,
              digest: artifactView.revision.digest,
            },
          },
        ],
      },
    ],
  });
  vi.spyOn(bridge, "chatArtifactRead").mockResolvedValue(artifactView);
  if (threadId === "thread-margin") {
    await openApp(bridge);
  } else {
    render(<App bridge={bridge} />);
    await screen.findByRole("heading", { name: "Bot" });
  }
  const panel = await screen.findByLabelText("Side panel");
  return { bridge, panel };
}

describe("Composer typing performance with open side-panel charts", () => {
  beforeEach(() => {
    renderCounts.workspacePanel = 0;
    renderCounts.artifactChart = 0;
    renderCounts.financialChart = 0;
    renderCounts.analyticChart = 0;
    renderCounts.conversation = 0;
    klineInit.mockClear();
    klineInstance.resize.mockClear();
    klineInstance.setStyles.mockClear();
    klineInstance.setBarSpace.mockClear();
    vegaEmbedSpy.mockClear();
    vegaResizeSpy.mockClear();
  });

  it("triggers 0 chart/panel/conversation re-renders and 0 dataset/date recomputations per keystroke on a research session with a financial chart open", async () => {
    const user = userEvent.setup();
    const chartView = makeCandlestickArtifact("thread-margin", 120);
    const { bridge, panel } = await openWithChartInSidePanel("thread-margin", chartView);
    await within(panel).findByRole("group", { name: "Interactive financial chart" });
    await waitFor(() => expect(klineInit).toHaveBeenCalledTimes(1));

    const datasetRowsSpy = vi.spyOn(datasetModule, "datasetRows");
    const formatDateSpy = vi.spyOn(formatModule, "formatDate");

    const before = {
      workspacePanel: renderCounts.workspacePanel,
      artifactChart: renderCounts.artifactChart,
      financialChart: renderCounts.financialChart,
      conversation: renderCounts.conversation,
      klineInit: klineInit.mock.calls.length,
      klineResize: klineInstance.resize.mock.calls.length,
      klineSetStyles: klineInstance.setStyles.mock.calls.length,
      datasetRows: datasetRowsSpy.mock.calls.length,
      formatDate: formatDateSpy.mock.calls.length,
    };

    const composer = screen.getByRole("textbox", { name: "Message Loupist" });
    await user.type(composer, "Analyze Q4 margin trend");

    expect(composer).toHaveValue("Analyze Q4 margin trend");
    const deltas = {
      workspacePanel: renderCounts.workspacePanel - before.workspacePanel,
      artifactChart: renderCounts.artifactChart - before.artifactChart,
      financialChart: renderCounts.financialChart - before.financialChart,
      conversation: renderCounts.conversation - before.conversation,
      klineInit: klineInit.mock.calls.length - before.klineInit,
      klineResize: klineInstance.resize.mock.calls.length - before.klineResize,
      klineSetStyles: klineInstance.setStyles.mock.calls.length - before.klineSetStyles,
      datasetRows: datasetRowsSpy.mock.calls.length - before.datasetRows,
      formatDate: formatDateSpy.mock.calls.length - before.formatDate,
    };
    expect(deltas).toEqual({
      workspacePanel: 0,
      artifactChart: 0,
      financialChart: 0,
      conversation: 0,
      klineInit: 0,
      klineResize: 0,
      klineSetStyles: 0,
      datasetRows: 0,
      formatDate: 0,
    });

    // Draft persistence and reload still work cleanly after unmount/remount.
    cleanup();
    render(<App bridge={bridge} />);
    expect(await screen.findByDisplayValue("Analyze Q4 margin trend")).toBeVisible();
  });

  it("triggers 0 chart/panel/conversation re-renders per keystroke on Bot with an analytic chart open", async () => {
    const user = userEvent.setup();
    const chartView = makeAnalyticArtifact("home-loupist-quality");
    const { panel } = await openWithChartInSidePanel("home-loupist-quality", chartView);
    await within(panel).findByLabelText("Interactive analytic chart");
    await waitFor(() => expect(vegaEmbedSpy).toHaveBeenCalledTimes(1));

    const datasetRowsSpy = vi.spyOn(datasetModule, "datasetRows");
    const before = {
      workspacePanel: renderCounts.workspacePanel,
      artifactChart: renderCounts.artifactChart,
      analyticChart: renderCounts.analyticChart,
      conversation: renderCounts.conversation,
      vegaEmbed: vegaEmbedSpy.mock.calls.length,
      vegaResize: vegaResizeSpy.mock.calls.length,
      datasetRows: datasetRowsSpy.mock.calls.length,
    };

    const composer = screen.getByRole("textbox", { name: "Message Loupist" });
    await user.type(composer, "Compare gross margin vs peers");

    expect(composer).toHaveValue("Compare gross margin vs peers");
    const deltas = {
      workspacePanel: renderCounts.workspacePanel - before.workspacePanel,
      artifactChart: renderCounts.artifactChart - before.artifactChart,
      analyticChart: renderCounts.analyticChart - before.analyticChart,
      conversation: renderCounts.conversation - before.conversation,
      vegaEmbed: vegaEmbedSpy.mock.calls.length - before.vegaEmbed,
      vegaResize: vegaResizeSpy.mock.calls.length - before.vegaResize,
      datasetRows: datasetRowsSpy.mock.calls.length - before.datasetRows,
    };
    expect(deltas).toEqual({
      workspacePanel: 0,
      artifactChart: 0,
      analyticChart: 0,
      conversation: 0,
      vegaEmbed: 0,
      vegaResize: 0,
      datasetRows: 0,
    });
  });

  it("preserves sidebar draft dot, chat switching, Ask about range, and sending with a chart open", async () => {
    const user = userEvent.setup();
    const chartView = makeCandlestickArtifact("thread-margin", 30);
    const { bridge, panel } = await openWithChartInSidePanel("thread-margin", chartView);
    await within(panel).findByRole("group", { name: "Interactive financial chart" });
    const chatSend = vi.spyOn(bridge, "chatSend");

    const composer = screen.getByRole("textbox", { name: "Message Loupist" });
    await user.type(composer, "Check support level");

    // Sidebar draft indicator reflects the unsent draft without re-rendering the open chart.
    const marginRow = screen.getByRole("button", { name: "How should we read the margin decline?" });
    expect(marginRow.querySelector(".loupist-draft-dot")).toBeInTheDocument();

    // Switching to Bot and back restores the unsent draft cleanly.
    await user.click(screen.getByRole("button", { name: "Bot" }));
    await screen.findByRole("heading", { name: "Bot" });
    expect(screen.getByRole("textbox", { name: "Message Loupist" })).toHaveValue("");
    await user.click(screen.getByRole("button", { name: "How should we read the margin decline?" }));
    await screen.findByRole("heading", { name: "How should we read the margin decline?" });
    expect(screen.getByRole("textbox", { name: "Message Loupist" })).toHaveValue("Check support level");

    // Chart interactivity ("Ask about range") and sending still work cleanly.
    const activePanel = await screen.findByLabelText("Side panel");
    await within(activePanel).findByRole("group", { name: "Interactive financial chart" });
    await user.click(within(activePanel).getByRole("button", { name: "Ask about range" }));
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(chatSend).toHaveBeenCalledTimes(1));
    expect(chatSend.mock.calls[0]?.[0].prompt).toContain("Check support level");
    expect(chatSend.mock.calls[0]?.[0].prompt).toContain("2025-01-01");
    expect(chatSend.mock.calls[0]?.[0].prompt).toContain("2025-01-30");
    expect(chatSend.mock.calls[0]?.[0].selected_artifact).toMatchObject({
      artifact_id: "artifact-price-chart",
      revision: 1,
    });
  });

  it("ignores redundant ResizeObserver callbacks when chart container dimensions are unchanged", async () => {
    const callbacks: ResizeObserverCallback[] = [];
    class CapturingResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        callbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", CapturingResizeObserver);
    let width = 480;
    let height = 320;
    const widthSpy = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => width);
    const heightSpy = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => height);
    try {
      const chartView = makeCandlestickArtifact("thread-margin", 10);
      const { panel } = await openWithChartInSidePanel("thread-margin", chartView);
      await within(panel).findByRole("group", { name: "Interactive financial chart" });
      await waitFor(() => expect(klineInit).toHaveBeenCalledTimes(1));

      const beforeResize = klineInstance.resize.mock.calls.length;
      // Same size: must be a no-op.
      act(() => {
        for (const cb of callbacks) cb([], {} as ResizeObserver);
      });
      expect(klineInstance.resize.mock.calls.length - beforeResize).toBe(0);

      // Actual size change: must resize the chart once.
      width = 620;
      act(() => {
        for (const cb of callbacks) cb([], {} as ResizeObserver);
      });
      expect(klineInstance.resize.mock.calls.length - beforeResize).toBe(1);
    } finally {
      widthSpy.mockRestore();
      heightSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
