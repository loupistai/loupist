import { Profiler, useState, type ProfilerOnRenderCallback } from "react";
import { act } from "@testing-library/react";
import { readUIMessageStream } from "ai";
import { fromLoupistUIMessage, TauriChatTransport, type LoupistUIMessage } from "../../chat/ai-sdk";
import { deriveReplyPhase } from "../../chat/replyPhase";
import { replyScript, type ReplyScriptOptions } from "../../preview/replyScript";
import { renderWithOpen } from "../../test/open";
import type { ChatMessage, ChatSendRequest, ChatStreamEvent, LoupistBridge } from "../../types";
import { TooltipProvider } from "../ui/tooltip";
import { ChatMessageCard } from "./ChatMessageCard";

/**
 * The cost ceiling of a running reply (docs/ui/chat-answer.md#quality-bar): a
 * scripted stream of 100 steps and a 20,000-character answer, four times faster
 * than a reader would watch it, drawn by the real card.
 */
const STEPS = 100;
const ANSWER_CHARS = 20_000;
/** The store hands the card a new reply at most this often (`useLoupistChat`'s throttle). */
const STORE_EVERY_MS = 32;
const FRAME_MS = 16;
/**
 * Commits of the running reply in any second of the stream: at most one per
 * animation frame for the reveal and one per store update, whatever the stream sends.
 */
const COMMITS_PER_SECOND = Math.ceil(1_000 / FRAME_MS) + Math.ceil(1_000 / STORE_EVERY_MS);

const completed = {
  execution_model: { provider: "fictional", model: "model-a", name: "Model A", thinking_level: "medium" },
  agent_harness: { schema: "loupist-harness/1", mode: "chat", skill_ids: [], capability_ids: [], digest: "e".repeat(64) },
} as unknown as ReplyScriptOptions["completed"];

const STARTED = Date.UTC(2026, 2, 20, 6);
// The test runs in Node; the app's type configuration has no Node types.
declare const setImmediate: (callback: () => void) => void;
declare const process: { stdout: { write: (text: string) => void } };
/** One turn of the event loop: the stream reader and lazy modules move on. Unlike timers, it is never faked here. */
const turn = () => new Promise<void>((done) => setImmediate(done));

/** The reply after each event of the script, through the real transport and projection, with the event's time. */
async function timeline(): Promise<Array<{ at: number; message: ChatMessage }>> {
  let deliver: (event: ChatStreamEvent) => void = () => {};
  let runId = "";
  const chatSend = async (sent: ChatSendRequest, onEvent: (event: ChatStreamEvent) => void) => { deliver = onEvent; runId = sent.run_id; return { run_id: sent.run_id }; };
  const stream = await new TauriChatTransport({ chatSend, chatAbort: async () => {} } as unknown as LoupistBridge).sendMessages({
    trigger: "submit-message", chatId: "chat-a", messageId: undefined, abortSignal: undefined,
    messages: [{ id: "user-1", role: "user", parts: [{ type: "text", text: "Compare the three." }] }],
    body: { loupist_id: "loupist-a", thread_id: "chat-a", privateChat: false, model_profile_id: "model-a", thinking_level: "medium", run_options: {} },
  });
  let latest: ChatMessage | undefined;
  const reading = (async () => {
    for await (const message of readUIMessageStream<LoupistUIMessage>({ stream: stream as ReadableStream<never> })) latest = fromLoupistUIMessage(message);
  })();
  await turn();
  const { beats } = replyScript(runId, STARTED, { completed, steps: STEPS, citations: 6, answerChars: ANSWER_CHARS, save: "none", speed: 4 });
  const replies: Array<{ at: number; message: ChatMessage }> = [];
  for (const beat of beats) {
    deliver(beat.event);
    await turn();
    if (latest && replies.at(-1)?.message !== latest) replies.push({ at: beat.at, message: latest });
  }
  await reading;
  if (latest && replies.at(-1)?.message !== latest) replies.push({ at: beats.at(-1)!.at, message: latest });
  return replies;
}

