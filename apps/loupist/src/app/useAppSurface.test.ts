import { act, renderHook } from "@testing-library/react";
import type { PackOpenResult } from "../contracts/sharing";
import { APP_DESTINATIONS, destinationForKey } from "./navigation";
import { surfaceReducer, surfaceView, useAppSurface, type AppSurface } from "./useAppSurface";

const base: AppSurface = { tab: "chat", loupistSettings: null, followingAsset: null, gallery: false, packReview: null };
const review = { status: "ok" } as unknown as PackOpenResult;

it("closes only Loupist settings on a page change, and keeps followingAsset across following pages", () => {
  let surface = surfaceReducer(base, { type: "openFollowingAsset", target: { loupistId: "a", assetId: "x", key: 1 } });
  expect(surface).toMatchObject({ tab: "following", followingAsset: { loupistId: "a", assetId: "x", key: 1 } });
  expect(surfaceView(surface)).toMatchObject({ loupistSettingsOpen: false, covered: false, chatVisible: false, chatActive: false });
  surface = surfaceReducer(surface, { type: "openLoupistSettings", loupistId: "a", remove: false });
  expect(surfaceView(surface)).toMatchObject({ loupistSettingsOpen: true, covered: true, chatVisible: false, chatActive: false });
  surface = surfaceReducer(surface, { type: "closeLoupistSettings" });
  expect(surface).toMatchObject({ tab: "following", followingAsset: { assetId: "x" } });
  expect(surfaceReducer(surface, { type: "page", tab: "following" })).toBe(surface);
  surface = surfaceReducer(surfaceReducer(surface, { type: "openLoupistSettings", loupistId: "a", remove: false }), { type: "page", tab: "schedule" });
  expect(surface).toMatchObject({ tab: "schedule", loupistSettings: null, followingAsset: null });
});

it("keeps the Gallery under a pack review and clears another Loupist's following asset drawer", () => {
  let surface = surfaceReducer(surfaceReducer(base, { type: "openGallery" }), { type: "openPackReview", result: review, use: true });
  expect(surface.packReview).toEqual({ result: review, use: true });
  surface = surfaceReducer(surface, { type: "closePackReview" });
  expect(surface.gallery).toBe(true);
  expect(surfaceReducer(surface, { type: "closeLayers" })).toMatchObject({ gallery: false, packReview: null, followingAsset: null });
  const asset = surfaceReducer(base, { type: "openFollowingAsset", target: { loupistId: "a", key: 2 } });
  expect(surfaceReducer(asset, { type: "keepFollowingAssetFor", loupistId: "b" }).followingAsset).toBeNull();
  expect(surfaceReducer(asset, { type: "keepFollowingAssetFor", loupistId: "a" })).toBe(asset);
});

it("opens World and Lens as full pages and reads the destination keys from one list", () => {
  localStorage.setItem("loupist.lastView", "schedule");
  const { result } = renderHook(() => useAppSurface());
  expect(result.current.surface.tab).toBe("schedule");
  act(() => result.current.goTo("map"));
  expect(result.current.surface.tab).toBe("map");
  expect(localStorage.getItem("loupist.lastView")).toBe("map");
  act(() => result.current.goTo("lens"));
  expect(result.current.surface.tab).toBe("lens");
  const epoch = result.current.navigationEpoch.current;
  act(() => result.current.goTo("schedule"));
  expect(result.current.surface.tab).toBe("schedule");
  expect(result.current.navigationEpoch.current).toBe(epoch + 1);
  expect(APP_DESTINATIONS.map((item) => item.id)).toEqual(["chat", "following", "map", "lens", "schedule"]);
  expect(destinationForKey("2")?.page).toBe("following");
  expect(destinationForKey("3")?.page).toBe("map");
  expect(destinationForKey("5")?.page).toBe("schedule");
  expect(destinationForKey("0")).toBeUndefined();
});

it("moves the navigation epoch once when a following asset opens, and once for a page change", () => {
  localStorage.setItem("loupist.lastView", "chat");
  const { result } = renderHook(() => useAppSurface());
  const epoch = result.current.navigationEpoch.current;
  act(() => { result.current.dispatch({ type: "openFollowingAsset", target: { loupistId: "a", assetId: "x", key: 1 } }); });
  expect(result.current.surface.tab).toBe("following");
  expect(result.current.surface.followingAsset?.assetId).toBe("x");
  expect(result.current.navigationEpoch.current).toBe(epoch + 1);
  act(() => { result.current.setTab("map"); });
  expect(result.current.surface.followingAsset).toBeNull();
  expect(result.current.navigationEpoch.current).toBe(epoch + 2);
  act(() => { result.current.goTo("lens"); });
  expect(result.current.navigationEpoch.current).toBe(epoch + 3);
});

it.each(["following", "map", "lens", "schedule"] as const)("restores %s tab from localStorage on launch", (savedTab) => {
  localStorage.setItem("loupist.lastView", savedTab);
  const { result } = renderHook(() => useAppSurface());
  expect(result.current.surface.tab).toBe(savedTab);
});
