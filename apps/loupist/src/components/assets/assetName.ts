/**
 * One canonical display name per asset across surfaces (Following list, Agent Brief
 * drawer, Command Palette, Schedule, and Thread): prefers the localized or human-friendly
 * World entity name over noisy uppercase broker/exchange strings, so both the left list
 * row and right drawer agree on the exact same name and avatar monogram.
 */
import { useCallback, useEffect, useState } from "react";
import { readKnowledgeMap } from "../../knowledge/mapRead";
import { useTranslation } from "@/i18n";
import type { LoupistBridge } from "../../types";
import { assetTicker } from "../../contracts/assets";
import type { KnowledgeMapNode } from "../../contracts/knowledge";

const KOREAN_MARKETS = new Set(["KRX", "KOSPI", "KOSDAQ", "KONEX", "KS", "KQ", "KR", "KP", "KSC", "KOE", "XKRX"]);
const HANGUL = /[ᄀ-ᇿ㄰-㆏가-힣]/u;
export const isKoreanListed = (market?: string | null) => !!market && KOREAN_MARKETS.has(market.trim().toUpperCase());

export type AssetNameInput = {
  name: string;
  assetId?: string;
  symbol?: string;
  market?: string | null;
  entityId?: string | null;
  aliases?: readonly string[] | null;
};
export type AssetNameData = {
  nodes?: readonly Pick<KnowledgeMapNode, "id" | "kind" | "label" | "localNames" | "archived">[] | null;
  /** The followed assets by their reference ticker and exchange; a page's Map entity comes with the asset itself. */
  pages?: readonly { assetId: string; symbol?: string; market?: string; entityId?: string; name?: string }[] | null;
  /** Runtime entity links discovered from hydrated AssetPage reads. */
  entityIds?: Readonly<Record<string, string | null>> | null;
};

const same = (a?: string | null, b?: string | null) => !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();

const KOREAN_CORP_TAG = /(?:\(\s*(?:주|유|합|사)\s*\)|㈜|주식회사|유한회사)/gu;
const TRAILING_LEGAL_FORMS = new Set([
  "주식회사", "유한회사", "株式会社", "inc", "incorporated", "corp", "corporation",
  "co", "company", "ltd", "limited", "plc", "llc", "llp", "lp", "holdings", "holding",
  "group", "ag", "sa", "se", "nv", "bv", "gmbh", "kk", "pty", "pte", "srl", "sas", "spa", "&", "and",
]);
const LEADING_LEGAL_FORMS = new Set(["주식회사", "유한회사", "株式会社"]);

/** Strip Korean corporate tags such as `(주)` or `㈜` when a cleaner Hangul name exists. */
export function stripKoreanCorporateTag(raw: string): string {
  const cleaned = raw.replace(KOREAN_CORP_TAG, " ").replace(/\s+/gu, " ").trim();
  return cleaned || raw.trim();
}

