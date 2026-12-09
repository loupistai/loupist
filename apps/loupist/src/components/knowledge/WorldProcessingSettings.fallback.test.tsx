import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import type { ModelCatalog } from "../../types";
import { WorldProcessingSettings } from "./WorldProcessingSettings";

const longAnchor = "서울특별시중구을지로".repeat(12);

function withFailover(catalog: ModelCatalog): ModelCatalog {
  const next = structuredClone(catalog);
  const openai = next.providers.find(provider => provider.id === "openai")!;
  openai.status = { ...openai.status, state: "needs_reconnect" };
  const xai = next.providers.find(provider => provider.id === "xai")!;
  xai.credential_source = "saved";
  xai.supports_isolated_inference = true;
  xai.status = { ...xai.status, state: "connected", credential_kind: "environment", notice: null };
  const gemini = next.providers.find(provider => provider.id === "google")!;
  gemini.credential_source = "saved";
  gemini.supports_isolated_inference = false;
  gemini.status = { ...gemini.status, state: "connected", credential_kind: "api_key", notice: null };
  next.models.push({ ...next.models[0], id: "xai/grok", provider: "xai", model: "grok", name: "Grok",
    thinking_levels: ["low"], run_controls: [{ id: "service", label: "Service", default_choice: "standard",
      choices: [{ id: "standard", label: "Standard", description: "" }] }] });
  return next;
}

async function renderStalled(choice: "recommended" | "chosen" = "recommended") {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const catalog = withFailover(await bridge.modelCatalogGet());
  vi.spyOn(bridge, "modelCatalogGet").mockResolvedValue(catalog);
  const read = bridge.knowledgeGraphSettingsGet.bind(bridge);
  vi.spyOn(bridge, "knowledgeGraphSettingsGet").mockImplementation(async (request) => {
    const view = await read(request);
    return {
      ...view,
      readiness: { ...view.readiness, status: "provider_disconnected", note: "account_waiting" },
      settings: {
        ...view.settings,
        worldModelChoice: choice,
        anchors: [{ name: longAnchor, aliases: [], identifiers: [] }],
      },
    };
  });
  const setDefaults = vi.spyOn(bridge, "worldDefaultsSet");
  const save = vi.spyOn(bridge, "knowledgeGraphSettingsSet");
  render(<WorldProcessingSettings bridge={bridge} loupistId="loupist-quality" active onChanged={vi.fn()} />);
  await screen.findByRole("button", { name: /Use xAI for this Loupist · Metered/ });
  return { setDefaults, save };
}

it("discloses environment-key billing and scopes a switch from Recommended to one Loupist", async () => {
  const user = userEvent.setup();
  const { setDefaults, save } = await renderStalled();
  expect(screen.getByText(/Follows the app default/)).toBeVisible();
  expect(screen.getByText("Connected chat-only accounts are not used for World building.")).toBeVisible();
  expect(screen.getByText("This Loupist’s World requests can incur usage charges on a metered account.")).toBeVisible();
  expect(document.querySelector("span.anchor-clip")).toHaveAttribute("title", longAnchor);
  expect(document.querySelector("button.anchor-clip")).toHaveAttribute("aria-label", `Remove ${longAnchor}`);
  await user.click(screen.getByRole("button", { name: /Use xAI for this Loupist · Metered/ }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ loupistId: "loupist-quality", settings: expect.objectContaining({ worldModelChoice: "chosen", helperModelProfileId: "xai/grok" }) })));
  expect(setDefaults).not.toHaveBeenCalled();
});

it("pins the chosen Loupist to the failover provider's World model", async () => {
  const user = userEvent.setup();
  const { setDefaults, save } = await renderStalled("chosen");
  expect(screen.getByText("Override for this Loupist")).toBeVisible();
  await user.click(screen.getByRole("button", { name: /Use xAI for this Loupist · Metered/ }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({
    loupistId: "loupist-quality",
    settings: expect.objectContaining({ worldModelChoice: "chosen", helperModelProfileId: "xai/grok", thinkingLevel: "low", runOptions: { service: "standard" } }),
  })));
  expect(setDefaults).not.toHaveBeenCalled();
});
