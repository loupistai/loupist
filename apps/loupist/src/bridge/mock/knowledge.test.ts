import { createMockBridgeState } from "./state";
import { knowledgeGraphJob, knowledgeGraphRetrySource, knowledgeGraphSettingsGet, knowledgeGrowthEvents, knowledgeLensRead, knowledgeResearchSearch, knowledgeWorldStorageHealth, knowledgeCatalog, knowledgeWorldCheckpoints, knowledgeWorldRestore, knowledgeWorldRereadSources, knowledgeWorldExport, knowledgeMemoryReset, knowledgeMemoryResetPreview, knowledgeWorldClaimCorrect, knowledgeWorldQuery, lensSectionEdit } from "./knowledge";
import type { PageView } from "../../contracts/lens";
import type { GraphEdge, GraphJobView, GraphProcessingSettings, ResearchRecord, SourceDetail } from "../../contracts/knowledge";
import { MockLoupistBridge } from "../mockBridge";

it("returns camelCase marks on edges only and binds a repeated dispute to the same revision", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const loupistId = "loupist-quality", claimId = "claim-http-tcp";
  const query = { loupistId, recordId: "world-protocols", revisionId: "rev-owned-1", centerClaimId: claimId,
    search: "", statuses: [], kinds: [], relations: [], bindingRoles: [], nodeLimit: 20, edgeLimit: 20, byteLimit: 524288 };
  const read = () => bridge.knowledgeWorldQuery(query);
  const before = (await read()).edges[0]!;
  await expect(bridge.knowledgeWorldClaimCorrect({ loupistId, claimId, action: "dispute" })).resolves.toBeUndefined();
  const first = await read();
  const mark = first.edges[0]!.userDispute!;
  expect(mark).toEqual({ atMs: expect.any(Number) });
  expect(first.edges).toEqual([{ ...before, userDispute: mark, status: "disputed", claim: { ...before.claim, status: "disputed" } }]);
  await bridge.knowledgeWorldClaimCorrect({ loupistId, claimId, action: "dispute" });
  expect(await read()).toEqual(first);
  const events = (await bridge.knowledgeGrowthEvents({ loupistId })).events.filter(e => e.kind === "claim_corrected");
  expect(events).toHaveLength(2);
  for (const e of events) expect(e).toMatchObject({ actor: "user", subjectId: claimId, publication: { revisionId: first.revisionId }, origin: { kind: "claim_correction", action: "dispute" } });
  await bridge.knowledgeWorldClaimCorrect({ loupistId, claimId, action: "clear" });
  expect((await read()).edges).toStrictEqual([before]);
});

it("exposes only public identity marks and restores the absorbed endpoint without moving the survivor's own claims", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const loupistId = "loupist-quality", nodeId = "node-http", otherNodeId = "node-quic";
  const query = { loupistId, recordId: "world-protocols", revisionId: "rev-owned-1",
    search: "", statuses: [], kinds: [], relations: [], bindingRoles: [], nodeLimit: 100, edgeLimit: 100, byteLimit: 524288 };
  const read = () => bridge.knowledgeWorldQuery(query);
  const peer = { loupistId, nodeId, otherNodeId };
  const before = await read();
  const node = before.nodes.find(n => n.id === nodeId)!;
  const alias = { loupistId, nodeId, alias: "대체 이름" };
  await expect(bridge.knowledgeWorldEntityCorrect({ ...alias, action: "add_alias" })).resolves.toBeUndefined();
  expect((await read()).nodes.find(n => n.id === nodeId)).toStrictEqual({ ...node, userAliases: [alias.alias] });
  await bridge.knowledgeWorldEntityCorrect({ ...alias, action: "remove_alias" });
  expect((await read()).nodes.find(n => n.id === nodeId)).toStrictEqual(node);
  await bridge.knowledgeWorldEntityCorrect({ ...peer, action: "merge" });
  const joined = await read();
  expect(joined.nodes.find(n => n.id === nodeId)?.userMerges).toStrictEqual([{ nodeId: otherNodeId, name: "QUIC", atMs: expect.any(Number) }]);
  expect(joined.nodes.some(n => n.id === otherNodeId)).toBe(false);
  expect(joined.nodes.find(n => n.id === nodeId)?.properties).toEqual(node.properties);
  const claim = (graph: typeof before, id: string) => graph.edges.find(e => e.claim.id === id)!.endpoints;
  expect(claim(joined, "claim-quic-udp")[0]).toEqual({ nodeId, role: "source" });
  expect(claim(joined, "claim-http-tcp")).toEqual(claim(before, "claim-http-tcp"));
  await bridge.knowledgeWorldEntityCorrect({ ...peer, action: "split" });
  const split = await read();
  expect(claim(split, "claim-quic-udp")).toEqual(claim(before, "claim-quic-udp"));
  expect(split.nodes.find(n => n.id === nodeId)).toStrictEqual({ ...node, keepApart: [{ nodeId: otherNodeId, name: "QUIC" }] });
  expect(split.nodes.find(n => n.id === otherNodeId)?.keepApart).toEqual([{ nodeId, name: "HTTP" }]);
  await expect(bridge.knowledgeWorldEntityCorrect({ ...peer, action: "split" })).rejects.toMatchObject({ code: "correction_not_offered" });
  await bridge.knowledgeWorldEntityCorrect({ ...peer, action: "clear_keep_apart" });
  expect((await read()).nodes.find(n => n.id === nodeId)).toStrictEqual(node);
});

