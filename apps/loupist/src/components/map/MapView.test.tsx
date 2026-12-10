import { useState } from "react";
import { act, cleanup, render, screen, within, fireEvent, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import type { KnowledgeLocation } from "../../types";
import type { GrowthEvent } from "../../contracts/knowledge";
import { setPreviewLanguage } from "../../i18n/useLanguage";
import { MapView } from "./MapView";
const canvasFailure = vi.hoisted(() => ({ active: false, renders: 0 }));
vi.mock('./MapCanvas', async () => {
  const { memo: reactMemo } = await import("react");
  const MockCanvas = reactMemo(({ nodes = [], edges = [], overlayIds }: { nodes?: { kind: string; entityKind?: string }[]; edges?: { id: string }[]; overlayIds?: Set<string> }) => {
    canvasFailure.renders += 1;
    if (canvasFailure.active) throw new Error("Canvas unavailable");
    return <div data-testid="map-canvas" data-kinds={nodes.map(node => node.kind).join(",")} data-nodes={nodes.map(node => `${node.kind}|${node.entityKind ?? ""}`).join(",")} data-edges={edges.map(edge => edge.id).join(",")} data-overlay={[...(overlayIds ?? [])].sort().join(",")} />;
  });
  return { default: MockCanvas };
});
const hintCopy = "Click a name to see the facts and relationships recorded about it and where each came from.";
function mockMapBox(width: number, height: number) {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(width);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(height);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const stage = this.classList.contains("map-stage");
    const boxWidth = stage ? width : 160;
    const boxHeight = stage ? height : 32;
    return { x: 0, y: 0, top: 0, left: 0, width: boxWidth, height: boxHeight, right: boxWidth, bottom: boxHeight, toJSON() { return {}; } } as DOMRect;
  });
}
async function setup() {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const catalog = await bridge.knowledgeCatalog({ loupistId: 'loupist-quality' });
  const onAsk = vi.fn(), onOpen = vi.fn();
  function Harness() {
    const [location, setLocation] = useState<KnowledgeLocation>({ loupistId: catalog.loupistId, surface: 'world', recordId: catalog.worlds[0]?.recordId, revisionId: catalog.worlds[0]?.revisionId });
    return <MapView bridge={bridge} catalog={catalog} location={location} onPatch={setLocation} onOpen={onOpen} onAsk={onAsk} />;
  }
  render(<Harness />);
  await screen.findByText('37 names · 36 relationships');
  return { bridge, onAsk, onOpen, user: userEvent.setup() };
}

it("shares the World inspector width between a name, a claim, and a saved Source", async () => {
  mockMapBox(1200, 640);
  try {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const catalog = await bridge.knowledgeCatalog({ loupistId: "loupist-quality" });
    const world = await bridge.knowledgeMap({ loupistId: catalog.loupistId });
    const entity = world.nodes.find(node => node.kind === "entity")!;
    const claim = world.edges.find(edge => edge.kind === "claim")!;
    const record = catalog.sources.find(source => source.objects.length > 0)!;
    const location: KnowledgeLocation = {
      loupistId: catalog.loupistId, surface: "world", recordId: catalog.worlds[0]?.recordId,
      revisionId: catalog.worlds[0]?.revisionId, selection: { kind: "node", id: entity.id },
    };
    const props = { bridge, catalog, onPatch: vi.fn(), onOpen: vi.fn(), onAsk: vi.fn() };
    const view = render(<MapView {...props} location={location} />);
    const canvas = await screen.findByTestId("map-canvas");
    await screen.findByRole("complementary", { name: entity.label });
    const separator = () => screen.getByRole("separator", { name: "Resize World inspector" });
    expect(separator()).toHaveAttribute("aria-valuenow", "360");
    fireEvent.keyDown(separator(), { key: "ArrowLeft" });
    expect(separator()).toHaveAttribute("aria-valuenow", "384");

    view.rerender(<MapView {...props} location={{ ...location, selection: { kind: "claim", id: claim.id } }} />);
    expect(separator()).toHaveAttribute("aria-valuenow", "384");
    view.rerender(<MapView {...props} location={location} readerLocation={{
      loupistId: catalog.loupistId, surface: "source", recordId: record.recordId, revisionId: record.revisionId,
      selection: { kind: "source", sourceId: record.objects[0].id },
    }} />);
    const reader = screen.getByRole("complementary", { name: "Document inspector" });
    expect(await within(reader).findByRole("article", { name: "Source reader" })).toBeVisible();
    expect(separator()).toHaveAttribute("aria-valuenow", "384");
    expect(document.getElementById(separator().getAttribute("aria-controls")!)).toContainElement(reader);
    expect(screen.getByTestId("map-canvas")).toBe(canvas);
  } finally {
    vi.restoreAllMocks();
  }
});

