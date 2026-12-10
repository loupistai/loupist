import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import type { ConfiguredModel, ModelProviderOption, ProviderStatusView } from "../../types";
import { ProviderCard } from "./ProviderCard";

const NOW = Date.UTC(2026, 10, 1, 12, 0);
const status = (overrides: Partial<ProviderStatusView> = {}): ProviderStatusView => ({
  state: "connected", credential_kind: "plan", notice: null, last_limit_at_ms: null, connected_at_ms: Date.UTC(2026, 9, 31, 9, 0),
  used_by: { schedules: 0, chat_default: false, world_models: 0 }, ...overrides,
});
const option = (id: string, overrides: Partial<ModelProviderOption> = {}): ModelProviderOption => ({
  id, label: id === "openai" ? "ChatGPT" : id === "anthropic" ? "Anthropic" : "Google Gemini", credential_label: "", description: "",
  api_key: true, oauth: id === "openai" ? { label: "Continue" } : null, credential_source: "saved", recommended: false,
  group: id === "openai" ? "sign_in" : "api_key", console_url: null, sign_in_flow: id === "openai" ? "browser" : null,
  billing_note: id === "openai" ? "chatgpt_plan" : null, supports_isolated_inference: true, status: status(), ...overrides,
});
const model: ConfiguredModel = {
  id: "openai/gpt-6.1-sol", name: "GPT-6.1 Sol", provider: "openai", model: "gpt-6.1-sol", input: ["text"], reasoning: true,
  context_window: 272_000, max_tokens: 128_000, thinking_levels: ["medium"], thinking_level_map: {}, run_controls: [], credential_source: "saved",
};

function renderCard(props: Partial<ComponentProps<typeof ProviderCard>> & { option: ModelProviderOption }) {
  const handlers = { onReload: vi.fn(), onConnect: vi.fn(), onOpenUsage: vi.fn(), onRemove: vi.fn(), onSetVisibility: vi.fn(), onSetAllVisible: vi.fn() };
  render(<ul><ProviderCard models={[model]} hiddenModels={new Set()} chatModel={null} loading={false} removing={false} loadError={null}
    locked={false} reloadDisabled={false} visibilityBusyId={null} now={NOW} {...handlers} {...props} /></ul>);
  return { card: screen.getByRole("article"), ...handlers };
}

it("shows a ChatGPT sign-in as Connected with its date, the plan line and Chat's model, never an account name", async () => {
  const user = userEvent.setup();
  const { card, onOpenUsage, onConnect } = renderCard({ option: option("openai") });
  expect(within(card).getByRole("heading", { name: "ChatGPT" })).toBeInTheDocument();
  expect(card).toHaveTextContent("Connected");
  // The card's heading names ChatGPT; the line under it does not repeat the name.
  expect(card).toHaveTextContent("Signed in since Oct 31, 2026");
  expect(card).not.toHaveTextContent("Signed in with");
  expect(card).toHaveTextContent("Using your ChatGPT plan");
  // Auto is not repeated on every card.
  expect(card).not.toHaveTextContent("Chat default");
  expect(card.querySelector(".connect-state-dot")).toHaveAttribute("aria-hidden", "true");
  await user.click(within(card).getByRole("button", { name: "Manage usage" }));
  expect(onOpenUsage).toHaveBeenCalledWith("openai");
  await user.click(within(card).getByRole("button", { name: "More actions for ChatGPT" }));
  await user.click(await screen.findByRole("menuitem", { name: "Reconnect…" }));
  expect(onConnect).toHaveBeenCalledWith({ kind: "provider", provider: "openai", method: "sign_in" });
});

