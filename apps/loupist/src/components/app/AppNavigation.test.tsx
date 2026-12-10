import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import i18n from "@/i18n";
import userEvent from "@testing-library/user-event";
import { SidebarProvider } from "@/components/ui/sidebar";
import { MOCK_LOUPISTS } from "../../bridge/mock/fixtures";
import type { ChatThread } from "../../types";
import { AppNavigation } from "./AppNavigation";
import { eligibleResearchSessions, getLoupistChatList, isDeepResearchSession, isScheduledSession, recentLoupistChats } from "./loupistNavigation";
import { emptyChatThread } from "../../app/emptyChat";

const loupist = MOCK_LOUPISTS[0]!;
const makeThread = (id: string, title: string, updated: string, extra: Partial<ChatThread> = {}): ChatThread => ({
  id,
  loupist_id: loupist.id,
  title,
  updated_at: updated,
  use_memory: true,
  update_memory: true,
  messages: [],
  ...extra,
});

function renderNav(overrides: Partial<Parameters<typeof AppNavigation>[0]> = {}, expanded = true) {
  const onAllSessions = vi.fn();
  const home = makeThread(`home-${loupist.id}`, "Bot", "2026-10-30T00:00:00Z", { home: true });
  const view = render(
    <SidebarProvider open={expanded}>
      <AppNavigation
        tab="chat"
        selectedLoupist={loupist}
        loupists={[loupist]}
        runningLoupists={new Set()}
        unreadCounts={{}}
        onSelectLoupist={vi.fn()}
        onCreateLoupist={vi.fn()}
        onLoupistSettings={vi.fn()}
        loading={false}
        threadsByLoupist={{ [loupist.id]: [home] }}
        activeThreadId={home.id}
        runningThreadKeys={new Set()}
        savingThreadKeys={new Set()}
        settingsSection="model"
        updateAvailable={false}
        onTabChange={vi.fn()}
        onSettingsSectionChange={vi.fn()}
        onExitSettings={vi.fn()}
        onCreateThread={vi.fn()}
        onSelectThread={vi.fn()}
        onRenameThread={vi.fn()}
        onDeleteThread={vi.fn()}
        onSearch={vi.fn()}
        onOpenAttention={vi.fn()}
        onAllSessions={onAllSessions}
        {...overrides}
      />
    </SidebarProvider>,
  );
  return { ...view, onAllSessions };
}

it("shows the update pill beside expanded Settings and a dot inside the collapsed button", async () => {
  const onTabChange = vi.fn();
  const home = makeThread(`home-${loupist.id}`, "Bot", "2026-10-30T00:00:00Z", { home: true });
  const tree = (expanded: boolean) => (
    <SidebarProvider open={expanded}>
      <AppNavigation
        tab="chat"
        selectedLoupist={loupist}
        loupists={[loupist]}
        runningLoupists={new Set()}
        unreadCounts={{}}
        onSelectLoupist={vi.fn()}
        onCreateLoupist={vi.fn()}
        onLoupistSettings={vi.fn()}
        loading={false}
        threadsByLoupist={{ [loupist.id]: [home] }}
        activeThreadId={home.id}
        runningThreadKeys={new Set()}
        savingThreadKeys={new Set()}
        settingsSection="model"
        updateAvailable
        onTabChange={onTabChange}
        onSettingsSectionChange={vi.fn()}
        onExitSettings={vi.fn()}
        onCreateThread={vi.fn()}
        onSelectThread={vi.fn()}
        onRenameThread={vi.fn()}
        onDeleteThread={vi.fn()}
        onSearch={vi.fn()}
      />
    </SidebarProvider>
  );
  const { rerender } = render(tree(true));
  const settings = document.getElementById("main-tab-settings")!;
  expect(settings.querySelector(".shell-update-badge")).toHaveTextContent("Update");
  expect(settings.querySelector(".shell-update-dot")).toBeNull();
  expect(settings).toHaveAccessibleName("Settings, update available");
  fireEvent.click(settings);
  expect(onTabChange).toHaveBeenCalledWith("settings");

  rerender(tree(false));
  const collapsed = document.getElementById("main-tab-settings")!;
  expect(collapsed.closest("[data-collapsible='icon']")).toBeTruthy();
  expect(collapsed.querySelector(".shell-update-badge")).toBeNull();
  expect(collapsed.textContent).not.toContain("Update");
  const dot = collapsed.querySelector(".shell-update-dot");
  expect(dot).toBeTruthy();
  expect(collapsed).toHaveAccessibleName("Settings, update available");
  fireEvent.click(dot!);
  expect(onTabChange).toHaveBeenLastCalledWith("settings");

  await act(async () => { await i18n.changeLanguage("ko"); });
  try {
    const koreanRail = document.getElementById("main-tab-settings")!;
    expect(koreanRail.querySelector(".shell-update-badge")).toBeNull();
    expect(koreanRail.textContent).not.toContain("업데이트");
    expect(koreanRail).toHaveAccessibleName("설정, 업데이트 가능");
    rerender(tree(true));
    const koreanExpanded = document.getElementById("main-tab-settings")!;
    expect(koreanExpanded.querySelector(".shell-update-badge")).toHaveTextContent("업데이트");
    expect(koreanExpanded.querySelector(".shell-update-dot")).toBeNull();
  } finally {
    await act(async () => { await i18n.changeLanguage("en"); });
  }
});

