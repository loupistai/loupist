import i18n, { useTranslation } from "@/i18n";
import { formatNumber } from "@/i18n/format";
import { chatSessionKey } from "../../chat/sessionRegistry";
import { runningHandoffChats } from "../../chat/useHostedRun";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  ApertureIcon, ArrowLeftIcon, CalendarClockIcon, ListFilterIcon, NetworkIcon, PlusIcon, SearchIcon, SettingsIcon, StarIcon, XIcon, type LucideIcon,
} from "lucide-react";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupContent,
  SidebarGroupLabel, SidebarHeader, SidebarMenu,
  SidebarMenuButton, SidebarMenuItem, useSidebar,
} from "@/components/ui/sidebar";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { settingsSections, type AppDestinationId, type AppTab, type SettingsSection } from "../../app/navigation";
import { useExtensionAvailability } from "../../app/extensionAvailability";
import { LoupistChatItem } from "./LoupistChatItem";
import { LoupistSwitcher } from "./LoupistSwitcher";
import { SidebarResizeHandle } from "./SidebarResizeHandle";
import { NeedsAttention } from "./NeedsAttention";
import { isMacPlatform } from "../../lib/platform";
import { eligibleResearchSessions, getLoupistChatList, RECENT_CHAT_COUNT, recentLoupistChats, type ResearchSessionFilter } from "./loupistNavigation";
import { shortcutFor, tabShortcut } from "../../app/shortcuts";
import { matchesSetting, normalizeSetting, settingTranslations, type SettingResult } from "../settings/settingSearch";
import { APP_DESTINATIONS } from "../../app/navigation";
import type { ChatThread, LoupistSummary } from "../../types";
import { waitingLabel, type WorldProcessing } from "../../knowledge/mapProcessing";
import type { UnsentDraftKeysStore } from "../../app/useChatDrafts";
import "../../styles/navigation.css";

const EMPTY_DRAFT_KEYS: ReadonlySet<string> = new Set();
const NOOP_SUBSCRIBE = () => () => {};
const EMPTY_DRAFT_KEYS_SNAPSHOT = () => EMPTY_DRAFT_KEYS;

type Props = {
  attentionCount?: number | null;
  attentionIncomplete?: boolean;
  finishedThreadKeys?: ReadonlySet<string>;
  onOpenAttention?: () => void;
  onAllSessions?: () => void;
  tab: AppTab;
  selectedLoupist: LoupistSummary | null;
  /** Every Loupist, for the switcher at the top of the sidebar. */
  loupists: LoupistSummary[];
  /** Loupists with a reply or a scheduled run in progress. */
  runningLoupists: ReadonlySet<string>;
  /** Unread scheduled results per Loupist. */
  unreadCounts: Record<string, number>;
  onSelectLoupist: (id: string) => void;
  onCreateLoupist: () => void;
  onLoupistSettings: () => void;
  loading: boolean;
  threadsByLoupist: Record<string, ChatThread[]>;
  /** The chat on screen, or null while another page covers the conversation. */
  activeThreadId: string | null;
  /** Chats with a reply running that this window streams or the host reported on reload (keys from `chatSessionKey`). */
  runningThreadKeys: ReadonlySet<string>;
  savingThreadKeys: ReadonlySet<string>;
  /** Chats with unsent composer text (keys from `chatSessionKey`). */
  draftThreadKeys?: ReadonlySet<string>;
  /** Store-backed unsent draft keys so typing only re-renders navigation on empty/non-empty transitions. */
  draftThreadKeysStore?: UnsentDraftKeysStore;
  settingsSection: SettingsSection;
  updateAvailable: boolean;
  onTabChange: (tab: AppTab) => void;
  settingsQuery?: string;
  onSettingsQuery?: (value: string) => void;
  indexedSettings?: Partial<Record<SettingsSection, SettingResult[]>>;
  onSettingsSectionChange: (section: SettingsSection, target?: SettingResult) => void;
  onExitSettings: () => void;
  onCreateThread: (loupistId: string) => void;
  onSelectThread: (thread: ChatThread) => void;
  onRenameThread: (thread: ChatThread) => void;
  onSearch: () => void;
  onDeleteThread: (thread: ChatThread) => void;
  onExportThread?: (thread: ChatThread, format: "md" | "pdf") => void;
  /** Unread scheduled results for the selected Loupist, shown on the Schedule row. */
  scheduleUnread?: number;
  scheduleRunning?: readonly string[];
  mapProcessing?: WorldProcessing["activity"];
  /** Opens a destination from the same list as the View menu. */
  onDestination?: (id: AppDestinationId) => void;
  /** An overlay (Loupist settings, Asset page, Gallery) covers the background tab. */
  covered?: boolean;
  /** Loupist settings overlay is open for the selected Loupist. */
  loupistSettingsOpen?: boolean;
};