it("names the key, the local server and an Anthropic key by credential", async () => {
  const user = userEvent.setup();
  const key = renderCard({ option: option("google", { status: status({ credential_kind: "api_key" }) }), chatModel: undefined });
  expect(key.card).toHaveTextContent("API key saved on this computer");
  expect(key.card).not.toHaveTextContent("Chat default");
  await user.click(within(key.card).getByRole("button", { name: "More actions for Google Gemini" }));
  await user.click(await screen.findByRole("menuitem", { name: "Change key…" }));
  expect(key.onConnect).toHaveBeenCalledWith({ kind: "provider", provider: "google", method: "api_key" });
  document.body.innerHTML = "";

  const custom = { id: "custom-ollama", name: "Ollama", base_url: "http://localhost:11434/v1", api: "openai-completions" as const, model_ids: ["qwen3:32b"], credential_source: "saved" as const, status: status({ credential_kind: "local" }) };
  const local = renderCard({ option: { ...option("custom-ollama", { status: status({ credential_kind: "local" }), billing_note: null }), label: "Ollama", custom } });
  expect(local.card).toHaveTextContent("Running on this computer · localhost:11434");
  document.body.innerHTML = "";

  const claude = renderCard({ option: option("anthropic", { status: status({ credential_kind: "api_key" }) }) });
  expect(within(claude.card).getByRole("heading", { name: "Anthropic" })).toBeVisible();
  expect(claude.card).toHaveTextContent("API key saved on this computer");
  expect(claude.card).not.toHaveTextContent(/extra usage|Signed in/);
  await user.click(within(claude.card).getByRole("button", { name: "More actions for Anthropic" }));
  await user.click(await screen.findByRole("menuitem", { name: "Change key…" }));
  expect(claude.onConnect).toHaveBeenCalledWith({ kind: "provider", provider: "anthropic", method: "api_key" });
});

it("turns Reconnect into the primary action when the sign-in stopped working", () => {
  const { card } = renderCard({ option: option("openai", { status: status({ state: "needs_reconnect" }) }) });
  expect(card).toHaveTextContent("Needs reconnect");
  expect(card).toHaveTextContent("Your sign-in stopped working. Reconnect to keep going. Your chats and World are safe.");
  expect(within(card).getByRole("button", { name: "Reconnect ChatGPT" })).toHaveAttribute("data-variant", "default");
});

it("shows one plan-limit notice with Manage usage, then a dated last-limit line for a week", () => {
  const limit = Date.UTC(2026, 9, 31, 15, 12);
  const { card } = renderCard({ option: option("openai", { status: status({ notice: { kind: "plan_limit", at_ms: limit }, last_limit_at_ms: limit }) }) });
  const notice = within(card).getByRole("status");
  expect(notice).toHaveTextContent(/^Reached its plan limit .+\. Background work on this account waits until a request goes through\./u);
  expect(within(notice).getByRole("button", { name: "Manage usage" })).toBeInTheDocument();
  // One Manage usage per card: the plan line above the notice does not repeat it.
  expect(within(card).getAllByRole("button", { name: "Manage usage" })).toHaveLength(1);
  document.body.innerHTML = "";

  const cleared = renderCard({ option: option("openai", { status: status({ last_limit_at_ms: limit }) }) });
  expect(cleared.card).toHaveTextContent(/Last reached its limit (Oct 31|Nov 1), 2026/u);
  expect(within(cleared.card).queryByRole("status")).toBeNull();
  document.body.innerHTML = "";

  const old = renderCard({ option: option("openai", { status: status({ last_limit_at_ms: NOW - 8 * 24 * 60 * 60 * 1000 }) }) });
  expect(old.card).not.toHaveTextContent("Last reached its limit");
});

it("routes Google Antigravity through its own sheet and hides Manage usage without a usage page", async () => {
  const user = userEvent.setup();
  const google = (statusOverrides: Partial<ProviderStatusView>, source: ModelProviderOption["credential_source"] = "saved"): ModelProviderOption =>
    option("google-antigravity", {
      label: "Google Antigravity", api_key: false, oauth: null, sign_in_flow: null, billing_note: null, group: "sign_in",
      credential_source: source, status: status(statusOverrides),
    });

  const disconnected = renderCard({ option: google({ state: "disconnected", credential_kind: "none", connected_at_ms: null, used_by: { schedules: 1, chat_default: false, world_models: 0 } }, "missing") });
  expect(disconnected.card).toHaveAttribute("data-state", "disconnected");
  await user.click(within(disconnected.card).getByRole("button", { name: "Connect" }));
  expect(disconnected.onConnect).toHaveBeenCalledWith({ kind: "google-antigravity" });
  document.body.innerHTML = "";

  const reconnect = renderCard({ option: google({ state: "needs_reconnect" }) });
  expect(reconnect.card).toHaveAttribute("data-state", "needs_reconnect");
  await user.click(within(reconnect.card).getByRole("button", { name: "Reconnect Google Antigravity" }));
  expect(reconnect.onConnect).toHaveBeenCalledWith({ kind: "google-antigravity" });
  document.body.innerHTML = "";

  const limited = renderCard({ option: google({ notice: { kind: "plan_limit", at_ms: NOW } }) });
  expect(within(limited.card).getByRole("status")).toHaveAttribute("data-notice", "plan_limit");
  expect(within(limited.card).getByRole("status")).toHaveTextContent(/Reached its plan limit/u);
  expect(within(limited.card).queryByRole("button", { name: "Manage usage" })).toBeNull();
  expect(limited.onOpenUsage).not.toHaveBeenCalled();
});

