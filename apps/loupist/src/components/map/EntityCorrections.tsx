import { useContext, useLayoutEffect, useRef, useState } from "react";
import { XIcon } from "lucide-react";
import type { KnowledgeMap, KnowledgeMapNode, LoupistBridge } from "../../types";
import type { GraphNode, EntityCorrectRequest } from "../../contracts/knowledge";
import { useTranslation } from "../../i18n";
import { formatDate } from "../../i18n/format";
import { entityLabel } from "../../knowledge/mapItems";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { WorldAsOfContext } from "./useMapData";
import { useCorrection } from "./useCorrection";
import { CorrectionFailureLine } from "./CorrectionFailureLine";
import { ENTITY_CORRECTIONS_SHOWN } from "./entityCorrectionVisibility";

const PICKER_ROWS = 8;
type PickerMode = "merge" | "keep_apart";

/** Other entities in the drawn World whose shown, canonical or local name contains the query. */
export function pickerCandidates(map: KnowledgeMap, nodeId: string, query: string, language: string, exclude: ReadonlySet<string>) {
  const needle = query.normalize("NFKC").toLocaleLowerCase().trim();
  return map.nodes
    .filter(item => item.kind === "entity" && item.id !== nodeId && !exclude.has(item.id))
    .filter(item => !needle || [item.label, entityLabel(item, language), ...item.localNames ?? []].some(name => name.normalize("NFKC").toLocaleLowerCase().includes(needle)))
    .sort((a, b) => b.degree - a.degree || entityLabel(a, language).localeCompare(entityLabel(b, language)))
    .slice(0, PICKER_ROWS);
}

/**
 * The user's corrections of an entity: names added (add, remove), "Same as…" (a merge
 * the identity rule may refuse, with its reason in the picker), "Keep apart from…" and
 * "Split again" on a merge the user made. Each mark keeps its Undo while it stands.
 * Under an as-of date the marks show as they stood then, with no controls.
 */