export function AppNavigation({
  attentionCount = null, attentionIncomplete, finishedThreadKeys = new Set(), onOpenAttention, onAllSessions, tab, selectedLoupist, loupists, runningLoupists, unreadCounts,
  onSelectLoupist, onCreateLoupist, onLoupistSettings, loading, threadsByLoupist, activeThreadId,
  runningThreadKeys, savingThreadKeys, draftThreadKeys, draftThreadKeysStore, settingsSection, settingsQuery: settingsSearch = "", onSettingsQuery: setSettingsSearch, indexedSettings, updateAvailable, onTabChange, onSettingsSectionChange, onExitSettings,
  onCreateThread, onSelectThread, onRenameThread, onDeleteThread, onExportThread, onSearch, scheduleUnread = 0, scheduleRunning = [], mapProcessing, onDestination, covered = false, loupistSettingsOpen = false,
}: Props) {
  useTranslation();
  const subscribedDraftKeys = useSyncExternalStore(
    draftThreadKeysStore ? draftThreadKeysStore.subscribe : NOOP_SUBSCRIBE,
    draftThreadKeysStore ? draftThreadKeysStore.getSnapshot : EMPTY_DRAFT_KEYS_SNAPSHOT,
  );
  const resolvedDraftThreadKeys = draftThreadKeysStore ? subscribedDraftKeys : (draftThreadKeys ?? EMPTY_DRAFT_KEYS);
  const { isMobile, setOpenMobile, state } = useSidebar();
  const searchShortcut = shortcutFor("palette");
  const newChatShortcut = shortcutFor("newChat");
  const canStartChat = selectedLoupist != null && !loading && selectedLoupist.availability.status === "available";
  const { userSkills } = useExtensionAvailability();
  const sections = settingsSections(userSkills);
  const query = normalizeSetting(settingsSearch);
  const searching = Boolean(query);
  const language = i18n.resolvedLanguage ?? i18n.language;
  const aliases = useMemo(() => searching ? settingTranslations(language) : () => [], [searching, language]);
  const settingResults = query ? sections.flatMap(page =>
    (indexedSettings?.[page.id] ?? []).filter(item => normalizeSetting(item.label) !== normalizeSetting(page.label)
      && matchesSetting(item.label, item.description, query, aliases)).map(item => ({ ...item, pageLabel: page.label }))) : [];
  const matchesPage = (item: typeof sections[number]) => matchesSetting(item.label, [item.keywords, item.caption, item.description].join(" "), query, aliases);
  const [sessionFilterByLoupist, setSessionFilterByLoupist] = useState<Record<string, ResearchSessionFilter>>({});
  const sessionFilter: ResearchSessionFilter = selectedLoupist ? (sessionFilterByLoupist[selectedLoupist.id] ?? "default") : "default";
  const selectedThreads = selectedLoupist ? threadsByLoupist[selectedLoupist.id] : undefined;
  const eligibleSessions = useMemo(() => eligibleResearchSessions(selectedThreads, sessionFilter), [selectedThreads, sessionFilter]);
  const recent = selectedLoupist ? recentLoupistChats(getLoupistChatList(selectedThreads, activeThreadId, sessionFilter), activeThreadId, selectedLoupist.id, sessionFilter) : [];
  const activeFilterLabel = sessionFilter === "scheduled"
    ? i18n.t("app:shell.sessionFilterScheduled")
    : sessionFilter === "all"
      ? i18n.t("app:shell.sessionFilterAll")
      : i18n.t("app:shell.sessionFilterDefault");
  const emptySessionsText = sessionFilter === "scheduled"
    ? i18n.t("app:shell.sessionsEmptyScheduled")
    : sessionFilter === "all"
      ? i18n.t("app:shell.sessionsEmptyAll")
      : i18n.t("app:shell.sessionsEmpty");
  const iconOnly = !isMobile && state === "collapsed";
  const [searchTooltipOpen, setSearchTooltipOpen] = useState(false);
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const [filterTooltipOpen, setFilterTooltipOpen] = useState(false);
  const [newTooltipOpen, setNewTooltipOpen] = useState(false);
  const [settingsTooltipOpen, setSettingsTooltipOpen] = useState(false);
  useEffect(() => {
    setSearchTooltipOpen(false);
    setFilterTooltipOpen(false);
    setNewTooltipOpen(false);
    setSettingsTooltipOpen(false);
  }, [tab, iconOnly, selectedLoupist?.id]);
  // On a short window the section list scrolls above Back: the open section's row stays in view there.
  const settingsList = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const list = settingsList.current;
    const row = list?.querySelector<HTMLElement>(`#settings-section-${settingsSection}`);
    if (list && row) keepInView(list, row);
  }, [tab, settingsSection]);
  const openDestination = (id: AppDestinationId) => { onDestination?.(id); closeMobile(); };
  /**
   * Bot, Following, Map, Lens and Schedule: one row each, with the ⌘ key where the destination has one.
   * Each is a destination: choosing it again keeps it open, and the row of the place on screen is raised.
   * Map and Lens open beside the conversation; while one is open its row is the current place.
   */
  let mapActivity: string | undefined;
  let mapActivityHint: string | undefined;
  if (mapProcessing?.kind === "building") {
    const count = mapProcessing.sourceCount;
    mapActivity = count ? i18n.t("app:shell.mapBuildingFromSources", { count, formattedCount: formatNumber(count) })
      : i18n.t("app:shell.mapBuilding");
    mapActivityHint = count ? i18n.t("app:shell.mapBuildingFromSourcesHint", { count, formattedCount: formatNumber(count) })
      : i18n.t("app:shell.mapBuildingHint");
  } else if (mapProcessing?.kind === "waiting") {
    switch (mapProcessing.reason) {
      case "provider_disconnected": mapActivity = i18n.t("app:shell.mapWaitingForModel"); break;
      case "paused": mapActivity = i18n.t("app:shell.mapBuildingPaused"); break;
      case "disabled": mapActivity = i18n.t("app:shell.mapBuildingOff"); break;
      default: mapActivity = waitingLabel(mapProcessing);
    }
    mapActivityHint = mapActivity;
  }
  const scheduleActivity = scheduleRunning.length === 1
    ? i18n.t("app:shell.scheduleRunning", { title: scheduleRunning[0] })
    : scheduleRunning.length > 1 ? i18n.t("app:shell.scheduleRunsInProgress", { count: scheduleRunning.length }) : undefined;
  const placeRow = ({ id, icon: Icon, active, onClick, unread = 0, activity, activityHint, spinning = Boolean(activity) }: { id: AppDestinationId; icon: LucideIcon; active: boolean; onClick: () => void; unread?: number; activity?: string; activityHint?: string; spinning?: boolean }) => {
    const label = i18n.t(`app:shell.tabs.${id}`);
    const index = APP_DESTINATIONS.findIndex(item => item.id === id);
    const shortcut = index >= 0 ? tabShortcut(index + 1) : undefined;
    const unreadId = `sidebar-${id}-unread`;
    const statusId = `sidebar-${id}-status`;
    const showUnread = !activity && unread > 0;
    const tooltipLabel = activityHint ?? activity ?? (shortcut ? `${label} ${shortcut}` : label);
    const describedBy = [showUnread ? unreadId : null, activityHint ? statusId : null].filter(Boolean).join(" ") || undefined;
    const button = (
      <SidebarMenuButton type="button" className="loupist-chat-button" data-sidebar-schedule={id === "schedule" || undefined}
        isActive={active} aria-current={active ? "page" : undefined}
        aria-label={activity ?? (iconOnly || showUnread ? label : undefined)} aria-describedby={describedBy} onClick={onClick}>
        <Icon className="loupist-home-icon" aria-hidden="true" />
        {iconOnly ? null : <span className="loupist-chat-title">{label}</span>}
        {spinning ? <Spinner className="thread-running" role="img" aria-hidden="true" data-world-spinner={id === "map" ? "true" : undefined} />
          : showUnread ? <><span className="shell-unread" aria-hidden="true">{unread}</span><span className="sr-only" id={unreadId}>{i18n.t("app:shell.unreadScheduledResults", { count: unread })}</span></>
          : !iconOnly && shortcut ? <kbd className="loupist-place-key" aria-hidden="true">{shortcut}</kbd> : null}
        {activityHint ? <span className="sr-only" id={statusId}>{activityHint}</span> : null}
      </SidebarMenuButton>
    );
    // Keep the trigger mounted so an activity update can't interrupt a click.
    return <SidebarMenuItem key={id} className="loupist-chat-row loupist-place-row" data-sidebar-place={id}>
      <Tooltip>
        <TooltipTrigger asChild>{button}</TooltipTrigger>
        <TooltipContent side="right" sideOffset={8}>{tooltipLabel}</TooltipContent>
      </Tooltip>
    </SidebarMenuItem>;
  };
  const sessions = recent.filter(thread => !thread.home);
  // Research sessions running a hand-off, as the host reports on each, whether or not this window has joined it.
  const handoffs = useMemo(() => runningHandoffChats(selectedThreads ?? []), [selectedThreads]);
  const row = (thread: ChatThread) => {
    const key = chatSessionKey(thread.loupist_id, thread.id);
    const active = thread.id === activeThreadId;
    // A session spins while a reply runs there; Bot, for its own reply or a hand-off it started,
    // only while it is not the open view: its header shows its own reply, the session's row the hand-off.
    const running = thread.home ? !active && (runningThreadKeys.has(key) || handoffs.size > 0) : runningThreadKeys.has(key) || handoffs.has(thread.id);
    return <LoupistChatItem iconOnly={iconOnly} key={key} thread={thread} active={active} running={running} saving={savingThreadKeys.has(key)} finished={finishedThreadKeys.has(key)} draft={resolvedDraftThreadKeys.has(key)}
      onSelect={item => { onSelectThread(item); closeMobile(); }} onSchedule={thread.home ? () => navigate("schedule") : undefined} onRename={onRenameThread} onDelete={onDeleteThread} onExport={onExportThread} />;
  };
  const closeMobile = () => { if (isMobile) setOpenMobile(false); };
  const navigate = (next: AppTab) => { onTabChange(next); closeMobile(); };

  const attentionEntry = onOpenAttention && <NeedsAttention count={attentionCount} incomplete={attentionIncomplete} compact={iconOnly && tab !== "settings"}
    onOpen={() => { closeMobile(); onOpenAttention(); }} />;
  const updateBadge = updateAvailable ? <span className="shell-update-badge" data-testid="shell-update-badge" aria-label={i18n.t("app:shell.updateAvailable")}>{i18n.t("app:shell.updateBadge")}</span> : null;
  // The icon rail cannot fit the word. A dot stays inside the Settings hit target; the label and tooltip still name the update.
  const railUpdateMark = updateAvailable && iconOnly ? <span className="shell-update-dot" data-testid="shell-update-dot" aria-hidden="true" /> : updateBadge;
  const settingsLabel = updateAvailable ? i18n.t("app:shell.settingsWithUpdate") : i18n.t("app:shell.settings");

  if (tab === "settings") {
    return (
      <Sidebar className="app-navigation settings-navigation" collapsible={isMobile ? "offcanvas" : "none"} aria-label={i18n.t("app:appNavigation.settingsNavigation")}>
        <SidebarHeader className="p-3" data-tauri-drag-region={isMacPlatform() ? "deep" : undefined}>
          <div className="navigation-toolbar" data-tauri-drag-region={isMacPlatform() ? "deep" : undefined} />
          <div className="app-brand"><strong>{i18n.t("app:appNavigation.settings")}</strong></div>
          {attentionEntry}
          <div className="settings-search"><SearchIcon aria-hidden="true" />
            <input type="search" aria-label={i18n.t("app:appNavigation.searchSettings")} placeholder={i18n.t("app:appNavigation.findASetting")} value={settingsSearch} onChange={(event) => setSettingsSearch?.(event.target.value)} />
            {settingsSearch ? <button type="button" aria-label={i18n.t("app:appNavigation.clearSettingsSearch")} onClick={() => setSettingsSearch?.("")}><XIcon /></button> : null}
          </div>
        </SidebarHeader>
        <SidebarContent ref={settingsList}>
          <nav aria-label={i18n.t("app:appNavigation.settingsSections")}>
            {(["research", "application"] as const).map((group) => {
              const items = sections.filter((item) => item.group === group && matchesPage(item));
              return items.length ? <SidebarGroup key={group}>
                <SidebarGroupLabel>{i18n.t(`app:appNavigation.${group}`)}</SidebarGroupLabel>
                <SidebarGroupContent><SidebarMenu className="gap-1">
                  {items.map((item) => <SidebarMenuItem key={item.id}>
                    <SidebarMenuButton id={`settings-section-${item.id}`} type="button"
                      isActive={settingsSection === item.id}
                      aria-current={settingsSection === item.id ? "page" : undefined}
                      onClick={() => { onSettingsSectionChange(item.id); closeMobile(); }}>
                      <span className="settings-nav-label"><span>{item.label}</span>{item.caption ? <small className="settings-nav-caption" aria-hidden="true">{item.caption}</small> : null}</span>
                      {item.id === "updates" ? updateBadge : null}
                    </SidebarMenuButton>
                  </SidebarMenuItem>)}
                </SidebarMenu></SidebarGroupContent>
              </SidebarGroup> : null;
            })}
            {settingResults.map(item => <SidebarMenuButton key={`${item.section}:${item.label}`} type="button" data-setting-result={item.section} aria-label={item.label}
              onClick={() => { onSettingsSectionChange(item.section, { ...item }); closeMobile(); }}>
              <span className="settings-nav-label"><span>{item.label}</span><small className="settings-nav-caption">{item.pageLabel}</small></span>
            </SidebarMenuButton>)}
            {!settingResults.length && !sections.some(matchesPage) ? <p className="settings-search-empty" role="status">{i18n.t("app:appNavigation.noSettingsFound")}</p> : null}
          </nav>
        </SidebarContent>
        <SidebarFooter className="navigation-footer">
          <SidebarMenu><SidebarMenuItem><SidebarMenuButton type="button" onClick={() => { onExitSettings(); closeMobile(); }}>
            <ArrowLeftIcon /><span>{i18n.t("app:appNavigation.backToApp")}</span>
          </SidebarMenuButton></SidebarMenuItem></SidebarMenu>
        </SidebarFooter>
      </Sidebar>
    );
  }

  return (
    <TooltipProvider delayDuration={250}>
      <Sidebar className="app-navigation" collapsible="icon" aria-label={i18n.t("app:appNavigation.applicationNavigation")}>
        <SidebarHeader data-tauri-drag-region={isMacPlatform() ? "deep" : undefined}>
          <div className="navigation-toolbar" data-tauri-drag-region={isMacPlatform() ? "deep" : undefined} />
          {selectedLoupist ? <LoupistSwitcher loupist={selectedLoupist} loupists={loupists} runningLoupists={runningLoupists} unreadCounts={unreadCounts} iconOnly={iconOnly} active={loupistSettingsOpen}
            locationKey={JSON.stringify([tab, activeThreadId, covered])}
            onSelect={id => { onSelectLoupist(id); closeMobile(); }} onCreate={() => { onCreateLoupist(); closeMobile(); }} onSettings={() => { onLoupistSettings(); closeMobile(); }} /> : null}
          <Tooltip open={iconOnly && searchTooltipOpen} onOpenChange={(next) => setSearchTooltipOpen(iconOnly ? next : false)}>
            <TooltipTrigger asChild>
              <Button variant="ghost" className="navigation-command navigation-search" aria-label={iconOnly ? i18n.t("app:shell.searchShortcut", { shortcut: searchShortcut }) : undefined}
                onClick={() => { setSearchTooltipOpen(false); onSearch(); closeMobile(); }}>
                <SearchIcon /><span>{i18n.t("app:shell.search")}</span><kbd aria-hidden="true">{searchShortcut}</kbd>
              </Button>
            </TooltipTrigger>
            <TooltipContent side="right" sideOffset={8}>
              {i18n.t("app:shell.searchShortcut", { shortcut: searchShortcut })}
            </TooltipContent>
          </Tooltip>
        </SidebarHeader>
        <SidebarContent><SidebarGroup className="loupist-navigation" data-testid="loupist-navigation">
          <SidebarMenu className="loupist-places">{recent.filter(thread => thread.home).map(row)}
            {selectedLoupist ? <>
              {placeRow({ id: "following", icon: StarIcon, active: !covered && tab === "following", onClick: () => openDestination("following") })}
              {placeRow({ id: "map", icon: NetworkIcon, active: !covered && tab === "map", onClick: () => openDestination("map"), activity: mapActivity, activityHint: mapActivityHint, spinning: mapProcessing?.kind === "building" })}
              {placeRow({ id: "lens", icon: ApertureIcon, active: !covered && tab === "lens", onClick: () => openDestination("lens") })}
              {placeRow({ id: "schedule", icon: CalendarClockIcon, active: !covered && tab === "schedule", onClick: () => navigate("schedule"), unread: scheduleUnread, activity: scheduleActivity })}
            </> : null}
          </SidebarMenu>
          {attentionEntry}
          <div className="loupist-list-heading">
            <SidebarGroupLabel>{i18n.t("app:shell.sessions")}</SidebarGroupLabel>
            <div className="loupist-list-actions">
              {!iconOnly && selectedLoupist ? (
                <DropdownMenu open={filterMenuOpen} onOpenChange={(next) => { setFilterMenuOpen(next); if (next) setFilterTooltipOpen(false); }}>
                  <Tooltip open={!filterMenuOpen && filterTooltipOpen} onOpenChange={(next) => setFilterTooltipOpen(filterMenuOpen ? false : next)}>
                    <TooltipTrigger asChild>
                      <DropdownMenuTrigger asChild>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          className="navigation-filter"
                          data-testid="navigation-session-filter"
                          data-filter={sessionFilter}
                          data-active={sessionFilter !== "default" || undefined}
                          aria-label={i18n.t("app:shell.sessionFilterAria", { filter: activeFilterLabel })}
                        >
                          <ListFilterIcon aria-hidden="true" />
                        </Button>
                      </DropdownMenuTrigger>
                    </TooltipTrigger>
                    <TooltipContent side="right" sideOffset={8}>
                      {i18n.t("app:shell.sessionFilterAria", { filter: activeFilterLabel })}
                    </TooltipContent>
                  </Tooltip>
                  <DropdownMenuContent side="right" align="start">
                    <DropdownMenuRadioGroup
                      value={sessionFilter}
                      onValueChange={(value) => {
                        setSessionFilterByLoupist((prev) => ({ ...prev, [selectedLoupist.id]: value as ResearchSessionFilter }));
                      }}
                    >
                      <DropdownMenuRadioItem value="default">{i18n.t("app:shell.sessionFilterDefault")}</DropdownMenuRadioItem>
                      <DropdownMenuRadioItem value="scheduled">{i18n.t("app:shell.sessionFilterScheduled")}</DropdownMenuRadioItem>
                      <DropdownMenuRadioItem value="all">{i18n.t("app:shell.sessionFilterAll")}</DropdownMenuRadioItem>
                    </DropdownMenuRadioGroup>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
              <Tooltip open={newTooltipOpen} onOpenChange={setNewTooltipOpen}>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="icon-sm" className="navigation-new" data-testid="navigation-new" disabled={!canStartChat} aria-label={i18n.t("app:shell.newResearch")}
                    onClick={() => { setNewTooltipOpen(false); if (selectedLoupist) onCreateThread(selectedLoupist.id); closeMobile(); }}>
                    <PlusIcon aria-hidden="true" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="right" sideOffset={8}>
                  {`${i18n.t("app:shell.newResearchHint")} ${newChatShortcut}`}
                </TooltipContent>
              </Tooltip>
            </div>
          </div>
          {iconOnly ? null : sessions.length ? <SidebarMenu className="loupist-sessions">{sessions.map(row)}</SidebarMenu>
            : <p className="loupist-sessions-empty" data-sessions-empty>{emptySessionsText}</p>}
          {!iconOnly && sessionFilter === "default" && eligibleSessions.length > RECENT_CHAT_COUNT && onAllSessions ? (
            <button type="button" className="loupist-sessions-all" data-testid="sidebar-all-sessions" onClick={() => { onAllSessions(); closeMobile(); }}>
              {i18n.t("app:shell.allSessions", { formattedCount: formatNumber(eligibleSessions.length) })}
            </button>
          ) : null}
        </SidebarGroup></SidebarContent>
        <SidebarFooter className="navigation-footer">
          <SidebarMenu><SidebarMenuItem>
            <Tooltip open={iconOnly && settingsTooltipOpen} onOpenChange={(next) => setSettingsTooltipOpen(iconOnly ? next : false)}>
              <TooltipTrigger asChild>
                <SidebarMenuButton id="main-tab-settings" aria-label={settingsLabel} onClick={() => { setSettingsTooltipOpen(false); navigate("settings"); }}><SettingsIcon /><span>{i18n.t("app:shell.settings")}</span>{railUpdateMark}</SidebarMenuButton>
              </TooltipTrigger>
              <TooltipContent side="right" sideOffset={8}>
                {settingsLabel}
              </TooltipContent>
            </Tooltip>
          </SidebarMenuItem></SidebarMenu>
        </SidebarFooter>
        <SidebarResizeHandle />
      </Sidebar>
    </TooltipProvider>
  );
}

/** Scrolls `list` only as far as it takes to show all of `row`; the window never moves. */
function keepInView(list: HTMLElement, row: HTMLElement) {
  const bounds = list.getBoundingClientRect();
  const box = row.getBoundingClientRect();
  if (box.bottom > bounds.bottom) list.scrollTop += box.bottom - bounds.bottom;
  else if (box.top < bounds.top) list.scrollTop -= bounds.top - box.top;
}

/** Below this width the sidebar starts as an icon rail; above it, expanded. */
const RAIL_QUERY = "(max-width: 939px)";
const subscribeRail = (onChange: () => void) => {
  const query = window.matchMedia(RAIL_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
};

/** Whether the window is in the width range where the sidebar starts as an icon rail. */
export function useRailWidth() {
  return useSyncExternalStore(subscribeRail, () => window.matchMedia(RAIL_QUERY).matches, () => false);
}

/**
 * Whether the sidebar is expanded. A narrow window keeps its own choice, so expanding the
 * rail at 800 px does not carry into the wide layout, and the reverse.
 */
export function useSidebarOpen() {
  const narrow = useRailWidth();
  const [wideOpen, setWideOpen] = useState(true);
  const [narrowOpen, setNarrowOpen] = useState(false);
  const setOpen = useCallback((next: boolean) => (narrow ? setNarrowOpen : setWideOpen)(next), [narrow]);
  return { open: narrow ? narrowOpen : wideOpen, setOpen };
}
