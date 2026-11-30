import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ReactNode } from "react";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { EVIDENCE_TAB_ID, evidenceEntry, pushEvidenceEntry, selectWorkspaceTab, showEvidenceList, WORK_TAB_ID, workWorkspaceTab, type ChatWorkspaceSession, type ChatWorkspaceTab } from "../../chat/workspace";
import type { ChatDestination, Open } from "../../chat/navigation";
import type { GrowthEvent, KnowledgeMap } from "../../contracts/knowledge";
import type { ChatArtifact, ChatEvidenceRef, ChatMessage } from "../../types";
import { evidenceFixture } from "../../test/evidenceFixtures";
import { OpenProvider } from "../navigation/Open";
import { ChatMapProvider } from "./ChatMapContext";
import { LEARNED_LIST_FROM } from "./ChatMiniMap";
import { ChatWorkspacePanel } from "./ChatWorkspacePanel";
import { WorkspaceWorkList } from "./WorkspaceWorkList";
import { workspaceOverlayMedia, workspacePanelLimits } from "./useWorkspacePanelResize";
import { defaultWorkspaceLayout } from "../../app/workspaceUiState";
import "../../styles/artifacts.css";

vi.mock("../map/MapCanvas", () => ({ default: ({ stats }: { stats: string }) => <div role="img" aria-label={stats} /> }));

// A filing in Korean with no page to open, so its citation opens the saved passage.
const filing: ChatEvidenceRef = evidenceFixture({ id: "ev-hanul", kind: "local_file", url: undefined, title: "한울정밀 3분기 실적 발표", provider: "한울정밀", excerpt: "영업이익률은 14.8%로 낮아졌습니다." });
const survey: ChatEvidenceRef = evidenceFixture({ id: "ev-morrow", kind: "local_file", url: undefined, title: "Morrow Steel supplier survey", provider: "Morrow Steel", excerpt: "Lead times fell to nine weeks." });
const messages: ChatMessage[] = [
  { id: "q", role: "user", content: "How did margins move at the two suppliers?", created_at: "2026-11-02T08:00:00Z" },
  { id: "a", role: "assistant", content: "Answer", created_at: "2026-11-02T08:01:00Z", status: "complete", evidence_refs: [filing, survey] },
];

const baseProps = (bridge: MockLoupistBridge) => ({
  bridge, loupistId: "loupist", threadId: "chat", open: true, theme: "light" as const, width: 620, height: 420, placement: "side" as const,
  onWidthChange: vi.fn(), onHeightChange: vi.fn(), onPlacementToggle: vi.fn(), onCloseTab: vi.fn(), onOpenArtifact: vi.fn(), onAskArtifact: vi.fn(),
  onOpenKnowledge: vi.fn(), onOpenKnowledgePage: vi.fn(), onAskKnowledge: vi.fn(), onNewBrowser: vi.fn(), onOpenLink: vi.fn(), onClose: vi.fn(),
});

/** The panel over a live session, as the shell holds it: a citation or a row opens the source's reader. */
function Shell({ initial, conversation, panel }: { initial: ChatWorkspaceSession; conversation?: ReactNode; panel?: Partial<ReturnType<typeof baseProps>> }) {
  const [bridge] = useState(() => new MockLoupistBridge({ delay_ms: 0 }));
  const [props] = useState(() => baseProps(bridge));
  const [session, setSession] = useState(initial);
  const updateTab = (tabId: string, update: (tab: ChatWorkspaceTab) => ChatWorkspaceTab) =>
    setSession((current) => ({ ...current, tabs: current.tabs.map((tab) => tab.id === tabId ? update(tab) : tab) }));
  const open: Open = async (to: ChatDestination) => {
    if (to.kind !== "evidence") return;
    setSession((current) => {
      const tab = pushEvidenceEntry(current.tabs.find((item) => item.kind === "evidence"), evidenceEntry(to.evidence));
      return { ...current, tabs: [...current.tabs.filter((item) => item.kind !== "evidence"), tab], active_tab_id: EVIDENCE_TAB_ID };
    });
  };
  return <OpenProvider open={open}>
    <div className="app-stage">
      <div className="app-stage-main">{conversation}</div>
      <ChatWorkspacePanel {...props} {...panel} session={session} workMessages={messages} onUpdateTab={updateTab} onSelectTab={(tabId) => setSession((current) => selectWorkspaceTab(current, tabId))} />
    </div>
  </OpenProvider>;
}

