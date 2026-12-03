import { invoke } from "@tauri-apps/api/core";
import nativeEntry from "../../src-tauri/src/lib.rs?raw";
import { createLoupistBridge } from "./tauriBridge";
import type { ChatStreamEvent } from "../types";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), Channel: class { onmessage?: (event: unknown) => void } }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(() => Promise.resolve(() => {})) }));

beforeEach(() => vi.mocked(invoke).mockReset());

it("sends only the correction intent in the native request envelope", async () => {
  const bridge = createLoupistBridge();
  vi.mocked(invoke).mockResolvedValue(null);
  for (const action of ["dispute", "keep_current", "clear"] as const) {
    const request = { loupistId: "owner", claimId: "claim", action };
    await bridge.knowledgeWorldClaimCorrect(request);
    expect(invoke).toHaveBeenLastCalledWith("knowledge_world_claim_correct", { request });
  }
  for (const action of ["add_alias", "remove_alias", "merge", "split", "keep_apart", "clear_keep_apart"] as const) {
    const target = action === "add_alias" || action === "remove_alias" ? { alias: "별칭" } : { otherNodeId: "other" };
    const request = { loupistId: "owner", nodeId: "survivor", action, ...target };
    await bridge.knowledgeWorldEntityCorrect(request);
    expect(invoke).toHaveBeenLastCalledWith("knowledge_world_entity_correct", { request });
  }
});

it("passes typed intent to native commands in the request envelope", async () => {
  const bridge = createLoupistBridge();
  vi.mocked(invoke).mockResolvedValue(undefined);
  await bridge.knowledgeSourceSelectionResolve({ source: { loupistId: "a", recordId: "r", revisionId: "v", spanId: "s", purpose: "renderer_inspection" }, selection: { startUtf16: 2, endUtf16: 8, text: "phrase" } });
  expect(invoke).toHaveBeenLastCalledWith("knowledge_source_selection_resolve", { request: { source: { loupistId: "a", recordId: "r", revisionId: "v", spanId: "s", purpose: "renderer_inspection" }, selection: { startUtf16: 2, endUtf16: 8, text: "phrase" } } });
  await bridge.knowledgeMap({ loupistId: "loupist-quality", maxNodes: 120 });
  expect(invoke).toHaveBeenLastCalledWith("knowledge_map", { request: { loupistId: "loupist-quality", maxNodes: 120 } });
  const save = { loupist_id: "owner", thread_id: "thread", message_id: "reply" };
  await bridge.chatSaveRetry(save);
  expect(invoke).toHaveBeenLastCalledWith("chat_save_retry", { request: save });
  await bridge.chatSaveDiscard(save);
  expect(invoke).toHaveBeenLastCalledWith("chat_save_discard", { request: save });
  const reread = { loupistId: "loupist-quality", restoredRevisionId: "rev-restored", recordIds: ["rec-source"], maxLlmCalls: 32 };
  await bridge.knowledgeWorldRereadSources(reread);
  expect(invoke).toHaveBeenLastCalledWith("knowledge_world_reread_sources", { request: reread });
  await bridge.workspaceUiWrite({ version: 1, panels: {} } as never);
  expect(invoke).toHaveBeenLastCalledWith("workspace_ui_write", { request: { state: { version: 1, panels: {} } } });
  await bridge.loupistSelect("loupist-quality");
  expect(invoke).toHaveBeenLastCalledWith("loupist_select", { loupist_id: "loupist-quality" });
});

