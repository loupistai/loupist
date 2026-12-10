import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "@/i18n";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { supportsIsolatedInference } from "../../chat/providerManifest";
import type { GraphProcessingView, KeepAwakeStatus } from "../../types";
import { WorldProcessingSettings } from "./WorldProcessingSettings";

const autoProcess = () => screen.getByRole("checkbox", { name: "Build World from saved sources automatically" });
const setup = (bridge = new MockLoupistBridge({ delay_ms: 0 })) => ({ bridge, loupistId: "loupist-quality", onChanged: vi.fn(), onManageProviders: vi.fn() });
const selection = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await screen.findByRole("button", { name: /World building model/ }));
  await user.type(screen.getByRole("searchbox", { name: "Search models" }), "ChatGPT");
  await user.click(screen.getByRole("menuitemradio", { name: "GPT-5.6 Luna" }));
  await user.click(screen.getByRole("menuitem", { name: "Advanced" }));
  await user.click(screen.getByRole("menuitemradio", { name: "High" }));
  await user.click(screen.getByRole("menuitemradio", { name: "Fast" }));
  await user.keyboard("{Escape}");
};

it("chooses the routine-check model from the model menu", async () => {
  const props = setup();
  const save = vi.spyOn(props.bridge, "knowledgeGraphSettingsSet");
  render(<WorldProcessingSettings {...props} />);
  const user = userEvent.setup();
  await user.click(await screen.findByText("Research guidance & limits"));
  expect(screen.queryByRole("textbox", { name: "Fast model" })).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: /Fast model/ }));
  await user.click(await screen.findByRole("menuitemradio", { name: "Same as the processing model" }));
  expect(save).not.toHaveBeenCalled();
  await user.click(screen.getByRole("menuitemradio", { name: "GPT-5.6 Luna" }));
  await user.keyboard("{Escape}");
  await user.click(screen.getByRole("button", { name: "Save processing settings" }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({
    settings: expect.objectContaining({ fastModel: "model-test" }),
  })));
});

it("uses the shared model catalog and controls while leaving automatic processing opt-in", async () => {
  const props = setup();
  await props.bridge.modelVisibilityUpdate({ model_profile_id: "model-test", visible_in_chat: false });
  const save = vi.spyOn(props.bridge, "knowledgeGraphSettingsSet");
  render(<WorldProcessingSettings {...props} />);
  const user = userEvent.setup();
  expect(await screen.findByRole("checkbox", { name: "Build World from saved sources automatically" })).not.toBeChecked();
  // The unchecked box says it is off; no badge repeats it.
  expect(screen.queryByText("World building is off")).toBeNull();
  await selection(user);
  expect(autoProcess()).not.toBeChecked();
  expect(save).not.toHaveBeenCalled();
  await user.click(autoProcess());
  await user.click(screen.getByText("Research guidance & limits"));
  await user.clear(screen.getByLabelText("Maximum model requests per source"));
  await user.type(screen.getByLabelText("Maximum model requests per source"), "6");
  await user.clear(screen.getByLabelText("Time limit per request (seconds)"));
  await user.type(screen.getByLabelText("Time limit per request (seconds)"), "45");
  await user.click(screen.getByRole("button", { name: "Save processing settings" }));
  await waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith({ loupistId: props.loupistId, settings: { enrichmentEnabled: true, paused: false, helperModelProfileId: "model-test", worldModelChoice: "chosen", thinkingLevel: "high", runOptions: { performance: "fast" }, maxLlmCalls: 6, timeoutMs: 45000, researchFocus: "", relationHints: [], anchors: [], fastModel: null } }));
  expect(await screen.findByText("Ready to review sources")).toBeVisible();
  expect(screen.getByLabelText("World building readiness")).toHaveTextContent("GPT-5.6 Luna");
});

it("keeps model preferences per Loupist and independent of the Chat picker", async () => {
  const props = setup();
  const { rerender } = render(<WorldProcessingSettings {...props} />);
  const user = userEvent.setup();
  await selection(user);
  await user.click(screen.getByRole("button", { name: "Save processing settings" }));
  await screen.findByText("World building settings saved for this Loupist.");
  rerender(<WorldProcessingSettings {...props} loupistId="loupist-value" />);
  expect(await screen.findByRole("button", { name: /World building model/ })).toHaveTextContent("Recommended (GPT-5.6 Luna) · High");
  expect(autoProcess()).not.toBeChecked();
  rerender(<WorldProcessingSettings {...props} />);
  expect(await screen.findByRole("button", { name: /World building model/ })).toHaveTextContent("GPT-5.6 Luna · High · Fast");
});

it("shows the recommended Hydrogen model for a standalone Antigravity account", async () => {
  const props = setup();
  const catalog = await props.bridge.modelCatalogGet();
  const provider = "google-antigravity";
  const model = {
    ...catalog.models[0]!, provider, id: provider + "/gemini-4-hydrogen",
    model: "gemini-4-hydrogen", name: "Gemini Hydrogen", thinking_levels: ["low"],
  };
  vi.spyOn(props.bridge, "modelCatalogGet").mockResolvedValue({
    ...catalog, models: [model], providers: [{ ...catalog.providers[0]!, id: provider, credential_source: "saved" }],
  });
  render(<WorldProcessingSettings {...props} />);
  expect(await screen.findByRole("button", { name: /World building model/ }))
    .toHaveTextContent("Recommended (Gemini Hydrogen)");
});

