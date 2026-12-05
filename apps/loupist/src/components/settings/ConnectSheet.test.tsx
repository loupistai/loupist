import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MockLoupistBridge } from "@/bridge/mockBridge";
import type { LoupistBridge, ModelCatalog } from "@/types";
import { ConnectSheet, type ConnectSheetTarget } from "./ConnectSheet";

async function open(target: ConnectSheetTarget, prepare?: (bridge: MockLoupistBridge) => Promise<void> | void) {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  await prepare?.(bridge);
  const catalog = await bridge.modelCatalogGet();
  const onConnected = vi.fn();
  const onClose = vi.fn();
  const onCatalogChange = vi.fn<(catalog: ModelCatalog) => void>();
  const user = userEvent.setup();
  render(<ConnectSheet target={target} catalog={catalog} bridge={bridge} onCatalogChange={onCatalogChange} onConnected={onConnected} onClose={onClose} />);
  const sheet = await screen.findByRole("dialog");
  return { bridge, user, sheet, onConnected, onClose, onCatalogChange };
}

it("warns that an OpenAI key replaces the ChatGPT sign-in and saves the key once", async () => {
  const { bridge, user, sheet, onConnected, onClose } = await open({ kind: "provider", provider: "openai", method: "api_key" });
  const configure = vi.spyOn(bridge, "providerConfigure");
  const consolePage = vi.spyOn(bridge, "providerOpenConsole");
  expect(within(sheet).getByText("This replaces your ChatGPT sign-in on this computer. You can switch back any time.")).toBeVisible();
  expect(within(sheet).getByText("Your key stays on this computer. Requests go straight to OpenAI.")).toBeVisible();
  await user.click(within(sheet).getByRole("button", { name: "Get a key from OpenAI" }));
  expect(consolePage).toHaveBeenCalledWith({ provider: "openai" });
  const field = within(sheet).getByLabelText("API key");
  expect(field).toHaveAttribute("type", "password");
  await user.click(within(sheet).getByRole("button", { name: "Show" }));
  expect(field).toHaveAttribute("type", "text");
  expect(within(sheet).getByRole("button", { name: "Connect" })).toBeDisabled();
  await user.type(field, "sk-fixture");
  await user.click(within(sheet).getByRole("button", { name: "Connect" }));
  await waitFor(() => expect(onConnected).toHaveBeenCalledWith("openai", "OpenAI"));
  expect(configure).toHaveBeenCalledExactlyOnceWith({ provider: "openai", api_key: "sk-fixture" });
  expect(onClose).toHaveBeenCalled();
});

it("does not show the replacement note for other key providers", async () => {
  const { sheet } = await open({ kind: "provider", provider: "google", method: "api_key" });
  expect(within(sheet).getByRole("heading", { name: "Google Gemini" })).toBeVisible();
  expect(within(sheet).queryByText(/replaces your ChatGPT sign-in/)).toBeNull();
});

it("explains a refused Upstage key", async () => {
  const { bridge, user, sheet, onConnected } = await open({ kind: "upstage" });
  vi.spyOn(bridge, "providerPresetSave").mockRejectedValue({ code: "key_rejected", message: "rejected" });
  await user.type(within(sheet).getByLabelText("API key"), "up-fixture");
  await user.click(within(sheet).getByRole("button", { name: "Connect" }));
  expect(await within(sheet).findByRole("alert")).toHaveTextContent("Upstage didn't accept this key. Check it and try again.");
  expect(onConnected).not.toHaveBeenCalled();
});

