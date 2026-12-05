import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { KnowledgeRecordSummary, SourceProcessing, SourcesRetried } from "../../types";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { ContinueStoppedSources } from "./SourceRetry";

const loupistId = "retry-fixture";
const record = (id: string, p: Partial<SourceProcessing> = {}): KnowledgeRecordSummary => ({
  recordId: id, revisionId: "r1", revisionDigest: "digest", kind: "source", title: id, readOnly: true, indexingState: "snapshot_only",
  objects: [{ id, title: id, processing: { jobId: id, status: "paused_budget", error: null, retryable: true, ...p } }],
});
const catalog = (sources: KnowledgeRecordSummary[]) => ({ loupistId, sources, worlds: [], lenses: [] });

it("keeps partial results on World and distinguishes stale records, known failures and unknown refusals", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const records = ["QueuedSource", "UnknownSource", "OldSource", "StoppedSource"].map(id => record(id));
  const current = [records[0]!, records[1]!, record("StoppedSource", { retryable: false, failure: { kind: "world_full", atMs: 1 } })];
  vi.spyOn(bridge, "knowledgeCatalog").mockResolvedValueOnce(catalog(current)).mockResolvedValueOnce(catalog([
    record("QueuedSource", { status: "queued", retryable: false }), current[1]!, current[2]!,
  ]));
  let done!: (value: SourcesRetried) => void;
  const retry = vi.spyOn(bridge, "knowledgeGraphRetrySources").mockImplementation(() => new Promise(resolve => { done = resolve; }));
  const changed = vi.fn();
  const view = render(<ContinueStoppedSources bridge={bridge} loupistId={loupistId} records={records} onContinued={changed} />);
  await userEvent.setup().dblClick(screen.getByRole("button", { name: "Re-read 4 sources" }));
  expect(retry).toHaveBeenCalledExactlyOnceWith({ loupistId, recordIds: ["QueuedSource", "UnknownSource"], maxLlmCalls: 512 });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("button", { name: "Re-read 4 sources" })).toBeDisabled();
  await act(async () => done({ continued: 1, skipped: 1 }));
  await waitFor(() => expect(changed).toHaveBeenCalledOnce());
  // Newly queued source is removed from eligible immediately and excluded from skipped-failure lines.
  expect(screen.queryByText(/QueuedSource/)).toBeNull();
  expect(screen.getByRole("button", { name: "Re-read 3 sources" })).toBeEnabled();
  view.rerender(<ContinueStoppedSources bridge={bridge} loupistId={loupistId} records={[record("UnknownSource")]} onContinued={changed} />);
  expect(screen.getByText("Queued 1 · Skipped 3")).toBeVisible();
  expect(screen.getByText(/UnknownSource · No reason was provided/)).toBeVisible();
  expect(screen.getByText(/OldSource · The source changed/)).toBeVisible();
  expect(screen.getByText(/StoppedSource · .*full/i)).toBeVisible();
  expect(screen.getByRole("button", { name: "Re-read 1 source" })).toBeEnabled();
  expect(retry).toHaveBeenCalledTimes(1);
});

it("leaves a refused selection and its host error on screen without retrying automatically", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const records = [record("Saved source")];
  vi.spyOn(bridge, "knowledgeCatalog").mockResolvedValue(catalog(records));
  const retry = vi.spyOn(bridge, "knowledgeGraphRetrySources").mockRejectedValue(new Error("Request allowance changed"));
  render(<ContinueStoppedSources bridge={bridge} loupistId={loupistId} records={records} />);
  await userEvent.setup().click(screen.getByRole("button", { name: "Re-read 1 source" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Request allowance changed");
  expect(retry).toHaveBeenCalledTimes(1);
});
