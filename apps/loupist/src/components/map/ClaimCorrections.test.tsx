import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { commandError } from "../../bridge/mock/commandError";
import type { GraphClaim, GraphEdge } from "../../contracts/knowledge";
import { ClaimCorrections } from "./ClaimCorrections";
import { MapClaimInspector } from "./MapClaimInspector";
import { WorldAsOfContext } from "./useMapData";

const loupistId = "loupist-quality";
const location = { loupistId, surface: "world" as const, recordId: "world-protocols", revisionId: "rev-owned-1" };

const claim: GraphClaim = {
  id: "claim-a", proposition: "Hanul Robotics supplies Koru Marine.", attribution: "", relation: "SUPPLIES",
  endpoints: [{ nodeId: "a", role: "source" }, { nodeId: "b", role: "target" }], qualifiers: [], evidence: [], status: "active",
  recordedAtMs: 1, publicationTime: null, effectiveTime: null, validAt: null, invalidAt: null, expiredAt: null,
};
const edgeOf = (qualifiers: GraphClaim["qualifiers"] = [], marks: Pick<GraphEdge, "userDispute" | "userKeepCurrent"> = {}): GraphEdge => ({
  id: "edge-a", status: claim.status, endpoints: claim.endpoints, relation: claim.relation,
  claim: { ...claim, qualifiers, invalidAt: qualifiers.length ? { precision: "date", value: "2026-01-01" } : null }, ...marks,
});
const referenceEnding = [{ key: "end_basis", value: "reference" }, { key: "superseded_by_claim", value: "claim-b" }];
const fakeBridge = (correct = vi.fn(async (): Promise<void> => {})) => ({ knowledgeWorldClaimCorrect: correct });

