import i18n from "@/i18n";
import { readUIMessageStream } from "ai";
import { applyChatProgressPatch, applyChatProgressSnapshot, fromLoupistUIMessage, fromStoreKeepingAnswers, pruneSettledCommentary, TauriChatTransport, toLoupistUIMessage } from "./ai-sdk";
import type { LoupistUIMessage } from "./ai-sdk";
import type { ChatArtifactView, ChatMessage, ChatSendRequest, ChatStreamEvent, LoupistBridge } from "../types";
import { GRID_SCHEMA } from "../contracts/chat";
import { evidenceFixture } from "../test/evidenceFixtures";
import { deriveTurnView } from "./turnView";
import { completedRun } from "../test/streamFixtures";

describe("incremental chat progress", () => {
  const tool = { id: "tool-1", kind: "tool" as const, toolName: "web_search", category: "web" as const, operation: "search" as const, action: "Searched the web", target: null, href: null, status: "running" as const, startedAtMs: 10, finishedAtMs: null };
  const initial = { sequence: 0, progress: { startedAtMs: 10, finishedAtMs: null, items: [tool] } };

  it("applies ordered upserts, removals, and the terminal finish", () => {
    const updated = applyChatProgressPatch(initial, { sequence: 1, upsertItems: [{ ...tool, status: "succeeded" }, { id: "commentary-2", kind: "commentary", text: "Checked it." }] });
    const finished = applyChatProgressPatch(updated, { sequence: 2, removeItemIds: ["commentary-2"], finishedAtMs: 20 });
    expect(finished).toEqual({ sequence: 2, progress: { startedAtMs: 10, finishedAtMs: 20, items: [{ ...tool, status: "succeeded" }] } });
  });

  it("appends published commentary in place and waits for a snapshot when the id is unknown", () => {
    const note = { id: "commentary-2", kind: "commentary" as const, text: "Checked " };
    const published = applyChatProgressPatch(initial, { sequence: 1, upsertItems: [note] });
    const appended = applyChatProgressPatch(published, { sequence: 2, appendText: [{ id: note.id, text: "the " }, { id: note.id, text: "filing." }] });
    expect(appended?.progress.items).toEqual([tool, { ...note, text: "Checked the filing." }]);
    expect(appended?.progress.items[0]).toBe(tool);
    expect(applyChatProgressPatch(appended, { sequence: 3, appendText: [{ id: "commentary-9", text: "lost" }] })).toBe(appended);
  });

  it("replaces the plan only when a patch carries one", () => {
    const plan = { items: [{ id: "read", label: "Read the report", status: "active" as const, activatedAtMs: 11 }, { id: "compare", label: "Compare", status: "pending" as const }] };
    const planned = applyChatProgressPatch(initial, { sequence: 1, plan });
    expect(planned?.progress.plan).toEqual(plan);
    const kept = applyChatProgressPatch(planned, { sequence: 2, upsertItems: [{ ...tool, status: "succeeded" }] });
    expect(kept?.progress.plan).toBe(plan);
  });

  it("keeps the active workspace plan across later activity patches", () => {
    const path = "outputs/freight/plan.md";
    const written = applyChatProgressPatch(initial, { sequence: 1, activePlanPath: path });
    const kept = applyChatProgressPatch(written, { sequence: 2, finishedAtMs: 20 });
    expect(kept?.progress.activePlanPath).toBe(path);
  });

  it("ignores stale and gapped patches until a later full snapshot", () => {
    expect(applyChatProgressPatch(initial, { sequence: 2, finishedAtMs: 20 })).toBe(initial);
    expect(applyChatProgressPatch(initial, { sequence: 0, removeItemIds: ["tool-1"] })).toBe(initial);
    const replacement = { startedAtMs: 10, finishedAtMs: 30, items: [] };
    expect(applyChatProgressSnapshot(initial, replacement, 3)).toEqual({ sequence: 3, progress: replacement });
    expect(applyChatProgressSnapshot(initial, replacement, 0)).toBe(initial);
  });

  it("keeps a trailing append for settled commentary from discarding the rest of the patch", () => {
    const note = { id: "commentary-2", kind: "commentary" as const, text: "Checked " };
    const published = applyChatProgressPatch(initial, { sequence: 1, upsertItems: [note] });
    const settled = pruneSettledCommentary(published, note.id);
    expect(settled?.sequence).toBe(1);
    expect(settled?.progress.items).toEqual([tool]);
    const succeeded = { ...tool, status: "succeeded" as const };
    const patched = applyChatProgressPatch(settled, {
      sequence: 2,
      appendText: [{ id: note.id, text: "the filing." }],
      upsertItems: [succeeded],
      finishedAtMs: 40,
    });
    expect(patched?.sequence).toBe(2);
    expect(patched?.progress.finishedAtMs).toBe(40);
    expect(patched?.progress.items).toEqual([succeeded]);
    expect(applyChatProgressPatch(patched, { sequence: 3, appendText: [{ id: "commentary-9", text: "lost" }] })).toBe(patched);
  });
});

