/** Preview scenarios on a real clock, outside the capture matrix (`src/preview/scenarios.ts`). */
import { executionModelLock } from "../../bridge/mock/models";
import type { AgentHarnessSnapshot } from "../../contracts/model";
import { prepareFixture, previewKo, type PreviewBridge } from "../fixtures";
import { liveResearchRun, livePrompt, type LiveEnding } from "../liveScenario";
import { replyScript, type ReplyScriptOptions } from "../replyScript";
import { asSession, longThread, messagesRendered, select, submitPrompt, until, type PreviewScenario } from "./kit";

const live = (id: string, title: string, ending: LiveEnding): PreviewScenario => ({
  id,
  title,
  setup: async (bridge) => { await prepareFixture(bridge, "answer"); longThread(bridge); liveResearchRun(bridge, ending); },
  enter: async (root) => { await until(messagesRendered, "Message Markdown did not finish rendering"); await submitPrompt(root, livePrompt(ending)); },
  landmark: () => select(".message.user:last-of-type") ?? select(".message.user"),
});

const phasesPrompt = () => previewKo()
  ? "노르뤼스 에네르기, 가와베 정밀, 알티플라노 미네랄스의 FY2025 이익률을 비교해 줘."
  : "Compare Nordlys Energi, Kawabe Seimitsu and Altiplano Minerals on FY2025 margins.";

/**
 * Plays `replyScript` on real timers: every phase of a running reply, in order
 * (docs/ui/chat-answer.md#while-a-reply-runs). `?steps=`, `?chars=` and `?speed=`
 * in the preview URL change the script's size and pace.
 */
function scriptedRun(bridge: PreviewBridge, options: Omit<ReplyScriptOptions, "completed" | "korean">) {
  bridge.chatSend = async (request, observer) => {
    const run_id = request.run_id;
    const query = new URLSearchParams(location.search);
    const number = (name: string, fallback: number | undefined) => query.has(name) ? Number(query.get(name)) : fallback;
    const model = executionModelLock(await bridge.modelCatalogGet(), request.model_profile_id, request.thinking_level, request.run_options);
    const harness: AgentHarnessSnapshot = { schema: "loupist-harness/1", mode: "chat", skill_ids: [], capability_ids: [], digest: "e".repeat(64) };
    const { threads } = await bridge.loupistSelect(request.loupist_id);
    const script = replyScript(run_id, Date.now(), {
      ...options, korean: previewKo(), completed: { execution_model: model, agent_harness: harness },
      steps: number("steps", options.steps), answerChars: number("chars", options.answerChars), speed: number("speed", options.speed),
      blockingChatId: threads.find((thread) => thread.id !== request.thread_id)?.id,
    });
    const timers = script.beats.map((beat) => window.setTimeout(() => observer(beat.event), beat.at));
    const abort = bridge.chatAbort.bind(bridge);
    bridge.chatAbort = async (id) => {
      if (id !== run_id) return abort(id);
      timers.forEach((timer) => window.clearTimeout(timer));
      observer({ type: "aborted", run_id });
    };
    return { run_id };
  };
}

const scripted = (id: string, title: string, options: Omit<ReplyScriptOptions, "completed" | "korean">): PreviewScenario => ({
  id,
  title,
  setup: async (bridge) => { await prepareFixture(bridge, "answer"); asSession(bridge); longThread(bridge); scriptedRun(bridge, options); },
  enter: async (root) => { await until(messagesRendered, "Message Markdown did not finish rendering"); await submitPrompt(root, phasesPrompt()); },
  landmark: () => select(".message.user:last-of-type") ?? select(".message.user"),
});

/**
 * Scenarios on a real clock, outside the capture matrix: their frames depend on
 * timing, so they are driven by `scripts/probe-streaming.mjs`, not screenshotted by the matrix.
 */
export const liveScenarios: readonly PreviewScenario[] = [
  live("chat-live-research", "A research reply streams on a real clock: a note, parallel steps, a retried page, a table card, the answer, the commit", "complete"),
  live("chat-live-stopped", "The reader stops a research reply part-way through its answer", "stopped"),
  live("chat-live-failed", "The provider fails part-way through a research reply's answer", "failed"),
  live("chat-live-question", "A research reply asks one question, waits, then finishes once answered", "question"),
  live("chat-live-quick", "A fast answer with no steps holds its table whole", "quick"),
  scripted("chat-live-phases", "A reply goes through every phase: waiting, thirty steps, an answer with a table and six citations, a save that waits on another conversation, done", { steps: 30, citations: 6, save: "blocked" }),
  scripted("chat-live-long", "A 100-step trail and a 20,000-character answer", { steps: 100, citations: 6, answerChars: 20_000, save: "none", speed: 8 }),
];
