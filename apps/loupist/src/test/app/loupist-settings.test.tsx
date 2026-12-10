import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { setPreviewLanguage } from "../../i18n/useLanguage";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { chooseLoupist, selectedLoupistButton, headerAction, mainTab, openApp } from "../renderApp";

it("keeps profile, chat, learning and skills on one page with changes scoped to that Loupist", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0, userSkillsAvailable: true });
  const update = vi.spyOn(bridge, "configUpdate");
  const learning = vi.spyOn(bridge, "memoryLearningSettingsSet");
  const user = userEvent.setup();
  await openApp(bridge);
  await user.type(screen.getByRole("textbox", { name: "Message Loupist" }), "Keep this research draft");
  // Opened from the switcher, the page returns focus to the Loupist at the top of the sidebar.
  const opener = selectedLoupistButton();
  await user.click(headerAction("Loupist settings"));
  const page = await screen.findByRole("region", { name: "Loupist settings" });
  expect(screen.queryByRole("dialog", { name: "Loupist settings" })).toBeNull();
  expect(within(page).getByRole("textbox", { name: "Instructions for this Loupist" })).toBeVisible();
  await user.click(within(page).getByRole("button", { name: "Chat defaults" }));
  expect(within(page).queryByRole("combobox", { name: "Settings apply to" })).toBeNull();
  await user.click(await within(page).findByRole("switch", { name: "Remember new conversations" }));
  await waitFor(() => expect(update).toHaveBeenCalledWith(expect.objectContaining({
    scope: { kind: "project", loupistId: "loupist-quality" },
    set: { chat: { use_memory: false, update_memory: false } },
  })));
  await user.click(within(page).getByRole("button", { name: "Learning" }));
  const learn = await within(page).findByRole("switch", { name: /^Learn methods/ });
  await waitFor(() => expect(learn).toBeEnabled());
  const enabled = learn.getAttribute("data-state") === "checked";
  await user.click(learn);
  await waitFor(() => expect(learning).toHaveBeenCalledWith({ loupistId: "loupist-quality", learnMethods: !enabled }));
  await user.click(within(page).getByRole("button", { name: "Skills & connections" }));
  await user.click(within(page).getByRole("button", { name: "Manage skills" }));
  // Writing a Skill sits under Advanced.
  await user.click((await waitFor(() => page.querySelector<HTMLElement>("[data-skills-advanced] > summary")!)));
  expect(await within(page).findByRole("button", { name: "Create skill" })).toBeVisible();
  expect(within(page).queryByRole("combobox", { name: "Available to" })).toBeNull();
  expect((await bridge.configRead({ scope: { kind: "global" } })).explicit).toEqual({});
  expect((await bridge.configRead({ scope: { kind: "project", loupistId: "loupist-value" } })).explicit).toEqual({});
  await user.click(within(page).getByRole("button", { name: "Back" }));
  expect(screen.getByRole("textbox", { name: "Message Loupist" })).toHaveValue("Keep this research draft");
  await waitFor(() => expect(opener).toHaveFocus());
  await user.click(headerAction("Loupist settings"));
  await screen.findByRole("region", { name: "Loupist settings" });
  act(() => bridge.emitMenuAction("map"));
  expect(screen.queryByRole("region", { name: "Loupist settings" })).toBeNull();
  expect(within(document.querySelector<HTMLElement>('[data-sidebar-place="map"]')!).getByRole("button")).toHaveAttribute("aria-current", "page");
  expect(await screen.findByRole("region", { name: "World" })).toBeVisible();
});

it("refreshes World checkpoint history after resetting learned memory in Settings", async () => {
  const user = userEvent.setup();
  const bridge = await openApp();
  const checkpoints = vi.spyOn(bridge, "knowledgeWorldCheckpoints");
  await user.click(headerAction("Loupist settings"));
  const page = within(await screen.findByRole("region", { name: "Loupist settings" }));
  expect(checkpoints).not.toHaveBeenCalled();
  await user.click(page.getByRole("button", { name: "Learning" }));
  expect(await page.findByRole("button", { name: /first saved version/iu })).toBeVisible();
  await user.click(page.getByText("Reset learned memory"));
  await user.click(page.getByRole("button", { name: /reset what it learned/iu }));
  const dialog = within(await screen.findByRole("dialog", { name: /reset what .* learned/iu }));
  const input = dialog.getByRole("textbox", { name: "Type RESET to confirm" });
  await waitFor(() => expect(input).toBeEnabled());
  await user.type(input, "RESET");
  await user.click(dialog.getByRole("button", { name: "Reset" }));
  expect(await page.findByRole("button", { name: /after a memory reset/iu })).toBeVisible();
  expect(page.queryByRole("button", { name: /first saved version/iu })).toBeNull();
  expect(checkpoints.mock.calls).toEqual([[{ loupistId: "loupist-quality" }], [{ loupistId: "loupist-quality" }]]);
});

