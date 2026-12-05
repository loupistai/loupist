import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { EntityFigures, LoupistBridge } from "../../types";
import { AssetFigures } from "./AssetFigures";

const passage = { recordId: "rec-q2", revisionId: "rev-q2", sourceId: "src-q2", spanId: "span-q2", worldRecordId: "world", worldRevisionId: "world-r" };
const figures: EntityFigures = { asOf: null, rows: [{
  key: "r", metric: "Receita líquida", unitKind: "amount", unit: null, currency: "BRL", scope: "consolidated", basis: "actual",
  cells: [{ claimId: "old", period: "2T25", periodKind: "quarter", periodEnd: "2025-06-30", value: "1910.6", scale: 6, passage,
    ended: { replacedBy: { claimId: "new", value: "1905.1", scale: 6 } }, figureCheck: "found" }],
}] };

function harness() {
  const knowledgeEntityFigures = vi.fn(async () => figures);
  const knowledgeWorldClaimHistory = vi.fn(async () => ({
    created: { sourceTitle: "Relatório 2T25", publicationTime: "2025-08-07", readArgs: { recordId: "rec-q2", revisionId: "rev-q2", spanId: "span-q2" } },
    supported: [], ended: null, endings: [], endedClaims: [], endedByClaimId: "new",
  }));
  const bridge = { knowledgeEntityFigures, knowledgeWorldClaimHistory } as unknown as LoupistBridge;
  const onOpenSource = vi.fn();
  const onOpenMap = vi.fn();
  render(<AssetFigures bridge={bridge} loupistId="loupist" assetId="ast_br" entityId="ent_br" onOpenSource={onOpenSource} onOpenMap={onOpenMap} />);
  return { knowledgeEntityFigures, knowledgeWorldClaimHistory, onOpenSource, onOpenMap };
}

it("reads the asset's figures and opens a cell's Source", async () => {
  const { knowledgeEntityFigures, onOpenSource } = harness();
  const card = await screen.findByRole("region", { name: "Figures" });
  expect(within(card).getByRole("heading", { level: 2, name: "Figures" })).toBeVisible();
  expect(knowledgeEntityFigures).toHaveBeenCalledWith({ loupistId: "loupist", assetId: "ast_br" });
  await userEvent.click(within(card).getByRole("button", { name: /Open the passage$/u }));
  expect(onOpenSource).toHaveBeenCalledWith("rec-q2", {
    loupistId: "loupist", surface: "source", recordId: "rec-q2", revisionId: "rev-q2", objectId: "src-q2",
    selection: { kind: "source", sourceId: "src-q2", spanId: "span-q2", worldRecordId: "world", worldRevisionId: "world-r" },
  });
});

it("opens an ended cell's claim history under the table, without leaving the page", async () => {
  const { knowledgeWorldClaimHistory, onOpenSource, onOpenMap } = harness();
  await userEvent.click(await screen.findByRole("button", { name: "History of Receita líquida, 2T25" }));
  expect(knowledgeWorldClaimHistory).toHaveBeenCalledWith({ loupistId: "loupist", claimId: "old" });
  await userEvent.click(await screen.findByRole("button", { name: "Relatório 2T25" }));
  expect(onOpenSource).toHaveBeenCalledWith("rec-q2", {
    loupistId: "loupist", surface: "source", recordId: "rec-q2", revisionId: "rev-q2",
    selection: { kind: "source", sourceId: "rec-q2", spanId: "span-q2" },
  });
  // The claim that replaced it lives in the World; the page opens the Map at the asset's entity.
  await userEvent.click(screen.getByRole("button", { name: "Open the claim that ended it" }));
  expect(onOpenMap).toHaveBeenCalledWith("ent_br");
});

it("omits the Figures card when no structured figures exist for the asset", async () => {
  let resolveFigures: (value: EntityFigures) => void = () => {};
  const knowledgeEntityFigures = vi.fn(() => new Promise<EntityFigures>(resolve => { resolveFigures = resolve; }));
  const bridge = { knowledgeEntityFigures } as unknown as LoupistBridge;
  const { container } = render(<AssetFigures bridge={bridge} loupistId="loupist" assetId="ast_empty" onOpenSource={vi.fn()} onOpenMap={vi.fn()} />);
  await vi.waitFor(() => expect(knowledgeEntityFigures).toHaveBeenCalledWith({ loupistId: "loupist", assetId: "ast_empty" }));
  await act(async () => { resolveFigures({ asOf: null, rows: [] }); });
  expect(container).toBeEmptyDOMElement();
});
