import { useState } from "react";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "@/i18n";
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
  function Fixture() {
    const [current, setCurrent] = useState(catalog);
    return <ConnectSheet target={target} catalog={current} bridge={bridge} onCatalogChange={next => {
      setCurrent(next);
      onCatalogChange(next);
    }} onConnected={onConnected} onClose={onClose} />;
  }
  render(<Fixture />);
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
  expect(await within(sheet).findByText("Opened in browser")).toBeVisible();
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
  const help = within(sheet).getByText("Claude Code developer info").closest("summary")!;
  await user.click(help);
  const terms = within(sheet).getByRole("link", { name: "Claude Code account terms and usage limits" });
  expect(terms).toBeVisible();
  terms.focus();
  await user.keyboard("{Enter}");
  expect(openExternal).toHaveBeenCalledWith("https://code.claude.com/docs/en/legal-and-compliance");
  expect(await within(sheet).findByText("Opened in browser")).toBeVisible();
  expect(terms).toBeVisible();
  expect(connect).not.toHaveBeenCalled();
});

const googleLabel = "Continue with Google Antigravity";

function googleRow(sheet: HTMLElement, label = googleLabel) {
  return within(sheet).getByRole("button", { name: text => text.startsWith(label) });
}

const connectedGoogleCatalog = (catalog: ModelCatalog): ModelCatalog => ({
  ...catalog,
  models: [...catalog.models, {
    ...catalog.models[0]!,
    id: "google-antigravity/gemini-fixture",
    provider: "google-antigravity",
    name: "Gemini fixture",
    credential_source: "saved",
  }],
});

it.each([
  { locale: "en", connected: false, group: "Sign in", label: googleLabel, state: "Connected", note: "Connect your personal Google subscription for Chat, research, schedules, and World building (requires the official Antigravity client)." },
  { locale: "en", connected: true, group: "Sign in", label: googleLabel, state: "Connected", note: "Connect your personal Google subscription for Chat, research, schedules, and World building (requires the official Antigravity client)." },
  { locale: "ko", connected: false, group: "로그인", label: "Google Antigravity로 계속하기", state: "연결됨", note: "개인 Google 구독으로 채팅, 리서치, 예약 작업 및 월드 구성을 연결합니다(공식 Antigravity 클라이언트 필요)." },
  { locale: "ko", connected: true, group: "로그인", label: "Google Antigravity로 계속하기", state: "연결됨", note: "개인 Google 구독으로 채팅, 리서치, 예약 작업 및 월드 구성을 연결합니다(공식 Antigravity 클라이언트 필요)." },
])("shows a Google sign-in row in $locale with connected=$connected", async ({ locale, connected, group, label, state, note }) => {
  await i18n.changeLanguage(locale);
  try {
    const { sheet } = await open({ kind: "picker" }, async bridge => {
      if (connected) vi.spyOn(bridge, "modelCatalogGet").mockResolvedValue(connectedGoogleCatalog(await bridge.modelCatalogGet()));
    });
    const signIn = within(sheet).getByRole("group", { name: group });
    const row = googleRow(signIn, label);
    expect(row).toHaveAttribute("data-connect-row", "sign-in-google-antigravity");
    expect(within(row).getByText(note)).toBeVisible();
    if (connected) expect(within(row).getByText(state)).toBeVisible();
    else expect(within(row).queryByText(state)).toBeNull();
    expect(within(signIn).getAllByRole("button").slice(0, 3).map(item => item.dataset.connectRow))
      .toEqual(["sign-in-openai", "sign-in-xai", "sign-in-google-antigravity"]);
  } finally {
    await act(() => i18n.changeLanguage("en"));
  }
});

