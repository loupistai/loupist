import { createMockBridgeState } from "./state";
import { knowledgeGraphJob, knowledgeGraphRetrySource, knowledgeGraphSettingsGet, knowledgeLensRead, knowledgeResearchSearch, lensSectionEdit } from "./knowledge";
import type { PageView } from "../../contracts/lens";
import type { GraphJobView, GraphProcessingSettings, ResearchRecord, SourceDetail } from "../../contracts/knowledge";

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