it("lists local models by engine, refuses too-short contexts and connects the chosen model", async () => {
  const { bridge, user, sheet, onConnected } = await open({ kind: "local" });
  const save = vi.spyOn(bridge, "providerCustomSave");
  const ollama = await within(sheet).findByRole("group", { name: "Ollama · 2 models" });
  const usable = within(ollama).getByRole("radio", { name: /qwen3:32b/ });
  const short = within(ollama).getByRole("radio", { name: /llama3\.2:3b/ });
  expect(usable).toBeChecked();
  expect(short).toBeDisabled();
  expect(within(ollama).getByText("Too short for research")).toBeVisible();
  expect(within(ollama).getByText("40,960-token context")).toBeVisible();
  expect(within(sheet).getByText("LM Studio isn't running")).toBeVisible();
  expect(within(sheet).getByText(/Research needs a model that can read at least 20,000 tokens/)).toBeVisible();
  await user.click(within(sheet).getByRole("button", { name: "Connect Ollama" }));
  await waitFor(() => expect(onConnected).toHaveBeenCalledWith(expect.stringMatching(/^custom-/), "Ollama"));
  expect(save).toHaveBeenCalledWith({ name: "Ollama", base_url: "http://localhost:11434/v1", api: "openai-completions", model_ids: ["qwen3:32b"] });
});

it("says when no model app is running and looks again", async () => {
  const { bridge, user, sheet } = await open({ kind: "local" }, bridge => {
    bridge.localDiscovery = { engines: bridge.localDiscovery.engines.map(engine => ({ ...engine, running: false, models: [] })) };
  });
  expect(await within(sheet).findByText("No model app is running. Open Ollama, LM Studio or llama.cpp, then look again.")).toBeVisible();
  expect(within(sheet).queryByRole("button", { name: /^Connect / })).toBeNull();
  const discover = vi.spyOn(bridge, "providerLocalDiscover");
  await user.click(within(sheet).getByRole("button", { name: "Look again" }));
  expect(discover).toHaveBeenCalledTimes(1);
});

it("adds a custom endpoint only after a successful Test or typed model IDs", async () => {
  const { bridge, user, sheet, onConnected } = await open({ kind: "custom" });
  const test = vi.spyOn(bridge, "providerCustomTest");
  const save = vi.spyOn(bridge, "providerCustomSave");
  const add = within(sheet).getByRole("button", { name: "Add" });
  await user.type(within(sheet).getByLabelText("Name"), "Office gateway");
  await user.type(within(sheet).getByLabelText("Server address"), "https://gateway.example/v1");
  await user.click(within(sheet).getByRole("radio", { name: "OpenAI Responses" }));
  expect(add).toBeDisabled();

  bridge.customTestResult = { outcome: "not_found", models: [] };
  await user.click(within(sheet).getByRole("button", { name: "Test connection" }));
  expect(await within(sheet).findByText("API path not found. Check the address and format.")).toBeVisible();
  expect(add).toBeDisabled();

  bridge.customTestResult = { outcome: "ok", models: ["alpha", "beta"] };
  await user.click(within(sheet).getByRole("button", { name: "Test connection" }));
  expect(await within(sheet).findByText("Connected. Found 2 models.")).toBeVisible();
  expect(test).toHaveBeenLastCalledWith({ base_url: "https://gateway.example/v1", api: "openai-responses", api_key: undefined });
  expect(within(sheet).getByRole("checkbox", { name: "alpha" })).toBeChecked();
  await user.click(within(sheet).getByRole("checkbox", { name: "beta" }));
  expect(add).toBeEnabled();
  // Changing the address needs a new Test.
  await user.type(within(sheet).getByLabelText("Server address"), "/");
  expect(add).toBeDisabled();
  await user.click(within(sheet).getByRole("button", { name: "Test connection" }));
  await within(sheet).findByText("Connected. Found 2 models.");
  await user.click(within(sheet).getByRole("checkbox", { name: "beta" }));
  await user.click(add);
  await waitFor(() => expect(onConnected).toHaveBeenCalledWith("custom-office-gateway", "Office gateway"));
  expect(save).toHaveBeenCalledWith({ provider: undefined, name: "Office gateway", base_url: "https://gateway.example/v1/", api: "openai-responses", api_key: undefined, model_ids: ["alpha"] });
});