it("passes asset intent to Rust as typed, with a picked listing's fields as the reference", async () => {
  const bridge = createLoupistBridge();
  vi.mocked(invoke).mockResolvedValue(undefined);
  const asset = { loupistId: "a", assetId: "ast_0123456789abcdef" };
  await bridge.assetLookup({ loupistId: "a", query: "literal [" });
  expect(invoke).toHaveBeenLastCalledWith("asset_lookup", { request: { loupistId: "a", query: "literal [" } });
  const picked = { loupistId: "a", name: "NVIDIA", reference: { figi: "BBG000BBJQV0", ticker: "NVDA", exchange: "US", securityType: "Common Stock" } };
  await bridge.assetFollowName(picked);
  expect(invoke).toHaveBeenLastCalledWith("asset_follow_name", { request: picked });
  await bridge.assetFollowName({ loupistId: "a", name: "Harbor Fund" });
  expect(invoke).toHaveBeenLastCalledWith("asset_follow_name", { request: { loupistId: "a", name: "Harbor Fund" } });
  for (const [method, command] of [
    ["assetFollow", "asset_follow"], ["assetUnfollow", "asset_unfollow"], ["assetPageGet", "asset_page_get"],
    ["assetPriceCheck", "asset_price_check"], ["assetPriceSeries", "asset_price_series"], ["assetPageSeen", "asset_page_seen"],
  ] as const) {
    await bridge[method](asset);
    expect(invoke).toHaveBeenLastCalledWith(command, { request: asset });
  }
  await bridge.assetPageGet({ loupistId: "a", ticker: "NVDA" });
  expect(invoke).toHaveBeenLastCalledWith("asset_page_get", { request: { loupistId: "a", ticker: "NVDA" } });
  await bridge.assetsList({ loupistId: "a" });
  expect(invoke).toHaveBeenLastCalledWith("assets_list", { request: { loupistId: "a" } });
  await bridge.watchlistQuotes({ loupistId: "a" });
  expect(invoke).toHaveBeenLastCalledWith("watchlist_quotes", { request: { loupistId: "a" } });
  const clear = { ...asset, entityId: null };
  await bridge.assetEntitySet(clear);
  expect(invoke).toHaveBeenLastCalledWith("asset_entity_set", { request: clear });
});

it("never lets the renderer choose the acknowledged notice version", async () => {
  vi.mocked(invoke).mockResolvedValue({ notice_acknowledged_version: 1 });
  const bridge = createLoupistBridge();
  await bridge.noticeAcknowledge();
  expect(invoke).toHaveBeenLastCalledWith("notice_acknowledge", undefined);
});

it("carries offline intent when following or checking an asset from the native bridge", async () => {
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  try {
    const bridge = createLoupistBridge();
    const asset = { loupistId: "a", assetId: "ast_0123456789abcdef" };
    await bridge.assetFollow(asset);
    expect(invoke).toHaveBeenLastCalledWith("asset_follow", { request: { ...asset, storedOnly: true } });
    await bridge.assetPriceCheck(asset);
    expect(invoke).toHaveBeenLastCalledWith("asset_price_check", { request: { ...asset, storedOnly: true } });
    const name = { loupistId: "a", name: "NVIDIA", reference: { ticker: "NVDA", exchange: "US" } };
    await bridge.assetFollowName(name);
    expect(invoke).toHaveBeenLastCalledWith("asset_follow_name", { request: { ...name, storedOnly: true } });
  } finally {
    online.mockRestore();
  }
});

it("passes Track daily as a typed scheduled preset", async () => {
  const bridge = createLoupistBridge();
  const request = { loupistId: "a", preset: "asset-daily", subjects: [{ asset: "ast_123" }] } as const;
  await bridge.scheduledTaskFromPreset({ ...request, subjects: [...request.subjects] });
  expect(invoke).toHaveBeenLastCalledWith("scheduled_task_from_preset", { request });
});

it("passes the morning summary preset without a renderer task definition", async () => {
  const bridge = createLoupistBridge();
  const request = { loupistId: "a", preset: "morning-summary" } as const;
  await bridge.scheduledTaskFromPreset(request);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("scheduled_task_from_preset", { request });
});

it("sends confirmation on the explicit Run now request", async () => {
  const bridge = createLoupistBridge();
  const request = { loupist_id: "a", task_id: "task-1", confirm: true };
  await bridge.scheduledTaskRunNow(request);
  expect(invoke).toHaveBeenLastCalledWith("scheduled_task_run_now", { request });
});

it("passes artifact revision selection and restore concurrency intent to Rust", async () => {
  const bridge = createLoupistBridge();
  vi.mocked(invoke).mockResolvedValue(undefined);
  await bridge.chatArtifactRead("loupist", "chat", "chart", 2);
  expect(invoke).toHaveBeenLastCalledWith("chat_artifact_read", { request: { loupist_id: "loupist", thread_id: "chat", artifact_id: "chart", revision_id: 2 } });
  await bridge.chatArtifactVersions("loupist", "chat", "chart");
  expect(invoke).toHaveBeenLastCalledWith("artifact_versions", { request: { loupist_id: "loupist", thread_id: "chat", artifact_id: "chart" } });
  const request = { loupist_id: "loupist", thread_id: "chat", artifact_id: "chart", revision_id: 2, expected_current_revision: 4 };
  await bridge.chatArtifactRestore(request);
  expect(invoke).toHaveBeenLastCalledWith("artifact_restore", { request });
});