it("keeps a dirty profile on Back until the user confirms discarding it", async () => {
  const user = userEvent.setup();
  const bridge = await openApp();
  const update = vi.spyOn(bridge, "loupistProfileUpdate");
  await user.click(headerAction("Loupist settings"));
  const page = within(await screen.findByRole("region", { name: "Loupist settings" }));
  const name = page.getByRole("textbox", { name: "Name" });
  const back = page.getByRole("button", { name: "Back" });
  await user.clear(name);
  await user.type(name, "Inventory research");
  await user.click(back);
  const confirmation = await screen.findByRole("dialog", { name: "Discard profile changes?" });
  await user.click(within(confirmation).getByRole("button", { name: "Keep editing" }));
  expect(name).toHaveValue("Inventory research");
  await waitFor(() => expect(back).toHaveFocus());
  await user.click(back);
  await user.click(within(await screen.findByRole("dialog", { name: "Discard profile changes?" })).getByRole("button", { name: "Discard" }));
  expect(screen.queryByRole("region", { name: "Loupist settings" })).toBeNull();
  expect(update).not.toHaveBeenCalled();
  await user.click(headerAction("Loupist settings"));
  expect(await screen.findByRole("textbox", { name: "Name" })).toHaveValue("Quality Compounder");
});

it("keeps a dirty profile through workspace and destination requests and can leave after saving", async () => {
  const user = userEvent.setup();
  const bridge = await openApp();
  const update = vi.spyOn(bridge, "loupistProfileUpdate");
  await user.click(headerAction("Loupist settings"));
  const page = within(await screen.findByRole("region", { name: "Loupist settings" }));
  const focus = page.getByRole("textbox", { name: "Focus" });
  await user.clear(focus);
  await user.type(focus, "Inventory cycles");
  await chooseLoupist(user, "Contrarian Value");
  const confirmation = { name: "Discard profile changes?" };
  await screen.findByRole("dialog", confirmation);
  await user.keyboard("{Escape}");
  expect(focus).toHaveValue("Inventory cycles");
  expect(selectedLoupistButton()).toHaveTextContent("Quality Compounder");
  act(() => bridge.emitMenuAction("map"));
  await user.click(within(await screen.findByRole("dialog", confirmation)).getByRole("button", { name: "Keep editing" }));
  expect(focus).toHaveValue("Inventory cycles");
  await user.click(page.getByRole("button", { name: "Save" }));
  expect(await page.findByText("Saved")).toBeVisible();
  expect(update).toHaveBeenCalledWith(expect.objectContaining({ loupistId: "loupist-quality", focus: "Inventory cycles" }));
  act(() => bridge.emitMenuAction("map"));
  expect(await screen.findByRole("region", { name: "World" })).toBeVisible();
  expect(screen.queryByRole("dialog", confirmation)).toBeNull();
});

it("keeps the profile and a learned-method notification when declining to switch Loupists", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const subscribe = vi.spyOn(bridge, "onLearningReviewFinished");
  const user = userEvent.setup();
  await openApp(bridge);
  await user.click(headerAction("Loupist settings"));
  const name = await screen.findByRole("textbox", { name: "Name" });
  await user.type(name, " research");
  act(() => subscribe.mock.lastCall?.[0]({
    loupistId: "loupist-value",
    review: { reviewId: "method-ready", status: "created", lensRecordId: "lens-compare-accounts", evidenceCount: 2, createdAtMs: Date.now() },
  }));
  const view = await screen.findByRole("button", { name: "View" });
  await user.click(view);
  const confirmation = { name: "Discard profile changes?" };
  await user.click(within(await screen.findByRole("dialog", confirmation)).getByRole("button", { name: "Keep editing" }));
  expect(name).toHaveValue("Quality Compounder research");
  expect(selectedLoupistButton()).toHaveTextContent("Quality Compounder");
  await waitFor(() => expect(view).toBeEnabled());
  await user.click(view);
  await user.click(within(await screen.findByRole("dialog", confirmation)).getByRole("button", { name: "Discard" }));
  await waitFor(() => expect(selectedLoupistButton()).toHaveTextContent("Contrarian Value"));
  await waitFor(() => expect(view).not.toBeInTheDocument());
});