it("lists isolated World models and leaves out API-key, OpenRouter and custom endpoints", async () => {
  const props = setup();
  const catalog = await props.bridge.modelCatalogGet();
  const base = catalog.models[0]!;
  const row = (provider: string, name: string) => ({
    ...base, provider, id: `${provider}/${name}`, model: name, name, credential_source: "saved" as const,
  });
  const account = (id: string) => ({
    ...catalog.providers[0]!, id, label: id, credential_source: "saved" as const,
    supports_isolated_inference: supportsIsolatedInference(id),
  });
  vi.spyOn(props.bridge, "modelCatalogGet").mockResolvedValue({
    ...catalog,
    models: [
      row("openai", "GPT-5.6 Luna"),
      row("google", "Gemini API"),
      row("openrouter", "OpenRouter mix"),
      row("custom-desk", "Desk model"),
      row("google-antigravity", "Gemini Hydrogen"),
    ],
    providers: [account("openai"), account("google"), account("openrouter"), account("google-antigravity")],
    custom_providers: [{
      id: "custom-desk", name: "Desk", base_url: "https://example.test/v1", api: "openai-completions",
      model_ids: ["desk"], credential_source: "saved", status: catalog.providers[0]!.status,
    }],
  });
  render(<WorldProcessingSettings {...props} />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: /World building model/ }));
  expect(screen.getByRole("menuitemradio", { name: "GPT-5.6 Luna" })).toBeInTheDocument();
  expect(screen.getByRole("menuitemradio", { name: "Gemini Hydrogen" })).toBeInTheDocument();
  expect(screen.queryByRole("menuitemradio", { name: "Gemini API" })).toBeNull();
  expect(screen.queryByRole("menuitemradio", { name: "OpenRouter mix" })).toBeNull();
  expect(screen.queryByRole("menuitemradio", { name: "Desk model" })).toBeNull();
});

it("names a saved provider that cannot build a World in the background", async () => {
  const props = setup();
  const view = await props.bridge.knowledgeGraphSettingsGet({ loupistId: props.loupistId });
  vi.spyOn(props.bridge, "knowledgeGraphSettingsGet").mockResolvedValue({
    ...view,
    settings: { ...view.settings, enrichmentEnabled: true, worldModelChoice: "chosen", helperModelProfileId: "google/gemini" },
    readiness: { status: "model_unavailable", note: "isolation_unsupported", modelName: "Gemini API", providerName: "Google Gemini", authKind: "api_key" },
  });
  render(<WorldProcessingSettings {...props} />);
  const readiness = await screen.findByLabelText("World building readiness");
  expect(within(readiness).getByText("This provider does not support background World building.")).toBeVisible();
});

it("offers provider management when there are no connected models and lets Recommended wait for one", async () => {
  const props = setup();
  vi.spyOn(props.bridge, "modelCatalogGet").mockResolvedValue({ models: [], providers: [], custom_providers: [], hidden_model_profile_ids: [], model_notice: null });
  const save = vi.spyOn(props.bridge, "knowledgeGraphSettingsSet");
  render(<WorldProcessingSettings {...props} />);
  const user = userEvent.setup();
  expect(await screen.findByText(/No connected models/)).toBeVisible();
  // With no eligible account the control names the choice, not a model.
  const control = screen.getByRole("button", { name: /World building model/ });
  expect(control).toHaveTextContent(/^Recommended$/);
  expect(control).toBeDisabled();
  expect(autoProcess()).not.toBeChecked();
  await user.click(screen.getByRole("button", { name: "Manage AI accounts" }));
  expect(props.onManageProviders).toHaveBeenCalledOnce();
  await user.click(autoProcess());
  await user.click(screen.getByRole("button", { name: "Save processing settings" }));
  await waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith({ loupistId: props.loupistId, settings: expect.objectContaining({ enrichmentEnabled: true, worldModelChoice: "recommended" }) }));
});

it("shows host readiness for a disconnected provider", async () => {
  const [status, label] = ["provider_disconnected", "Reconnect your AI account"] as const;
  const props = setup();
  const view = await props.bridge.knowledgeGraphSettingsGet({ loupistId: props.loupistId });
  vi.spyOn(props.bridge, "knowledgeGraphSettingsGet").mockResolvedValue({ ...view, settings: { ...view.settings, enrichmentEnabled: true, worldModelChoice: "chosen", helperModelProfileId: "removed-model" }, readiness: { status, note: "not_connected", modelName: "Saved model", providerName: "Saved provider", authKind: "oauth" } });
  render(<WorldProcessingSettings {...props} />);
  const readiness = await screen.findByLabelText("World building readiness");
  expect(within(readiness).getByText(label)).toBeVisible();
  expect(readiness).toHaveTextContent("Saved model");
  expect(within(readiness).getByText("Connect its AI account in Settings.")).toBeVisible();
  expect(screen.getByText(/The saved model is unavailable/)).toBeVisible();
});