it("scrolls the fields, not the window, to a Test result and the models it found", async () => {
  const { bridge, user, sheet } = await open({ kind: "custom" });
  bridge.customTestResult = { outcome: "ok", models: ["alpha", "beta"] };
  await user.type(within(sheet).getByLabelText("Server address"), "https://gateway.example/v1");
  // A short window: the fields column shows 300 px; the result and the models start below it.
  const scroller = sheet.querySelector<HTMLElement>(".connect-sheet-scroll")!;
  let scrollTop = 0;
  Object.defineProperty(scroller, "scrollTop", { configurable: true, get: () => scrollTop, set: (value: number) => { scrollTop = value; } });
  const rect = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 400, width: 400, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
  const layout = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this === scroller) return rect(0, 300);
    if (this.classList.contains("connect-test-result")) return rect(320, 344);
    if (this.classList.contains("connect-test-models")) return rect(352, 440);
    return rect(0, 0);
  });
  await user.click(within(sheet).getByRole("button", { name: "Test connection" }));
  expect(await within(sheet).findByText("Connected. Found 2 models.")).toBeInTheDocument();
  // Down to the last model, which still keeps the result line in view.
  expect(scrollTop).toBe(140);
  layout.mockRestore();
});

it("suggests /v1 only when the custom endpoint has no path", async () => {
  const { bridge, user, sheet } = await open({ kind: "custom" });
  bridge.customTestResult = { outcome: "not_found", models: [] };
  await user.type(within(sheet).getByLabelText("Server address"), "https://gateway.example");
  await user.click(within(sheet).getByRole("button", { name: "Test connection" }));
  expect(await within(sheet).findByText("The server answered, but not at this path. Try adding /v1.")).toBeVisible();
});

it("says a new address drops the saved key before an edit is saved", async () => {
  const edit = {
    id: "custom-office", name: "Office", base_url: "https://gateway.example/v1", api: "openai-completions" as const, model_ids: ["alpha"], credential_source: "saved" as const,
    status: { state: "connected" as const, credential_kind: "custom" as const, notice: null, last_limit_at_ms: null, connected_at_ms: null, used_by: { schedules: 0, chat_default: false, world_models: 0 } },
  };
  const { user, sheet } = await open({ kind: "custom", edit });
  const address = within(sheet).getByLabelText("Server address");
  const key = within(sheet).getByLabelText("API key (optional)");
  expect(key).toHaveAccessibleDescription("Leave blank to keep the saved key.");
  await user.clear(address);
  await user.type(address, "https://other.example/v1");
  expect(key).toHaveAccessibleDescription("A new address removes the saved key. Enter it again if this server needs one.");
  // The same address, written with a trailing slash, keeps the key.
  await user.clear(address);
  await user.type(address, "https://gateway.example/v1/");
  expect(key).toHaveAccessibleDescription("Leave blank to keep the saved key.");
});

it("accepts typed model IDs without a Test", async () => {
  const { user, sheet } = await open({ kind: "custom" });
  await user.type(within(sheet).getByLabelText("Name"), "Lab");
  await user.type(within(sheet).getByLabelText("Server address"), "http://localhost:8000/v1");
  await user.click(within(sheet).getByRole("button", { name: "Enter model IDs instead" }));
  expect(within(sheet).getByRole("button", { name: "Add" })).toBeDisabled();
  await user.type(within(sheet).getByLabelText("Model IDs"), "qwen2.5:7b");
  expect(within(sheet).getByRole("button", { name: "Add" })).toBeEnabled();
});