describe("Loupist chat UI message conversion", () => {
  it("round-trips host learning questions and historical selections", () => {
    const request: ChatMessage = {
      id: "request", role: "user", content: "$freight-review Compare rates",
      created_at: "2026-11-13T00:00:00Z",
      historical_selections: [{ kind: "custom_skill", id: "freight-review", name: "Freight Review" }],
    };
    const learning: ChatMessage = {
      id: "bot-learning-a", role: "assistant", content: "Track freight rates.",
      created_at: "2026-11-13T00:00:01Z",
      learning_question: {
        kind: "learning", request: "Track freight rates.", subjects: [{ name: "Freight Index" }],
        source_chat_id: "research", source_message_id: "research-answer", handoff_id: "bot-learning-a",
      },
    };
    const reply: ChatMessage = {
      id: "research-answer", role: "assistant", content: "Forwarded the request.",
      created_at: "2026-11-13T00:00:01Z",
      schedule_receipts: [{
        task_id: "bot-learning-a", title: "Freight", question: "Which cadence?", question_kind: "learning",
        resolution: { handoff_id: "bot-learning-a", post_id: "bot-learning-a", outcome: "proposed", task_id: "program" },
      }],
    };
    for (const message of [request, learning, reply]) {
      expect(fromLoupistUIMessage(toLoupistUIMessage(message))).toMatchObject(message);
    }
  });

  it("keeps the newer canonical Memory receipt when an older transcript read finishes last", () => {
    const message: ChatMessage = {
      id: "reply", role: "assistant", created_at: "", content: "Answer.", pendingSave: "pending", saveGeneration: 1,
    };
    const applied: ChatMessage = { ...message, pendingSave: undefined, saveGeneration: 3,
      memory_update: { status: "applied", commitId: "commit", changes: [] },
      itemOutcomes: [{ itemRef: "ref", ordinal: 0, kind: "source", title: "Report", outcome: "applied" }],
    };
    const [result] = fromStoreKeepingAnswers([toLoupistUIMessage(applied)], [message]);
    expect(fromLoupistUIMessage(result)).toMatchObject(applied);
  });

  it("keeps live commentary and provider reasoning out of the answer", () => {
    const projected = fromLoupistUIMessage({
      id: "assistant-live", role: "assistant", metadata: { status: "streaming" },
      parts: [
        { type: "text", text: "", state: "streaming" },
        { type: "reasoning", text: "Writing the answer", state: "streaming" },
        { type: "data-progress", id: "progress-live", data: { startedAtMs: 1, items: [{ id: "commentary-1", kind: "commentary", text: "Draft answer text" }], finishedAtMs: null } },
      ],
    });
    expect(projected.content).toBe("");
    expect(projected.progress?.items).toEqual([{ id: "commentary-1", kind: "commentary", text: "Draft answer text" }]);
  });

  it("uses a canonical error terminal instead of streamed partial text", () => {
    const projected = fromLoupistUIMessage({
      id: "assistant-local", role: "assistant",
      metadata: { native_message_id: "assistant-canonical", created_at: "2026-08-09T00:00:01.000Z", status: "error", final_text: "Response could not be completed." },
      parts: [{ type: "text", text: "Partial provider response that must not survive.", state: "done" }],
    });
    expect(projected).toMatchObject({ id: "assistant-canonical", status: "error", content: "Response could not be completed." });
  });

  it("round-trips every persisted answer receipt", () => {
    const message: ChatMessage = {
      id: "assistant-1", role: "assistant", content: "Done", created_at: "2026-08-09T00:00:00.000Z", status: "error",
      failure_kind: "memory_commit_failed", host_composed: true,
      progress: { startedAtMs: 1, finishedAtMs: 2, items: [{ id: "tool-2", kind: "tool", category: "memory", operation: "read", action: "Read Memory", status: "succeeded", target: null, href: null, startedAtMs: 0, finishedAtMs: null }] },
      artifact_refs: [{ artifact_id: "artifact-1", revision: 2, kind: "chart", title: "Price history", digest: "a".repeat(64) }],
      attachments: [{ id: "attachment-1", filename: "chart.png", media_type: "image/png", size_bytes: 42 }],
      agent_harness: { schema: "loupist-harness/1", mode: "chat", skill_ids: ["research"], capability_ids: ["world-bank.indicators"], digest: "e".repeat(64) },
      performance: { setupMs: 120, firstTextMs: 480, generationMs: 900, totalMs: 940, sessionCache: "warm", inputTokens: 320, outputTokens: 96, cacheReadTokens: 256, cacheWriteTokens: 64 },
      memory_refs: [{ read_ref: "journal-1", kind: "journal", title: "Capacity review", excerpt: "", access: "exact_read", knowledge: { kind: "journal", recordId: "private", revisionId: "sealed-1", objectId: "journal-1" }, as_of: null, section: null }],
      memory_update: { status: "applied", commitId: "commit-1", changes: [{ recordId: "journal-1", kind: "Journal", operation: "create", title: "Capacity review", knowledge: { kind: "journal", recordId: "", revisionId: "", objectId: "journal-1" }, lesson: "Review recorded", basis: "Current sources", futureUse: "Compare subsequent findings" }] },
      schedule_receipts: [{ task_id: "scheduled-a", title: "Daily review", revision: 1, action: "created", status: "active", schedule: { kind: "interval", every_minutes: 60 }, target: { kind: "dedicated_chat" }, next_run_at_ms: 123456, use_memory: false, update_memory: false, awaiting_confirmation: false }],
      tool_refusals: [{ connection_id: "custom-one", connection_name: "Company research", tool_name: "read_filings", reason: "needs_approval" }],
    };
    expect(fromLoupistUIMessage(toLoupistUIMessage(message))).toMatchObject(message);
  });
});