const inKorean = async (check: () => void | Promise<void>) => {
  await act(async () => { await i18n.changeLanguage("ko"); });
  try { await check(); } finally { await act(async () => { await i18n.changeLanguage("en"); }); }
};
const modelControl = () => screen.getByRole("button", { name: /World building model|월드 구성 모델/ });

it("starts the model control with the recommended model and keeps its options read-only", async () => {
  const props = setup();
  const save = vi.spyOn(props.bridge, "knowledgeGraphSettingsSet");
  render(<WorldProcessingSettings {...props} />);
  const user = userEvent.setup();
  expect(await screen.findByRole("button", { name: /World building model/ })).toHaveTextContent("Recommended (GPT-5.6 Luna) · High");
  expect(screen.getByText("Loupist picks the World building model from your connected AI account. Choose a model yourself to keep it fixed.")).toBeVisible();
  await user.click(modelControl());
  const entries = screen.getAllByRole("menuitemradio");
  expect(entries[0]).toHaveTextContent("Recommended (GPT-5.6 Luna)");
  expect(entries[0]).toHaveAttribute("aria-checked", "true");
  // The recommended model is listed too, but not as the choice.
  expect(screen.getByRole("menuitemradio", { name: "GPT-5.6 Luna" })).toHaveAttribute("aria-checked", "false");
  await user.click(screen.getByRole("menuitem", { name: "Advanced" }));
  expect(screen.getByRole("menuitemradio", { name: "High" })).toHaveAttribute("aria-checked", "true");
  expect(screen.getByRole("menuitemradio", { name: "High" })).toHaveAttribute("aria-disabled", "true");
  expect(screen.getByRole("menuitemradio", { name: "Fast" })).toHaveAttribute("aria-disabled", "true");
  await user.keyboard("{Escape}");
  await inKorean(async () => {
    expect(modelControl()).toHaveTextContent("권장 (GPT-5.6 Luna)");
    expect(screen.getByText("Loupist가 연결된 AI 계정에 맞춰 월드 구성 모델을 고릅니다. 직접 고르면 그 모델로 고정됩니다.")).toBeVisible();
  });
  expect(save).not.toHaveBeenCalled();
});

it("fixes a chosen model, even the recommended one, and goes back to Recommended from the same control", async () => {
  const props = setup();
  const save = vi.spyOn(props.bridge, "knowledgeGraphSettingsSet");
  render(<WorldProcessingSettings {...props} />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: /World building model/ }));
  await user.click(screen.getByRole("menuitemradio", { name: "GPT-5.6 Luna" }));
  expect(screen.getAllByRole("menuitemradio")[0]).toHaveAttribute("aria-checked", "false");
  await user.click(screen.getByRole("menuitem", { name: "Advanced" }));
  expect(screen.getByRole("menuitemradio", { name: "Medium" })).not.toHaveAttribute("aria-disabled");
  await user.click(screen.getByRole("menuitemradio", { name: "Medium" }));
  await user.keyboard("{Escape}");
  expect(modelControl()).toHaveTextContent("GPT-5.6 Luna · Medium");
  await user.click(screen.getByRole("button", { name: "Save processing settings" }));
  await waitFor(() => expect(save).toHaveBeenLastCalledWith({ loupistId: props.loupistId, settings: expect.objectContaining({ worldModelChoice: "chosen", helperModelProfileId: "model-test", thinkingLevel: "medium" }) }));
  await screen.findByText("World building settings saved for this Loupist.");
  await user.click(modelControl());
  await user.click(screen.getAllByRole("menuitemradio")[0]);
  await user.keyboard("{Escape}");
  expect(modelControl()).toHaveTextContent("Recommended (GPT-5.6 Luna) · High");
  await user.click(screen.getByRole("button", { name: "Save processing settings" }));
  await waitFor(() => expect(save).toHaveBeenLastCalledWith({ loupistId: props.loupistId, settings: expect.objectContaining({ worldModelChoice: "recommended" }) }));
  await screen.findByText("World building settings saved for this Loupist.");
  expect(modelControl()).toHaveTextContent("Recommended (GPT-5.6 Luna) · High");
});

it.each([
  { provider: "groq", model: "llama", offered: true },
  { provider: "my-server", model: "local", offered: false },
])("keeps Recommended and filters the $provider model by isolation, in both languages", async ({ provider, model, offered }) => {
  const props = setup();
  const catalog = await props.bridge.modelCatalogGet();
  vi.spyOn(props.bridge, "modelCatalogGet").mockResolvedValue({
    ...catalog,
    models: [{ ...catalog.models[0]!, id: `${provider}/${model}`, provider, model, name: "Local model" }],
    providers: catalog.providers.map(item => item.id === provider ? { ...item, credential_source: "saved" as const } : item),
  });
  render(<WorldProcessingSettings {...props} />);
  const control = await screen.findByRole("button", { name: /World building model/ });
  expect(control).toHaveTextContent(/^Recommended$/);
  await userEvent.click(control);
  expect(await screen.findByRole("menuitemradio", { name: "Recommended" })).toBeVisible();
  expect(Boolean(screen.queryByRole("menuitemradio", { name: "Local model" }))).toBe(offered);
  await userEvent.keyboard("{Escape}");
  await inKorean(() => { expect(modelControl()).toHaveTextContent(/^권장$/); });
});