it("disputes a claim through the inspector, shows who marked it and when, and undoes it in the same place", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const correct = vi.spyOn(bridge, "knowledgeWorldClaimCorrect");
  const user = userEvent.setup();
  render(<MapClaimInspector bridge={bridge} location={location} claimId="claim-http-tcp" onClose={vi.fn()} onOpen={vi.fn()} onAsk={vi.fn()} />);
  await user.click(await screen.findByRole("button", { name: "Mark as wrong" }));
  expect(correct).toHaveBeenCalledWith({ loupistId, claimId: "claim-http-tcp", action: "dispute" });
  expect(await screen.findByText(/^You marked this as wrong on /)).toBeVisible();
  expect(screen.queryByRole("button", { name: "Mark as wrong" })).toBeNull();
  // The claim's ending, if any, is stated: "This did not end" is absent, not disabled.
  expect(screen.queryByRole("button", { name: "This did not end" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Undo" }));
  expect(correct).toHaveBeenLastCalledWith({ loupistId, claimId: "claim-http-tcp", action: "clear" });
  expect(await screen.findByRole("button", { name: "Mark as wrong" })).toBeVisible();
  expect(screen.queryByText(/You marked this as wrong/)).toBeNull();
});

it("makes a Lens section citing a disputed claim Contested in the mock, and clearing restores it", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const catalog = await bridge.knowledgeCatalog({ loupistId });
  const pages = await Promise.all(catalog.lenses.map(lens => bridge.knowledgeLensRead({ loupistId, recordId: lens.recordId })));
  const citing = () => pages.flatMap(page => page.body.kind === "principle" ? [] : page.body.sections.filter(section => section.basis.refs.some(ref => ref.kind === "claim" && ref.claimId === "claim-http-tcp")).map(section => ({ recordId: page.recordId, key: section.key })));
  const targets = citing();
  expect(targets.length).toBeGreaterThan(0);
  const read = () => Promise.all(targets.map(async target => {
    const page = await bridge.knowledgeLensRead({ loupistId, recordId: target.recordId });
    return page.body.kind === "principle" ? undefined : page.body.sections.find(section => section.key === target.key)?.contested;
  }));
  expect(await read()).toEqual(targets.map(() => false));
  await bridge.knowledgeWorldClaimCorrect({ loupistId, claimId: "claim-http-tcp", action: "dispute" });
  expect(await read()).toEqual(targets.map(() => true));
  await bridge.knowledgeWorldClaimCorrect({ loupistId, claimId: "claim-http-tcp", action: "clear" });
  expect(await read()).toEqual(targets.map(() => false));
  await expect(bridge.knowledgeWorldClaimCorrect({ loupistId, claimId: "claim-http-tcp", action: "clear" })).rejects.toMatchObject({ code: "correction_not_offered" });
  await expect(bridge.knowledgeWorldClaimCorrect({ loupistId, claimId: "claim-http-tcp", action: "keep_current" })).rejects.toMatchObject({ code: "correction_not_offered" });
});

it("offers This did not end only on an ending whose basis is reference, and shows its mark with Undo", async () => {
  const bridge = fakeBridge();
  const user = userEvent.setup();
  const onCorrected = vi.fn();
  const { rerender } = render(<ClaimCorrections bridge={bridge} loupistId={loupistId} edge={edgeOf([{ key: "end_basis", value: "stated" }])} onCorrected={onCorrected} />);
  expect(screen.queryByRole("button", { name: "This did not end" })).toBeNull();
  rerender(<ClaimCorrections bridge={bridge} loupistId={loupistId} edge={edgeOf(referenceEnding)} onCorrected={onCorrected} />);
  await user.click(screen.getByRole("button", { name: "This did not end" }));
  expect(bridge.knowledgeWorldClaimCorrect).toHaveBeenCalledWith({ loupistId, claimId: "claim-a", action: "keep_current" });
  expect(onCorrected).toHaveBeenCalledTimes(1);
  // The withdrawn ending no longer carries its basis; the mark and its Undo stay while it stands.
  rerender(<ClaimCorrections bridge={bridge} loupistId={loupistId} edge={edgeOf([], { userKeepCurrent: { atMs: Date.UTC(2026, 10, 20) } })} onCorrected={onCorrected} />);
  expect(screen.getByText(/you marked this as still current\./)).toBeVisible();
  expect(screen.getByRole("button", { name: "Undo" })).toBeEnabled();
  expect(screen.queryByRole("button", { name: "Mark as wrong" })).toBeNull();
});

it("under an as-of date shows the marks as they stood, with no correction controls", () => {
  render(<WorldAsOfContext.Provider value="2026-06-30">
    <ClaimCorrections bridge={fakeBridge()} loupistId={loupistId} edge={edgeOf(referenceEnding, { userDispute: { atMs: Date.UTC(2026, 5, 1) } })} onCorrected={vi.fn()} />
  </WorldAsOfContext.Provider>);
  expect(screen.getByText(/^You marked this as wrong on /)).toBeVisible();
  expect(screen.queryAllByRole("button")).toEqual([]);
  render(<WorldAsOfContext.Provider value="2026-06-30"><div data-testid="plain"><ClaimCorrections bridge={fakeBridge()} loupistId={loupistId} edge={edgeOf(referenceEnding)} onCorrected={vi.fn()} /></div></WorldAsOfContext.Provider>);
  expect(within(screen.getByTestId("plain")).queryAllByRole("button")).toEqual([]);
});

it("says a correction failed with Try again, and re-reads when the host no longer offers it", async () => {
  const correct = vi.fn().mockRejectedValueOnce(commandError("world_busy", "World is busy.")).mockResolvedValueOnce(undefined);
  const onCorrected = vi.fn();
  const user = userEvent.setup();
  const { unmount } = render(<ClaimCorrections bridge={fakeBridge(correct)} loupistId={loupistId} edge={edgeOf()} onCorrected={onCorrected} />);
  await user.click(screen.getByRole("button", { name: "Mark as wrong" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Your correction was not saved.");
  expect(onCorrected).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(onCorrected).toHaveBeenCalledTimes(1));
  expect(correct).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("alert")).toBeNull();
  unmount();
  const refused = vi.fn().mockRejectedValue(commandError("correction_not_offered", "Nothing to clear."));
  render(<ClaimCorrections bridge={fakeBridge(refused)} loupistId={loupistId} edge={edgeOf([], { userDispute: { atMs: 1 } })} onCorrected={onCorrected} />);
  await user.click(screen.getByRole("button", { name: "Undo" }));
  expect(await screen.findByText("This correction is no longer offered here.")).toBeVisible();
  expect(onCorrected).toHaveBeenCalledTimes(2);
});

it("keeps every action disabled through the command and the fresh read", async () => {
  const user = userEvent.setup();
  let finishCommand!: () => void, finishRead!: () => void;
  const correct = vi.fn(() => new Promise<void>(resolve => { finishCommand = resolve; }));
  const reread = vi.fn(() => new Promise<void>(resolve => { finishRead = resolve; }));
  render(<ClaimCorrections bridge={fakeBridge(correct)} loupistId={loupistId} edge={edgeOf(referenceEnding)} onCorrected={reread} />);
  const dispute = screen.getByRole("button", { name: "Mark as wrong" });
  const keep = screen.getByRole("button", { name: "This did not end" });
  await user.dblClick(dispute);
  expect(dispute).toBeDisabled();
  expect(keep).toBeDisabled();
  await act(async () => finishCommand());
  expect(reread).toHaveBeenCalledOnce();
  await user.click(keep);
  expect(correct).toHaveBeenCalledOnce();
  expect(keep).toBeDisabled();
  await act(async () => finishRead());
  expect(keep).toBeEnabled();
});

it("refreshes a stale offer and does not retry a permission refusal", async () => {
  const user = userEvent.setup();
  const correct = vi.fn().mockRejectedValueOnce(commandError("conflict", "Changed"))
    .mockRejectedValueOnce(commandError("unauthorized", "Access denied"));
  const reread = vi.fn();
  render(<ClaimCorrections bridge={fakeBridge(correct)} loupistId={loupistId} edge={edgeOf()} onCorrected={reread} />);
  await user.click(screen.getByRole("button", { name: "Mark as wrong" }));
  expect(screen.getByRole("status")).toHaveTextContent("World changed.");
  expect(reread).toHaveBeenCalledOnce();
  await user.click(screen.getByRole("button", { name: "Mark as wrong" }));
  expect(screen.getByRole("alert")).toHaveTextContent("Your correction was not saved.");
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
});
