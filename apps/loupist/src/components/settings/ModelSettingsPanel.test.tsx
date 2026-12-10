import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import type { ModelCatalog, ModelProviderOption, ProviderStatusView } from "../../types";
import { ModelSettingsPanel } from "./ModelSettingsPanel";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { mockUsageSummary } from "../../bridge/mock/usage";

const status = (overrides: Partial<ProviderStatusView> = {}): ProviderStatusView => ({
  state: "connected", credential_kind: "plan", notice: null, last_limit_at_ms: null, connected_at_ms: Date.UTC(2026, 9, 31),
  used_by: { schedules: 0, chat_default: false, world_models: 0 }, ...overrides,
});
const provider = (id: string, overrides: Partial<ModelProviderOption>): ModelProviderOption => ({
  id, label: id, credential_label: "", description: "", api_key: true, oauth: null, credential_source: "saved", recommended: false,
  group: "more", console_url: null, sign_in_flow: null, billing_note: null, supports_isolated_inference: true, status: status({ credential_kind: "api_key" }), ...overrides,
});

const catalog: ModelCatalog = {
  providers: [
    provider("openai", { label: "ChatGPT", oauth: { label: "Continue with ChatGPT" }, recommended: true, group: "sign_in", sign_in_flow: "browser", billing_note: "chatgpt_plan", status: status() }),
    provider("xai", { label: "xAI", oauth: { label: "Continue with SuperGrok" }, group: "sign_in", sign_in_flow: "device", console_url: "https://console.x.ai" }),
  ],
  models: [{ id: "openai/model", provider: "openai", model: "model", name: "OpenAI model", input: ["text"], reasoning: false, context_window: 1000, max_tokens: 100, thinking_levels: ["none"], thinking_level_map: { none: null }, run_controls: [], credential_source: "saved" }],
  custom_providers: [],
  hidden_model_profile_ids: [],
  model_notice: null,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

function panelProps(): ComponentProps<typeof ModelSettingsPanel> {
  return {
    catalog, loadError: null,
    bridge: {
      providerDisconnect: vi.fn(),
      providerConnect: vi.fn().mockResolvedValue(catalog), providerConnectCancel: vi.fn().mockResolvedValue(undefined),
      providerConnectOpenBrowser: vi.fn().mockResolvedValue(undefined), providerConnectSubmitCode: vi.fn().mockResolvedValue(undefined),
      providerConfigure: vi.fn().mockResolvedValue(catalog), providerCustomSave: vi.fn().mockResolvedValue(catalog),
      providerPresetSave: vi.fn().mockResolvedValue(catalog), providerLocalDiscover: vi.fn().mockResolvedValue({ engines: [] }),
      providerCustomTest: vi.fn().mockResolvedValue({ outcome: "ok", models: [] }), providerOpenConsole: vi.fn().mockResolvedValue(undefined),
      providerRuntimeFiles: vi.fn().mockResolvedValue([]),
      providerCheckClient: vi.fn().mockResolvedValue("missing"),
      openExternalUrl: vi.fn().mockResolvedValue(undefined),
      providerOpenUsage: vi.fn().mockResolvedValue(undefined),
      usageSummary: vi.fn(async request => mockUsageSummary(request)),
    },
    onLoadModels: vi.fn().mockResolvedValue(catalog),
    onUpdateModelVisibility: vi.fn().mockResolvedValue(catalog), onDisconnect: vi.fn().mockResolvedValue(catalog),
    onRemoveCustomProvider: vi.fn().mockResolvedValue(catalog), onCatalogChange: vi.fn(),
  };
}

it("reads one weekly summary and links the card's total to Usage", async () => {
  const props = panelProps();
  const open = vi.fn(async () => {});
  render(<ModelSettingsPanel {...props} onOpenUsageSettings={open} />);
  const card = screen.getByRole("article", { name: "ChatGPT" });
  const link = await within(card).findByRole("button", { name: "Last 7 days in Loupist: 5 requests · 8,700 tokens" });
  await userEvent.click(link);
  expect(open).toHaveBeenCalledOnce();
  expect(props.bridge.usageSummary).toHaveBeenCalledTimes(1);
});

it("keeps a discovery failure with its provider and permits retry without locking another provider", async () => {
  const user = userEvent.setup();
  const retry = deferred<ModelCatalog>();
  const props = panelProps();
  props.onLoadModels = vi.fn().mockRejectedValueOnce(new Error("xAI discovery timed out.")).mockReturnValueOnce(retry.promise);
  render(<ModelSettingsPanel {...props} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not load xAI models");
  expect(screen.getByRole("button", { name: "More actions for ChatGPT" })).toBeEnabled();
  await user.click(screen.getByRole("button", { name: "Reload models for xAI" }));
  expect(props.onLoadModels).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("alert")).toBeNull();
  await act(async () => retry.resolve(catalog));
});

it("hides a model from the Chat menu", async () => {
  const user = userEvent.setup();
  const props = panelProps();
  render(<ModelSettingsPanel {...props} />);
  const card = screen.getByRole("article", { name: "ChatGPT" });
  await user.click(within(card).getByRole("button", { name: /Models \(1\)/u }));
  await user.click(within(card).getByRole("switch", { name: "Show OpenAI model in menu" }));
  expect(props.onUpdateModelVisibility).toHaveBeenCalledExactlyOnceWith({ model_profile_id: "openai/model", visible_in_chat: false });
});

it("adds a provider through the shared connect sheet and reports the connection", async () => {
  const user = userEvent.setup();
  const props = panelProps();
  render(<ModelSettingsPanel {...props} />);
  await user.click(screen.getByRole("button", { name: "Add an AI account" }));
  const dialog = await screen.findByRole("dialog", { name: "Add an AI account" });
  // The picker lists the same ways as onboarding; no logos or monograms.
  expect(dialog.querySelector(".settings-provider-monogram")).toBeNull();
  await user.click(within(dialog).getByRole("button", { name: /^xAI/u }));
  await user.type(within(dialog).getByLabelText("API key"), "new-key");
  await user.click(within(dialog).getByRole("button", { name: "Connect" }));
  expect(props.bridge.providerConfigure).toHaveBeenCalledExactlyOnceWith({ provider: "xai", api_key: "new-key" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(props.onCatalogChange).toHaveBeenCalledWith(catalog);
  expect(screen.getByText("xAI is connected.")).toBeInTheDocument();
});

it("returns focus to Add an AI account when Escape closes the Google Antigravity sheet", async () => {
  const user = userEvent.setup();
  render(<ModelSettingsPanel {...panelProps()} />);
  const opener = screen.getByRole("button", { name: "Add an AI account" });
  opener.focus();
  await user.keyboard("{Enter}");
  const picker = await screen.findByRole("dialog", { name: "Add an AI account" });
  within(picker).getByRole("button", { name: /^Continue with Google Antigravity/u }).focus();
  await user.keyboard("{Enter}");
  expect(await screen.findByRole("dialog", { name: "Google Antigravity" })).toBeVisible();

  await user.keyboard("{Escape}");
  await waitFor(() => expect(opener).toHaveFocus());
});

it("opens the sheet another surface asked for once, and dismisses a disconnected account without a confirmation", async () => {
  const user = userEvent.setup();
  const props = panelProps();
  props.catalog = { ...catalog, providers: [catalog.providers[0], provider("anthropic", { label: "Anthropic", credential_source: "missing", oauth: null, sign_in_flow: null, status: status({ state: "disconnected", credential_kind: "none", used_by: { schedules: 1, chat_default: false, world_models: 0 } }) })] };
  const consumed = vi.fn();
  render(<ModelSettingsPanel {...props} connectTarget={{ kind: "provider", provider: "openai", method: "api_key" }} onConnectTargetConsumed={consumed} />);
  const sheet = await screen.findByRole("dialog", { name: "OpenAI" });
  expect(consumed).toHaveBeenCalledTimes(1);
  // An API key replaces the ChatGPT sign-in in the one OpenAI slot.
  expect(within(sheet).getByText(/This replaces your ChatGPT sign-in on this computer/u)).toBeInTheDocument();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const disconnected = screen.getByRole("article", { name: "Anthropic" });
  expect(disconnected).toHaveTextContent("1 schedule still uses this account.");
  await user.click(within(disconnected).getByRole("button", { name: "Remove" }));
  expect(props.onDisconnect).toHaveBeenCalledWith("anthropic");
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("edits and removes a custom endpoint from its card", async () => {
  const user = userEvent.setup();
  const custom = { id: "custom-my-ollama", name: "My Ollama", base_url: "http://localhost:11434/v1", api: "openai-completions" as const, model_ids: ["qwen2.5:7b"], credential_source: "saved" as const, status: status({ credential_kind: "local" }) };
  const props = panelProps();
  props.catalog = { ...catalog, custom_providers: [custom] };
  render(<ModelSettingsPanel {...props} />);
  const card = screen.getByRole("article", { name: "My Ollama" });
  expect(card).toHaveTextContent("Running on this computer · localhost:11434");
  await user.click(within(card).getByRole("button", { name: "More actions for My Ollama" }));
  await user.click(await screen.findByRole("menuitem", { name: "Reconnect…" }));
  expect(await screen.findByRole("dialog", { name: "Edit custom endpoint" })).toBeInTheDocument();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await user.click(within(card).getByRole("button", { name: "More actions for My Ollama" }));
  await user.click(await screen.findByRole("menuitem", { name: "Remove My Ollama" }));
  const confirm = await screen.findByRole("dialog", { name: "Remove My Ollama?" });
  await user.click(within(confirm).getByRole("button", { name: "Remove" }));
  await waitFor(() => expect(props.onRemoveCustomProvider).toHaveBeenCalledWith("custom-my-ollama"));
  expect(props.onDisconnect).not.toHaveBeenCalled();
  expect(await screen.findByText("My Ollama was removed.")).toBeInTheDocument();
});

it("says a built-in account was disconnected, in the words of the action", async () => {
  const user = userEvent.setup();
  const props = panelProps();
  render(<ModelSettingsPanel {...props} />);
  const card = screen.getByRole("article", { name: "ChatGPT" });
  await user.click(within(card).getByRole("button", { name: "More actions for ChatGPT" }));
  await user.click(await screen.findByRole("menuitem", { name: "Disconnect ChatGPT" }));
  const confirm = await screen.findByRole("dialog", { name: "Disconnect ChatGPT?" });
  await user.click(within(confirm).getByRole("button", { name: "Disconnect" }));
  await waitFor(() => expect(props.onDisconnect).toHaveBeenCalledWith("openai"));
  expect(await screen.findByText("ChatGPT was disconnected.")).toBeInTheDocument();
  expect(screen.getByText("AI account updated")).toBeInTheDocument();
  expect(screen.queryByText(/was removed/u)).toBeNull();
});

it("lets a ChatGPT sign-in bring its own models instead of loading them alongside it", async () => {
  const props = panelProps();
  const signIn = deferred<ModelCatalog>();
  props.bridge.providerConnect = vi.fn().mockReturnValue(signIn.promise);
  const chatgpt = catalog.providers[0];
  props.catalog = { ...catalog, providers: [{ ...chatgpt, credential_source: "missing", status: status({ state: "disconnected", credential_kind: "none" }) }], models: [] };
  const { rerender } = render(<ModelSettingsPanel {...props} connectTarget={{ kind: "provider", provider: "openai", method: "sign_in" }} />);
  await screen.findByRole("dialog");
  await waitFor(() => expect(props.bridge.providerConnect).toHaveBeenCalledTimes(1));

  // Back from the browser: the app's refreshed catalog has the new sign-in and no models yet.
  rerender(<ModelSettingsPanel {...props} catalog={{ ...catalog, providers: [chatgpt], models: [] }} />);
  await act(async () => signIn.resolve({ ...catalog, providers: [chatgpt] }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  rerender(<ModelSettingsPanel {...props} catalog={{ ...catalog, providers: [chatgpt] }} />);
  expect(props.onLoadModels).not.toHaveBeenCalled();
  expect(screen.getByText("ChatGPT is connected.")).toBeInTheDocument();
  expect(screen.queryByText("Could not load ChatGPT models")).toBeNull();
});

it("shows or hides a provider's models with one batch call", async () => {
  const user = userEvent.setup();
  const props = panelProps();
  props.onSetProviderModelsVisibility = vi.fn().mockResolvedValue(catalog);
  render(<ModelSettingsPanel {...props} />);
  const card = screen.getByRole("article", { name: "ChatGPT" });
  await user.click(within(card).getByRole("button", { name: /Models \(1\)/u }));
  await user.click(within(card).getByRole("button", { name: "Show all" }));
  expect(props.onSetProviderModelsVisibility).toHaveBeenCalledExactlyOnceWith({ provider: "openai", visible_in_chat: true });
  expect(props.onUpdateModelVisibility).not.toHaveBeenCalled();
});

it("keeps the World default on a subscription and adds a metered key only after an explicit opt-in", async () => {
  const user = userEvent.setup();
  const props = panelProps();
  const anthropic = provider("anthropic", { label: "Anthropic", status: status() });
  props.catalog = {
    ...catalog,
    providers: [
      { ...catalog.providers[0], status: status({ state: "needs_reconnect" }) },
      anthropic,
      { ...catalog.providers[1], credential_source: "environment", status: status({ credential_kind: "environment" }) },
    ],
  };
  const view = {
    primaryProvider: "openai", modelProfileId: "openai/retired", thinkingLevel: "low", runOptions: { effort: "low" }, fallbackProviders: [] as string[],
    resolved: { modelProfileId: "openai/model", thinkingLevel: "low", runOptions: { effort: "low" } },
  };
  props.bridge.worldDefaultsGet = vi.fn(async () => structuredClone(view));
  props.bridge.worldDefaultsSet = vi.fn(async (request) => {
    if (request.fallbackProviders) view.fallbackProviders = [...request.fallbackProviders];
    if (request.modelProfileId !== undefined) view.modelProfileId = request.modelProfileId || null;
    return structuredClone(view);
  });
  render(<ModelSettingsPanel {...props} />);
  const card = await screen.findByRole("region", { name: "World processing default" });
  expect(card).toHaveTextContent("Current: openai/retired");
  expect(within(card).getByText("Subscription")).toBeVisible();
  expect(card).toHaveTextContent("World processing is waiting on ChatGPT.");
  expect(card).toHaveTextContent("This allows future World requests across all Loupists");
  await user.click(within(card).getByRole("button", { name: "Prefer Anthropic as app-wide fallback · Subscription" }));
  expect(props.bridge.worldDefaultsSet).toHaveBeenCalledWith({
    fallbackProviders: ["anthropic"],
  });
  await user.selectOptions(within(card).getByRole("combobox", { name: "Add a fallback account" }), "xai");
  expect(card).toHaveTextContent("Adding this account allows metered charges for future World requests across all Loupists.");
  await user.click(within(card).getByRole("button", { name: "Add" }));
  expect(props.bridge.worldDefaultsSet).toHaveBeenLastCalledWith(expect.objectContaining({ fallbackProviders: ["anthropic", "xai"] }));
  await user.selectOptions(within(card).getByRole("combobox", { name: "World model" }), "openai/model");
  expect(props.bridge.worldDefaultsSet).toHaveBeenLastCalledWith({ modelProfileId: "openai/model" });
});

it("moves only this provider's chosen World models to Auto when disconnect asks, and skips that when the box stays clear", async () => {
  const user = userEvent.setup();
  const props = panelProps();
  props.catalog = structuredClone(catalog);
  props.catalog.providers[0].status.used_by.world_models = 2;
  props.catalog.models.push({ ...catalog.models[0], id: "xai/model", provider: "xai", name: "Grok" });
  const settings = {
    a: { worldModelChoice: "chosen", helperModelProfileId: "openai/model" },
    b: { worldModelChoice: "chosen", helperModelProfileId: "xai/model" },
  };
  props.bridge.loupistList = vi.fn(async () => [{ id: "a" }, { id: "b" }]) as never;
  props.bridge.knowledgeGraphSettingsGet = vi.fn(async ({ loupistId }: { loupistId: string }) => ({ settings: settings[loupistId as "a" | "b"] })) as never;
  props.bridge.knowledgeGraphSettingsSet = vi.fn(async () => ({})) as never;
  render(<ModelSettingsPanel {...props} />);
  const card = screen.getByRole("article", { name: "ChatGPT" });
  await user.click(within(card).getByRole("button", { name: "More actions for ChatGPT" }));
  await user.click(await screen.findByRole("menuitem", { name: "Disconnect ChatGPT" }));
  const dialog = await screen.findByRole("dialog", { name: "Disconnect ChatGPT?" });
  const move = within(dialog).getByRole("checkbox", { name: /Move affected Loupists to Auto/ });
  expect(move).not.toBeChecked();
  await user.click(within(dialog).getByRole("button", { name: "Disconnect" }));
  await waitFor(() => expect(props.onDisconnect).toHaveBeenCalledWith("openai"));
  expect(props.bridge.loupistList).not.toHaveBeenCalled();
});

it("moves a Loupist that pinned this provider's World model to Auto before disconnecting", async () => {
  const user = userEvent.setup();
  const props = panelProps();
  props.catalog = structuredClone(catalog);
  props.catalog.providers[0].status.used_by.world_models = 2;
  props.catalog.models.push({ ...catalog.models[0], id: "xai/model", provider: "xai", name: "Grok" });
  const settings = {
    a: { worldModelChoice: "chosen", helperModelProfileId: "openai/model" },
    b: { worldModelChoice: "chosen", helperModelProfileId: "xai/model" },
    c: { worldModelChoice: "recommended", helperModelProfileId: "openai/model" },
  };
  props.bridge.loupistList = vi.fn(async () => [{ id: "a" }, { id: "b" }, { id: "c" }]) as never;
  props.bridge.knowledgeGraphSettingsGet = vi.fn(async ({ loupistId }: { loupistId: string }) => ({ settings: settings[loupistId as "a" | "b" | "c"] })) as never;
  props.bridge.knowledgeGraphSettingsSet = vi.fn(async () => ({})) as never;
  render(<ModelSettingsPanel {...props} />);
  await user.click(within(screen.getByRole("article", { name: "ChatGPT" })).getByRole("button", { name: "More actions for ChatGPT" }));
  await user.click(await screen.findByRole("menuitem", { name: "Disconnect ChatGPT" }));
  const dialog = await screen.findByRole("dialog", { name: "Disconnect ChatGPT?" });
  await user.click(within(dialog).getByRole("checkbox", { name: /Move affected Loupists to Auto/ }));
  await user.click(within(dialog).getByRole("button", { name: "Disconnect" }));
  await waitFor(() => expect(props.onDisconnect).toHaveBeenCalledWith("openai"));
  expect(props.bridge.knowledgeGraphSettingsSet).toHaveBeenCalledExactlyOnceWith({
    loupistId: "a", settings: { worldModelChoice: "recommended", helperModelProfileId: "openai/model" },
  });
});

it("does not disconnect when moving chosen World models fails", async () => {
  const user = userEvent.setup();
  const props = panelProps();
  props.catalog = structuredClone(catalog);
  props.catalog.providers[0].status.used_by.world_models = 1;
  props.bridge.loupistList = vi.fn(async () => [{ id: "a" }]) as never;
  props.bridge.knowledgeGraphSettingsGet = vi.fn(async () => { throw new Error("offline"); }) as never;
  props.bridge.knowledgeGraphSettingsSet = vi.fn() as never;
  render(<ModelSettingsPanel {...props} />);
  await user.click(within(screen.getByRole("article", { name: "ChatGPT" })).getByRole("button", { name: "More actions for ChatGPT" }));
  await user.click(await screen.findByRole("menuitem", { name: "Disconnect ChatGPT" }));
  const dialog = await screen.findByRole("dialog", { name: "Disconnect ChatGPT?" });
  await user.click(within(dialog).getByRole("checkbox", { name: /Move affected Loupists to Auto/ }));
  await user.click(within(dialog).getByRole("button", { name: "Disconnect" }));
  expect(await within(dialog).findByRole("alert")).toHaveTextContent("offline");
  expect(props.onDisconnect).not.toHaveBeenCalled();
});

it.each(["needs_reconnect", "plan_limit"] as const)("starts the requested provider’s reconnect flow for %s", async issue => {
  const props = panelProps();
  props.catalog = structuredClone(catalog);
  const option = props.catalog.providers[1];
  if (issue === "needs_reconnect") option.status.state = issue;
  else option.status.notice = { kind: issue, at_ms: 1 };
  const consumed = vi.fn();
  render(<ModelSettingsPanel {...props} reconnectProvider={option.id} onReconnectProviderConsumed={consumed} />);
  expect(await screen.findByRole("dialog", { name: /xAI/ })).toBeVisible();
  expect(consumed).toHaveBeenCalledOnce();
});

it("reports completed migrations and resumes after a later write fails on a retired pin", async () => {
  const props = panelProps();
  props.catalog = structuredClone(catalog);
  props.catalog.providers[0].status.used_by.world_models = 2;
  const moved = new Set<string>();
  const order: string[] = [];
  const owners = ["Alpha", "Beta"];
  props.bridge.loupistList = vi.fn(async () => owners.map(name => ({ id: name, name }))) as never;
  props.bridge.knowledgeGraphSettingsGet = vi.fn(async ({ loupistId }) => {
    order.push("read " + loupistId);
    return { helperProvider: "openai", settings: { helperModelProfileId: "retired", worldModelChoice: moved.has(loupistId) ? "recommended" : "chosen" } };
  }) as never;
  let fail = true;
  props.bridge.knowledgeGraphSettingsSet = vi.fn(async ({ loupistId }) => {
    order.push("write " + loupistId);
    if (loupistId === "Beta" && fail) throw new Error("write failed");
    moved.add(loupistId);
  }) as never;
  const user = userEvent.setup();
  render(<ModelSettingsPanel {...props} />);
  await user.click(screen.getByRole("button", { name: "More actions for ChatGPT" }));
  await user.click(await screen.findByRole("menuitem", { name: "Disconnect ChatGPT" }));
  const dialog = await screen.findByRole("dialog", { name: "Disconnect ChatGPT?" });
  await user.click(within(dialog).getByRole("checkbox", { name: /Move affected Loupists to Auto/ }));
  await user.click(within(dialog).getByRole("button", { name: "Disconnect" }));
  expect(await within(dialog).findByRole("alert")).toHaveTextContent("Already moved to Auto: Alpha");
  expect(order).toEqual(["read Alpha", "read Beta", "write Alpha", "write Beta"]);
  expect(props.onDisconnect).not.toHaveBeenCalled();
  fail = false;
  await user.click(within(dialog).getByRole("button", { name: "Disconnect" }));
  await waitFor(() => expect(props.onDisconnect).toHaveBeenCalledWith("openai"));
  expect(order.slice(4)).toEqual(["read Alpha", "read Beta", "write Beta"]);
});

it("words a busy model load in the reader's language and offers to try again", async () => {
  const user = userEvent.setup();
  const props = panelProps();
  props.catalog = { ...catalog, providers: [catalog.providers[0]], models: [] };
  props.onLoadModels = vi.fn()
    .mockRejectedValueOnce({ code: "conflict", message: "another provider support operation is already active" })
    .mockResolvedValueOnce(catalog);
  render(<ModelSettingsPanel {...props} />);
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("Could not load ChatGPT models");
  expect(alert).toHaveTextContent("Another account change is still finishing. Try again in a moment.");
  expect(alert).not.toHaveTextContent("another provider support operation");
  await user.click(within(alert).getByRole("button", { name: "Reload models for ChatGPT" }));
  expect(props.onLoadModels).toHaveBeenCalledTimes(2);
});

function googleCatalog(
  statusOverrides: Partial<ProviderStatusView>,
  credentialSource: ModelProviderOption["credential_source"] = "saved",
): ModelCatalog {
  const gemini = {
    ...catalog.models[0]!,
    id: "google-antigravity/gemini-2.5-pro",
    provider: "google-antigravity",
    name: "Gemini 2.5 Pro",
  };
  return {
    ...catalog,
    providers: [provider("google-antigravity", {
      label: "Google Antigravity", api_key: false, oauth: null, group: "sign_in",
      credential_source: credentialSource, status: status(statusOverrides),
    })],
    models: [gemini],
  };
}

it("routes a disconnected Google Antigravity card to its sign-in sheet", async () => {
  const user = userEvent.setup();
  const props = panelProps();
  props.catalog = googleCatalog({
    state: "disconnected", credential_kind: "none", connected_at_ms: null,
    used_by: { schedules: 1, chat_default: false, world_models: 0 },
  }, "missing");
  render(<ModelSettingsPanel {...props} />);
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect(document.querySelector("[data-connect-sheet]")).toHaveAttribute("data-connect-sheet", "google-antigravity");
  expect(screen.queryByLabelText(/API key/)).toBeNull();
});

it("reconnects Google Antigravity from the card without opening an API-key sheet", async () => {
  const user = userEvent.setup();
  const props = panelProps();
  props.catalog = googleCatalog({ state: "needs_reconnect" });
  render(<ModelSettingsPanel {...props} />);
  await user.click(screen.getByRole("button", { name: "Reconnect Google Antigravity" }));
  expect(document.querySelector("[data-connect-sheet]")).toHaveAttribute("data-connect-sheet", "google-antigravity");
  expect(screen.queryByLabelText(/API key/)).toBeNull();
});

it("keeps Manage usage off a Google Antigravity plan-limit card", async () => {
  const props = panelProps();
  props.catalog = googleCatalog({ notice: { kind: "plan_limit", at_ms: Date.UTC(2026, 9, 31, 15, 12) } });
  render(<ModelSettingsPanel {...props} />);
  await screen.findByText(/Last 7 days in Loupist: 0 requests/);
  const card = screen.getByRole("article", { name: "Google Antigravity" });
  expect(card).toHaveAttribute("data-state", "connected");
  expect(within(card).getByRole("status")).toHaveTextContent(/Reached its plan limit/u);
  expect(within(card).queryByRole("button", { name: "Manage usage" })).toBeNull();
  expect(props.bridge.providerOpenUsage).not.toHaveBeenCalled();
});

it("renders a connected Google Antigravity card from its models with Disconnect and Reload models button", async () => {
  const user = userEvent.setup();
  const props = panelProps();
  const gemini = {
    ...catalog.models[0]!,
    id: "google-antigravity/gemini-2.5-pro",
    provider: "google-antigravity",
    name: "Gemini 2.5 Pro",
  };
  props.catalog = { ...catalog, providers: [], models: [gemini] };
  render(<ModelSettingsPanel {...props} />);
  const card = screen.getByRole("article", { name: "Google Antigravity" });
  expect(card).toHaveAttribute("data-state", "connected");
  await user.click(within(card).getByRole("button", { name: /Models \(1\)/u }));
  expect(within(card).getByRole("button", { name: /Reload models/u })).toBeEnabled();
  await user.click(within(card).getByRole("button", { name: "More actions for Google Antigravity" }));
  await user.click(await screen.findByRole("menuitem", { name: "Disconnect Google Antigravity" }));
  const confirm = await screen.findByRole("dialog", { name: "Disconnect Google Antigravity?" });
  await user.click(within(confirm).getByRole("button", { name: "Disconnect" }));
  expect(props.onDisconnect).toHaveBeenCalledWith("google-antigravity");
});

it("updates individual and bulk model visibility against the bridge contract on a Google-only catalog", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const initialCatalog = await bridge.modelCatalogGet();
  const pro = {
    ...initialCatalog.models[0]!,
    id: "google-antigravity/gemini-2.5-pro",
    provider: "google-antigravity",
    model: "gemini-2.5-pro",
    name: "Gemini 2.5 Pro",
  };
  const flash = {
    ...initialCatalog.models[0]!,
    id: "google-antigravity/gemini-2.5-flash",
    provider: "google-antigravity",
    model: "gemini-2.5-flash",
    name: "Gemini 2.5 Flash",
  };
  const googleCatalog: ModelCatalog = {
    ...initialCatalog,
    providers: [],
    custom_providers: [],
    models: [pro, flash],
    hidden_model_profile_ids: [],
  };
  // Seed the bridge's underlying modelCatalog so MockLoupistBridge.modelVisibilityUpdate resolves Google rows identically to Rust.
  (bridge as unknown as { modelCatalog: ModelCatalog }).modelCatalog = structuredClone(googleCatalog);
  const visibilitySpy = vi.spyOn(bridge, "modelVisibilityUpdate");
  const baseProps = panelProps();
  let latestCatalog = googleCatalog;
  const { rerender } = render(
    <ModelSettingsPanel
      {...baseProps}
      bridge={bridge}
      catalog={latestCatalog}
      onUpdateModelVisibility={async (request) => {
        latestCatalog = await bridge.modelVisibilityUpdate(request);
        return latestCatalog;
      }}
    />,
  );

  const card = screen.getByRole("article", { name: "Google Antigravity" });
  await user.click(within(card).getByRole("button", { name: /Models \(2\)/u }));
  await user.click(within(card).getByRole("switch", { name: "Show Gemini 2.5 Pro in menu" }));
  expect(visibilitySpy).toHaveBeenCalledWith({
    model_profile_id: "google-antigravity/gemini-2.5-pro",
    visible_in_chat: false,
  });
  expect(latestCatalog.hidden_model_profile_ids).toEqual(["google-antigravity/gemini-2.5-pro"]);

  rerender(
    <ModelSettingsPanel
      {...baseProps}
      bridge={bridge}
      catalog={latestCatalog}
      onUpdateModelVisibility={async (request) => {
        latestCatalog = await bridge.modelVisibilityUpdate(request);
        return latestCatalog;
      }}
    />,
  );
  await user.click(within(card).getByRole("button", { name: "Show all" }));
  expect(visibilitySpy).toHaveBeenCalledWith({
    model_profile_id: "google-antigravity/gemini-2.5-pro",
    visible_in_chat: true,
  });
  expect(latestCatalog.hidden_model_profile_ids).toEqual([]);

  rerender(
    <ModelSettingsPanel
      {...baseProps}
      bridge={bridge}
      catalog={latestCatalog}
      onUpdateModelVisibility={async (request) => {
        latestCatalog = await bridge.modelVisibilityUpdate(request);
        return latestCatalog;
      }}
    />,
  );
  await user.click(within(card).getByRole("button", { name: "Hide all" }));
  expect(latestCatalog.hidden_model_profile_ids).toEqual([
    "google-antigravity/gemini-2.5-flash",
    "google-antigravity/gemini-2.5-pro",
  ]);
});

it("routes Google Antigravity Hide all / Show all through setProviderModelsVisibility and keeps a reconnecting card actionable", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const initialCatalog = await bridge.modelCatalogGet();
  const pro = {
    ...initialCatalog.models[0]!,
    id: "google-antigravity/gemini-2.5-pro",
    provider: "google-antigravity",
    model: "gemini-2.5-pro",
    name: "Gemini 2.5 Pro",
  };
  const flash = {
    ...initialCatalog.models[0]!,
    id: "google-antigravity/gemini-2.5-flash",
    provider: "google-antigravity",
    model: "gemini-2.5-flash",
    name: "Gemini 2.5 Flash",
  };
  const googleCatalog: ModelCatalog = {
    ...initialCatalog,
    providers: [],
    custom_providers: [],
    models: [pro, flash],
    hidden_model_profile_ids: [],
  };
  Object.assign(bridge, { modelCatalog: structuredClone(googleCatalog) });
  const batchSpy = vi.spyOn(bridge, "setProviderModelsVisibility");
  const baseProps = panelProps();
  let latestCatalog = googleCatalog;
  const { rerender } = render(
    <ModelSettingsPanel
      {...baseProps}
      bridge={bridge}
      catalog={latestCatalog}
      onSetProviderModelsVisibility={async (request) => {
        latestCatalog = await bridge.setProviderModelsVisibility(request);
        return latestCatalog;
      }}
    />,
  );

  const card = screen.getByRole("article", { name: "Google Antigravity" });
  await user.click(within(card).getByRole("button", { name: /Models \(2\)/u }));
  await user.click(within(card).getByRole("button", { name: "Hide all" }));
  expect(batchSpy).toHaveBeenCalledWith({ provider: "google-antigravity", visible_in_chat: false });
  expect(latestCatalog.hidden_model_profile_ids).toEqual([
    "google-antigravity/gemini-2.5-flash",
    "google-antigravity/gemini-2.5-pro",
  ]);

  rerender(
    <ModelSettingsPanel
      {...baseProps}
      bridge={bridge}
      catalog={latestCatalog}
      onSetProviderModelsVisibility={async (request) => {
        latestCatalog = await bridge.setProviderModelsVisibility(request);
        return latestCatalog;
      }}
    />,
  );
  await user.click(within(card).getByRole("button", { name: "Show all" }));
  expect(batchSpy).toHaveBeenCalledWith({ provider: "google-antigravity", visible_in_chat: true });
  expect(latestCatalog.hidden_model_profile_ids).toEqual([]);

  // After `invalidate_models` clears models during an incomplete reconnect, the card stays
  // visible, Needs-you Reconnect opens its sheet, and Disconnect stays available in More actions.
  const onReconnectProviderConsumed = vi.fn();
  const onDisconnect = vi.fn(async () => latestCatalog);
  const reconnectingCatalog: ModelCatalog = {
    ...initialCatalog,
    providers: [{
      id: "google-antigravity",
      label: "Google Antigravity",
      credential_label: "Google account",
      description: "Connect your personal Google subscription through the official Antigravity client.",
      api_key: false,
      oauth: null,
      credential_source: "missing",
      supports_isolated_inference: true,
      recommended: false,
      group: "sign_in",
      console_url: null,
      sign_in_flow: null,
      billing_note: null,
      status: {
        state: "needs_reconnect",
        credential_kind: "plan",
        connected_at_ms: Date.UTC(2026, 9, 31, 9, 0),
        notice: null,
        last_limit_at_ms: null,
        used_by: { chat_default: false, world_models: 0, schedules: 0 },
      },
    }],
    custom_providers: [],
    models: [],
    hidden_model_profile_ids: [],
  };
  rerender(
    <ModelSettingsPanel
      {...baseProps}
      bridge={bridge}
      catalog={reconnectingCatalog}
      reconnectProvider="google-antigravity"
      onReconnectProviderConsumed={onReconnectProviderConsumed}
      onDisconnect={onDisconnect}
    />,
  );
  expect(onReconnectProviderConsumed).toHaveBeenCalledOnce();
  const connectSheet = await screen.findByRole("dialog", { name: "Google Antigravity" });
  expect(connectSheet).toHaveAttribute("data-connect-sheet", "google-antigravity");
  await user.click(within(connectSheet).getByRole("button", { name: "Close" }));
  const recoveryCard = screen.getByRole("article", { name: "Google Antigravity" });
  expect(recoveryCard).toHaveAttribute("data-state", "needs_reconnect");
  await user.click(within(recoveryCard).getByRole("button", { name: "More actions for Google Antigravity" }));
  const disconnectItem = await screen.findByRole("menuitem", { name: "Disconnect Google Antigravity" });
  expect(disconnectItem).not.toHaveAttribute("aria-disabled", "true");
  await user.click(disconnectItem);
  const dialog = await screen.findByRole("dialog", { name: "Disconnect Google Antigravity?" });
  await user.click(within(dialog).getByRole("button", { name: "Disconnect" }));
  expect(onDisconnect).toHaveBeenCalledWith("google-antigravity");
});