it("offers Connect and Remove for a disconnected account that schedules still use", async () => {
  const user = userEvent.setup();
  const { card, onConnect, onRemove } = renderCard({ option: option("openai", { credential_source: "missing", status: status({ state: "disconnected", credential_kind: "none", connected_at_ms: null, used_by: { schedules: 2, chat_default: false, world_models: 0 } }) }) });
  expect(card).toHaveTextContent("Disconnected");
  expect(card).toHaveTextContent("2 schedules still use this account. Connect it again so they can run.");
  await user.click(within(card).getByRole("button", { name: "Connect" }));
  expect(onConnect).toHaveBeenCalledWith({ kind: "provider", provider: "openai", method: "sign_in" });
  await user.click(within(card).getByRole("button", { name: "Remove" }));
  expect(onRemove).toHaveBeenCalled();
});

it("names chat, World and schedules that still use a disconnected account and offers to switch World", async () => {
  const user = userEvent.setup();
  const onSwitchWorld = vi.fn();
  const { card } = renderCard({
    onSwitchWorld,
    option: option("openai", { credential_source: "missing", status: status({
      state: "disconnected", credential_kind: "none", connected_at_ms: null,
      used_by: { schedules: 1, chat_default: true, world_models: 2 },
    }) }),
  });
  expect(card).toHaveTextContent("Chat still uses this account");
  expect(card).not.toHaveTextContent("Chat default:");
  expect(card).toHaveTextContent("World processing for 2 Loupists");
  expect(card).toHaveTextContent("1 schedule still uses this account.");
  await user.click(within(card).getByRole("button", { name: "Switch World" }));
  expect(onSwitchWorld).toHaveBeenCalledOnce();
});

it("lists models with their context and an In menu switch, keeping raw IDs in the tooltip", async () => {
  const user = userEvent.setup();
  const { card, onSetVisibility } = renderCard({ option: option("openai"), chatModel: model });
  expect(card).toHaveTextContent("Chat default: GPT-6.1 Sol");
  await user.click(within(card).getByRole("button", { name: /Models \(1\)/u }));
  const row = card.querySelector(".settings-model-row")!;
  expect(row).toHaveAttribute("title", "gpt-6.1-sol");
  expect(row.querySelector(".provider-model-id")).toHaveTextContent("gpt-6.1-sol");
  expect(row).toHaveTextContent("GPT-6.1 Sol");
  // The switch's name holds its visible label, In menu.
  await user.click(within(card).getByRole("switch", { name: "Show GPT-6.1 Sol in menu" }));
  expect(onSetVisibility).toHaveBeenCalledWith("openai/gpt-6.1-sol", false);
});

it("shows the OpenRouter credit line and does not read credit for another account", async () => {
  const quota = { limitUsd: 50, remainingUsd: 12.5, usageDailyUsd: 1.25, usageMonthlyUsd: 37.5, reset: null as string | null };
  const readQuota = vi.fn(async () => quota);
  const openrouter = renderCard({
    option: option("openrouter", { label: "OpenRouter", billing_note: null, status: status({ credential_kind: "api_key" }) }),
    readQuota,
  });
  expect(await within(openrouter.card).findByText("$12.50 of $50.00 left")).toBeVisible();
  expect(readQuota).toHaveBeenCalledExactlyOnceWith("openrouter");
  document.body.innerHTML = "";

  const other = vi.fn(async () => quota);
  const chatgpt = renderCard({ option: option("openai"), readQuota: other });
  await act(async () => {});
  expect(chatgpt.card.querySelector("[data-credit]")).toBeNull();
  expect(other).not.toHaveBeenCalled();
});

it("leaves the credit line off when OpenRouter has no balance to report", async () => {
  const readQuota = vi.fn(async () => null);
  const { card } = renderCard({
    option: option("openrouter", { label: "OpenRouter", billing_note: null, status: status({ credential_kind: "api_key" }) }),
    readQuota,
  });
  await act(async () => {});
  expect(card.querySelector("[data-credit]")).toBeNull();
});