describe("native stream transport", () => {
  const body = { loupist_id: "loupist-a", thread_id: "chat-a", privateChat: true, model_profile_id: "model-a", thinking_level: "medium", run_options: {} };
  const request = {
    trigger: "submit-message" as const, chatId: "chat-a", messageId: undefined, abortSignal: undefined,
    messages: [{ id: "user-1", role: "user" as const, parts: [{ type: "text" as const, text: "Read this." }] }],
  };
  const transport = (chatSend: (sent: ChatSendRequest, onEvent: (event: ChatStreamEvent) => void) => Promise<{ run_id: string }>) =>
    new TauriChatTransport({ chatSend: vi.fn(chatSend), chatAbort: vi.fn() } as unknown as LoupistBridge);
  const project = async (stream: ReadableStream<never>) => {
    const projections: ChatMessage[] = [];
    for await (const message of readUIMessageStream<LoupistUIMessage>({ stream })) projections.push(fromLoupistUIMessage(message));
    return projections;
  };

  it("sends the same follow-up request with or without the prior answer's activity and source receipts", async () => {
    const answer: ChatMessage = { id: "prior", role: "assistant", content: "Revenue increased.", created_at: "2026-10-01T12:00:00Z" };
    const receipt = evidenceFixture({ title: "Quarterly report" });
    const withActivity: ChatMessage = {
      ...answer, evidence_refs: [receipt],
      progress: { startedAtMs: 1, finishedAtMs: 3, items: [
        { kind: "commentary", id: "note", text: "Comparing quarterly reports." },
        { kind: "tool", id: "read", category: "files", operation: "read", action: "Read a filing",
          target: "filing.pdf", detailId: "local-detail", resultIds: [receipt.id], status: "succeeded", href: null, startedAtMs: 0, finishedAtMs: null },
      ] },
    };
    const sent: ChatSendRequest[] = [];
    const chat = transport(async (args, emit) => {
      sent.push(args);
      emit({ type: "aborted", run_id: args.run_id });
      return { run_id: args.run_id };
    });
    for (const prior of [answer, withActivity]) {
      const stream = await chat.sendMessages({ ...request, body, messages: [toLoupistUIMessage(prior), ...request.messages] });
      await project(stream as ReadableStream<never>);
    }
    expect(sent).toHaveLength(2);
    expect(sent[0]?.prompt).toBe("Read this.");
    expect(sent[1]).toEqual({ ...sent[0], run_id: expect.any(String) });
  });

  it("titles the session from a stopped first reply's title event, even after Stop", async () => {
    const onTitle = vi.fn();
    const controller = new AbortController();
    const chat = new TauriChatTransport({ chatSend: vi.fn(async ({ run_id }: ChatSendRequest, emit: (event: ChatStreamEvent) => void) => {
      emit({ type: "started", run_id });
      controller.abort();
      emit({ type: "title", title: "Read this.", run_id });
      emit({ type: "aborted", run_id });
      return { run_id };
    }), chatAbort: vi.fn(async () => undefined) } as unknown as LoupistBridge, onTitle);
    const stream = await chat.sendMessages({ ...request, body, abortSignal: controller.signal });
    void project(stream as ReadableStream<never>).catch(() => undefined);
    await vi.waitFor(() => expect(onTitle).toHaveBeenCalledExactlyOnceWith("loupist-a", "chat-a", "Read this."));
  });

  it("drops a host delta after the reader cancels without aborting the run", async () => {
    let emit: (event: ChatStreamEvent) => void = () => {};
    let runId = "";
    const chatAbort = vi.fn(async () => undefined);
    const chat = new TauriChatTransport({
      chatSend: vi.fn(async (sent: ChatSendRequest, onEvent: (event: ChatStreamEvent) => void) => {
        emit = onEvent;
        runId = sent.run_id;
        onEvent({ type: "started", run_id: sent.run_id });
        onEvent({ type: "delta", text: "Hello", run_id: sent.run_id });
        return { run_id: sent.run_id };
      }),
      chatAbort,
    } as unknown as LoupistBridge);
    const stream = await chat.sendMessages({ ...request, body });
    const reader = stream.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    await reader.cancel();
    expect(() => emit({ type: "delta", text: " later", run_id: runId })).not.toThrow();
    expect(chatAbort).not.toHaveBeenCalled();
  });

  it("shows one answer under one key in every projection while a draft settles, then a second turn joins it", async () => {
    const preamble = { kind: "commentary" as const, id: "note", text: "Checking." };
    const draft = { kind: "commentary" as const, id: "draft", text: "Finished." };
    const second = { kind: "commentary" as const, id: "second", text: "Then" };
    const stream = await transport(async ({ run_id }, emit) => {
      emit({ type: "started", run_id });
      emit({ type: "phase", phase: "writing", run_id });
      emit({ type: "progress", sequence: 1, progress: { startedAtMs: 1, items: [preamble, draft], finishedAtMs: null }, run_id });
      emit({ type: "delta", text: draft.text, settles: draft.id, run_id });
      emit({ type: "progress_patch", patch: { sequence: 2, removeItemIds: [draft.id] }, run_id });
      emit({ type: "progress_patch", patch: { sequence: 3, upsertItems: [second] }, run_id });
      emit({ type: "progress_patch", patch: { sequence: 4, appendText: [{ id: second.id, text: " more." }] }, run_id });
      emit({ type: "delta", text: "\n\nThen more.", settles: second.id, run_id });
      emit({ type: "aborted", run_id });
      return { run_id };
    }).sendMessages({ ...request, body });
    const projections = await project(stream as ReadableStream<never>);
    const answers = projections.map((message) => {
      const turn = deriveTurnView({ message, now: 2, lastActivityAt: 2, stopping: false, retry: { attempt: 1, offered: false } });
      const prose = turn.segments.filter((segment) => segment.kind === "prose");
      // A note stays a note: only the draft and its settled text read as the answer.
      if (message.progress) expect(prose.filter((segment) => segment.tone === "note").map((segment) => segment.text)).toEqual(["Checking."]);
      return prose.filter((segment) => segment.tone === "answer");
    });
    expect(answers.every((segments) => segments.length <= 1 && segments.every((segment) => segment.key === draft.id))).toBe(true);
    const texts = answers.flatMap((segments) => segments.map((segment) => segment.text)).filter((text, index, all) => text !== all[index - 1]);
    expect(texts).toEqual(["Finished.", "Finished.\n\nThen", "Finished.\n\nThen more."]);
    expect(projections.at(-1)).toMatchObject({ answer_key: draft.id, draft: { id: second.id, answerLength: draft.text.length, settled: true } });
    expect(projections.at(-1)?.progress?.items).toEqual([preamble]);
  });

  it("keeps narration on the progress channel and publishes a timestamped streaming assistant first", async () => {
    const createdAt = "2026-10-11T03:55:00.000Z";
    vi.useFakeTimers();
    vi.setSystemTime(new Date(createdAt));
    try {
      const stream = await transport(async (sent, onEvent) => {
        onEvent({ type: "started", run_id: sent.run_id! });
        onEvent({ type: "progress", run_id: sent.run_id!, sequence: 1, progress: { startedAtMs: 1, items: [{ id: "note", kind: "commentary", text: "I will check the filing." }], finishedAtMs: null } });
        onEvent({ type: "aborted", run_id: sent.run_id! });
        return { run_id: sent.run_id! };
      }).sendMessages({ ...request, body });
      const projections = await project(stream as ReadableStream<never>);
      expect(projections[0]).toMatchObject({ role: "assistant", content: "", created_at: createdAt, status: "streaming" });
      expect(projections.at(-1)).toMatchObject({ created_at: createdAt, status: "aborted", content: "Response stopped." });
      expect(projections.at(-1)!.progress?.items).toEqual([{ id: "note", kind: "commentary", text: "I will check the filing." }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the kept draft of a stopped reply in Korean too, not a stop sentence in its place", async () => {
    await i18n.changeLanguage("ko");
    try {
      const draft = { id: "draft", kind: "commentary" as const, text: "새 생산라인의 가동률과 재고일수를 함께 보면" };
      const stream = await transport(async (sent, onEvent) => {
        onEvent({ type: "started", run_id: sent.run_id! });
        onEvent({ type: "progress", run_id: sent.run_id!, sequence: 1, progress: { startedAtMs: 1, items: [draft], finishedAtMs: null } });
        onEvent({ type: "aborted", run_id: sent.run_id! });
        return { run_id: sent.run_id! };
      }).sendMessages({ ...request, body });
      const stopped = (await project(stream as ReadableStream<never>)).at(-1)!;
      const turn = deriveTurnView({ message: stopped, now: 2, lastActivityAt: 2, stopping: false, retry: { attempt: 1, offered: false } });
      const prose = turn.segments.flatMap((segment) => segment.kind === "prose" ? [segment.text] : []);
      expect(prose).toEqual([draft.text]);
      expect(prose.join("")).not.toContain("응답을 중지했습니다");
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it("ignores a stream event type this build does not know and finishes the reply", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const stream = await transport(async (sent, onEvent) => {
        const run_id = sent.run_id!;
        onEvent({ type: "started", run_id });
        onEvent({ type: "from_a_newer_host", run_id, message: "not an error" } as unknown as ChatStreamEvent);
        onEvent({ type: "delta", run_id, text: "Still here." });
        onEvent({ type: "completed", ...completedRun, run_id, message_id: "after-unknown", final_text: "Still here.", created_at: "2026-11-01T00:00:00Z",
          execution_model: { profile_id: "test", name: "Test", provider: "test", model: "test", thinking_level: "medium", run_options: {} },
          agent_harness: { schema: "test", mode: "chat", skill_ids: [], capability_ids: [], digest: "test" } });
        return { run_id };
      }).sendMessages({ ...request, body });
      const projections = await project(stream as ReadableStream<never>);
      expect(projections.at(-1)).toMatchObject({ status: "complete", content: "Still here." });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("from_a_newer_host"));
    } finally {
      warn.mockRestore();
    }
  });

  it.each([false, true])("reports admission and sends only paired Memory flags to IPC (private: %s)", async (privateChat) => {
    const onAdmission = vi.fn();
    const chatSend = vi.fn(async (sent: ChatSendRequest) => ({ run_id: sent.run_id! }));
    const stream = await new TauriChatTransport({ chatSend } as unknown as LoupistBridge).sendMessages({ ...request, body: { ...body, privateChat, onAdmission } });
    await Promise.resolve();
    const sent = chatSend.mock.calls[0]![0];
    expect(onAdmission).toHaveBeenCalledWith({ accepted: true, runId: sent.run_id });
    expect(sent).not.toHaveProperty("onAdmission");
    expect(sent).not.toHaveProperty("privateChat");
    expect(sent).toMatchObject({ use_memory: !privateChat, update_memory: !privateChat });
    await stream.cancel();
  });

  it("rejects an unaccepted start without fabricating an answer", async () => {
    const onAdmission = vi.fn();
    const stream = await transport(async () => { throw new Error("Start denied"); }).sendMessages({ ...request, body: { ...body, onAdmission } });
    await expect(stream.getReader().read()).rejects.toThrow("Start denied");
    expect(onAdmission).toHaveBeenCalledExactlyOnceWith({ accepted: false, error: "Start denied" });
  });

  it("words Rust's refusal of a file over 25 MB in the reader's language", async () => {
    const onAdmission = vi.fn();
    const refusal = { code: "attachment_too_large", message: "deck.pdf is larger than 25 MB" };
    const stream = await transport(async () => { throw refusal; }).sendMessages({ ...request, body: { ...body, onAdmission } });
    await expect(stream.getReader().read()).rejects.toThrow("Each file must be 25 MB or smaller");
    expect(onAdmission).toHaveBeenCalledExactlyOnceWith({ accepted: false, code: "attachment_too_large", error: "Each file must be 25 MB or smaller. Remove the larger file and send again." });
  });

  it("keeps an accepted run accepted when a later transport promise fails", async () => {
    const onAdmission = vi.fn();
    let runId = "";
    const stream = await transport(async (sent, onEvent) => {
      runId = sent.run_id!;
      onEvent({ type: "started", run_id: runId });
      throw new Error("Connection ended after admission");
    }).sendMessages({ ...request, body: { ...body, onAdmission } });
    const reader = stream.getReader();
    while (!(await reader.read()).done) { /* Drain the terminal stream error chunk. */ }
    expect(onAdmission).toHaveBeenCalledExactlyOnceWith({ accepted: true, runId });
  });

  it("shows a staged chart in the streaming answer but lists it as published only at commit", async () => {
    const onArtifact = vi.fn();
    const artifact = { artifact_id: "chart-1", revision: 1, kind: "chart" as const, title: "Margin", digest: "a".repeat(64) };
    const view = {
      artifact: { id: "chart-1", chat_session_id: "chat-a", kind: "chart" as const, title: "Margin", current_revision: 1, created_at_ms: 0, updated_at_ms: 0 },
      revision: { artifact_id: "chart-1", revision: 1, digest: "a".repeat(64), source_message_id: "answer", created_at_ms: 0, payload: { kind: "markdown" as const, schema: "loupist-markdown/1" as const, markdown: "" } },
      chart_dataset: null,
    };
    let finish = () => {};
    const stream = await new TauriChatTransport({ chatSend: vi.fn(async (sent: ChatSendRequest, onEvent: (event: ChatStreamEvent) => void) => {
      const run_id = sent.run_id!;
      onEvent({ type: "started", run_id });
      onEvent({ type: "artifact_staged", run_id, view });
      finish = () => {
        onEvent({ type: "artifact", run_id, artifact });
        onEvent({ type: "completed", ...completedRun, run_id, message_id: "charted", final_text: "Done.", created_at: "2026-11-01T00:00:00Z",
          execution_model: { profile_id: "test", name: "Test", provider: "test", model: "test", thinking_level: "medium", run_options: {} },
          agent_harness: { schema: "test", mode: "chat", skill_ids: [], capability_ids: [], digest: "test" } });
      };
      return { run_id };
    }), chatAbort: vi.fn() } as unknown as LoupistBridge, undefined, onArtifact).sendMessages({ ...request, body });
    const projections: ChatMessage[] = [];
    let finished = false;
    for await (const message of readUIMessageStream<LoupistUIMessage>({ stream: stream as ReadableStream<never> })) {
      const projected = fromLoupistUIMessage(message);
      projections.push(projected);
      if (projected.staged_artifacts && !finished) {
        finished = true;
        expect(projected).toMatchObject({ status: "streaming", staged_artifacts: [view] });
        expect(projected.artifact_refs).toBeUndefined();
        expect(onArtifact).not.toHaveBeenCalled();
        finish();
      }
    }
    expect(projections.at(-1)).toMatchObject({ status: "complete", artifact_refs: [artifact], staged_artifacts: [view] });
    expect(onArtifact).toHaveBeenCalledExactlyOnceWith("loupist-a", "chat-a", artifact);
  });

  it("keeps one staged part per table revision: a corrected draft of the same id and revision replaces the first", async () => {
    const draft = (digest: string, payout: string): ChatArtifactView => ({
      artifact: { id: "grid-1", chat_session_id: "chat-a", kind: "grid", title: "Payers", current_revision: 1, created_at_ms: 0, updated_at_ms: 0 },
      revision: { artifact_id: "grid-1", revision: 1, digest, source_message_id: "answer", created_at_ms: 0, payload: { kind: "grid", schema: GRID_SCHEMA, grid: {
        layout: "assets", rows: [{ symbol: "990221", market: "KRX", label: "Solsup Foods" }], columns: [{ id: "payout", label: "Payout", unit: "percent" }],
        cells: [[{ value: payout, evidence_id: "ev", check: { link_index: 0, text: payout, evidence_id: "ev", kind: "data", status: "matched" }, sort: Number.parseFloat(payout) }]],
      } } },
    } as ChatArtifactView);
    const first = draft("a".repeat(64), "42.0%");
    const corrected = draft("b".repeat(64), "40.2%");
    const stream = await transport(async ({ run_id }, emit) => {
      emit({ type: "started", run_id: run_id! });
      emit({ type: "artifact_staged", run_id: run_id!, view: first });
      emit({ type: "artifact_staged", run_id: run_id!, view: corrected });
      emit({ type: "aborted", run_id: run_id! });
      return { run_id: run_id! };
    }).sendMessages({ ...request, body });
    const parts: LoupistUIMessage["parts"][] = [];
    for await (const message of readUIMessageStream<LoupistUIMessage>({ stream: stream as ReadableStream<never> })) parts.push(structuredClone(message.parts));
    const staged = (list: LoupistUIMessage["parts"]) => list.filter((part) => part.type === "data-staged_artifact");
    // The first draft was on screen before the correction arrived.
    expect(parts.map((list) => staged(list).map((part) => (part.data as ChatArtifactView).revision.digest))).toContainEqual([first.revision.digest]);
    expect(staged(parts.at(-1)!)).toEqual([{ type: "data-staged_artifact", id: "grid-1:1", data: corrected }]);
    expect(fromLoupistUIMessage({ id: "a", role: "assistant", parts: parts.at(-1)! }).staged_artifacts).toEqual([corrected]);
  });

  it("keeps the research session ID on the live and restored Bot acknowledgement", async () => {
    const stream = await transport(async ({ run_id }, onEvent) => {
      onEvent({ type: "started", run_id });
      onEvent({ type: "completed", ...completedRun, run_id, message_id: "bot-reply", final_text: "Handed off.", research_session_id: "session-2",
        created_at: "2026-10-28T00:00:00Z", execution_model: { profile_id: "test", name: "Test", provider: "test", model: "test", thinking_level: "medium", run_options: {} },
        agent_harness: { schema: "test", mode: "chat", skill_ids: [], capability_ids: [], digest: "test" } });
      return { run_id };
    }).sendMessages({ ...request, body });
    const live = (await project(stream as ReadableStream<never>)).at(-1)!;
    expect(live.research_session_id).toBe("session-2");
    expect(fromLoupistUIMessage(toLoupistUIMessage(live)).research_session_id).toBe("session-2");
  });

  it("preserves every research reference in stream and stored message order", async () => {
    const research_sessions = [
      { handoffId: "hbm-handoff", chatId: "hbm-chat", title: "HBM supply" },
      { handoffId: "dram-handoff", chatId: "dram-chat", title: "DRAM pricing" },
    ];
    const stream = await transport(async ({ run_id }, onEvent) => {
      onEvent({ type: "started", run_id });
      onEvent({ type: "completed", ...completedRun, run_id, message_id: "siblings", final_text: "Opened both.", research_sessions,
        created_at: "2026-10-28T00:00:00Z", execution_model: { profile_id: "test", name: "Test", provider: "test", model: "test", thinking_level: "medium", run_options: {} },
        agent_harness: { schema: "test", mode: "chat", skill_ids: [], capability_ids: [], digest: "test" } });
      return { run_id };
    }).sendMessages({ ...request, body });
    const live = (await project(stream as ReadableStream<never>)).at(-1)!;
    expect(live.research_sessions).toEqual(research_sessions);
    expect(fromLoupistUIMessage(toLoupistUIMessage(live)).research_sessions).toEqual(research_sessions);
  });

  it("carries custom tool refusals from stream completion into the answer", async () => {
    const tool_refusals = [{ connection_id: "custom-one", connection_name: "Company research", tool_name: "read_filings", reason: "needs_approval" as const }];
    const stream = await transport(async (sent, onEvent) => {
      const run_id = sent.run_id!;
      onEvent({ type: "started", run_id });
      onEvent({ type: "completed", ...completedRun, run_id, message_id: "custom-refusal", final_text: "Please review this tool.", created_at: "2026-10-28T00:00:00Z", tool_refusals,
        execution_model: { profile_id: "test", name: "Test", provider: "test", model: "test", thinking_level: "medium", run_options: {} },
        agent_harness: { schema: "test", mode: "chat", skill_ids: [], capability_ids: [], digest: "test" } });
      return { run_id };
    }).sendMessages({ ...request, body });
    expect((await project(stream as ReadableStream<never>)).at(-1)!.tool_refusals).toEqual(tool_refusals);
  });
});

describe("reconciling with the saved Chat", () => {
  it("keeps unsaved live text across refreshes of the matching failure placeholder", () => {
    const placeholder: ChatMessage = {
      id: "failed-write", role: "assistant", status: "error", failure_kind: "store_failed",
      content: "Response could not be completed.", placeholder: true, created_at: "2026-11-13T00:00:00Z",
    };
    const live = toLoupistUIMessage({ ...placeholder, placeholder: false, content: "The generated answer." });
    live.metadata = { ...live.metadata!, final_text: "The generated answer." };
    const refreshed = fromStoreKeepingAnswers([live], [placeholder]);
    const stillOpen = fromStoreKeepingAnswers(refreshed, [placeholder]);
    expect(fromLoupistUIMessage(stillOpen[0]!)).toMatchObject({
      content: "The generated answer.", status: "error", failure_kind: "store_failed",
    });
    expect(fromLoupistUIMessage(stillOpen[0]!).placeholder).toBeUndefined();
    const reopened = fromStoreKeepingAnswers([], [placeholder]);
    expect(fromLoupistUIMessage(reopened[0]!)).toMatchObject(placeholder);
  });

  it("keeps the ids of messages already on screen, so a stopped turn does not remount or move", () => {
    const asked: LoupistUIMessage = { id: "client-user-1", role: "user", parts: [{ type: "text", text: "Explain margins." }] };
    const answering: LoupistUIMessage = { id: "client-assistant-1", role: "assistant", metadata: { status: "streaming", answer_key: "answer-1" }, parts: [{ type: "text", text: "Margins" }] };
    const earlier = toLoupistUIMessage({ id: "msg-0", role: "assistant", content: "Hello.", created_at: "2026-11-13T00:00:00Z" });
    const stored: ChatMessage[] = [
      { id: "msg-0", role: "assistant", content: "Hello.", created_at: "2026-11-13T00:00:00Z" },
      { id: "msg-1", role: "user", content: "Explain margins.", created_at: "2026-11-13T00:01:00Z" },
      { id: "msg-2", role: "assistant", content: "Margins", status: "aborted", created_at: "2026-11-13T00:01:01Z" },
    ];
    const next = fromStoreKeepingAnswers([earlier, asked, answering], stored);
    expect(next.map((message) => message.id)).toEqual(["msg-0", "client-user-1", "client-assistant-1"]);
    expect(next.map((message) => fromLoupistUIMessage(message).id)).toEqual(["msg-0", "msg-1", "msg-2"]);
    // Subsequent store refreshes keep the same client turn key on the user message so earlier turns never remount.
    const nextAgain = fromStoreKeepingAnswers(next, stored);
    expect(nextAgain.map((message) => message.id)).toEqual(["msg-0", "client-user-1", "msg-2"]);
    expect(nextAgain[2]?.metadata?.answer_key).toBe("answer-1");
    expect(next[2]?.metadata?.answer_key).toBe("answer-1");
    expect(fromLoupistUIMessage(next[2]!).status).toBe("aborted");
    // A different question in that place is a different message.
    const replaced = fromStoreKeepingAnswers([earlier, { ...asked, parts: [{ type: "text", text: "Something else" }] }], stored.slice(0, 2));
    expect(replaced.map((message) => message.id)).toEqual(["msg-0", "msg-1"]);
  });
});
