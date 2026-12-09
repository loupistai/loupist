import i18n, { useTranslation } from "@/i18n";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import type {
  BrowserBounds,
  BrowserTabBoundsRequest,
  BrowserTabEvent,
  BrowserUrlError,
  LoupistBridge,
} from "../../types";
import type {
  BrowserWorkspaceTab,
  ChatWorkspaceSession,
  ChatWorkspaceTab,
} from "../../chat/workspace";
import { commandErrorCode, errorMessage } from "../../lib/errors";
import { parseCredentialFreeHttpUrl } from "../../lib/credentialFreeUrl";

const t = i18n.getFixedT(null, "chat");

const browserUrlMessage = (reason: BrowserUrlError) => {
  switch (reason) {
    case "too_long": return t("useNativeBrowserTabs.addressTooLong");
    case "credentials": return t("useNativeBrowserTabs.addressContainsSignInDetails");
    case "unsupported_protocol": return t("useNativeBrowserTabs.onlyWebAddresses");
    default: return t("useNativeBrowserTabs.invalidWebAddress");
  }
};

/** Only the fields described by this event may replace the open snapshot. */
function browserEventPatch(event: Exclude<BrowserTabEvent, { type: "open_requested" }>): Partial<BrowserWorkspaceTab> | undefined {
  switch (event.type) {
    case "history_changed":
      return { can_go_back: event.can_go_back, can_go_forward: event.can_go_forward };
    case "load_started":
      return parseCredentialFreeHttpUrl(event.url) ? { url: event.url, loading: true, error: undefined } : undefined;
    case "load_finished":
      return parseCredentialFreeHttpUrl(event.url) ? { url: event.url, loading: false } : undefined;
    case "title_changed":
      return event.title ? { title: event.title } : undefined;
    case "navigation_blocked":
      return { loading: false, error: browserUrlMessage(event.reason) };
    case "download_blocked":
      return { loading: false, error: t("useNativeBrowserTabs.downloadsAreNotAvailableInTheInAppBrowser") };
  }
}

const browserFailureMessage = (cause: unknown, fallback: string) => {
  switch (commandErrorCode(cause)) {
    case "browser_url_too_long": return browserUrlMessage("too_long");
    case "browser_url_invalid": return browserUrlMessage("invalid");
    case "browser_url_credentials": return browserUrlMessage("credentials");
    case "browser_url_unsupported_protocol": return browserUrlMessage("unsupported_protocol");
    default: return fallback;
  }
};

type Options = {
  bridge: LoupistBridge;
  loupistId: string;
  threadId: string;
  open: boolean;
  session: ChatWorkspaceSession;
  activeTab?: BrowserWorkspaceTab;
  menuOpen: boolean;
  placement: "side" | "bottom";
  width: number;
  height: number;
  onUpdateTab: (
    tabId: string,
    update: (tab: ChatWorkspaceTab) => ChatWorkspaceTab,
  ) => void;
  onOpenLink: (url: string) => void;
};

const browserBounds = (element: HTMLElement | null): BrowserBounds => {
  const rect = element?.getBoundingClientRect();
  return {
    x: Math.max(0, Math.round(rect?.left ?? 0)),
    y: Math.max(0, Math.round(rect?.top ?? 0)),
    width: Math.max(1, Math.round(rect?.width ?? 1)),
    height: Math.max(1, Math.round(rect?.height ?? 1)),
  };
};

// Native child webviews paint above the DOM. Test each floating layer against the article viewport.
const FLOATING_OVERLAY_SELECTOR = [
  '[data-slot="dialog-content"]',
  '[data-slot="alert-dialog-content"]',
  '[data-slot="sheet-content"]',
  '[data-slot="sidebar"][data-mobile="true"]',
  '[data-slot="dropdown-menu-content"]',
  '[data-slot="popover-content"]',
  '[data-slot="select-content"]',
  '[data-radix-popper-content-wrapper] [data-state="open"]',
  ".citation-preview",
  ".number-chip-popover",
  ".quote-evidence",
  ".grid-card-note",
  ".standing-sheet",
  '.activity-sheet[data-placement="overlay"]',
  ".composer-assist",
  ".quote-ask",
  ".external-link-toast",
  ".briefings-toast",
].join(", ");

