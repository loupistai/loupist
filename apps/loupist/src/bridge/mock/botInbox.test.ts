import { expect, it, vi } from "vitest";
import { completedRun } from "../../test/streamFixtures";
import { MockLoupistBridge } from "../mockBridge";
import type { BotInboxSubmitRequest } from "../../types";

const firstId = "1e5d83bf-0263-415c-b3d4-35a16eb84c37";
const secondId = "b05a8931-43a4-4266-ad3f-2fc101d4b9cf";

function draft(owner: string, client_uuid: string, prompt = "Compare margins."): BotInboxSubmitRequest {
  return {
    loupist_id: owner, client_uuid,
    draft: {
      prompt, use_memory: false, update_memory: false,
      model_profile_id: "", thinking_level: "", run_options: {}, attachments: [],
    },
  };
}

it("accepts duplicate sends offline, edits and withdraws by receipt, and wakes in order on reconnect", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const owner = (await bridge.loupistList())[0]!.id;
  const first = draft(owner, firstId);
  const second = draft(owner, secondId);
  await bridge.botInboxConnectivity({ online: false });
  const a = await bridge.botSubmit(first);
  const b = await bridge.botSubmit(second);
  expect(a.hold_reason).toBe("offline");
  expect(await bridge.botSubmit(first)).toEqual(a);
  await expect(bridge.botSubmit({ ...first, draft: { ...first.draft, as_of: "2025-06-20" } }))
    .rejects.toMatchObject({ code: "conflict" });
  const revised = await bridge.botInboxEdit({
    loupist_id: owner, client_uuid: first.client_uuid, revision: a.revision, prompt: "Check annual margins.",
  });
  expect(revised.preview?.prompt).toBe("Check annual margins.");
  await bridge.botInboxWithdraw(second);
  await bridge.botInboxConnectivity({ online: true });
  await vi.waitFor(async () => {
    const items = await bridge.botInboxSnapshot({ loupist_id: owner });
    expect(items.map(({ seq, state }) => [seq, state])).toEqual([[a.seq, "completed"], [b.seq, "withdrawn"]]);
    expect(items[0]?.user_message_id).toBeTruthy();
    expect(items[0]?.answer_id).toBeTruthy();
  });
});

it("validates and canonicalizes submission UUIDs before accepting a draft", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const owner = (await bridge.loupistList())[0]!.id;
  await bridge.botInboxConnectivity({ online: false });

  await expect(bridge.botSubmit(draft(owner, "not-a-uuid"))).rejects.toMatchObject({ code: "invalid_request" });
  expect(await bridge.botInboxSnapshot({ loupist_id: owner })).toEqual([]);
  const accepted = await bridge.botSubmit(draft(owner, firstId.replaceAll("-", "").toUpperCase()));
  expect(accepted.client_uuid).toBe(firstId);
  expect(await bridge.botSubmit(draft(owner, `{${firstId}}`))).toEqual(accepted);
});

it("reserves an answer ID and pauses Home successors synchronously when Stop is requested", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const owner = (await bridge.loupistList())[0]!.id;
  const resuming = bridge.pauseChatStreams();
  const first = draft(owner, firstId);
  const second = draft(owner, secondId);
  const order: string[] = [];
  const unsubscribe = bridge.onBotInboxChanged(({ item }) => {
    if (item.client_uuid === secondId && item.state === "held") order.push("held");
  });

  try {
    await bridge.botSubmit(first);
    await bridge.botSubmit(second);
    const snapshot = () => bridge.botInboxSnapshot({ loupist_id: owner });
    const admitted = await vi.waitFor(async () => {
      const [item] = await snapshot();
      expect(item?.state).toBe("admitted");
      expect(item?.answer_id).toBeTruthy();
      return item!;
    });
    await bridge.chatWatch({ loupist_id: owner, thread_id: `home-${owner}`, subscription_id: "stop-watch" }, (event) => {
      if (event.type === "aborted") order.push("aborted");
    });

    const stopping = bridge.chatAbort(admitted.run_id!);
    expect(order).toEqual(["held"]);
    await stopping;
    await vi.waitFor(async () => {
      const [stopped, held] = await snapshot();
      expect(stopped).toMatchObject({ state: "stopped", answer_id: admitted.answer_id });
      expect(held).toMatchObject({ state: "held", hold_reason: "reply_stopped" });
      expect(order).toEqual(["held", "aborted"]);
    });
  } finally {
    resuming();
    unsubscribe();
  }
});

