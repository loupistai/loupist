import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import type { KnowledgeCatalog, SourcesRetried, WorldCheckpoints, WorldRestorePreview, WorldStorageHealth } from "../../contracts/knowledge";
import { formatDateTime, formatNumber } from "../../i18n/format";
import { WorldStorageCard } from "./WorldStorageCard";
import tauriConfig from "../../../src-tauri/tauri.conf.json";

const quality = "loupist-quality";
const value = "loupist-value";
const cycle = "loupist-cycle";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function setup(loupistId = quality, bridge = new MockLoupistBridge({ delay_ms: 0 })) {
  const user = userEvent.setup();
  const onChanged = vi.fn();
  const card = (owner = loupistId) => <WorldStorageCard bridge={bridge} loupistId={owner} onChanged={onChanged} />;
  const view = render(card());
  return { bridge, user, onChanged, card, ...view };
}

const checkpointList = () => within(screen.getByTestId("world-restore-list"));
const firstCheckpoint = () => checkpointList().findByRole("button");
const confirmButton = () => screen.getByTestId("world-restore-confirm");
const copyButton = () => screen.getByTestId("world-storage-report");

describe("World storage settings", () => {
  it.each([
    [quality, /the stored copies match/i, false],
    [value, /being rebuilt/i, true],
    [cycle, /kept in the earlier format.*earlier checks found a storage problem/i, false],
  ] as const)("renders the health of %s and only shows nonzero issue counts", async (owner, status, issues) => {
    setup(owner);
    expect(await screen.findByText(status)).toBeVisible();
    expect(Boolean(screen.queryByText("1 storage check found a problem"))).toBe(issues);
    expect(screen.queryByText(/storage writes? failed/iu)).toBeNull();
  });

  it("checks explicitly, recovers from a read error and updates the World check time", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const read = vi.spyOn(bridge, "knowledgeWorldStorageHealth").mockRejectedValueOnce(new Error());
    const { user } = setup(value, bridge);
    expect((await screen.findByText(/couldn’t read the storage status/iu)).closest('[role="alert"]')).toBeVisible();
    const check = screen.getByTestId("world-storage-check");
    check.focus();
    await user.keyboard("{Enter}");
    const status = await screen.findByText(/the stored copies match/iu);
    expect(read.mock.calls).toEqual([[{ loupistId: value }], [{ loupistId: value, check: true }]]);
    const health = await bridge.knowledgeWorldStorageHealth({ loupistId: value });
    expect(status).toHaveTextContent(formatDateTime(health.worlds[0].lastCheckedAtMs!));
    expect(check).toHaveFocus();
  });

  it("copies only the active owner's evidence and the three versions, with feedback for success and failure", async () => {
    const { bridge, user, card, rerender } = setup(cycle);
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    await screen.findByText(/kept in the earlier format/iu);
    rerender(card(value));
    expect(copyButton()).toHaveAttribute("aria-disabled", "true");
    await screen.findByText(/being rebuilt/iu);
    await user.click(copyButton());
    expect(await screen.findByText("Storage report copied.")).toHaveAttribute("role", "status");
    const evidence = (await bridge.knowledgeWorldStorageHealth({ loupistId: value })).worlds.map(world => world.evidence);
    expect(JSON.parse(write.mock.calls[0][0])).toEqual({
      appVersion: tauriConfig.version, knowledgeVersion: expect.any(Number), storeVersion: expect.any(Number), worlds: evidence,
    });
    expect(write.mock.calls[0][0]).not.toContain(cycle);
    write.mockRejectedValueOnce(new Error("Clipboard denied"));
    await user.click(copyButton());
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t copy the storage report.");
  });

  it("shows empty history and unchecked storage for a new owner", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const newOwner = await bridge.loupistCreate({ name: "Empty World", template: "semiconductors" });
    setup(newOwner.id, bridge);
    expect(await screen.findByText("There are no earlier versions yet.")).toBeVisible();
    expect(await screen.findByText("The current version hasn’t been checked yet.")).toBeVisible();
    expect(checkpointList().queryByRole("button")).toBeNull();
  });

  it("recovers the checkpoint list after a failed read", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    vi.spyOn(bridge, "knowledgeWorldCheckpoints").mockRejectedValueOnce(new Error());
    const { user } = setup(quality, bridge);
    expect(await checkpointList().findByRole("alert")).toHaveTextContent("Couldn’t load earlier versions.");
    await user.click(checkpointList().getByRole("button", { name: "Try again" }));
    expect(await firstCheckpoint()).toHaveTextContent("First saved version");
  });

  it("shows metadata and preview counts, restores exactly the previewed revision and can undo it", async () => {
    const { bridge, user, onChanged } = setup();
    const restore = vi.spyOn(bridge, "knowledgeWorldRestore");
    const [checkpoint] = (await bridge.knowledgeWorldCheckpoints({ loupistId: quality })).checkpoints;
    const revision = (await bridge.knowledgeCatalog({ loupistId: quality })).worlds[0].revisionId;
    const row = await firstCheckpoint();
    expect(row).toHaveTextContent(formatDateTime(checkpoint.takenAtMs));
    expect(row).toHaveTextContent(`Relationships ${formatNumber(checkpoint.counts.claims)} · Names ${formatNumber(checkpoint.counts.nodes)}`);
    expect(row).toHaveTextContent("First saved version");
    row.focus();
    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog", { name: "Restore this version of World?" });
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    const request = { loupistId: quality, checkpointSeq: checkpoint.seq, revision };
    expect(restore.mock.calls).toEqual([[{ ...request, preview: true }]]);
    const changes = await restore.mock.results[0].value;
    for (const [label, count] of [
      ["Relationships removed", changes.claimsRemoved], ["Relationships restored", changes.claimsReturned],
      ["Names removed", changes.nodesRemoved], ["Names restored", changes.nodesReturned],
      ["Sources read since this version", changes.sourcesReadSince.length], ["Lens sections marked Contested", changes.lensSectionsAffected],
    ] as const) {
      expect((await within(dialog).findByText(label)).nextElementSibling).toHaveTextContent(formatNumber(count));
    }
    await user.tab();
    expect(confirmButton()).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(restore).toHaveBeenLastCalledWith({ ...request, preview: false });
    const undo = await checkpointList().findByRole("button", { name: /before the restore/i });
    expect(checkpointList().getAllByRole("button")).toHaveLength(2);
    expect(screen.getByText("World restored.")).toBeVisible();
    await waitFor(() => expect(checkpointList().getByRole("heading")).toHaveFocus());
    expect(onChanged).toHaveBeenCalledTimes(1);
    await user.click(undo);
    const returned = await screen.findByText("Names restored");
    expect(returned.nextElementSibling).toHaveTextContent(formatNumber(changes.nodesRemoved));
    await user.click(confirmButton());
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(2));
  });

  it.each([
    ["world_restore_busy", /World processing is still running/iu, true],
    ["world_restore_unavailable", /no longer available/iu, false],
    ["conflict", /World changed while you were reviewing/iu, false],
  ] as const)("explains %s, and permits retry only when the preview can still apply", async (code, message, retryable) => {
    const { bridge, user, onChanged } = setup();
    const restore = vi.spyOn(bridge, "knowledgeWorldRestore");
    const row = await firstCheckpoint();
    await user.click(row);
    await screen.findByText("Names removed");
    restore.mockRejectedValueOnce({ code, message: "Raw backend details" });
    await user.click(confirmButton());
    expect(await within(screen.getByRole("dialog")).findByRole("alert")).toHaveTextContent(message);
    expect(confirmButton()).toHaveAttribute("aria-disabled", String(!retryable));
    expect(screen.queryByText("Raw backend details")).toBeNull();
    expect(onChanged).not.toHaveBeenCalled();
    if (!retryable) return;
    await user.click(confirmButton());
    expect(await screen.findByText("World restored.")).toBeVisible();
  });

  it("rereads the Sources returned by a restore and reports queued and skipped counts", async () => {
    const { bridge, user, onChanged } = setup();
    const read = bridge.knowledgeWorldRestore.bind(bridge);
    vi.spyOn(bridge, "knowledgeWorldRestore").mockImplementation(async request => ({
      ...await read(request), sourcesReadSince: ["source-first", "source-second"],
    }));
    const retry = vi.spyOn(bridge, "knowledgeGraphRetrySources").mockResolvedValue({ continued: 1, skipped: 1 });
    const response = deferred<SourcesRetried>();
    const reread = vi.spyOn(bridge, "knowledgeWorldRereadSources")
      .mockRejectedValueOnce({ code: "allowance_changed", message: "Raw backend details" })
      .mockReturnValueOnce(response.promise);
    const allowance = (await bridge.knowledgeGraphSettingsGet({ loupistId: quality })).settings.maxLlmCalls;
    await user.click(await firstCheckpoint());
    await screen.findByText("Names removed");
    await user.click(confirmButton());
    const requeue = await screen.findByTestId("world-restore-requeue");
    expect(requeue).toHaveTextContent("Read 2 Sources again");
    expect(reread).not.toHaveBeenCalled();
    await bridge.knowledgeGraphPause({ loupistId: quality, paused: true });
    await user.click(requeue);
    expect(await screen.findByText("Resume World processing before reading these Sources again.")).toBeVisible();
    expect(reread).not.toHaveBeenCalled();
    await bridge.knowledgeGraphPause({ loupistId: quality, paused: false });
    const restoredRevisionId = (await bridge.knowledgeCatalog({ loupistId: quality })).worlds[0].revisionId;
    await user.click(requeue);
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t queue those Sources.");
    expect(screen.queryByText("Raw backend details")).toBeNull();
    expect(requeue).toHaveAttribute("aria-disabled", "false");
    await user.click(requeue);
    expect(requeue).toHaveTextContent("Queuing Sources…");
    expect(requeue).toHaveAttribute("aria-disabled", "true");
    expect(reread).toHaveBeenCalledTimes(2);
    expect(reread).toHaveBeenLastCalledWith({ loupistId: quality, restoredRevisionId, recordIds: ["source-first", "source-second"], maxLlmCalls: allowance });
    expect(retry).not.toHaveBeenCalled();
    await act(() => response.resolve({ continued: 1, skipped: 1 }));
    expect(await screen.findByText("Sources queued: 1. Skipped: 1.")).toHaveAttribute("role", "status");
    expect(screen.queryByTestId("world-restore-requeue")).toBeNull();
    expect(screen.getByText("World restored.")).toHaveFocus();
    expect(onChanged).toHaveBeenCalledTimes(2);
  });

  it("removes the reread action if the restored revision changes", async () => {
    const { bridge, user, onChanged } = setup();
    const read = bridge.knowledgeWorldRestore.bind(bridge);
    vi.spyOn(bridge, "knowledgeWorldRestore").mockImplementation(async request => ({
      ...await read(request), sourcesReadSince: ["source-first"],
    }));
    vi.spyOn(bridge, "knowledgeWorldRereadSources").mockRejectedValueOnce({ code: "conflict" });
    await user.click(await firstCheckpoint());
    await screen.findByText("Names removed");
    await user.click(confirmButton());
    await user.click(await screen.findByRole("button", { name: "Read 1 Source again" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("World changed before the remaining Sources could be queued.");
    expect(screen.queryByTestId("world-restore-requeue")).toBeNull();
    expect(screen.getByText("World restored.")).toHaveFocus();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("distinguishes a cancelled Save dialog, a completed export, and an export failure", async () => {
    const { bridge, user } = setup();
    const cancelled = deferred<null>();
    const save = vi.spyOn(bridge, "knowledgeWorldExport").mockReturnValueOnce(cancelled.promise)
      .mockResolvedValueOnce("/private/path/world.json").mockRejectedValueOnce(new Error("raw path"));
    const button = screen.getByTestId("world-export");
    await user.click(button);
    expect(button).toHaveAttribute("aria-disabled", "true");
    await act(() => cancelled.resolve(null));
    expect(button).toHaveAttribute("aria-disabled", "false");
    expect(screen.queryByText(/World exported/iu)).toBeNull();
    await user.click(button);
    expect(await screen.findByText("World exported.")).toHaveAttribute("role", "status");
    await user.click(button);
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t export World.");
    expect(screen.queryByText("raw path")).toBeNull();
    expect(save.mock.calls).toEqual(Array.from({ length: 3 }, () => [{ loupistId: quality }]));
  });

  it("fences old health and checkpoint reads across A → B → A visits", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const staleHealth = await bridge.knowledgeWorldStorageHealth({ loupistId: value });
    const [staleCheckpoint] = (await bridge.knowledgeWorldCheckpoints({ loupistId: quality })).checkpoints;
    const health = deferred<WorldStorageHealth>();
    const history = deferred<WorldCheckpoints>();
    vi.spyOn(bridge, "knowledgeWorldStorageHealth").mockReturnValueOnce(health.promise);
    vi.spyOn(bridge, "knowledgeWorldCheckpoints").mockReturnValueOnce(history.promise);
    const { card, rerender } = setup(quality, bridge);
    rerender(card(cycle));
    await screen.findByText(/kept in the earlier format/iu);
    rerender(card(quality));
    await screen.findByText(/the stored copies match/iu);
    await firstCheckpoint();
    await act(() => {
      health.resolve(staleHealth);
      history.resolve({ checkpoints: [{ ...staleCheckpoint, seq: 100, reason: "after_reset" }] });
    });
    expect(screen.getByText(/the stored copies match/iu)).toBeVisible();
    expect(screen.queryByTestId("world-restore-row-100")).toBeNull();
  });

  it("restores focus on Escape and discards pending catalogue and preview reads", async () => {
    const { bridge, user } = setup();
    const row = await firstCheckpoint();
    const catalogue = await bridge.knowledgeCatalog({ loupistId: quality });
    const oldCatalogue = deferred<KnowledgeCatalog>();
    vi.spyOn(bridge, "knowledgeCatalog").mockReturnValueOnce(oldCatalogue.promise);
    const restore = vi.spyOn(bridge, "knowledgeWorldRestore");
    await user.click(row);
    await screen.findByText("Checking what would change…");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(row).toHaveFocus());
    await act(() => oldCatalogue.resolve(catalogue));
    expect(restore).not.toHaveBeenCalled();
    const preview = deferred<WorldRestorePreview>();
    restore.mockReturnValueOnce(preview.promise);
    await user.click(row);
    await waitFor(() => expect(restore).toHaveBeenCalledTimes(1));
    expect(confirmButton()).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Escape}");
    await user.click(row);
    await screen.findByText("Names removed");
    await act(() => preview.resolve({ claimsRemoved: 61_001, claimsReturned: 0, nodesRemoved: 0, nodesReturned: 0, sourcesReadSince: [], lensSectionsAffected: 0 }));
    expect(screen.getByRole("dialog")).not.toHaveTextContent(formatNumber(61_001));
  });

  it("keeps a dispatched restore modal until it settles and ignores the result in another owner's visit", async () => {
    const { bridge, user, onChanged, rerender, card } = setup();
    const row = await firstCheckpoint();
    const mutation = deferred<WorldRestorePreview>();
    const restore = vi.spyOn(bridge, "knowledgeWorldRestore");
    await user.click(row);
    await screen.findByText("Names removed");
    restore.mockReturnValueOnce(mutation.promise);
    await user.click(confirmButton());
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog")).toBeVisible();
    expect(confirmButton()).toHaveAttribute("aria-disabled", "true");
    rerender(card(cycle));
    await screen.findByText(/kept in the earlier format/iu);
    await act(() => mutation.resolve({ claimsRemoved: 0, claimsReturned: 0, nodesRemoved: 0, nodesReturned: 0, sourcesReadSince: ["old-source"], lensSectionsAffected: 0 }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("World restored.")).toBeNull();
    expect(screen.queryByTestId("world-restore-requeue")).toBeNull();
    expect(onChanged).not.toHaveBeenCalled();
  });
});
