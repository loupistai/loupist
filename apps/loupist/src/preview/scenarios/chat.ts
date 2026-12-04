/** Preview scenarios, in the capture order `src/preview/scenarios.ts` assembles. */
import { prepareFixture, previewKo } from "../fixtures";
import { prepareMorningFixture, writtenEarlier } from "../fixtures/morning";
import { asSession, base, click, hasLayout, messagesRendered, select, submitPrompt, until, type PreviewScenario } from "./kit";

import type { ChatControlReceipt, ChatStreamEvent, StreamObserver } from "../../types";
import { executionModelLock } from "../../bridge/mock/models";

const steerText = () => previewKo() ? "새 생산라인만 봐 줘." : "Focus on the new line only.";
const preSteer = () => previewKo() ? "한울정밀 영업이익률은 14.8%입니다." : "Hanul Precision’s operating margin was 14.8%.";
const postSteer = () => previewKo() ? "재고일수 비교 결과, 신규 생산라인은 54일입니다." : "Inventory days for the new line came to 54.";
const byteOffset = () => new TextEncoder().encode(preSteer()).length;
const steerAnswerId = "preview-answer";
const steerMessageId = "preview-steer";

function steerReceipt(clientId: string, runId: string, prompt = steerText()): ChatControlReceipt {
  return {
    message_id: steerMessageId, prompt, created_at: "2026-10-28T00:00:30Z", mode: "steer",
    steering: { clientId, runId, answerId: steerAnswerId, answerByteOffset: byteOffset(), deliveryState: "delivered" },
  };
}

