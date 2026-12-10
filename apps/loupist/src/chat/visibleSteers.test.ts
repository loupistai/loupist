import type { ChatControlReceipt, ChatMessage, ChatThread } from "../types";
import { buildDisplayTimeline, deliveredSteerMessage, sliceUtf8Bytes } from "./visibleSteers";

const before = "한울정밀 영업이익률 📈";
const after = "재고일수 비교 🧮";
const offset = new TextEncoder().encode(before).length;
const at = "2026-12-02T00:00:00Z";
const instruction: ChatControlReceipt = {
  message_id: "user-steer", prompt: "새 라인을 비교해 줘.", created_at: at, mode: "steer",
  steering: { clientId: "client", runId: "run", answerId: "answer", answerByteOffset: offset, deliveryState: "delivered" },
};
const answer: ChatMessage = { id: "answer", role: "assistant", created_at: at, content: before + after };
const read = (entries: ReturnType<typeof buildDisplayTimeline>) =>
  entries.map(entry => [entry.key, entry.kind === "answer_segment" ? entry.slice.text : entry.message.content]);

it("slices Hangul and emoji at UTF-8 byte boundaries", () => {
  expect(offset).toBeGreaterThan(before.length);
  expect(sliceUtf8Bytes(answer.content, 0, offset)).toBe(before);
  expect(sliceUtf8Bytes(answer.content, offset)).toBe(after);
  expect(sliceUtf8Bytes("a\ufeffb", 1)).toBe("\ufeffb");
});

it("uses the finalized message-ID offsets and preserves the bubble key from waiting to saved", () => {
  const live = { ...answer, id: "local-answer", run_id: "run", status: "streaming" as const };
  const expected = [
    ["answer-key/before/steer:client", before],
    ["steer:client", instruction.prompt],
    ["answer-key", after],
  ];
  const delivered = { ...live, delivered_instructions: [instruction] };
  expect(read(buildDisplayTimeline([delivered], ["answer-key"]))).toEqual(expected);

  const draft = { ...instruction, steering: { ...instruction.steering, answerByteOffset: offset + 1 } };
  const complete = { ...answer, delivered_instructions: [draft], steering_offsets: { [instruction.message_id]: offset } };
  expect(read(buildDisplayTimeline([complete], ["answer-key"]))).toEqual(expected);
  const savedTimeline: ChatThread["timeline"] = [
    { kind: "answer", message_id: answer.id, start_byte: 0, end_byte: offset },
    { kind: "message", message_id: instruction.message_id },
    { kind: "answer", message_id: answer.id, start_byte: offset, end_byte: new TextEncoder().encode(answer.content).length },
  ];
  expect(read(buildDisplayTimeline([deliveredSteerMessage(instruction), answer], ["native-steer", "answer-key"], savedTimeline))).toEqual(expected);
});

it("keeps delivery order at a shared byte boundary and draws no empty prose before a zero-offset steer", () => {
  const first = { ...instruction, steering: { ...instruction.steering, answerByteOffset: 0 } };
  const second = { ...first, message_id: "second", steering: { ...first.steering, clientId: "second-client" } };
  const live = { ...answer, id: "live", run_id: "run", delivered_instructions: [first, second] };
  const entries = buildDisplayTimeline([live], ["answer-key"]);
  expect(entries.map(entry => entry.key)).toEqual(["steer:client", "steer:second-client", "answer-key"]);
  const [prefix, bubble] = buildDisplayTimeline([{ ...live, progress: { startedAtMs: 1, finishedAtMs: null, items: [] } }], ["answer-key"]);
  expect(prefix).toMatchObject({ kind: "answer_segment", slice: { text: "", isFinalSegment: false, first: true } });
  expect(bubble).toMatchObject({ key: "steer:client" });
});

it("keeps a legacy steer in saved message order", () => {
  const legacy: ChatMessage = { role: "user", id: "legacy", content: instruction.prompt, created_at: at, steer: true };
  const entries = buildDisplayTimeline([legacy, answer], ["legacy", "answer"]);
  expect(entries.map(entry => [entry.kind, entry.key])).toEqual([["message", "legacy"], ["message", "answer"]]);
});

it("keeps the whole recovered placeholder or Unicode answer when a historical offset is stale", () => {
  const receipt = { ...instruction, steering: { ...instruction.steering, answerByteOffset: 1 } };
  const user = deliveredSteerMessage(receipt);
  for (const recovered of [answer, { ...answer, status: "aborted" as const, content: "Response stopped." }]) {
    const entries = buildDisplayTimeline([user, recovered], [user.id, answer.id]);
    expect(entries.map(entry => [entry.kind, entry.message.content])).toEqual([
      ["message", receipt.prompt], ["message", recovered.content],
    ]);
  }
});
