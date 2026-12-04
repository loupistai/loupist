import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "@/i18n";
import { AppHeader } from "./AppHeader";
import { SidebarProvider } from "../ui/sidebar";
import { MOCK_LOUPISTS } from "../../bridge/mock/fixtures";

afterEach(async () => { await act(async () => { await i18n.changeLanguage("en"); }); });

const header = (props: Partial<Parameters<typeof AppHeader>[0]> = {}) => render(<SidebarProvider><AppHeader tab="chat" loupist={MOCK_LOUPISTS[0]!} running={false} title={null}
  onNavigate={vi.fn()} materials={null} workspaceOpen={false} workspacePlacement="side" onWorkspaceToggle={vi.fn()} onWorkspaceSplit={vi.fn()} {...props} /></SidebarProvider>);

it("shows Bot without Working text when sidebar is expanded, and shows avatar, name and scoped status dot when collapsed", () => {
  const { rerender } = header({ running: true, activeThreadRunning: false });
  const banner = screen.getByRole("banner");
  expect(banner).toHaveTextContent("Bot");
  expect(banner).not.toHaveTextContent("Working");
  expect(banner).not.toHaveTextContent(MOCK_LOUPISTS[0]!.name);
  expect(banner.querySelector("h1")).toBeNull();
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.queryByRole("button", { name: "Standing rules" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Preferences" })).toBeNull();

  // Collapsed sidebar with idle Bot + running sibling names the background status explicitly.
  rerender(<SidebarProvider open={false}><AppHeader tab="chat" loupist={MOCK_LOUPISTS[0]!} running activeThreadRunning={false} title={null}
    onNavigate={vi.fn()} materials={null} workspaceOpen={false} workspacePlacement="side" onWorkspaceToggle={vi.fn()} onWorkspaceSplit={vi.fn()} /></SidebarProvider>);
  expect(banner).toHaveTextContent(MOCK_LOUPISTS[0]!.name);
  expect(banner).not.toHaveTextContent("Working");
  const bgDot = screen.getByRole("status", { name: `${MOCK_LOUPISTS[0]!.name} has active sessions` });
  expect(bgDot).toHaveAttribute("data-state", "background");

  // Collapsed sidebar with the active session itself running labels it Working.
  rerender(<SidebarProvider open={false}><AppHeader tab="chat" loupist={MOCK_LOUPISTS[0]!} running activeThreadRunning title="Margin deep dive"
    onNavigate={vi.fn()} materials={null} workspaceOpen={false} workspacePlacement="side" onWorkspaceToggle={vi.fn()} onWorkspaceSplit={vi.fn()} /></SidebarProvider>);
  expect(banner).toHaveTextContent("Margin deep dive");
  const activeDot = screen.getByRole("status", { name: "Working" });
  expect(activeDot).toHaveAttribute("data-state", "active");

  // When an asset or settings layer covers Chat (chatVisible={false}), the collapsed dot must NOT appear beside its title.
  rerender(<SidebarProvider open={false}><AppHeader tab="chat" chatVisible={false} loupist={MOCK_LOUPISTS[0]!} running activeThreadRunning={false} title="NVIDIA CORP"
    onNavigate={vi.fn()} materials={null} workspaceOpen={false} workspacePlacement="side" onWorkspaceToggle={vi.fn()} onWorkspaceSplit={vi.fn()} /></SidebarProvider>);
  expect(banner).toHaveTextContent("NVIDIA CORP");
  expect(banner.querySelector(".app-header-status-dot")).toBeNull();
});

it("shows a page title instead of the Loupist, and one activity control that toggles the activity sheet", async () => {
  const onToggle = vi.fn();
  const opened = vi.fn();
  window.addEventListener("loupist:open-activity", opened);
  header({ title: "Capital allocation checklist", materials: { open: false, onToggle } });
  const banner = screen.getByRole("banner");
  expect(banner).toHaveTextContent("Capital allocation checklist");
  expect(banner).not.toHaveTextContent(MOCK_LOUPISTS[0]!.name);
  fireEvent.click(screen.getByRole("button", { name: "Chat details" }));
  expect(opened).toHaveBeenCalledOnce();
  expect((opened.mock.calls[0]![0] as CustomEvent).detail).toEqual({ toggle: true });
  expect(onToggle).not.toHaveBeenCalled();
  window.removeEventListener("loupist:open-activity", opened);
  await act(async () => { await i18n.changeLanguage("en-XA"); });
  expect(screen.getByTestId("header-panel-toggle").getAttribute("aria-label")).toMatch(/^⟦.*⟧$/);
});

it("offers the side panel's two splits on a conversation and marks the one in use", () => {
  const onWorkspaceSplit = vi.fn();
  const { rerender } = header({ materials: { open: false, onToggle: vi.fn() }, onWorkspaceSplit });
  const topBottom = screen.getByRole("button", { name: "Split top and bottom" });
  const leftRight = screen.getByRole("button", { name: "Split left and right" });
  expect(topBottom).toHaveAttribute("aria-pressed", "false");
  fireEvent.click(topBottom);
  expect(onWorkspaceSplit).toHaveBeenCalledWith("bottom");
  rerender(<SidebarProvider><AppHeader tab="chat" loupist={MOCK_LOUPISTS[0]!} running={false} title={null} onNavigate={vi.fn()}
    materials={{ open: true, onToggle: vi.fn() }} workspaceOpen workspacePlacement="side" onWorkspaceToggle={vi.fn()} onWorkspaceSplit={onWorkspaceSplit} /></SidebarProvider>);
  expect(leftRight).toHaveAttribute("aria-pressed", "true");
  expect(topBottom).toHaveAttribute("aria-pressed", "false");
});

it("has no split buttons off a conversation", () => {
  header({ materials: null });
  expect(screen.queryByRole("button", { name: "Split left and right" })).toBeNull();
});

it("keeps the sidebar toggle after it expands the rail in a narrow window, and has none beside a wide expanded sidebar", () => {
  const original = window.matchMedia;
  const narrow = (rail: boolean) => Object.defineProperty(window, "matchMedia", { configurable: true, value: (query: string) => ({
    matches: rail && query === "(max-width: 939px)", media: query, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }) });
  try {
    narrow(false);
    const wide = header();
    expect(screen.queryByRole("button", { name: "Show or hide sidebar" })).toBeNull();
    wide.unmount();
    narrow(true);
    // The provider starts expanded: the rail the user just widened.
    header();
    expect(screen.getByRole("button", { name: "Show or hide sidebar" })).toBeVisible();
  } finally {
    Object.defineProperty(window, "matchMedia", { configurable: true, value: original });
  }
});

it("opens ⌘1–⌘5 destinations", () => {
  const onNavigate = vi.fn();
  header({ onNavigate });
  fireEvent.keyDown(window, { key: "4", metaKey: true });
  expect(onNavigate).toHaveBeenCalledWith("lens");
});

it("places the workspace attention count in the header while the mobile navigation is offscreen", () => {
  const original = window.innerWidth;
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 480 });
  try {
    const onOpenAttention = vi.fn();
    header({ attentionCount: 12, onOpenAttention });
    const entry = screen.getByRole("button", { name: "Needs you · 12" });
    expect(entry).toHaveAttribute("data-compact", "true");
    fireEvent.click(entry);
    expect(onOpenAttention).toHaveBeenCalledOnce();
  } finally {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: original });
  }
});

