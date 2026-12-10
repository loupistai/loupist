import { defaultRunOptions, defaultThinkingLevel } from "../../lib/modelSelection";
import { isMetered } from "../settings/ProviderCard";
import i18n, { useTranslation } from "../../i18n";
import { AnchorEntities } from "./AnchorEntities";
import { Disclosure } from "@/components/ui/disclosure";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Badge } from "../ui/badge";
import { ModelSelectionMenu } from "../models/ModelSelectionMenu";
import { worldReadinessLabels } from "../../knowledge/worldReadiness";
import { sourceHold, sourceHoldLine, type SourceHold } from "../../knowledge/mapProcessing";
import { sourceTitle } from "../../knowledge/hostSource";
import { ContinueStoppedSources, hasStoppedSources, useSourceRetry } from "./SourceRetry";
import { supportsIsolatedInference } from "../../chat/providerManifest";
import { errorMessage } from "../../lib/errors";
import { formatNumber } from "@/i18n/format";
import type { GraphProcessingSettings, GraphProcessingView, GraphReadinessNote, KeepAwakeStatus, KnowledgeRecordSummary, LoupistBridge, ModelCatalog } from "../../types";

type Props = {
  bridge: LoupistBridge;
  loupistId: string;
  active?: boolean;
  collapsible?: boolean;
  onChanged: () => void;
  onManageProviders?: () => void;
};

type Loaded = { loupistId: string; view: GraphProcessingView; draft: GraphProcessingSettings; catalog: ModelCatalog };
const readinessNotes = (): Record<GraphReadinessNote, string> => ({
  recovery_required: i18n.t("settings:worldSettings.readiness.recoveryRequired"),
  recovering: i18n.t("settings:worldSettings.readiness.recovering"),
  runtime_unavailable: i18n.t("settings:worldSettings.readiness.runtimeUnavailable"),
  awaiting_provider: i18n.t("settings:worldSettings.readiness.awaitingProvider"),
  no_account: i18n.t("knowledge:sourceWorkspace.worldWaitingForAccount"),
  choose_model: i18n.t("settings:worldSettings.readiness.chooseModel"),
  model_unavailable: i18n.t("settings:worldSettings.readiness.modelUnavailable"),
  connect_provider: i18n.t("settings:worldSettings.readiness.connectProvider"),
  isolation_unsupported: i18n.t("settings:worldSettings.readiness.isolationUnsupported"),
  runtime_missing: i18n.t("settings:worldSettings.readiness.runtimeMissing"),
  choose_connected_model: i18n.t("settings:worldSettings.readiness.chooseConnectedModel"),
  not_connected: i18n.t("settings:worldSettings.readiness.notConnected"),
  account_waiting: i18n.t("settings:worldSettings.readiness.accountWaiting"),
});
const recoveryComplete = () => i18n.t("knowledge:worldProcessingSettings.worldProcessingRecovered");

function HeldSources({ bridge, loupistId }: { bridge: LoupistBridge; loupistId: string }) {
  const [rows, setRows] = useState<{ recordId: string; title: string; hold: SourceHold }[]>([]);
  const [reloadKey, setReloadKey] = useState(0);
  useEffect(() => {
    let live = true;
    void bridge.knowledgeCatalog({ loupistId }).then(catalog => {
      if (!live) return;
      setRows(catalog.sources.flatMap(record => record.objects.flatMap(object => {
        const hold = sourceHold(object.processing);
        return hold ? [{ recordId: record.recordId, title: sourceTitle(object), hold }] : [];
      })));
    }).catch(() => { if (live) setRows([]); });
    return () => { live = false; };
  }, [bridge, loupistId, reloadKey]);
  if (!rows.length) return null;
  return <div className="world-processing-held">{rows.map(row => <HeldSource key={row.recordId} bridge={bridge} loupistId={loupistId} row={row} onContinued={() => setReloadKey(value => value + 1)} />)}</div>;
}