it('shows the first-map guidance when the host has only seeded its standing Lens', async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const catalog = await bridge.knowledgeCatalog({ loupistId: 'loupist-quality' });
  const map = await bridge.knowledgeMap({ loupistId: catalog.loupistId });
  map.nodes = map.nodes.filter(node => node.kind === 'lens_perspective');
  expect(map.nodes.length).toBeGreaterThan(0);
  map.edges = [];
  vi.spyOn(bridge, 'knowledgeMap').mockResolvedValue(map);
  const addSource = vi.fn(), onOpen = vi.fn();
  render(<MapView bridge={bridge} catalog={catalog} location={{ loupistId: catalog.loupistId, surface: 'world' }} onPatch={vi.fn()} onOpen={onOpen} onAsk={vi.fn()} onAddSource={addSource} />);
  expect(await screen.findByRole('heading', { name: "Your World grows as you research" })).toBeVisible();
  expect(screen.queryByText('No names match these filters.')).not.toBeInTheDocument();
  expect(screen.queryByText('0 names · 0 relationships')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Library' })).toBeVisible();
  screen.getByRole('button', { name: 'Add source' }).click();
  expect(addSource).toHaveBeenCalledOnce();
  expect(screen.getByRole('button', { name: 'Ask in Chat' })).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Lens wiki' })).toBeNull();
});
it('searches and selects with the keyboard, opens the inspector, and attaches the exact entity', async () => {
  const { user, onAsk } = await setup();
  await user.type(screen.getByRole('combobox'), 'Apple');
  await screen.findByRole('option', { name: /Apple/ });
  await user.keyboard('{Enter}');
  expect(await screen.findByRole('heading', { name: 'Apple' })).toHaveFocus();
  await user.click(screen.getByRole('button', { name: 'Ask about this in Chat' }));
  expect(onAsk).toHaveBeenCalledWith(expect.objectContaining({ kind: 'world_node', objectId: 'map-entity-00', loupistId: 'loupist-quality' }));
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
  expect(screen.getByRole('combobox')).toHaveFocus();
});
it('provides list navigation and combines the followed and kind filters', async () => {
  const { user } = await setup();
  await user.click(screen.getByRole('button', { name: 'Filter' }));
  await user.click(screen.getByLabelText('Only what I follow'));
  await screen.findByText('3 names · 2 relationships');
  await user.keyboard('{Escape}');
  await user.click(screen.getByRole('button', { name: 'More actions' }));
  await user.click(screen.getByRole('menuitemcheckbox', { name: 'List view' }));
  const table = screen.getByRole('table', { name: 'List view' });
  expect(within(table).getAllByRole('row')).toHaveLength(4);
  await user.click(within(table).getByRole('button', { name: 'TSMC' }));
  expect(await screen.findByRole('heading', { name: 'TSMC' })).toHaveFocus();
  // Closing the inspector returns to the row the name was chosen from, not to search.
  await user.click(screen.getByRole('button', { name: 'Close inspector' }));
  expect(within(screen.getByRole('table', { name: 'List view' })).getByRole('button', { name: 'TSMC' })).toHaveFocus();
});
it('retries a failed projection without switching Loupist', async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const catalog = await bridge.knowledgeCatalog({ loupistId: 'loupist-quality' });
  const request = vi.spyOn(bridge, 'knowledgeMap').mockRejectedValueOnce(new Error('offline'));
  render(<MapView bridge={bridge} catalog={catalog} location={{ loupistId: catalog.loupistId, surface: 'world' }} onPatch={vi.fn()} onOpen={vi.fn()} onAsk={vi.fn()} />);
  await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
  await screen.findByText('37 names · 36 relationships');
  expect(request).toHaveBeenLastCalledWith({ loupistId: 'loupist-quality', maxNodes: 1000 });
});
it('opens the key strip with its first-visit lead, keeps unlinked principles off the canvas, and remembers a collapse', async () => {
  localStorage.clear();
  // A first visit opens the legend whatever the window size; a collapse is remembered.
  mockMapBox(1000, 640);
  await setup();
  const legend = document.querySelector('details.map-legend') as HTMLDetailsElement;
  expect(legend.open).toBe(true);
  expect(screen.getByText(hintCopy)).toBeVisible();
  expect(document.querySelector('.map-hint-row')).toBeNull();
  const kinds = screen.getByTestId('map-canvas').getAttribute('data-kinds') ?? '';
  const edges = screen.getByTestId('map-canvas').getAttribute('data-edges') ?? '';
  expect(kinds).not.toContain('lens_');
  expect(edges).not.toContain('map-application');
  expect(edges).not.toContain('map-lens-link');
  legend.open = false;
  fireEvent(legend, new Event('toggle', { bubbles: true }));
  cleanup();
  await setup();
  expect((document.querySelector('details.map-legend') as HTMLDetailsElement).open).toBe(false);
  expect(screen.getByText(hintCopy)).not.toBeVisible();
  expect(document.querySelector('.map-first-hint')).toBeNull();
  vi.restoreAllMocks();
});
it('turns numbers back on when search selects a hidden metric', async () => {
  const { user } = await setup();
  const canvas = () => screen.getByTestId('map-canvas');
  const edges = () => (canvas().getAttribute('data-edges') ?? '').split(',').filter(Boolean);
  expect(canvas().getAttribute('data-nodes')).toContain('entity|Metric');
  const shownEdges = edges().length;
  await user.click(screen.getByRole('button', { name: 'Filter' }));
  const toggle = screen.getByRole('checkbox', { name: 'Show numbers and metrics' });
  expect(toggle).toBeChecked();
  await user.click(toggle);
  expect(canvas().getAttribute('data-nodes')).not.toContain('|Metric');
  expect(edges().length).toBeLessThan(shownEdges);
  await user.type(screen.getByRole('combobox'), 'Operating margin');
  await user.click(await screen.findByRole('option', { name: /Operating margin/ }));
  expect(await screen.findByRole('heading', { name: 'Operating margin' })).toBeVisible();
  expect(canvas().getAttribute('data-nodes')).toContain('entity|Metric');
  await user.click(screen.getByRole('button', { name: 'Filter' }));
  expect(screen.getByRole('checkbox', { name: 'Show numbers and metrics' })).toBeChecked();
});
it('reads World through a Lens and clears the highlight', async () => {
  const { user } = await setup();
  const canvas = () => screen.getByTestId('map-canvas');
  await user.click(screen.getByRole('button', { name: 'Filter' }));
  await user.click(screen.getByText('Highlight Lens applications'));
  expect(within(screen.getByTestId('map-stats')).queryByText('World', { exact: true })).not.toBeInTheDocument();
  expect(screen.getByText('Choose a Lens to highlight the companies, assets and other names it was applied to.')).toBeVisible();
  await user.click(screen.getByRole('button', { name: /Evidence before conviction/ }));
  expect(await screen.findByText(/hasn't been applied to anything yet/)).toBeVisible();
  expect(canvas()).toHaveAttribute('data-overlay', '');
  expect(canvas().getAttribute('data-kinds')).not.toContain('lens_');
  await user.click(screen.getByRole('button', { name: 'Filter' }));
  await user.click(screen.getByText('Highlight Lens applications'));
  await user.click(screen.getByRole('button', { name: /Compare competitive advantages/ }));
  const pill = await screen.findByText('Applied Lens: Compare competitive advantages');
  expect(pill.closest('[data-lens-applied]')).toHaveAttribute('data-lens-applied', 'map-lens-1');
  expect(within(pill.closest<HTMLElement>('[data-lens-applied]')!).getByRole('button', { name: 'Clear Lens highlight' })).toHaveAttribute('title', 'Clear Lens highlight');
  expect(canvas()).toHaveAttribute('data-overlay', 'map-entity-00,map-entity-02,map-entity-04,map-entity-06,map-entity-08');
  expect(screen.getByRole('button', { name: 'Apple' })).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Filter' }));
  await user.click(screen.getByText('Highlight Lens applications'));
  await user.click(screen.getByRole('button', { name: 'No highlight' }));
  expect(screen.queryByText('Applied Lens: Compare competitive advantages')).not.toBeInTheDocument();
  expect(canvas()).toHaveAttribute('data-overlay', '');
  expect(await screen.findByText('37 names · 36 relationships')).toBeVisible();
});
it('counts no relationship for a value a name reports about itself', async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const catalog = await bridge.knowledgeCatalog({ loupistId: 'loupist-quality' });
  const map = await bridge.knowledgeMap({ loupistId: catalog.loupistId });
  const entity = map.nodes.find(node => node.kind === 'entity')!;
  map.edges.push({ ...map.edges.find(edge => edge.kind === 'claim')!, id: 'reports-self', relation: 'REPORTS', source: entity.id, target: entity.id });
  vi.spyOn(bridge, 'knowledgeMap').mockResolvedValue(map);
  function Harness() {
    const [location, setLocation] = useState<KnowledgeLocation>({ loupistId: catalog.loupistId, surface: 'world', recordId: catalog.worlds[0]?.recordId, revisionId: catalog.worlds[0]?.revisionId });
    return <MapView bridge={bridge} catalog={catalog} location={location} onPatch={setLocation} onOpen={vi.fn()} onAsk={vi.fn()} />;
  }
  render(<Harness />);
  expect(await screen.findByText('37 names · 36 relationships')).toBeVisible();
});
it('highlights the companies a Lens was applied to in Korean', async () => {
  setPreviewLanguage('ko');
  try {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const catalog = await bridge.knowledgeCatalog({ loupistId: 'loupist-quality' });
    function Harness() {
      const [location, setLocation] = useState<KnowledgeLocation>({ loupistId: catalog.loupistId, surface: 'world', recordId: catalog.worlds[0]?.recordId, revisionId: catalog.worlds[0]?.revisionId });
      return <MapView bridge={bridge} catalog={catalog} location={location} onPatch={setLocation} onOpen={vi.fn()} onAsk={vi.fn()} />;
    }
    render(<Harness />);
    expect(await screen.findByTestId('map-stats')).not.toHaveTextContent('World');
    expect(screen.queryByRole('button', { name: '렌즈 위키' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '필터' }));
    await userEvent.click(screen.getByText('렌즈 적용 대상 강조'));
    expect(screen.getByText('렌즈를 선택하면 이 관점으로 살펴본 기업·자산 등이 월드에서 강조됩니다.')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: /Compare competitive advantages/ }));
    expect(await screen.findByText('적용된 렌즈: Compare competitive advantages')).toBeVisible();
    expect(document.querySelector('[data-lens-applied="map-lens-1"]')).toBeTruthy();
    expect(screen.getByTestId('map-canvas')).toHaveAttribute('data-overlay', 'map-entity-00,map-entity-02,map-entity-04,map-entity-06,map-entity-08');
  } finally {
    setPreviewLanguage('en');
  }
});
it("finds an entity by a local name and shows that name in Korean", async () => {
  setPreviewLanguage("ko");
  try {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const catalog = await bridge.knowledgeCatalog({ loupistId: "loupist-quality" });
    const map = await bridge.knowledgeMap({ loupistId: catalog.loupistId });
    const apple = map.nodes.find(node => node.label === "Apple");
    expect(apple).toBeTruthy();
    apple!.localNames = ["사과전자"];
    vi.spyOn(bridge, "knowledgeMap").mockResolvedValue(map);
    function Harness() {
      const [location, setLocation] = useState<KnowledgeLocation>({ loupistId: catalog.loupistId, surface: "world", recordId: catalog.worlds[0]?.recordId, revisionId: catalog.worlds[0]?.revisionId });
      return <MapView bridge={bridge} catalog={catalog} location={location} onPatch={setLocation} onOpen={vi.fn()} onAsk={vi.fn()} />;
    }
    render(<Harness />);
    await userEvent.type(await screen.findByRole("combobox"), "사과");
    const option = await screen.findByRole("option", { name: /사과전자/ });
    expect(option).toBeVisible();
    expect(screen.queryByRole("option", { name: /Apple/ })).toBeNull();
  } finally {
    setPreviewLanguage("en");
  }
});