/** Normalize company names so broker suffixes (`CO LTD`, `INC`, `(주)`) still match World entities. */
export function normalizeCompanyKey(raw: string): string {
  const folded = raw
    .normalize("NFKC")
    .replace(KOREAN_CORP_TAG, " ")
    .toLowerCase()
    .replace(/['\u2018\u2019\u02bc]/gu, "")
    .replace(/[^\p{L}\p{N}&]+/gu, " ")
    .trim();
  if (!folded) return "";
  const tokens = folded.split(/\s+/u).filter(Boolean);
  let start = 0;
  let end = tokens.length;
  while (start < end && LEADING_LEGAL_FORMS.has(tokens[start]!)) start += 1;
  while (end > start && TRAILING_LEGAL_FORMS.has(tokens[end - 1]!)) end -= 1;
  return (end > start ? tokens.slice(start, end) : tokens).join(" ");
}

/** True when a broker/OpenFIGI string is shouting ALL-CAPS Latin rather than normal casing. */
export function isAllCapsBrokerName(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length < 4 || HANGUL.test(trimmed)) return false;
  if (!/\p{Lu}/u.test(trimmed) || /\p{Ll}/u.test(trimmed)) return false;
  if (/\s/u.test(trimmed)) return true;
  const words = trimmed.toLowerCase().split(/[\s.,-]+/u).filter(Boolean);
  return words.some(word => TRAILING_LEGAL_FORMS.has(word));
}

function pickKoreanEntityName(node: Pick<KnowledgeMapNode, "label" | "localNames">): string | null {
  const candidates = [node.label, ...(node.localNames ?? [])]
    .map(name => name.trim())
    .filter(name => Boolean(name) && HANGUL.test(name));
  if (!candidates.length) return null;
  const clean = candidates.find(name => !KOREAN_CORP_TAG.test(name));
  KOREAN_CORP_TAG.lastIndex = 0;
  return clean ?? stripKoreanCorporateTag(candidates[0]!);
}

/**
 * The asset's canonical display name in `language` (pure, so every surface agrees).
 */
export function localAssetName(asset: AssetNameInput, data: AssetNameData, language: string) {
  const korean = language.toLowerCase().startsWith("ko");
  const tickerOnly = !asset.name.trim() || same(asset.name, asset.symbol);
  const allCaps = isAllCapsBrokerName(asset.name);
  const page = (data.pages ?? []).find(item => (asset.assetId && item.assetId === asset.assetId)
    || (!asset.assetId && same(item.symbol, asset.symbol) && (!asset.market || same(item.market, asset.market)))
    || (!asset.assetId && !asset.symbol && same(item.name, asset.name)));
  const market = asset.market ?? page?.market;
  const remembered = asset.assetId && data.entityIds && Object.prototype.hasOwnProperty.call(data.entityIds, asset.assetId)
    ? data.entityIds[asset.assetId]
    : undefined;
  const entityId = asset.entityId !== undefined ? asset.entityId : (remembered !== undefined ? remembered : page?.entityId);
  const candidateNames = [asset.name, ...(asset.aliases ?? []), page?.name].map(name => name?.trim() ?? "").filter(Boolean);

  if (!tickerOnly && !korean && !allCaps && !entityId) return asset.name;

  const entities = (data.nodes ?? []).filter(node => node.kind === "entity" && !node.archived);
  const linked = entityId ? entities.find(item => item.id === entityId) : undefined;

  const nodeNamesOf = (item: Pick<KnowledgeMapNode, "label" | "localNames">) => [item.label, ...(item.localNames ?? [])];
  const exactMatches = entities.filter(item =>
    nodeNamesOf(item).some(nodeName => candidateNames.some(candidate => same(nodeName, candidate))),
  );
  let matchedNode = linked || (exactMatches.length === 1 ? exactMatches[0] : undefined);
  let matchedByName = Boolean(!linked && matchedNode);

  if (!matchedNode) {
    const candidateKeys = new Set(candidateNames.map(normalizeCompanyKey).filter(Boolean));
    if (candidateKeys.size > 0) {
      const normalizedMatches = entities.filter(item =>
        nodeNamesOf(item).some(nodeName => {
          const key = normalizeCompanyKey(nodeName);
          return Boolean(key) && candidateKeys.has(key);
        }),
      );
      if (normalizedMatches.length === 1) {
        matchedNode = normalizedMatches[0];
        matchedByName = true;
      }
    }
  }

  if (matchedNode?.label.trim()) {
    if (korean && isKoreanListed(market)) {
      const hangul = pickKoreanEntityName(matchedNode);
      if (hangul) return hangul;
    }
    if (tickerOnly || (HANGUL.test(asset.name) && Boolean(asset.symbol ?? page?.symbol) && matchedByName)) {
      return matchedNode.label;
    }
    if (allCaps && /\p{Ll}/u.test(matchedNode.label) && !HANGUL.test(matchedNode.label)) {
      return matchedNode.label;
    }
  }

  if (korean && isKoreanListed(market)) {
    const hangulAlias = candidateNames.find(name => HANGUL.test(name));
    if (hangulAlias) return stripKoreanCorporateTag(hangulAlias);
  }
  return asset.name;
}

/** One read of the Map and the asset pages per Loupist, shared by the surfaces on screen. */
const FRESH_MS = 15_000;
const loads = new WeakMap<LoupistBridge, Map<string, { atMs: number; data: Promise<AssetNameData> }>>();
const resolvedLoads = new WeakMap<LoupistBridge, Map<string, AssetNameData>>();
const rememberedEntities = new WeakMap<LoupistBridge, Map<string, Record<string, string | null>>>();
const entityListeners = new WeakMap<LoupistBridge, Map<string, Set<() => void>>>();

function resolvedDataFor(bridge: LoupistBridge, loupistId: string, withPages: boolean): AssetNameData {
  const byLoupist = resolvedLoads.get(bridge);
  if (!byLoupist) return {};
  return byLoupist.get(`${loupistId}:${withPages ? "pages" : "map"}`)
    ?? byLoupist.get(`${loupistId}:pages`)
    ?? byLoupist.get(`${loupistId}:map`)
    ?? {};
}

function entityMapFor(bridge: LoupistBridge, loupistId: string): Record<string, string | null> {
  const byLoupist = rememberedEntities.get(bridge) ?? new Map<string, Record<string, string | null>>();
  rememberedEntities.set(bridge, byLoupist);
  let map = byLoupist.get(loupistId);
  if (!map) {
    map = {};
    byLoupist.set(loupistId, map);
  }
  return map;
}

/** Share hydrated `assetId -> entityId` links across the list row and right drawer. */
export function rememberAssetEntities(
  bridge: LoupistBridge | undefined,
  loupistId: string,
  entries: Record<string, string | null>,
) {
  if (!bridge || !loupistId) return;
  const map = entityMapFor(bridge, loupistId);
  let changed = false;
  for (const [assetId, entityId] of Object.entries(entries)) {
    if (map[assetId] !== entityId) {
      map[assetId] = entityId;
      changed = true;
    }
  }
  if (!changed) return;
  entityListeners.get(bridge)?.get(loupistId)?.forEach(listener => listener());
}

/** Warm the Map & asset-name cache in parallel with initial Following reads. */
export function preloadAssetNames(bridge: LoupistBridge | undefined, loupistId: string, language: string, force = false): Promise<AssetNameData | null> {
  if (!bridge || !loupistId) return Promise.resolve(null);
  return load(bridge, loupistId, language.toLowerCase().startsWith("ko"), force)
    .then(data => ({ ...data, entityIds: { ...entityMapFor(bridge, loupistId) } }));
}

function load(bridge: LoupistBridge, loupistId: string, withPages: boolean, force = false) {
  const byLoupist = loads.get(bridge) ?? new Map<string, { atMs: number; data: Promise<AssetNameData> }>();
  loads.set(bridge, byLoupist);
  const key = `${loupistId}:${withPages ? "pages" : "map"}`;
  const cached = byLoupist.get(key);
  if (!force && cached && Date.now() - cached.atMs < FRESH_MS) return cached.data;
  const data: Promise<AssetNameData> = Promise.all([
    // A bridge without the Map (a narrow stub) names assets as they are.
    Promise.resolve().then(() => readKnowledgeMap(bridge, loupistId, { fresh: force })).catch(() => null),
    // Read-only: the followed list, for the Korean names an asset is found by; nothing is created or replayed.
    withPages ? Promise.resolve().then(() => bridge.assetsList({ loupistId })).catch(() => null) : Promise.resolve(null),
  ]).then(([map, rows]) => {
    const latest = byLoupist.get(key)?.data;
    if (latest && latest !== data) return latest;
    const previous = resolvedDataFor(bridge, loupistId, withPages);
    const resolved: AssetNameData = {
      nodes: map?.nodes ?? previous.nodes,
      pages: rows?.map(row => ({ assetId: row.assetId, name: row.name, symbol: assetTicker(row) ?? undefined, market: row.reference?.exchange ?? undefined })) ?? previous.pages,
    };
    const resolvedMap = resolvedLoads.get(bridge) ?? new Map<string, AssetNameData>();
    resolvedLoads.set(bridge, resolvedMap);
    resolvedMap.set(key, resolved);
    entityListeners.get(bridge)?.get(loupistId)?.forEach(listener => listener());
    return resolved;
  });
  byLoupist.set(key, { atMs: Date.now(), data });
  return data;
}

/**
 * Names assets for the current language when `enabled`: in Korean from the Map and the
 * asset pages, elsewhere from the Map alone (or canonical entity names for ALL-CAPS broker strings).
 */
export function useAssetNames(bridge: LoupistBridge | undefined, loupistId: string, enabled = true) {
  const { i18n } = useTranslation();
  const language = i18n.language;
  const korean = language.toLowerCase().startsWith("ko");
  const [snapshot, setSnapshot] = useState<{
    bridge: LoupistBridge;
    loupistId: string;
    data: AssetNameData;
    entityIds: Record<string, string | null>;
  }>();
  const scopedSnapshot = snapshot?.bridge === bridge && snapshot?.loupistId === loupistId ? snapshot : undefined;
  const data = scopedSnapshot?.data ?? (bridge && loupistId ? resolvedDataFor(bridge, loupistId, korean) : undefined);
  const entityIds = scopedSnapshot?.entityIds ?? (bridge && loupistId ? entityMapFor(bridge, loupistId) : undefined);

  useEffect(() => {
    if (!enabled || !bridge || !loupistId) return undefined;
    let live = true;
    const syncSnapshot = () => {
      if (live) setSnapshot({
        bridge,
        loupistId,
        data: resolvedDataFor(bridge, loupistId, korean),
        entityIds: { ...entityMapFor(bridge, loupistId) },
      });
    };
    syncSnapshot();

    const byLoupist = entityListeners.get(bridge) ?? new Map<string, Set<() => void>>();
    entityListeners.set(bridge, byLoupist);
    const listeners = byLoupist.get(loupistId) ?? new Set<() => void>();
    byLoupist.set(loupistId, listeners);
    listeners.add(syncSnapshot);

    const refresh = (force = false) => {
      void load(bridge, loupistId, korean, force).then(syncSnapshot);
    };
    refresh(false);
    const unsubAssets = bridge.onAssetsChanged?.(() => refresh(true));
    return () => {
      live = false;
      listeners.delete(syncSnapshot);
      unsubAssets?.();
    };
  }, [bridge, loupistId, enabled, korean]);

  return useCallback(
    (asset: AssetNameInput) => localAssetName(asset, { ...data, entityIds }, language),
    [data, entityIds, language],
  );
}
