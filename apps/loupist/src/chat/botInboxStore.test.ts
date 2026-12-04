import { describe, expect, it, vi } from "vitest";
import type { BotInboxChanged, BotInboxItem, BotInboxSubmitRequest } from "../types";
import { BotInboxStore, type BotInboxBridge } from "./botInboxStore";

const makeItem = (overrides: Partial<BotInboxItem> & { client_uuid: string; seq: number }): BotInboxItem => ({
  revision: 1,
  state: "queued",
  hold_reason: null,
  created_at_ms: 1_700_000_000_000 + overrides.seq,
  run_id: null,
  user_message_id: null,
  answer_id: null,
  preview: {
    prompt: `Prompt ${overrides.seq}`,
    attachments: [],
    as_of: null,
    use_memory: true,
    update_memory: true,
    model_profile_id: "model-test",
    pins: [],
    selected_artifact: null,
  },
  ...overrides,
});

function createStubBridge() {
  const listeners = new Set<(event: BotInboxChanged) => void>();
  let readyCallback: (() => void) | undefined;
  const order: string[] = [];

  const bridge: BotInboxBridge = {
    botSubmit: vi.fn(async (req: BotInboxSubmitRequest) =>
      makeItem({ client_uuid: req.client_uuid, seq: 1, preview: { ...makeItem({ client_uuid: req.client_uuid, seq: 1 }).preview!, prompt: req.draft.prompt } })),
    botInboxSnapshot: vi.fn(async () => {
      order.push("snapshot");
      return [];
    }),
    botInboxEdit: vi.fn(async ({ client_uuid, revision, prompt }) =>
      makeItem({ client_uuid, seq: 1, revision: revision + 1, preview: { ...makeItem({ client_uuid, seq: 1 }).preview!, prompt } })),
    botInboxWithdraw: vi.fn(async ({ client_uuid }) =>
      makeItem({ client_uuid, seq: 1, revision: 99, state: "withdrawn", preview: null })),
    botInboxResume: vi.fn(async () => []),
    onBotInboxChanged: vi.fn((handler, ready) => {
      order.push("subscribe");
      listeners.add(handler);
      readyCallback = ready;
      return () => {
        listeners.delete(handler);
      };
    }),
  };

  return {
    bridge,
    order,
    markListeningReady: () => {
      order.push("ready");
      readyCallback?.();
    },
    emit: (event: BotInboxChanged) => {
      for (const listener of listeners) listener(event);
    },
  };
}

