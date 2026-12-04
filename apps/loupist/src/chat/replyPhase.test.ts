import { withPendingSaves } from "./pendingSaves";
import { deriveReplyPhase, phaseMark, PHASE_MARKS, type ReplyPhase } from "./replyPhase";
import { deriveTurnView } from "./turnView";
import { replyScript, type ReplyScriptOptions } from "../preview/replyScript";
import { playScript as play, scriptBeats as script, scriptCompleted as completed, SCRIPT_STARTED as STARTED } from "../test/replyScript";
import type { ChatMessage } from "../types";

/** Where a stop or a failure lands, by the phase it interrupts. */
const marks = replyScript("marks", STARTED, { completed, steps: 8 }).marks;
const DURING: Record<"waiting" | "working" | "writing" | "saving" | "saving_blocked", number> = {
  waiting: 500,
  working: marks.firstStep + 1_500,
  writing: marks.answer + 800,
  saving: marks.saving! + 300,
  saving_blocked: marks.blocked! + 300,
};

/** The phases a reader would see, in order, each once per stay. */
function phases(replies: readonly ChatMessage[], from: ReplyPhase[] = []): ReplyPhase[] {
  const seen = [...from];
  for (const message of replies) {
    const { phase } = deriveReplyPhase({ message });
    if (seen.at(-1) !== phase) seen.push(phase);
  }
  return seen;
}

function expectAllowed(seen: readonly ReplyPhase[]) {
  for (let index = 1; index < seen.length; index += 1) {
    expect(phaseMark(seen[index - 1]!, seen[index]!), `${seen[index - 1]} → ${seen[index]} in ${seen.join(" → ")}`).not.toBeNull();
  }
}

const RUN = ["waiting", "writing", "working", "writing"] as const;

describe("the phases of a scripted reply", () => {
  const cases: Array<{ name: string; options: Partial<ReplyScriptOptions>; expected: ReplyPhase[] }> = [
    { name: "a reply with no save", options: { save: "none" }, expected: [...RUN, "done"] },
    { name: "a save on the stream", options: { save: "own" }, expected: [...RUN, "saving", "done"] },
    { name: "a save that waits on another conversation", options: { save: "blocked", blockingChatId: "chat-b" }, expected: [...RUN, "saving", "saving_blocked", "saving", "done"] },
    { name: "a stop while waiting for the first token", options: { ending: "stopped", endAt: DURING.waiting }, expected: ["waiting", "stopped"] },
    { name: "a stop while working", options: { ending: "stopped", endAt: DURING.working }, expected: ["waiting", "writing", "working", "stopped"] },
    { name: "a stop while writing", options: { ending: "stopped", endAt: DURING.writing }, expected: [...RUN, "stopped"] },
    { name: "a stop while saving", options: { ending: "stopped", endAt: DURING.saving }, expected: [...RUN, "saving", "stopped"] },
    { name: "a stop while the save waits", options: { ending: "stopped", endAt: DURING.saving_blocked }, expected: [...RUN, "saving", "saving_blocked", "stopped"] },
    { name: "a failure while waiting for the first token", options: { ending: "failed", endAt: DURING.waiting }, expected: ["waiting", "failed"] },
    { name: "a failure while working", options: { ending: "failed", endAt: DURING.working }, expected: ["waiting", "writing", "working", "failed"] },
    { name: "a failure while writing", options: { ending: "failed", endAt: DURING.writing }, expected: [...RUN, "failed"] },
    { name: "a failure while saving", options: { ending: "failed", endAt: DURING.saving }, expected: [...RUN, "saving", "failed"] },
    { name: "a failure while the save waits", options: { ending: "failed", endAt: DURING.saving_blocked }, expected: [...RUN, "saving", "saving_blocked", "failed"] },
  ];

  it.each(cases)("$name", async ({ options, expected }) => {
    const seen = phases(await play(script(options)));
    expect(seen).toEqual(expected);
    expectAllowed(seen);
  });

  it("starts a second run of the same reply over from waiting", async () => {
    const first = phases(await play(script({ ending: "failed", endAt: DURING.writing })));
    const both = phases(await play(script({ save: "none" })), first);
    expect(both).toEqual([...RUN, "failed", ...RUN, "done"]);
    expectAllowed(both);
  });

  it("enters the phase a reload finds, from the reply alone and at any moment of the run", async () => {
    // A reload hands the renderer the reply as data: no earlier phase, no memory of the stream.
    const replies = await play(script({ save: "blocked", blockingChatId: "chat-b" }));
    const reloaded = replies.map((message) => JSON.parse(JSON.stringify(message)) as ChatMessage);
    expect(reloaded.map((message) => deriveReplyPhase({ message }).phase)).toEqual(replies.map((message) => deriveReplyPhase({ message }).phase));
    // Opened in the middle of the steps, the stream that follows continues from working.
    const middle = reloaded.findIndex((message) => message.progress?.items.some((item) => item.id === "script-read-2"));
    const seen = phases(reloaded.slice(middle));
    expect(seen).toEqual(["working", "writing", "saving", "saving_blocked", "saving", "done"]);
    expectAllowed(seen);
  });

  it("shows a stored reply's pending save after a reload, and its end", async () => {
    const stored = (await play(script({ save: "none" }))).at(-1)!;
    expect(deriveReplyPhase({ message: stored }).phase).toBe("done");
    const save = { run_id: "run-1", thread_id: "chat-a", message_id: stored.id, waiting_for_other_chat: true, blocking_chat_id: "chat-b", save_activity: { startedAtMs: STARTED, finishedAtMs: null, waitedMs: 0 } };
    const pending = (waiting: boolean) => withPendingSaves([stored], new Map([[stored.id, { active: { ...save, waiting_for_other_chat: waiting } }]]))[0]!;
    const seen = phases([stored, pending(true), pending(false), stored]);
    expect(seen).toEqual(["done", "saving_blocked", "saving", "done"]);
    expectAllowed(seen);
  });
});