it.each([
  { ending: "aborted", state: "stopped", hold: "reply_stopped" },
  { ending: "error", state: "failed", hold: "reply_failed" },
] as const)("publishes $ending before holding queued successors", async ({ ending, state, hold }) => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const owner = (await bridge.loupistList())[0]!.id;
  const resuming = bridge.pauseChatStreams();
  const order: string[] = [];
  const unsubscribe = bridge.onBotInboxChanged(({ item }) => {
    if (item.client_uuid === firstId && item.state === state) order.push(state);
    if (item.client_uuid === secondId && item.state === "held") order.push("held");
  });

  try {
    await bridge.botSubmit(draft(owner, firstId, ending === "aborted" ? "patch timeline abort" : "patch timeline"));
    await bridge.botSubmit(draft(owner, secondId));
    const snapshot = () => bridge.botInboxSnapshot({ loupist_id: owner });
    await vi.waitFor(async () => expect((await snapshot())[0]?.state).toBe("admitted"));
    await bridge.chatWatch({ loupist_id: owner, thread_id: `home-${owner}`, subscription_id: "end-watch" }, (event) => {
      if (event.type === ending) order.push(ending);
      if (ending === "error" && event.type === "progress_patch") throw new Error("Fixture stream failed");
    });
    resuming();

    await vi.waitFor(async () => {
      expect((await snapshot())[1]).toMatchObject({ state: "held", hold_reason: hold });
      expect(order).toEqual([ending, state, "held"]);
    });
  } finally {
    resuming();
    unsubscribe();
  }
});

it("fences pre-restart stream callbacks so releasing an old stream never turns interrupted into completed", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const owner = (await bridge.loupistList())[0]!.id;
  const release = bridge.pauseChatStreams();

  try {
    await bridge.botSubmit(draft(owner, firstId, "Paused before crash"));
    await vi.waitFor(async () => {
      const [item] = await bridge.botInboxSnapshot({ loupist_id: owner });
      expect(item?.state).toBe("admitted");
    });

    // Simulate process restart while the old stream is still paused, then release the old stream.
    bridge.simulateBotInboxRestart();
    release();
    await new Promise((resolve) => setTimeout(resolve, 25));

    const [recovered] = await bridge.botInboxSnapshot({ loupist_id: owner });
    expect(recovered).toMatchObject({ client_uuid: firstId, state: "interrupted", hold_reason: "interrupted" });
    const home = (await bridge.loupistSelect(owner)).threads.find((thread) => thread.home);
    expect(home?.messages.filter((m) => m.role === "assistant")).toHaveLength(0);
  } finally {
    release();
  }
});

it("buffers early synchronous terminal events so admitted with IDs always publishes before completed", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const owner = (await bridge.loupistList())[0]!.id;
  vi.spyOn(bridge, "chatSend").mockImplementation(async (request, observer) => {
    observer({ type: "started", run_id: request.run_id });
    observer({
      type: "completed",
      ...completedRun,
      run_id: request.run_id,
      message_id: "early-reply-1",
      final_text: "Immediate reply",
      created_at: new Date().toISOString(),
      execution_model: { profile_id: "model-test", name: "GPT-6.1 Sol", provider: "openai-codex", model: "gpt-6.1-sol", thinking_level: "medium", run_options: {} },
      agent_harness: { schema: "loupist-agent-harness/1", mode: "chat" as const, skill_ids: [], capability_ids: [], digest: "b".repeat(64) },
    });
    return { run_id: request.run_id };
  });

  const seen: Array<{ state: string; userId: string | null; answerId: string | null }> = [];
  const unsubscribe = bridge.onBotInboxChanged(({ item }) => {
    if (item.client_uuid === firstId) {
      seen.push({ state: item.state, userId: item.user_message_id, answerId: item.answer_id });
    }
  });

  try {
    await bridge.botSubmit(draft(owner, firstId, "Fast turn"));
    await vi.waitFor(() => {
      expect(seen.map((entry) => entry.state)).toEqual(["queued", "claiming", "admitted", "completed"]);
    });
    expect(seen[2]!.userId).toBeTruthy();
    expect(seen[3]!.userId).toBe(seen[2]!.userId);
    // Synchronous delegated completion retains its real message_id in both admitted and completed receipts (never synthetic answer-bot-1).
    expect(seen[2]!.answerId).toBe("early-reply-1");
    expect(seen[3]!.answerId).toBe("early-reply-1");
  } finally {
    unsubscribe();
  }
});

