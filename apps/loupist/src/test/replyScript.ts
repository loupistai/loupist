import { readUIMessageStream } from "ai";
import { fromLoupistUIMessage, TauriChatTransport, type LoupistUIMessage } from "../chat/ai-sdk";
import { replyScript, type ReplyScriptOptions, type ScriptBeat } from "../preview/replyScript";
import type { ChatMessage, ChatSendRequest, ChatStreamEvent, LoupistBridge } from "../types";

/** The fields of a `completed` event a scripted reply needs and no test reads. */
export const scriptCompleted = {
  execution_model: { provider: "fictional", model: "model-a", name: "Model A", thinking_level: "medium" },
  agent_harness: { schema: "loupist-harness/1", mode: "chat", skill_ids: [], capability_ids: [], digest: "e".repeat(64) },
} as unknown as ReplyScriptOptions["completed"];

export const SCRIPT_STARTED = Date.UTC(2026, 2, 20, 6);

/** A scripted reply's events for a run, eight steps unless told otherwise. */
export const scriptBeats = (options: Partial<ReplyScriptOptions> = {}) => (runId: string) =>
  replyScript(runId, SCRIPT_STARTED, { completed: scriptCompleted, steps: 8, ...options }).beats;

/** Plays events through the real transport and projection; the reply after each update. */
export async function playScript(beats: (runId: string) => ScriptBeat[]): Promise<ChatMessage[]> {
  const chatSend = async (sent: ChatSendRequest, onEvent: (event: ChatStreamEvent) => void) => {
    for (const beat of beats(sent.run_id)) onEvent(beat.event);
    return { run_id: sent.run_id };
  };
  const stream = await new TauriChatTransport({ chatSend, chatAbort: async () => {} } as unknown as LoupistBridge).sendMessages({
    trigger: "submit-message", chatId: "chat-a", messageId: undefined, abortSignal: undefined,
    messages: [{ id: "user-1", role: "user", parts: [{ type: "text", text: "Compare the three." }] }],
    body: { loupist_id: "loupist-a", thread_id: "chat-a", privateChat: false, model_profile_id: "model-a", thinking_level: "medium", run_options: {} },
  });
  const replies: ChatMessage[] = [];
  for await (const message of readUIMessageStream<LoupistUIMessage>({ stream: stream as ReadableStream<never> })) replies.push(fromLoupistUIMessage(message));
  return replies;
}