const citation = <p>Lead times fell. Margin fell to 14.8%. <button type="button" className="loupist-citation" data-evidence-id="ev-hanul">1</button></p>;
const reading = (evidence: ChatEvidenceRef): ChatWorkspaceSession => ({ tabs: [pushEvidenceEntry(undefined, evidenceEntry(evidence))], active_tab_id: EVIDENCE_TAB_ID });

const wideMatchMedia = window.matchMedia;
function narrowWindow(stageWidth: number) {
  Object.defineProperty(window, "matchMedia", { configurable: true, value: (query: string) => ({ matches: query === workspaceOverlayMedia, media: query, onchange: null, addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn() }) });
  const original = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("app-stage") ? DOMRect.fromRect({ width: stageWidth, height: 800 }) : original.call(this);
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(window, "matchMedia", { configurable: true, value: wideMatchMedia });
});

describe("the citation round trip", () => {
  it("goes from the reader to the index, marks the source there, and opens it again", async () => {
    const user = userEvent.setup();
    render(<Shell initial={reading(filing)} conversation={citation} />);
    const panel = screen.getByRole("complementary", { name: "Side panel" });
    expect(within(panel).getByText("영업이익률은 14.8%로 낮아졌습니다.")).toBeVisible();
    // From the keyboard, "All sources" lands on the row of the source just read.
    within(panel).getByRole("button", { name: "All sources" }).focus();
    await user.keyboard("{Enter}");
    const current = await within(panel).findByRole("button", { name: /한울정밀 3분기 실적 발표/ });
    expect(current).toHaveAttribute("aria-current", "true");
    await waitFor(() => expect(current).toHaveFocus());
    expect(within(panel).getByRole("button", { name: /Morrow Steel supplier survey/ })).not.toHaveAttribute("aria-current");
    expect(within(panel).queryByRole("button", { name: "All sources" })).toBeNull();
    // A row is the same act as the answer's citation: the reader opens at that source.
    await user.click(within(panel).getByRole("button", { name: /Morrow Steel supplier survey/ }));
    expect(await within(panel).findByText("Lead times fell to nine weeks.")).toBeVisible();
    // Opening the source that is already current also leaves the index.
    await user.click(within(panel).getByRole("button", { name: "All sources" }));
    await user.click(await within(panel).findByRole("button", { name: /Morrow Steel supplier survey/ }));
    expect(await within(panel).findByText("Lead times fell to nine weeks.")).toBeVisible();
  });

  it("returns from the source to the sentence that cites it", async () => {
    const user = userEvent.setup();
    render(<Shell initial={reading(filing)} conversation={citation} />);
    const chip = document.querySelector<HTMLElement>(".app-stage-main .loupist-citation")!;
    await user.click(await screen.findByRole("button", { name: "Show in answer" }));
    expect(chip).toHaveFocus();
    expect(chip).toHaveAttribute("data-cited-return");
  });

  it("offers no way back to an answer that does not cite the source on screen", async () => {
    render(<Shell initial={reading(survey)} conversation={citation} />);
    expect(await screen.findByText("Lead times fell to nine weeks.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Show in answer" })).toBeNull();
  });

  it("keeps the index while it is chosen and leaves it when any entry opens", () => {
    const tab = showEvidenceList(pushEvidenceEntry(undefined, evidenceEntry(filing)));
    expect(tab.list).toBe(true);
    expect(pushEvidenceEntry(tab, evidenceEntry(filing)).list).toBeUndefined();
    expect(pushEvidenceEntry(tab, evidenceEntry(survey)).list).toBeUndefined();
  });

  it("clears the All sources list flag when View saved passage opens a source from a browser tab", async () => {
    const user = userEvent.setup();
    const webSource = evidenceFixture({ id: "ev-web", url: "https://hanul.example/q3", title: "Hanul Q3 web", excerpt: "Saved web excerpt for passage check." });
    const evidenceTab = showEvidenceList(pushEvidenceEntry(undefined, evidenceEntry(webSource)));
    const browserTab = { id: "browser:q3", kind: "browser" as const, url: "https://hanul.example/q3", title: "Hanul Q3 web", loading: false, evidence_key: evidenceEntry(webSource).key };
    render(<Shell initial={{ tabs: [evidenceTab, browserTab], active_tab_id: browserTab.id }} />);
    await user.click(screen.getByRole("button", { name: "Saved passage" }));
    expect(await screen.findByText("Saved web excerpt for passage check.")).toBeVisible();
    expect(screen.getByRole("button", { name: "All sources" })).toBeVisible();
  });

  it("exits expanded desktop panel mode before revealing and focusing the cited sentence", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<Shell initial={reading(filing)} conversation={citation} panel={{ onClose }} />);
    const panel = screen.getByRole("complementary", { name: "Side panel" });
    const stageMain = document.querySelector<HTMLElement>(".app-stage-main")!;
    const chip = stageMain.querySelector<HTMLElement>(".loupist-citation")!;
    await user.click(within(panel).getByRole("button", { name: "Panel menu" }));
    await user.click(await screen.findByRole("menuitem", { name: "Expand" }));
    expect(panel).toHaveAttribute("data-expanded", "true");
    expect(stageMain.inert).toBe(true);

    await user.click(within(panel).getByRole("button", { name: "Show in answer" }));
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(panel).not.toHaveAttribute("data-expanded"));
    await waitFor(() => expect(stageMain.inert).toBe(false));
    await waitFor(() => expect(chip).toHaveFocus());
    expect(chip).toHaveAttribute("data-cited-return");
  });

  it("hides native browser bounds while the panel actions menu is open and restores them when closed", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    vi.spyOn(bridge, "browserTabOpen").mockResolvedValue({ tab_id: "native-1", url: "https://hanul.example/q3", title: "Hanul Q3 web", loading: false });
    const setBounds = vi.spyOn(bridge, "browserTabSetBounds").mockResolvedValue(undefined);
    const browserTab = { id: "browser:q3", kind: "browser" as const, url: "https://hanul.example/q3", title: "Hanul Q3 web", loading: false };
    render(<Shell initial={{ tabs: [browserTab], active_tab_id: browserTab.id }} panel={{ bridge }} />);

    await waitFor(() => expect(setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ tab_id: "native-1", visible: true })));
    await user.click(screen.getByRole("button", { name: "Panel menu" }));
    expect(await screen.findByRole("menuitem", { name: "Expand" })).toBeVisible();
    await waitFor(() => expect(setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ tab_id: "native-1", visible: false })));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menuitem", { name: "Expand" })).toBeNull());
    await waitFor(() => expect(setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ tab_id: "native-1", visible: true })));
  });
});

