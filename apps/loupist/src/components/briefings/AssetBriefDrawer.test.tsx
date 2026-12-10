import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "@/i18n";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { commandError } from "../../bridge/mock/commandError";
import { mockSavedRead } from "../../bridge/mock/assets";
import { MOCK_LOUPISTS } from "../../bridge/mock/fixtures";
import { OpenProvider } from "../navigation/Open";
import { installTasks } from "../../test/attention";
import type { GraphClaim, GraphEdge } from "../../contracts/knowledge";
import type { ChatThread, LoupistSummary, ScheduledTaskListItem } from "../../types";
import { AssetBriefDrawer, openRequest } from "./AssetBriefDrawer";

const loupist: LoupistSummary = { ...MOCK_LOUPISTS[0]!, name: "Bot" };
const SAMSUNG = {
  name: "삼성전자",
  ticker: "005930",
  exchange: "KP",
  figi: "BBG000FV67Q4",
  securityType: "Common Stock",
};
const NVIDIA = {
  name: "NVIDIA CORP",
  ticker: "NVDA",
  exchange: "US",
  figi: "BBG000BBJQV0",
  securityType: "Common Stock",
};

function makeTask(patch: Partial<ScheduledTaskListItem>): ScheduledTaskListItem {
  return {
    id: "task-1",
    loupist_id: loupist.id,
    kind: "custom",
    title: "Price band watch",
    prompt: "",
    revision: 1,
    status: "active",
    awaiting_confirmation: false,
    schedule: { kind: "daily", hour: 9, minute: 0, timezone: "Asia/Seoul" },
    target: { kind: "new_chat" },
    session_thread_id: null,
    model_profile_id: "",
    thinking_level: "",
    run_options: {},
    use_memory: true,
    update_memory: false,
    next_run_at_ms: null,
    last_run_at_ms: null,
    created_at_ms: 0,
    updated_at_ms: 0,
    last_error: null,
    latest_run: null,
    ...patch,
  };
}

afterEach(async () => {
  cleanup();
  Reflect.deleteProperty(window.navigator, "onLine");
  if (i18n.language !== "en") {
    await act(async () => {
      await i18n.changeLanguage("en");
    });
  }
});