it("groups the picker like onboarding and keeps the rest of Pi's providers collapsed", async () => {
  const { user, sheet } = await open({ kind: "picker" });
  expect(within(sheet).getByRole("heading", { name: "Add an AI account" })).toBeVisible();
  const chatgpt = within(sheet).getByRole("button", { name: /Continue with ChatGPT/ });
  // ChatGPT is signed in, so its row shows its state instead of "Recommended".
  expect(chatgpt).toHaveTextContent("Connected");
  expect(chatgpt).not.toHaveTextContent("Recommended");
  const more = within(sheet).getByText("Other AI accounts (2)").closest("details")!;
  expect(more).not.toHaveAttribute("open");
  await user.click(within(sheet).getByRole("button", { name: "Google Gemini" }));
  expect(within(sheet).getByRole("heading", { name: "Google Gemini" })).toBeVisible();
  await user.click(within(sheet).getByRole("button", { name: "All ways" }));
  expect(within(sheet).getByRole("heading", { name: "Add an AI account" })).toBeVisible();
});

it("offers Claude only as an Anthropic API key, with no sign-in row", async () => {
  const { bridge, user, sheet } = await open({ kind: "picker" });
  const connect = vi.spyOn(bridge, "providerConnect");
  expect(within(sheet).queryByRole("button", { name: /Sign in with Claude/ })).toBeNull();
  await user.click(within(sheet).getByRole("button", { name: "Anthropic" }));
  expect(within(sheet).getByRole("heading", { name: "Anthropic" })).toBeVisible();
  expect(within(sheet).getByLabelText(/API key/)).toBeVisible();
  expect(connect).not.toHaveBeenCalled();
});

it("keeps subscription terms available by keyboard before connecting or billing an account", async () => {
  const { bridge, user, sheet } = await open({ kind: "picker" });
  const openExternal = vi.spyOn(bridge, "openExternalUrl").mockResolvedValue(undefined);
  const connect = vi.spyOn(bridge, "providerConnect");
  const help = within(sheet).getByRole("button", { name: "Using a Claude or Google subscription" });
  help.focus();
  await user.keyboard("{Enter}");
  const terms = within(sheet).getByRole("link", { name: "Claude Code account terms and usage limits" });
  expect(terms).toBeVisible();
  terms.focus();
  await user.keyboard("{Enter}");
  expect(openExternal).toHaveBeenCalledWith("https://code.claude.com/docs/en/legal-and-compliance");
  expect(terms).toBeVisible();
  expect(connect).not.toHaveBeenCalled();
});

it("checks for native client files without treating installation as a connected plan", async () => {
  const { bridge, user, sheet, onConnected } = await open({ kind: "picker" });
  const discover = vi.spyOn(bridge, "providerRuntimeFiles").mockResolvedValueOnce(["agy"]).mockRejectedValueOnce(new Error("unavailable"));
  await user.click(within(sheet).getByRole("button", { name: "Using a Claude or Google subscription" }));
  const check = within(sheet).getByRole("button", { name: "Check standard install locations" });
  expect(discover).not.toHaveBeenCalled();
  await user.click(check);
  expect(await within(sheet).findByText(/Claude Code was not found.*Found the Antigravity executable/)).toBeVisible();
  const probe = vi.spyOn(bridge, "providerCheckClient").mockResolvedValue("verified_version");
  await user.click(within(sheet).getByRole("button", { name: "Check Google Antigravity client" }));
  expect(probe).toHaveBeenCalledWith({ client: "agy" });
  expect(await within(sheet).findByText(/This file matches the official version/)).toBeVisible();
  expect(onConnected).not.toHaveBeenCalled();
  await user.click(check);
  expect(await within(sheet).findByRole("alert")).toHaveTextContent("Could not check the install locations.");
});