it("keeps the World readable as a list when its canvas throws", async () => {
  canvasFailure.active = true;
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await setup();
    expect(await screen.findByRole("table", { name: "List view" })).toBeVisible();
  } finally { canvasFailure.active = false; error.mockRestore(); }
});
it("counts new this week as What's new does for its last seven days", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const catalog = await bridge.knowledgeCatalog({ loupistId: 'loupist-quality' });
  const map = await bridge.knowledgeMap({ loupistId: catalog.loupistId });
  const day = 86_400_000, now = Date.now();
  const names = map.nodes.filter(node => node.kind === 'entity');
  // Ten names arrived this week, from two Sources; the rest are older, and one of them was added again this week.
  names.forEach((node, index) => { node.firstSeenAtMs = index < 10 ? now - 2 * day : now - 20 * day; });
  map.generatedAtMs = now;
  vi.spyOn(bridge, 'knowledgeMap').mockResolvedValue(map);
  const source = (index: number) => ({ revisionId: `world-${index % 2}`, source: { recordId: `source-${index % 2}`, revisionId: 'r', sourceId: `source-${index % 2}`, title: `Source ${index % 2}` } });
  const events = [...names.slice(0, 10).map((node, index) => ({ index, node, atMs: now - 2 * day })), { index: 2, node: names[20]!, atMs: now - day }]
    .map(({ index, node, atMs }): GrowthEvent => ({ eventId: `added-${node.id}`, loupistId: catalog.loupistId, atMs, kind: 'entity_added', recordId: 'world', subjectId: node.id, originChatId: null, originMessageId: null, actor: 'processing', summary: node.label, beforeSummary: null, afterSummary: null, publication: source(index) }));
  vi.spyOn(bridge, 'knowledgeGrowthEvents').mockImplementation(async ({ sinceMs, untilMs }) => ({
    events: events.filter(item => item.atMs >= (sinceMs ?? 0) && item.atMs <= (untilMs ?? Infinity)), nextCursor: null,
  }));
  const user = userEvent.setup();
  render(<MapView bridge={bridge} catalog={catalog} location={{ loupistId: catalog.loupistId, surface: 'world', recordId: catalog.worlds[0]?.recordId, revisionId: catalog.worlds[0]?.revisionId }} onPatch={vi.fn()} onOpen={vi.fn()} onAsk={vi.fn()} />);
  expect(await screen.findByTestId("map-stats")).toHaveTextContent("10 new names this week");
  await user.click(screen.getByRole('button', { name: "What's new" }));
  expect(await screen.findByRole('button', { name: '7 days', pressed: true })).toBeVisible();
  expect(document.querySelector('.map-whats-new-summary')).toHaveTextContent('+10 in World');
});