it("gives top-right toolbar icons Radix hover tooltips without duplicate native title attributes in EN and KO (P2-8)", async () => {
  const user = userEvent.setup();
  const { container } = header({ materials: { open: false, onToggle: vi.fn() } });
  expect(container.querySelector(".app-header-title")).toHaveTextContent("Bot");
  const topBottom = screen.getByRole("button", { name: "Split top and bottom" });
  const leftRight = screen.getByRole("button", { name: "Split left and right" });
  const details = screen.getByRole("button", { name: "Chat details" });
  expect(topBottom).not.toHaveAttribute("title");
  expect(leftRight).not.toHaveAttribute("title");
  expect(details).not.toHaveAttribute("title");

  await user.hover(details);
  expect(await screen.findByRole("tooltip")).toHaveTextContent("What this chat checked, learned and is using");
  await user.unhover(details);

  await act(async () => { await i18n.changeLanguage("ko"); });
  expect(container.querySelector(".app-header-title")).toHaveTextContent("봇");
  const koDetails = screen.getByRole("button", { name: "대화 세부 정보" });
  expect(screen.getByRole("button", { name: "상하 분할" })).not.toHaveAttribute("title");
  expect(screen.getByRole("button", { name: "좌우 분할" })).not.toHaveAttribute("title");
  expect(koDetails).not.toHaveAttribute("title");

  await user.hover(koDetails);
  expect(await screen.findByRole("tooltip")).toHaveTextContent("이 대화에서 확인하고 배우고 사용 중인 것");
});