it("ships Google help and both API-key entries even when both subscription clients are installed", async () => {
  vi.stubEnv("DEV", false);
  try {
    const { bridge, user, sheet } = await open({ kind: "picker" });
    vi.spyOn(bridge, "providerRuntimeFiles").mockResolvedValue(["claude", "agy"]);
    await user.click(within(sheet).getByRole("button", { name: "Using a Google subscription" }));
    await user.click(within(sheet).getByRole("button", { name: "Check standard install locations" }));
    expect(await within(sheet).findByRole("button", { name: "Check Google Antigravity client" })).toBeVisible();
    vi.spyOn(bridge, "providerCheckClient").mockResolvedValue("verified_offline_protocol");
    await user.click(within(sheet).getByRole("button", { name: "Check Google Antigravity client" }));
    expect(await within(sheet).findByText(/disposable profile and requested sign-in/)).toBeVisible();
    expect(sheet).not.toHaveTextContent(/claude code|claude subscription/i);
    expect(within(sheet).getByRole("button", { name: "Google Gemini" })).toBeVisible();
    await user.click(within(sheet).getByRole("button", { name: "Anthropic" }));
    expect(within(sheet).getByLabelText(/API key/)).toBeVisible();
  } finally {
    vi.unstubAllEnvs();
  }
});

it("links the official Google session through its own provider without requesting an API key", async () => {
  const { bridge, user, sheet, onConnected } = await open({ kind: "picker" });
  vi.spyOn(bridge, "providerRuntimeFiles").mockResolvedValue(["agy"]);
  const connect = vi.spyOn(bridge, "providerConnect").mockResolvedValue(await bridge.modelCatalogGet());
  const key = vi.spyOn(bridge, "providerConfigure");
  await user.click(within(sheet).getByRole("button", {name: /Using a .*Google subscription/}));
  await user.click(within(sheet).getByRole("button", {name: "Check standard install locations"}));
  await user.click(await within(sheet).findByRole("button", {name: "Use my Google subscription"}));
  expect(connect).toHaveBeenCalledWith("google-antigravity", expect.any(Function),expect.stringMatching(/^[0-9a-f-]{36}$/));
  expect(key).not.toHaveBeenCalled();
  expect(onConnected).toHaveBeenCalledWith("google-antigravity","Google Antigravity");
});

it("routes the masked Google approval, browser reopen and cancellation to one Connect attempt", async () => {
  const { bridge, user, sheet, onConnected } = await open({ kind: "picker" });
  const api: LoupistBridge = bridge;
  vi.spyOn(bridge, "providerRuntimeFiles").mockResolvedValue(["agy"]);
  const connect = vi.spyOn(api, "providerConnect").mockImplementation(async (_provider, observe) => {
    observe({ type: "opening_browser", opened: true, url: null, message: "Synthetic approval" });
    observe({ type: "manual_entry" });
    return new Promise<ModelCatalog>(() => {});
  });
  const reopen = vi.spyOn(api, "providerConnectOpenBrowser").mockResolvedValue();
  const submit = vi.spyOn(api, "providerConnectSubmitCode").mockResolvedValue();
  const cancel = vi.spyOn(api, "providerConnectCancel").mockResolvedValue();
  await user.click(within(sheet).getByRole("button", { name: /Using a .*Google subscription/ }));
  await user.click(within(sheet).getByRole("button", { name: "Check standard install locations" }));
  await user.click(await within(sheet).findByRole("button", { name: "Use my Google subscription" }));
  const attemptId = connect.mock.calls[0]?.[2];
  expect(attemptId).toMatch(/^[0-9a-f-]{36}$/);
  const code = await within(sheet).findByLabelText(/Enter the one-time code/);
  expect(code).toHaveAttribute("type", "password");
  await user.click(within(sheet).getByRole("button", { name: "Open the sign-in page again" }));
  await user.type(code, "fixture-code");
  await user.click(within(sheet).getByRole("button", { name: "Continue" }));
  await user.click(within(sheet).getByRole("button", { name: "Cancel" }));
  expect(reopen).toHaveBeenCalledExactlyOnceWith(attemptId);
  expect(submit).toHaveBeenCalledExactlyOnceWith({ value: "fixture-code" }, attemptId);
  expect(cancel).toHaveBeenCalledExactlyOnceWith(attemptId);
  expect(onConnected).not.toHaveBeenCalled();
});