it("offers the recommended model beside a chosen model that is no longer available, in both languages", async () => {
  const props = setup();
  const view = await props.bridge.knowledgeGraphSettingsGet({ loupistId: props.loupistId });
  vi.spyOn(props.bridge, "knowledgeGraphSettingsGet").mockResolvedValue({ ...view, settings: { ...view.settings, enrichmentEnabled: true, worldModelChoice: "chosen", helperModelProfileId: "anthropic/claude-gone", thinkingLevel: "low" }, readiness: { status: "model_unavailable", note: "model_unavailable" } });
  const save = vi.spyOn(props.bridge, "knowledgeGraphSettingsSet");
  render(<WorldProcessingSettings {...props} />);
  const user = userEvent.setup();
  const readiness = await screen.findByLabelText("World building readiness");
  expect(within(readiness).getByText("Choose another AI model")).toBeVisible();
  expect(screen.getByText(/The saved model is unavailable/)).toBeVisible();
  await inKorean(() => { expect(screen.getByRole("button", { name: "권장 모델 사용" })).toBeVisible(); });
  await user.click(screen.getByRole("button", { name: "Use the recommended model" }));
  await waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith({ loupistId: props.loupistId, settings: expect.objectContaining({ worldModelChoice: "recommended" }) }));
  await screen.findByText("World building settings saved for this Loupist.");
  expect(screen.queryByRole("button", { name: "Use the recommended model" })).toBeNull();
  expect(modelControl()).toHaveTextContent("Recommended (GPT-5.6 Luna)");
});

it("words the host's readiness note in the interface language", async () => {
  const props = setup();
  const view = await props.bridge.knowledgeGraphSettingsGet({ loupistId: props.loupistId });
  vi.spyOn(props.bridge, "knowledgeGraphSettingsGet").mockResolvedValue({ ...view, readiness: { status: "model_required", note: "awaiting_provider", modelName: null, providerName: null, authKind: null } });
  render(<WorldProcessingSettings {...props} />);
  const readiness = await screen.findByLabelText("World building readiness");
  expect(readiness).toHaveTextContent("Waiting for a supported AI account. A recommended World building model will be selected when one is connected.");
  await act(async () => { await i18n.changeLanguage("ko"); });
  try {
    expect(readiness).toHaveTextContent("지원되는 AI 서비스를 기다리는 중입니다. 연결되면 추천 월드 구성 모델을 자동으로 선택합니다.");
    expect(readiness).not.toHaveTextContent("Waiting for a supported AI account");
  } finally {
    await act(async () => { await i18n.changeLanguage("en"); });
  }
});

