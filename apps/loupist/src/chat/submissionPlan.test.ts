import type { ComposerChip } from "./composerChips";
import { EMPTY_CHAT_THREAD_ID } from "../app/emptyChat";
import { OFFLINE_WAIT, REPLY_FAILED, REPLY_STOPPED } from "./draftSession";
import {
  classifySendAction,
  draftViewKey,
  planPostSendDraftCleanup,
  remainingDraftPrompt,
  resolveQueueHoldOnSettle,
  transitionDraftViewState,
  type SendActionInput,
} from "./submissionPlan";

const ready: SendActionInput = {
  hasText: true, hasFiles: false, workspaceAvailable: true, modelAvailable: true, running: false,
  bare: false, retry: false, home: false, deepSkillEnabled: false, selectsDeep: false,
  saving: false, hasArtifact: false, hasPins: false, hasDeepRequest: false, hasThread: true, emptyThread: false,
};

const chip = (key: string): ComposerChip => ({ key, kind: "skill", id: key, label: key });

describe("submission plan", () => {
  it("keeps a suffix the user typed while the send was in flight", () => {
    expect(remainingDraftPrompt("Read this.", "Read this.")).toBe("");
    expect(remainingDraftPrompt("Read this. And that.", "Read this.")).toBe("And that.");
    expect(remainingDraftPrompt("A different question", "Read this.")).toBe("A different question");
  });

  it("classifies send before any await", () => {
    expect(classifySendAction({ ...ready, hasText: false })).toBe("noop");
    expect(classifySendAction({ ...ready, workspaceAvailable: false })).toBe("noop");
    expect(classifySendAction({ ...ready, running: true, bare: true })).toBe("noop");
    expect(classifySendAction({ ...ready, running: true })).toBe("steer");
    expect(classifySendAction({ ...ready, running: true, home: true })).toBe("enqueue");
    expect(classifySendAction({ ...ready, running: true, hasPins: true })).toBe("enqueue");
    expect(classifySendAction({ ...ready, running: true, hasFiles: true })).toBe("enqueue");
    expect(classifySendAction({ ...ready, home: true, deepSkillEnabled: true, selectsDeep: true })).toBe("promote_bot_deep");
    expect(classifySendAction({ ...ready, running: true, home: true, deepSkillEnabled: true, selectsDeep: true })).toBe("promote_bot_deep");
    expect(classifySendAction(ready)).toBe("dispatch_existing");
    expect(classifySendAction({ ...ready, emptyThread: true })).toBe("promote_draft");
    expect(classifySendAction({ ...ready, hasThread: false, emptyThread: true })).toBe("promote_draft");
  });

  it("subtracts submitted chips by identity only when Bot promotes a deep-research send", () => {
    const kept = chip("kept");
    const sent = chip("sent");
    const replaced = chip("sent");
    const promoted = planPostSendDraftCleanup({
      promoteBotDeep: true,
      currentPrompt: "Research this. Also later.",
      submittedText: "Research this.",
      chips: [sent, kept],
      submittedChips: [sent],
      hasArtifact: true,
      originThreadId: "bot",
      targetThreadId: "session",
    });
    expect(promoted).toEqual({ remainingPrompt: "Also later.", remainingChips: [kept], consumeArtifactThreadId: "bot" });
    const identity = planPostSendDraftCleanup({
      promoteBotDeep: true, currentPrompt: "Research this.", submittedText: "Research this.",
      chips: [replaced, kept], submittedChips: [sent], hasArtifact: false, originThreadId: "bot",
    });
    expect(identity.remainingChips).toEqual([replaced, kept]);
    const ordinary = planPostSendDraftCleanup({
      promoteBotDeep: false, currentPrompt: "Read this.", submittedText: "Read this.",
      chips: [sent], submittedChips: [sent], hasArtifact: true, originThreadId: "bot", targetThreadId: "session",
    });
    expect(ordinary).toEqual({ remainingPrompt: "", remainingChips: [sent], consumeArtifactThreadId: "session" });
  });

  it("holds an offline queue with a symbol, so a language change still resumes it", () => {
    expect(resolveQueueHoldOnSettle({ lastStatus: "complete", online: false, hasExistingHold: false, queuedCount: 1 }))
      .toEqual({ action: "hold", hold: OFFLINE_WAIT });
    expect(OFFLINE_WAIT).not.toBe("Waiting for a connection");
    expect(resolveQueueHoldOnSettle({ lastStatus: "aborted", online: true, hasExistingHold: false, queuedCount: 1 }))
      .toEqual({ action: "hold", hold: REPLY_STOPPED });
    expect(resolveQueueHoldOnSettle({ lastStatus: "error", online: true, hasExistingHold: false, queuedCount: 0 }))
      .toEqual({ action: "hold", hold: REPLY_FAILED });
    expect(resolveQueueHoldOnSettle({ lastStatus: "complete", online: true, hasExistingHold: true, queuedCount: 1 }))
      .toEqual({ action: "noop" });
    expect(resolveQueueHoldOnSettle({ lastStatus: "complete", online: true, hasExistingHold: false, queuedCount: 2 }))
      .toEqual({ action: "dispatch_next" });
    expect(resolveQueueHoldOnSettle({ lastStatus: "streaming", online: true, hasExistingHold: false, queuedCount: 1 }))
      .toEqual({ action: "noop" });
  });

  it("keeps the draft view key when the first send creates the saved chat", () => {
    const empty = { shownThreadId: EMPTY_CHAT_THREAD_ID, serial: 0, promotedViews: new Map<string, string>() };
    expect(draftViewKey(empty, EMPTY_CHAT_THREAD_ID)).toBe("draft:0");
    const promoted = transitionDraftViewState(empty, "chat-new", new Set(["chat-before"]));
    expect(draftViewKey(promoted, "chat-new")).toBe("draft:0");
    expect(transitionDraftViewState(promoted, "chat-new", null)).toBe(promoted);
    const fresh = transitionDraftViewState(promoted, EMPTY_CHAT_THREAD_ID, null);
    expect(draftViewKey(fresh, EMPTY_CHAT_THREAD_ID)).toBe("draft:1");
    const existing = transitionDraftViewState(empty, "chat-old", new Set(["chat-old"]));
    expect(draftViewKey(existing, "chat-old")).toBe("chat-old");
  });
});