function HeldSource({ bridge, loupistId, row, onContinued }: { bridge: LoupistBridge; loupistId: string; row: { recordId: string; title: string; hold: SourceHold }; onContinued: () => void }) {
  const { t } = useTranslation("knowledge");
  const { pending, error, run } = useSourceRetry(() => bridge.knowledgeGraphRetrySource({ loupistId, recordId: row.recordId }), () => onContinued());
  return <p role="status">{row.title}: {sourceHoldLine(row.hold)} <Button type="button" variant="ghost" size="xs" disabled={pending} onClick={() => void run()}>{pending ? t("sourceRetry.tryingAgain") : t("sourceWorkspace.readNow")}</Button>{error ? <span role="alert">{error}</span> : null}</p>;
}

/** Out-of-form bulk retry for stopped sources; refreshes its own catalog state without resetting form drafts. */
function StoppedSourcesRecovery({ bridge, loupistId, active, reloadKey, onContinued }: {
  bridge: LoupistBridge;
  loupistId: string;
  active: boolean;
  reloadKey: number;
  onContinued: () => void;
}) {
  const { t } = useTranslation("knowledge");
  const headingId = useId();
  const [records, setRecords] = useState<KnowledgeRecordSummary[]>([]);
  const [localReload, setLocalReload] = useState(0);
  const [bulkActive, setBulkActive] = useState(false);
  useEffect(() => {
    if (!active) return;
    let live = true;
    void bridge.knowledgeCatalog({ loupistId }).then(catalog => {
      if (live) setRecords(catalog.sources);
    }).catch(() => { if (live) setRecords([]); });
    return () => { live = false; };
  }, [active, bridge, loupistId, reloadKey, localReload]);
  if (!hasStoppedSources(records) && !bulkActive) return null;
  return <section className="world-processing-stopped" data-world-stopped-sources aria-labelledby={headingId}>
    <h4 id={headingId} className="settings-caption-label">{t("worldProcessingSettings.stoppedSourcesHeading")}</h4>
    <ContinueStoppedSources key={loupistId} flat bridge={bridge} loupistId={loupistId} records={records}
      onContinued={() => { setLocalReload(value => value + 1); onContinued(); }}
      onActiveChange={setBulkActive} />
  </section>;
}
const KEEP_AWAKE_REFRESH_MS = 5_000;
// Match GraphProcessingSettings::validate in the host.
const MAX_RELATION_HINTS = 32;
const MAX_ANCHORS = 200;

/** One host choice for every Loupist. It saves at once and never joins the per-Loupist form. */
function KeepAwakeSetting({ bridge, active }: { bridge: LoupistBridge; active: boolean }) {
  const { t } = useTranslation("knowledge");
  const [status, setStatus] = useState<KeepAwakeStatus | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The newest read or save wins; an older answer never overwrites it.
  const latest = useRef(0);
  const enabled = status?.enabled ?? false;
  const read = useCallback((isCurrent: () => boolean) => {
    const ticket = ++latest.current;
    return bridge.worldKeepAwakeGet().then((next) => {
      if (isCurrent() && latest.current === ticket) setStatus(next);
    }, () => undefined); // A failed read keeps the last status.
  }, [bridge]);
  useEffect(() => {
    if (!active) return;
    let current = true;
    void read(() => current);
    return () => { current = false; };
  }, [active, read]);
  // While enabled, refresh how much World work is left.
  useEffect(() => {
    if (!active || !enabled || saving) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = () => { timer = setTimeout(() => void read(() => current).then(() => { if (current) poll(); }), KEEP_AWAKE_REFRESH_MS); };
    poll();
    return () => { current = false; clearTimeout(timer); };
  }, [active, enabled, read, saving]);

  if (!status?.supported) return null;
  const toggle = (next: boolean) => {
    if (saving) return;
    const ticket = ++latest.current;
    setSaving(true);
    setError(null);
    void bridge.worldKeepAwakeSet({ enabled: next }).then((result) => {
      if (latest.current === ticket) setStatus(result);
    }, (cause: unknown) => {
      setError(errorMessage(cause, t("worldProcessingSettings.couldNotSaveTheKeepAwakeSetting")));
    }).finally(() => setSaving(false));
  };
  return <div className="world-processing-keep-awake">
    <label>
      <input className="knowledge-checkbox" type="checkbox" checked={status.enabled} disabled={saving} onChange={(event) => toggle(event.target.checked)} />
      {t("worldProcessingSettings.keepThisMacAwakeWhileTheWorldIsProcessing")}</label>
    <p className="knowledge-hint">{t("worldProcessingSettings.keepAwakeAppliesToEveryLoupistOnlyWhilePluggedIn")}</p>
    {status.active ? <p role="status">{t("worldProcessingSettings.keepingThisMacAwakeSourcesLeft", { count: status.remaining, formattedCount: formatNumber(status.remaining) })}</p> : null}
    {status.enabled && !status.active && status.onBattery ? <p className="knowledge-hint">{t("worldProcessingSettings.onBatteryThisMacCanSleepAsUsual")}</p> : null}
    {error ? <p role="alert">{error}</p> : null}
  </div>;
}