it("keeps both conflict witnesses while a reference end is withdrawn and restores the ending on Clear", async () => {
  const state = createMockBridgeState(0);
  const loupistId = "loupist-quality", claimId = "claim-http-tcp", partnerId = "claim-tls-http";
  await knowledgeCatalog(state, { loupistId });
  const store = state.knowledgeStores[loupistId] as { owned: { edges: GraphEdge[] } };
  const target = store.owned.edges.find(edge => edge.claim.id === claimId)!;
  target.ended = true;
  target.end = target.claim.invalidAt = { precision: "date", value: "2025-01-01" };
  target.claim.expiredAt = { precision: "instant", value: "2025-01-02T12:00:00Z" };
  target.claim.qualifiers.push({ key: "end_basis", value: "reference" }, { key: "superseded_by_claim", value: partnerId });
  const read = async (id: string) => (await knowledgeWorldQuery(state, { loupistId, recordId: "world-protocols", revisionId: "rev-owned-1", centerClaimId: id,
    search: "", statuses: [], kinds: [], relations: [], bindingRoles: [], nodeLimit: 20, edgeLimit: 20, byteLimit: 524288 })).edges[0]!;
  const original = await read(claimId), partner = await read(partnerId);
  await knowledgeWorldClaimCorrect(state, { loupistId, claimId, action: "keep_current" });
  const kept = await read(claimId);
  expect(kept.userKeepCurrent).toStrictEqual({ atMs: expect.any(Number) });
  expect(kept).not.toHaveProperty("ended");
  expect(kept.claim.invalidAt).toBeNull();
  expect(kept.claim.expiredAt).toBeNull();
  expect(kept.claim.qualifiers).toContainEqual({ key: "conflicts_with_claim", value: partnerId });
  expect((await read(partnerId)).claim.qualifiers).toContainEqual({ key: "conflicts_with_claim", value: claimId });
  await knowledgeWorldClaimCorrect(state, { loupistId, claimId, action: "clear" });
  const clearedAt = (await knowledgeGrowthEvents(state, { loupistId })).events.find(event =>
    event.kind === "claim_corrected" && typeof event.origin === "object" && "action" in event.origin && event.origin.action === "clear")!.atMs;
  expect(await read(claimId)).toStrictEqual({ ...original, claim: { ...original.claim,
    expiredAt: { precision: "instant", value: new Date(clearedAt).toISOString(), approximate: false } } });
  expect(await read(partnerId)).toStrictEqual(partner);
});

it("refuses forged correction fields and preserves an independently re-added spelling through a split", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const loupistId = "loupist-quality", nodeId = "node-http", otherNodeId = "node-quic";
  const pair = { loupistId, nodeId, otherNodeId };
  const forged = { loupistId, claimId: "claim-http-tcp", action: "dispute" as const, atMs: 1 };
  await expect(bridge.knowledgeWorldClaimCorrect(forged)).rejects.toMatchObject({ code: "invalid" });
  await expect(bridge.knowledgeWorldEntityCorrect({ ...pair, action: "merge", alias: "supplied" })).rejects.toMatchObject({ code: "invalid" });
  const nullPeer = JSON.parse(JSON.stringify({ ...pair, otherNodeId: null, action: "add_alias", alias: "별칭" }));
  await expect(bridge.knowledgeWorldEntityCorrect(nullPeer)).rejects.toMatchObject({ code: "invalid" });
  await expect(bridge.knowledgeWorldEntityCorrect({ loupistId, nodeId, action: "add_alias", alias: "a\u0000b" })).rejects.toMatchObject({ code: "invalid" });
  const name = { loupistId, alias: "별칭" };
  await bridge.knowledgeWorldEntityCorrect({ ...name, nodeId: otherNodeId, action: "add_alias" });
  await bridge.knowledgeWorldEntityCorrect({ ...pair, action: "merge" });
  await bridge.knowledgeWorldEntityCorrect({ ...name, nodeId, action: "remove_alias" });
  await bridge.knowledgeWorldEntityCorrect({ ...name, nodeId, action: "add_alias" });
  await bridge.knowledgeWorldEntityCorrect({ ...pair, action: "split" });
  const view = await bridge.knowledgeWorldQuery({ loupistId, recordId: "world-protocols", revisionId: "rev-owned-1",
    search: name.alias, statuses: [], kinds: [], relations: [], bindingRoles: [], nodeLimit: 100, edgeLimit: 100, byteLimit: 524288 });
  expect(view.nodes.filter(item => item.userAliases?.includes(name.alias)).map(item => item.id).sort()).toEqual([nodeId, otherNodeId]);
});