it("resolves answer_id after baseline read so a terminal event during readHomeThread never emits a synthetic ID", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const owner = (await bridge.loupistList())[0]!.id;
  const origSelect = bridge.loupistSelect.bind(bridge);
  let emitCompleted!: () => void;
  let releaseSelect!: () => void;

  vi.spyOn(bridge, "chatSend").mockImplementation(async (request, observer) => {
    observer({ type: "started", run_id: request.run_id });
    emitCompleted = () => observer({
      type: "completed",
      ...completedRun,
      run_id: request.run_id,
      message_id: "baseline-race-reply-99",
      final_text: "Finished during baseline read",
      created_at: new Date().toISOString(),
      execution_model: { profile_id: "model-test", name: "GPT-6.1 Sol", provider: "openai-codex", model: "gpt-6.1-sol", thinking_level: "medium", run_options: {} },
      agent_harness: { schema: "loupist-agent-harness/1", mode: "chat" as const, skill_ids: [], capability_ids: [], digest: "b".repeat(64) },
    });
    return { run_id: request.run_id };
  });
  vi.spyOn(bridge, "loupistSelect").mockImplementation(async (id) => {
    const ws = await origSelect(id);
    if (id === owner) {
      await new Promise<void>((resolve) => { releaseSelect = resolve; });
    }
    return ws;
  });

  const seen: Array<{ state: string; answerId: string | null }> = [];
  const unsubscribe = bridge.onBotInboxChanged(({ item }) => {
    if (item.client_uuid === firstId) {
      seen.push({ state: item.state, answerId: item.answer_id });
    }
  });

  try {
    await bridge.botSubmit(draft(owner, firstId, "Baseline race prompt"));
    await vi.waitFor(() => expect(releaseSelect).toBeTypeOf("function"));

    // Terminal event arrives WHILE readHomeThread (loupistSelect) is suspended!
    emitCompleted();
    releaseSelect();

    await vi.waitFor(() => {
      expect(seen.map((entry) => entry.state)).toEqual(["queued", "claiming", "admitted", "completed"]);
    });
    expect(seen[2]!.answerId).toBe("baseline-race-reply-99");
    expect(seen[3]!.answerId).toBe("baseline-race-reply-99");
  } finally {
    unsubscribe();
  }
});

it("re-publishes change event and wakes the lane on identical-UUID retry without duplicating or bumping revision", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const owner = (await bridge.loupistList())[0]!.id;
  await bridge.botInboxConnectivity({ online: false });

  const events: Array<{ revision: number; state: string }> = [];
  const unsubscribe = bridge.onBotInboxChanged(({ item }) => {
    if (item.client_uuid === firstId) events.push({ revision: item.revision, state: item.state });
  });

  try {
    const req = draft(owner, firstId, "Idempotent prompt");
    const first = await bridge.botSubmit(req);
    expect(events).toEqual([{ revision: 1, state: "held" }]);

    // Retry with identical UUID and payload: emits saved receipt at same revision without duplicating.
    const retry = await bridge.botSubmit(req);
    expect(retry).toEqual(first);
    expect(events).toEqual([
      { revision: 1, state: "held" },
      { revision: 1, state: "held" },
    ]);
    expect(await bridge.botInboxSnapshot({ loupist_id: owner })).toHaveLength(1);
  } finally {
    unsubscribe();
  }
});
