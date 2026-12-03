import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import type { AssetLine, AssetPage, AssetReason } from "../../contracts/assets";
import type { JournalRecord } from "../../types";
import { AssetThesis } from "./AssetThesis";

const LOUPIST = "loupist-quality";
const ASSET = "ast-hanul";

function pageOf(entry: JournalRecord): AssetPage {
  const reason: AssetReason | null = entry.thesis?.role === "reason"
    ? { journalId: entry.journalId, text: entry.judgment, createdAtMs: entry.createdAtMs, updatedAtMs: entry.updatedAtMs }
    : null;
  const line: AssetLine | null = entry.thesis?.role === "line" && entry.check
    ? { journalId: entry.journalId, claim: entry.check.claim, metric: entry.check.metric, direction: entry.check.direction, threshold: entry.check.threshold, unit: entry.check.unit, byDate: entry.check.byDate, createdAtMs: entry.createdAtMs, updatedAtMs: entry.updatedAtMs, status: "not_checked" }
    : null;
  return {
    asset: { assetId: ASSET, name: "Hanul Precision", reference: null, followedAtMs: 1, createdAtMs: 1 },
    priceSetupRunning: false, currentPrice: null, savedRead: null, entityId: null,
    reasons: reason ? [reason] : [], lines: line ? [line] : [],
    read: { verdict: "holding", since: "2026-01-01", started: true },
    history: [], map: null, revision: 1,
  };
}

function renderThesis(bridge: MockLoupistBridge, entry: JournalRecord) {
  render(<AssetThesis bridge={bridge} loupistId={LOUPIST} loupistName="Ada" page={pageOf(entry)} threads={[]} numbers={() => 1} onChanged={vi.fn()} onUndo={vi.fn()} onOpenEvidence={vi.fn()} onOpenChat={vi.fn()} />);
}

async function edit(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "More for this item" }));
  await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
}

it("keeps Journal reasoning, linked names and check confidence when a line is edited", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const user = userEvent.setup();
  const entry = await bridge.journalCreate({
    loupistId: LOUPIST, judgment: "One customer above 25% of revenue",
    reasoning: "The filing names one buyer for most of the quarter.", entities: ["Hanul Precision", "Buyer A"],
    check: { claim: "One customer above 25% of revenue", metric: "Largest customer share", direction: "above", threshold: 25, unit: "%", confidence: 70 },
    thesis: { assetId: ASSET, role: "line" },
  });
  renderThesis(bridge, entry);
  await edit(user);
  const claim = screen.getByRole("textbox", { name: "What to watch" });
  await user.clear(claim);
  await user.type(claim, "One customer above 30% of revenue");
  await user.click(screen.getByRole("button", { name: "Save entry" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Save entry" })).toBeNull());
  const stored = await bridge.knowledgeJournalRead({ loupistId: LOUPIST, journalId: entry.journalId });
  expect(stored.judgment).toBe("One customer above 30% of revenue");
  expect(stored.check).toEqual(expect.objectContaining({ claim: "One customer above 30% of revenue", threshold: 25, confidence: 70 }));
  expect(stored.reasoning).toBe("The filing names one buyer for most of the quarter.");
  expect(stored.entities).toEqual(["Hanul Precision", "Buyer A"]);
});

it("keeps Journal reasoning and linked names when a reason is edited", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const user = userEvent.setup();
  const entry = await bridge.journalCreate({
    loupistId: LOUPIST, judgment: "Margins can recover", reasoning: "Costs are easing.", entities: ["Hanul Precision"],
    thesis: { assetId: ASSET, role: "reason" },
  });
  renderThesis(bridge, entry);
  await edit(user);
  const text = screen.getByRole("textbox", { name: "Watchpoint" });
  await user.clear(text);
  await user.type(text, "Margins can recover next year");
  await user.click(screen.getByRole("button", { name: "Save entry" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Save entry" })).toBeNull());
  const stored = await bridge.knowledgeJournalRead({ loupistId: LOUPIST, journalId: entry.journalId });
  expect(stored.judgment).toBe("Margins can recover next year");
  expect(stored.reasoning).toBe("Costs are easing.");
  expect(stored.entities).toEqual(["Hanul Precision"]);
  expect(stored.check).toBeUndefined();
});

it("does not let a stale asset edit overwrite a newer Journal entry", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const user = userEvent.setup();
  const entry = await bridge.journalCreate({
    loupistId: LOUPIST, judgment: "One customer above 25% of revenue",
    reasoning: "The filing names one buyer.", entities: ["Buyer A"],
    check: { claim: "One customer above 25% of revenue", metric: "Largest customer share", direction: "above", threshold: 25, unit: "%", confidence: 70 },
    thesis: { assetId: ASSET, role: "line" },
  });
  renderThesis(bridge, entry);
  await edit(user);
  const newer = await bridge.journalUpdate({
    loupistId: LOUPIST, journalId: entry.journalId, expectedUpdatedAtMs: entry.updatedAtMs,
    judgment: "Updated in the Journal", reasoning: "A newer reason", entities: ["Buyer B"],
    check: { claim: "Updated in the Journal", metric: "Largest customer share", direction: "above", threshold: 25, unit: "%", confidence: 80 },
    thesis: { assetId: ASSET, role: "line" },
  });
  const claim = screen.getByRole("textbox", { name: "What to watch" });
  await user.clear(claim);
  await user.type(claim, "Typed over the newer entry");
  await user.click(screen.getByRole("button", { name: "Save entry" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't save this entry");
  const stored = await bridge.knowledgeJournalRead({ loupistId: LOUPIST, journalId: entry.journalId });
  expect(stored).toEqual(newer);
  expect(within(screen.getByRole("form", { name: "Add condition" })).getByRole("textbox", { name: "What to watch" })).toHaveValue("Typed over the newer entry");
});

it("renders nothing when read, watchpoints and conditions are all empty, and frames populated entries as the Loupist's read & notes", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const emptyPage: AssetPage = {
    asset: { assetId: ASSET, name: "Hanul Precision", reference: null, followedAtMs: 1, createdAtMs: 1 },
    priceSetupRunning: false, currentPrice: null, savedRead: null, entityId: null,
    reasons: [], lines: [], read: null, history: [], map: null, revision: 1,
  };
  const { container, rerender } = render(
    <AssetThesis bridge={bridge} loupistId={LOUPIST} loupistName="Ada" page={emptyPage} threads={[]} numbers={() => 1} onChanged={vi.fn()} onUndo={vi.fn()} onOpenEvidence={vi.fn()} onOpenChat={vi.fn()} />,
  );
  expect(container).toBeEmptyDOMElement();

  const entry = await bridge.journalCreate({
    loupistId: LOUPIST, judgment: "Margins can recover",
    thesis: { assetId: ASSET, role: "reason" },
  });
  rerender(
    <AssetThesis bridge={bridge} loupistId={LOUPIST} loupistName="Ada" page={pageOf(entry)} threads={[]} numbers={() => 1} onChanged={vi.fn()} onUndo={vi.fn()} onOpenEvidence={vi.fn()} onOpenChat={vi.fn()} />,
  );
  expect(screen.getByRole("heading", { level: 2, name: "Ada's read & notes" })).toBeVisible();
  expect(screen.getByRole("heading", { level: 3, name: "Watchpoints" })).toBeVisible();
  expect(screen.getByRole("heading", { level: 3, name: "Change conditions" })).toBeVisible();
});