it("checks installation only on entry and guides the user through installing and retrying", async () => {
  let finishCheck!: (files: string[]) => void;
  const { bridge, user, sheet } = await open({ kind: "picker" }, api => {
    vi.spyOn(api, "providerRuntimeFiles")
      .mockReturnValueOnce(new Promise(resolve => { finishCheck = resolve; }))
      .mockResolvedValueOnce(["agy"]);
  });
  const discover = bridge.providerRuntimeFiles;
  const probe = vi.spyOn(bridge, "providerCheckClient");
  const connect = vi.spyOn(bridge, "providerConnect");
  const installUrl = "https://antigravity.google/docs/install/?tab=cli";
  const browser = vi.spyOn(bridge, "openExternalUrl").mockRejectedValueOnce(new Error("unavailable")).mockResolvedValue(undefined);

  expect(discover).not.toHaveBeenCalled();
  const row = googleRow(sheet);
  row.focus();
  await user.keyboard("{Enter}");
  expect(discover).toHaveBeenCalledOnce();
  expect(within(sheet).getByRole("heading", { name: "Google Antigravity" })).toHaveFocus();
  expect(within(sheet).getByRole("status")).toHaveTextContent("Looking for the Antigravity CLI");
  await act(async () => finishCheck([]));
  expect(within(sheet).queryByRole("button", { name: googleLabel })).toBeNull();
  const install = within(sheet).getByRole("link", { name: "Antigravity CLI installation guide" });
  expect(install).toHaveAttribute("href", installUrl);
  await user.click(install);
  expect(await within(sheet).findByRole("alert")).toHaveTextContent(installUrl);
  expect(within(sheet).queryByText("Opened in browser")).toBeNull();
  await user.click(install);
  expect(browser).toHaveBeenLastCalledWith(installUrl);
  expect(await within(sheet).findByText("Opened in browser")).toBeVisible();
  expect(within(sheet).queryByRole("alert")).toBeNull();

  await user.click(within(sheet).getByRole("button", { name: "Check again" }));
  expect(await within(sheet).findByRole("button", { name: googleLabel })).toBeEnabled();
  expect(discover).toHaveBeenCalledTimes(2);
  expect(connect).not.toHaveBeenCalled();
  expect(probe).not.toHaveBeenCalled();
  await user.click(within(sheet).getByRole("button", { name: "All ways" }));
  expect(googleRow(sheet)).toHaveFocus();
});

it("alerts on install-check failure and keeps advanced diagnostics opt-in", async () => {
  const { bridge, user, sheet } = await open({ kind: "picker" });
  vi.spyOn(bridge, "providerRuntimeFiles").mockRejectedValueOnce(new Error("unavailable")).mockResolvedValueOnce(["agy"]);
  const probe = vi.spyOn(bridge, "providerCheckClient").mockRejectedValueOnce(new Error("unavailable")).mockResolvedValueOnce("verified_offline_protocol");
  await user.click(googleRow(sheet));
  expect(await within(sheet).findByRole("alert")).toHaveTextContent("Could not check the install locations.");
  await user.click(within(sheet).getByRole("button", { name: "Check again" }));
  const diagnostics = await within(sheet).findByText("Client diagnostics and FAQ");
  expect(diagnostics.closest("details")).not.toHaveAttribute("open");
  expect(probe).not.toHaveBeenCalled();
  await user.click(diagnostics);
  const check = within(sheet).getByRole("button", { name: "Check official client protocol" });
  await user.click(check);
  expect(probe).toHaveBeenCalledWith({ client: "agy" });
  expect(await within(sheet).findByRole("alert")).toHaveTextContent("The installed file could not be verified.");
  await user.click(check);
  expect(await within(sheet).findByText(/disposable profile and requested sign-in/)).toBeVisible();
});

it("keeps Google and Anthropic API-key entries in release builds", async () => {
  vi.stubEnv("DEV", false);
  try {
    const { user, sheet } = await open({ kind: "picker" });
    expect(googleRow(sheet)).toBeVisible();
    expect(sheet).not.toHaveTextContent(/claude code|claude subscription/i);
    expect(within(sheet).getByRole("button", { name: "Google Gemini" })).toBeVisible();
    await user.click(within(sheet).getByRole("button", { name: "Anthropic" }));
    expect(within(sheet).getByLabelText(/API key/)).toBeVisible();
  } finally {
    vi.unstubAllEnvs();
  }
});

it("disconnects a connected Google account and shows a retryable failure if disconnect fails", async () => {
  const { bridge, user, sheet, onCatalogChange } = await open({ kind: "picker" }, async api => {
    const catalog = await api.modelCatalogGet();
    vi.spyOn(api, "modelCatalogGet").mockResolvedValue(connectedGoogleCatalog(catalog));
    vi.spyOn(api, "providerDisconnect").mockRejectedValueOnce(new Error("unavailable")).mockResolvedValueOnce(catalog);
  });
  vi.spyOn(bridge, "providerRuntimeFiles").mockResolvedValue(["agy"]);
  await user.click(googleRow(sheet));
  expect(within(sheet).getByText("Connected")).toBeVisible();
  expect(within(sheet).getByText(/Connected for Chat, research, World building, workspace tools, and schedules/)).toBeVisible();
  expect(await within(sheet).findByRole("button", { name: "Reconnect or switch account" })).toBeEnabled();
  const disconnect = within(sheet).getByRole("button", { name: "Disconnect" });
  await user.click(disconnect);
  expect(await within(sheet).findByRole("alert")).toHaveTextContent("Could not disconnect Google Antigravity.");
  await user.click(disconnect);
  expect(bridge.providerDisconnect).toHaveBeenCalledWith("google-antigravity");
  expect(onCatalogChange).toHaveBeenCalledOnce();
  expect(within(sheet).queryByText("Connected")).toBeNull();
  expect(within(sheet).getByRole("button", { name: googleLabel })).toBeEnabled();
});

