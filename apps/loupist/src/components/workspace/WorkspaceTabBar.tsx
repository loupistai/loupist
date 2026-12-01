import i18n, { useTranslation } from "@/i18n";
import { useEffect, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import {
  FileTextIcon,
  FolderIcon,
  GlobeIcon,
  PlusIcon,
  XIcon,
} from "lucide-react";
import { Spinner } from "@/components/ui/spinner";
import type {
  ChatWorkspaceSession,
  ChatWorkspaceTab,
} from "../../chat/workspace";
import {
  CHAT_MAP_TAB_ID,
  EVIDENCE_TAB_ID,
  WORK_TAB_ID,
  fixedTabShown,
  workspaceTabButtonId,
  workspaceTabPanelId,
  workspaceTabTitle,
} from "../../chat/workspace";

import { useChatMap } from "./ChatMapContext";

const t = i18n.getFixedT(null, "chat");


type Props = {
  session: ChatWorkspaceSession;
  activeTab?: ChatWorkspaceTab;
  menuOpen: boolean;
  layoutControls?: ReactNode;
  onMenuOpenChange: (open: boolean) => void;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tab: ChatWorkspaceTab) => void;
  onNewBrowser: () => void;
  onOpenFiles?: () => void;
};

/** Matches `.workspace-tabs { scroll-padding-inline }`. */
const TAB_SCROLL_PADDING = 16;

const tabIcon = (tab: ChatWorkspaceTab) => {
  if (tab.kind === "files") return <FolderIcon />;
  if (tab.kind === "browser") return <GlobeIcon />;
  return <FileTextIcon />;
};

/** Content arrived while the user was reading another tab. */
function NewContentBadge({ title }: { title: string }) {
  return <><span className="workspace-tab-badge" aria-hidden="true" /><span className="sr-only">{t("workspaceTabBar.newContent", { tab: title })}</span></>;
}