it("surfaces quarantine recovery on an empty catalog and keeps per-source paused_budget off the canvas", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const catalog = await bridge.knowledgeCatalog({ loupistId: "loupist-quality" });
  const emptySourcesCatalog = { ...catalog, sources: [] };
  const onManageProcessing = vi.fn();
  const view = render(<MapView
    bridge={bridge}
    catalog={emptySourcesCatalog}
    location={{ loupistId: catalog.loupistId, surface: "world", recordId: catalog.worlds[0]?.recordId, revisionId: catalog.worlds[0]?.revisionId }}
    worldProcessing={{ activity: { kind: "idle" }, readiness: { status: "reconciliation_required" }, pending: false }}
    onPatch={vi.fn()} onOpen={vi.fn()} onAsk={vi.fn()} onManageProcessing={onManageProcessing}
  />);
  const stats = await screen.findByTestId("map-stats");
  expect(stats).toHaveTextContent("World update needs review");
  await userEvent.setup().click(within(stats).getByRole("button", { name: "Recover World…" }));
  expect(onManageProcessing).toHaveBeenCalledOnce();

  // Per-source paused_budget stays off the canvas pill so exploration stays quiet.
  const stoppedCatalog = {
    ...catalog,
    sources: catalog.sources.slice(0, 1).map(record => ({
      ...record,
      objects: record.objects.map(obj => ({ ...obj, processing: { jobId: "job-1", status: "paused_budget", error: null, retryable: true } })),
    })),
  };
  view.rerender(<MapView
    bridge={bridge}
    catalog={stoppedCatalog}
    location={{ loupistId: catalog.loupistId, surface: "world", recordId: catalog.worlds[0]?.recordId, revisionId: catalog.worlds[0]?.revisionId }}
    worldProcessing={{ activity: { kind: "waiting", reason: "paused_budget", stopped: [stoppedCatalog.sources[0]!.recordId] }, readiness: { status: "ready" }, pending: false }}
    onPatch={vi.fn()} onOpen={vi.fn()} onAsk={vi.fn()} onManageProcessing={onManageProcessing}
  />);
  expect(within(stats).queryByRole("button", { name: /Re-read|World building settings/ })).toBeNull();
  expect(stats).not.toHaveTextContent(/paused at the request limit/i);
});

