import type { ChatControlReceipt, ChatMessage, ChatThread } from "../types";

export type PendingSteer = {
  clientId: string;
  runId: string;
  text: string;
  createdAt: string;
  queuedItemId?: string;
  receipt?: ChatControlReceipt;
};

export type AnswerSlice = {
  text: string;
  startByte: number;
  isFinalSegment: boolean;
  first: boolean;
  segmentKey: string;
};

type DisplayMessage = { index: number; key: string; message: ChatMessage };
type DisplaySteer = DisplayMessage & { kind: "message" | "pending_steer"; offset: number };
export type DisplayEntry =
  | (DisplayMessage & { kind: "message" | "pending_steer" })
  | (DisplayMessage & { kind: "answer_segment"; slice: AnswerSlice });

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

export function sliceUtf8Bytes(text: string, startByte: number, endByte?: number) {
  return decoder.decode(encoder.encode(text).subarray(startByte, endByte));
}

const steerKey = (clientId: string) => `steer:${clientId}`;

export function deliveredSteerMessage(receipt: ChatControlReceipt): ChatMessage {
  return {
    id: receipt.message_id, content: receipt.prompt, created_at: receipt.created_at,
    role: "user", status: "complete", steer: true, steering: receipt.steering,
  };
}

/** A detached save updates the answer row. Its instruction rows are stored separately. */
export function retainDeliveredSteering(shown: ChatMessage, stored: ChatMessage): ChatMessage {
  const delivered_instructions = stored.delivered_instructions ?? shown.delivered_instructions;
  const steering_offsets = stored.steering_offsets ?? shown.steering_offsets;
  return {
    ...stored,
    ...(shown.feedback && (!stored.feedback || shown.feedback.updatedAt > stored.feedback.updatedAt) ? { feedback: shown.feedback } : {}),
    ...(delivered_instructions ? { delivered_instructions } : {}),
    ...(steering_offsets ? { steering_offsets } : {}),
  };
}

function queuedSteerMessage(pending: PendingSteer): ChatMessage {
  return { id: pending.clientId, role: "user", content: pending.text, created_at: pending.createdAt, status: "complete", steer: true };
}

/** Project one canonical answer at each interruption without changing the SDK transcript. */
export function buildDisplayTimeline(
  messages: readonly ChatMessage[],
  messageKeys: readonly string[],
  timeline?: ChatThread["timeline"],
  pendingSteers: readonly PendingSteer[] = [],
): DisplayEntry[] {
  const byId = new Map(messages.map((message, index) => [message.id, index]));
  const answerByRun = new Map(messages.flatMap((message, index) => message.run_id && message.role === "assistant"
    ? [[message.run_id, index] as const] : []));
  const savedOffsets = new Map<string, number>();
  const rangeEnds = new Map<string, number>();
  for (const item of timeline ?? []) {
    if (item.kind === "answer") {
      rangeEnds.set(item.message_id, item.end_byte);
    } else {
      const index = byId.get(item.message_id);
      const steer = index === undefined ? undefined : messages[index]?.steering;
      if (steer) savedOffsets.set(item.message_id, rangeEnds.get(steer.answerId) ?? 0);
    }
  }

  const steersByAnswer = new Map<number, Map<string, DisplaySteer>>();
  const placed = new Set<string>();
  const linkedSavedSteers = new Set<string>();
  const addSteer = (clientId: string, answerIndex: number, entry: Omit<DisplaySteer, "key">) => {
    const steers = steersByAnswer.get(answerIndex) ?? new Map<string, DisplaySteer>();
    steers.set(clientId, { ...entry, key: steerKey(clientId) });
    steersByAnswer.set(answerIndex, steers);
    placed.add(clientId);
  };
  const addDelivered = (message: ChatMessage, answerIndex: number, index: number) => {
    const steering = message.steering!;
    const offset = messages[answerIndex]?.steering_offsets?.[message.id]
      ?? savedOffsets.get(message.id) ?? steering.answerByteOffset;
    addSteer(steering.clientId, answerIndex, { kind: "message", index, message, offset });
  };

  for (const [index, message] of messages.entries()) {
    for (const receipt of message.delivered_instructions ?? []) {
      addDelivered(deliveredSteerMessage(receipt), index, index);
    }
    if (message.steering) {
      const answerIndex = byId.get(message.steering.answerId) ?? answerByRun.get(message.steering.runId);
      if (answerIndex !== undefined && messages[answerIndex]?.role === "assistant") {
        addDelivered(message, answerIndex, index);
        linkedSavedSteers.add(message.id);
      }
      // A saved steer also supersedes a local receipt if its answer is temporarily absent.
      else placed.add(message.steering.clientId);
    }
  }

  // A control receipt may arrive before the stream chunk. The chunk and saved
  // message take precedence, including when finalization corrected the offset.
  for (const pending of pendingSteers) {
    if (placed.has(pending.clientId)) continue;
    const answerId = pending.receipt?.steering.answerId;
    const index = (answerId ? byId.get(answerId) : undefined) ?? answerByRun.get(pending.runId);
    if (index === undefined) continue;
    if (pending.receipt) {
      addDelivered(deliveredSteerMessage(pending.receipt), index, index);
    } else {
      // Give the queued bubble the same slot as a delivery at the current answer boundary.
      // The live footer follows it from the start, so it does not move out of the way on delivery.
      addSteer(pending.clientId, index, {
        kind: "pending_steer", index, message: queuedSteerMessage(pending), offset: encoder.encode(messages[index].content).length,
      });
    }
  }

  const result: DisplayEntry[] = [];
  for (const [index, message] of messages.entries()) {
    const key = message.steering ? steerKey(message.steering.clientId) : messageKeys[index] ?? message.id;
    if (linkedSavedSteers.has(message.id)) continue;
    const steers = steersByAnswer.get(index);
    if (!steers?.size) {
      result.push({ kind: "message", index, key, message });
      continue;
    }
    let start = 0;
    let first = true;
    for (const { offset: end, ...steer } of [...steers.values()].sort((left, right) => left.offset - right.offset)) {
      if (end > start || (first && message.progress)) {
        const segmentKey = `${key}/before/${steer.key}`;
        result.push({
          kind: "answer_segment", index, key: segmentKey, message,
          slice: { text: sliceUtf8Bytes(message.content, start, end), startByte: start, first, isFinalSegment: false, segmentKey },
        });
        first = false;
      }
      result.push(steer);
      start = end;
    }
    result.push({
      kind: "answer_segment", index, key, message,
      slice: { text: sliceUtf8Bytes(message.content, start), startByte: start, first, isFinalSegment: true, segmentKey: key },
    });
  }
  for (const pending of pendingSteers) {
    if (placed.has(pending.clientId)) continue;
    result.push({
      kind: pending.receipt ? "message" : "pending_steer",
      key: steerKey(pending.clientId), index: messages.length - 1,
      message: pending.receipt ? deliveredSteerMessage(pending.receipt) : queuedSteerMessage(pending),
    });
  }
  return result;
}