function hasFloatingOverlay(viewport: HTMLElement | null) {
  if (typeof document === "undefined") return false;
  const bounds = viewport?.getBoundingClientRect();
  for (const node of document.querySelectorAll<HTMLElement>(FLOATING_OVERLAY_SELECTOR)) {
    if (node.dataset.state === "closed" || node.hidden || node.hasAttribute("hidden")) continue;
    // Modal backdrops cover the child even when the dialog itself is elsewhere.
    if (!bounds || node.matches('[aria-modal="true"], [data-slot="dialog-content"], [data-slot="sheet-content"], [data-slot="alert-dialog-content"], [data-mobile="true"]')) return true;
    const rect = node.getBoundingClientRect();
    if (rect.left < bounds.right && rect.right > bounds.left && rect.top < bounds.bottom && rect.bottom > bounds.top) return true;
  }
  return false;
}

const normalizeBrowserAddress = (raw: string) => {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) {
    throw new Error(t("useNativeBrowserTabs.enterAWebAddressNotASearchQuery"));
  }
  const hasScheme = /^[a-z][a-z\d+.-]*:/i.test(trimmed);
  const hostWithPort = /^(?:localhost|[^/?#:\s]+\.[^/?#:\s]+|\[[\da-f:.]+\]):\d+(?:[/?#]|$)/i.test(trimmed);
  const candidate = hasScheme && !hostWithPort ? trimmed : `https://${trimmed}`;
  let url: URL;
  try { url = new URL(candidate); }
  catch { throw new Error(browserUrlMessage("invalid")); }
  if (!["http:", "https:"].includes(url.protocol)) throw new Error(browserUrlMessage("unsupported_protocol"));
  if (url.username || url.password) throw new Error(browserUrlMessage("credentials"));
  if (new TextEncoder().encode(url.href).byteLength > 8 * 1024) throw new Error(browserUrlMessage("too_long"));
  const parsed = parseCredentialFreeHttpUrl(candidate);
  if (!parsed) {
    throw new Error(browserUrlMessage("invalid"));
  }
  return parsed.href;
};

const MAX_TRANSPARENT_REOPENS = 1;

const pendingBounds = new WeakMap<LoupistBridge, Map<string, Promise<void>>>();

async function sendBounds(bridge: LoupistBridge, request: BrowserTabBoundsRequest) {
  let byTab = pendingBounds.get(bridge);
  if (!byTab) {
    byTab = new Map();
    pendingBounds.set(bridge, byTab);
  }
  const previous = byTab.get(request.tab_id);
  const send = () => bridge.browserTabSetBounds(request);
  const current = previous ? previous.then(send, send) : send();
  byTab.set(request.tab_id, current);
  try {
    await current;
  } finally {
    if (byTab.get(request.tab_id) === current) byTab.delete(request.tab_id);
  }
}

export function useNativeBrowserTabs({
  bridge,
  loupistId,
  threadId,
  open,
  session,
  activeTab,
  menuOpen,
  placement,
  width,
  height,
  onUpdateTab,
  onOpenLink,
}: Options) {
  useTranslation("chat");
  const [address, setAddress] = useState("");
  const viewportRef = useRef<HTMLDivElement>(null);
  const lastBoundsRef = useRef<BrowserBounds>({ x: 0, y: 0, width: 1, height: 1 });
  const openingTabsRef = useRef(new Set<string>());
  const mountedRef = useRef(true);
  const scopeRef = useRef({ loupistId, threadId, epoch: 0 });
  if (scopeRef.current.loupistId !== loupistId || scopeRef.current.threadId !== threadId) {
    scopeRef.current = { loupistId, threadId, epoch: scopeRef.current.epoch + 1 };
  }
  const managedBrowserIdsRef = useRef(new Set<string>());
  const autoReopenAttemptsRef = useRef(new Map<string, number>());
  const sentBoundsRef = useRef(new Map<string, string>());
  const boundsFrameRef = useRef<number | null>(null);
  const boundsSyncingRef = useRef(false);
  const boundsDirtyRef = useRef(false);
  const [docHidden, setDocHidden] = useState(
    () => typeof document !== "undefined" && document.hidden,
  );
  const onUpdateTabRef = useRef(onUpdateTab);
  onUpdateTabRef.current = onUpdateTab;
  const onOpenLinkRef = useRef(onOpenLink);
  onOpenLinkRef.current = onOpenLink;
  const tabsRef = useRef(session.tabs);
  tabsRef.current = session.tabs;
  const surfaceRef = useRef({
    open,
    activeTabId: activeTab?.id,
    menuOpen,
  });
  surfaceRef.current = {
    open,
    activeTabId: activeTab?.id,
    menuOpen,
  };

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    setAddress(activeTab?.url ?? "");
  }, [activeTab?.id, activeTab?.url]);

  useEffect(() => {
    if (docHidden || !open || !activeTab?.url || activeTab.native_id || activeTab.error) return;
    const epoch = scopeRef.current.epoch;
    const openingKey = `${epoch}:${activeTab.id}`;
    if (openingTabsRef.current.has(openingKey)) return;
    openingTabsRef.current.add(openingKey);
    const localTabId = activeTab.id;
    const stillOwned = () => mountedRef.current && scopeRef.current.epoch === epoch &&
      tabsRef.current.some((tab) => tab.id === localTabId && tab.kind === "browser");
    const bounds = browserBounds(viewportRef.current);
    lastBoundsRef.current = bounds;
    let beforeSnapshot: Partial<BrowserWorkspaceTab> | undefined = {};
    void bridge
      .browserTabOpen(
        { url: activeTab.url, bounds, visible: false },
        (event) => {
          if (!stillOwned()) return;
          if (event.type === "open_requested") {
            if (parseCredentialFreeHttpUrl(event.url)) onOpenLinkRef.current(event.url);
            return;
          }
          const patch = browserEventPatch(event);
          if (!patch) return;
          if (beforeSnapshot) Object.assign(beforeSnapshot, patch);
          onUpdateTabRef.current(localTabId, tab => tab.kind === "browser" ? { ...tab, ...patch } : tab);
        },
      )
      .then((native) => {
        if (!stillOwned()) {
          // Close a late child whose tab or conversation has already gone away.
          void bridge.browserTabClose(native.tab_id).catch(() => undefined);
          return;
        }
        const newerEvents = beforeSnapshot;
        beforeSnapshot = undefined;
        onUpdateTabRef.current(localTabId, (tab) =>
          tab.kind === "browser"
            ? {
                ...tab,
                native_id: native.tab_id,
                can_go_back: native.can_go_back === true,
                can_go_forward: native.can_go_forward === true,
                url: native.url,
                title: native.title,
                loading: native.loading,
                error: undefined,
                ...newerEvents,
              }
            : tab,
        );
      })
      .catch((cause) => {
        if (!stillOwned()) return;
        onUpdateTabRef.current(localTabId, (tab) =>
          tab.kind === "browser"
            ? {
                ...tab,
                loading: false,
                error: browserFailureMessage(cause, t("useNativeBrowserTabs.couldNotOpenThisWebPage")),
              }
            : tab,
        );
      })
      .finally(() => openingTabsRef.current.delete(openingKey));
  }, [
    activeTab,
    bridge,
    docHidden,
    loupistId,
    menuOpen,
    open,
    threadId,
  ]);

  const syncBounds = useCallback(async (hide = false) => {
    const bounds = viewportRef.current
      ? browserBounds(viewportRef.current)
      : lastBoundsRef.current;
    lastBoundsRef.current = bounds;

    const currentTabs = tabsRef.current.flatMap((tab) =>
      tab.kind === "browser" && tab.native_id ? [tab] : [],
    );
    const currentIds = new Set(currentTabs.map((tab) => tab.native_id!));
    const removedIds = [...managedBrowserIdsRef.current].filter(
      (tabId) => !currentIds.has(tabId),
    );
    managedBrowserIdsRef.current = currentIds;

    const surface = surfaceRef.current;
    const occluded =
      surface.menuOpen ||
      hasFloatingOverlay(viewportRef.current) ||
      (typeof document !== "undefined" && document.hidden);
    const requests = [
      ...currentTabs.map((tab) => ({
        tab_id: tab.native_id!,
        bounds,
        visible:
          !hide &&
          surface.open &&
          tab.id === surface.activeTabId &&
          !occluded,
      })),
      ...removedIds.map((tab_id) => ({
        tab_id,
        bounds,
        visible: false,
      })),
    ];

    await Promise.all(
      requests.map(async (request) => {
        const key = [
          request.bounds.x,
          request.bounds.y,
          request.bounds.width,
          request.bounds.height,
          // Page zoom can move the native child viewport even when the slot keeps its CSS size.
          window.innerWidth,
          window.innerHeight,
          request.visible ? 1 : 0,
        ].join(":");
        if (sentBoundsRef.current.get(request.tab_id) === key) return;
        sentBoundsRef.current.set(request.tab_id, key);
        const localTab = currentTabs.find((tab) => tab.native_id === request.tab_id);
        const epoch = scopeRef.current.epoch;
        try {
          await sendBounds(bridge, request);
          if (localTab) {
            autoReopenAttemptsRef.current.delete(`${epoch}:${localTab.id}`);
          }
        } catch (cause) {
          if (sentBoundsRef.current.get(request.tab_id) === key) {
            sentBoundsRef.current.delete(request.tab_id);
          }
          if (commandErrorCode(cause) === "not_found" && mountedRef.current) {
            managedBrowserIdsRef.current.delete(request.tab_id);
            if (localTab) {
              const reopenKey = `${epoch}:${localTab.id}`;
              const attempts = autoReopenAttemptsRef.current.get(reopenKey) ?? 0;
              if (attempts < MAX_TRANSPARENT_REOPENS) {
                autoReopenAttemptsRef.current.set(reopenKey, attempts + 1);
                onUpdateTabRef.current(localTab.id, (tab) =>
                  tab.kind === "browser" && tab.native_id === request.tab_id
                    ? { ...tab, native_id: undefined, loading: request.visible, error: undefined }
                    : tab,
                );
              } else {
                onUpdateTabRef.current(localTab.id, (tab) =>
                  tab.kind === "browser" && tab.native_id === request.tab_id
                    ? {
                        ...tab,
                        native_id: undefined,
                        loading: false,
                        error: t("useNativeBrowserTabs.couldNotOpenThisWebPage"),
                      }
                    : tab,
                );
              }
            }
          }
        }
      }),
    );

    for (const tabId of removedIds) sentBoundsRef.current.delete(tabId);
  }, [bridge]);

  const flushBounds = useCallback(async () => {
    if (boundsSyncingRef.current) return;
    boundsSyncingRef.current = true;
    try {
      while (mountedRef.current && boundsDirtyRef.current) {
        boundsDirtyRef.current = false;
        await syncBounds();
      }
    } finally {
      boundsSyncingRef.current = false;
    }
  }, [syncBounds]);

  const flushBoundsNow = useCallback((hide = false) => {
    if (boundsFrameRef.current !== null) {
      window.cancelAnimationFrame(boundsFrameRef.current);
      boundsFrameRef.current = null;
    }
    boundsDirtyRef.current = !hide;
    if (hide) void syncBounds(true);
    else void flushBounds();
  }, [flushBounds, syncBounds]);

  const scheduleBounds = useCallback(() => {
    if (!mountedRef.current) return;
    if (typeof document !== "undefined" && document.hidden) {
      flushBoundsNow();
      return;
    }
    boundsDirtyRef.current = true;
    if (boundsFrameRef.current !== null) return;
    boundsFrameRef.current = window.requestAnimationFrame(() => {
      boundsFrameRef.current = null;
      void flushBounds();
    });
  }, [flushBounds, flushBoundsNow]);

  useLayoutEffect(() => {
    scheduleBounds();
  }, [
    activeTab?.id,
    loupistId,
    height,
    menuOpen,
    open,
    placement,
    scheduleBounds,
    session.tabs,
    threadId,
    width,
  ]);

  const hasBrowserTabs = session.tabs.some((tab) => tab.kind === "browser");

  useEffect(() => {
    if (!open || !hasBrowserTabs || typeof document === "undefined" || !document.body) return;
    const syncOverlay = scheduleBounds;
    syncOverlay();
    const observer = new MutationObserver(syncOverlay);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-state", "data-placement", "hidden", "style"],
    });
    return () => observer.disconnect();
  }, [hasBrowserTabs, open, scheduleBounds]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibilityChange = () => {
      const hidden = document.hidden;
      setDocHidden(hidden);
      if (!tabsRef.current.some((tab) => tab.kind === "browser")) return;
      if (hidden) flushBoundsNow();
      else scheduleBounds();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [flushBoundsNow, scheduleBounds]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const observer = new ResizeObserver(scheduleBounds);
    observer.observe(viewport);
    window.addEventListener("resize", scheduleBounds);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", scheduleBounds);
    };
  }, [activeTab?.id, scheduleBounds]);

  useLayoutEffect(() => () => {
    // Queue the departing panel’s hide before a replacement panel can submit
    // bounds, even when this panel is still waiting for an earlier reply.
    flushBoundsNow(true);
  }, [flushBoundsNow]);

  const navigateTo = async (url: string) => {
    if (!activeTab) return;
    autoReopenAttemptsRef.current.delete(`${scopeRef.current.epoch}:${activeTab.id}`);
    if (openingTabsRef.current.has(`${scopeRef.current.epoch}:${activeTab.id}`)) return;
    try {
      onUpdateTab(activeTab.id, (tab) =>
        tab.kind === "browser"
          ? {
              ...tab,
              url,
              title: new URL(url).hostname,
              loading: true,
              error: undefined,
            }
          : tab,
      );
      if (activeTab.native_id) {
        await bridge.browserTabNavigate(activeTab.native_id, url);
      }
    } catch (cause) {
      if (commandErrorCode(cause) === "not_found") {
        if (activeTab.native_id) managedBrowserIdsRef.current.delete(activeTab.native_id);
        onUpdateTab(activeTab.id, (tab) =>
          tab.kind === "browser"
            ? { ...tab, native_id: undefined, loading: true, error: undefined }
            : tab,
        );
        return;
      }
      onUpdateTab(activeTab.id, (tab) =>
        tab.kind === "browser"
          ? {
              ...tab,
              loading: false,
              error: browserFailureMessage(cause, t("useNativeBrowserTabs.couldNotOpenThisWebPage")),
            }
          : tab,
      );
    }
  };

  const navigate = async (event: FormEvent) => {
    event.preventDefault();
    if (!activeTab) return;
    try {
      await navigateTo(normalizeBrowserAddress(address));
    } catch (cause) {
      onUpdateTab(activeTab.id, (tab) => tab.kind === "browser"
        ? { ...tab, loading: false, error: errorMessage(cause, t("useNativeBrowserTabs.invalidWebAddress")) } : tab);
    }
  };

  const retry = async () => {
    if (!activeTab?.url) return;
    setAddress(activeTab.url);
    await navigateTo(activeTab.url);
  };

  const openExternal = async (url: string) => {
    if (!activeTab) return;
    try {
      await bridge.openExternalUrl(url);
    } catch (cause) {
      onUpdateTab(activeTab.id, (tab) => tab.kind === "browser"
        ? { ...tab, error: browserFailureMessage(cause, t("useNativeBrowserTabs.couldNotOpenTheSystemBrowser")) } : tab);
    }
  };

  const performAction = async (action: "back" | "forward" | "reload") => {
    if (!activeTab) return;
    autoReopenAttemptsRef.current.delete(`${scopeRef.current.epoch}:${activeTab.id}`);
    if (!activeTab.native_id) return;
    try {
      if (action === "reload") await bridge.browserTabReload(activeTab.native_id);
      else await bridge.browserTabHistory(activeTab.native_id, action);
    } catch (cause) {
      if (commandErrorCode(cause) === "not_found") {
        managedBrowserIdsRef.current.delete(activeTab.native_id);
        onUpdateTab(activeTab.id, (tab) =>
          tab.kind === "browser"
            ? { ...tab, native_id: undefined, loading: action === "reload", error: undefined }
            : tab,
        );
        return;
      }
      onUpdateTab(activeTab.id, (tab) =>
        tab.kind === "browser"
          ? { ...tab, error: browserFailureMessage(cause, t("useNativeBrowserTabs.browserNavigationFailed")) }
          : tab,
      );
    }
  };

  return {
    address,
    setAddress,
    viewportRef,
    navigate,
    retry,
    openExternal,
    performAction,
  };
}