it("preserves native cancellation and missing results", async () => {
  const bridge = createLoupistBridge();
  vi.mocked(invoke).mockResolvedValue(null);
  expect(await bridge.pickFile({ title: "Holdings", filters: [{ name: "CSV", extensions: ["csv"] }] })).toBeNull();
  expect(await bridge.exportSave({ suggestedName: "map.png", bytes: [1], kind: "png", title: "Save image" })).toBeNull();
  expect(await bridge.siteFavicon("https://example.com")).toBeNull();
  expect(invoke).toHaveBeenLastCalledWith("site_favicon", { url: "https://example.com" });
});

it("reads the native clipboard image without passing renderer clipboard data", async () => {
  const bridge = createLoupistBridge();
  vi.mocked(invoke).mockResolvedValue({ status: "tooLarge" });
  expect(await bridge.clipboardReadImage()).toEqual({ status: "tooLarge" });
  expect(invoke).toHaveBeenLastCalledWith("clipboard_read_image", undefined);
});

it("passes a Chat's model and the resolved send separately to the host", async () => {
  const bridge = createLoupistBridge();
  const chat = { loupist_id: "loupist-a", thread_id: "chat-a" };
  const lastSent = { modelProfileId: "luna", thinkingLevel: "medium", runOptions: {} };
  const request = { kind: "set" as const, chat, selection: null, lastSent };
  await bridge.chatComposerModelWrite(request);
  expect(invoke).toHaveBeenLastCalledWith("chat_composer_model_write", { request });
  vi.mocked(invoke).mockResolvedValue(lastSent);
  expect(await bridge.chatComposerModelRead({ chat: null })).toEqual(lastSent);
  expect(invoke).toHaveBeenLastCalledWith("chat_composer_model_read", { request: { chat: null } });
});

it("streams observed commands through the on_event channel", async () => {
  const bridge = createLoupistBridge();
  const observer = vi.fn();
  vi.mocked(invoke).mockResolvedValue({ run_id: "run-1" });
  const request = { loupist_id: "loupist-quality", thread_id: "thread-1", prompt: "Hi" };
  await bridge.chatSend(request as never, observer);
  const [command, args] = vi.mocked(invoke).mock.calls.at(-1)!;
  expect(command).toBe("chat_send");
  expect(args).toMatchObject({ request });
  const event: ChatStreamEvent = { type: "started", run_id: "run-1" };
  (args as { on_event: { onmessage: (event: ChatStreamEvent) => void } }).on_event.onmessage(event);
  expect(observer).toHaveBeenCalledWith(event);
});

/** Command names in `generate_handler![...]`, the only native IPC registry. */
const registeredCommands = (source: string) => {
  const block = source.match(/generate_handler!\[([\s\S]*?)\n\s*\]\)/)?.[1];
  if (!block) throw new Error("generate_handler! registry not found");
  return new Set(
    block
      .replace(/\/\/.*$/gm, "")
      // A command compiled only into e2e builds has no caller in the shipped bridge.
      .replace(/#\[cfg\([^\]]*feature = "e2e"[^\]]*\]\s*[^,]+,/g, "")
      .replace(/#\[[^\]]*\]/g, "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((path) => path.split("::").at(-1)!),
  );
};

it("sends only registered native commands, and every registered command has a bridge caller", async () => {
  vi.mocked(invoke).mockResolvedValue(undefined);
  const bridge = createLoupistBridge() as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const method of Object.values(bridge)) await method(undefined, () => {}, undefined, undefined);
  const sent = new Set(vi.mocked(invoke).mock.calls.map(([command]) => command));
  const registered = registeredCommands(nativeEntry);
  expect(sent.size).toBeGreaterThan(100);
  expect([...sent].filter((command) => !registered.has(command))).toEqual([]);
  expect([...registered].filter((command) => !sent.has(command))).toEqual([]);
});