export function WorldProcessingSettings({ bridge, loupistId, active = true, collapsible = false, onChanged, onManageProviders }: Props) {
  const { t } = useTranslation("knowledge");
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [action, setAction] = useState<"save" | "pause" | "recover" | null>(null);
  const [recoveryPollFailed, setRecoveryPollFailed] = useState(false);
  const [recoveryPoll, setRecoveryPoll] = useState(0);
  const [reload, setReload] = useState(0);
  const serial = useRef(0);
  const [relationText, setRelationText] = useState("");
  const [anchorQuery, setAnchorQuery] = useState("");
  const [anchorEditorVersion, setAnchorEditorVersion] = useState(0);
  const [invalidAnchorSignal, setInvalidAnchorSignal] = useState(0);
  const [maintenanceOpen, setMaintenanceOpen] = useState(false);
  const loupistRef = useRef(loupistId);
  loupistRef.current = loupistId;
  const changedRef = useRef(onChanged);
  changedRef.current = onChanged;

  useEffect(() => {
    if (invalidAnchorSignal > 0 || anchorQuery.trim()) setMaintenanceOpen(true);
  }, [invalidAnchorSignal, anchorQuery]);

  const refreshReadinessOnly = useCallback(async () => {
    const ticket = serial.current;
    const captured = loupistId;
    try {
      const next = await bridge.knowledgeGraphSettingsGet({ loupistId: captured });
      if (loupistRef.current !== captured || serial.current !== ticket) return;
      setLoaded((previous) => previous?.loupistId === captured ? { ...previous, view: next } : previous);
    } catch {
      // Leave current readiness and any unsaved draft untouched.
    }
  }, [bridge, loupistId]);

  const loadedRef = useRef(loaded);
  loadedRef.current = loaded;
  useEffect(() => {
    if (!active) return;
    const previous = loadedRef.current;
    const returning = previous?.loupistId === loupistId;
    if (returning && action) return;
    const ticket = returning ? serial.current : ++serial.current;
    let live = true;
    if (!returning) {
      setError(null);
      setNote(null);
      setAction(null);
      setRecoveryPollFailed(false);
    }
    void Promise.all([bridge.knowledgeGraphSettingsGet({ loupistId }), bridge.modelCatalogGet()]).then(([view, catalog]) => {
      if (!live || serial.current !== ticket) return;
      setLoaded(current => {
        const dirty = current?.loupistId === loupistId && JSON.stringify(current.draft) !== JSON.stringify(current.view.settings);
        return { loupistId, view, catalog, draft: dirty ? current.draft : view.settings };
      });
      const savedRelations = (view.settings.relationHints ?? []).join(", ");
      setRelationText(text => returning && text !== (previous.view.settings.relationHints ?? []).join(", ") ? text : savedRelations);
      if (!returning) setAnchorQuery("");
    }).catch((cause: unknown) => {
      if (!live || serial.current !== ticket) return;
      setError(errorMessage(cause, t("worldProcessingSettings.couldNotOpenWorldProcessingSettings")));
    });
    return () => { live = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- recheck on activation or explicit retry; edits, saves and translations do not trigger a reload.
  }, [active, bridge, loupistId, reload]);

  const current = loaded?.loupistId === loupistId ? loaded : null;
  const readiness = current?.view.readiness.status;
  const recovering = readiness === "recovering";
  useEffect(() => {
    if (!active || action || (readiness !== "ready" && readiness !== "recovering")) return;
    const ticket = serial.current;
    const interval = readiness === "recovering" ? 2_000 : 5_000;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    setRecoveryPollFailed(false);
    const refresh = async () => {
      try {
        const next = await bridge.knowledgeGraphSettingsGet({ loupistId });
        if (cancelled || loupistRef.current !== loupistId || serial.current !== ticket) return;
        setLoaded((previous) => previous?.loupistId === loupistId ? { ...previous, view: next } : previous);
        if (recovering) setError(null);
        if (next.readiness.status === readiness) timer = setTimeout(() => void refresh(), interval);
        else if (recovering) {
          setNote(next.readiness.status === "reconciliation_required" ? null : recoveryComplete());
          changedRef.current();
        } else setNote(null);
      } catch (cause: unknown) {
        if (cancelled || loupistRef.current !== loupistId || serial.current !== ticket) return;
        setError(errorMessage(cause, t("worldProcessingSettings.couldNotRefreshWorldProcessingStatus")));
        setRecoveryPollFailed(true);
      }
    };
    timer = setTimeout(() => void refresh(), interval);
    return () => { cancelled = true; clearTimeout(timer); };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `t` only words the failure; a language change must not reload.
  }, [active, action, bridge, loupistId, readiness, recovering, recoveryPoll]);

  if (!current) return error ? <div className="knowledge-settings-error"><p role="alert">{error}</p><Button type="button" variant="outline" onClick={() => setReload((value) => value + 1)}>{t("worldProcessingSettings.tryAgain")}</Button></div> : <p role="status">{t("worldProcessingSettings.openingWorldProcessingSettings")}</p>;
  const { draft, view, catalog } = current;
  const busy = action !== null || recovering;
  const providersById = [...catalog.providers, ...catalog.custom_providers];
  const models = catalog.models.filter((model) =>
    (catalog.providers.find(provider => provider.id === model.provider)?.supports_isolated_inference ?? supportsIsolatedInference(model.provider))
    && model.credential_source !== "missing"
    && providersById.find((provider) => provider.id === model.provider)?.credential_source !== "missing",
  );
  const chatOnly = catalog.providers.some(provider => !provider.supports_isolated_inference && provider.credential_source !== "missing" && provider.status.state === "connected");
  const stalledWorld = view.readiness.note === "account_waiting" || view.readiness.note === "not_connected" || view.readiness.status === "provider_disconnected";
  const failover = catalog.providers.filter(provider => models.some(model => model.provider === provider.id) && provider.supports_isolated_inference && provider.credential_source !== "missing" && provider.status.state === "connected" && !provider.status.notice);
  const readinessLabel = view.readiness.status === "model_required" && !models.length ? t("worldProcessingSettings.waitingForAProvider") : worldReadinessLabels()[view.readiness.status];
  const readinessMessage = (view.readiness.note ? readinessNotes()[view.readiness.note] : null) || (!models.length ? t("worldProcessingSettings.noConnectedModelsConnectAProviderToStartProcessing") : null);
  const following = draft.worldModelChoice === "recommended";
  const recommended = view.recommended ?? null;
  const recommendedModel = recommended ? models.find((model) => model.id === recommended.modelProfileId) : undefined;
  const recommendedLabel = recommendedModel ? t("worldProcessingSettings.recommendedModel", { model: recommendedModel.name }) : t("worldProcessingSettings.recommended");
  // Recommended shows the list's effort and run options for the model it resolves to.
  const menuSelection = following
    ? { model_profile_id: recommendedModel?.id ?? "", thinking_level: recommended?.thinkingLevel ?? "", run_options: recommended?.runOptions ?? {} }
    : { model_profile_id: draft.helperModelProfileId ?? "", thinking_level: draft.thinkingLevel, run_options: draft.runOptions };
  const selectedModel = models.find((model) => model.id === draft.helperModelProfileId);
  const chosenUnavailable = !following && !!draft.helperModelProfileId && !selectedModel;
  const savedRelations = (view.settings.relationHints ?? []).join(", ");
  const changed = JSON.stringify(draft) !== JSON.stringify(view.settings) || relationText !== savedRelations || !!anchorQuery.trim();
  const edit = (patch: Partial<GraphProcessingSettings>) => {
    setLoaded((previous) => previous?.loupistId === loupistId ? { ...previous, draft: { ...previous.draft, ...patch } } : previous);
    setNote(null);
  };
  const save = (pause?: boolean, patch?: Partial<GraphProcessingSettings>) => {
    if (busy) return;
    setNote(null);
    const settings = { ...draft, ...patch };
    if (pause === undefined) {
      settings.relationHints = relationText.split(",").map(item => item.trim()).filter(Boolean);
      if (settings.relationHints.length > MAX_RELATION_HINTS) {
        setError(t("worldProcessingSettings.relationLimit", { limit: MAX_RELATION_HINTS }));
        return;
      }
      if (anchorQuery.trim()) return;
      if ((settings.anchors ?? []).some(anchor => !anchor.name.trim())) {
        setInvalidAnchorSignal(n => n + 1);
        setError(t("worldProcessingSettings.anchorNameRequired"));
        return;
      }
      if (draft.anchors !== view.settings.anchors && settings.anchors) {
        settings.anchors = settings.anchors.map(anchor => ({
          ...anchor,
          name: anchor.name.trim(),
          ...(anchor.aliases ? { aliases: anchor.aliases.filter(Boolean) } : {}),
          ...(anchor.identifiers ? { identifiers: anchor.identifiers.filter(Boolean) } : {}),
        }));
      }
      if ((settings.anchors?.length ?? 0) > MAX_ANCHORS) {
        setError(t("worldProcessingSettings.anchorLimit", { limit: MAX_ANCHORS }));
        return;
      }
    }
    const ticket = ++serial.current;
    const captured = loupistId;
    setAction(pause === undefined ? "save" : "pause");
    setError(null);
    const request = pause === undefined
      ? bridge.knowledgeGraphSettingsSet({ loupistId: captured, settings })
      : bridge.knowledgeGraphPause({ loupistId: captured, paused: pause });
    void request.then((saved) => {
      if (loupistRef.current !== captured || serial.current !== ticket) return;
      setLoaded((previous) => previous?.loupistId === captured ? { ...previous, view: saved, draft: pause === undefined ? saved.settings : { ...previous.draft, paused: saved.settings.paused } } : previous);
      if (pause === undefined) {
        setRelationText((saved.settings.relationHints ?? []).join(", "));
        setAnchorQuery("");
      }
      setNote(pause === undefined ? t("worldProcessingSettings.worldProcessingSettingsSavedForThisLoupist") : saved.settings.paused ? t("worldProcessingSettings.worldProcessingPaused") : t("worldProcessingSettings.worldProcessingResumed"));
      onChanged();
    }).catch((cause: unknown) => {
      if (loupistRef.current !== captured || serial.current !== ticket) return;
      setError(errorMessage(cause, t("worldProcessingSettings.couldNotSaveWorldProcessingSettings")));
    }).finally(() => { if (serial.current === ticket) setAction(null); });
  };
  const recover = () => {
    if (busy || view.readiness.status !== "reconciliation_required") return;
    const ticket = ++serial.current;
    const captured = loupistId;
    setAction("recover");
    setNote(null);
    setError(null);
    void bridge.knowledgeGraphRecover({ loupistId: captured }).then((next) => {
      if (loupistRef.current !== captured || serial.current !== ticket) return;
      setLoaded((previous) => previous?.loupistId === captured ? { ...previous, view: next } : previous);
      if (next.readiness.status !== "recovering") {
        setNote(next.readiness.status === "reconciliation_required" ? null : recoveryComplete());
      }
      onChanged();
    }).catch((cause: unknown) => {
      if (loupistRef.current !== captured || serial.current !== ticket) return;
      setError(errorMessage(cause, t("worldProcessingSettings.couldNotRecoverWorldProcessing")));
    }).finally(() => { if (serial.current === ticket) setAction(null); });
  };

  const form = <form className="knowledge-processing-form" aria-label={t("worldProcessingSettings.worldProcessingSettings")} onSubmit={(event) => { event.preventDefault(); save(); }}>
    <p className="knowledge-hint">{t("worldProcessingSettings.sourceTextProvider")}</p>
    {/* "World building is off" would repeat the opt-in checkbox right below it, so that state shows no badge. */}
    {view.readiness.status !== "disabled" || view.readiness.modelName || readinessMessage ? <div className="world-processing-status" aria-label={t("worldProcessingSettings.worldProcessingReadiness")}>
      {view.readiness.status === "disabled" ? null : <Badge variant={view.readiness.status === "ready" ? "secondary" : "outline"}>{readinessLabel}</Badge>}
      {view.readiness.modelName ? <span>{view.readiness.providerName ? `${view.readiness.providerName} · ` : ""}{view.readiness.modelName}</span> : null}
      {readinessMessage ? <p className="knowledge-hint">{readinessMessage}</p> : null}
      {view.readiness.fastModelNote ? <p className="knowledge-hint">{readinessNotes()[view.readiness.fastModelNote]}</p> : null}
    </div> : null}
    <HeldSources bridge={bridge} loupistId={loupistId} />
    {view.readiness.status === "reconciliation_required" || recovering ? <div className="world-processing-recovery">
      <p>{t("worldProcessingSettings.recoveryRestoresTheLastConfirmedWorldAndKeepsYourSaved")}</p>
      {recovering ? <p role="status">{t("worldProcessingSettings.restoringConfirmedWorldData")}</p> : <Button type="button" variant="outline" disabled={busy} onClick={recover}>{action === "recover" ? t("worldProcessingSettings.startingRecovery") : t("worldProcessingSettings.recoverWorldProcessing")}</Button>}
      {recoveryPollFailed ? <Button type="button" variant="outline" onClick={() => setRecoveryPoll((value) => value + 1)}>{t("worldProcessingSettings.refreshRecoveryStatus")}</Button> : null}
    </div> : null}
    <fieldset disabled={busy}>
      <legend className="sr-only">{t("worldProcessingSettings.processingPreferencesForThisLoupist")}</legend>
      <label className="world-processing-opt-in">
        <input className="knowledge-checkbox" type="checkbox" checked={draft.enrichmentEnabled} onChange={(event) => edit({ enrichmentEnabled: event.target.checked })} />
        {t("worldProcessingSettings.automaticallyProcessSavedSources")}</label>
      <div className="world-processing-model">
        <span>{t("worldProcessingSettings.processingModel")}</span>
        <ModelSelectionMenu models={models} providers={catalog.providers} disabled={busy || (!catalog.models.length && !chatOnly)} side="bottom" ariaLabel={t("worldProcessingSettings.worldProcessingModel")} selection={menuSelection}
          recommended={{ label: recommendedLabel, selected: following, onSelect: () => edit({ worldModelChoice: "recommended" }) }}
          onSelectionChange={(selection) => edit({ worldModelChoice: "chosen", helperModelProfileId: selection.model_profile_id, thinkingLevel: selection.thinking_level, runOptions: selection.run_options })} />
        <p className="knowledge-hint">{following ? t("worldProcessingSettings.followsAppDefault", { model: recommendedModel?.name ?? recommendedLabel }) : t("worldProcessingSettings.overrideForLoupist")}</p>
        <p className="knowledge-hint">{t("worldProcessingSettings.recommendedModelCaption")}</p>
        {chatOnly ? <p className="knowledge-hint">{t("worldProcessingSettings.chatOnlyNote")}</p> : null}
        {stalledWorld && failover.length ? <div className="provider-card-row" data-tone="warning" role="status">
          {failover.map(provider => <Button type="button" size="sm" key={provider.id} variant="outline" disabled={busy} onClick={() => {
            const model = models.find(item => item.provider === provider.id);
            if (model) save(undefined, {
              worldModelChoice: "chosen", helperModelProfileId: model.id,
              thinkingLevel: defaultThinkingLevel(model.thinking_levels), runOptions: defaultRunOptions(model),
            });
          }}>{t("worldProcessingSettings.useForLoupist", { name: provider.label })} · {i18n.t(isMetered(provider) ? "settings:worldDefaults.metered" : "settings:worldDefaults.subscription")}</Button>)}
          {failover.some(isMetered) ? <p>{t("worldProcessingSettings.meteredOptIn")}</p> : null}
        </div> : null}
        {chosenUnavailable && models.length > 0 ? <p>{t("worldProcessingSettings.theSavedModelIsUnavailableReconnectItsProviderOrChoose")}</p> : null}
        {chosenUnavailable ? <Button type="button" variant="outline" disabled={busy} onClick={() => save(undefined, { worldModelChoice: "recommended" })}>{t("worldProcessingSettings.useTheRecommendedModel")}</Button> : null}
        {onManageProviders ? <Button type="button" variant="ghost" onClick={onManageProviders}>{view.readiness.status === "provider_disconnected" ? t("worldProcessingSettings.reconnectProvider") : t("worldProcessingSettings.manageProviders")}</Button> : null}
      </div>
      <Disclosure className="knowledge-advanced" data-world-maintenance open={maintenanceOpen} onOpenChange={setMaintenanceOpen}
        title={t("worldProcessingSettings.maintenanceSummary")} description={t("worldProcessingSettings.focusRelationshipNamesAndAnchorEntities")}>
        <div className="agent-config-group">
          <label>{t("worldProcessingSettings.whatWillThisLoupistResearch")}<Input aria-label={t("worldProcessingSettings.researchFocus")} value={draft.researchFocus ?? ""} maxLength={1000} onChange={(event) => edit({ researchFocus: event.target.value })} />
            <span className="knowledge-hint">{t("worldProcessingSettings.optionalLaterSourcesAreReadWithThisEmphasisItDoes")}</span>
          </label>
          <label>{t("worldProcessingSettings.preferredRelationshipNames")}<Input aria-label={t("worldProcessingSettings.preferredRelationshipNames")} value={relationText} onChange={(event) => setRelationText(event.target.value)} />
            <span className="knowledge-hint">{t("worldProcessingSettings.optionalUsedWhenTheyFitNewRelationshipsAreStillKept")}</span>
          </label>
          <AnchorEntities key={anchorEditorVersion} bridge={bridge} loupistId={loupistId} anchors={draft.anchors ?? []} query={anchorQuery} setQuery={setAnchorQuery} invalidSignal={invalidAnchorSignal} onChange={anchors => edit({ anchors })} />
        </div>
        <div className="agent-config-group">
          <div className="knowledge-processing-fields">
            <label>{t("worldProcessingSettings.maximumModelRequestsPerSource")}<Input aria-label={t("worldProcessingSettings.maximumModelRequestsPerSource")} type="number" min={1} max={4096} step={1} required value={draft.maxLlmCalls} onChange={(event) => edit({ maxLlmCalls: Number(event.target.value) })} /><span className="knowledge-hint">{t("worldProcessingSettings.requestRange")}</span></label>
            <label>{t("worldProcessingSettings.timeLimitPerRequestSeconds")}<Input aria-label={t("worldProcessingSettings.timeLimitPerRequestSeconds")} type="number" min={1} max={300} step={1} required value={draft.timeoutMs / 1000} onChange={(event) => edit({ timeoutMs: Number(event.target.value) * 1000 })} /><span className="knowledge-hint">{t("worldProcessingSettings.1300SecondsPerRequest")}</span></label>
          </div>
          <div className="world-processing-model">
            <span>{t("worldProcessingSettings.fastModelForRoutineChecks")}</span>
            <ModelSelectionMenu models={models} providers={catalog.providers} disabled={busy || (!catalog.models.length && !chatOnly)} side="bottom" ariaLabel={t("worldProcessingSettings.fastModel")}
              selection={{ model_profile_id: models.find((model) => model.id === draft.fastModel)?.id ?? "", thinking_level: "", run_options: {} }}
              modelName={models.find((model) => model.id === draft.fastModel)?.name ?? (draft.fastModel || undefined)}
              recommended={{ label: t("worldProcessingSettings.fastModelSame"), selected: !draft.fastModel, onSelect: () => edit({ fastModel: null }) }}
              levelOnModelPick={() => ""}
              onSelectionChange={(selection) => edit({ fastModel: selection.model_profile_id || null })} />
            <span className="knowledge-hint">{t("worldProcessingSettings.optionalFasterModelForRoutineChecksSuchAsSpottingDuplicates")}</span>
          </div>
        </div>
      </Disclosure>
    </fieldset>
    {changed ? <p className="knowledge-hint">{t("worldProcessingSettings.unsavedChangesStatusAboveReflectsTheSavedSettings")}</p> : null}
    {anchorQuery.trim() ? <p className="knowledge-hint" data-pending-anchor-hint>{t("worldProcessingSettings.pendingAnchorHint", { name: anchorQuery.trim() })}</p> : null}
    {draft.enrichmentEnabled && !following && !selectedModel && changed && !anchorQuery.trim() ? <p className="knowledge-hint" role="status">{t("worldProcessingSettings.saveNeedsModel")}</p> : null}
    <div className="knowledge-inspector-actions">
      <Button type="submit" variant="outline" disabled={busy || !!anchorQuery.trim() || !changed || (draft.enrichmentEnabled && !following && !selectedModel)}>{action === "save" || action === "pause" ? t("worldProcessingSettings.savingSettings") : t("worldProcessingSettings.saveProcessingSettings")}</Button>
      {changed ? <Button type="button" variant="ghost" disabled={busy} onClick={() => { setLoaded((previous) => previous?.loupistId === loupistId ? { ...previous, draft: previous.view.settings } : previous); setRelationText(savedRelations); setAnchorQuery(""); setAnchorEditorVersion(n => n + 1); setError(null); setNote(null); }}>{t("worldProcessingSettings.discardChanges")}</Button> : null}
      <Button type="button" variant="ghost" disabled={busy} onClick={() => save(!draft.paused)}>{draft.paused ? t("worldProcessingSettings.resumeProcessing") : t("worldProcessingSettings.pauseProcessing")}</Button>
      <Button type="button" variant="ghost" disabled={busy || changed} onClick={() => setReload((value) => value + 1)}>{t("worldProcessingSettings.refreshStatus")}</Button>
    </div>
    {error ? <p role="alert">{error}</p> : null}
    {note ? <p role="status">{note}</p> : null}
  </form>;
  const stoppedRecovery = <StoppedSourcesRecovery bridge={bridge} loupistId={loupistId} active={active} reloadKey={reload} onContinued={() => { void refreshReadinessOnly(); onChanged(); }} />;
  const keepAwake = <KeepAwakeSetting bridge={bridge} active={active} />;
  return collapsible ? <Disclosure className="knowledge-advanced world-processing-panel"
    title={<span className="world-processing-summary"><span>{t("worldProcessingSettings.worldProcessing")}</span><Badge variant="outline">{readinessLabel}</Badge>{view.readiness.modelName ? <span>{view.readiness.modelName}</span> : <span className="knowledge-hint">{t("worldProcessingSettings.chooseModel")}</span>}</span>}>
    {form}
    {stoppedRecovery}
    {keepAwake}
  </Disclosure> : <>{form}{stoppedRecovery}{keepAwake}</>;
}