it("opens the same page for the chosen Loupist from app settings", async () => {
  const user = userEvent.setup();
  await openApp();
  await user.click(await mainTab(/Settings/));
  // Settings opens on General; Loupists is one section of it.
  await screen.findByRole("heading", { name: "General", level: 1 });
  await user.click(within(screen.getByRole("navigation", { name: "Settings sections" })).getByRole("button", { name: "Loupists" }));
  await screen.findByRole("heading", { name: "Loupists", level: 1 });
  const rows = document.querySelector(".settings-loupists")!;
  const target = within(rows as HTMLElement).getByText("Contrarian Value").closest("li")!;
  await user.click(within(target).getByRole("button", { name: /^Settings: / }));
  const page = await screen.findByRole("region", { name: "Loupist settings" });
  // The window's page header keeps the Settings section; the page's own heading names the Loupist.
  expect(document.querySelector(".app-header-title")).toHaveTextContent("Loupists");
  expect(within(page).getByRole("heading", { level: 1 })).toHaveTextContent("Contrarian Value");
  expect(within(page).getByRole("textbox", { name: "Name" })).toHaveValue("Contrarian Value");
  await user.click(within(page).getByRole("button", { name: "Back" }));
  expect(await screen.findByRole("heading", { name: "Loupists", level: 1 })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Chat defaults" }));
  // The window's page header names the section; on screen the page opens with its description, not the name again.
  const heading = await screen.findByRole("heading", { name: "Chat defaults", level: 1 });
  expect(heading).toHaveClass("sr-only");
  expect(document.querySelector(".app-header-title")).toHaveTextContent("Chat defaults");
  expect(heading.closest("header")!.querySelector(".page-description")).toHaveTextContent("Default chat model and settings for every Loupist.");
  expect(screen.queryByRole("combobox", { name: "Settings apply to" })).toBeNull();
  expect(screen.queryByRole("button", { name: "World building" })).toBeNull();
});

it("opens the exact unavailable connection's setup from Loupist tools without enabling it", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const enable = vi.spyOn(bridge, "loupistCapabilityEnable");
  const user = userEvent.setup();
  await openApp(bridge);
  await user.click(await mainTab(/Loupist settings/));
  await user.click(await screen.findByRole("button", { name: "Connection settings for Korea Investment Open Trading API" }));
  expect(await screen.findByRole("dialog", { name: "Set up Korea Investment Open Trading API" })).toBeVisible();
  expect(enable).not.toHaveBeenCalled();
});