it("decouples World search typing from onPatch and MapCanvas re-renders, including during IME composition", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const catalog = await bridge.knowledgeCatalog({ loupistId: "loupist-quality" });
  const onPatchSpy = vi.fn();
  const initialLocation: KnowledgeLocation = {
    loupistId: catalog.loupistId,
    surface: "world",
    recordId: catalog.worlds[0]?.recordId,
    revisionId: catalog.worlds[0]?.revisionId,
  };
  function Harness() {
    const [location, setLocation] = useState<KnowledgeLocation>(initialLocation);
    return (
      <MapView
        bridge={bridge}
        catalog={catalog}
        location={location}
        onPatch={(next) => {
          onPatchSpy(next);
          setLocation(next);
        }}
        onOpen={vi.fn()}
        onAsk={vi.fn()}
      />
    );
  }
  render(<Harness />);
  await screen.findByText("37 names · 36 relationships");
  await screen.findByTestId("map-canvas");

  const rendersBeforeTyping = canvasFailure.renders;
  const searchBox = screen.getByRole("combobox", { name: "Search World" });

  // Rapid multi-character typing must NOT call onPatch synchronously or re-render MapCanvas.
  fireEvent.change(searchBox, { target: { value: "H" } });
  fireEvent.change(searchBox, { target: { value: "Ha" } });
  fireEvent.change(searchBox, { target: { value: "Han" } });
  fireEvent.change(searchBox, { target: { value: "Hanu" } });
  fireEvent.change(searchBox, { target: { value: "Hanul" } });
  expect(searchBox).toHaveValue("Hanul");
  expect(onPatchSpy).not.toHaveBeenCalled();
  expect(canvasFailure.renders).toBe(rendersBeforeTyping);

  // After the idle debounce, onPatch persists once and MapCanvas still does not re-render.
  await waitFor(() => expect(onPatchSpy).toHaveBeenCalledTimes(1));
  expect(onPatchSpy.mock.calls[0]![0]).toMatchObject({ view: { search: "Hanul" } });
  expect(canvasFailure.renders).toBe(rendersBeforeTyping);

  // Korean IME composition never drops characters or fires premature patches mid-composition.
  onPatchSpy.mockClear();
  fireEvent.compositionStart(searchBox);
  fireEvent.change(searchBox, { target: { value: "ㅅ" } });
  fireEvent.change(searchBox, { target: { value: "삼" } });
  fireEvent.change(searchBox, { target: { value: "삼성" } });
  expect(searchBox).toHaveValue("삼성");
  expect(onPatchSpy).not.toHaveBeenCalled();
  fireEvent.compositionEnd(searchBox, { data: "삼성" });
  await waitFor(() => expect(onPatchSpy).toHaveBeenCalledTimes(1));
  expect(onPatchSpy.mock.calls[0]![0]).toMatchObject({ view: { search: "삼성" } });
  expect(canvasFailure.renders).toBe(rendersBeforeTyping);
});

