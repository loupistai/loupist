import { MockLoupistBridge } from "./mockBridge";
import { mockModelSelection } from "./mock/models";

const loupistId = "loupist-quality";
const preference = {
  id: "pref-a", kind: "preference", text: "Lead with figures", sinceMs: 1, updatedMs: 2,
} as const;
const credentialMessage = "This looks like a credential, token or other secret, and Memory never keeps those.";
const invalidTextMessage = "text must be 1–300 characters without surrounding spaces";

it.each([
  ["a dummy credential assignment", "  API_KEY=fixture  ", credentialMessage],
  ["a quoted credential field", '{"client_secret": "fixture"}', credentialMessage],
  ["a prefixed key", "The key is sk-fixture", credentialMessage],
  ["an auth token", "Use Basic dXNlcjpmaXh0dXJl", credentialMessage],
  ["a URL with a secret query parameter", "https://example.test/data?key=fixture", credentialMessage],
  ["a URL with user information", "https://user:fixture@example.test", credentialMessage],
  ["a private key header", "-----BEGIN PRIVATE KEY-----", credentialMessage],
  ["an embedded NUL byte", "Answer\0in one line", invalidTextMessage],
])("rejects %s without editing a standing preference", async (_case, text, message) => {
  const bridge = new MockLoupistBridge();
  bridge.botMemory.set(loupistId, [preference]);

  await expect(bridge.botMemoryUpdate({ loupistId, id: preference.id, text })).rejects.toMatchObject({
    code: "invalid_request", message,
  });
  expect(await bridge.botMemoryList({ loupistId })).toEqual([preference]);
});

it("accepts ordinary preference text that mentions credentials", async () => {
  const bridge = new MockLoupistBridge();
  bridge.botMemory.set(loupistId, [preference]);

  await expect(bridge.botMemoryUpdate({ loupistId, id: preference.id, text: "  Report token usage in one line.  " }))
    .resolves.toMatchObject([{ ...preference, text: "Report token usage in one line.", updatedMs: expect.any(Number) }]);
});

it.each([
  ["OpenAI hits its plan limit", { notice: { kind: "plan_limit", at_ms: 3 } }, "anthropic", "openai"],
  ["Anthropic can answer while OpenAI needs reconnect", { state: "needs_reconnect" }, "anthropic", "anthropic"],
  ["only the reconnecting account has a research model", { state: "needs_reconnect" }, "groq", "openai"],
] as const)("resolves Auto for Schedule and Chat when %s", async (_case, status, other, expected) => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  await bridge.providerConfigure({ provider: other, api_key: "fixture" });
  bridge.setProviderStatus("openai", { connected_at_ms: 1, ...status });
  bridge.setProviderStatus(other, { connected_at_ms: 2 });
  const briefing = await bridge.installLegacyBriefing(loupistId);
  const { tasks } = await bridge.attentionList();
  const catalog = await bridge.modelCatalogGet();
  const thread = await bridge.chatCreate({ loupist_id: loupistId });
  const chatProvider = await new Promise<string>((resolve, reject) => {
    void bridge.chatSend({
      run_id: "test-auto", loupist_id: loupistId, thread_id: thread.id, prompt: "Compare revenue.",
      model_profile_id: "", thinking_level: "", run_options: {},
      use_memory: false, update_memory: false, attachments: [],
    }, event => {
      if (event.type === "completed") resolve(event.execution_model.provider);
      if (event.type === "error") reject(new Error(event.message));
    }).catch(reject);
  });
  expect({
    catalog: catalog.default_selection?.model?.provider,
    schedule: tasks.find(task => task.id === briefing.id)?.model_selection?.model?.provider,
    chat: chatProvider,
  }).toEqual({ catalog: expected, schedule: expected, chat: expected });

  // Refreshing OpenAI lists its models last. The account choice still follows connection history.
  await bridge.providerModels("openai");
  const afterRefresh = (await bridge.modelCatalogGet()).default_selection?.model;
  expect(afterRefresh?.provider).toBe(expected);
  if (expected === "openai") expect(afterRefresh?.model).toBe("gpt-5.6-sol");
});

it.each([
  ["unlisted reasoner", true, 20_000, "openai"],
  ["unlisted reasoner", true, 19_999, "groq"],
  ["gpt-5.6-sol", false, 8_000, "openai"],
  ["gpt-6.2-astra", true, 128_000, "groq"],
] as const)("resolves a reconnecting %s (reasoning %s, context %i) against healthy Groq", async (model, reasoning, context, expected) => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  await bridge.providerConfigure({ provider: "groq", api_key: "fixture" });
  bridge.setProviderStatus("openai", { state: "needs_reconnect" });
  const catalog = await bridge.modelCatalogGet();
  const openai = catalog.models.find(item => item.provider === "openai")!;
  Object.assign(openai, { id: `openai/${model}`, model, name: model, reasoning, context_window: context });
  expect(mockModelSelection(catalog).model?.provider).toBe(expected);
});
