import { describe, expect, it } from "vitest";
import type { ChatMessage, ScheduleReceipt } from "../types";
import { dedupeConversationScheduleReceipts } from "./scheduleReceipts";

const learningProposal = (overrides: Partial<Exclude<ScheduleReceipt, { question: string }>> = {}): ScheduleReceipt => ({
  task_id: "task-learn-1",
  title: "반도체 제조·공급망 자율 학습",
  revision: 1,
  action: "created",
  status: "paused",
  schedule: { kind: "weekly", days: [1], hour: 9, minute: 0, timezone: "Asia/Seoul" },
  target: { kind: "new_chat" },
  next_run_at_ms: null,
  use_memory: true,
  update_memory: true,
  awaiting_confirmation: true,
  program: { depth: "standard", scope: { connections: "all_enabled", web: true }, keeps: { sources: true, lens: true, asset_reads: true } },
  ...overrides,
});

const assistant = (id: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  role: "assistant",
  status: "complete",
  content: "Reply.",
  created_at: "2026-12-02T04:20:00Z",
  ...extra,
});

describe("dedupeConversationScheduleReceipts", () => {
  it("suppresses a viewed or duplicated awaiting proposal on subsequent unrelated turns", () => {
    const messages: ChatMessage[] = [
      assistant("m1", { schedule_receipts: [learningProposal({ action: "created" })] }),
      assistant("m2", {
        research_sessions: [
          { chatId: "chat-oneoff", handoffId: "handoff-first", title: "HBM" },
          { chatId: "chat-sibling", handoffId: "handoff-second", title: "DRAM" },
        ],
        schedule_receipts: [learningProposal({ action: "viewed" })],
      }),
      assistant("m3", { schedule_receipts: [learningProposal({ action: "created" })] }),
    ];
    const result = dedupeConversationScheduleReceipts(messages);
    expect(result[0]).toHaveLength(1);
    expect(result[1]).toHaveLength(0);
    expect(result[2]).toHaveLength(0);
  });

  it("preserves mutation provenance when a same-turn read follows create/update (P1-2)", () => {
    const messages: ChatMessage[] = [
      assistant("m1", {
        research_session_id: "chat-same-turn",
        schedule_receipts: [
          learningProposal({ action: "created", revision: 1 }),
          learningProposal({ action: "viewed", revision: 1 }),
        ],
      }),
      assistant("m2", {
        schedule_receipts: [learningProposal({ action: "viewed", revision: 1 })],
      }),
    ];
    const result = dedupeConversationScheduleReceipts(messages);
    expect(result[0]).toHaveLength(1);
    expect(result[0]?.[0]).toMatchObject({ task_id: "task-learn-1", action: "created", revision: 1 });
    expect(result[1]).toHaveLength(0);
  });

  it("keeps the first unconfirmed proposal on a standalone non-handoff turn even if legacy history saved viewed (P1-2)", () => {
    const messages: ChatMessage[] = [
      assistant("m1", { schedule_receipts: [learningProposal({ action: "viewed", revision: 1 })] }),
      assistant("m2", { schedule_receipts: [learningProposal({ action: "viewed", revision: 1 })] }),
    ];
    const result = dedupeConversationScheduleReceipts(messages);
    expect(result[0]).toHaveLength(1);
    expect(result[1]).toHaveLength(0);
  });

  it("keeps a same-turn read of a newer proposal revision from claiming its update", () => {
    const messages: ChatMessage[] = [
      assistant("m1", {
        schedule_receipts: [
          learningProposal({ action: "created", revision: 1 }),
          learningProposal({ action: "viewed", revision: 2 }),
        ],
      }),
      assistant("m2", { schedule_receipts: [learningProposal({ action: "updated", revision: 2 })] }),
      assistant("m3", { schedule_receipts: [learningProposal({ action: "updated", revision: 2 })] }),
    ];
    const result = dedupeConversationScheduleReceipts(messages);
    expect(result).toEqual([
      [learningProposal({ action: "viewed", revision: 2 })],
      [learningProposal({ action: "updated", revision: 2 })],
      [],
    ]);
  });

  it("keeps intentional views and lifecycle receipts of active/confirmed schedules (P2-6)", () => {
    const active = learningProposal({ awaiting_confirmation: false, status: "active", program: undefined });
    const messages: ChatMessage[] = [
      assistant("m1", { schedule_receipts: [{ ...active, action: "created" }] }),
      assistant("m2", { schedule_receipts: [{ ...active, action: "viewed" }] }),
      assistant("m3", { schedule_receipts: [{ ...active, action: "started" }] }),
      assistant("m4", { schedule_receipts: [{ ...active, action: "viewed" }] }),
      assistant("m5", { schedule_receipts: [{ ...active, action: "deleted" }] }),
    ];
    expect(dedupeConversationScheduleReceipts(messages).map((list) => list?.length)).toEqual([1, 1, 1, 1, 1]);
  });
});
