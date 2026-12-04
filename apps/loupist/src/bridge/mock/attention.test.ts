import { PreviewBridge } from "../../preview/fixtures";
import { prepareAttention } from "../../preview/scenarios/kit";

it("routes a preview's unread summary to its actual run and its due check to the stored Journal entry", async () => {
  const bridge = new PreviewBridge({ delay_ms: 0 });
  await prepareAttention(bridge);
  const owner = "loupist-quality";
  const snapshot = await bridge.attentionList();
  const unread = snapshot.items.find(item => item.kind === "unreadResults")!;
  const check = snapshot.items.find(item => item.kind === "checkDue" && item.daysUntilDue === 2)!;
  expect(unread.recordId).toBe(unread.runId);
  expect(await bridge.inboxRunGet({ loupistId: owner, runId: unread.recordId })).toMatchObject({ runId: unread.recordId });
  const journal = await bridge.journalList({ loupistId: owner });
  expect(journal.find(entry => entry.journalId === check.recordId)?.check?.claim).toBe(check.title);
  const events: number[] = [];
  const stop = bridge.onAttentionChanged(next => { events.push(next.revision); }, () => {});
  await bridge.inboxMarkRead({ loupistId: owner, runIds: [unread.recordId] });
  await bridge.journalArchive({ loupistId: owner, journalId: check.recordId, archived: true });
  const after = await bridge.attentionList();
  expect(after.items.filter(item => item.kind === "unreadResults").map(item => item.recordId)).not.toContain(unread.recordId);
  expect(after.items.some(item => item.recordId === check.recordId)).toBe(false);
  expect(events).toEqual([snapshot.revision + 1, snapshot.revision + 2]);
  stop();
});