it("shows the update badge on the Updates row in Settings", () => {
  renderNav({ tab: "settings", settingsSection: "model", updateAvailable: true });
  const updates = screen.getByRole("button", { name: /^Updates/ });
  expect(updates.querySelector(".shell-update-badge")).toHaveTextContent("Update");
});

it("places NeedsAttention below the five primary navigation buttons and above Research sessions", () => {
  const { container } = renderNav({ attentionCount: 3 });
  const nav = container.querySelector<HTMLElement>("[data-testid=loupist-navigation]")!;
  const places = nav.querySelector<HTMLElement>(".loupist-places")!;
  const needs = nav.querySelector<HTMLElement>(".needs-attention")!;
  const sessionsHeading = nav.querySelector<HTMLElement>(".loupist-list-heading")!;

  expect(within(places).getAllByRole("button").length).toBeGreaterThanOrEqual(5);
  expect(needs).toHaveAccessibleName("Needs you · 3");
  expect(places.compareDocumentPosition(needs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(needs.compareDocumentPosition(sessionsHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it.each([["chat", false], ["settings", true]] as const)("keeps one counted worklist entry on %s navigation", (tab, expanded) => {
  const open = vi.fn();
  renderNav({ tab, attentionCount: 12, onOpenAttention: open }, expanded);
  const entry = screen.getByRole("button", { name: "Needs you · 12" });
  expect(entry).toHaveTextContent("12");
  fireEvent.click(entry);
  expect(open).toHaveBeenCalledOnce();
});

it("shows All sessions only when eligible research sessions exceed 5, excluding home and hidden tasks", () => {
  const home = makeThread(`home-${loupist.id}`, "Bot", "2026-10-30T00:00:00Z", { home: true });
  const five = Array.from({ length: 5 }, (_, i) =>
    makeThread(`s-${i + 1}`, `Session ${i + 1}`, `2026-10-2${i}T00:00:00Z`),
  );
  const hidden = makeThread("bg-1", "Scheduled background", "2026-10-29T00:00:00Z", { hide_from_recent: true });

  const { unmount } = renderNav({
    threadsByLoupist: { [loupist.id]: [home, ...five, hidden] },
  });
  expect(screen.queryByTestId("sidebar-all-sessions")).toBeNull();
  unmount();

  const six = [...five, makeThread("s-6", "Session 6", "2026-10-19T00:00:00Z")];
  const { onAllSessions } = renderNav({
    threadsByLoupist: { [loupist.id]: [home, ...six, hidden] },
  });
  const trigger = screen.getByTestId("sidebar-all-sessions");
  expect(trigger).toHaveTextContent("All sessions (6)");
  fireEvent.click(trigger);
  expect(onAllSessions).toHaveBeenCalledOnce();
});

it("filters research sessions across My research, Scheduled, and All sessions per Loupist", async () => {
  const user = userEvent.setup();
  const home = makeThread(`home-${loupist.id}`, "Bot", "2026-10-30T00:00:00Z", { home: true });
  const userSession = makeThread("chat-user-1", "HBM supply deep dive", "2026-10-29T10:00:00Z", {
    messages: [{ id: "m1", role: "user", status: "complete", content: "$deep-research Check HBM4", created_at: "2026-10-29T10:00:00Z" }],
  });
  const scheduledHidden = makeThread("scheduled-chat-daily", "Morning filing watch", "2026-10-29T12:00:00Z", {
    hide_from_recent: true,
    messages: [{ id: "m2", role: "user", status: "complete", content: "Run morning watch", created_at: "2026-10-29T12:00:00Z", scheduled: { task_id: "t1", run_id: "r1", task_title: "Morning filing watch", task_kind: "research" } }],
  });
  const priceSetupHidden = makeThread("price-setup-samsung", "Price check setup", "2026-10-29T11:00:00Z", {
    hide_from_recent: true,
    messages: [{ id: "m3", role: "assistant", status: "complete", content: "Configured", created_at: "2026-10-29T11:00:00Z" }],
  });
  const emptyHidden = makeThread("price-setup-empty", "Empty background", "2026-10-29T09:00:00Z", {
    hide_from_recent: true,
    messages: [],
  });
  const allThreads = [home, userSession, scheduledHidden, priceSetupHidden, emptyHidden];

  expect(eligibleResearchSessions(allThreads, "deep").map(t => t.id)).toEqual(["chat-user-1"]);
  expect(eligibleResearchSessions(allThreads, "default").map(t => t.id)).toEqual(["chat-user-1"]);
  expect(eligibleResearchSessions(allThreads, "scheduled").map(t => t.id)).toEqual(["scheduled-chat-daily"]);
  expect(eligibleResearchSessions(allThreads, "all").map(t => t.id)).toEqual([
    "scheduled-chat-daily",
    "price-setup-samsung",
    "chat-user-1",
  ]);

  const secondLoupist = MOCK_LOUPISTS[1]!;
  const secondHome = makeThread(`home-${secondLoupist.id}`, "Bot", "2026-10-30T00:00:00Z", { loupist_id: secondLoupist.id, home: true });
  const { rerender } = renderNav({
    loupists: [loupist, secondLoupist],
    threadsByLoupist: { [loupist.id]: allThreads, [secondLoupist.id]: [secondHome] },
  });

  // Default: My research hides hidden scheduled and background sessions.
  const filterBtn = screen.getByTestId("navigation-session-filter");
  expect(filterBtn).not.toHaveAttribute("data-active");
  expect(screen.getByText("HBM supply deep dive")).toBeVisible();
  expect(screen.queryByText("Morning filing watch")).toBeNull();
  expect(screen.queryByText("Price check setup")).toBeNull();

  await user.click(filterBtn);
  await user.click(await screen.findByRole("menuitemradio", { name: "Deep research" }));
  expect(screen.getByRole("button", { name: "HBM supply deep dive" })).toHaveAccessibleDescription("Deep research");
  expect(screen.queryByText("Morning filing watch")).toBeNull();

  // Switch to Scheduled: shows only scheduled sessions and marks filter active.
  await user.click(filterBtn);
  await user.click(await screen.findByRole("menuitemradio", { name: "Scheduled" }));
  expect(filterBtn).toHaveAttribute("data-active", "true");
  expect(screen.getByText("Morning filing watch")).toBeVisible();
  expect(screen.queryByText("HBM supply deep dive")).toBeNull();
  expect(screen.queryByText("Price check setup")).toBeNull();

  // Switch to All sessions: shows user, scheduled, and non-empty background sessions (omits empty hidden).
  await user.click(filterBtn);
  await user.click(await screen.findByRole("menuitemradio", { name: "All sessions" }));
  expect(filterBtn).toHaveAttribute("data-active", "true");
  expect(screen.getByText("HBM supply deep dive")).toBeVisible();
  expect(screen.getByText("Morning filing watch")).toBeVisible();
  expect(screen.getByText("Price check setup")).toBeVisible();
  expect(screen.queryByText("Empty background")).toBeNull();

  // Switching to a second Loupist keeps its own default filter and shows clean empty state under Scheduled.
  rerender(
    <SidebarProvider open>
      <AppNavigation
        tab="chat"
        selectedLoupist={secondLoupist}
        loupists={[loupist, secondLoupist]}
        runningLoupists={new Set()}
        unreadCounts={{}}
        onSelectLoupist={vi.fn()}
        onCreateLoupist={vi.fn()}
        onLoupistSettings={vi.fn()}
        loading={false}
        threadsByLoupist={{ [loupist.id]: allThreads, [secondLoupist.id]: [secondHome] }}
        activeThreadId={secondHome.id}
        runningThreadKeys={new Set()}
        savingThreadKeys={new Set()}
        settingsSection="model"
        updateAvailable={false}
        onTabChange={vi.fn()}
        onSettingsSectionChange={vi.fn()}
        onExitSettings={vi.fn()}
        onCreateThread={vi.fn()}
        onSelectThread={vi.fn()}
        onRenameThread={vi.fn()}
        onDeleteThread={vi.fn()}
        onSearch={vi.fn()}
      />
    </SidebarProvider>,
  );
  const secondFilterBtn = screen.getByTestId("navigation-session-filter");
  expect(secondFilterBtn).not.toHaveAttribute("data-active");
  await user.click(secondFilterBtn);
  await user.click(await screen.findByRole("menuitemradio", { name: "Scheduled" }));
  expect(screen.getByText("No scheduled sessions yet.")).toBeVisible();
});

it("leaves a disabled Deep research mention out of the badge and the Deep research filter once the reply settles", () => {
  const at = "2026-12-01T10:00:00Z";
  const ordinary = makeThread("ordinary", "Ordinary reply", at, {
    messages: [
      { id: "u", role: "user", status: "complete", created_at: at, content: "$deep-research Compare HBM supply." },
      { id: "a", role: "assistant", status: "complete", created_at: at, content: "Ordinary answer." },
    ],
  });
  expect(isDeepResearchSession(ordinary)).toBe(false);
  expect(eligibleResearchSessions([ordinary], "deep").map(thread => thread.id)).toEqual([]);

  const asking = makeThread("asking", "Still asking", at, {
    messages: [{ id: "u", role: "user", status: "complete", created_at: at, content: "$deep-research Compare HBM supply." }],
  });
  const selected = makeThread("selected", "Enabled skill", at, {
    messages: [{
      id: "u", role: "user", status: "complete", created_at: at, content: "$deep-research Compare HBM supply.",
      historical_selections: [{ kind: "bundled_skill", id: "deep-research", name: "Deep research" }],
    }, { id: "a", role: "assistant", status: "complete", created_at: at, content: "Ordinary answer." }],
  });
  const finished = makeThread("finished", "Finished run", at, {
    messages: [
      { id: "u", role: "user", status: "complete", created_at: at, content: "Compare HBM supply." },
      { id: "a", role: "assistant", status: "complete", created_at: at, content: "Report.", deep: { limitMs: 1_800_000, outcome: "finished" } },
    ],
  });
  const running = makeThread("running", "Running", at, {
    messages: [
      { id: "u", role: "user", status: "complete", created_at: at, content: "Compare HBM supply." },
      { id: "a", role: "assistant", status: "streaming", created_at: at, content: "", turn_budget: { startedAtMs: 1, limitMs: 1_800_000 } },
    ],
  });
  expect([asking, selected, finished, running].map(isDeepResearchSession)).toEqual([true, true, true, true]);
  expect(eligibleResearchSessions([ordinary, finished], "deep").map(thread => thread.id)).toEqual(["finished"]);
});

it("classifies scheduled sessions strictly by opening origin and keeps active threads visible across filters", () => {
  const home = makeThread(`home-${loupist.id}`, "Bot", "2026-10-30T00:00:00Z", { home: true });
  const manualWithLaterScheduledTurn = makeThread("chat-user-followup", "Manual thread", "2026-10-29T12:00:00Z", {
    messages: [
      { id: "m1", role: "user", status: "complete", content: "Initial manual question", created_at: "2026-10-29T10:00:00Z" },
      { id: "m2", role: "user", status: "complete", content: "Later scheduled turn", created_at: "2026-10-29T12:00:00Z", scheduled: { task_id: "t1", run_id: "r1", task_title: "Daily check", task_kind: "research" } },
    ],
  });
  const startedBySchedule = makeThread("chat-sched-origin", "Started by schedule", "2026-10-29T11:00:00Z", {
    hide_from_recent: true,
    messages: [
      { id: "m3", role: "user", status: "complete", content: "Run check", created_at: "2026-10-29T11:00:00Z", scheduled: { task_id: "t2", run_id: "r2", task_title: "Morning check", task_kind: "research" } },
    ],
  });
  const prefixedSchedule = makeThread("scheduled-chat-42", "Prefixed schedule", "2026-10-29T10:00:00Z", {
    hide_from_recent: true,
    messages: [],
  });

  // Strict origin classification: later scheduled turns in a manual thread do NOT reclassify it as scheduled.
  expect(isScheduledSession(manualWithLaterScheduledTurn)).toBe(false);
  expect(isScheduledSession(startedBySchedule)).toBe(true);
  expect(isScheduledSession(prefixedSchedule)).toBe(true);

  const threads = [home, manualWithLaterScheduledTurn, startedBySchedule, prefixedSchedule];
  // Active manual thread stays visible under Scheduled filter so the currently open thread never disappears.
  const underScheduled = getLoupistChatList(threads, manualWithLaterScheduledTurn.id, "scheduled");
  expect(underScheduled.map((t) => t.id)).toContain(manualWithLaterScheduledTurn.id);
  expect(underScheduled.map((t) => t.id)).toContain(startedBySchedule.id);

  // Active unsent draft thread stays visible under All filter.
  const unsentId = emptyChatThread(loupist.id).id;
  const allList = getLoupistChatList(threads, unsentId, "all");
  const recentAll = recentLoupistChats(allList, unsentId, loupist.id, "all");
  expect(recentAll.map((t) => t.id)).toContain(unsentId);
});

it("provides accessible status context and hover Radix tooltip without duplicate native title for the sidebar World spinner in EN and KO", async () => {
  const user = userEvent.setup();
  const { rerender } = renderNav({ mapProcessing: { kind: "building", sourceCount: 3 } });
  const enBtn = screen.getByRole("button", { name: "World · building from 3 sources" });
  expect(enBtn.querySelector('[data-world-spinner="true"]')).toBeVisible();
  expect(enBtn).toHaveAccessibleDescription("Updating World — reading 3 new sources");
  expect(enBtn).not.toHaveAttribute("title");
  await user.hover(enBtn);
  expect(await screen.findByRole("tooltip")).toHaveTextContent("Updating World — reading 3 new sources");
  await user.keyboard("{Escape}");

  await act(async () => { await i18n.changeLanguage("ko"); });
  try {
    rerender(
      <SidebarProvider open>
        <AppNavigation
          tab="chat"
          selectedLoupist={loupist}
          loupists={[loupist]}
          runningLoupists={new Set()}
          unreadCounts={{}}
          onSelectLoupist={vi.fn()}
          onCreateLoupist={vi.fn()}
          onLoupistSettings={vi.fn()}
          loading={false}
          threadsByLoupist={{ [loupist.id]: [makeThread(`home-${loupist.id}`, "Bot", "2026-10-30T00:00:00Z", { home: true })] }}
          activeThreadId={`home-${loupist.id}`}
          runningThreadKeys={new Set()}
          savingThreadKeys={new Set()}
          settingsSection="model"
          updateAvailable={false}
          onTabChange={vi.fn()}
          onSettingsSectionChange={vi.fn()}
          onExitSettings={vi.fn()}
          onCreateThread={vi.fn()}
          onSelectThread={vi.fn()}
          onRenameThread={vi.fn()}
          onDeleteThread={vi.fn()}
          onSearch={vi.fn()}
          mapProcessing={{ kind: "building", sourceCount: 3 }}
        />
      </SidebarProvider>,
    );
    const koBtn = screen.getByRole("button", { name: "월드 · 자료 3개 읽는 중" });
    expect(koBtn.querySelector('[data-world-spinner="true"]')).toBeVisible();
    expect(koBtn).toHaveAccessibleDescription("월드 업데이트 중 — 새 자료 3개 읽는 중");
  } finally {
    await act(async () => { await i18n.changeLanguage("en"); });
  }
});

it("places the top-left Loupist switcher tooltip below the button instead of via a native title over traffic lights", async () => {
  const user = userEvent.setup();
  renderNav();
  const switcher = screen.getByTestId("loupist-header-identity");
  expect(switcher).not.toHaveAttribute("title");

  fireEvent.focus(window);
  await user.hover(switcher);
  const tooltip = await screen.findByRole("tooltip");
  expect(tooltip).toHaveTextContent("Switch Loupist, its settings or a new one");
  const content = tooltip.closest('[data-slot="tooltip-content"]');
  expect(content).toHaveAttribute("data-side", "bottom");

  // Opening the dropdown menu still works cleanly via keyboard/click and suppresses the tooltip.
  fireEvent.keyDown(switcher, { key: "Enter" });
  expect(await screen.findByRole("menuitem", { name: "New Loupist" })).toBeVisible();
  expect(screen.queryByRole("tooltip")).toBeNull();
});

it("opens the icon-rail switcher tooltip below the trigger", async () => {
  const user = userEvent.setup();
  renderNav({}, false);
  const switcher = screen.getByTestId("loupist-header-identity");
  expect(switcher).not.toHaveAttribute("title");
  fireEvent.focus(window);
  await user.hover(switcher);
  const tooltip = await screen.findByRole("tooltip");
  expect(tooltip.closest('[data-slot="tooltip-content"]')).toHaveAttribute("data-side", "bottom");
});

it.each(["window blur", "element blur", "pointer leave", "Escape"])("cancels pending switcher hover on %s", reason => {
  vi.useFakeTimers();
  try {
    renderNav();
    const trigger = screen.getByTestId("loupist-header-identity");
    fireEvent.focus(window);
    fireEvent.pointerMove(trigger, { pointerType: "mouse" });
    act(() => vi.advanceTimersByTime(150));
    if (reason === "window blur") fireEvent.blur(window);
    if (reason === "element blur") fireEvent.blur(trigger);
    if (reason === "pointer leave") fireEvent.pointerLeave(trigger);
    if (reason === "Escape") fireEvent.keyDown(window, { key: "Escape" });
    act(() => vi.advanceTimersByTime(300));
    expect(screen.queryByRole("tooltip")).toBeNull();

    fireEvent.focus(window);
    fireEvent.pointerMove(trigger, { pointerType: "mouse" });
    act(() => vi.advanceTimersByTime(300));
    expect(screen.getByRole("tooltip")).toHaveTextContent("Switch Loupist");
  } finally {
    vi.useRealTimers();
  }
});

it("keeps sidebar search and icon controls free of native title tooltips over traffic lights, showing search tooltip only when collapsed", async () => {
  const user = userEvent.setup();
  const onSearch = vi.fn();
  const { rerender } = renderNav({ onSearch });

  const searchBtn = document.querySelector<HTMLButtonElement>(".navigation-search")!;
  const filterBtn = screen.getByTestId("navigation-session-filter");
  const newBtn = screen.getByTestId("navigation-new");
  const settingsBtn = document.getElementById("main-tab-settings")!;

  for (const el of [searchBtn, filterBtn, newBtn, settingsBtn]) {
    expect(el).not.toHaveAttribute("title");
  }

  // Expanded sidebar already displays Search + shortcut inline, so hovering emits no redundant tooltip.
  await user.hover(searchBtn);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 320)); });
  expect(screen.queryByRole("tooltip")).toBeNull();
  await user.unhover(searchBtn);

  // Collapsed rail shows a right-positioned Radix tooltip for Search, never a native title over traffic lights.
  await act(async () => { await i18n.changeLanguage("ko"); });
  const clientWidthSpy = vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1280);
  const clientHeightSpy = vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(820);
  try {
    rerender(
      <SidebarProvider open={false}>
        <AppNavigation
          tab="chat"
          selectedLoupist={loupist}
          loupists={[loupist]}
          runningLoupists={new Set()}
          unreadCounts={{}}
          onSelectLoupist={vi.fn()}
          onCreateLoupist={vi.fn()}
          onLoupistSettings={vi.fn()}
          loading={false}
          threadsByLoupist={{ [loupist.id]: [makeThread(`home-${loupist.id}`, "Bot", "2026-10-30T00:00:00Z", { home: true })] }}
          activeThreadId={`home-${loupist.id}`}
          runningThreadKeys={new Set()}
          savingThreadKeys={new Set()}
          settingsSection="model"
          updateAvailable={false}
          onTabChange={vi.fn()}
          onSettingsSectionChange={vi.fn()}
          onExitSettings={vi.fn()}
          onCreateThread={vi.fn()}
          onSelectThread={vi.fn()}
          onRenameThread={vi.fn()}
          onDeleteThread={vi.fn()}
          onSearch={onSearch}
        />
      </SidebarProvider>,
    );
    const collapsedSearch = document.querySelector<HTMLButtonElement>(".navigation-search")!;
    vi.spyOn(collapsedSearch, "getBoundingClientRect").mockReturnValue({
      x: 16, y: 92, left: 16, top: 92, right: 56, bottom: 126, width: 40, height: 34, toJSON: () => ({}),
    });
    expect(collapsedSearch).not.toHaveAttribute("title");
    await user.hover(collapsedSearch);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent(/^검색 /);
    expect(tooltip.closest('[data-slot="tooltip-content"]')).toHaveAttribute("data-side", "right");

    // Clicking search immediately closes the tooltip so it never lingers across views.
    await user.click(collapsedSearch);
    expect(onSearch).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());

    // Hovering again then switching tabs also clears any open sidebar tooltip immediately.
    await user.unhover(collapsedSearch);
    await user.hover(collapsedSearch);
    await screen.findByRole("tooltip");
    rerender(
      <SidebarProvider open={false}>
        <AppNavigation
          tab="following"
          selectedLoupist={loupist}
          loupists={[loupist]}
          runningLoupists={new Set()}
          unreadCounts={{}}
          onSelectLoupist={vi.fn()}
          onCreateLoupist={vi.fn()}
          onLoupistSettings={vi.fn()}
          loading={false}
          threadsByLoupist={{ [loupist.id]: [makeThread(`home-${loupist.id}`, "Bot", "2026-10-30T00:00:00Z", { home: true })] }}
          activeThreadId={`home-${loupist.id}`}
          runningThreadKeys={new Set()}
          savingThreadKeys={new Set()}
          settingsSection="model"
          updateAvailable={false}
          onTabChange={vi.fn()}
          onSettingsSectionChange={vi.fn()}
          onExitSettings={vi.fn()}
          onCreateThread={vi.fn()}
          onSelectThread={vi.fn()}
          onRenameThread={vi.fn()}
          onDeleteThread={vi.fn()}
          onSearch={onSearch}
        />
      </SidebarProvider>,
    );
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
  } finally {
    clientWidthSpy.mockRestore();
    clientHeightSpy.mockRestore();
    await act(async () => { await i18n.changeLanguage("en"); });
  }
});
