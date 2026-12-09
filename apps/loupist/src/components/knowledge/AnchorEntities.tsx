import { useEffect, useRef, useState } from "react";
import { ChevronRightIcon } from "lucide-react";
import { useTranslation } from "@/i18n";
import type { GraphProcessingSettings, LoupistBridge } from "../../types";
import { listingLabel } from "../briefings/assetListing";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { Input } from "../ui/input";
import { readKnowledgeMap } from "../../knowledge/mapRead";

type Anchor = NonNullable<GraphProcessingSettings["anchors"]>[number];
type Choice = { anchor: Anchor; detail: string };
const names = (values: (string | null | undefined)[]) => [...new Set(values.filter((value): value is string => !!value))];
const folded = (s: string) => s.trim().normalize("NFKC").toLowerCase();
const signature = (a: Anchor) => JSON.stringify([folded(a.name), ...(a.identifiers ?? []).map(folded).sort()]);

export function AnchorEntities({ bridge, loupistId, anchors, onChange, query, setQuery, invalidSignal = 0 }: {
  bridge: LoupistBridge; loupistId: string; anchors: Anchor[]; query: string; setQuery: (text: string) => void; onChange: (anchors: Anchor[]) => void; invalidSignal?: number;
}) {
  const { t, i18n } = useTranslation("knowledge");
  const [local, setLocal] = useState<Choice[]>([]);
  const [results, setResults] = useState<Choice[] | null>(null);
  const [state, setState] = useState<"idle" | "searching" | "failed" | "limit">("idle");
  const [openRows, setOpenRows] = useState<Record<string, boolean>>({});
  const nextRowId = useRef(0);
  const rowKeysRef = useRef<string[]>([]);
  while (rowKeysRef.current.length < anchors.length) {
    rowKeysRef.current.push(`anchor-${nextRowId.current++}`);
  }
  if (rowKeysRef.current.length > anchors.length) {
    rowKeysRef.current = rowKeysRef.current.slice(0, anchors.length);
  }
  const rowKeys = rowKeysRef.current;
  const generation = useRef(0);
  const latest = useRef({ anchors, onChange });
  latest.current = { anchors, onChange };
  const text = query.trim();
  const customLabel = t("worldProcessingSettings.useCustomName", { name: text });
  useEffect(() => {
    let live = true;
    setState(current => (current === "searching" ? "idle" : current));
    const listing = listingLabel(i18n.language);
    void Promise.all([
      bridge.assetsList({ loupistId }).catch(() => []),
      readKnowledgeMap(bridge, loupistId).catch(() => null),
    ]).then(([assets, map]) => {
      if (!live) return;
      setLocal([
        ...assets.map(row => ({ anchor: { name: row.name, aliases: [], identifiers: names([row.reference?.ticker, row.reference?.figi]) }, detail: row.reference && listing(row.reference) || "" })),
        ...(map?.nodes ?? []).filter(n => n.kind === "entity" && !n.archived).map(n => ({ anchor: { name: n.label, aliases: n.localNames ?? [], identifiers: [] }, detail: (n.localNames ?? []).join(" · ") })),
      ]);
    });
    return () => { live = false; generation.current += 1; };
  }, [bridge, loupistId, i18n.language]);
  useEffect(() => {
    if (!invalidSignal) return;
    const toOpen: Record<string, boolean> = {};
    anchors.forEach((anchor, index) => {
      if (!anchor.name.trim()) {
        const key = rowKeysRef.current[index];
        if (key) toOpen[key] = true;
      }
    });
    if (Object.keys(toOpen).length) setOpenRows(prev => ({ ...prev, ...toOpen }));
  // eslint-disable-next-line react-hooks/exhaustive-deps -- opens invalid disclosures when Save requests validation.
  }, [invalidSignal]);
  const clear = (value: string) => {
    generation.current += 1;
    setQuery(value);
    setResults(null);
    setState("idle");
  };
  const add = (anchor: Anchor) => {
    const current = latest.current;
    if (!current.anchors.some(a => signature(a) === signature(anchor))) {
      if (current.anchors.length >= 200) { setState("limit"); return; }
      current.onChange([...current.anchors, anchor]);
    }
    clear("");
  };
  const search = async () => {
    if (!text || state === "searching") return;
    const ticket = ++generation.current;
    setState("searching");
    try {
      const { candidates } = await bridge.assetLookup({ loupistId, query: text });
      if (generation.current !== ticket) return;
      const rows = candidates.map(row => ({
        anchor: { name: row.name, aliases: [], identifiers: names([row.ticker, row.figi]) },
        detail: [listingLabel(i18n.language)(row), row.figi].filter(Boolean).join(" · "),
      }));
      setState("idle");
      if (rows.length === 1) add(rows[0]!.anchor);
      else setResults(rows);
    } catch { if (generation.current === ticket) setState("failed"); }
  };
  const matches = results ?? local.filter(({ anchor }) => text && [anchor.name, ...(anchor.aliases ?? []), ...(anchor.identifiers ?? [])].some(s => folded(s).includes(folded(text)))).slice(0, 10);
  return <div className="anchor-entities">
    <label>{t("worldProcessingSettings.anchorEntities")}
      <Input value={query} maxLength={200} onChange={event => clear(event.target.value)} onKeyDown={event => {
        if (event.key === "Enter" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          if (text.length <= 128) void search();
        }
      }} />
    </label>
    {text && <div>
      <Button type="button" variant="outline" size="sm" disabled={state === "searching" || text.length > 128} onClick={() => void search()}>{t("worldProcessingSettings.searchListings")}</Button>
      <Button type="button" variant="ghost" size="sm" className="anchor-choice" aria-label={customLabel} title={customLabel} onClick={() => add({ name: text, aliases: [], identifiers: [] })}>{t("worldProcessingSettings.useTypedName")} <span>{text}</span></Button>
    </div>}
    {state === "searching" && <p role="status">{t("worldProcessingSettings.searchingNames")}</p>}
    {state === "failed" && <p role="alert">{t("worldProcessingSettings.lookupFailed")}</p>}
    {state === "limit" && <p role="alert">{t("worldProcessingSettings.anchorLimit", { limit: 200 })}</p>}
    {results?.length === 0 && <p role="status">{t("worldProcessingSettings.noListings")}</p>}
    {text && matches.length > 0 && <ul>{matches.map(({ anchor, detail }, index) => <li key={index}>
      <Button type="button" variant="ghost" size="sm" className="anchor-choice" title={[anchor.name, detail].filter(Boolean).join(" · ")} onClick={() => add(anchor)}><span>{anchor.name}{detail && ` · ${detail}`}</span></Button>
    </li>)}</ul>}
    {anchors.map((anchor, index) => {
      const rowKey = rowKeys[index]!;
      const invalidName = !anchor.name.trim();
      const isOpen = openRows[rowKey] ?? false;
      const identifiers = anchor.identifiers?.filter(Boolean).join(" · ");
      return <div className="anchor-row" key={rowKey}>
        <div className="anchor-row-main">
          <div className="anchor-row-head">
            <Button type="button" variant="ghost" size="xs" className="anchor-row-toggle" aria-expanded={isOpen}
              onClick={() => setOpenRows(prev => ({ ...prev, [rowKey]: !isOpen }))}>
              <ChevronRightIcon aria-hidden="true" data-open={isOpen || undefined} />
              <span className="anchor-clip" title={anchor.name.trim() || undefined}>{anchor.name.trim() || t("worldProcessingSettings.anchorName")}</span>
              {identifiers ? <small>{identifiers}</small> : null}
            </Button>
            <Button type="button" size="sm" variant="ghost" className="anchor-clip" aria-label={t("worldProcessingSettings.removeAnchor", { name: anchor.name })} onClick={() => {
              rowKeysRef.current = rowKeysRef.current.filter((_, i) => i !== index);
              setOpenRows(prev => {
                if (!Object.hasOwn(prev, rowKey)) return prev;
                const next = { ...prev };
                delete next[rowKey];
                return next;
              });
              onChange(anchors.filter((_, i) => i !== index));
            }}>{t("worldProcessingSettings.removeAnchor", { name: anchor.name })}</Button>
          </div>
          {isOpen ? <div className="anchor-row-details">
            <label>{t("worldProcessingSettings.anchorName")}<Input value={anchor.name} aria-invalid={invalidName || undefined} maxLength={200} onChange={event => onChange(anchors.map((a, i) => i === index ? { ...a, name: event.target.value } : a))} /></label>
            {invalidName ? <p role="alert" className="inline-error">{t("worldProcessingSettings.anchorNameRequired")}</p> : null}
            {(["aliases", "identifiers"] as const).map(field => <label key={field}>{t(`worldProcessingSettings.${field}`)}
              <Textarea rows={2} value={(anchor[field] ?? []).join("\n")} onChange={event => onChange(anchors.map((a, i) => i === index ? { ...a, [field]: event.target.value.split("\n") } : a))} />
            </label>)}
          </div> : null}
        </div>
      </div>;
    })}
  </div>;
}