it("filters matching Notes and Journal entries before limiting the mock research page", async () => {
  const state = createMockBridgeState(0);
  const loupistId = "loupist-quality";
  const search = { loupistId, query: "margin" };
  await knowledgeResearchSearch(state, { loupistId });
  const store = state.knowledgeStores[loupistId] as { research: ResearchRecord[] };
  const note: ResearchRecord = { id: "note", title: "Margin note", recordedAt: "2026-09-01T12:00:00Z", inputs: [] };
  const claimId = "claim-margin";
  const journals: ResearchRecord[] = Array.from({ length: 41 }, (_, index) => ({
    id: `journal-${index}`,
    title: "Newer margin judgment",
    recordedAt: "2026-09-02T12:00:00Z",
    journal: { sectionId: `journal-${index}`, conclusion: "Margin improved" },
    inputs: [{ kind: "world_claim", objectId: claimId, loupistId, label: "Margin" }],
  }));
  store.research = [...journals, note];

  expect((await knowledgeResearchSearch(state, search)).records).toEqual(journals.slice(0, 40));
  expect((await knowledgeResearchSearch(state, { ...search, notesOnly: false })).records).toEqual(journals.slice(0, 40));
  expect((await knowledgeResearchSearch(state, { ...search, notesOnly: true })).records).toEqual([note]);
  expect((await knowledgeResearchSearch(state, { ...search, claimId })).records).toEqual(journals.slice(0, 40));
  expect((await knowledgeResearchSearch(state, { ...search, claimId, notesOnly: true })).records).toEqual([]);

  const notes = Array.from({ length: 41 }, (_, index) => ({ ...note, id: `note-${index}` }));
  store.research = [...journals, ...notes];
  expect((await knowledgeResearchSearch(state, { ...search, notesOnly: true })).records).toEqual(notes.slice(0, 40));
});

it("reads the user's pause separately and retries a stopped Source only on explicit intent", async () => {
  const state = createMockBridgeState(0);
  const loupistId = "loupist-quality";
  await knowledgeGraphSettingsGet(state, { loupistId });
  const store = state.knowledgeStores[loupistId] as { settings: GraphProcessingSettings; jobs: GraphJobView[]; sources: SourceDetail[] };
  const source = store.sources[0]!;
  const job: GraphJobView = { jobId: "stopped", loupistId, worldRecordId: "world", worldRevisionId: "revision", status: "paused_budget", payloadDigest: "digest", createdAtMs: 1, hostMayRedrive: false };
  store.jobs.push(job);
  source.processing = { jobId: job.jobId, status: "paused_budget", error: null };
  store.settings.enrichmentEnabled = true;
  store.settings.helperModelProfileId = "fixture";
  store.settings.paused = false;
  const read = () => knowledgeGraphJob(state, { loupistId, jobId: job.jobId });
  const retry = () => knowledgeGraphRetrySource(state, { loupistId, recordId: source.recordId });
  expect((await read()).status).toBe("paused_budget");
  store.settings.paused = true;
  expect((await read()).status).toBe("paused");
  await expect(retry()).rejects.toThrow();
  store.settings.paused = false;
  expect((await retry()).status).toBe("queued");
  expect(source.processing.status).toBe("queued");
  await expect(retry()).rejects.toThrow();
  job.status = "reconcile_required";
  await expect(retry()).rejects.toThrow();
});

