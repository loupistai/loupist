import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { KnowledgeMapNode } from "../../contracts/knowledge";
import type { LoupistBridge } from "../../types";
import { knowledgeEntityFigures } from "../../bridge/mock/figures";
import { MapInspector } from "./MapInspector";
import { WorldAsOfContext } from "./useMapData";

const node = { id: "map-entity-00", label: "Kagami Optics", kind: "entity" as const, degree: 0, watched: false } as KnowledgeMapNode;

function inspector(asOf?: string) {
  const read = vi.fn(knowledgeEntityFigures);
  const changes = vi.fn(async () => ({ changes: [], next: null }));
  const bridge = { knowledgeEntityFigures: read, knowledgeWorldChanges: changes, knowledgeLensPagesForNode: async () => [], packOrigin: async () => null, assetPageGet: async () => null, onAssetsChanged: () => () => {} } as unknown as LoupistBridge;
  const onOpen = vi.fn();
  const map = { nodes: [node], edges: [], counts: {}, unmatchedWatchlist: [], worldRevisionId: "rev", generatedAtMs: 1 };
  render(<WorldAsOfContext.Provider value={asOf}><MapInspector node={node} map={map as never} bridge={bridge} location={{ loupistId: "loupist", surface: "world" }}
    providedGraph={{ edges: [], nodes: [], sourceTargets: {} } as never} onClose={vi.fn()} onSelect={vi.fn()} onOpen={onOpen} onAsk={vi.fn()} /></WorldAsOfContext.Provider>);
  return { read, changes, onOpen };
}

it("mounts Figures in the entity inspector and opens a cell's passage", async () => {
  const { read, onOpen } = inspector();
  const figures = await screen.findByRole("region", { name: "Figures" });
  expect(read).toHaveBeenCalledWith({ loupistId: "loupist", nodeId: "map-entity-00" });
  expect(within(figures).getAllByRole("rowheader").map(header => header.querySelector(".figures-metric")?.textContent)).toEqual(["売上高", "営業利益", "売上高", "Operating margin"]);
  await userEvent.click(within(figures).getAllByRole("button", { name: /Open the passage$/u })[0]!);
  expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ surface: "source", recordId: "rec-jp-s23" }));
});

it("reads the inspector's figures at the World's as-of date, the same one History reads at", async () => {
  const { read, changes } = inspector("2025-06-30");
  const figures = await screen.findByRole("region", { name: "Figures" });
  expect(read).toHaveBeenCalledWith({ loupistId: "loupist", nodeId: "map-entity-00", asOf: "2025-06-30" });
  expect(changes).toHaveBeenCalledWith(expect.objectContaining({ asOf: "2025-06-30" }));
  expect(within(figures).getByText("As of June 30, 2025")).toBeVisible();
});