it("keeps a 100-step, 20,000-character stream under the commit ceiling and leaves earlier answers alone", async () => {
  const replies = await timeline();
  const final = replies.at(-1)!.message;
  expect(final.content.length).toBeGreaterThanOrEqual(ANSWER_CHARS);
  expect(final.progress?.items.filter((item) => item.kind === "tool")).toHaveLength(STEPS);
  expect(deriveReplyPhase({ message: final }).phase).toBe("done");

  // jsdom has no scrolling: the trail's chip row asks for it as chips arrive.
  Element.prototype.scrollTo ??= () => {};
  vi.useFakeTimers({ toFake: ["Date", "performance", "requestAnimationFrame", "cancelAnimationFrame", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.setSystemTime(STARTED);
  try {
    let now = 0;
    const perSecond = new Map<number, number>();
    let earlierCommits = 0;
    const onRunning: ProfilerOnRenderCallback = () => { const second = Math.floor(now / 1_000); perSecond.set(second, (perSecond.get(second) ?? 0) + 1); };
    const onEarlier: ProfilerOnRenderCallback = (_id, phase) => { if (phase !== "mount") earlierCommits += 1; };
    const earlier: ChatMessage = { id: "earlier", role: "assistant", status: "complete", content: "Kawabe Seimitsu's margin was 9.6%.", created_at: new Date(STARTED - 60_000).toISOString() };
    const onReadAttachment = vi.fn();
    // As in the app, only the store's update reaches the running reply; nothing above the two cards renders again.
    let show: (message: ChatMessage) => void = () => {};
    function Running() {
      const [message, setMessage] = useState(replies[0]!.message);
      show = setMessage;
      return <Profiler id="running" onRender={onRunning}><ChatMessageCard message={message} loupistId="loupist-a" chatId="chat-a" loupistName="Loupist" onReadAttachment={onReadAttachment} latest /></Profiler>;
    }
    const view = renderWithOpen(<TooltipProvider>
      <Profiler id="earlier" onRender={onEarlier}><ChatMessageCard message={earlier} loupistId="loupist-a" chatId="chat-a" loupistName="Loupist" onReadAttachment={onReadAttachment} /></Profiler>
      <Running />
    </TooltipProvider>);
    // The Markdown renderer loads once, for both cards; what is counted starts after that.
    for (let tries = 0; tries < 20; tries += 1) await act(async () => { await turn(); });
    perSecond.clear();
    earlierCommits = 0;

    let next = 1;
    let shown = replies[0]!.message;
    let storeAt = 0;
    const end = replies.at(-1)!.at + 1_500;
    while (now < end) {
      act(() => { vi.advanceTimersByTime(FRAME_MS); });
      now += FRAME_MS;
      if (now - storeAt < STORE_EVERY_MS) continue;
      let latest = shown;
      while (next < replies.length && replies[next]!.at <= now) { latest = replies[next]!.message; next += 1; }
      if (latest === shown) continue;
      shown = latest;
      storeAt = now;
      act(() => { show(shown); });
    }

    const busiest = Math.max(...perSecond.values());
    const total = [...perSecond.values()].reduce((sum, count) => sum + count, 0);
    // Recorded with the run, so a change in the reply's cost is visible in the test output.
    process.stdout.write(`running reply: ${total} commits over ${Math.round(end / 1_000)} s of stream, busiest second ${busiest} (ceiling ${COMMITS_PER_SECOND}); earlier answer: ${earlierCommits}\n`);
    expect(busiest).toBeLessThanOrEqual(COMMITS_PER_SECOND);
    expect(earlierCommits).toBe(0);
    // The whole answer is on the page and the reply has settled.
    expect(view.container.querySelector('[data-turn-message][data-phase="done"]')).not.toBeNull();
    expect(view.container.querySelector("[data-streaming]")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
}, 240_000);