it("keeps a failed reconnect visible with the selected folder and retries without creating another Loupist", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  vi.spyOn(bridge, "loupistChooseFolder").mockResolvedValue("/Users/research/copy");
  const reconnect = vi.spyOn(bridge, "loupistReconnect").mockRejectedValueOnce(new Error("This folder belongs to a different Loupist."));
  const create = vi.spyOn(bridge, "loupistCreate");
  const user = userEvent.setup();
  await openApp(bridge);
  await user.click(await mainTab(/Loupist settings/));
  await user.click(screen.getByRole("button", { name: "Your workspace folder" }));
  await user.click(screen.getByRole("button", { name: "Reconnect folder" }));
  const dialog = screen.getByRole("dialog", { name: "Reconnect workspace folder" });
  await user.click(within(dialog).getByRole("button", { name: "Choose folder" }));
  await user.click(within(dialog).getByRole("checkbox", { name: /I trust this folder/ }));
  await user.click(within(dialog).getByRole("button", { name: "Reconnect folder" }));
  expect(await within(dialog).findByRole("alert")).toHaveTextContent("different Loupist");
  expect(within(dialog).getByLabelText("Selected workspace folder")).toHaveTextContent("/Users/research/copy");
  await user.click(within(dialog).getByRole("button", { name: "Reconnect folder" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Reconnect workspace folder" })).toBeNull());
  expect(reconnect).toHaveBeenCalledTimes(2);
  // Reconnecting keeps the Loupist's profile name instead of adopting the folder name.
  await user.click(screen.getByRole("button", { name: "Profile" }));
  expect(within(screen.getByRole("region", { name: "Loupist settings" })).getByRole("textbox", { name: "Name" })).toHaveValue("Quality Compounder");
  expect(create).not.toHaveBeenCalled();
});

it("opens the intended same-name Loupist by its research focus", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const loupists = (await bridge.loupistList()).slice(0, 2).map((loupist, index) => ({ ...loupist, name: "research", philosophy: index ? "Industrial suppliers" : "Household spending", workspace_path: `/Users/${index ? "work" : "personal"}/research` }));
  vi.spyOn(bridge, "loupistList").mockResolvedValue(loupists);
  const originalSelect = bridge.loupistSelect.bind(bridge);
  const select = vi.spyOn(bridge, "loupistSelect").mockImplementation(async (id) => ({ ...await originalSelect(id), loupist: loupists.find((loupist) => loupist.id === id)! }));
  const user = userEvent.setup();
  await openApp(bridge);
  await chooseLoupist(user, "research · Industrial suppliers");
  await waitFor(() => expect(select).toHaveBeenLastCalledWith(loupists[1].id));
  expect(selectedLoupistButton()).toHaveTextContent("research");
});

it("keeps what World tracks under World building, not Learning", async () => {
  const user = userEvent.setup();
  await openApp();
  await user.click(headerAction("Loupist settings"));
  const page = await screen.findByRole("region", { name: "Loupist settings" });
  await user.click(within(page).getByRole("button", { name: "World building" }));
  const world = page.querySelector<HTMLElement>('[data-loupist-section="world"]')!;
  const learning = page.querySelector<HTMLElement>('[data-loupist-section="learning"]')!;
  const tracking = world.querySelector<HTMLDetailsElement>("[data-loupist-tracking-advanced]")!;
  expect(tracking.open).toBe(false);
  await user.click(tracking.querySelector("summary")!);
  expect(tracking.open).toBe(true);
  expect(within(tracking).getByRole("heading", { name: "What World tracks" })).toBeVisible();
  expect(within(learning).queryByText("What World tracks")).toBeNull();
});

it("opens the current Loupist's Skills & connections from the Connections page and leaves the sidebar on Loupists", async () => {
  const user = userEvent.setup();
  const scrolled: Element[] = [];
  const scrollIntoView = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) { scrolled.push(this); });
  try {
    await openApp();
    await user.click(await mainTab(/Connections/));
    expect(document.querySelector('.settings-navigation [aria-current="page"]')).toHaveTextContent("Data connections");
    await user.click(await screen.findByRole("button", { name: "Loupist access" }));
    const page = await screen.findByRole("region", { name: "Loupist settings" });
    await waitFor(() => expect(page.querySelector<HTMLElement>('[data-loupist-section="capabilities"]')!.hidden).toBe(false));
    // It lands on the connections list, past the Skills above it.
    await waitFor(() => expect(scrolled).toContain(page.querySelector('[data-loupist-section="connections"]')));
    expect(within(page).getByRole("heading", { level: 1 })).toHaveTextContent("Quality Compounder");
    expect(within(page).queryByRole("textbox", { name: "Name" })).toBeNull();
    expect(document.querySelector('.settings-navigation [aria-current="page"]')).toHaveTextContent("Loupists");
  } finally {
    scrollIntoView.mockRestore();
  }
});

it("translates connection names, summaries and group labels in Loupist settings", async () => {
  const user = userEvent.setup();
  await openApp();
  await user.click(headerAction("Loupist settings"));
  const page = await screen.findByRole("region", { name: "Loupist settings" });
  await user.click(within(page).getByRole("button", { name: "Skills & connections" }));
  await within(page).findByText("Market data platform");
  setPreviewLanguage("ko");
  await act(async () => { window.dispatchEvent(new Event("languagechange")); });
  try {
    const list = (await within(page).findByText("시장 데이터 플랫폼")).closest(".agent-capability-list") as HTMLElement;
    expect(within(list).getByRole("heading", { name: "키 없이 사용" })).toBeVisible();
    expect(within(list).getByRole("heading", { name: "공시와 시장 데이터" })).toBeVisible();
    expect(within(list).queryByRole("heading", { name: "한국" })).toBeNull();
    expect(within(list).queryByText("Market data platform")).toBeNull();
    expect(within(list).queryByText(/Public blockchains|Global development/)).toBeNull();
    const names = [...list.querySelectorAll(".agent-capability strong")].map((item) => item.textContent);
    expect(names).toContain("시장 데이터 플랫폼");
  } finally {
    setPreviewLanguage("en");
    await act(async () => { window.dispatchEvent(new Event("languagechange")); });
  }
});