it("preserves edits after save or pause errors and retries settings reads", async () => {
  const props = setup();
  const get = props.bridge.knowledgeGraphSettingsGet.bind(props.bridge);
  vi.spyOn(props.bridge, "knowledgeGraphSettingsGet").mockRejectedValueOnce(new Error("Settings temporarily unavailable")).mockImplementation(get);
  vi.spyOn(props.bridge, "knowledgeGraphSettingsSet").mockRejectedValueOnce(new Error("Settings could not save"));
  vi.spyOn(props.bridge, "knowledgeGraphPause").mockRejectedValueOnce(new Error("Processing could not pause"));
  render(<WorldProcessingSettings {...props} />);
  const user = userEvent.setup();
  expect(await screen.findByRole("alert")).toHaveTextContent("Settings temporarily unavailable");
  await user.click(screen.getByRole("button", { name: "Try again" }));
  await selection(user);
  await user.click(screen.getByRole("button", { name: "Save processing settings" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Settings could not save");
  expect(screen.getByRole("button", { name: /World building model/ })).toHaveTextContent("High · Fast");
  await user.click(screen.getByRole("button", { name: "Pause processing" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Processing could not pause");
  expect(screen.getByRole("button", { name: /World building model/ })).toHaveTextContent("High · Fast");
  await user.click(screen.getByRole("button", { name: "Save processing settings" }));
  await screen.findByText("World building settings saved for this Loupist.");
});

it("ignores an old Loupist save response after navigation", async () => {
  const props = setup();
  const old = await props.bridge.knowledgeGraphSettingsGet({ loupistId: props.loupistId });
  let resolveSave!: (view: GraphProcessingView) => void;
  vi.spyOn(props.bridge, "knowledgeGraphSettingsSet").mockImplementationOnce(() => new Promise((resolve) => { resolveSave = resolve; }));
  const { rerender } = render(<WorldProcessingSettings {...props} />);
  const user = userEvent.setup();
  await selection(user);
  await user.click(screen.getByRole("button", { name: "Save processing settings" }));
  rerender(<WorldProcessingSettings {...props} loupistId="loupist-value" />);
  expect(await screen.findByRole("button", { name: /World building model/ })).toHaveTextContent("Recommended (GPT-5.6 Luna)");
  await act(async () => resolveSave({ ...old, settings: { ...old.settings, worldModelChoice: "chosen", helperModelProfileId: "model-test" } }));
  expect(screen.getByRole("button", { name: /World building model/ })).toHaveTextContent("Recommended (GPT-5.6 Luna)");
  expect(props.onChanged).not.toHaveBeenCalled();
});

it("recovers explicitly without a connected model, enabling processing, or saving the draft", async () => {
  const props = setup();
  const saved = await props.bridge.knowledgeGraphSettingsGet({ loupistId: props.loupistId });
  vi.spyOn(props.bridge, "knowledgeGraphSettingsGet").mockResolvedValue({ ...saved, readiness: { status: "reconciliation_required" } });
  vi.spyOn(props.bridge, "modelCatalogGet").mockResolvedValue({ models: [], providers: [], custom_providers: [], hidden_model_profile_ids: [], model_notice: null });
  const save = vi.spyOn(props.bridge, "knowledgeGraphSettingsSet");
  let resolve!: (view: GraphProcessingView) => void;
  const recover = vi.spyOn(props.bridge, "knowledgeGraphRecover").mockReturnValue(new Promise((done) => { resolve = done; }));
  render(<WorldProcessingSettings {...props} />);
  const user = userEvent.setup();
  await screen.findByRole("button", { name: "Recover World building" });
  await user.click(screen.getByText("Research guidance & limits"));
  fireEvent.change(screen.getByLabelText("Maximum model requests per source"), { target: { value: "8" } });
  await user.dblClick(screen.getByRole("button", { name: "Recover World building" }));
  expect(recover).toHaveBeenCalledExactlyOnceWith({ loupistId: props.loupistId });
  expect(screen.getByRole("button", { name: "Starting recovery…" })).toBeDisabled();
  expect(screen.getByText(/Recovery does not use a model/)).toBeVisible();
  await act(async () => resolve(saved));
  expect(screen.getByLabelText("Maximum model requests per source")).toHaveValue(8);
  expect(autoProcess()).not.toBeChecked();
  expect(screen.getByRole("status")).toHaveTextContent("World building recovered. Your sources are still saved.");
  expect(screen.queryByRole("button", { name: "Recover World building" })).toBeNull();
  expect(save).not.toHaveBeenCalled();
  expect(props.onChanged).toHaveBeenCalledOnce();
});

it("resumes read-only recovery polling when opening an in-progress recovery", async () => {
  const props = setup();
  const saved = await props.bridge.knowledgeGraphSettingsGet({ loupistId: props.loupistId });
  const inProgress: GraphProcessingView = { ...saved, readiness: { status: "recovering" } };
  const get = vi.spyOn(props.bridge, "knowledgeGraphSettingsGet").mockResolvedValueOnce(inProgress).mockResolvedValueOnce(inProgress).mockResolvedValue(saved);
  const recover = vi.spyOn(props.bridge, "knowledgeGraphRecover");
  vi.useFakeTimers();
  try {
    render(<WorldProcessingSettings {...props} />);
    await act(async () => {});
    expect(screen.getByRole("status")).toHaveTextContent("Restoring confirmed World data");
    expect(screen.getByRole("button", { name: "Save processing settings" })).toBeDisabled();
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(screen.getByRole("status")).toHaveTextContent("Restoring confirmed World data");
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(screen.getByRole("status")).toHaveTextContent("World building recovered");
    expect(props.onChanged).toHaveBeenCalledOnce();
    await act(async () => vi.advanceTimersByTimeAsync(4_000));
    expect(get).toHaveBeenCalledTimes(3);
    expect(recover).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it("shows a background processing failure without refreshing or losing unsaved guidance", async () => {
  const props = setup();
  const saved = await props.bridge.knowledgeGraphSettingsGet({ loupistId: props.loupistId });
  const ready: GraphProcessingView = { ...saved, readiness: { status: "ready" } };
  const get = vi.spyOn(props.bridge, "knowledgeGraphSettingsGet").mockResolvedValueOnce(ready).mockResolvedValue({
    ...ready, readiness: { status: "reconciliation_required" },
  });
  const save = vi.spyOn(props.bridge, "knowledgeGraphSettingsSet");
  vi.useFakeTimers();
  try {
    render(<WorldProcessingSettings {...props} />);
    await act(async () => {});
    fireEvent.click(screen.getByText("Research guidance & limits"));
    fireEvent.change(screen.getByLabelText("Research focus"), { target: { value: "Keep this unsaved research focus" } });
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(screen.getByRole("button", { name: "Recover World building" })).toBeEnabled();
    expect(screen.getByLabelText("Research focus")).toHaveValue("Keep this unsaved research focus");
    expect(screen.getByText(/Unsaved changes/)).toBeVisible();
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(get).toHaveBeenCalledTimes(2);
    expect(save).not.toHaveBeenCalled();
    expect(props.onChanged).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it("saves guidance-only edits, preserves anchor identifiers, and discards all guidance drafts", async () => {
  const props = setup();
  const saved = await props.bridge.knowledgeGraphSettingsGet({ loupistId: props.loupistId });
  const anchors = [{ name: "Samsung", aliases: ["삼성"], identifiers: ["005930"] }];
  await props.bridge.knowledgeGraphSettingsSet({ loupistId: props.loupistId, settings: { ...saved.settings, anchors } });
  const save = vi.spyOn(props.bridge, "knowledgeGraphSettingsSet");
  render(<WorldProcessingSettings {...props} />);
  const user = userEvent.setup();
  await user.click(await screen.findByText("Research guidance & limits"));
  await user.type(screen.getByLabelText("Preferred relationship names"), "supplies, owns");
  expect(screen.getByRole("button", { name: "Save processing settings" })).toBeEnabled();
  await user.click(screen.getByRole("button", { name: "Save processing settings" }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ settings: expect.objectContaining({ relationHints: ["supplies", "owns"], anchors }) })));
  await screen.findByText("World building settings saved for this Loupist.");
  await user.type(screen.getByLabelText("Key companies and topics"), "Acme");
  await user.click(screen.getByRole("button", { name: "Use “Acme” as typed" }));
  await user.click(screen.getByRole("button", { name: "Save processing settings" }));
  await waitFor(() => expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ settings: expect.objectContaining({ anchors: [...anchors, { name: "Acme", aliases: [], identifiers: [] }] }) })));
  await screen.findByText("World building settings saved for this Loupist.");
  await user.type(screen.getByLabelText("Key companies and topics"), "Unsaved name");
  await user.click(screen.getByRole("button", { name: "Discard changes" }));
  expect(screen.getByLabelText("Key companies and topics")).toHaveValue("");
  expect(screen.getByText("Samsung")).toBeVisible();
  expect(screen.getByText("Acme")).toBeVisible();
});

it("keeps an over-limit relationship draft and saves the full list at the limit", async () => {
  const label = "Preferred relationship names", limit = 32, separator = ", ";
  const error = "Use no more than 32 preferred relationship names.";
  const errorKo = "선호하는 관계 이름은 32개까지 입력할 수 있습니다.";
  const props = setup();
  const save = vi.spyOn(props.bridge, "knowledgeGraphSettingsSet");
  render(<WorldProcessingSettings {...props} />);
  const user = userEvent.setup();
  await user.click(await screen.findByText("Research guidance & limits"));
  const input = screen.getByRole("textbox", { name: label });
  const button = screen.getByRole("button", { name: "Save processing settings" });
  const items = Array.from({ length: limit }, (_, index) => `Entry ${index + 1}`);
  const atLimit = items.join(separator);
  const overLimit = `${atLimit}${separator}One more`;
  fireEvent.change(input, { target: { value: overLimit } });
  await user.click(button);
  expect(screen.getByRole("alert")).toHaveTextContent(error);
  await inKorean(async () => {
    await user.click(button);
    expect(screen.getByRole("alert")).toHaveTextContent(errorKo);
  });
  expect(input).toHaveValue(overLimit);
  expect(save).not.toHaveBeenCalled();
  expect(props.onChanged).not.toHaveBeenCalled();

  fireEvent.change(input, { target: { value: `${atLimit}${separator}` } });
  await user.click(button);
  expect(await screen.findByText("World building settings saved for this Loupist.")).toBeVisible();
  expect(save).toHaveBeenCalledExactlyOnceWith({ loupistId: props.loupistId, settings: expect.objectContaining({ relationHints: items }) });
  expect(input).toHaveValue(atLimit);
  expect(screen.queryByRole("alert")).toBeNull();
});

const keepAwakeLabel = "Keep this computer awake while World is being built";
const keepAwake = (overrides: Partial<KeepAwakeStatus> = {}): KeepAwakeStatus => ({ supported: true, enabled: false, active: false, onBattery: false, remaining: 0, ...overrides });

it("hides keep-awake where the host cannot prevent sleep", async () => {
  const props = setup();
  vi.spyOn(props.bridge, "worldKeepAwakeGet").mockResolvedValue(keepAwake({ supported: false, enabled: true }));
  render(<WorldProcessingSettings {...props} />);
  await screen.findByRole("form", { name: "World building settings" });
  await waitFor(() => expect(props.bridge.worldKeepAwakeGet).toHaveBeenCalled());
  expect(screen.queryByRole("checkbox", { name: keepAwakeLabel })).toBeNull();
  expect(screen.queryByText(/closing the lid/)).toBeNull();
});

it("saves keep-awake at once for every Loupist without touching the processing form", async () => {
  const props = setup();
  const save = vi.spyOn(props.bridge, "knowledgeGraphSettingsSet");
  let resolveSet!: (status: KeepAwakeStatus) => void;
  const set = vi.spyOn(props.bridge, "worldKeepAwakeSet").mockImplementationOnce(() => new Promise((resolve) => { resolveSet = resolve; }));
  render(<WorldProcessingSettings {...props} />);
  const user = userEvent.setup();
  const toggle = await screen.findByRole("checkbox", { name: keepAwakeLabel });
  expect(toggle).not.toBeChecked();
  expect(screen.getByText(/Applies to every Loupist, and only while plugged in/)).toHaveTextContent("closing the lid still puts the computer to sleep");
  await user.click(toggle);
  expect(set).toHaveBeenCalledExactlyOnceWith({ enabled: true });
  expect(toggle).toBeDisabled();
  await act(async () => resolveSet(keepAwake({ enabled: true, active: true, remaining: 1 })));
  expect(toggle).toBeChecked();
  expect(toggle).toBeEnabled();
  expect(screen.getByRole("status")).toHaveTextContent("Keeping this computer awake · 1 source left");
  expect(screen.queryByText(/Unsaved changes/)).toBeNull();
  expect(screen.getByRole("button", { name: "Save processing settings" })).toBeDisabled();
  expect(save).not.toHaveBeenCalled();
  set.mockRejectedValueOnce(new Error("Settings are read-only"));
  await user.click(toggle);
  expect(await screen.findByRole("alert")).toHaveTextContent("Settings are read-only");
  expect(autoProcess()).not.toBeChecked();
});

it("shows how many sources keep the computer awake and when battery power lets it sleep", async () => {
  const props = setup();
  const get = vi.spyOn(props.bridge, "worldKeepAwakeGet").mockResolvedValueOnce(keepAwake({ enabled: true, active: true, remaining: 1234 })).mockResolvedValue(keepAwake({ enabled: true, onBattery: true, remaining: 1234 }));
  vi.useFakeTimers();
  try {
    render(<WorldProcessingSettings {...props} />);
    // Settings load first; the keep-awake read follows.
    await act(async () => {});
    await act(async () => {});
    expect(get).toHaveBeenCalledOnce();
    expect(screen.getByRole("status")).toHaveTextContent("Keeping this computer awake · 1,234 sources left");
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(get).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/Keeping this computer awake/)).toBeNull();
    expect(screen.getByText("On battery power, so this computer can sleep as usual.")).toBeVisible();
  } finally { vi.useRealTimers(); }
});

it("offers Read now for a Source waiting on a plan limit", async () => {
  const props = setup();
  const catalog = await props.bridge.knowledgeCatalog({ loupistId: props.loupistId });
  const source = catalog.sources.find(item => item.kind === "source") ?? catalog.sources[0];
  if (!source) throw new Error("fixture has no source");
  vi.spyOn(props.bridge, "knowledgeCatalog").mockResolvedValue({
    ...catalog,
    sources: [{ ...source, objects: [{ id: "held", title: "Quarterly filing", processing: { jobId: "held-job", status: "queued", error: null, hold: { cause: "plan_limit" } } }] }],
  });
  const retry = vi.spyOn(props.bridge, "knowledgeGraphRetrySource").mockResolvedValue({
    jobId: "held-job", loupistId: props.loupistId, worldRecordId: "world", worldRevisionId: "rev", status: "queued", payloadDigest: "digest", createdAtMs: 1, hostMayRedrive: false,
  });
  render(<WorldProcessingSettings {...props} />);
  expect(await screen.findByText(/Your AI plan's limit was reached/)).toBeVisible();
  await userEvent.setup().click(screen.getByRole("button", { name: "Read now" }));
  await waitFor(() => expect(retry).toHaveBeenCalledWith({ loupistId: props.loupistId, recordId: source.recordId }));
});

it("resolves a listing by name and lets me pick between similar names without changing saved aliases or identifiers", async () => {
  const props = setup();
  const saved = await props.bridge.knowledgeGraphSettingsGet({ loupistId: props.loupistId });
  const existing = { name: "A;B", aliases: ["A | B"], identifiers: ["007"] };
  await props.bridge.knowledgeGraphSettingsSet({ loupistId: props.loupistId, settings: { ...saved.settings, anchors: [existing] } });
  const candidate = { name: "Northwind", figi: "FIG-A", ticker: "NWA", exchange: "US", securityType: null, marketSector: null };
  const lookup = vi.spyOn(props.bridge, "assetLookup").mockResolvedValueOnce({ candidates: [candidate], savedKeyUnread: false }).mockResolvedValueOnce({
    candidates: [{ ...candidate, name: "Eastwind", figi: "FIG-B", ticker: "EWB" }, { ...candidate, name: "Eastwind", figi: "FIG-C", ticker: "EWC" }], savedKeyUnread: false,
  });
  const save = vi.spyOn(props.bridge, "knowledgeGraphSettingsSet");
  const user = userEvent.setup();
  render(<WorldProcessingSettings {...props} />);
  await user.click(await screen.findByText("Research guidance & limits"));
  const input = screen.getByRole("textbox", { name: "Key companies and topics" });
  await user.type(input, "Northwind");
  expect(lookup).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Search listings" }));
  await screen.findByText("Northwind");
  await user.type(input, "Eastwind");
  await user.click(screen.getByRole("button", { name: "Search listings" }));
  await user.click(await screen.findByRole("button", { name: /Eastwind.*EWC/ }));
  await user.click(screen.getByRole("button", { name: "Save processing settings" }));
  expect(save).toHaveBeenCalledExactlyOnceWith({ loupistId: props.loupistId, settings: {
    ...saved.settings, anchors: [existing, { name: "Northwind", aliases: [], identifiers: ["NWA", "FIG-A"] }, { name: "Eastwind", aliases: [], identifiers: ["EWC", "FIG-C"] }],
  } });
});

it("keeps the pending name at the 200-anchor limit in both languages", async () => {
  const props = setup();
  const saved = await props.bridge.knowledgeGraphSettingsGet({ loupistId: props.loupistId });
  const anchors = Array.from({ length: 200 }, (_, i) => ({ name: `Topic ${i}` }));
  vi.spyOn(props.bridge, "knowledgeGraphSettingsGet").mockResolvedValue({ ...saved, settings: { ...saved.settings, anchors } });
  const save = vi.spyOn(props.bridge, "knowledgeGraphSettingsSet");
  const user = userEvent.setup();
  render(<WorldProcessingSettings {...props} />);
  await user.click(await screen.findByText("Research guidance & limits"));
  const input = screen.getByRole("textbox", { name: "Key companies and topics" });
  fireEvent.change(input, { target: { value: "New topic" } });
  await user.click(screen.getByRole("button", { name: "Use “New topic” as typed" }));
  expect(screen.getByRole("alert")).toHaveTextContent("Use no more than 200 entries");
  await inKorean(async () => expect(screen.getByRole("alert")).toHaveTextContent("핵심 기업·주제는 200개까지"));
  expect(input).toHaveValue("New topic");
  expect(save).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Remove Topic 0" }));
  await user.click(screen.getByRole("button", { name: "Use “New topic” as typed" }));
  await user.click(screen.getByRole("button", { name: "Save processing settings" }));
  expect(save.mock.lastCall?.[0].settings.anchors).toEqual([...anchors.slice(1), { name: "New topic", aliases: [], identifiers: [] }]);
});

it("explains why Save is disabled while text sits in Key companies and topics", async () => {
  const props = setup();
  const user = userEvent.setup();
  render(<WorldProcessingSettings {...props} />);
  await user.click(await screen.findByText("Research guidance & limits"));
  await user.type(screen.getByRole("textbox", { name: "Key companies and topics" }), "Nordlys");
  expect(screen.getByRole("button", { name: "Save processing settings" })).toBeDisabled();
  expect(screen.getByText(/Add or clear “Nordlys”/)).toBeVisible();
});

it("runs out-of-form bulk retry without submitting settings, keeps unsaved drafts and retry report, and flattens anchor rows", async () => {
  const props = setup();
  const saved = await props.bridge.knowledgeGraphSettingsGet({ loupistId: props.loupistId });
  await props.bridge.knowledgeGraphSettingsSet({ loupistId: props.loupistId, settings: { ...saved.settings, anchors: [{ name: "Samsung", aliases: ["삼성"], identifiers: ["005930"] }] } });
  const catalog = await props.bridge.knowledgeCatalog({ loupistId: props.loupistId });
  const stoppedRecord = {
    ...catalog.sources[0]!,
    recordId: "stopped-rec",
    objects: [{ id: "stopped-obj", title: "Stopped Q3 filing", processing: { jobId: "job-s", status: "paused_budget", error: null, retryable: true } }],
  };
  const quietRecord = {
    ...catalog.sources[0]!,
    recordId: "stopped-rec",
    objects: [{ id: "stopped-obj", title: "Stopped Q3 filing", processing: { jobId: "job-s", status: "queued", error: null, retryable: false } }],
  };
  const catSpy = vi.spyOn(props.bridge, "knowledgeCatalog")
    .mockResolvedValueOnce({ ...catalog, sources: [stoppedRecord] }) // HeldSources
    .mockResolvedValueOnce({ ...catalog, sources: [stoppedRecord] }) // StoppedSourcesRecovery initial
    .mockResolvedValueOnce({ ...catalog, sources: [stoppedRecord] }) // ContinueStoppedSources pre-flight
    .mockResolvedValue({ ...catalog, sources: [quietRecord] }); // Post-retry refresh
  const retrySources = vi.spyOn(props.bridge, "knowledgeGraphRetrySources").mockResolvedValue({ continued: 1, skipped: 0 });
  const save = vi.spyOn(props.bridge, "knowledgeGraphSettingsSet");
  const user = userEvent.setup();
  const { container } = render(<WorldProcessingSettings {...props} />);
  await user.click(await screen.findByText("Research guidance & limits"));
  // Zero nested <details> inside the maintenance disclosure (AnchorEntities uses inline button toggle).
  const maintenance = container.querySelector<HTMLDetailsElement>("[data-world-maintenance]")!;
  expect(maintenance.querySelector("details")).toBeNull();
  await user.type(screen.getByLabelText("Research focus"), "Keep unsaved focus");
  const stoppedSection = await screen.findByRole("region", { name: "Stopped sources" });
  expect(stoppedSection.closest("form")).toBeNull();
  await user.click(within(stoppedSection).getByRole("button", { name: "Re-read 1 source" }));
  expect(retrySources).toHaveBeenCalledOnce();
  expect(await within(stoppedSection).findByText("Queued 1 · Skipped 0")).toBeVisible();
  expect(save).not.toHaveBeenCalled();
  expect(screen.getByLabelText("Research focus")).toHaveValue("Keep unsaved focus");
  expect(catSpy.mock.calls.length).toBeGreaterThanOrEqual(4);
});