it("commits view.search atomically with node selection between the 120ms and 200ms debounces", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const catalog = await bridge.knowledgeCatalog({ loupistId: "loupist-quality" });
  const latestLocation: { current: KnowledgeLocation } = {
    current: {
      loupistId: catalog.loupistId,
      surface: "world",
      recordId: catalog.worlds[0]?.recordId,
      revisionId: catalog.worlds[0]?.revisionId,
    },
  };
  function Harness() {
    const [location, setLocation] = useState<KnowledgeLocation>(latestLocation.current);
    return (
      <MapView
        bridge={bridge}
        catalog={catalog}
        location={location}
        onPatch={(next) => {
          latestLocation.current = next;
          setLocation(next);
        }}
        onOpen={vi.fn()}
        onAsk={vi.fn()}
      />
    );
  }
  render(<Harness />);
  await screen.findByText("37 names · 36 relationships");
  const searchBox = screen.getByRole("combobox", { name: "Search World" });

  // Type query and immediately select the result as soon as the 120ms search list appears (before the 200ms commit debounce).
  fireEvent.focus(searchBox);
  fireEvent.change(searchBox, { target: { value: "TSMC" } });
  const option = await screen.findByRole("option", { name: /TSMC/ });
  fireEvent.click(option);

  // Both selection AND view.search must be preserved atomically.
  expect(latestLocation.current.selection).toMatchObject({ kind: "node" });
  expect(latestLocation.current.view?.search).toBe("TSMC");
});