it("keeps the Google sign-in control directly under its description", async () => {
  const { bridge, user, sheet } = await open({ kind: "picker" });
  vi.spyOn(bridge, "providerRuntimeFiles").mockResolvedValue(["agy"]);
  await user.click(googleRow(sheet));
  const signIn = await within(sheet).findByRole("button", { name: googleLabel });
  const body = sheet.querySelector<HTMLElement>(".dialog-body")!;
  const section = signIn.closest<HTMLElement>(".connect-sheet-section")!;
  const instructions = within(section).getByText(/Sign in with your personal Google account through the official Antigravity CLI/);
  // Nothing sits between the copy and the control, and the sheet rows stay content-sized
  // so WKWebView cannot stretch the copy and push the control below the fold.
  expect(instructions.nextElementSibling).toContainElement(signIn);
  expect(section.querySelector(".connect-sheet-scroll")).toBeNull();
  expect(getComputedStyle(body).alignContent).toBe("start");
  expect(getComputedStyle(body).gridAutoRows).toBe("max-content");
  expect(getComputedStyle(section).alignContent).toBe("start");
  expect(getComputedStyle(section).gridAutoRows).toBe("max-content");
  expect(signIn.closest("[data-connect-sheet]")).toBe(sheet);
  await user.click(within(sheet).getByRole("button", { name: "All ways" }));
  await user.click(within(sheet).getByRole("button", { name: "Anthropic" }));
  expect(getComputedStyle(sheet.querySelector(".dialog-body")!).display).toBe("flex");
});

it("links the official Google session through its own provider without requesting an API key", async () => {
  const { bridge, user, sheet, onConnected } = await open({ kind: "picker" });
  vi.spyOn(bridge, "providerRuntimeFiles").mockResolvedValue(["agy"]);
  const connect = vi.spyOn(bridge, "providerConnect").mockResolvedValue(await bridge.modelCatalogGet());
  const key = vi.spyOn(bridge, "providerConfigure");
  await user.click(googleRow(sheet));
  await user.click(await within(sheet).findByRole("button", { name: googleLabel }));
  expect(connect).toHaveBeenCalledWith("google-antigravity", expect.any(Function),expect.stringMatching(/^[0-9a-f-]{36}$/));
  expect(key).not.toHaveBeenCalled();
  expect(onConnected).toHaveBeenCalledWith("google-antigravity","Google Antigravity");
});

it("routes the masked Google approval, browser reopen and cancellation to one Connect attempt", async () => {
  const { bridge, user, sheet, onConnected } = await open({ kind: "picker" }, async api => {
    vi.spyOn(api, "modelCatalogGet").mockResolvedValue(connectedGoogleCatalog(await api.modelCatalogGet()));
  });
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
  await user.click(googleRow(sheet));
  await user.click(await within(sheet).findByRole("button", { name: "Reconnect or switch account" }));
  expect(connect).toHaveBeenCalledWith("google-antigravity", expect.any(Function), expect.any(String));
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

it.each([
  {
    locale: "en" as const,
    row: googleLabel,
    expected: "Could not verify the installed Antigravity CLI signature or version. Reinstall the official Antigravity CLI from Google and try again.",
    generic: "Could not connect your account.",
  },
  {
    locale: "ko" as const,
    row: "Google Antigravity로 계속하기",
    expected: "설치된 Antigravity CLI의 서명 또는 버전을 확인할 수 없습니다. Google의 공식 Antigravity CLI를 다시 설치한 뒤 시도하십시오.",
    generic: "계정을 연결하지 못했습니다.",
  },
])("shows the actionable client-verification error in $locale when Google client verification fails", async ({ locale, row, expected, generic }) => {
  await i18n.changeLanguage(locale);
  try {
    const { bridge, user, sheet, onConnected } = await open({ kind: "picker" });
    vi.spyOn(bridge, "providerRuntimeFiles").mockResolvedValue(["agy"]);
    vi.spyOn(bridge, "providerConnect").mockRejectedValue({
      code: "provider_connect_failed",
      message: "unsupported_client",
    });
    await user.click(googleRow(sheet, row));
    await user.click(await within(sheet).findByRole("button", { name: row }));
    const alert = await within(sheet).findByRole("alert");
    expect(alert).toHaveTextContent(expected);
    expect(alert).not.toHaveTextContent(generic);
    expect(alert).toHaveAttribute("data-reason", "unsupported_client");
    expect(within(alert).getByRole("button", { name: i18n.t("wizard.retry", { ns: "onboarding" }) })).toBeEnabled();
    expect(onConnected).not.toHaveBeenCalled();
  } finally {
    await act(() => i18n.changeLanguage("en"));
  }
});
