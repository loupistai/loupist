import { inspectorRelationLabel } from "./relations";
import { ResearchReader } from "../knowledge/ResearchReader";
import { ConnectionOrigin } from "../connections/custom/ConnectionOrigin";
import { useContext, useEffect, useRef, useState } from "react";
import { ArrowLeftIcon, XIcon } from "lucide-react";
import { LensLearningPanel } from "../knowledge/LensLearningPanel";
import type { KnowledgeMap, KnowledgeMapEdge, KnowledgeMapNode, PassageRange } from "../../contracts/knowledge";
import type { LoupistBridge, KnowledgeCatalog, KnowledgeLocation, KnowledgePin, PageSummary, WorldGraphView } from "../../types";
import { useTranslation } from "../../i18n";
import { formatDate } from "../../i18n/format";
import { PrincipleForm } from "./PrincipleForm";
import type { Principle } from "../../types";
import { dateValue } from "../../knowledge/presentation";
import { pinForClaim, pinForNode, sourceTargetLocation } from "../../knowledge/location";
import { Button } from "../ui/button";
import { extensionKindLabel, nodeCategory } from "../../knowledge/mapKinds";
import { entityLabel, isDrawnRelation } from "../../knowledge/mapItems";
import { orderEntityClaims } from "./claimFacts";
import { useInspectorScroll, useMapDetail, WorldAsOfContext } from "./useMapData";
import { formatAsOf } from "../../chat/asOf";
import { InspectorThesis } from "../assets/InspectorThesis";
import { MapEntityHistory } from "./MapEntityHistory";
import { MapRelationships } from "./MapRelationships";
import { EntityCorrections } from "./EntityCorrections";
import { FiguresSection } from "./FiguresSection";
import { hasRelationshipsView } from "./relationships";
import { isBasePerspective, isLensNode, isStandingPlaceholder, lensDisplayTitle } from "./lensReading";
import { sharingReleaseVisible } from "../../sharing/releaseVisibility";
import { SharedOrigin } from "../sharing/SharedOrigin";
import { SHARED_SECTION_ITEM } from "../sharing/SharedPacks";
import { LearnRequest } from "../briefings/LearnRequest";
export function MapInspector({ onShowConnections, node, map, bridge, location, onClose, onSelect, onOpen, onAsk, providedGraph, refreshProvidedGraph, catalog, onChanged, onOpenChat, onExplainDisagreement, onPointRelationship, onRevisionChange }: {
  catalog?: KnowledgeCatalog; onChanged?: () => void; onOpenChat?: (chatId: string, messageId?: string) => void;
  /** A relationship chip the user points at; the canvas widens that line. */
  onPointRelationship?: (edgeId?: string) => void;
  /** Opens a new topic Chat with the entity and relation chips and the question filled; never sends. */
  onExplainDisagreement?: (pins: KnowledgePin[]) => void;
  providedGraph?: WorldGraphView; refreshProvidedGraph?: () => Promise<void>;
  node: KnowledgeMapNode; map: KnowledgeMap; bridge: LoupistBridge; location: KnowledgeLocation;
  onShowConnections?: () => void;
  onRevisionChange?: () => void;
  onClose: () => void; onSelect: (node: KnowledgeMapNode) => void; onOpen: (location: KnowledgeLocation) => void; onAsk: (pin: KnowledgePin) => void;
}) {
  const { t, i18n } = useTranslation("knowledge");
  const name = entityLabel(node, i18n.language);
  const heading = useRef<HTMLHeadingElement>(null);
  const [more, setMore] = useState(false);
  const [allFacts, setAllFacts] = useState(false);
  const [allConnections, setAllConnections] = useState(false);
  const detail = useMapDetail(bridge, location, node.kind === "entity" && !providedGraph ? node.id : undefined, "node", onRevisionChange);
  const graph = providedGraph ?? detail.graph;
  const scroll = useInspectorScroll<HTMLDivElement>(node.id, !!graph);
  const { error, retry } = detail;
  const catalogLenses = catalog?.lenses ?? [];
  const lens = catalogLenses.find(l => l.recordId === node.recordId);
  const basePerspective = isBasePerspective(node, catalogLenses);
  const headingText = isLensNode(node) ? lensDisplayTitle(node, catalogLenses) : name;
  const entity = graph?.nodes.find((n) => n.id === node.id);
  const [notes, setNotes] = useState<PageSummary[]>([]);
  const noteScope = node.kind === "entity" ? node.id : undefined;
  // World's As of date: the notes and the Thesis read as they stood, and nothing here writes.
  const asOf = useContext(WorldAsOfContext);
  useEffect(() => {
    setNotes([]);
    if (!noteScope) return;
    let live = true;
    void bridge.knowledgeLensPagesForNode({ loupistId: location.loupistId, nodeId: noteScope, ...(asOf ? { asOf } : {}) }).then(found => { if (live) setNotes(found); }).catch(() => {});
    return () => { live = false; };
  }, [bridge, location.loupistId, noteScope, catalog, asOf]);
  // Facts or Relationships; the choice stays while the user walks from name to name.
  const [view, setView] = useState<"facts" | "relationships">("facts");
  const relationshipsAvailable = hasRelationshipsView(node) && map.edges.some(edge =>
    edge.kind === "claim" && isDrawnRelation(edge) && (edge.source === node.id || edge.target === node.id));
  const showRelationships = relationshipsAvailable && view === "relationships";
  // Walking from a relationship chip keeps a back stack; selecting from anywhere else starts over.
  const [trail, setTrail] = useState<KnowledgeMapNode[]>([]);
  const walkingTo = useRef<string | null>(null);
  useEffect(() => {
    if (walkingTo.current !== node.id) setTrail([]);
    walkingTo.current = null;
  }, [node.id]);
  const walk = (next: KnowledgeMapNode) => {
    if (next.id === node.id) return;
    if (!isLensNode(next)) {
      setTrail((current) => [...current, node].slice(-20));
      walkingTo.current = next.id;
    }
    onSelect(next);
  };
  const walkBack = () => {
    const previous = trail.at(-1);
    if (!previous) return;
    setTrail((current) => current.slice(0, -1));
    walkingTo.current = previous.id;
    onSelect(previous);
  };
  useEffect(() => { heading.current?.focus({ preventScroll: true }); setMore(false); setAllConnections(false); setAllFacts(false); }, [node.id]);
  const orderedClaims = orderEntityClaims(graph?.edges ?? [], node.id, Date.now());
  const claims = allFacts ? orderedClaims : orderedClaims.slice(0, 6);
  const disputed = (graph?.edges ?? []).filter(edge => edge.claim.status === "disputed" && edge.endpoints.some(endpoint => endpoint.nodeId === node.id));
  // The World contract has no pair ID. Group reports about the same relation and
  // role-labelled endpoints, preserving every attributed report in the group.
  const conflictGroups = [...new Map(disputed.map(edge => {
    const key = (item: typeof edge) => JSON.stringify([item.relation.toUpperCase(), item.endpoints.map(endpoint => `${endpoint.role}:${endpoint.nodeId}`).sort()]);
    return [key(edge), (graph?.edges ?? []).filter(other => key(other) === key(edge) && other.claim.status !== "withdrawn")];
  })).values()];
  const connected = map.edges.filter((e) => e.source === node.id || e.target === node.id);
  const lenses = connected.filter((e) => e.kind === "applies_to").map((e) => map.nodes.find((n) => n.id === (e.source === node.id ? e.target : e.source))).filter((n): n is KnowledgeMapNode => !!n && n.kind !== "entity");
  // Grouped by the label the reader sees: two stored names with one label are one group.
  const relationLabel = (edge: KnowledgeMapEdge) => edge.relation ? inspectorRelationLabel(edge.relation, t, edge.source === node.id ? undefined : name) : "";
  const connections = connected.filter((e) => e.kind === "claim" && isDrawnRelation(e)).sort((a, b) => relationLabel(a).localeCompare(relationLabel(b)));
  const openSource = (spanId: string, passage?: PassageRange) => {
    const target = graph?.sourceTargets?.[spanId];
    if (target) onOpen(sourceTargetLocation(location.loupistId, target, passage));
  };
  if (node.kind === "journal") return <aside className="map-inspector journal-inspector" aria-label={t("journal.entry")}><Button variant="ghost" size="icon-sm" className="map-inspector-close" aria-label={t("map.close")} onClick={onClose}><XIcon /></Button><ResearchReader bridge={bridge} location={{ loupistId: location.loupistId, surface: "note", selection: { kind: "journal", journalId: node.id } }} onOpen={onOpen} onAsk={onAsk} onOpenChat={onOpenChat} onChanged={onChanged} /></aside>;
  if (node.kind === "lens_principle" && node.recordId) return <PrincipleInspector key={`${location.loupistId}:${node.recordId}`} bridge={bridge} loupistId={location.loupistId} refreshKey={lens?.revisionId ?? node.label} node={node} map={map} onClose={onClose} onSelect={onSelect} onChanged={onChanged} onOpenChat={onOpenChat} readOnly={!!asOf} />;
  return <aside className="map-inspector" aria-labelledby="map-inspector-title"><div className="map-inspector-body" {...scroll}><Button variant="ghost" size="icon-sm" className="map-inspector-close" aria-label={t("map.close")} onClick={onClose}><XIcon /></Button>
    {trail.length ? <Button variant="ghost" size="sm" className="map-inspector-back" onClick={walkBack}><ArrowLeftIcon />{t("map.back")}</Button> : null}
    {/* The name leads; the kind sits above it in the side column and after it on the bottom sheet's one line. */}
    <div className="map-inspector-title">
      <h2 id="map-inspector-title" tabIndex={-1} ref={heading}>{headingText}</h2>
      <div className="map-kind-chip"><i className={`map-swatch is-${nodeCategory(node)}`} />{extensionKindLabel(node.kindLabels, i18n.language, t(`map.kind.${nodeCategory(node)}`))}{node.watched ? <span>{t("map.kind.watching")}</span> : null}</div>
    </div>
    {!isLensNode(node) && name !== node.label ? <p className="map-muted">{node.label}</p> : null}
    {basePerspective ? <p className="map-base-perspective">{t("principles.perspectiveCaption")}</p> : null}
    <ConnectionOrigin origin={node.origin} />
    <SharedOrigin bridge={bridge} loupistId={location.loupistId} subjectId={node.recordId ?? node.id} onAbout={sharingReleaseVisible() ? () => onOpen({ loupistId: location.loupistId, surface: "lens", recordId: SHARED_SECTION_ITEM }) : undefined} />
    {node.kind !== "entity" && node.recordId && !asOf ? <LensLearningPanel key={`${location.loupistId}:${node.recordId}:${lens?.revisionId ?? ""}`} bridge={bridge} loupistId={location.loupistId} node={node} onArchived={() => { onChanged?.(); onClose(); }} /> : null}
    {node.kind !== "entity" && lens?.summary && !isStandingPlaceholder(lens.summary) ? <p className="map-lens-applicability">{lens.summary}</p> : null}
    <EntityCorrections key={node.id} bridge={bridge} loupistId={location.loupistId} node={node} entity={entity} map={map} onCorrected={async () => {
      await (providedGraph ? refreshProvidedGraph?.() : retry());
      onChanged?.();
    }} />
    {entity?.aliases.length ? <p className="map-aliases" title={entity.aliases.join(", ")}>{entity.aliases.join(", ")}</p> : null}
    {entity?.description ? <><p className={more ? "" : "map-summary"}>{entity.description}</p><Button variant="link" onClick={() => setMore(!more)}>{t(more ? "map.less" : "map.more")}</Button></> : null}
    {error ? <p role="alert">{t("map.detailError")} <Button variant="link" onClick={retry}>{t("map.retry")}</Button></p> : null}
    {conflictGroups.length > 0 && <section className="map-conflicts" aria-label={t("map.conflictingEvidence")}><h3>{t("map.conflictingEvidence")}</h3>{conflictGroups.map(group => <div className="map-conflict-pair" key={group[0].id}>{group.map(({ claim }) => <div key={claim.id}><p>{claim.proposition}</p>{claim.evidence.length ? claim.evidence.map((evidence, index) => {
      const target = graph?.sourceTargets?.[evidence.spanId];
      const source = catalog?.sources.flatMap(record => record.objects).find(source => source.id === target?.sourceId);
      const date = source?.publicationTime?.value ?? claim.publicationTime?.value ?? (claim.recordedAtMs ? new Date(claim.recordedAtMs).toISOString() : undefined);
      return <small key={`${evidence.spanId}:${index}`}>{source?.title ?? evidence.attribution ?? claim.attribution}{date ? ` · ${dateValue(date)}` : ""}{target && <Button variant="link" onClick={() => openSource(evidence.spanId, evidence.passage)}>{t("map.openSource")}</Button>}</small>;
    }) : <small>{claim.attribution}{claim.publicationTime?.value ? ` · ${dateValue(claim.publicationTime.value)}` : ""}</small>}</div>)}</div>)}
      {onExplainDisagreement && location.recordId && location.revisionId ? <Button variant="ghost" size="sm" data-explain-disagreement aria-label={`${t("map.explainDisagreement")} · ${name}`} onClick={() => {
        const recordId = location.recordId!;
        const revisionId = location.revisionId!;
        const subject = pinForNode(location.loupistId, recordId, revisionId, entity ?? { id: node.id, name: node.label, aliases: [], description: "", kind: node.entityKind ?? "", sourceRole: "", properties: {} });
        // One relation chip per disputed group: the reports the question is about.
        onExplainDisagreement([subject, ...conflictGroups.slice(0, 3).map(group => pinForClaim(location.loupistId, recordId, revisionId, (group.find(edge => edge.claim.status === "disputed") ?? group[0]!).claim))]);
      }}>{t("map.explainDisagreement")}</Button> : null}</section>}
    {relationshipsAvailable ? <div className="map-inspector-views map-segmented" role="group" aria-label={t("map.relationshipsView.views")}>
      {(["facts", "relationships"] as const).map((id) => <button key={id} type="button" aria-pressed={view === id} onClick={() => setView(id)}>{t(`map.relationshipsView.${id}`)}</button>)}
    </div> : null}
    {showRelationships ? <MapRelationships map={map} node={node} onSelect={(next) => { onPointRelationship?.(); walk(next); }} onPoint={onPointRelationship} /> : null}
    {showRelationships ? null : node.kind === "entity" ? <><InspectorThesis bridge={bridge} loupistId={location.loupistId} entityId={node.id} asOf={asOf} /><h3>{t("map.keyFacts")}</h3>{!graph && !error ? <p role="status">{t("map.loadingFacts")}</p> : null}
      <ul className="map-facts" aria-label={t("map.keyFacts")}>{claims.map(({ claim }) => <li key={claim.id}><p>{claim.proposition}</p><small>{claim.publicationTime?.value ? dateValue(claim.publicationTime.value) : claim.recordedAtMs ? dateValue(new Date(claim.recordedAtMs).toISOString()) : null}{[...new Set(claim.evidence.map((e) => e.spanId).filter((id): id is string => !!id && !!graph?.sourceTargets?.[id]))].map((spanId) => <Button variant="link" key={spanId} onClick={() => openSource(spanId, claim.evidence.find((e) => e.spanId === spanId && e.passage)?.passage)}>{t("map.openSource")}</Button>)}</small></li>)}</ul>
      {orderedClaims.length > 6 ? <Button variant="link" onClick={() => setAllFacts(value => !value)}>{t(allFacts ? "map.less" : "map.showAllFacts")}</Button> : null}
      {graph && !claims.length ? <p className="map-muted">{t("map.noFacts", { name })}</p> : null}
      <MapEntityHistory bridge={bridge} loupistId={location.loupistId} entityId={node.id} name={name} onOpenClaim={id => onOpen({ ...location, surface: "world", selection: { kind: "claim", id } })} />
      <FiguresSection bridge={bridge} loupistId={location.loupistId} subject={{ nodeId: node.id }} onOpen={onOpen} />
      {notes.length ? <section className="map-notes" aria-label={t("map.notes")}><h3>{t("map.notes")}</h3>{asOf ? <p className="map-muted" data-inspector-as-of>{t("asOf.stood", { date: formatAsOf(asOf, "long") })}</p> : null}
        <ul>{notes.map((note) => <li key={note.recordId}><button type="button" onClick={() => onOpen({ loupistId: location.loupistId, surface: "lens", recordId: note.recordId, objectId: note.recordId, selection: { kind: "lens", recordId: note.recordId } })}>
          <strong>{note.title}</strong><small>{t(`pageReader.kind.${note.kind}`)}</small>{note.summary ? <span>{note.summary}</span> : null}</button></li>)}</ul></section> : null}
      <h3>{t("map.seenThrough")}</h3>{lenses.map((item) => <Button variant="ghost" className="map-connection map-lens-applied" key={item.id} onClick={() => onSelect(item)}><span>{lensDisplayTitle(item, catalogLenses)}</span><small>{t(`pageReader.kind.${item.kind.replace(/^lens_/, "") as "principle" | "perspective" | "method" | "subject" | "idea"}`)}</small></Button>)}{!lenses.length ? <p className="map-muted">{t("map.noLens")}</p> : null}
    </> : <><h3>{connected.filter((e) => e.kind === "applies_to").length ? t("map.appliedTo", { count: connected.filter((e) => e.kind === "applies_to").length }) : t("map.notApplied")}</h3>{connected.filter((e) => e.kind === "applies_to").map((e) => { const target = map.nodes.find((n) => n.id === e.target); return target ? <Button className="map-connection" variant="ghost" key={e.id} onClick={() => onSelect(target)}>{entityLabel(target, i18n.language)}</Button> : null; })}{node.recordId ? <Button variant="outline" onClick={() => onOpen({ loupistId: location.loupistId, surface: "lens", recordId: node.recordId })}>{t("map.openDocument")}</Button> : null}</>}
    {/* The Relationships view already shows every connection with its direction; the flat list belongs to Facts. */}
    {showRelationships ? null : <><h3>{t("map.connections", { count: connections.length })}</h3>{(allConnections ? connections : connections.slice(0, 8)).map((edge, index, rows) => { const neighbor = map.nodes.find((n) => n.id === (edge.source === node.id ? edge.target : edge.source)); return neighbor ? <div key={edge.id}>{index === 0 || relationLabel(rows[index - 1]) !== relationLabel(edge) ? <small className="map-relation">{relationLabel(edge) || undefined}</small> : null}<Button variant="ghost" className="map-connection" onClick={() => onSelect(neighbor)}><i className={`map-swatch is-${nodeCategory(neighbor)}`} />{entityLabel(neighbor, i18n.language)}</Button></div> : null; })}
    {connections.length > 8 ? <Button variant="link" onClick={() => setAllConnections(!allConnections)}>{t(allConnections ? "map.less" : "map.more")}</Button> : null}</>}
    </div>
    <footer>{onShowConnections ? <Button variant="outline" onClick={onShowConnections}>{t("map.showConnections")}</Button> : null}
    {node.kind === "entity" && location.recordId && location.revisionId ? <Button onClick={() => onAsk(pinForNode(location.loupistId, location.recordId!, location.revisionId!, entity ?? { id: node.id, name: node.label, aliases: [], description: "", kind: node.entityKind ?? "", sourceRole: "", properties: {} }))}>{t("map.askAbout")}</Button> : null}
    {node.kind === "entity" && !asOf ? <LearnRequest kind="world" subject={name} /> : null}
    </footer>
  </aside>;
}