it("files the user's section edit, refuses a stale revision and shows the edit in history", async () => {
  const state = createMockBridgeState(0);
  const loupistId = "loupist-quality";
  await knowledgeGraphSettingsGet(state, { loupistId });
  const store = state.knowledgeStores[loupistId] as { lenses: PageView[] };
  const page = store.lenses.find((lens) => lens.body.kind !== "principle" && lens.body.sections.length > 0)!;
  const section = page.body.kind === "principle" ? undefined : page.body.sections[0]!;
  const request = { loupistId, recordId: page.recordId, sectionKey: section!.key, markdown: "Ventas revisadas por el usuario.", revision: page.revisionId };
  await lensSectionEdit(state, request);
  const read = await knowledgeLensRead(state, { loupistId, recordId: page.recordId });
  const edited = read.body.kind === "principle" ? undefined : read.body.sections.find((item) => item.key === section!.key);
  expect(edited?.markdown).toBe("Ventas revisadas por el usuario.");
  expect(edited?.origin).toBe("user");
  expect(edited?.userEdited?.atMs).toBeTypeOf("number");
  expect(read.history[0]).toMatchObject({ origin: "user", op: "put", outcome: "replaced" });
  await expect(lensSectionEdit(state, { ...request, markdown: "Otra vez." })).rejects.toMatchObject({ code: "conflict" });
});


it("reports storage health per Loupist and records a check only on explicit intent", async () => {
  const state = createMockBridgeState(0);
  const checkHealth = (loupistId: string, check?: boolean) =>
    knowledgeWorldStorageHealth(state, { loupistId, check });
  const rebuilding = await checkHealth("loupist-value");
  expect(rebuilding.worlds[0]).toMatchObject({
    store: "snapshot", state: "rebuilding", evidence: { checks: { equal: 0, mismatch: 1 } },
  });
  expect(await checkHealth("loupist-value")).toEqual(rebuilding);
  const checked = await checkHealth("loupist-value", true);
  expect(checked.worlds[0]).toMatchObject({
    state: "matched", evidence: { checks: { equal: 1, mismatch: 1 } },
  });
  expect(await checkHealth("loupist-value")).toEqual(checked);
  expect((await checkHealth("loupist-cycle")).worlds[0]).toMatchObject({ state: "held", heldReason: "evidence" });
  expect((await checkHealth("loupist-quality")).worlds[0]).toMatchObject({ state: "matched" });
  await expect(checkHealth("loupist-missing")).rejects.toMatchObject({ code: "not_found" });
});

it("previews a checkpoint, publishes it and restores its undo checkpoint", async () => {
  const state = createMockBridgeState(0);
  const loupistId = "loupist-quality";
  const [target] = (await knowledgeWorldCheckpoints(state, { loupistId })).checkpoints;
  const [world] = (await knowledgeCatalog(state, { loupistId })).worlds;
  const request = { loupistId, checkpointSeq: target.seq, revision: world.revisionId! };
  const preview = await knowledgeWorldRestore(state, { ...request, preview: true });
  expect(preview.nodesRemoved).toBeGreaterThan(0);
  expect(preview.revisionId).toBeUndefined();
  const restored = await knowledgeWorldRestore(state, { ...request, preview: false });
  expect(restored.revisionId).not.toBe(request.revision);
  const [undo, retained] = (await knowledgeWorldCheckpoints(state, { loupistId })).checkpoints;
  expect(undo.reason).toBe("before_restore");
  expect(retained).toEqual(target);
  await expect(knowledgeWorldRestore(state, { ...request, preview: false })).rejects.toMatchObject({ code: "conflict" });
  const undone = await knowledgeWorldRestore(state, {
    loupistId, checkpointSeq: undo.seq, revision: restored.revisionId!, preview: false,
  });
  expect(undone.nodesReturned).toBe(preview.nodesRemoved);
});

it("returns the path from a completed World export", async () => {
  const state = createMockBridgeState(0);
  await expect(knowledgeWorldExport(state, { loupistId: "loupist-quality" }))
    .resolves.toBe("/exports/world.json");
});

