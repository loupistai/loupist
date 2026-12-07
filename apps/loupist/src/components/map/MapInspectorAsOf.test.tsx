import { render, screen, within } from "@testing-library/react";
import { PreviewBridge } from "../../preview/fixtures";
import { hanulFixture } from "../../preview/assets";
import { commandError } from "../../bridge/mock/commandError";
import type { AssetPage } from "../../contracts/assets";
import type { KnowledgeMap, KnowledgeMapNode } from "../../contracts/knowledge";
import type { PageSummary } from "../../contracts/lens";
import type { LoupistBridge } from "../../types";
import { LearnRequestProvider } from "../briefings/LearnRequest";
import { MapInspector } from "./MapInspector";
import { MapClaimInspector } from "./MapClaimInspector";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { WorldAsOfContext } from "./useMapData";

const loupistId = "loupist-quality";
const node = { id: "node-sahel", label: "Sahel Agro Holdings Ltd", kind: "entity", degree: 1, watched: false } as KnowledgeMapNode;
const map = { nodes: [node], edges: [], counts: {}, unmatchedWatchlist: [], worldRevisionId: "rev", generatedAtMs: 1 } as unknown as KnowledgeMap;
const note = (title: string, summary: string): PageSummary => ({ recordId: `rec-${title}`, title, kind: "idea", summary });

/** Today's Thesis of the Hanul fixture, matched to the inspected name. */
async function todaysThesis(): Promise<AssetPage> {
  const preview = new PreviewBridge({ delay_ms: 0 });
  const fixture = hanulFixture();
  preview.assets.installAsset(fixture.asset);
  preview.assets.install(loupistId, fixture.asset.assetId, { ...fixture.page, entityId: node.id });
  return preview.assetPageGet({ loupistId, entityId: node.id });
}

/** A host whose notes and Thesis answer by date: nothing before March, the first reading in March, today's after. */
function host(today: AssetPage) {
  const before = (asOf?: string) => !!asOf && asOf < "2026-03-01";
  return {
    knowledgeLensPagesForNode: vi.fn(async ({ asOf }: { asOf?: string }) => before(asOf) ? []
      : [note("Cadena de suministro", asOf && asOf < "2026-06-01" ? "Erste Lesart: ein einziger Großkunde." : "Zweite Lesart: drei Großkunden.")]),
    assetPageGet: vi.fn(async ({ asOf }: { asOf?: string }) => {
      if (before(asOf)) throw commandError("not_found", "Asset page was not found.");
      return today;
    }),
    knowledgeWorldChanges: vi.fn(async () => ({ changes: [], next: null })),
    packOrigin: async () => null,
    onAssetsChanged: () => () => {},
  };
}

function inspector(bridge: ReturnType<typeof host>, asOf?: string) {
  return <LearnRequestProvider value={{ block: null, ask: vi.fn() }}><WorldAsOfContext.Provider value={asOf}>
    <MapInspector node={node} map={map} bridge={bridge as unknown as LoupistBridge} location={{ loupistId, surface: "world" }}
      providedGraph={{ edges: [], nodes: [], sourceTargets: {} } as never} onClose={vi.fn()} onSelect={vi.fn()} onOpen={vi.fn()} onAsk={vi.fn()} />
  </WorldAsOfContext.Provider></LearnRequestProvider>;
}

it("without a date reads today's notes and Thesis with today's requests and offers Learn", async () => {
  const bridge = host(await todaysThesis());
  render(inspector(bridge));
  await screen.findByRole("region", { name: "Current read" });
  await screen.findByText("Zweite Lesart: drei Großkunden.");
  expect(bridge.knowledgeLensPagesForNode.mock.calls).toEqual([[{ loupistId, nodeId: node.id }]]);
  expect(bridge.assetPageGet.mock.calls).toEqual([[{ loupistId, entityId: node.id }]]);
  expect(screen.queryByText(/^As of /)).toBeNull();
  expect(screen.getByRole("button", { name: "Learn about this" })).toBeVisible();
});