describe("the conditions on a running phase", () => {
  const running: ChatMessage = { id: "a", role: "assistant", content: "", created_at: "2026-03-20T06:00:00Z", status: "streaming" };
  const question = { requestId: "q", itemId: "ask", question: "Which basis?", options: [], state: "waiting" as const, requestedAtMs: 0 };

  it("marks a pressed Stop and a waiting question without replacing the phase", () => {
    expect(deriveReplyPhase({ message: running, stopping: true })).toEqual({ phase: "waiting", running: true, stopping: true, needsYou: false });
    const asked = { ...running, progress: { startedAtMs: 0, finishedAtMs: null, items: [], questions: [question] } } as ChatMessage;
    expect(deriveReplyPhase({ message: asked })).toMatchObject({ phase: "waiting", needsYou: true });
  });

  it("drops both once the reply no longer runs", () => {
    const done = { ...running, status: undefined, progress: { startedAtMs: 0, finishedAtMs: 1, items: [], questions: [question] } } as ChatMessage;
    expect(deriveReplyPhase({ message: done, stopping: true })).toEqual({ phase: "done", running: false, stopping: false, needsYou: false });
  });

  it("holds writing while the answer's last words are revealed after the host finished", () => {
    expect(deriveReplyPhase({ message: { ...running, status: undefined, content: "Done." }, holding: true }).phase).toBe("writing");
  });
});

describe("one phase for every reader of it", () => {
  it("gives the turn view the state the phase names, in every phase of the script", async () => {
    const kinds: Record<ReplyPhase, string> = { waiting: "running", working: "running", writing: "running", saving: "saving", saving_blocked: "saving", done: "complete", stopped: "stopped", failed: "failed" };
    for (const options of [{ save: "blocked" as const }, { ending: "stopped" as const, endAt: DURING.working }, { ending: "failed" as const, endAt: DURING.writing }]) {
      for (const message of await play(script(options))) {
        const view = deriveTurnView({ message, now: STARTED, lastActivityAt: STARTED, stopping: false, retry: { attempt: 1, offered: false } });
        expect(view.phase).toEqual(deriveReplyPhase({ message }));
        expect(view.state.kind).toBe(kinds[view.phase.phase]);
      }
    }
  });

  it("names a mark for every transition it allows and none for a phase to itself", () => {
    for (const [transition, mark] of Object.entries(PHASE_MARKS)) {
      const [from, to] = transition.split(">");
      expect(from).not.toBe(to);
      expect(mark).toMatch(/^[a-z]+(?:-[a-z]+)+$/u);
    }
    expect(phaseMark("done", "done")).toBeNull();
    expect(phaseMark("done", "writing")).toBeNull();
  });
});
