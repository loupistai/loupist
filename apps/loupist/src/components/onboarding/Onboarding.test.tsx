import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { App } from "@/App";
import { MockLoupistBridge } from "@/bridge/mockBridge";

async function fresh(connected = true) {
  const bridge = new MockLoupistBridge({ delay_ms: 0, notice_acknowledged_version: 0 });
  for (const loupist of await bridge.loupistList()) await bridge.loupistDelete({ loupist_id: loupist.id });
  if (!connected) for (const provider of (await bridge.modelCatalogGet()).providers) await bridge.providerDisconnect(provider.id);
  return bridge;
}
async function start(bridge: MockLoupistBridge) {
  const user = userEvent.setup(); render(<App bridge={bridge} />);
  await user.click(await screen.findByRole("checkbox", { name: "I understand" }));
  await user.click(await screen.findByRole("button", { name: "Get started" })); return user;
}

/** The template step's Continue, then the name step's Create. */
const createLoupist = async (user: ReturnType<typeof userEvent.setup>) => {
  if (!screen.queryByRole("button", { name: "Create Loupist" })) await user.click(await screen.findByRole("button", { name: "Continue" }));
  await user.click(await screen.findByRole("button", { name: "Create Loupist" }));
};

it("offers the presets after connecting and creates the Loupist from the chosen one", async () => {
  const bridge = await fresh();
  const create = vi.spyOn(bridge, "loupistCreate");
  const user = await start(bridge);
  expect(screen.getByRole("button", { name: /Watchlist research/ })).toHaveAttribute("aria-pressed", "true");
  await user.click(screen.getByRole("button", { name: /Semiconductors/ }));
  await user.click(screen.getByRole("button", { name: "Continue" }));
  expect(screen.getByRole("heading", { name: "Name your Loupist" })).toBeVisible();
  expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Chip Loupist");
  expect(within(screen.getByRole("group", { name: "Face color" })).getByRole("button", { name: "Teal", pressed: true })).toBeVisible();
  expect(create).not.toHaveBeenCalled();
  await createLoupist(user);
  expect(await screen.findByRole("textbox", { name: "Message Loupist" })).toBeEnabled();
  expect(create).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ template: "semiconductors", name: "Chip Loupist" }));
});

it("keeps the name and Custom focus when going back to inspect another template", async () => {
  const bridge = await fresh();
  const create = vi.spyOn(bridge, "loupistCreate");
  const user = await start(bridge);
  const next = () => user.click(screen.getByRole("button", { name: "Continue" }));
  const back = () => user.click(screen.getByRole("button", { name: "Back" }));
  const choose = (name: RegExp) => user.click(screen.getByRole("button", { name }));
  await choose(/^Custom/);
  await user.type(screen.getByRole("textbox", { name: "Focus" }), "Municipal debt");
  await next();
  await user.type(screen.getByRole("textbox", { name: "Name" }), "Civic research");
  await back();
  await choose(/^Semiconductors/);
  await next();
  expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Civic research");
  await back();
  await choose(/^Custom/);
  expect(screen.getByRole("textbox", { name: "Focus" })).toHaveValue("Municipal debt");
  await createLoupist(user);
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ template: "custom", name: "Civic research", focus: "Municipal debt" }));
});