export function WorkspaceTabBar({
  session,
  activeTab,
  menuOpen,
  layoutControls,
  onMenuOpenChange,
  onSelectTab,
  onCloseTab,
  onNewBrowser,
  onOpenFiles,
}: Props) {
  useTranslation("chat");
  const chatMap = useChatMap();
  const addMenuRef = useRef<HTMLDetailsElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  const addTriggerRef = useRef<HTMLElement>(null);
  const menuFocusIndex = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (!menuOpen || menuFocusIndex.current === null) return;
    const items = addMenuRef.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not([disabled])');
    items?.[menuFocusIndex.current]?.focus();
    menuFocusIndex.current = null;
  }, [menuOpen]);
  useEffect(() => {
    if (!menuOpen) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !addMenuRef.current?.contains(event.target)) {
        onMenuOpenChange(false);
      }
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [menuOpen, onMenuOpenChange]);

  // Fixed tabs first, in the order of the questions they answer (Sources, Charts & files, Learned), then the closable readers in the order they opened.
  const closable = session.tabs.filter((tab) => tab.kind !== "evidence" && tab.kind !== "work");
  const tabIds = [EVIDENCE_TAB_ID, WORK_TAB_ID, ...(chatMap ? [CHAT_MAP_TAB_ID] : []), ...closable.map((tab) => tab.id)];
  const fixedShown = fixedTabShown(session, Boolean(chatMap?.active));
  const mapSelected = fixedShown === CHAT_MAP_TAB_ID;
  const workSelected = fixedShown === WORK_TAB_ID;
  const evidenceSelected = fixedShown === EVIDENCE_TAB_ID;
  const badged = (tabId: string) => session.badges?.includes(tabId) ?? false;

  const moveTabFocus = (event: KeyboardEvent, tabId: string) => {
    if (event.key === "Delete") {
      const index = closable.findIndex((tab) => tab.id === tabId);
      const tab = closable[index];
      if (!tab) return;
      event.preventDefault();
      const next = closable[index + 1] ?? closable[index - 1];
      onCloseTab(tab);
      document.getElementById(workspaceTabButtonId(next?.id ?? EVIDENCE_TAB_ID))?.focus();
      return;
    }
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const current = tabIds.indexOf(tabId);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? tabIds.length - 1
          : (current +
              (event.key === "ArrowRight" ? 1 : -1) +
              tabIds.length) %
            tabIds.length;
    const nextId = tabIds[next];
    if (nextId) {
      if (nextId === CHAT_MAP_TAB_ID) chatMap?.select();
      else { chatMap?.deselect(); onSelectTab(nextId); }
      document.getElementById(workspaceTabButtonId(nextId))?.focus();
    }
  };
  // A renamed tab can change width, so its title re-runs the scroll as well.
  const activeTabTitle = activeTab && workspaceTabTitle(activeTab);
  useLayoutEffect(() => {
    const list = tabsRef.current;
    const selected = list?.querySelector<HTMLElement>('[data-active="true"]');
    if (!list || !selected) return;
    // Scroll with the strip's inline padding, so the selected tab, even the first, is never cut mid-glyph.
    const left = Math.max(0, selected.offsetLeft - TAB_SCROLL_PADDING);
    const right = selected.offsetLeft + selected.offsetWidth + TAB_SCROLL_PADDING;
    if (left < list.scrollLeft) list.scrollLeft = left;
    else if (right > list.scrollLeft + list.clientWidth) list.scrollLeft = right - list.clientWidth;
  }, [activeTab?.id, activeTabTitle, mapSelected, evidenceSelected, workSelected]);
  // A soft fade marks the edge that has more tabs past it.
  useEffect(() => {
    const list = tabsRef.current;
    if (!list) return;
    const mark = () => {
      list.toggleAttribute("data-overflow-start", list.scrollLeft > 1);
      list.toggleAttribute("data-overflow-end", list.scrollLeft + list.clientWidth < list.scrollWidth - 1);
    };
    mark();
    list.addEventListener("scroll", mark, { passive: true });
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(mark) : null;
    observer?.observe(list);
    return () => { list.removeEventListener("scroll", mark); observer?.disconnect(); };
  }, [tabIds.length]);
  const evidenceTitle = t("sidePanel.tab.sources");
  const workTitle = t("sidePanel.tab.made");
  const learnedTitle = t("sidePanel.tab.learned");

  const moveMenuFocus = (event: KeyboardEvent<HTMLDetailsElement>) => {
    if (event.key === "Escape" && menuOpen) {
      event.preventDefault();
      event.stopPropagation();
      onMenuOpenChange(false);
      addTriggerRef.current?.focus();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not([disabled])'));
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
      : index < 0 ? event.key === "ArrowUp" ? items.length - 1 : 0
      : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    if (!menuOpen) {
      menuFocusIndex.current = next;
      onMenuOpenChange(true);
    } else {
      items[next]?.focus();
    }
  };

  return (
    <div className="workspace-tabbar">
      <div
        ref={tabsRef}
        className="workspace-tabs"
        style={{ gridTemplateColumns: `repeat(${tabIds.length}, max-content)` }}
      >
        <div className="workspace-tab-list" role="tablist" aria-label={t("workspaceTabBar.panelTabs")}>
        <div className="workspace-tab workspace-tab-fixed" style={{ gridColumn: tabIds.indexOf(EVIDENCE_TAB_ID) + 1 }} data-active={evidenceSelected || undefined}>
          <button id={workspaceTabButtonId(EVIDENCE_TAB_ID)} type="button" role="tab" aria-selected={evidenceSelected} aria-controls={workspaceTabPanelId(EVIDENCE_TAB_ID)} tabIndex={evidenceSelected ? 0 : -1}
            onClick={() => { chatMap?.deselect(); onSelectTab(EVIDENCE_TAB_ID); }} onKeyDown={event => moveTabFocus(event, EVIDENCE_TAB_ID)}>
            <span>{evidenceTitle}</span>
            {badged(EVIDENCE_TAB_ID) && !evidenceSelected ? <NewContentBadge title={evidenceTitle} /> : null}
          </button>
        </div>
        <div className="workspace-tab workspace-tab-fixed" style={{ gridColumn: tabIds.indexOf(WORK_TAB_ID) + 1 }} data-active={workSelected || undefined}>
          <button id={workspaceTabButtonId(WORK_TAB_ID)} type="button" role="tab" aria-selected={workSelected} aria-controls={workspaceTabPanelId(WORK_TAB_ID)} tabIndex={workSelected ? 0 : -1}
            onClick={() => { chatMap?.deselect(); onSelectTab(WORK_TAB_ID); }} onKeyDown={event => moveTabFocus(event, WORK_TAB_ID)}>
            <span>{workTitle}</span>
            {badged(WORK_TAB_ID) && !workSelected ? <NewContentBadge title={workTitle} /> : null}
          </button>
        </div>
        {chatMap ? <div className="workspace-tab workspace-tab-fixed" style={{ gridColumn: tabIds.indexOf(CHAT_MAP_TAB_ID) + 1 }} data-active={mapSelected || undefined}><button id={workspaceTabButtonId(CHAT_MAP_TAB_ID)} type="button" role="tab" aria-selected={mapSelected} aria-controls={workspaceTabPanelId(CHAT_MAP_TAB_ID)} tabIndex={mapSelected ? 0 : -1} onClick={() => chatMap.select()} onKeyDown={event => moveTabFocus(event, CHAT_MAP_TAB_ID)}><span>{learnedTitle}</span>{chatMap.badged ? <NewContentBadge title={learnedTitle} /> : null}</button></div> : null}
        {closable.map((tab) => {
          const title = workspaceTabTitle(tab);
          const selected = !mapSelected && tab.id === activeTab?.id;
          return (
            <div
              className="workspace-tab"
              data-tab-id={tab.id}
              style={{ gridColumn: tabIds.indexOf(tab.id) + 1 }}
              data-active={selected || undefined}
              key={tab.id}
            >
              <button
                id={workspaceTabButtonId(tab.id)}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={workspaceTabPanelId(tab.id)}
                title={title}
                tabIndex={selected ? 0 : -1}
                onClick={() => { chatMap?.deselect(); onSelectTab(tab.id); }}
                onKeyDown={(event) => moveTabFocus(event, tab.id)}
              >
                {tabIcon(tab)}
                <span>{title}</span>
                {badged(tab.id) && !selected ? <NewContentBadge title={title} /> : null}
                {tab.kind === "browser" && tab.loading && <Spinner />}
              </button>
            </div>
          );
        })}
        </div>
        {/* Actions share their tab's grid cell, outside the tablist's semantics. */}
        <div className="workspace-tab-actions" role="group" aria-label={t("workspaceTabBar.closeTabs")}>
        {closable.map(tab => <button
                key={tab.id}
                type="button"
                className="workspace-tab-close"
                data-tab-close={tab.id}
                style={{ gridColumn: tabIds.indexOf(tab.id) + 1 }}
                aria-label={t("workspaceTabBar.closeTab", { title: workspaceTabTitle(tab) })}
                onClick={(event) => {
                  const shouldRestore = event.currentTarget === document.activeElement;
                  const index = closable.findIndex((item) => item.id === tab.id);
                  const next = closable[index + 1] ?? closable[index - 1];
                  onCloseTab(tab);
                  if (shouldRestore) document.getElementById(workspaceTabButtonId(next?.id ?? EVIDENCE_TAB_ID))?.focus();
                }}
              >
                <XIcon />
              </button>)}
        </div>
      </div>
      <details
        ref={addMenuRef}
        className="workspace-add"
        open={menuOpen}
        onKeyDown={moveMenuFocus}
      >
        <summary ref={addTriggerRef} onClick={event => { event.preventDefault(); onMenuOpenChange(!menuOpen); }} aria-label={t("workspaceTabBar.addTab")} title={t("workspaceTabBar.addTab")} aria-haspopup="menu" aria-expanded={menuOpen}>
          <PlusIcon />
        </summary>
        <div className="workspace-add-menu" role="menu">
          {onOpenFiles ? <button type="button" role="menuitem" onClick={() => { onOpenFiles(); onMenuOpenChange(false); }}><FolderIcon /> {t("workspaceTabBar.browseFolder")}</button> : null}
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onNewBrowser();
              onMenuOpenChange(false);
            }}
          >
            <GlobeIcon />
            <span>
              <strong>{t("workspaceTabBar.newBrowserTab")}</strong>
              <small>{t("workspaceTabBar.openAnHTTPOrHTTPSAddress")}</small>
            </span>
          </button>
        </div>
      </details>
      {layoutControls ? <div className="workspace-tab-controls">{layoutControls}</div> : null}
    </div>
  );
}