describe("BotInboxStore", () => {
  it("subscribes before snapshot and never regresses a newer live event when a stale snapshot resolves", async () => {
    const { bridge, order, markListeningReady, emit } = createStubBridge();
    const uuid = "11111111-1111-4111-8111-111111111111";
    let resolveSnapshot!: (items: BotInboxItem[]) => void;
    vi.mocked(bridge.botInboxSnapshot).mockImplementationOnce(
      () => new Promise<BotInboxItem[]>((resolve) => {
        order.push("snapshot");
        resolveSnapshot = resolve;
      }),
    );

    const store = new BotInboxStore(bridge);
    const stop = store.listen();
    const hydrating = store.hydrate("loupist-a");

    // Snapshot must NOT run before the subscribe listener reports ready.
    await Promise.resolve();
    expect(order).toEqual(["subscribe"]);

    markListeningReady();
    await vi.waitFor(() => expect(order).toEqual(["subscribe", "ready", "snapshot"]));

    // Newer live event (revision 3) arrives while the snapshot (revision 1) is still in flight.
    emit({
      loupist_id: "loupist-a",
      item: makeItem({
        client_uuid: uuid,
        seq: 1,
        revision: 3,
        state: "held",
        hold_reason: "reply_stopped",
        preview: { ...makeItem({ client_uuid: uuid, seq: 1 }).preview!, prompt: "Newer edited text" },
      }),
    });

    resolveSnapshot([
      makeItem({
        client_uuid: uuid,
        seq: 1,
        revision: 1,
        state: "queued",
        preview: { ...makeItem({ client_uuid: uuid, seq: 1 }).preview!, prompt: "Stale snapshot text" },
      }),
    ]);
    await hydrating;

    expect(store.get("loupist-a")).toEqual([
      expect.objectContaining({
        client_uuid: uuid,
        revision: 3,
        state: "held",
        hold_reason: "reply_stopped",
        preview: expect.objectContaining({ prompt: "Newer edited text" }),
      }),
    ]);

    stop();
    store.dispose();
  });

  it("coalesces rapid edits to the latest prompt using fresh revisions and lets withdraw supersede pending edits", async () => {
    const { bridge, markListeningReady, emit } = createStubBridge();
    const uuid = "22222222-2222-4222-8222-222222222222";
    const store = new BotInboxStore(bridge);
    const stop = store.listen();
    markListeningReady();

    emit({
      loupist_id: "loupist-a",
      item: makeItem({ client_uuid: uuid, seq: 1, revision: 1, state: "held", hold_reason: "reply_stopped" }),
    });

    let resolveFirstEdit!: (item: BotInboxItem) => void;
    vi.mocked(bridge.botInboxEdit)
      .mockImplementationOnce(
        () => new Promise<BotInboxItem>((resolve) => { resolveFirstEdit = resolve; }),
      )
      .mockImplementationOnce(async ({ client_uuid, revision, prompt }) =>
        makeItem({
          client_uuid,
          seq: 1,
          revision: revision + 1,
          state: "held",
          hold_reason: "reply_stopped",
          preview: { ...makeItem({ client_uuid, seq: 1 }).preview!, prompt },
        }),
      );

    // Fire three rapid edits while the first is in flight: middle edit is coalesced away, final edit runs with revision 2.
    const first = store.edit("loupist-a", uuid, "Draft 1");
    const second = store.edit("loupist-a", uuid, "Draft 2 (superseded)");
    const third = store.edit("loupist-a", uuid, "Draft 3 (final)");
    expect(second).toBe(first);
    expect(third).toBe(first);

    resolveFirstEdit(makeItem({
      client_uuid: uuid,
      seq: 1,
      revision: 2,
      state: "held",
      hold_reason: "reply_stopped",
      preview: { ...makeItem({ client_uuid: uuid, seq: 1 }).preview!, prompt: "Draft 1" },
    }));

    const result = await first;
    expect(result.ok).toBe(true);
    expect(vi.mocked(bridge.botInboxEdit).mock.calls).toEqual([
      [{ loupist_id: "loupist-a", client_uuid: uuid, revision: 1, prompt: "Draft 1" }],
      [{ loupist_id: "loupist-a", client_uuid: uuid, revision: 2, prompt: "Draft 3 (final)" }],
    ]);
    expect(store.get("loupist-a")[0]?.preview?.prompt).toBe("Draft 3 (final)");

    // Withdraw supersedes any pending edit queued behind an in-flight edit.
    let resolveEditBeforeWithdraw!: (item: BotInboxItem) => void;
    vi.mocked(bridge.botInboxEdit).mockImplementationOnce(
      () => new Promise<BotInboxItem>((resolve) => { resolveEditBeforeWithdraw = resolve; }),
    );
    const editPromise = store.edit("loupist-a", uuid, "Will be withdrawn");
    void store.edit("loupist-a", uuid, "Queued edit should drop");
    const withdrawPromise = store.withdraw("loupist-a", uuid);
    resolveEditBeforeWithdraw(makeItem({
      client_uuid: uuid,
      seq: 1,
      revision: 4,
      state: "held",
      hold_reason: "reply_stopped",
    }));
    await Promise.all([editPromise, withdrawPromise]);
    expect(store.get("loupist-a")[0]?.state).toBe("withdrawn");
    expect(vi.mocked(bridge.botInboxEdit)).toHaveBeenCalledTimes(3);

    stop();
    store.dispose();
  });

  it("isolates owners and fences stale async snapshots after owner removal", async () => {
    const { bridge, markListeningReady } = createStubBridge();
    let resolveSnapshotA!: (items: BotInboxItem[]) => void;
    vi.mocked(bridge.botInboxSnapshot).mockImplementation(async ({ loupist_id }) => {
      if (loupist_id === "loupist-a") {
        return new Promise<BotInboxItem[]>((resolve) => { resolveSnapshotA = resolve; });
      }
      return [makeItem({ client_uuid: "33333333-3333-4333-8333-333333333333", seq: 2 })];
    });

    const store = new BotInboxStore(bridge);
    const stop = store.listen();
    markListeningReady();

    const hydratingA = store.hydrate("loupist-a");
    await store.hydrate("loupist-b");
    expect(store.get("loupist-b")).toHaveLength(1);
    expect(store.get("loupist-a")).toHaveLength(0);

    // Removing loupist-a fences the in-flight snapshot so stale rows never repopulate it.
    store.removeLoupist("loupist-a");
    resolveSnapshotA([makeItem({ client_uuid: "44444444-4444-4444-8444-444444444444", seq: 1 })]);
    await hydratingA;

    expect(store.get("loupist-a")).toHaveLength(0);
    expect(store.get("loupist-b")).toHaveLength(1);

    stop();
    store.dispose();
  });

  it("deduplicates in-flight submits by (owner, client_uuid) and retains stable pendingSend UUID across remounts", async () => {
    const { bridge, markListeningReady } = createStubBridge();
    let resolveSubmit!: (item: BotInboxItem) => void;
    vi.mocked(bridge.botSubmit).mockImplementationOnce(
      () => new Promise<BotInboxItem>((resolve) => { resolveSubmit = resolve; }),
    );
    const store = new BotInboxStore(bridge);
    const stop = store.listen();
    markListeningReady();

    const firstClaim = store.claimPendingSend("loupist-a", 42, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    expect(firstClaim).toEqual({ claimed: true, state: "inflight", clientUuid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" });
    // Remount while in-flight: must not claim a second time and returns the same UUID.
    const remountClaim = store.claimPendingSend("loupist-a", 42);
    expect(remountClaim).toEqual({ claimed: false, state: "inflight", clientUuid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" });

    const req: BotInboxSubmitRequest = {
      loupist_id: "loupist-a",
      client_uuid: firstClaim.clientUuid,
      draft: {
        prompt: "Keep learning",
        use_memory: true,
        update_memory: true,
        model_profile_id: "model-test",
        thinking_level: "",
        run_options: {},
        attachments: [],
      },
    };
    const p1 = store.submit(req);
    const p2 = store.submit(req);
    expect(p2).toBe(p1);
    expect(bridge.botSubmit).toHaveBeenCalledTimes(1);

    resolveSubmit(makeItem({ client_uuid: firstClaim.clientUuid, seq: 1 }));
    await p1;
    store.completePendingSend("loupist-a", 42);
    expect(store.claimPendingSend("loupist-a", 42).claimed).toBe(false);

    stop();
    store.dispose();
  });

  it("fires onTerminal for terminal-first snapshots and retains cached previews through fast terminal transitions", async () => {
    const { bridge, markListeningReady, emit } = createStubBridge();
    const onTerminal = vi.fn();
    const uuidSnap = "55555555-5555-4555-8555-555555555555";
    const uuidFast = "66666666-6666-4666-8666-666666666666";
    vi.mocked(bridge.botInboxSnapshot).mockResolvedValueOnce([
      makeItem({
        client_uuid: uuidSnap,
        seq: 1,
        revision: 4,
        state: "completed",
        preview: null,
        user_message_id: "u-snap",
        answer_id: "a-snap",
      }),
    ]);

    const store = new BotInboxStore(bridge, { onTerminal });
    const stop = store.listen();
    markListeningReady();
    await store.hydrate("loupist-a");
    expect(onTerminal).toHaveBeenCalledWith(
      "loupist-a",
      expect.objectContaining({ client_uuid: uuidSnap, answer_id: "a-snap" }),
    );

    // Fast host turn: queued (with preview) -> completed (preview: null) must keep cached preview until withdrawn.
    emit({
      loupist_id: "loupist-a",
      item: makeItem({ client_uuid: uuidFast, seq: 2, revision: 1, state: "queued" }),
    });
    emit({
      loupist_id: "loupist-a",
      item: makeItem({
        client_uuid: uuidFast,
        seq: 2,
        revision: 3,
        state: "completed",
        preview: null,
        user_message_id: "u-fast",
        answer_id: "a-fast",
      }),
    });
    expect(store.getPreview("loupist-a", uuidFast)?.prompt).toBe("Prompt 2");

    stop();
    store.dispose();
  });

  it("continues coalescing edits across a revision conflict when a newer edit arrived for a still-held row", async () => {
    const { bridge, markListeningReady, emit } = createStubBridge();
    const uuid = "77777777-7777-4777-8777-777777777777";
    const store = new BotInboxStore(bridge);
    const stop = store.listen();
    markListeningReady();

    emit({
      loupist_id: "loupist-a",
      item: makeItem({ client_uuid: uuid, seq: 1, revision: 1, state: "held", hold_reason: "reply_stopped" }),
    });

    let rejectFirst!: (error: unknown) => void;
    vi.mocked(bridge.botInboxEdit)
      .mockImplementationOnce(() => new Promise<BotInboxItem>((_res, rej) => { rejectFirst = rej; }))
      .mockImplementationOnce(async ({ client_uuid, revision, prompt }) =>
        makeItem({
          client_uuid,
          seq: 1,
          revision: revision + 1,
          state: "held",
          hold_reason: "interrupted",
          preview: { ...makeItem({ client_uuid, seq: 1 }).preview!, prompt },
        }),
      );
    vi.mocked(bridge.botInboxSnapshot).mockResolvedValueOnce([
      makeItem({
        client_uuid: uuid,
        seq: 1,
        revision: 2,
        state: "held",
        hold_reason: "interrupted",
      }),
    ]);

    const p1 = store.edit("loupist-a", uuid, "First edit (will conflict)");
    const p2 = store.edit("loupist-a", uuid, "Latest coalesced edit");
    expect(p2).toBe(p1);

    rejectFirst(Object.assign(new Error("conflict"), { code: "conflict" }));
    const result = await p1;
    expect(result).toEqual(expect.objectContaining({ ok: true }));
    expect(vi.mocked(bridge.botInboxEdit).mock.calls).toEqual([
      [{ loupist_id: "loupist-a", client_uuid: uuid, revision: 1, prompt: "First edit (will conflict)" }],
      [{ loupist_id: "loupist-a", client_uuid: uuid, revision: 2, prompt: "Latest coalesced edit" }],
    ]);
    expect(store.get("loupist-a")[0]?.preview?.prompt).toBe("Latest coalesced edit");

    stop();
    store.dispose();
  });

  it("invalidates hydration across disconnect/resubscribe and catches up on the confirmed replacement listener", async () => {
    const { bridge, order } = createStubBridge();
    const uuid = "88888888-8888-4888-8888-888888888888";
    const readyCallbacks: Array<() => void> = [];
    vi.mocked(bridge.onBotInboxChanged).mockImplementation((_handler, ready) => {
      order.push(`subscribe-${readyCallbacks.length + 1}`);
      if (ready) readyCallbacks.push(ready);
      return () => { order.push(`unsubscribe-${readyCallbacks.length}`); };
    });

    const hostRows: BotInboxItem[] = [];
    vi.mocked(bridge.botInboxSnapshot).mockImplementation(async () => {
      order.push(`snapshot-${hostRows.length}`);
      return structuredClone(hostRows);
    });

    const store = new BotInboxStore(bridge);
    const stop1 = store.listen();
    const hydrate1 = store.hydrate("loupist-a");
    await Promise.resolve();

    // Disconnect before listener 1 attaches, resubscribe, and add a row before listener 2 confirms ready.
    stop1();
    const stop2 = store.listen();
    hostRows.push(makeItem({ client_uuid: uuid, seq: 1, state: "held", hold_reason: "offline" }));
    await Promise.resolve();
    // Snapshot MUST NOT have run before listener 2 confirmed ready.
    expect(bridge.botInboxSnapshot).not.toHaveBeenCalled();

    readyCallbacks[1]!();
    await hydrate1;
    await vi.waitFor(() => expect(store.get("loupist-a")).toHaveLength(1));
    expect(store.get("loupist-a")[0]?.client_uuid).toBe(uuid);

    stop2();
    store.dispose();
  });

  it("ignores delayed claiming events after owner removal so deleted owners never resurrect running indicators", async () => {
    const { bridge, markListeningReady, emit } = createStubBridge();
    const uuid = "99999999-9999-4999-8999-999999999999";
    const store = new BotInboxStore(bridge);
    const stop = store.listen();
    markListeningReady();

    emit({
      loupist_id: "loupist-a",
      item: makeItem({ client_uuid: uuid, seq: 1, revision: 1, state: "queued" }),
    });
    store.removeLoupist("loupist-a");
    expect(store.getActiveLoupists().has("loupist-a")).toBe(false);

    // Delayed claiming event for deleted owner arrives after removal.
    emit({
      loupist_id: "loupist-a",
      item: makeItem({ client_uuid: uuid, seq: 1, revision: 2, state: "claiming", run_id: "bot-1" }),
    });
    expect(store.get("loupist-a")).toHaveLength(0);
    expect(store.getActiveLoupists().has("loupist-a")).toBe(false);

    stop();
    store.dispose();
  });

  it("returns an explicit error result when botInboxResume rejects", async () => {
    const { bridge, markListeningReady } = createStubBridge();
    const boom = new Error("Database locked");
    vi.mocked(bridge.botInboxResume).mockRejectedValueOnce(boom);

    const store = new BotInboxStore(bridge);
    const stop = store.listen();
    markListeningReady();

    const result = await store.resume("loupist-a");
    expect(result).toEqual({ ok: false, reason: "error", error: boom });

    stop();
    store.dispose();
  });

  it("re-hydrates on the replacement listener even when the previous listener's pending snapshot rejects", async () => {
    const { bridge } = createStubBridge();
    const uuid = "abababab-abab-4aba-8aba-abababababab";
    const readyCallbacks: Array<() => void> = [];
    vi.mocked(bridge.onBotInboxChanged).mockImplementation((_handler, ready) => {
      if (ready) readyCallbacks.push(ready);
      return () => undefined;
    });

    let rejectOldSnapshot!: (error: unknown) => void;
    vi.mocked(bridge.botInboxSnapshot)
      .mockImplementationOnce(() => new Promise<BotInboxItem[]>((_res, rej) => { rejectOldSnapshot = rej; }))
      .mockResolvedValueOnce([makeItem({ client_uuid: uuid, seq: 1, state: "held", hold_reason: "offline" })]);

    const store = new BotInboxStore(bridge);
    const stop1 = store.listen();
    readyCallbacks[0]!();
    const firstHydrate = store.hydrate("loupist-a");
    await vi.waitFor(() => expect(bridge.botInboxSnapshot).toHaveBeenCalledTimes(1));

    // Reattach replacement listener while old snapshot is still pending, confirm it ready, then reject old snapshot.
    stop1();
    const stop2 = store.listen();
    readyCallbacks[1]!();
    rejectOldSnapshot(new Error("transient read failure"));

    await firstHydrate;
    await vi.waitFor(() => expect(store.get("loupist-a")).toHaveLength(1));
    expect(store.get("loupist-a")[0]?.client_uuid).toBe(uuid);
    expect(bridge.botInboxSnapshot).toHaveBeenCalledTimes(2);

    stop2();
    store.dispose();
  });

  it("forwards differing payloads sharing an in-flight UUID to the host instead of sharing prompt 1's success", async () => {
    const { bridge, markListeningReady } = createStubBridge();
    const sharedUuid = "cdcdcdcd-cdcd-4cdc-8cdc-cdcdcdcdcdcd";
    let resolveFirst!: (item: BotInboxItem) => void;
    vi.mocked(bridge.botSubmit)
      .mockImplementationOnce(() => new Promise<BotInboxItem>((resolve) => { resolveFirst = resolve; }))
      .mockRejectedValueOnce(Object.assign(new Error("Bot submission ID already has a different payload"), { code: "conflict" }));

    const store = new BotInboxStore(bridge);
    const stop = store.listen();
    markListeningReady();

    const makeReq = (prompt: string): BotInboxSubmitRequest => ({
      loupist_id: "loupist-a",
      client_uuid: sharedUuid,
      draft: {
        prompt,
        use_memory: true,
        update_memory: true,
        model_profile_id: "model-test",
        thinking_level: "",
        run_options: {},
        attachments: [],
      },
    });

    const p1 = store.submit(makeReq("Prompt one"));
    const p2 = store.submit(makeReq("Different prompt two"));
    expect(p2).not.toBe(p1);
    await expect(p2).rejects.toMatchObject({ code: "conflict" });

    // Whitespace-padded prompt or whitespace-padded UUID must ALSO reach host validation
    // (never trimmed client-side to share prompt 1's in-flight promise).
    vi.mocked(bridge.botSubmit)
      .mockRejectedValueOnce(Object.assign(new Error("Bot submission ID already has a different payload"), { code: "conflict" }))
      .mockRejectedValueOnce(Object.assign(new Error("Bot submission ID must be a UUID"), { code: "invalid_request" }));
    const pPaddedPrompt = store.submit(makeReq(" Prompt one "));
    expect(pPaddedPrompt).not.toBe(p1);
    await expect(pPaddedPrompt).rejects.toMatchObject({ code: "conflict" });

    const pPaddedUuid = store.submit({ ...makeReq("Prompt one"), client_uuid: ` ${sharedUuid} ` });
    expect(pPaddedUuid).not.toBe(p1);
    await expect(pPaddedUuid).rejects.toMatchObject({ code: "invalid_request" });

    resolveFirst(makeItem({
      client_uuid: sharedUuid,
      seq: 1,
      preview: { ...makeItem({ client_uuid: sharedUuid, seq: 1 }).preview!, prompt: "Prompt one" },
    }));
    const receipt1 = await p1;
    expect(receipt1.preview?.prompt).toBe("Prompt one");
    expect(bridge.botSubmit).toHaveBeenCalledTimes(4);

    stop();
    store.dispose();
  });

  it("returns recoverable conflict (not claimed) after two consecutive edit revision conflicts on a still-held row", async () => {
    const { bridge, markListeningReady, emit } = createStubBridge();
    const uuid = "efefefef-efef-4efe-8efe-efefefefefef";
    const store = new BotInboxStore(bridge);
    const stop = store.listen();
    markListeningReady();

    emit({
      loupist_id: "loupist-a",
      item: makeItem({ client_uuid: uuid, seq: 1, revision: 1, state: "held", hold_reason: "reply_stopped" }),
    });

    vi.mocked(bridge.botInboxEdit)
      .mockRejectedValueOnce(Object.assign(new Error("conflict 1"), { code: "conflict" }))
      .mockRejectedValueOnce(Object.assign(new Error("conflict 2"), { code: "conflict" }));
    vi.mocked(bridge.botInboxSnapshot)
      .mockResolvedValueOnce([makeItem({ client_uuid: uuid, seq: 1, revision: 2, state: "held", hold_reason: "interrupted" })])
      .mockResolvedValueOnce([makeItem({ client_uuid: uuid, seq: 1, revision: 3, state: "held", hold_reason: "offline" })]);

    const result = await store.edit("loupist-a", uuid, "Updated held prompt");
    expect(result).toMatchObject({ ok: false, reason: "conflict" });
    expect(result.ok === false && result.reason).not.toBe("claimed");

    stop();
    store.dispose();
  });
});