it("preserves an external location.view.search update that arrives during active IME composition", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const catalog = await bridge.knowledgeCatalog({ loupistId: "loupist-quality" });
  const onPatchSpy = vi.fn();
  const baseLocation: KnowledgeLocation = {
    loupistId: catalog.loupistId,
    surface: "world",
    recordId: catalog.worlds[0]?.recordId,
    revisionId: catalog.worlds[0]?.revisionId,
  };
  let externalNavigate!: (next: KnowledgeLocation) => void;
  function Harness() {
    const [location, setLocation] = useState<KnowledgeLocation>(baseLocation);
    externalNavigate = setLocation;
    return (
      <MapView
        bridge={bridge}
        catalog={catalog}
        location={location}
        onPatch={(next) => {
          onPatchSpy(next);
          setLocation(next);
        }}
        onOpen={vi.fn()}
        onAsk={vi.fn()}
      />
    );
  }
  render(<Harness />);
  await screen.findByText("37 names · 36 relationships");
  const searchBox = screen.getByRole("combobox", { name: "Search World" });

  // Start IME composition, then receive an external navigation changing location.view.search.
  fireEvent.compositionStart(searchBox);
  fireEvent.change(searchBox, { target: { value: "ㅅ" } });
  await act(async () => {
    externalNavigate({ ...baseLocation, view: { search: "NVIDIA" } });
  });
  // Ending composition must apply the external search rather than clobbering it with "삼".
  fireEvent.compositionEnd(searchBox, { data: "삼" });
  expect(searchBox).toHaveValue("NVIDIA");
  await new Promise((resolve) => setTimeout(resolve, 260));
  expect(onPatchSpy).not.toHaveBeenCalled();
});

