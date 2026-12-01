import { useEffect, useId, useMemo, useRef, useState } from "react";
import { SearchIcon } from "lucide-react";
import type { KnowledgeLocation, KnowledgeMapNode, LoupistBridge } from "../../types";
import { useTranslation } from "../../i18n";
import { entityLabel, matchesMapQuery } from "../../knowledge/mapItems";
import { nodeCategory } from "../../knowledge/mapKinds";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { useWorldReads } from "./useMapData";

const SEARCH_DEBOUNCE_MS = 120;
const PATCH_DEBOUNCE_MS = 200;

export type MapSearchProps = {
  bridge: LoupistBridge;
  location: KnowledgeLocation;
  active: boolean;
  hasBaseMap: boolean;
  worldNodes: readonly KnowledgeMapNode[];
  savedQuery: string;
  disabled?: boolean;
  onCommitQuery: (search: string) => void;
  onSelect: (node: KnowledgeMapNode, search?: string) => void;
  onRetryWorld?: () => void;
};

/**
 * Self-contained World search input & results popover.
 * Holds typing state, IME composition, and debounced search reads locally so
 * keystrokes never trigger top-level navigation patches or MapCanvas re-renders.
 */
export function MapSearch({
  bridge,
  location,
  active,
  hasBaseMap,
  worldNodes,
  savedQuery,
  disabled = false,
  onCommitQuery,
  onSelect,
  onRetryWorld,
}: MapSearchProps) {
  const { t, i18n } = useTranslation("knowledge");
  const [draftQuery, setDraftQuery] = useState(savedQuery);
  const [debounced, setDebounced] = useState(() => savedQuery.trim());
  const [open, setOpen] = useState(false);
  const [index, setIndex] = useState(0);
  const resultsId = useId();

  const [isComposing, setIsComposing] = useState(false);
  const composingRef = useRef(false);
  const pendingExternalQueryRef = useRef<string | null>(null);
  const lastSavedRef = useRef(savedQuery);
  const lastCommittedRef = useRef(savedQuery);
  const onCommitRef = useRef(onCommitQuery);
  onCommitRef.current = onCommitQuery;

  // Sync only when external navigation actually changes savedQuery (never fighting active IME composition).
  // If an external navigation updates savedQuery mid-composition, remember it and apply cleanly at compositionEnd
  // instead of letting the finishing IME string overwrite the external navigation.
  useEffect(() => {
    if (savedQuery === lastSavedRef.current) return;
    lastSavedRef.current = savedQuery;
    lastCommittedRef.current = savedQuery;
    if (composingRef.current) {
      pendingExternalQueryRef.current = savedQuery;
      return;
    }
    pendingExternalQueryRef.current = null;
    setDraftQuery(savedQuery);
    setDebounced(savedQuery.trim());
  }, [savedQuery]);

  // Debounce local + host search reads cleanly.
  useEffect(() => {
    const trimmed = draftQuery.trim();
    if (!trimmed) {
      setDebounced("");
      return;
    }
    const timer = window.setTimeout(() => setDebounced(trimmed), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [draftQuery]);

  // Persist location.view.search only after idle debounce and outside active IME composition.
  useEffect(() => {
    if (isComposing || composingRef.current) return;
    if (draftQuery === lastCommittedRef.current) return;
    const timer = window.setTimeout(() => {
      if (composingRef.current) return;
      if (draftQuery === lastCommittedRef.current) return;
      lastCommittedRef.current = draftQuery;
      lastSavedRef.current = draftQuery;
      onCommitRef.current(draftQuery);
    }, PATCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [draftQuery, isComposing]);

  const flushCommit = (next: string) => {
    if (next === lastCommittedRef.current) return;
    lastCommittedRef.current = next;
    lastSavedRef.current = next;
    onCommitRef.current(next);
  };

  const searchLocation = useMemo(
    () => ({
      loupistId: location.loupistId,
      surface: location.surface,
      recordId: location.recordId,
      revisionId: location.revisionId,
    }),
    [location.loupistId, location.surface, location.recordId, location.revisionId],
  );

  const reads = useMemo(
    () => (active && hasBaseMap && debounced ? [{ search: debounced, nodeLimit: 8, edgeLimit: 8 }] : []),
    [active, hasBaseMap, debounced],
  );

  const search = useWorldReads(bridge, searchLocation, reads, onRetryWorld);
  const exactMatches = search.graphs?.[0]?.nodes;

  const nodes = useMemo(() => {
    const trimmed = draftQuery.trim();
    if (!trimmed || debounced !== trimmed) return [];
    const matches = worldNodes.filter((n) => matchesMapQuery(n, debounced));
    const unique = new Map(matches.map((n) => [n.id, n]));
    for (const node of exactMatches ?? []) {
      const item: KnowledgeMapNode = {
        id: node.id,
        kind: "entity",
        label: node.name,
        localNames: node.aliases,
        entityKind: node.kind,
        degree: 0,
        watched: false,
      };
      if (matchesMapQuery(item, debounced) && !unique.has(item.id)) unique.set(item.id, item);
    }
    return [...unique.values()].slice(0, 8);
  }, [worldNodes, debounced, exactMatches, draftQuery]);

  useEffect(() => setIndex(0), [nodes]);

  const choose = (node: KnowledgeMapNode) => {
    lastCommittedRef.current = draftQuery;
    lastSavedRef.current = draftQuery;
    onSelect(node, draftQuery);
    setOpen(false);
  };

  const hasQuery = !!draftQuery.trim();

  return (
    <div className="map-search">
      <SearchIcon aria-hidden="true" />
      <Input
        disabled={disabled}
        role="combobox"
        aria-label={t("map.searchPlaceholder")}
        placeholder={t("map.searchPlaceholder")}
        value={draftQuery}
        aria-expanded={open && hasQuery}
        aria-controls={resultsId}
        aria-autocomplete="list"
        aria-activedescendant={open && nodes[index] ? `${resultsId}-${index}` : undefined}
        onFocus={() => setOpen(true)}
        onBlur={(e) => {
          if (!e.currentTarget.parentElement?.contains(e.relatedTarget)) setOpen(false);
        }}
        onCompositionStart={() => {
          composingRef.current = true;
          setIsComposing(true);
        }}
        onCompositionEnd={(e) => {
          composingRef.current = false;
          setIsComposing(false);
          if (pendingExternalQueryRef.current !== null) {
            const external = pendingExternalQueryRef.current;
            pendingExternalQueryRef.current = null;
            setDraftQuery(external);
            setDebounced(external.trim());
            return;
          }
          const next = e.currentTarget.value;
          setDraftQuery(next);
          if (!next) flushCommit("");
        }}
        onChange={(e) => {
          const next = e.target.value;
          setDraftQuery(next);
          setOpen(true);
          if (!next && !composingRef.current) flushCommit("");
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || composingRef.current) return;
          if (e.key === "Escape" && open && hasQuery) {
            setOpen(false);
            e.stopPropagation();
          }
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            setOpen(true);
            setIndex((n) => Math.max(0, Math.min(nodes.length - 1, n + (e.key === "ArrowDown" ? 1 : -1))));
          }
          if (e.key === "Enter" && open && nodes[index]) {
            e.preventDefault();
            choose(nodes[index]);
          }
        }}
      />
      {open && hasQuery ? (
        <div className="map-search-results" id={resultsId} role="listbox" aria-label={t("map.searchResults")}>
          {nodes.slice(0, 8).map((node, i) => (
            <button
              type="button"
              id={`${resultsId}-${i}`}
              role="option"
              aria-selected={i === index}
              key={node.id}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => choose(node)}
            >
              <i className={`map-swatch is-${nodeCategory(node)}`} />
              <span>
                {entityLabel(node, i18n.language)}
                <small>{t(`map.kind.${nodeCategory(node)}`)}</small>
              </span>
            </button>
          ))}
          {search.error ? (
            <div className="map-error" role="alert">
              {t("map.detailError")}
              <Button variant="ghost" size="sm" onClick={search.retry}>{t("map.retry")}</Button>
            </div>
          ) : !nodes.length ? (
            <p role="status">{t("map.noMatch")}</p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