describe("the narrow window", () => {
  it("covers the stage as a dialog whose Close says Back to chat, and closes before it marks the sentence", async () => {
    narrowWindow(700);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const onClose = vi.fn();
      render(<Shell initial={reading(filing)} conversation={citation} panel={{ onClose }} />);
      const sheet = screen.getByRole("dialog", { name: "Side panel" });
      expect(sheet).toHaveAttribute("data-covers-stage", "true");
      const back = within(sheet).getByRole("button", { name: "Back to chat" });
      expect(back).toHaveAttribute("data-workspace-close");
      // The focus trap starts on the way back.
      expect(back).toHaveFocus();
      const chip = document.querySelector<HTMLElement>(".app-stage-main .loupist-citation")!;
      fireEvent.click(within(sheet).getByRole("button", { name: "Show in answer" }));
      expect(onClose).toHaveBeenCalledOnce();
      expect(chip).not.toHaveAttribute("data-cited-return");
      act(() => { vi.advanceTimersByTime(1); });
      expect(chip).toHaveAttribute("data-cited-return");
      fireEvent.click(back);
      expect(onClose).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it("keeps the icon Close while a strip of the conversation stays visible", () => {
    narrowWindow(1000);
    render(<Shell initial={reading(filing)} />);
    const sheet = screen.getByRole("dialog", { name: "Side panel" });
    expect(sheet).not.toHaveAttribute("data-covers-stage");
    expect(within(sheet).getByRole("button", { name: "Close panel" })).toBeVisible();
    expect(within(sheet).queryByRole("button", { name: "Back to chat" })).toBeNull();
  });
});

describe("resizing", () => {
  it("states its limits, steps from the keyboard, and returns to the default width on a double click", () => {
    const onWidthChange = vi.fn();
    render(<Shell initial={{ tabs: [] }} panel={{ onWidthChange }} />);
    const handle = screen.getByRole("separator", { name: "Resize panel" });
    expect(handle).toHaveAttribute("aria-valuemin", String(workspacePanelLimits.side.min));
    expect(handle).toHaveAttribute("aria-valuemax", String(workspacePanelLimits.side.max));
    expect(handle).toHaveAttribute("aria-valuenow", "620");
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(onWidthChange).toHaveBeenLastCalledWith(636);
    fireEvent.keyDown(handle, { key: "ArrowRight", shiftKey: true });
    expect(onWidthChange).toHaveBeenLastCalledWith(572);
    fireEvent.keyDown(handle, { key: "Home" });
    expect(onWidthChange).toHaveBeenLastCalledWith(workspacePanelLimits.side.min);
    fireEvent.keyDown(handle, { key: "End" });
    expect(onWidthChange).toHaveBeenLastCalledWith(workspacePanelLimits.side.max);
    fireEvent.doubleClick(handle);
    expect(onWidthChange).toHaveBeenLastCalledWith(defaultWorkspaceLayout().width);
  });
});

describe("scroll and keyboard", () => {
  it("scrolls the sources under a summary row that stays, with the tab bar outside the scrollport", () => {
    render(<Shell initial={{ tabs: [] }} />);
    const panel = screen.getByRole("complementary", { name: "Side panel" });
    const body = panel.querySelector<HTMLElement>(".workspace-tab-body")!;
    expect(getComputedStyle(body).overflowY).toBe("auto");
    expect(Number.parseFloat(getComputedStyle(body).minHeight)).toBe(0);
    const list = body.querySelector<HTMLElement>(".source-index")!;
    expect(getComputedStyle(list).overflow).toBe("auto");
    const head = list.querySelector<HTMLElement>(".panel-index-head")!;
    expect(getComputedStyle(head).position).toBe("sticky");
    expect(head).toContainElement(within(panel).getByText("2 sources", { selector: ".panel-summary-count" }));
    expect(panel.querySelector(".workspace-tabbar")!.closest(".workspace-tab-body")).toBeNull();
  });

  it("walks the fixed tabs in the order of the investor's questions, as a tablist with labelled panels", async () => {
    const user = userEvent.setup();
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    render(<ChatMapProvider bridge={bridge} loupistId="loupist" chatId="chat" messages={[]} onOpen={vi.fn()}><Shell initial={{ tabs: [] }} /></ChatMapProvider>);
    const tabs = within(screen.getByRole("tablist", { name: "Panel tabs" })).getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual(["Sources", "Charts & files", "Learned"]);
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tabpanel", { name: "Sources" })).toBeVisible();
    tabs[0]!.focus();
    await user.keyboard("{ArrowRight}");
    expect(tabs[1]).toHaveFocus();
    expect(await screen.findByRole("tabpanel", { name: "Charts & files" })).toBeVisible();
    await user.keyboard("{ArrowRight}");
    expect(tabs[2]).toHaveFocus();
    expect(await screen.findByRole("tabpanel", { name: "Learned" })).toBeVisible();
    await user.keyboard("{Home}");
    expect(tabs[0]).toHaveFocus();
    expect(screen.getByRole("tabpanel", { name: "Sources" })).toBeVisible();
    // Only the selected tab is a tab stop.
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([0, -1, -1]);
  });
});

describe("Charts & files", () => {
  const artifact = (index: number): ChatArtifact => ({ id: `work-${index}`, chat_session_id: "chat", kind: index % 3 === 0 ? "chart" : index % 3 === 1 ? "grid" : "markdown", title: index === 7 ? "Lindqvist Verkstad orderingång" : `Supplier margin ${index + 1}`, current_revision: 1, created_at_ms: 1_800_000_000_000 + index, updated_at_ms: 1_800_000_000_000 + index });
  const list = (items: ChatArtifact[], building: { key: string; title: string }[] = []) => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    vi.spyOn(bridge, "chatArtifactList").mockResolvedValue(items);
    return render(<WorkspaceWorkList bridge={bridge} loupistId="loupist" threadId="chat" refreshKey={0} building={building} onOpen={vi.fn(async () => {})} />);
  };

  it("says what will appear when nothing was made", async () => {
    list([]);
    expect(await screen.findByText("Charts, tables, documents and files your Loupist makes in this conversation appear here.")).toBeVisible();
    expect(document.querySelector(".panel-summary")).toBeNull();
  });

  it("shows a chart being prepared on top while a reply runs", async () => {
    list([artifact(1)], [{ key: "building", title: "Marge par fournisseur" }]);
    expect(await screen.findByText("Supplier margin 2")).toBeVisible();
    const rows = screen.getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("Marge par fournisseur");
    expect(rows[0]!.querySelector('[data-state="building"][role="status"]')).not.toBeNull();
    expect(rows[1]).toHaveTextContent("Supplier margin 2");
  });

  it("counts twelve outputs by kind and filters them by title", async () => {
    const user = userEvent.setup();
    list(Array.from({ length: 12 }, (_, index) => artifact(index)));
    expect(await screen.findByText("4 charts · 4 tables · 4 documents")).toBeVisible();
    expect(screen.getAllByRole("listitem")).toHaveLength(12);
    // Newest first.
    expect(screen.getAllByRole("listitem")[0]).toHaveTextContent("Supplier margin 12");
    await user.type(screen.getByRole("searchbox", { name: "Filter charts and files" }), "lindqvist");
    expect(screen.getByText("1 of 12 items")).toBeVisible();
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Clear filter" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(12);
  });

  it("opens an item of the list in the tab the answer's own card opens it in", async () => {
    render(<Shell initial={{ tabs: [workWorkspaceTab({ artifact_id: "note", revision: 1, kind: "markdown", title: "Saved note", digest: "a".repeat(64) }, "chat")], active_tab_id: WORK_TAB_ID }} />);
    expect(screen.getByRole("tab", { name: "Charts & files" })).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByRole("button", { name: "All work" })).toBeVisible();
  });
});