it("moves focus to each new step's heading, forward and back", async () => {
  const user = await start(await fresh(false));
  expect(screen.getByRole("heading", { name: "Connect your AI account" })).toHaveFocus();
  await user.click(screen.getByRole("button", { name: "Look around first" }));
  expect(screen.getByRole("heading", { name: "Create your first Loupist" })).toHaveFocus();
  expect(screen.getByText("Choose what it researches: the closest template, or Custom to describe your own.")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Continue" }));
  expect(screen.getByRole("heading", { name: "Name your Loupist" })).toHaveFocus();
  await user.click(screen.getByRole("button", { name: "Back" }));
  expect(screen.getByRole("heading", { name: "Create your first Loupist" })).toHaveFocus();
});

it("creates the default Bot and lets the user ask immediately", async () => {
  const bridge = await fresh();
  const create = vi.spyOn(bridge, "loupistCreate");
  const schedule = vi.spyOn(bridge, "scheduledTaskFromPreset");
  await createLoupist(await start(bridge));
  expect(await screen.findByRole("textbox", { name: "Message Loupist" })).toBeEnabled();
  expect(create).toHaveBeenCalledTimes(1);
  expect(schedule).not.toHaveBeenCalled();
});

it("allows retry after creating the default Bot fails", async () => {
  const bridge = await fresh();
  vi.spyOn(bridge, "loupistCreate").mockRejectedValueOnce(new Error("Storage unavailable"));
  const user = await start(bridge);
  await createLoupist(user);
  expect(await screen.findByRole("alert")).toHaveTextContent("Storage unavailable");
  await createLoupist(user);
  expect(await screen.findByRole("textbox", { name: "Message Loupist" })).toBeEnabled();
});

it("cancels OAuth, ignores its stale completion, and retries provider errors", async () => {
  const bridge = await fresh(false); const catalog = await new MockLoupistBridge({ delay_ms: 0 }).modelCatalogGet();
  let resolve!: (value: typeof catalog) => void;
  const pending = new Promise<typeof catalog>(done => { resolve = done; });
  const connect = vi.spyOn(bridge, "providerConnect").mockReturnValueOnce(pending).mockRejectedValueOnce(new Error("Sign-in expired"));
  const cancel = vi.spyOn(bridge, "providerConnectCancel").mockResolvedValue();
  const user = await start(bridge);
  expect(screen.queryByRole("button", { name: "New Loupist" })).toBeNull();
  await user.click(screen.getByRole("button", { name: /^Continue with ChatGPT/ }));
  expect(connect).toHaveBeenLastCalledWith("openai", expect.any(Function));
  expect(screen.getByRole("status")).toHaveTextContent("Finish signing in to ChatGPT in your browser");
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(cancel).toHaveBeenCalledTimes(1);
  await act(async () => { resolve(catalog); await pending; });
  expect(screen.queryByText(/Connected to/)).toBeNull();
  await user.click(screen.getByRole("button", { name: /^Continue with ChatGPT/ }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Sign-in expired");
  await user.click(screen.getByRole("button", { name: "Try again" }));
  await createLoupist(user);
  expect(await screen.findByRole("textbox", { name: "Message Loupist" })).toBeVisible();
  expect(connect).toHaveBeenCalledTimes(3);
});

it("imports an existing folder from the full-window wizard and opens its Chat", async () => {
  const bridge = await fresh();
  vi.spyOn(bridge, "loupistChooseFolder").mockResolvedValue("/Users/research/Imported Loupist");
  const imported = vi.spyOn(bridge, "loupistImport");
  const user = userEvent.setup(); render(<App bridge={bridge} />);
  await user.click(await screen.findByRole("checkbox", { name:"I understand" }));
  await user.click(screen.getByRole("button", { name: "Already have a Loupist folder? Import it" }));
  const dialog = await screen.findByRole("dialog", { name: "Import a Loupist" });
  await user.click(within(dialog).getByRole("button", { name: "Choose folder" }));
  await user.click(await within(dialog).findByRole("checkbox"));
  await user.click(within(dialog).getByRole("button", { name: "Import" }));
  await waitFor(() => expect(imported).toHaveBeenCalledWith({ workspace_path: "/Users/research/Imported Loupist" }));
  expect(await screen.findByRole("textbox", { name: "Message Loupist" })).toBeVisible();
  // The imported Loupist opens in its Bot, which greets before the user writes.
  expect(await screen.findByRole("region", { name: / greets you$/ })).toBeVisible();
});

it("gates welcome on acknowledgment and persists the version when onboarding completes", async () => {
  const bridge = await fresh();
  const acknowledge = vi.spyOn(bridge, "noticeAcknowledge");
  const user = userEvent.setup(); render(<App bridge={bridge} />);
  const startButton = await screen.findByRole("button", { name: "Get started" });
  expect(startButton).toBeDisabled();
  expect(screen.getByRole("checkbox", { name: "I understand" })).not.toBeChecked();
  await user.click(screen.getByRole("checkbox", { name: "I understand" }));
  await user.click(startButton);
  await createLoupist(user);
  await waitFor(() => expect(acknowledge).toHaveBeenCalledTimes(1));
});

it("keeps acknowledgment required if saving at onboarding completion fails", async () => {
  const bridge = await fresh();
  const create = vi.spyOn(bridge, "loupistCreate");
  vi.spyOn(bridge, "noticeAcknowledge").mockRejectedValueOnce(new Error("Storage unavailable"));
  const user = await start(bridge);
  await createLoupist(user);
  const dialog = await screen.findByRole("dialog", { name: "Before you start" });
  await waitFor(() => expect(within(dialog).getByRole("checkbox")).toBeEnabled());
  expect(within(dialog).getByRole("button", { name: "Continue" })).toBeDisabled();
  await user.click(within(dialog).getByRole("checkbox"));
  await user.click(within(dialog).getByRole("button", { name: "Continue" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Before you start" })).toBeNull());
  expect(await bridge.noticeSettingsGet()).toEqual({ notice_acknowledged_version: 1 });
  expect(create).toHaveBeenCalledTimes(1);
});

it("lets a user without an AI account look around first, and goes back between steps", async () => {
  const bridge = await fresh(false);
  const acknowledge = vi.spyOn(bridge, "noticeAcknowledge");
  const user = await start(bridge);
  expect(screen.getByRole("heading", { name: "Connect your AI account" })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Back" }));
  expect(screen.getByRole("checkbox", { name: "I understand" })).toBeChecked();
  await user.click(screen.getByRole("button", { name: "Get started" }));
  await user.click(screen.getByRole("button", { name: "Look around first" }));
  expect(screen.getByRole("heading", { name: "Create your first Loupist" })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Continue" }));
  expect(screen.getByText(/reads saved sources in the background automatically to build its World/)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Back" }));
  expect(screen.getByRole("heading", { name: "Create your first Loupist" })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Back" }));
  expect(screen.getByRole("heading", { name: "Connect your AI account" })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Look around first" }));
  await createLoupist(user);
  expect(await screen.findByRole("button", { name: "No AI account" })).toBeVisible();
  await waitFor(() => expect(acknowledge).toHaveBeenCalledTimes(1));
});

it("leaves the name step on the first Create without an AI account when the notice reply arrives before React's effects", async () => {
  const bridge = await fresh(false);
  const create = vi.spyOn(bridge, "loupistCreate");
  const user = await start(bridge);
  await user.click(screen.getByRole("button", { name: "Look around first" }));
  await user.click(screen.getByRole("button", { name: /^US big tech/ }));
  await user.click(screen.getByRole("button", { name: "Continue" }));
  // As in a WKWebView window: the notice save's reply is handled right after the commit
  // that shows the new Loupist, before React runs that commit's effects.
  const acknowledge = bridge.noticeAcknowledge.bind(bridge);
  vi.spyOn(bridge, "noticeAcknowledge").mockImplementation(() => new Promise(resolve => {
    const created = () => screen.queryByRole("button", { name: "Saving…" });
    if (created()) return resolve(acknowledge());
    const observer = new MutationObserver(() => {
      if (!created()) return;
      observer.disconnect();
      resolve(acknowledge());
    });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
  }));
  // React yields to the host after each task, as it does once a commit outlasts its 5 ms slice.
  let clock = performance.now();
  const now = vi.spyOn(performance, "now").mockImplementation(() => (clock += 10));
  try {
    await user.click(screen.getByRole("button", { name: "Create Loupist" }));
    expect(await screen.findByRole("button", { name: "No AI account" }, { timeout: 5_000 })).toBeVisible();
  } finally {
    now.mockRestore();
  }
  expect(screen.queryByRole("button", { name: "Save and continue" })).toBeNull();
  expect(create).toHaveBeenCalledTimes(1);
});

it("opens the app with the notice gate when saving the notice fails without an AI account", async () => {
  const bridge = await fresh(false);
  vi.spyOn(bridge, "noticeAcknowledge").mockRejectedValueOnce(new Error("Storage unavailable"));
  const user = await start(bridge);
  await user.click(screen.getByRole("button", { name: "Look around first" }));
  await createLoupist(user);
  const dialog = await screen.findByRole("dialog", { name: "Before you start" });
  expect(screen.queryByRole("button", { name: "Save and continue" })).toBeNull();
  await waitFor(() => expect(within(dialog).getByRole("checkbox")).toBeEnabled());
  await user.click(within(dialog).getByRole("checkbox"));
  await user.click(within(dialog).getByRole("button", { name: "Continue" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Before you start" })).toBeNull());
  expect(await bridge.noticeSettingsGet()).toEqual({ notice_acknowledged_version: 1 });
  expect(screen.getByRole("button", { name: "No AI account" })).toBeVisible();
});

it("follows a template's starter by name once the first Loupist is created", async () => {
  const bridge = await fresh();
  const follow = vi.spyOn(bridge, "assetFollowName");
  const user = await start(bridge);
  await user.click(screen.getByRole("button", { name: /^Crypto/ }));
  await user.click(screen.getByRole("button", { name: "Follow Bitcoin" }));
  expect(screen.getByRole("button", { name: "Follow Bitcoin" })).toHaveAttribute("aria-pressed", "true");
  // No Loupist exists yet: nothing is followed until it is.
  expect(follow).not.toHaveBeenCalled();
  await createLoupist(user);
  await waitFor(() => expect(follow).toHaveBeenCalledWith({ loupistId: expect.any(String), name: "Bitcoin" }));
  expect(follow).toHaveBeenCalledTimes(1);
});

it("asks for a name when a Loupist already exists, instead of keeping the folder's name", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0, notice_acknowledged_version: 0 });
  for (const loupist of await bridge.loupistList()) await bridge.loupistDelete({ loupist_id: loupist.id });
  // The development seed registers a folder, and the host names it after the folder.
  const seeded = await bridge.loupistImport({ workspace_path: "/tmp/e2e/workspace" });
  expect(seeded.name).toBe("workspace");
  // A seeded Loupist without a stored face shows one derived from its id; fix it so choosing Orchid is always a change.
  await bridge.loupistProfileUpdate({ loupistId: seeded.id, avatar: "loupist-01" });
  // A new profile with a Loupist but no AI account and no acknowledged notice opens onboarding.
  for (const provider of (await bridge.modelCatalogGet()).providers) await bridge.providerDisconnect(provider.id);
  const update = vi.spyOn(bridge, "loupistProfileUpdate");
  const user = await start(bridge);
  await user.click(screen.getByRole("button", { name: "Look around first" }));
  expect(screen.getByRole("heading", { name: "Name your Loupist" })).toBeVisible();
  const name = screen.getByRole("textbox", { name: "Name" });
  expect(name).toHaveValue("Watchlist Loupist");
  await user.clear(name); await user.type(name, "Rates desk");
  await user.click(within(screen.getByRole("group", { name: "Face color" })).getByRole("button", { name: "Orchid" }));
  await user.click(screen.getByRole("button", { name: "Save and continue" }));
  await waitFor(() => expect(update).toHaveBeenCalledWith({ loupistId: seeded.id, name: "Rates desk", avatar: "loupist-08" }));
  expect(await screen.findByRole("textbox", { name: "Message Loupist" })).toBeVisible();
  expect((await bridge.loupistList()).find(item => item.id === seeded.id)?.name).toBe("Rates desk");
  expect(screen.queryByText("workspace")).toBeNull();
});

it("shows accurate dynamic step progress for 4-step and skipped 3-step paths", async () => {
  const unconnected = await fresh(false);
  const user1 = userEvent.setup();
  const view1 = render(<App bridge={unconnected} />);
  expect(await screen.findByText("Step 1 of 4")).toBeVisible();
  await user1.click(screen.getByRole("checkbox", { name: "I understand" }));
  await user1.click(screen.getByRole("button", { name: "Get started" }));
  expect(screen.getByText("Step 2 of 4")).toBeVisible();
  await user1.click(screen.getByRole("button", { name: "Look around first" }));
  expect(screen.getByText("Step 3 of 4")).toBeVisible();
  await user1.click(screen.getByRole("button", { name: "Continue" }));
  expect(screen.getByText("Step 4 of 4")).toBeVisible();
  view1.unmount();

  const connected = await fresh(true);
  const user2 = userEvent.setup();
  render(<App bridge={connected} />);
  expect(await screen.findByText("Step 1 of 3")).toBeVisible();
  await user2.click(screen.getByRole("checkbox", { name: "I understand" }));
  await user2.click(screen.getByRole("button", { name: "Get started" }));
  expect(screen.getByText("Step 2 of 3")).toBeVisible();
  await user2.click(screen.getByRole("button", { name: "Continue" }));
  expect(screen.getByText("Step 3 of 3")).toBeVisible();
});

it("reports failed starter follows without duplicating the Loupist and retries only the failed starter (P2-09)", async () => {
  const bridge = await fresh(true);
  const create = vi.spyOn(bridge, "loupistCreate");
  let failEthOnce = true;
  const originalFollow = bridge.assetFollowName.bind(bridge);
  const follow = vi.spyOn(bridge, "assetFollowName").mockImplementation(async (request) => {
    if (request.name === "Ethereum" && failEthOnce) {
      failEthOnce = false;
      throw new Error("Temporary quote outage");
    }
    return originalFollow(request);
  });

  const user = await start(bridge);
  await user.click(screen.getByRole("button", { name: /^Crypto/ }));
  await user.click(screen.getByRole("button", { name: "Follow Bitcoin" }));
  await user.click(screen.getByRole("button", { name: "Follow Ethereum" }));
  await user.click(screen.getByRole("button", { name: "Follow Solana" }));
  await createLoupist(user);

  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("Couldn't add to Following: Ethereum.");
  // Visited wizard path must stay frozen at Step 3 of 3 even after parent publishes the new Loupist!
  expect(screen.getByText("Step 3 of 3")).toBeVisible();
  expect(create).toHaveBeenCalledTimes(1);
  expect(follow).toHaveBeenCalledTimes(3);

  await user.click(screen.getByRole("button", { name: "Retry adding" }));
  expect(await screen.findByRole("textbox", { name: "Message Loupist" })).toBeEnabled();
  expect(create).toHaveBeenCalledTimes(1);
  expect(follow).toHaveBeenCalledTimes(4);
  expect(follow.mock.calls[3]?.[0]).toEqual({ loupistId: expect.any(String), name: "Ethereum" });
});

it("keeps the New Loupist dialog open on starter follow failure and retries only the failed starter (P2-09)", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const create = vi.spyOn(bridge, "loupistCreate");
  let failEthOnce = true;
  const originalFollow = bridge.assetFollowName.bind(bridge);
  const follow = vi.spyOn(bridge, "assetFollowName").mockImplementation(async (request) => {
    if (request.name === "Ethereum" && failEthOnce) {
      failEthOnce = false;
      throw new Error("Temporary quote outage");
    }
    return originalFollow(request);
  });

  const user = userEvent.setup();
  render(<App bridge={bridge} />);
  await screen.findByRole("textbox", { name: "Message Loupist" });
  await user.click(screen.getByTestId("loupist-header-identity"));
  await user.click(await screen.findByRole("menuitem", { name: "New Loupist" }));
  const dialog = await screen.findByRole("dialog", { name: "New Loupist" });
  await user.click(within(dialog).getByRole("button", { name: /^Crypto/ }));
  await user.click(within(dialog).getByRole("button", { name: "Follow Bitcoin" }));
  await user.click(within(dialog).getByRole("button", { name: "Follow Ethereum" }));
  await user.click(within(dialog).getByRole("button", { name: "Follow Solana" }));
  await user.click(within(dialog).getByRole("button", { name: "Create Loupist" }));

  const alert = await within(dialog).findByRole("alert");
  expect(alert).toHaveTextContent("Couldn't add to Following: Ethereum.");
  expect(create).toHaveBeenCalledTimes(1);
  expect(follow).toHaveBeenCalledTimes(3);

  await user.click(within(dialog).getByRole("button", { name: "Retry adding" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "New Loupist" })).toBeNull());
  expect(create).toHaveBeenCalledTimes(1);
  expect(follow).toHaveBeenCalledTimes(4);
  expect(follow.mock.calls[3]?.[0]).toEqual({ loupistId: expect.any(String), name: "Ethereum" });
});
