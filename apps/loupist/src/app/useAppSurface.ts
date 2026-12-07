import { useCallback, useReducer, useRef } from "react";
import type { LoupistSettingsSection } from "../components/agents/LoupistSettings";
import type { AssetPageTarget } from "../contracts/assets";
import type { PackOpenResult } from "../contracts/sharing";
import { APP_DESTINATIONS, type AppDestinationId, type AppTab } from "./navigation";

export const LAST_VIEW_KEY = "loupist.lastView";

export type AssetPageLayer = AssetPageTarget & { key: number };

/**
 * What the stage shows: one page, and the layers over it. A page change closes
 * Loupist settings and clears any asset drawer selection when leaving Following.
 * The Gallery and a pack review stay until they are closed, so closing a review
 * returns to the Gallery, and closing Loupist settings returns to the layer under it.
 */
export type AppSurface = {
  tab: AppTab;
  loupistSettings: { loupistId: string; section?: LoupistSettingsSection; remove: boolean } | null;
  followingAsset: AssetPageLayer | null;
  gallery: boolean;
  packReview: { result: PackOpenResult; use: boolean } | null;
};

export type SurfaceAction =
  | { type: "page"; tab: AppTab }
  | { type: "openLoupistSettings"; loupistId: string; section?: LoupistSettingsSection; remove: boolean }
  | { type: "closeLoupistSettings" }
  | { type: "openFollowingAsset"; target: AssetPageLayer }
  | { type: "closeFollowingAsset" }
  /** Another Loupist became current: its asset drawer selection cannot stay open. */
  | { type: "keepFollowingAssetFor"; loupistId: string | null }
  | { type: "openGallery" }
  | { type: "closeGallery" }
  | { type: "openPackReview"; result: PackOpenResult; use: boolean }
  | { type: "closePackReview" }
  /** The asset drawer selection, the Gallery and the pack review. */
  | { type: "closeLayers" };

export function surfaceReducer(surface: AppSurface, action: SurfaceAction): AppSurface {
  switch (action.type) {
    case "page":
      if (surface.tab === action.tab && !surface.loupistSettings && (action.tab === "following" || !surface.followingAsset)) {
        return surface;
      }
      return {
        ...surface,
        tab: action.tab,
        loupistSettings: null,
        followingAsset: action.tab === "following" ? surface.followingAsset : null,
      };
    case "openLoupistSettings": return { ...surface, loupistSettings: { loupistId: action.loupistId, section: action.section, remove: action.remove } };
    case "closeLoupistSettings": return surface.loupistSettings ? { ...surface, loupistSettings: null } : surface;
    case "openFollowingAsset": return { ...surface, tab: "following", loupistSettings: null, gallery: false, packReview: null, followingAsset: action.target };
    case "closeFollowingAsset": return surface.followingAsset ? { ...surface, followingAsset: null } : surface;
    case "keepFollowingAssetFor": return surface.followingAsset && surface.followingAsset.loupistId !== action.loupistId ? { ...surface, followingAsset: null } : surface;
    case "openGallery": return surface.gallery ? surface : { ...surface, gallery: true };
    case "closeGallery": return surface.gallery ? { ...surface, gallery: false } : surface;
    case "openPackReview": return { ...surface, packReview: { result: action.result, use: action.use } };
    case "closePackReview": return surface.packReview ? { ...surface, packReview: null } : surface;
    case "closeLayers": return surface.followingAsset || surface.gallery || surface.packReview ? { ...surface, followingAsset: null, gallery: false, packReview: null } : surface;
  }
}

/** What each part of the shell may show, derived from one surface. */
export function surfaceView(surface: AppSurface) {
  const loupistSettingsOpen = surface.loupistSettings !== null;
  /** A layer covers the page: the page beneath is inert. */
  const covered = loupistSettingsOpen || surface.gallery || surface.packReview !== null;
  return {
    loupistSettingsOpen,
    covered,
    /** Chat is the page and nothing covers it: the sidebar marks its thread, and the workspace panel may open. */
    chatVisible: surface.tab === "chat" && !covered,
    /** Only Loupist settings pause the Chat; it keeps streaming under the other layers. */
    chatActive: surface.tab === "chat" && !loupistSettingsOpen,
  };
}

const RESTORABLE_TABS: ReadonlySet<string> = new Set(["following", "map", "lens", "schedule"]);

const initialSurface = (): AppSurface => {
  const saved = localStorage.getItem(LAST_VIEW_KEY);
  return {
    tab: saved && RESTORABLE_TABS.has(saved) ? (saved as AppTab) : "chat",
    loupistSettings: null,
    followingAsset: null,
    gallery: false,
    packReview: null,
  };
};

/**
 * The shell's page and layers. Every navigation moves the epoch, so a hand-off
 * that resolves after the user went elsewhere can tell it is stale.
 */
export function useAppSurface() {
  const [surface, dispatchAction] = useReducer(surfaceReducer, undefined, initialSurface);
  const navigationEpoch = useRef(0);
  const dispatch = useCallback((action: SurfaceAction) => {
    // Opening an asset is navigation. A hand-off still awaiting must not close the view the user just opened.
    if (action.type === "openFollowingAsset") {
      navigationEpoch.current += 1;
      localStorage.setItem(LAST_VIEW_KEY, "following");
    }
    dispatchAction(action);
  }, []);
  const setTab = useCallback((tab: AppTab) => {
    navigationEpoch.current += 1;
    if (tab !== "settings") localStorage.setItem(LAST_VIEW_KEY, tab);
    dispatch({ type: "page", tab });
  }, [dispatch]);
  const goTo = useCallback((id: AppDestinationId) => setTab(APP_DESTINATIONS.find((item) => item.id === id)!.page), [setTab]);
  return { surface, dispatch, navigationEpoch, setTab, goTo };
}
