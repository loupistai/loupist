import assert from "node:assert/strict";
import { openMainTab } from "../native-shell.mjs";

export const CHAT_MODEL_PROFILE = "openai/e2e-native-chat";

export const scriptedChatEnv = {
  LOUPIST_E2E_KNOWLEDGE_SEED: "1",
  LOUPIST_E2E_NATIVE_CHAT: "1",
};

export const skipWithoutScriptedChat = () => process.platform === "darwin" && process.arch === "arm64"
  ? "" : "the scripted Chat model needs macOS Apple Silicon";

export async function setupScriptedChat({ browser, host, waitForHost }) {
  await openMainTab(browser, "chat");
  const [loupist] = await browser.execute(() => window.__TAURI_INTERNALS__.invoke("loupist_list"));
  const scope = { kind: "project", loupistId: loupist.id };
  const config = await host("config_read", { scope });
  const configured = await host("config_update", {
    scope, expectedRevision: config.revision,
    set: { chat: { model_profile_id: CHAT_MODEL_PROFILE }, skills: { "deep-research": { enabled: true } } },
  });
  assert.equal(configured.modelSelection?.model?.id, CHAT_MODEL_PROFILE, "Chat must use the offline fixture");
  await refreshConfig(browser);
  await waitForHost(() => browser.execute(() => document.querySelector('#main-panel-chat [data-testid="composer-model-menu"]')?.getAttribute("aria-label")),
    (label) => label?.startsWith("Fixture chat model"), { message: "Chat did not select its fixture model" });
  return loupist.id;
}

export async function refreshConfig(browser) {
  await browser.execute(() => {
    window.dispatchEvent(new CustomEvent("loupist-configuration-changed"));
    window.dispatchEvent(new Event("focus"));
  });
}

export async function readThreads(browser, loupistId) {
  const workspace = await browser.execute((id) => window.__TAURI_INTERNALS__.invoke("loupist_select", { loupist_id: id }), loupistId);
  return workspace.threads;
}