it("under a date reads both as they stood, says so and hides Learn", async () => {
  const bridge = host(await todaysThesis());
  render(inspector(bridge, "2026-03-14"));
  const thesis = await screen.findByRole("region", { name: "Current read" });
  const notes = await screen.findByRole("region", { name: "Notes" });
  expect(within(notes).getByText("Erste Lesart: ein einziger Großkunde.")).toBeVisible();
  expect(within(notes).getByText("As of March 14, 2026")).toBeVisible();
  expect(within(thesis).getByText("As of March 14, 2026")).toBeVisible();
  expect(bridge.knowledgeLensPagesForNode).toHaveBeenCalledWith({ loupistId, nodeId: node.id, asOf: "2026-03-14" });
  expect(bridge.assetPageGet).toHaveBeenCalledWith({ loupistId, entityId: node.id, asOf: "2026-03-14" });
  expect(screen.queryByRole("button", { name: "Learn about this" })).toBeNull();
});

it("under a date before anything was recorded shows no notes and no Thesis", async () => {
  const bridge = host(await todaysThesis());
  render(inspector(bridge, "2025-12-31"));
  await screen.findByText("Nothing was published about Sahel Agro Holdings Ltd by December 31, 2025.");
  expect(bridge.assetPageGet).toHaveBeenCalledWith(expect.objectContaining({ asOf: "2025-12-31" }));
  expect(bridge.knowledgeLensPagesForNode).toHaveBeenCalledWith(expect.objectContaining({ asOf: "2025-12-31" }));
  expect(screen.queryByRole("region", { name: "Notes" })).toBeNull();
  expect(screen.queryByRole("region", { name: "Current read" })).toBeNull();
});

it("reads again when the date changes", async () => {
  const bridge = host(await todaysThesis());
  const view = render(inspector(bridge, "2026-03-14"));
  await screen.findByText("Erste Lesart: ein einziger Großkunde.");
  view.rerender(inspector(bridge, "2026-07-01"));
  await screen.findByText("Zweite Lesart: drei Großkunden.");
  expect(screen.queryByText("Erste Lesart: ein einziger Großkunde.")).toBeNull();
  expect(bridge.knowledgeLensPagesForNode).toHaveBeenLastCalledWith({ loupistId, nodeId: node.id, asOf: "2026-07-01" });
  expect(bridge.assetPageGet).toHaveBeenLastCalledWith({ loupistId, entityId: node.id, asOf: "2026-07-01" });
  view.rerender(inspector(bridge, "2025-12-31"));
  await screen.findByText("Nothing was published about Sahel Agro Holdings Ltd by December 31, 2025.");
  expect(screen.queryByRole("region", { name: "Notes" })).toBeNull();
  expect(screen.queryByRole("region", { name: "Current read" })).toBeNull();
});

it("re-reads claim marks on the selected edge when the World day changes", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const query = vi.spyOn(bridge, "knowledgeWorldQuery");
  const clock = vi.spyOn(Date, "now");
  const id = "claim-http-tcp";
  const correction = { loupistId, claimId: id };
  const read = (date?: string) => <WorldAsOfContext.Provider value={date}>
    <MapClaimInspector bridge={bridge} location={{ loupistId, surface: "world", recordId: "world-protocols", revisionId: "rev-owned-1" }}
      claimId={id} onAsk={vi.fn()} onClose={vi.fn()} onOpen={vi.fn()} />
  </WorldAsOfContext.Provider>;
  try {
    clock.mockReturnValue(new Date(2026, 3, 4, 12).getTime());
    await bridge.knowledgeWorldClaimCorrect({ ...correction, action: "dispute" });
    clock.mockReturnValue(new Date(2026, 3, 6, 12).getTime());
    await bridge.knowledgeWorldClaimCorrect({ ...correction, action: "clear" });
    const panel = render(read("2026-04-04"));
    expect(await screen.findByText(/You marked this as wrong on/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    panel.rerender(read("2026-04-03"));
    await screen.findByRole("heading", { name: "HTTP depends on TCP for ordered delivery." });
    expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ asOf: "2026-04-03", centerClaimId: id }));
    expect(screen.queryByText(/You marked this as wrong/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Mark as wrong" })).toBeNull();
    panel.rerender(read());
    expect(await screen.findByRole("button", { name: "Mark as wrong" })).toBeVisible();
  } finally { clock.mockRestore(); }
});