describe("Learned", () => {
  const names = (count: number): KnowledgeMap => ({
    nodes: Array.from({ length: count }, (_, index) => ({ id: `n${index}`, label: `Name ${index + 1}`, kind: "entity", degree: 1, watched: false })),
    edges: [{ id: "e", kind: "claim", source: "n0", target: "n1" }], worldRevisionId: "rev",
  } as KnowledgeMap);
  const added = (count: number): GrowthEvent[] => Array.from({ length: count }, (_, index) => ({ eventId: `e${index}`, kind: "entity_added", loupistId: "loupist", subjectId: `n${index}`, atMs: 1, originChatId: "chat", originMessageId: "a", recordId: "world", actor: "loupist", summary: "", beforeSummary: null, afterSummary: null }));
  const learned = async (count: number) => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    vi.spyOn(bridge, "knowledgeMap").mockResolvedValue(names(count));
    vi.spyOn(bridge, "knowledgeGrowthEvents").mockResolvedValue({ events: added(count), nextCursor: null });
    render(<ChatMapProvider bridge={bridge} loupistId="loupist" chatId="chat" messages={[]} onOpen={vi.fn()}><Shell initial={{ tabs: [] }} /></ChatMapProvider>);
    await userEvent.click(screen.getByRole("tab", { name: "Learned" }));
    return screen.findByRole("tabpanel", { name: "Learned" });
  };

  it("draws a small conversation as a map, with its count and actions in one row", async () => {
    const panel = await learned(3);
    expect(await within(panel).findByRole("img", { name: "3 names · 1 relationship" })).toBeVisible();
    const summary = panel.querySelector<HTMLElement>(".panel-summary")!;
    expect(summary).toHaveTextContent("3 names · 1 relationship");
    expect(within(summary).getByRole("radio", { name: "Map" })).toBeChecked();
    expect(within(summary).getByRole("button", { name: "Open in World" })).toBeVisible();
  });

  it.each([false, true])("does not return focus to a sidebar opener after leaving Chat, overlay=%s", async (overlay) => {
    if (overlay) narrowWindow(760);
    const opener = document.createElement("button");
    opener.textContent = "sidebar";
    document.body.append(opener);
    opener.focus();
    function sample(open: boolean) {
      return <Shell initial={reading(filing)} conversation={<div id="main-panel-chat" hidden={!open} />} panel={{ open }} />;
    }
    const view = render(sample(true));
    const focusTarget = screen.getByLabelText("Side panel").querySelector("button")!;
    focusTarget.focus();
    expect(focusTarget).toHaveFocus();
    view.rerender(sample(false));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 2)); });
    expect(opener).not.toHaveFocus();
    opener.remove();
  });

  it("lists a conversation with more names than a panel can draw", async () => {
    const panel = await learned(LEARNED_LIST_FROM + 140);
    expect(await within(panel).findByRole("table", { name: "List view" })).toBeVisible();
    expect(within(panel).getByRole("radio", { name: "List" })).toBeChecked();
    expect(panel.querySelector(".panel-summary")).toHaveTextContent("200 names · 1 relationship");
    // The reader's choice wins over the default.
    await userEvent.click(within(panel).getByRole("radio", { name: "Map" }));
    expect(await within(panel).findByRole("img")).toBeVisible();
  });
});