it("keeps the World canvas mounted with zero centered loading/empty flashes and zero canvas re-renders across unchanged periodic polls", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const loupistId = "loupist-quality";
  const catalog = await bridge.knowledgeCatalog({ loupistId });
  const map = await bridge.knowledgeMap({ loupistId });
  // Simulate repeated background polls where mapContentVersion drops to undefined (busy writer)
  // and the host returns an identical KnowledgeMap payload each time.
  vi.spyOn(bridge, "knowledgeMap").mockImplementation(async () => structuredClone(map));
  const baseLocation: KnowledgeLocation = {
    loupistId,
    surface: "world",
    recordId: catalog.worlds[0]?.recordId,
    revisionId: catalog.worlds[0]?.revisionId,
  };
  const view = render(
    <MapView
      bridge={bridge}
      catalog={{ ...catalog, mapContentVersion: "v1" }}
      location={baseLocation}
      onPatch={vi.fn()}
      onOpen={vi.fn()}
      onAsk={vi.fn()}
    />,
  );
  await screen.findByText("37 names · 36 relationships");
  await screen.findByTestId("map-canvas");
  const rendersAfterOpen = canvasFailure.renders;

  // Trigger 3 consecutive background refreshes (unversioned catalog + unchanged map payload).
  for (let tick = 0; tick < 3; tick += 1) {
    await act(async () => {
      view.rerender(
        <MapView
          bridge={bridge}
          catalog={{ ...catalog, mapContentVersion: undefined }}
          location={baseLocation}
          onPatch={vi.fn()}
          onOpen={vi.fn()}
          onAsk={vi.fn()}
        />,
      );
    });
    expect(view.container.querySelector(".map-skeleton")).toBeNull();
    expect(view.container.querySelector('[data-testid="map-empty"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="map-view"]')).toHaveAttribute("aria-busy", "false");
  }
  // Zero spurious MapCanvas re-renders across all 3 unchanged polls.
  expect(canvasFailure.renders).toBe(rendersAfterOpen);
});

it("counts a live dispute arriving after the World tab opened in the weekly followed indicator", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const loupistId = (await bridge.loupistList())[0]!.id;
  const request = { loupistId };
  const [map, catalog] = await Promise.all([bridge.knowledgeMap(request), bridge.knowledgeCatalog(request)]);
  const claimEdge = map.edges.find(edge => edge.kind === "claim" && edge.source !== edge.target)!;
  const openedAt = Date.now();
  const twelveDaysAgo = openedAt - 12 * 86_400_000;
  let clock = openedAt;
  let disputed = false;
  const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
  try {
    vi.spyOn(bridge, "knowledgeMap").mockImplementation(async () => ({
      ...map,
      worldRevisionId: disputed ? "rev-live-dispute" : "rev-initial",
      generatedAtMs: clock,
      nodes: map.nodes.map(node => ({ ...node, firstSeenAtMs: twelveDaysAgo, watched: node.id === claimEdge.source })),
      edges: [{
        ...claimEdge,
        status: disputed ? "disputed" : "active",
        firstSeenAtMs: twelveDaysAgo,
        lastChangedAtMs: disputed ? clock : undefined,
      }],
    }));
    const baseLocation: KnowledgeLocation = {
      loupistId,
      surface: "world",
      recordId: catalog.worlds[0]?.recordId,
    };
    const draw = (refreshKey: number) => (
      <MapView
        bridge={bridge}
        catalog={catalog}
        refreshKey={refreshKey}
        location={baseLocation}
        onPatch={vi.fn()}
        onOpen={vi.fn()}
        onAsk={vi.fn()}
      />
    );
    const view = render(draw(0));
    await waitFor(() => expect(screen.getByTestId("map-stats")).toHaveTextContent("37 names"));
    expect(screen.getByTestId("map-stats")).not.toHaveTextContent("followed asset changed");

    clock += 60_000;
    disputed = true;
    view.rerender(draw(1));
    await waitFor(() => expect(screen.getByTestId("map-stats")).toHaveTextContent("disagreement"));
    const liveStats = screen.getByTestId("map-stats").textContent;
    expect(liveStats).toContain("1 followed asset changed");
    view.unmount();
    render(draw(2));
    await waitFor(() => expect(screen.getByTestId("map-stats")).toHaveTextContent("disagreement"));
    expect(screen.getByTestId("map-stats").textContent).toBe(liveStats);
  } finally {
    nowSpy.mockRestore();
  }
});