/** The thread, answers, citations and the shapes a failed answer takes. */
export const chatScenarios: PreviewScenario[] = [
  base("chat-empty", "Empty Bot: the Loupist greets and offers questions", () => select('textarea[data-chat-composer]') && select('.bot-greeting[aria-busy="false"]')),
  base("composer-focus", "Composer keyboard focus is a focus-colored edge with a soft halo", () => {
    const field = select('.composer [data-slot="input-group"]:has(textarea:focus-visible)');
    if (!field) return null;
    if (!hasLayout()) return field;
    const style = getComputedStyle(field);
    const transparent = style.borderTopColor === "rgba(0, 0, 0, 0)" || style.borderTopColor === "transparent"; // token-exception: CSSOM serializes the transparent border in a preview assertion
    return style.outlineStyle === "none" && style.borderTopWidth === "1px" && !transparent && style.boxShadow !== "none" ? field : null;
  }, async () => {
    const prompt = await until(() => select("textarea[data-chat-composer]"), "Composer did not appear");
    prompt.focus({ focusVisible: true });
  }),
  // The empty composer is a 2-row card: full-width textarea above the unified bottom toolbar (+, model, Send).
  base("composer-compact", "Empty composer: 2-row card with textarea above the bottom toolbar", () => {
    const field = select('.composer [data-slot="input-group"]');
    const prompt = field?.querySelector<HTMLElement>("textarea[data-chat-composer]");
    const row = field?.querySelector<HTMLElement>(".composer-footer");
    if (!field || !prompt || !row || row.contains(prompt) || !row.querySelector(".composer-add-trigger") || !row.querySelector(".composer-model-menu") || !row.querySelector(".composer-tile")) return null;
    if (!hasLayout()) return field;
    const promptBox = prompt.getBoundingClientRect();
    const rowBox = row.getBoundingClientRect();
    return promptBox.bottom <= rowBox.top + 1 && field.getBoundingClientRect().height <= 96 ? field : null;
  }),
  // The empty Bot's greeting a day after a visit, on a new Loupist's first day, and with nothing new.
  ...([["thread-morning", "morning", "Bot greeting: two days since the last visit"], ["thread-first-day", "first-day", "Bot greeting: a new Loupist's first day"], ["thread-nothing-changed", "nothing-changed", "Bot greeting: nothing new since yesterday, so no news sentence"]] as const).map(([id, state, title]): PreviewScenario => ({
    ...base(id, title, () => select('textarea[data-chat-composer]') && select('.bot-greeting[aria-busy="false"] .bot-asks')),
    setup: bridge => prepareMorningFixture(bridge, state),
  })),
  // First run: nothing followed, so the greeting's cards are the first moves.
  { ...base("thread-first-run-setup", "Bot greeting: a new user's first moves", () => select('.bot-greeting[aria-busy="false"] [data-ask="follow"]')),
    setup: async bridge => {
      await prepareMorningFixture(bridge, "first-day");
      bridge.assetsList = async () => [];
    } },
  // The news that closes Bot when the user has not written this visit: the checks coming due.
  { ...base("thread-news", "Bot's news since the last visit: the checks coming due", () => {
    const message = select('.morning-message');
    return message?.querySelector(".morning-bullets") && message.querySelector(".morning-ask") ? message : null;
  }), setup: async bridge => { await prepareMorningFixture(bridge, "morning"); bridge.conversation = "answer"; writtenEarlier(bridge, 3); } },
  base("chat-private", "Private chat with persistent disclosure", () => select(".composer-private-status") && select(".composer-disclosure"), async (root) => {
    const trigger = await until(() => root.querySelector<HTMLElement>(".composer-add-trigger"), "The + control did not render");
    trigger.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    (await until(() => select("[data-composer-private]"), "Private chat item did not render") as HTMLElement).click();
  }),
  { ...base("chat-answer", "Completed sourced answer", () => {
    const answer = select("article.message.assistant.complete");
    return answer && answer.querySelectorAll(".message-content p").length >= 2 && answer.querySelector(".bot-trace") && answer.querySelector("button.loupist-citation") ? answer : null;
  }), setup: (bridge) => prepareFixture(bridge, "answer") },
  { ...base("chat-no-account", "Saved answer after the last AI account is removed", () => {
    const connect = select("button.composer-model-menu:not([aria-label])");
    return connect && select("article.message.assistant.complete");
  }),
    setup: async (bridge) => {
      await prepareFixture(bridge, "answer");
      for (const provider of (await bridge.modelCatalogGet()).providers) await bridge.providerDisconnect(provider.id);
    } },
  { ...base("chat-streaming", "Answer in progress", () => select('.message.assistant.streaming [data-streamdown="strong"]') && select("button.composer-stop-action"), submitPrompt), setup: (bridge) => prepareFixture(bridge, "streaming") },
  // W15.18 and W15.19/W15.22: guidance and a queued message during a run; what waits across Loupists.
  // W15.26–W15.28: actions on hover, the citation card, and the error shapes.
  { ...base("chat-hover-actions", "Earlier answers show their actions on hover; the newest keeps them", () => select(".message.assistant[data-latest] .message-action-bar")), setup: async (bridge) => {
    await prepareFixture(bridge, "answer");
    const original = bridge.loupistSelect.bind(bridge);
    bridge.loupistSelect = async loupistId => {
      const workspace = await original(loupistId);
      const thread = workspace.threads[0];
      const [question, answer] = thread.messages;
      if (question && answer) {
        thread.messages.push(
          { ...question, id: "preview-follow-up", content: previewKo() ? "재고일수는 어떻게 봐야 해?" : "How should I read the inventory days?", created_at: "2026-10-28T00:05:00Z" },
          { ...answer, id: "preview-follow-up-answer", content: previewKo() ? "재고일수 54일은 같은 업종 평균보다 깁니다. 수요가 현금으로 바뀌는 속도가 아직 느리다는 뜻입니다." : "At 54 days, inventory sits above the peer average. Demand has not yet turned into cash as fast as revenue suggests.", evidence_refs: [], memory_update: undefined, created_at: "2026-10-28T00:05:12Z" },
        );
      }
      return workspace;
    };
  } },
  { ...base("chat-citation-hover", "A citation previews its source", () => select(".citation-preview"), async () => {
    await until(messagesRendered, "Message Markdown did not finish rendering");
    // Keyboard focus opens the card the same way a short hover does.
    (await until(() => select("button.loupist-citation"), "Citation did not render") as HTMLButtonElement).focus();
  }), setup: (bridge) => prepareFixture(bridge, "answer") },
  // W15.28 and W17 (providers §2.4): each failed answer names its account problem and one next step.
  ...([
    ["chat-error-quota", "rate_limited", "A busy AI account counts down to a retry", "openai", "button"],
    ["chat-error-signin", "needs_reconnect", "A sign-in that stopped working asks to reconnect", "openai", '[data-error-action="reconnect"]'],
    ["chat-error-plan-limit", "plan_limit", "A ChatGPT plan at its limit never retries on its own", "openai", '[data-error-action="manage_usage"]'],
    ["chat-error-not-eligible", "plan_not_eligible", "A plan other apps can't use offers an API key", "openai", '[data-error-action="use_api_key"]'],
    ["chat-error-no-credit", "out_of_credit", "A key account out of credit", "anthropic", "button"],
  ] as const).map(([id, kind, title, provider, action]): PreviewScenario => ({
    ...base(id, title, () => select(`.message-run-state ${action}`)),
    setup: async (bridge) => {
      await prepareFixture(bridge, "answer");
      if (kind === "out_of_credit") await bridge.providerConfigure({ provider: "anthropic", api_key: "preview-key" });
      const original = bridge.loupistSelect.bind(bridge);
      bridge.loupistSelect = async loupistId => {
        const workspace = await original(loupistId);
        const answer = workspace.threads[0].messages.find(item => item.id === "preview-answer");
        if (answer) Object.assign(answer, {
          status: "error", failure_kind: kind, evidence_refs: [], memory_update: undefined,
          // A busy provider said how long to wait; Rust passed the bounded hint on.
          ...(kind === "rate_limited" ? { retry_after_seconds: 45 } : {}),
          content: previewKo() ? "한울정밀의 영업이익률은 16.2%에서 14.8%로" : "Hanul Precision’s operating margin fell from 16.2% to",
          execution_model: provider === "anthropic"
            ? { profile_id: "anthropic/claude-sonnet-4-5", name: "Claude Sonnet 4.5", provider, model: "claude-sonnet-4-5", thinking_level: "medium", run_options: {} }
            : { profile_id: "model-test", name: "GPT-5.6 Luna", provider, model: "gpt-5.6-luna", thinking_level: "medium", run_options: {} },
        });
        return workspace;
      };
    },
  })),
  // W17.5: Rust retried a retired model once with the default model within the turn; the answer says which model replaced it.
  { ...base("chat-model-gone", "A retired model is replaced once and the answer says so", () => select(".message-model-note")), setup: async (bridge) => {
    await prepareFixture(bridge, "answer");
    const original = bridge.loupistSelect.bind(bridge);
    bridge.loupistSelect = async loupistId => {
      const workspace = await original(loupistId);
      const answer = workspace.threads[0].messages.find(item => item.id === "preview-answer");
      if (answer) Object.assign(answer, {
        replaced_model: "GPT-5.4",
        execution_model: { profile_id: "openai/gpt-5.6-luna", name: "GPT-5.6 Luna", provider: "openai", model: "gpt-5.6-luna", thinking_level: "medium", run_options: {} },
      });
      return workspace;
    };
  } },
  // W17.5: The host selected a new default model because the old one left the list.
  { ...base("chat-default-changed", "Chat names the model it now uses, once", () => select(".model-notice-line")), setup: async (bridge) => {
    await prepareFixture(bridge, "answer");
    bridge.setDefaultModelChange("loupist-quality", { id: "preview-notice", previous: { id: "old", name: "GPT-5.4", provider: "openai", model: "old" }, current: { id: "model-test", name: "GPT-5.6 Luna", provider: "openai", model: "gpt-5.6-luna" } });
  } },
  { ...base("chat-offline", "Offline: the thread says so and a sent message waits", () => select(".chat-offline-banner") && select(".chat-pending-card"), async (root) => {
    await submitPrompt(root, previewKo() ? "다시 연결되면 마진을 비교해 줘." : "Compare the margins once I'm back online.");
  }), setup: async (bridge) => {
    await prepareFixture(bridge, "answer");
    asSession(bridge);
    Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => false });
  } },
  { ...base("chat-steer-queued", "Guidance waits in the timeline while a follow-up is queued", () =>
    select('[data-steer-state="queued"] .steer-meta') && select('.chat-pending-card'), async (root) => {
    await submitPrompt(root);
    const composer = await until(() => root.querySelector<HTMLTextAreaElement>("textarea[data-chat-composer]"), "Composer did not appear");
    const type = (text: string) => {
      composer.focus();
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(composer, text);
      composer.dispatchEvent(new Event("input", { bubbles: true }));
    };
    await until(() => select(".message.assistant.streaming .message-content"), "The streamed answer did not appear");
    type(steerText());
    await click("[data-composer-steer]", root);
    await until(() => select('[data-steer-state="queued"]'), "The pending steer did not appear");
    type(previewKo() ? "다음에는 경쟁사와 비교해 줘." : "Then compare it with Morrow Components.");
    await click(".composer-queue-action", root);
    await until(() => select(".chat-pending-card"), "The follow-up did not queue");
  }), setup: async (bridge) => {
    await prepareFixture(bridge, "streaming");
    asSession(bridge);
    let observer: StreamObserver<ChatStreamEvent> | undefined;
    bridge.chatSend = async (request, onEvent) => {
      if (observer) throw { code: "conflict", message: "Fixture keeps the queued follow-up." };
      observer = onEvent;
      observer({ type: "started", run_id: request.run_id });
      observer({ type: "delta", run_id: request.run_id, text: preSteer() });
      return { run_id: request.run_id };
    };
    bridge.chatSteer = (request) => new Promise((resolve) => {
      const run_id = request.expected_run_id;
      const receipt = steerReceipt(request.client_id, run_id, request.prompt);
      window.addEventListener("preview:deliver-steer", () => {
        observer?.({ type: "instruction", run_id, receipt });
        observer?.({ type: "delta", run_id, text: "\n\n" + postSteer() });
        resolve(receipt);
      }, { once: true });
      window.addEventListener("preview:complete-steer", async () => {
        observer?.({
          type: "completed", run_id, message_id: steerAnswerId, created_at: receipt.created_at,
          final_text: preSteer() + "\n\n" + postSteer(), steering_offsets: { [steerMessageId]: byteOffset() },
          execution_model: executionModelLock(await bridge.modelCatalogGet(), "", "medium", {}),
          agent_harness: { schema: "loupist-harness/1", mode: "chat", skill_ids: [], capability_ids: [], digest: "a".repeat(64) },
          lens_receipts: [], tool_refusals: [], host_composed: false,
          performance: { totalMs: 500, setupMs: 100, generationMs: 400, sessionCache: "warm", inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 },
        });
      }, { once: true });
    });
  } },
  { ...base("chat-steer-ordered", "A saved instruction sits between the answer segments", () =>
    select('[data-answer-segment="prefix"] .message-content') && select('[data-steer-state="delivered"]') && select('[data-answer-segment="final"] .message-content'),
  async () => {
    const bubble = await until(() => select('[data-steer-state="delivered"]'), "The saved steer did not appear");
    if (hasLayout()) bubble.scrollIntoView({ block: "center" });
  }), setup: async (bridge) => {
    await prepareFixture(bridge, "answer");
    asSession(bridge);
    const read = bridge.loupistSelect.bind(bridge);
    bridge.loupistSelect = async (loupistId) => {
      const workspace = await read(loupistId);
      return { ...workspace, threads: workspace.threads.map((thread, index) => {
        if (index) return thread;
        const question = thread.messages.find((message) => message.role === "user")!;
        const receipt = steerReceipt("preview-client", "preview-run");
        const content = preSteer() + "\n\n" + postSteer();
        return {
          ...thread,
          messages: [
            question,
            { id: receipt.message_id, role: "user", content: receipt.prompt, created_at: receipt.created_at, status: "complete", steer: true, steering: receipt.steering },
            { id: steerAnswerId, role: "assistant", status: "complete", content, created_at: receipt.created_at },
          ],
          timeline: [
            { kind: "message", message_id: question.id },
            { kind: "answer", message_id: steerAnswerId, start_byte: 0, end_byte: byteOffset() },
            { kind: "message", message_id: steerMessageId },
            { kind: "answer", message_id: steerAnswerId, start_byte: byteOffset(), end_byte: new TextEncoder().encode(content).length },
          ],
        };
      }) };
    };
  } },
  // Back online: the banner goes and the message that waited is sent by itself.
  { ...base("chat-back-online", "Back online, the message that waited is sent without another press",
    () => !select(".chat-offline-banner") && !select(".chat-pending-card") ? select(".message.assistant[data-latest]") : null, async (root) => {
      await submitPrompt(root, previewKo() ? "다시 연결되면 마진을 비교해 줘." : "Compare the margins once I'm back online.");
      await until(() => select(".chat-pending-card"), "The message did not wait");
      Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => true });
      window.dispatchEvent(new Event("online"));
      // The queue hands the message over as soon as the connection is back; its reply may still be on its way.
      await until(() => !select(".chat-pending-card"), "The waiting message was not sent");
    }), setup: async (bridge) => {
    await prepareFixture(bridge, "answer");
    asSession(bridge);
    Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => false });
  } },
];