describe("AssetBriefDrawer", () => {
  it("resizes the docked brief by dragging or keyboard and resets its saved width", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const asset = bridge.assets.installAsset(NVIDIA);
    const props = { bridge, loupist, target: { loupistId: loupist.id, assetId: asset.assetId }, onClose: vi.fn() };
    const pref = "loupist.panelWidth.followingAssetBrief";
    const { rerender } = render(<AssetBriefDrawer {...props} dockedShellWidth={1200} />);
    const drawer = screen.getByTestId("asset-brief-drawer");
    await within(drawer).findByRole("heading", { name: NVIDIA.name });
    const handle = within(drawer).getByRole("separator", { name: "Resize asset brief" });
    expect(handle).toHaveAttribute("aria-controls", drawer.id);
    const pointer = (el: Element | Window, type: string, clientX: number) =>
      fireEvent(el, Object.assign(new MouseEvent(type, { clientX, bubbles: true }), { pointerId: 1 }));
    pointer(handle, "pointerdown", 650);
    pointer(window, "pointermove", 550);
    await waitFor(() => expect(drawer).toHaveStyle({ width: "520px" }));
    pointer(window, "pointerup", 550);
    expect(localStorage.getItem(pref)).toBe("520");
    expect(props.onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(drawer).toHaveStyle({ width: "544px" });
    rerender(<AssetBriefDrawer {...props} />);
    expect(within(drawer).queryByRole("separator")).toBeNull();
    expect(drawer.style.width).toBe("");
    rerender(<AssetBriefDrawer {...props} dockedShellWidth={900} />);
    expect(drawer).toHaveStyle({ width: "380px" });
    rerender(<AssetBriefDrawer {...props} dockedShellWidth={1200} />);
    expect(drawer).toHaveStyle({ width: "544px" });
    fireEvent.doubleClick(handle);
    expect(drawer).toHaveStyle({ width: "420px" });
    expect(localStorage.getItem(pref)).toBeNull();
  });

  it("keeps the Korean display name while stored asset and alias reads settle", async () => {
    await act(async () => { await i18n.changeLanguage("ko"); });
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const asset = bridge.assets.installAsset({ ...SAMSUNG, name: "SAMSUNG ELECTRONICS CO LTD" });
    const page = await bridge.assetPageGet({ loupistId: loupist.id, assetId: asset.assetId });
    vi.spyOn(bridge, "assetPageGet").mockResolvedValue({ ...page, entityId: "samsung" });
    const map = await bridge.knowledgeMap({ loupistId: loupist.id, maxNodes: 1000 });
    let resolveFirstRead!: (value: typeof map) => void;
    const firstRead = new Promise<typeof map>(resolve => { resolveFirstRead = resolve; });
    let rejectRefresh!: (reason: Error) => void;
    const refresh = new Promise<typeof map>((_, reject) => { rejectRefresh = reject; });
    const mapRead = vi.spyOn(bridge, "knowledgeMap")
      .mockReturnValueOnce(firstRead)
      .mockReturnValueOnce(refresh);

    render(
      <OpenProvider open={vi.fn(async () => undefined)}>
        <AssetBriefDrawer bridge={bridge} loupist={loupist}
          target={{ loupistId: loupist.id, assetId: asset.assetId, name: SAMSUNG.name }} onClose={vi.fn()} />
      </OpenProvider>,
    );
    const heading = () => within(screen.getByTestId("asset-brief-drawer")).getByRole("heading", { level: 2 });
    await waitFor(() => expect(bridge.assetPageGet).toHaveBeenCalledTimes(1));
    expect(heading()).toHaveAccessibleName(SAMSUNG.name);
    await act(async () => {
      resolveFirstRead({
        ...map,
        nodes: [{ id: "samsung", kind: "entity", label: "Samsung Electronics", localNames: [SAMSUNG.name], degree: 0, watched: true }],
      });
    });
    expect(screen.getByTestId("asset-brief-drawer")).not.toHaveAttribute("aria-busy");
    expect(heading()).toHaveAccessibleName(SAMSUNG.name);

    act(() => bridge.assets.changed());
    await waitFor(() => expect(mapRead).toHaveBeenCalledTimes(2));
    expect(heading()).toHaveAccessibleName(SAMSUNG.name);
    await act(async () => { rejectRefresh(new Error("Map temporarily unavailable")); });
    expect(heading()).toHaveAccessibleName(SAMSUNG.name);
  });

  it("builds openRequest from assetId first and falls back to ticker", () => {
    expect(openRequest({ loupistId: "lou", assetId: "ast-1", ticker: "NVDA" })).toEqual({
      loupistId: "lou",
      assetId: "ast-1",
    });
    expect(openRequest({ loupistId: "lou", ticker: "005930" })).toEqual({
      loupistId: "lou",
      ticker: "005930",
    });
  });

  it("renders a Korean equity header, price, stale receipt, and zero Figures matrix", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const figuresSpy = vi.spyOn(bridge, "knowledgeEntityFigures");
    const asset = bridge.assets.installAsset(SAMSUNG);
    bridge.assets.installPrice(loupist.id, asset.assetId, {
      price: {
        value: 58_400,
        currency: "KRW",
        currencySource: "result",
        date: "2026-12-04",
        kind: "close",
        provider: "kis",
        sourceUrl: null,
        dataset: { dataset_id: "ds-krx", revision: 2, digest: "d-krx" },
      },
      savedRead: mockSavedRead("failed", "kis", false),
      points: [
        { value: 57_000, close: 57_000, date: "2026-12-03" },
        { value: 58_400, close: 58_400, date: "2026-12-04" },
      ],
    });
    Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => false });

    render(
      <OpenProvider open={vi.fn(async () => undefined)}>
        <AssetBriefDrawer
          bridge={bridge}
          loupist={loupist}
          target={{ loupistId: loupist.id, assetId: asset.assetId, name: SAMSUNG.name }}
          onClose={vi.fn()}
          onAsk={vi.fn()}
        />
      </OpenProvider>,
    );

    const drawer = await screen.findByTestId("asset-brief-drawer");
    expect(within(drawer).getByRole("heading", { level: 2, name: "삼성전자" })).toBeVisible();
    expect(await within(drawer).findByText("₩58,400")).toBeVisible();
    expect(drawer).not.toHaveTextContent("AI can be wrong. Not a licensed financial adviser.");
    expect(drawer.querySelector(".asset-drawer-meta")).toHaveTextContent("005930");
    expect(within(drawer).getByText(/Not refreshed/)).toBeVisible();
    expect(within(drawer).getByText("You're offline. Showing the stored price.")).toBeVisible();
    expect(drawer.querySelector("table")).toBeNull();
    expect(drawer.querySelector(".figures-scroll")).toBeNull();
    expect(figuresSpy).not.toHaveBeenCalled();

    const user = userEvent.setup();
    await user.click(drawer.querySelector<HTMLElement>(".asset-drawer-quote .loupist-citation")!);
    const receipt = await screen.findByRole("dialog");
    expect(within(receipt).getByText("Korea Investment & Securities")).toBeVisible();
    expect(within(receipt).getByText(/The latest read from .* failed\. This is the last price it read\./)).toBeVisible();
  });

  it("renders a recovered KOSDAQ quote in won instead of an unknown currency", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const asset = bridge.assets.installAsset({
      name: "동진쎄미켐",
      ticker: "005290",
      exchange: "kosdaq",
      exchangeName: "kosdaq",
      securityType: "Common Stock",
    });
    bridge.assets.installPrice(loupist.id, asset.assetId, {
      price: {
        value: 35_700,
        currency: "KRW",
        currencySource: "listing",
        date: "2026-12-09",
        provider: "kis",
        sourceUrl: null,
        dataset: { dataset_id: "fixture", revision: 1, digest: "fixture" },
      },
      savedRead: mockSavedRead("ready", "kis", false),
    });

    render(
      <OpenProvider open={vi.fn(async () => undefined)}>
        <AssetBriefDrawer
          bridge={bridge}
          loupist={loupist}
          target={{ loupistId: loupist.id, assetId: asset.assetId, name: "동진쎄미켐" }}
          onClose={vi.fn()}
        />
      </OpenProvider>,
    );

    const drawer = await screen.findByTestId("asset-brief-drawer");
    expect(await within(drawer).findByText("₩35,700")).toBeVisible();
    expect(drawer).not.toHaveTextContent("통화 미상");
    expect(drawer).not.toHaveTextContent("Currency unknown");
    const meta = drawer.querySelector(".asset-drawer-meta");
    expect(meta).toHaveTextContent(/005290 · KOSDAQ SE/);
    expect(meta?.textContent ?? "").not.toMatch(/kosdaq/);
  });

  it.each([
    ["en", "Currency unknown"],
    ["ko", "통화 미상"],
  ] as const)("shows a unitless KOSDAQ index level without an unknown currency in %s", async (locale, unknown) => {
    await i18n.changeLanguage(locale);
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const asset = bridge.assets.installAsset({
      name: "KOSDAQ Index",
      ticker: "KOSDAQ",
      exchange: "KQ",
      securityType: "Index",
    });
    bridge.assets.installPrice(loupist.id, asset.assetId, {
      price: {
        value: 921.34,
        currency: null,
        currencySource: "none",
        date: "2026-12-09",
        provider: "kis",
        sourceUrl: null,
        dataset: { dataset_id: "fixture", revision: 1, digest: "fixture" },
      },
      savedRead: mockSavedRead("ready", "kis", false),
    });
    const user = userEvent.setup();
    render(
      <OpenProvider open={vi.fn(async () => undefined)}>
        <AssetBriefDrawer
          bridge={bridge}
          loupist={loupist}
          target={{ loupistId: loupist.id, assetId: asset.assetId, name: "KOSDAQ Index" }}
          onClose={vi.fn()}
        />
      </OpenProvider>,
    );
    const drawer = await screen.findByTestId("asset-brief-drawer");
    expect(await within(drawer).findByText("921.34")).toBeVisible();
    expect(drawer).not.toHaveTextContent(unknown);
    expect(drawer.querySelector("[data-price-currency=unknown]")).toBeNull();
    await user.click(drawer.querySelector<HTMLElement>(".asset-drawer-quote .loupist-citation")!);
    const receipt = await screen.findByRole("dialog");
    expect(receipt).toHaveTextContent("921.34");
    expect(receipt).not.toHaveTextContent(unknown);
    expect(receipt.querySelector("[data-price-currency=unknown]")).toBeNull();
  });

  it.each([
    ["en", "Currency unknown"],
    ["ko", "통화 미상"],
  ] as const)("still marks an equity quote with no currency as unknown in %s", async (locale, unknown) => {
    await i18n.changeLanguage(locale);
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const asset = bridge.assets.installAsset({
      name: "Hanul Precision",
      ticker: "HNP",
      exchange: "KS",
      securityType: "Common Stock",
    });
    bridge.assets.installPrice(loupist.id, asset.assetId, {
      price: {
        value: 39920,
        currency: null,
        currencySource: "none",
        date: "2026-12-09",
        provider: "kis",
        sourceUrl: null,
        dataset: { dataset_id: "fixture", revision: 1, digest: "fixture" },
      },
      savedRead: mockSavedRead("ready", "kis", false),
    });
    render(
      <OpenProvider open={vi.fn(async () => undefined)}>
        <AssetBriefDrawer
          bridge={bridge}
          loupist={loupist}
          target={{ loupistId: loupist.id, assetId: asset.assetId, name: "Hanul Precision" }}
          onClose={vi.fn()}
        />
      </OpenProvider>,
    );
    const drawer = await screen.findByTestId("asset-brief-drawer");
    const unknownLabel = await within(drawer).findByText(unknown);
    expect(unknownLabel).toHaveAttribute("data-price-currency", "unknown");
    expect(drawer).toHaveTextContent("39,920");
  });

  it("renders a US equity without stored price, and supports Ask, Follow toggle, and Not this company", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const figuresSpy = vi.spyOn(bridge, "knowledgeEntityFigures");
    const asset = bridge.assets.installAsset(NVIDIA);
    bridge.assets.install(loupist.id, asset.assetId, { entityId: "ent-nvda" });
    vi.spyOn(bridge, "assetEntitySet");
    const onAsk = vi.fn();
    const onChanged = vi.fn();
    const user = userEvent.setup();

    render(
      <OpenProvider open={vi.fn(async () => undefined)}>
        <AssetBriefDrawer
          bridge={bridge}
          loupist={loupist}
          target={{ loupistId: loupist.id, assetId: asset.assetId, name: NVIDIA.name }}
          onClose={vi.fn()}
          onAsk={onAsk}
          onChanged={onChanged}
        />
      </OpenProvider>,
    );

    const drawer = await screen.findByTestId("asset-brief-drawer");
    expect(drawer.querySelector("[data-price-date]")).toBeNull();
    expect(figuresSpy).not.toHaveBeenCalled();

    await user.click(await within(drawer).findByRole("button", { name: "Ask Bot" }));
    expect(onAsk).toHaveBeenCalledWith(
      "Give me a quick update on NVIDIA CORP (NVDA): latest news, key developments, and what to watch next.",
    );

    await user.click(within(drawer).getByRole("button", { name: "More options for NVIDIA CORP" }));
    await user.click(await screen.findByRole("menuitem", { name: "Not this company" }));
    await waitFor(() => expect(bridge.assetEntitySet).toHaveBeenCalledWith({
      loupistId: loupist.id,
      assetId: asset.assetId,
      entityId: null,
    }));
    expect(onChanged).toHaveBeenCalled();

    // Unfollow without daily task, then re-follow, verifying unmistakable toggle state.
    const followBtn = within(drawer).getByRole("button", { name: "Following" });
    expect(followBtn).toHaveAttribute("aria-pressed", "true");
    expect(followBtn).toHaveAttribute("data-followed", "true");
    await user.click(followBtn);
    await waitFor(() => {
      const btn = within(drawer).getByRole("button", { name: "Follow" });
      expect(btn).toBeVisible();
      expect(btn).toHaveAttribute("aria-pressed", "false");
      expect(btn).not.toHaveAttribute("data-followed");
    });
    await user.click(within(drawer).getByRole("button", { name: "Follow" }));
    await waitFor(() => expect(within(drawer).getByRole("button", { name: "Following" })).toHaveAttribute("data-followed", "true"));
  });

  it("opens UnfollowDailyDialog when stopping an asset with an active Track daily job", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const asset = bridge.assets.installAsset(NVIDIA);
    const daily = makeTask({
      id: "daily-nvda",
      kind: "learning" as ScheduledTaskListItem["kind"],
      preset: "asset-daily",
      title: "Track daily",
      subjects: [{ asset: asset.assetId }],
    });
    installTasks(bridge, [daily]);
    const pauseSpy = vi.spyOn(bridge, "scheduledTaskSetStatus");
    const user = userEvent.setup();

    render(
      <OpenProvider open={vi.fn(async () => undefined)}>
        <AssetBriefDrawer
          bridge={bridge}
          loupist={loupist}
          target={{ loupistId: loupist.id, assetId: asset.assetId }}
          onClose={vi.fn()}
        />
      </OpenProvider>,
    );

    const drawer = await screen.findByTestId("asset-brief-drawer");
    const followToggle = within(drawer).getByRole("button", { name: "Following" });
    await waitFor(() => expect(followToggle).not.toHaveAttribute("aria-disabled", "true"));
    await user.click(followToggle);
    const dialog = await screen.findByRole("dialog", { name: "Stop following NVIDIA CORP?" });
    await user.click(within(dialog).getByRole("button", { name: "Stop following" }));
    await waitFor(() => expect(pauseSpy).toHaveBeenCalledWith(expect.objectContaining({ task_id: "daily-nvda", status: "paused" })));
    await waitFor(() => expect(within(drawer).getByRole("button", { name: "Follow" })).toBeVisible());
  });

  it("localizes the Track daily job and its automatically titled session in Korean", async () => {
    await i18n.changeLanguage("ko");
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const asset = bridge.assets.installAsset(SAMSUNG);
    const daily = await bridge.scheduledTaskFromPreset({ loupistId: loupist.id, preset: "asset-daily", subject: { asset: asset.assetId } });
    const thread = await bridge.chatCreate({ loupist_id: loupist.id, title: daily.title });
    const renamed = await bridge.chatCreate({ loupist_id: loupist.id, title: "Track 삼성전자 earnings" });
    const request = {
      id: "scheduled-request", role: "user", content: daily.prompt, status: "complete", created_at: new Date().toISOString(),
      scheduled: { task_id: daily.id, task_title: daily.title, task_kind: "learning", run_id: "daily-run" },
    } satisfies ChatThread["messages"][number];
    installTasks(bridge, [{ ...daily, session_thread_id: thread.id, latest_run: null }]);
    render(<OpenProvider open={vi.fn(async () => undefined)}><AssetBriefDrawer
      bridge={bridge} loupist={loupist} target={{ loupistId: loupist.id, assetId: asset.assetId }} onClose={vi.fn()}
      threads={[{ ...thread, messages: [request] }, { ...renamed, messages: [request] }]}
    /></OpenProvider>);

    const drawer = await screen.findByTestId("asset-brief-drawer");
    await waitFor(() => expect(within(drawer).getAllByText("삼성전자 일일 추적")).toHaveLength(2));
    expect(within(drawer).getByText("Track 삼성전자 earnings")).toBeVisible();
    expect(within(drawer).queryByText(daily.title)).toBeNull();
  });

  it.each([
    ["en", "Added", "Ended (Nov 29, 2026)", "Disputed"],
    ["ko", "추가", "종료 (2026년 11월 29일)", "출처 엇갈림"],
  ])("distinguishes World change statuses for the same fact in %s", async (locale, added, ended, disputed) => {
    await i18n.changeLanguage(locale);
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const asset = bridge.assets.installAsset(SAMSUNG);
    const basePage = await bridge.assetPageGet({ loupistId: loupist.id, assetId: asset.assetId });
    const proposition = "Hanul supplies Morrow under an exclusive contract.";
    vi.spyOn(bridge, "assetPageGet").mockResolvedValue({
      ...basePage,
      sinceRead: {
        counts: { added: 1, ended: 1, disputed: 1 },
        changes: ["added", "ended", "disputed"].map(kind => ({
          kind,
          claimId: "same-fact",
          proposition,
          invalidAt: kind === "ended" ? { precision: "day", value: "2026-11-29" } : null,
          source: { publicationTime: "2026-11-30" },
        })),
        lens: [], pending: 0, failed: 0, capped: false, next: "",
      },
    });
    render(<AssetBriefDrawer bridge={bridge} loupist={loupist} target={{ loupistId: loupist.id, assetId: asset.assetId }} onClose={vi.fn()} />);

    const drawer = await screen.findByTestId("asset-brief-drawer");
    const rows = (await within(drawer).findAllByText(proposition)).map(text => text.closest("li"));
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent(`${added} · ${proposition}`);
    expect(rows[1]).toHaveTextContent(`${ended} · ${proposition}`);
    expect(rows[2]).toHaveTextContent(`${disputed} · ${proposition}`);
  });

  it.each([
    ["en", "Ended (Oct 1, 2024)", "Disputed", "Withdrawn", "Oct 22, 2024"],
    ["ko", "종료 (2024년 10월 1일)", "출처 엇갈림", "철회", "2024년 10월 22일"],
  ])("keeps World graph fact statuses with an empty change feed in %s", async (locale, ended, disputed, withdrawn, published) => {
    await i18n.changeLanguage(locale);
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const asset = bridge.assets.installAsset(SAMSUNG);
    const basePage = await bridge.assetPageGet({ loupistId: loupist.id, assetId: asset.assetId });
    const { recordId, revisionId, revisionDigest } = (await bridge.knowledgeCatalog({ loupistId: loupist.id })).worlds[0]!;
    const entityId = "ent-samsung";
    vi.spyOn(bridge, "assetPageGet").mockResolvedValue({
      ...basePage, entityId,
      sinceRead: { counts: {}, changes: [], lens: [], pending: 0, failed: 0, capped: false, next: "" },
    });
    const endDate = { precision: "date", value: "2024-10-01" } as const;
    const facts = [
      { proposition: "Samsung supplies Hanul.", status: "active", invalidAt: null, label: "" },
      { proposition: "Samsung supplies Morrow.", status: "active", invalidAt: endDate, label: ended },
      { proposition: "Samsung supplies Alpine.", status: "disputed", invalidAt: endDate, label: disputed },
      { proposition: "Samsung supplies Northwind.", status: "withdrawn", invalidAt: null, label: withdrawn },
    ] as const;
    const endpoints: GraphClaim["endpoints"] = [{ nodeId: entityId, role: "subject" }];
    const edges: GraphEdge[] = facts.map(({ proposition, status, invalidAt }, index) => {
      const claim: GraphClaim = {
        id: `claim-${index}`, proposition, status, invalidAt, endpoints,
        attribution: "Supplier filing", relation: "supplies", qualifiers: [], evidence: [],
        recordedAtMs: null, publicationTime: { precision: "date", value: "2024-10-22" },
        effectiveTime: null, validAt: null, expiredAt: null,
      };
      return { id: claim.id, relation: claim.relation, status, endpoints, claim };
    });
    vi.spyOn(bridge, "knowledgeWorldQuery").mockResolvedValue({
      recordId, revisionId, revisionDigest, edges,
      nodes: [{ id: entityId, name: "삼성전자", kind: "company", aliases: [], description: "", sourceRole: "", properties: {} }],
      coverage: "sealed_snapshot", indexingState: "snapshot_only", nextCursor: null,
      truncated: false, appliedCursor: null, originLabel: "", sourceTargets: {},
      scan: { strategy: "scan", nodesScanned: 1, claimsScanned: edges.length },
    });

    render(<AssetBriefDrawer bridge={bridge} loupist={loupist} target={{ loupistId: loupist.id, assetId: asset.assetId }} onClose={vi.fn()} />);

    const drawer = await screen.findByTestId("asset-brief-drawer");
    for (const { proposition, label } of facts) {
      const text = await within(drawer).findByText(proposition);
      expect(text.textContent).toBe(label ? `${label} · ${proposition}` : proposition);
      expect(within(text.closest("li")!).getByText(published)).toBeVisible();
    }
  });

  it("renders Agent Brief content with World facts, sinceRead source chips, Verdict Undo, and View in World", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const asset = bridge.assets.installAsset(SAMSUNG);
    const basePage = await bridge.assetPageGet({ loupistId: loupist.id, assetId: asset.assetId });
    const richPage = {
      ...basePage,
      entityId: "ent-samsung",
      map: { entityId: "ent-samsung", suppliers: 3, customers: 5 },
      read: {
        verdict: "holding" as const,
        since: "2026-12-03",
        started: false,
        latestMove: {
          moveId: "mv-1",
          assetId: asset.assetId,
          from: "weakening" as const,
          to: "holding" as const,
          factDate: "2026-12-03",
          reason: "HBM3E qualification stays on schedule.",
          actor: "loupist" as const,
          atMs: Date.parse("2026-12-03T10:00:00Z"),
          undone: false,
          evidence: [],
          seenAtMs: Date.parse("2026-12-03T10:05:00Z"),
        },
        undoMoveId: "undo-1",
      },
      sinceRead: {
        counts: { added: 1 },
        changes: [
          {
            kind: "added" as const,
            claimId: "chg-1",
            proposition: "Q4 foundry utilization recovered above 75%.",
            validAt: "2026-12-02",
            invalidAt: null,
            source: {
              title: "DART Q4 Disclosure",
              publicationTime: "2026-12-02",
              readArgs: { recordId: "rec-dart", revisionId: "rev-1", spanId: "span-9" },
            },
          },
        ],
        lens: [],
        pending: 0,
        failed: 0,
        capped: false,
        next: "",
      },
    };
    vi.spyOn(bridge, "assetPageGet").mockResolvedValue(richPage);
    vi.spyOn(bridge, "assetVerdictUndo").mockResolvedValue({
      ...richPage,
      read: { ...richPage.read, verdict: "weakening", undoMoveId: undefined },
    });
    vi.spyOn(bridge, "knowledgeCatalog").mockResolvedValue({
      worlds: [{ recordId: "world-1", revisionId: "wrev-1" }],
      sources: [],
    } as never);
    vi.spyOn(bridge, "knowledgeWorldQuery").mockResolvedValue({
      nodes: [
        {
          id: "ent-samsung",
          kind: "company",
          label: "삼성전자",
          aliases: ["Samsung Electronics"],
          description: "Global memory semiconductor and foundry leader.",
        },
      ],
      edges: [
        {
          id: "edge-1",
          relation: "invests_in",
          endpoints: [
            { nodeId: "ent-samsung", role: "subject" },
            { nodeId: "ent-hbm", role: "object" },
          ],
          claim: {
            id: "cl-1",
            proposition: "DS division capex focuses on advanced DRAM nodes.",
            recordedAtMs: Date.parse("2026-12-01T00:00:00Z"),
            evidence: [],
          },
        },
      ],
      sourceTargets: {},
    } as never);

    const onOpenSource = vi.fn();
    const onOpenMap = vi.fn();
    const user = userEvent.setup();

    render(
      <OpenProvider open={vi.fn(async () => undefined)}>
        <AssetBriefDrawer
          bridge={bridge}
          loupist={loupist}
          target={{ loupistId: loupist.id, assetId: asset.assetId }}
          onClose={vi.fn()}
          onOpenSource={onOpenSource}
          onOpenMap={onOpenMap}
        />
      </OpenProvider>,
    );

    const drawer = await screen.findByTestId("asset-brief-drawer");
    expect(await within(drawer).findByText("Global memory semiconductor and foundry leader.")).toBeVisible();
    expect(within(drawer).getByText("Q4 foundry utilization recovered above 75%.")).toBeVisible();
    expect(within(drawer).getByText("DS division capex focuses on advanced DRAM nodes.")).toBeVisible();

    await user.click(within(drawer).getByRole("button", { name: "DART Q4 Disclosure" }));
    expect(onOpenSource).toHaveBeenCalledWith("rec-dart", expect.objectContaining({ recordId: "rec-dart" }));

    await user.click(within(drawer).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(bridge.assetVerdictUndo).toHaveBeenCalledWith({
      loupistId: loupist.id,
      assetId: asset.assetId,
      moveId: "undo-1",
    }));

    await user.click(within(drawer).getByRole("button", { name: /View in World/ }));
    expect(onOpenMap).toHaveBeenCalledWith("ent-samsung");
  });

  it("shows autonomous research empty state (never user thesis framing) and building state", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const asset = bridge.assets.installAsset(SAMSUNG);
    const onAsk = vi.fn();
    const user = userEvent.setup();

    const { rerender } = render(
      <OpenProvider open={vi.fn(async () => undefined)}>
        <AssetBriefDrawer
          bridge={bridge}
          loupist={loupist}
          target={{ loupistId: loupist.id, assetId: asset.assetId }}
          mapProcessing={{ kind: "idle" } as never}
          onClose={vi.fn()}
          onAsk={onAsk}
        />
      </OpenProvider>,
    );

    const drawer = await screen.findByTestId("asset-brief-drawer");
    expect(await within(drawer).findByText("Nothing learned about 삼성전자 yet")).toBeVisible();
    expect(drawer).not.toHaveTextContent(/investment thesis/i);

    await user.click(within(drawer).getByRole("button", { name: "Ask Bot to research" }));
    expect(onAsk).toHaveBeenCalledWith(
      "Research 삼성전자 (005930) and build an initial brief covering business overview, recent results, key catalysts, and primary sources in World.",
    );

    rerender(
      <OpenProvider open={vi.fn(async () => undefined)}>
        <AssetBriefDrawer
          bridge={bridge}
          loupist={loupist}
          target={{ loupistId: loupist.id, assetId: asset.assetId }}
          mapProcessing={{ kind: "building" } as never}
          onClose={vi.fn()}
          onAsk={onAsk}
        />
      </OpenProvider>,
    );
    expect(await within(drawer).findByText("Bot is reading and learning")).toBeVisible();
  });

  it("handles Tracking & research quick actions, EN & KO drafts, inline job controls, KO trigger localization, and related sessions", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const asset = bridge.assets.installAsset(SAMSUNG);
    const activeCheck = makeTask({
      id: "task-band",
      title: "Band alert",
      status: "active",
      subjects: [{ asset: asset.assetId }],
      trigger: {
        fire_once: false, script: { name: "price-band", version: 1, sha256: "aa" },
        summary: "Band",
        tools: [],
        args: { asset_ids: [asset.assetId] },
        state: "on",
        script_state: {},
        evaluations: [],
        counters: { today: { day: "2026-12-04", evaluations: 1, reads: 1, met: 0 }, recent: [], agent_runs_today: 0, error_streak: 0, no_data_streak: 0, backoff_ms: 0, reads_blocked: false },
        approved_versions: [],
        stale_after_days: 5,
        reads_per_check: 1,
        last: {
          at_ms: Date.parse("2026-12-04T06:00:00Z"),
          scheduled_for_ms: Date.parse("2026-12-04T06:00:00Z"),
          outcome: "not_met",
          reading: "No asset beyond the band",
          evidence: {},
          version: 1,
          sha256: "aa",
          reads: 1,
          coalesced: false,
          ledger: [],
        },
      },
    });
    const pausedTask = makeTask({
      id: "task-paused",
      title: "Earnings digest",
      status: "paused",
      subjects: [{ asset: asset.assetId }],
    });
    installTasks(bridge, [activeCheck, pausedTask]);
    const setStatusSpy = vi.spyOn(bridge, "scheduledTaskSetStatus");
    const threads: ChatThread[] = [
      {
        id: "home-bot",
        loupist_id: loupist.id,
        title: "Home",
        home: true,
        updated_at: "2026-12-04T00:00:00Z",
        use_memory: true,
        update_memory: false,
        messages: [],
      },
      {
        id: "thread-hbm",
        loupist_id: loupist.id,
        title: "삼성전자 HBM4 수익성 분석",
        updated_at: "2026-12-04T00:00:00Z",
        use_memory: true,
        update_memory: false,
        messages: [],
      },
    ];
    const onAsk = vi.fn();
    const onOpenChat = vi.fn();
    const onOpenTask = vi.fn();
    const user = userEvent.setup();

    render(
      <OpenProvider open={vi.fn(async () => undefined)}>
        <AssetBriefDrawer
          bridge={bridge}
          loupist={loupist}
          target={{ loupistId: loupist.id, assetId: asset.assetId }}
          threads={threads}
          onClose={vi.fn()}
          onAsk={onAsk}
          onOpenChat={onOpenChat}
          onOpenTask={onOpenTask}
        />
      </OpenProvider>,
    );

    const drawer = await screen.findByTestId("asset-brief-drawer");
    await user.click(within(drawer).getByRole("button", { name: "Summarize recent changes" }));
    expect(onAsk).toHaveBeenLastCalledWith(
      "Summarize what changed recently for 삼성전자 (005930) across price action, earnings, announcements, and news.",
    );

    await user.click(within(drawer).getByRole("button", { name: "Research key drivers & risks" }));
    expect(onAsk).toHaveBeenLastCalledWith(
      "Analyze 삼성전자 (005930)'s core business drivers, upcoming catalysts, and main risks, and save key sources to World.",
    );

    await user.click(within(drawer).getByTestId("asset-schedule-draft"));
    expect(onAsk).toHaveBeenLastCalledWith(
      "Set up a schedule to alert me on notable price moves, disclosures, or major news for 삼성전자 (005930). Propose the cadence and thresholds first so I can review.",
    );

    await waitFor(() => expect(within(drawer).getByText("Not met · No asset beyond the band")).toBeVisible());

    const pausedRow = drawer.querySelector<HTMLElement>('[data-asset-task="task-paused"]')!;
    await user.click(within(pausedRow).getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(setStatusSpy).toHaveBeenCalledWith(expect.objectContaining({
      task_id: "task-paused",
      status: "active",
    })));

    await user.click(within(drawer).getByRole("button", { name: /Band alert/ }));
    expect(onOpenTask).toHaveBeenCalledWith("task-band");

    await user.click(within(drawer).getByRole("button", { name: /삼성전자 HBM4 수익성 분석/ }));
    expect(onOpenChat).toHaveBeenCalledWith("thread-hbm");

    // Verify Korean UI localizes trigger reading & quick action drafts with zero English leaks.
    await act(async () => {
      await i18n.changeLanguage("ko");
    });
    const koRow = drawer.querySelector<HTMLElement>('[data-asset-task="task-band"]')!;
    expect(koRow).toHaveTextContent("미충족 · 변동 기준을 넘은 자산 없음");
    expect(koRow).not.toHaveTextContent("No asset beyond the band");
    expect(drawer).not.toHaveTextContent("투자 논리");

    await user.click(within(drawer).getByRole("button", { name: "Bot에게 묻기" }));
    expect(onAsk).toHaveBeenLastCalledWith("삼성전자 (005930) 최근 동향과 핵심 이슈, 앞으로 지켜볼 포인트를 간단히 정리해 줘.");
    await user.click(within(drawer).getByRole("button", { name: "최근 변화 요약" }));
    expect(onAsk).toHaveBeenLastCalledWith("삼성전자 (005930)의 최근 주가 흐름, 실적·공시, 주요 뉴스 변화를 핵심만 요약해 줘.");
    await user.click(within(drawer).getByTestId("asset-schedule-draft"));
    expect(onAsk).toHaveBeenLastCalledWith("삼성전자 (005930)의 큰 가격 변동이나 주요 공시·뉴스를 알려 주는 예약을 제안해 줘. 확인 주기와 기준을 먼저 보여 줘.");
  });

  it("dismisses via Close button, Escape, backdrop click, and outside click while ignoring list row clicks and open menus", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const asset = bridge.assets.installAsset(NVIDIA);
    bridge.assets.install(loupist.id, asset.assetId, { entityId: "ent-nvda" });
    const onClose = vi.fn();
    const user = userEvent.setup();

    render(
      <OpenProvider open={vi.fn(async () => undefined)}>
        <div className="following-shell">
          <div className="following-row"><button type="button">Row trigger</button></div>
          <div data-testid="outside-empty">Empty pane</div>
          <AssetBriefDrawer
            bridge={bridge}
            loupist={loupist}
            target={{ loupistId: loupist.id, assetId: asset.assetId }}
            onClose={onClose}
          />
        </div>
      </OpenProvider>,
    );

    const drawer = await screen.findByTestId("asset-brief-drawer");
    await user.click(await within(drawer).findByRole("button", { name: "More options for NVIDIA CORP" }));
    expect(await screen.findByRole("menuitem", { name: "Not this company" })).toBeVisible();
    // Escape while a menu is open closes the menu rather than dismissing the drawer.
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(onClose).not.toHaveBeenCalled();

    // Clicking a Following row switches selection without pre-closing.
    fireEvent.pointerDown(screen.getByRole("button", { name: "Row trigger" }));
    expect(onClose).not.toHaveBeenCalled();

    // Clicking empty outside space closes once.
    fireEvent.pointerDown(screen.getByTestId("outside-empty"));
    expect(onClose).toHaveBeenCalledTimes(1);

    // Backdrop click closes once (not doubled with document pointerdown).
    const backdrop = document.querySelector<HTMLElement>(".asset-brief-backdrop")!;
    fireEvent.pointerDown(backdrop);
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(2);

    // Plain Escape & Close button dismiss the drawer.
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(3);
    await user.click(within(drawer).getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(4);
  });

  it("renders unknown, ambiguous, and retryable load errors cleanly", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const getSpy = vi.spyOn(bridge, "assetPageGet");
    const onClose = vi.fn();
    const user = userEvent.setup();

    getSpy.mockRejectedValueOnce(commandError("unknown_asset", "not found"));
    const { rerender } = render(
      <OpenProvider open={vi.fn(async () => undefined)}>
        <AssetBriefDrawer
          bridge={bridge}
          loupist={loupist}
          target={{ loupistId: loupist.id, ticker: "MISSING" }}
          onClose={onClose}
        />
      </OpenProvider>,
    );
    expect(await screen.findByText(/doesn't track an asset with the ticker MISSING/)).toBeVisible();
    await user.click(screen.getAllByRole("button", { name: "Close" })[1]!);
    expect(onClose).toHaveBeenCalledTimes(1);

    getSpy.mockRejectedValueOnce(commandError("ambiguous_asset", "multiple"));
    rerender(
      <OpenProvider open={vi.fn(async () => undefined)}>
        <AssetBriefDrawer
          bridge={bridge}
          loupist={loupist}
          target={{ loupistId: loupist.id, ticker: "DUP" }}
          onClose={onClose}
        />
      </OpenProvider>,
    );
    expect(await screen.findByText(/More than one asset you follow has the ticker DUP/)).toBeVisible();

    const asset = bridge.assets.installAsset(NVIDIA);
    const loadedPage = await bridge.assetPageGet({ loupistId: loupist.id, assetId: asset.assetId });
    getSpy.mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce(loadedPage);
    rerender(
      <OpenProvider open={vi.fn(async () => undefined)}>
        <AssetBriefDrawer
          bridge={bridge}
          loupist={loupist}
          target={{ loupistId: loupist.id, assetId: asset.assetId }}
          onClose={onClose}
        />
      </OpenProvider>,
    );
    expect(await screen.findByText("Couldn't open this brief.")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { level: 2, name: "NVIDIA CORP" })).toBeVisible();
  });

  it("renders long semicolon-packed World summaries as clamped structured bullets, deduplicates redundant added feed items, and shows KO follow state", async () => {
    await i18n.changeLanguage("ko");
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const hanmi = bridge.assets.installAsset({ name: "HANMI SEMICONDUCTOR CO LTD", ticker: "042700", exchange: "KP" });
    const basePage = await bridge.assetPageGet({ loupistId: loupist.id, assetId: hanmi.assetId });
    const entityId = "ent-hanmi";
    const hanmiRaw =
      "Hanmi Semiconductor (한미반도체(주), 042700:KS, 00161383). Plant 7 (2026-11-30 corr. of 2025-06-20): 44,555,485,000 won incl. VAT, 8.24% of 2024 YE K-IFRS equity 540,887,863,389; HBM hybrid-bonder 2025-08-01–2027-06-30. SK Hynix sales; 2026-10-02 P/O Samsung Electro-Mechanics; 2026-06-08 P/O SK Hynix HBM4 TC BONDER 4.5 GRIFFIN 44,200,000,000 excl. VAT to 2026-09-02. Consol. 11012 filed 2026-08-14 as of 2026-06-30: 자본과부채총계 881,563,965,518; 지배기업 소유주 귀속 자본 746,888,948,978; 2026-01-01–2026-06-30 당기순이익 127,462,500,631. IR (filing 20261203800123, decided 2026-12-03): Macquarie Asia Conference 2026 one-on-one/group meetings with overseas institutions, sponsored by Macquarie Securities; Boston 2026-12-07, New York 12/8–12/9, San Francisco 12/10 (may change). 2027 strategy: TC bonder expansion (HBM4/4e, CoWoS) and plants 7–8; MSVP singulation for panel-level packaging, FCBGA, glass substrate; US market/new customers via TC bonder (AI package/HBM) and aerospace EMI equipment.";
    const redundantAdded =
      "SK Hynix sales.";
    const distinctEnded = "Previous 2024 customer exclusivity clause expired at quarter end.";

    vi.spyOn(bridge, "assetPageGet").mockResolvedValue({
      ...basePage,
      entityId,
      sinceRead: {
        counts: { added: 1, ended: 1 },
        changes: [
          { kind: "added", claimId: "c-dup", proposition: redundantAdded, source: { publicationTime: "2026-06-08" } },
          { kind: "ended", claimId: "c-end", proposition: distinctEnded, invalidAt: { precision: "day", value: "2026-09-30" }, source: { publicationTime: "2026-10-01" } },
        ],
        lens: [],
        pending: 0,
        failed: 0,
        capped: false,
        next: "",
      },
    });
    vi.spyOn(bridge, "knowledgeCatalog").mockResolvedValue({
      worlds: [{ recordId: "world-1", revisionId: "wrev-1" }],
      sources: [],
    } as never);
    vi.spyOn(bridge, "knowledgeWorldQuery").mockResolvedValue({
      nodes: [{ id: entityId, kind: "company", name: "Hanmi Semiconductor", aliases: ["한미반도체"], description: hanmiRaw }],
      edges: [],
      sourceTargets: {},
    } as never);
    const map = await bridge.knowledgeMap({ loupistId: loupist.id, maxNodes: 1000 });
    vi.spyOn(bridge, "knowledgeMap").mockResolvedValue({
      ...map,
      nodes: [{ id: entityId, kind: "entity", label: "Hanmi Semiconductor", localNames: ["한미반도체"], entityKind: "Organization", degree: 1, watched: true }],
    });

    const user = userEvent.setup();
    render(
      <OpenProvider open={vi.fn(async () => undefined)}>
        <AssetBriefDrawer bridge={bridge} loupist={loupist} target={{ loupistId: loupist.id, assetId: hanmi.assetId }} onClose={vi.fn()} />
      </OpenProvider>,
    );

    const drawer = await screen.findByTestId("asset-brief-drawer");
    expect(await within(drawer).findByRole("heading", { level: 2, name: "한미반도체" })).toBeVisible();
    expect(within(drawer).getByRole("button", { name: "관심 중" })).toHaveAttribute("data-followed", "true");

    // Structured bullets clamp initially and expand cleanly.
    expect(drawer.querySelectorAll(".asset-drawer-bullet")).toHaveLength(4);
    expect(drawer.textContent).not.toContain("00161383");
    expect(drawer.textContent).toContain("445.6억");
    const expandBtn = within(drawer).getByRole("button", { name: /전체 보기/ });
    await user.click(expandBtn);
    expect(drawer.querySelectorAll(".asset-drawer-bullet").length).toBeGreaterThanOrEqual(6);
    await user.click(within(drawer).getByRole("button", { name: "접기" }));
    expect(drawer.querySelectorAll(".asset-drawer-bullet")).toHaveLength(4);

    // Redundant raw English added card is deduplicated, while ended change remains visible.
    expect(within(drawer).queryByText(redundantAdded)).toBeNull();
    expect(await within(drawer).findByText(distinctEnded)).toBeVisible();
  });
});
