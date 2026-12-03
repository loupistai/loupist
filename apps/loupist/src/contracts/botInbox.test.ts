import { expect, it } from "vitest";
import { mergeBotInboxItems } from "./botInbox";
import type { BotInboxItem } from "./generated";

function entry(client_uuid: string, seq: number): BotInboxItem {
  return {
    client_uuid, seq, revision: 1, state: "queued", hold_reason: null,
    created_at_ms: 1, run_id: null, user_message_id: null, answer_id: null,
    preview: {
      prompt: "Compare margins.", attachments: [], pins: [], as_of: null,
      selected_artifact: null, use_memory: true, update_memory: true, model_profile_id: "test",
    },
  };
}

it("merges a subscribed event, stale acknowledgement and missed changes by revision and UUID", () => {
  const first = entry("a", 1);
  const second = entry("b", 2);
  const admitted = { ...first, revision: 2, state: "admitted" as const, user_message_id: "user-a" };
  let visible = mergeBotInboxItems([], [admitted]);
  visible = mergeBotInboxItems(visible, [second, first, first]);
  expect(visible).toEqual([admitted, second]);

  const finished = { ...admitted, revision: 3, state: "completed" as const, answer_id: "answer-a" };
  const withdrawn = { ...second, revision: 2, state: "withdrawn" as const, preview: null };
  expect(mergeBotInboxItems(visible, [finished, withdrawn])).toEqual([finished, withdrawn]);
});