function PrincipleInspector({ bridge, loupistId, refreshKey, node, map, onClose, onSelect, onChanged, onOpenChat, readOnly }: {
  bridge: LoupistBridge; loupistId: string; refreshKey?: string; node: KnowledgeMapNode; map: KnowledgeMap;
  onClose: () => void; onSelect: (node: KnowledgeMapNode) => void; onChanged?: () => void; onOpenChat?: (chatId: string, messageId?: string) => void;
  /** Under World's As of date: no edit, archive or learning actions. */
  readOnly?: boolean;
}) {
  const { t, i18n } = useTranslation("knowledge");
  const [principle, setPrinciple] = useState<Principle>();
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState(false);
  const [pending, setPending] = useState(false);
  const [reload, setReload] = useState(0);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    let current = true; setError(false);
    void bridge.principleList({ loupistId, includeArchived: true }).then(items => {
      if (!current) return;
      const item = items.find(item => item.recordId === node.recordId);
      setPrinciple(item); if (!item) setError(true);
    }).catch(() => { if (current) setError(true); });
    return () => { current = false; };
  }, [bridge, loupistId, node.recordId, refreshKey, reload]);
  useEffect(() => { title.current?.focus(); }, [principle?.recordId]);
  const neighbors = map.edges.filter(edge => edge.kind === "applies_to" && (edge.source === node.id || edge.target === node.id)).map(edge => map.nodes.find(item => item.id === (edge.source === node.id ? edge.target : edge.source))).filter((item): item is KnowledgeMapNode => !!item);
  async function archive() {
    if (!principle || pending) return;
    setPending(true); setError(false);
    try { await bridge.principleArchive({ loupistId, recordId: principle.recordId, archived: !principle.archived }); onChanged?.(); onClose(); }
    catch { setError(true); }
    finally { setPending(false); }
  }
  return <aside className="map-inspector principle-inspector" aria-labelledby="principle-inspector-title">
    <Button variant="ghost" size="icon-sm" className="map-inspector-close" aria-label={t("map.close")} onClick={onClose}><XIcon /></Button>
    <div className="map-kind-chip">{t("principles.kind")}</div>
    <h2 id="principle-inspector-title" tabIndex={-1} ref={title}>{principle?.statement ?? node.label}</h2>
    {error ? <div role="alert">{t(principle ? "principles.error" : "principles.unavailable")}<Button variant="ghost" onClick={() => setReload(value => value + 1)}>{t("principles.retry")}</Button></div> : null}
    {!principle && !error ? <p role="status">{t("principles.loading")}</p> : null}
    {readOnly ? null : <LensLearningPanel key={`${loupistId}:${node.recordId}:${principle?.revisionId ?? refreshKey ?? ""}`} bridge={bridge} loupistId={loupistId} node={node} onArchived={() => { onChanged?.(); onClose(); }} />}
    {principle ? <>
      {editing ? <PrincipleForm bridge={bridge} loupistId={loupistId} principle={principle} onCancel={() => setEditing(false)} onSaved={saved => { setPrinciple(saved); setEditing(false); onChanged?.(); }} /> : <>
        {principle.why ? <section><h3>{t("principles.why")}</h3><p>{principle.why}</p></section> : null}
        {principle.example ? <section><h3>{t("principles.example")}</h3><p>{principle.example}</p></section> : null}
      </>}
      <h3>{neighbors.length ? t("map.appliedTo", { count: neighbors.length }) : t("map.notApplied")}</h3>
      {neighbors.map(neighbor => <Button key={neighbor.id} className="map-connection" variant="ghost" onClick={() => onSelect(neighbor)}>{entityLabel(neighbor, i18n.language)}</Button>)}
      <p className="principle-origin">{t(principle.originChatId ? "principles.chatOrigin" : "principles.libraryOrigin", { date: formatDate(principle.createdAtMs) })}{principle.originChatId && onOpenChat ? <Button variant="link" onClick={() => principle.originMessageId ? onOpenChat(principle.originChatId!, principle.originMessageId) : onOpenChat(principle.originChatId!)}>{t("principles.openChat")}</Button> : null}</p>
      {!editing && !readOnly ? <div className="principle-actions"><Button variant="outline" onClick={() => setEditing(true)}>{t("principles.edit")}</Button><Button variant="ghost" disabled={pending} onClick={() => void archive()}>{t(principle.archived ? "principles.restore" : "principles.archive")}</Button></div> : null}
    </> : null}
  </aside>;
}
