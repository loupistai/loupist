import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

async function readLearningConnector(browser, loupistId) {
  const { snapshot, bindings } = await browser.execute(async (loupist_id) => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const [snapshot, bindings] = await Promise.all([
      invoke("marketplace_snapshot"),
      invoke("loupist_capability_list", { loupist_id }),
    ]);
    return { snapshot, bindings };
  }, loupistId);
  const ids = snapshot.catalog.entries.map(entry => entry.id);
  const dotted = ids.filter(id => id.includes("."));
  const ready = new Set(snapshot.connectors.filter(entry => entry.readiness === "ready").map(entry => entry.entry_id));
  const enabled = new Set(bindings.filter(binding => binding.enabled && binding.available && binding.granted_permissions.includes("execute")).map(binding => binding.entry_id));
  const selectedId = dotted.find(id => ready.has(id) && enabled.has(id)) ?? dotted[0] ?? ids[0];
  assert.ok(selectedId, "The marketplace fixture must expose a real connector for learning scope persistence");
  return { selectedId, shape: selectedId.includes(".") ? "dotted" : "plain" };
}

export async function assertLearningConnectorListed(browser, selectedId) {
  const snapshot = await browser.execute(() => window.__TAURI_INTERNALS__.invoke("marketplace_snapshot"));
  assert.ok(snapshot.catalog.entries.some(entry => entry.id === selectedId), `Saved fixture connector ${selectedId} is missing from the catalog`);
}

// The script reads only the selected ID from its own launcher-created app data.
export async function seedLearningConnector(browser, loupistId, appDataDir) {
  const selected = await readLearningConnector(browser, loupistId);
  await writeFile(join(appDataDir, "e2e-slow-handoff", "learning-connection.json"), JSON.stringify(selected.selectedId), { mode: 0o600 });
  return selected;
}

export async function readLearningTask(host, loupistId, taskId, selectedId) {
  const request = { loupist_id: loupistId, task_id: taskId };
  const [task, list] = await Promise.all([host("scheduled_task_get", request), host("scheduled_tasks_list", { loupist_id: loupistId })]);
  assert.equal(task?.id, taskId);
  assert.equal(task.loupist_id, loupistId);
  assert.equal(task.kind, "learning");
  assert.deepEqual(task.program?.scope, { connections: [selectedId], web: false });
  const matching = list.filter(row => row.id === taskId || row.title === task.title);
  assert.equal(matching.length, 1, "The proposal must have exactly one task row");
  assert.equal(matching[0].id, taskId);
  assert.equal(matching[0].revision, task.revision);
  assert.equal(matching[0].awaiting_confirmation, task.awaiting_confirmation);
  return task;
}