it("passes the explicit Source retry intent to the host", async () => {
  const bridge = createLoupistBridge();
  vi.mocked(invoke).mockResolvedValue(undefined);
  await bridge.knowledgeGraphRetrySource({ loupistId: "a", recordId: "source-a" });
  expect(invoke).toHaveBeenLastCalledWith("knowledge_graph_retry_source", { request: { loupistId: "a", recordId: "source-a" } });
});

it("sends legacy export intent without paths and subscribes to host status", async () => {
  const { listen } = await import("@tauri-apps/api/event");
  const bridge = createLoupistBridge();
  for (const [method, command] of [
    ["legacyHoldingsStatus", "legacy_holdings_status"], ["legacyHoldingsRetry", "legacy_holdings_retry"],
    ["legacyHoldingsReveal", "legacy_holdings_reveal"], ["legacyHoldingsSaveCopy", "legacy_holdings_save_copy"],
    ["legacyHoldingsDismiss", "legacy_holdings_dismiss"],
  ] as const) {
    await bridge[method]();
    expect(invoke).toHaveBeenLastCalledWith(command, undefined);
  }
  const handler = vi.fn();
  const unlisten = vi.fn();
  vi.mocked(listen).mockResolvedValueOnce(unlisten);
  const stop = bridge.onLegacyHoldingsChanged(handler);
  expect(listen).toHaveBeenLastCalledWith("legacy-holdings-changed", expect.any(Function));
  const callback = vi.mocked(listen).mock.calls.at(-1)![1];
  const status = { state: "failed", dismissed: false };
  callback({ event: "legacy-holdings-changed", id: 1, payload: status });
  expect(handler).toHaveBeenCalledWith(status);
  await Promise.resolve();
  stop();
  expect(unlisten).toHaveBeenCalledOnce();
  callback({ event: "legacy-holdings-changed", id: 1, payload: status });
  expect(handler).toHaveBeenCalledOnce();
});

it.each([
  ["onBotInboxChanged", "bot-inbox-changed", { loupist_id: "a", item: { client_uuid: "11111111-1111-4111-8111-111111111111" } }],
  ["onAttentionChanged", "attention-changed", { epoch: "current", revision: 12, items: [], unavailableScopes: [], resolved: [], tasks: [], handoffs: {} }],
  ["onProviderStatus", "provider-status", { provider: "openai", status: { state: "needs_reconnect" } }],
] as const)("%s retries attachment and signals ready only once Tauri listens", async (method, name, payload) => {
  const { listen } = await import("@tauri-apps/api/event");
  vi.mocked(invoke).mockResolvedValue(undefined);
  vi.mocked(listen).mockClear();
  const bridge = createLoupistBridge();
  const handler = vi.fn();
  const ready = vi.fn();
  const unlisten = vi.fn();

  vi.mocked(listen)
    .mockRejectedValueOnce(new Error("listener bridge unavailable"))
    .mockResolvedValueOnce(unlisten);

  const stop = bridge[method](handler, ready);
  // Flush the first rejected listen attempt: ready MUST NOT fire on failure.
  await Promise.resolve();
  await Promise.resolve();
  expect(ready).not.toHaveBeenCalled();

  // Retry succeeds and only then reports ready + delivers live events.
  await vi.waitFor(() => expect(ready).toHaveBeenCalledTimes(1));
  expect(vi.mocked(listen)).toHaveBeenCalledTimes(2);
  const callback = vi.mocked(listen).mock.calls.at(-1)![1];
  expect(listen).toHaveBeenLastCalledWith(name, expect.any(Function));
  callback({ event: name, id: 2, payload });
  expect(handler).toHaveBeenCalledWith(payload);

  stop();
  expect(unlisten).toHaveBeenCalledOnce();
});

it("sends the owner and displayed item identity to attention_item_dismiss", async () => {
  const bridge = createLoupistBridge();
  const request = { loupist_id: "owner", kind: "handoffQuestion", record_id: "bot-handoff-" + "a".repeat(32),
    snapshot_epoch: "current", snapshot_revision: 7 } as const;
  const snapshot = { epoch: "current", revision: 8, items: [], unavailableScopes: [], resolved: [], tasks: [], handoffs: {} };
  vi.mocked(invoke).mockResolvedValueOnce(snapshot);
  await expect(bridge.attentionItemDismiss(request)).resolves.toEqual(snapshot);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("attention_item_dismiss", { request });
});