it("queues each confirmed Source once for the current restored revision", async () => {
  const state = createMockBridgeState(0);
  const loupistId = "loupist-quality";
  const [checkpoint] = (await knowledgeWorldCheckpoints(state, { loupistId })).checkpoints;
  const [world] = (await knowledgeCatalog(state, { loupistId })).worlds;
  const store = state.knowledgeStores[loupistId] as {
    owned: { edges: GraphEdge[] }; settings: GraphProcessingSettings; jobs: GraphJobView[]; sources: SourceDetail[];
  };
  const source = store.sources[0];
  const current = store.owned.edges.find(({ claim }) => claim.evidence.length > 0)!;
  store.owned.edges.push({ ...current, id: "later-edge", claim: { ...current.claim, id: "later-claim" } });
  store.jobs.push({
    jobId: "first-read", loupistId, worldRecordId: world.recordId, worldRevisionId: world.revisionId!,
    status: "completed", payloadDigest: "first-read-digest", createdAtMs: 1, hostMayRedrive: false,
  });
  source.processing = { jobId: "first-read", status: "completed", error: null };
  store.settings.enrichmentEnabled = true;
  store.settings.helperModelProfileId = "fixture";
  const restored = await knowledgeWorldRestore(state, {
    loupistId, checkpointSeq: checkpoint.seq, revision: world.revisionId!, preview: false,
  });
  const request = { loupistId, restoredRevisionId: restored.revisionId!, maxLlmCalls: store.settings.maxLlmCalls, recordIds: restored.sourcesReadSince };
  expect(request.recordIds).toEqual([source.recordId]);
  await expect(knowledgeWorldRereadSources(state, { ...request, restoredRevisionId: world.revisionId! }))
    .rejects.toMatchObject({ code: "conflict" });
  await expect(knowledgeWorldRereadSources(state, request)).resolves.toEqual({ continued: 1, skipped: 0 });
  await expect(knowledgeWorldRereadSources(state, request)).resolves.toEqual({ continued: 0, skipped: 1 });
  expect(store.jobs).toMatchObject([
    { jobId: "first-read", status: "completed" }, { status: "queued", worldRevisionId: restored.revisionId },
  ]);
});

it("skips a Source with no prior jobs when rereading a restored World", async () => {
  const state = createMockBridgeState(0);
  const loupistId = "loupist-quality";
  const [checkpoint] = (await knowledgeWorldCheckpoints(state, { loupistId })).checkpoints;
  const [world] = (await knowledgeCatalog(state, { loupistId })).worlds;
  const store = state.knowledgeStores[loupistId] as {
    owned: { edges: GraphEdge[] }; settings: GraphProcessingSettings; jobs: GraphJobView[]; sources: SourceDetail[];
  };
  const source = store.sources[0];
  const current = store.owned.edges.find(({ claim }) => claim.evidence.length > 0)!;
  store.owned.edges.push({ ...current, id: "later-edge", claim: { ...current.claim, id: "later-claim" } });
  store.settings.enrichmentEnabled = true;
  store.settings.helperModelProfileId = "fixture";
  expect(store.jobs).toEqual([]);
  expect(source.processing).toBeNull();

  const restored = await knowledgeWorldRestore(state, {
    loupistId, checkpointSeq: checkpoint.seq, revision: world.revisionId!, preview: false,
  });
  expect(restored.sourcesReadSince).toEqual([source.recordId]);
  await expect(knowledgeWorldRereadSources(state, {
    loupistId, restoredRevisionId: restored.revisionId!, maxLlmCalls: store.settings.maxLlmCalls,
    recordIds: restored.sourcesReadSince,
  })).resolves.toEqual({ continued: 0, skipped: 1 });
  expect(store.jobs).toEqual([]);
  expect(source.processing).toBeNull();
});

it("clears World restore history on Memory Reset and checkpoints the new head", async () => {
  const state = createMockBridgeState(0);
  const loupistId = "loupist-quality";
  const list = async () => (await knowledgeWorldCheckpoints(state, { loupistId })).checkpoints;
  const revision = async () => (await knowledgeCatalog(state, { loupistId })).worlds[0].revisionId!;
  const [first] = await list();
  await knowledgeWorldRestore(state, {
    loupistId, checkpointSeq: first.seq, revision: await revision(), preview: false,
  });
  const [undo] = await list();
  expect(undo.reason).toBe("before_restore");
  const oldRevision = await revision();

  const expected = await knowledgeMemoryResetPreview(state, { loupistId });
  await knowledgeMemoryReset(state, { loupistId, confirm: true, expected });
  const [checkpoint, ...history] = await list();
  expect(history).toEqual([]);
  expect(checkpoint).toMatchObject({ reason: "after_reset", counts: first.counts });
  expect(checkpoint.seq).toBeGreaterThan(undo.seq);
  const newRevision = await revision();
  expect(newRevision).not.toBe(oldRevision);
  await expect(knowledgeWorldRestore(state, {
    loupistId, checkpointSeq: undo.seq, revision: newRevision, preview: true,
  })).rejects.toMatchObject({ code: "world_restore_unavailable" });
});