export function EntityCorrections({ bridge, loupistId, node, entity, map, onCorrected }: {
  bridge: Pick<LoupistBridge, "knowledgeWorldEntityCorrect">; loupistId: string; node: KnowledgeMapNode; entity?: GraphNode; map: KnowledgeMap; onCorrected: () => void | Promise<void>;
}) {
  const { t, i18n } = useTranslation("knowledge");
  const asOf = useContext(WorldAsOfContext);
  const { busy, failure, run, dismiss } = useCorrection(onCorrected);
  const [alias, setAlias] = useState("");
  const [picker, setPicker] = useState<PickerMode | null>(null);
  const [query, setQuery] = useState("");
  const composing = useRef(false);
  const mergeButton = useRef<HTMLButtonElement>(null);
  const apartButton = useRef<HTMLButtonElement>(null);
  const returnTo = useRef<PickerMode | null>(null);
  useLayoutEffect(() => {
    if (picker || busy || !entity || !returnTo.current) return;
    const trigger = (returnTo.current === "merge" ? mergeButton : apartButton).current;
    if (!trigger) return;
    trigger.focus();
    returnTo.current = null;
  }, [picker, busy, entity]);
  if (!ENTITY_CORRECTIONS_SHOWN || node.kind !== "entity" || !entity) return null;
  const aliases = entity.userAliases ?? [];
  const merges = entity.userMerges ?? [];
  const apart = entity.keepApart ?? [];
  const editable = !asOf;
  const correct = (request: Omit<EntityCorrectRequest, "loupistId" | "nodeId">, onSaved?: () => void) =>
    run(() => bridge.knowledgeWorldEntityCorrect({ loupistId, nodeId: node.id, ...request }), onSaved);
  const addAlias = () => {
    const value = alias.trim();
    if (!composing.current && value) void correct({ action: "add_alias", alias: value }, () => setAlias(""));
  };
  const closePicker = () => {
    returnTo.current = picker;
    setPicker(null);
    dismiss();
  };
  const choose = (other: KnowledgeMapNode) => {
    if (picker) void correct({ action: picker, otherNodeId: other.id }, closePicker);
  };
  const openPicker = (mode: PickerMode) => { dismiss(); setQuery(""); setPicker(mode); };
  const candidates = picker ? pickerCandidates(map, node.id, query, i18n.language, new Set(picker === "keep_apart" ? apart.map(item => item.nodeId) : [])) : [];
  if (!editable && !aliases.length && !merges.length && !apart.length) return null;
  return <section className="map-entity-corrections" data-entity-corrections aria-busy={busy} aria-label={t("corrections.entity.title")}>
    {aliases.length || editable ? <h3>{t("corrections.entity.names")}</h3> : null}
    {aliases.length ? <ul className="page-chips" aria-label={t("corrections.entity.names")}>{aliases.map(name => <li key={name}><span className="page-chip" data-chip="user-alias">{name}
      {editable ? <Button type="button" variant="ghost" size="icon-xs" disabled={busy} aria-label={t("corrections.entity.removeName", { name })} onClick={() => void correct({ action: "remove_alias", alias: name })}><XIcon /></Button> : null}</span></li>)}</ul> : null}
    {editable ? <form className="map-entity-alias" onSubmit={event => { event.preventDefault(); addAlias(); }}>
      <Input aria-label={t("corrections.entity.addName")} placeholder={t("corrections.entity.namePlaceholder")} value={alias} disabled={busy}
        onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
        onKeyDown={event => {
          if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) {
            event.stopPropagation();
            if (event.key === "Enter") event.preventDefault();
          }
        }}
        onChange={event => { dismiss(); setAlias(event.target.value); }} />
      <Button type="submit" size="sm" variant="outline" disabled={busy || !alias.trim()}>{t("corrections.entity.add")}</Button>
    </form> : null}
    {merges.map(merge => <p key={merge.nodeId} className="map-muted" data-entity-merge={merge.nodeId}>{t("corrections.entity.merged", { name: merge.name, date: formatDate(merge.atMs) })}
      {editable ? <Button variant="link" size="sm" disabled={busy} onClick={() => void correct({ action: "split", otherNodeId: merge.nodeId })}>{t("corrections.entity.splitAgain")}</Button> : null}</p>)}
    {apart.map(item => <p key={item.nodeId} className="map-muted" data-entity-apart={item.nodeId}>{t("corrections.entity.keptApart", { name: item.name })}
      {editable ? <Button variant="link" size="sm" disabled={busy} onClick={() => void correct({ action: "clear_keep_apart", otherNodeId: item.nodeId })}>{t("corrections.undo")}</Button> : null}</p>)}
    {editable && !picker ? <div className="map-entity-correction-actions">
      <Button ref={mergeButton} variant="outline" size="sm" disabled={busy} data-entity-correction="merge" onClick={() => openPicker("merge")}>{t("corrections.entity.sameAs")}</Button>
      <Button ref={apartButton} variant="outline" size="sm" disabled={busy} data-entity-correction="keep_apart" onClick={() => openPicker("keep_apart")}>{t("corrections.entity.keepApartFrom")}</Button>
    </div> : null}
    {editable && picker ? <div className="map-entity-picker" role="group" aria-label={t(picker === "merge" ? "corrections.entity.sameAs" : "corrections.entity.keepApartFrom")} data-entity-picker={picker}
      onKeyDown={event => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        if (!busy && !event.nativeEvent.isComposing && event.keyCode !== 229) closePicker();
      }}>
      <Input aria-label={t("corrections.entity.pickerLabel")} value={query} autoFocus disabled={busy} onChange={event => { dismiss(); setQuery(event.target.value); }} />
      {candidates.length ? <ul>{candidates.map(candidate => <li key={candidate.id}><Button variant="ghost" className="map-connection" disabled={busy} onClick={() => void choose(candidate)}>{entityLabel(candidate, i18n.language)}</Button></li>)}</ul>
        : <p className="map-muted">{t("corrections.entity.pickerEmpty")}</p>}
      <CorrectionFailureLine failure={failure} />
      <Button variant="ghost" size="sm" disabled={busy} onClick={closePicker}>{t("corrections.entity.cancel")}</Button>
    </div> : editable && <CorrectionFailureLine failure={failure} />}
  </section>;
}
