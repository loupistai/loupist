import { RunDiagnostics } from "./RunDiagnostics";
import { formatNumber } from "../../i18n/format";
import i18n, { useTranslation } from "../../i18n";
import { loupistOptionLabel } from "../../lib/loupistFolder";
import { Disclosure } from "../ui/disclosure";
import { useCallback, useEffect, useState } from "react";
import { CheckIcon, FolderOpenIcon, RefreshCwIcon } from "lucide-react";
import type { ConfigDocument, ConfigScope, ConfigSnapshot, LoupistSummary, LoupistBridge, ModelCatalog, ModelRunSelection } from "../../types";
import { notifyConfigurationChanged, useConfiguration } from "../../app/useConfiguration";
import { Button } from "../ui/button";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control";
import { Input } from "../ui/input";
import { SelectField, SelectItem } from "../ui/select";
import { Switch } from "../ui/switch";
import { defaultRunOptions, modelRunSelection, thinkingLabel, runControlLabel, runChoiceLabel, visibleCatalogModels } from "../../lib/modelSelection";
import { ModelSelectionMenu } from "../models/ModelSelectionMenu";
import { ProviderPlanLine } from "../models/ProviderPlanLine";
import { DEEP_RESEARCH_MINUTES, deepResearchMinutes, deepResearchOptionLabel } from "../chat/deepResearch";

/** Conversation context presets: how much recent conversation stays before older turns are summarized. */
const CONTEXT_PRESETS = [{ id: "standard", keep: 20000 }, { id: "keepMore", keep: 40000 }] as const;

function leaf(document: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((value, key) => value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined, document);
}
function patch(path: string, value: unknown): ConfigDocument {
  return path.split(".").reverse().reduce<unknown>((result, key) => ({ [key]: result }), value) as ConfigDocument;
}
/** The Chat default fields a composer pick stands in for: model, reasoning level and run options. */
const CHAT_MODEL_KEYS: readonly string[] = ["model_profile_id", "thinking_level", "run_options"];
const savesChatModel = (set: ConfigDocument, unset: string[][]) =>
  CHAT_MODEL_KEYS.some((key) => set.chat !== undefined && Object.hasOwn(set.chat, key))
  || unset.some(([section, key]) => section === "chat" && key !== undefined && CHAT_MODEL_KEYS.includes(key));
type FieldProps = { snapshot: ConfigSnapshot; path: string; relatedPaths?: string[]; label: string; description?: string; disabled: boolean; onReset: (path: string) => void };

function SettingField({ snapshot, path, relatedPaths = [], label, description, disabled, onReset, children }: FieldProps & { children: React.ReactNode }) {
  useTranslation("settings");
  const paths = [path, ...relatedPaths];
  const explicit = paths.some((key) => leaf(snapshot.explicit, key) !== undefined);
  const sources = paths.map((key) => snapshot.sources[key] ?? "default");
  const source = sources.includes("project") ? "project" : sources.includes("global") ? "global" : "default";
  return <div className="agent-config-field">
    <div className="agent-config-label"><label htmlFor={`config-${path}`}>{label}</label>{description ? <p className="agent-config-description" id={`config-description-${path}`}>{description}</p> : null}{source === "default" ? null : <span className="agent-config-source">{source === "global" ? snapshot.scope.kind === "project" ? i18n.t("settings:agentSettings.usingGlobalDefaults") : i18n.t("settings:agentSettings.yourGlobalDefault") : i18n.t("settings:agentSettings.customizedForThisLoupist")}</span>}</div>
    <div className="agent-config-control">{children}{explicit ? <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={() => onReset(path)} aria-label={i18n.t("settings:agentSettings.resetLabel", { label: label })} title={snapshot.scope.kind === "project" ? i18n.t("settings:agentSettings.useGlobalDefault") : i18n.t("settings:agentSettings.useAppDefault")}>{snapshot.scope.kind === "project" ? i18n.t("settings:agentSettings.useDefault") : i18n.t("settings:agentSettings.reset")}</Button> : null}</div>
  </div>;
}

export function NumberSetting(props: FieldProps & { max: number; onDirtyChange?: (path: string, dirty: boolean) => void; onSave: (path: string, value: number) => Promise<boolean> }) {
  useTranslation("settings");
  const effective = Number(leaf(props.snapshot.effective, props.path));
  const [value, setValue] = useState(String(effective));
  useEffect(() => { setValue(String(effective)); }, [effective, props.snapshot.path]);
  const number = Number(value);
  const valid = value.trim() !== "" && Number.isSafeInteger(number) && number >= 0 && number <= props.max;
  const dirty = !valid || number !== effective;
  const { onDirtyChange, path } = props;
  useEffect(() => { onDirtyChange?.(path, dirty); }, [onDirtyChange, path, dirty]);
  useEffect(() => () => onDirtyChange?.(path, false), [onDirtyChange, path]);
  return <SettingField {...props}><div className="agent-config-number"><Input id={`config-${props.path}`} type="number" aria-describedby={props.description ? `config-description-${props.path}` : undefined} min={0} max={props.max} step={1} disabled={props.disabled} value={value} onChange={(event) => setValue(event.target.value)} aria-invalid={!valid} /><Button size="sm" variant="outline" disabled={props.disabled || !valid || number === effective} onClick={() => void props.onSave(props.path, number)} aria-label={i18n.t("settings:agentSettings.saveLabel", { label: props.label })}>{i18n.t("settings:agentSettings.save")}</Button></div></SettingField>;
}

export function ConfigurationDiagnostics({ snapshot }: { snapshot: ConfigSnapshot | null }) {
  useTranslation("settings");
  if (!snapshot?.diagnostics.length) return null;
  return <div className="inline-error config-diagnostics" role="alert"><strong>{i18n.t("settings:agentSettings.newResponsesStayPausedUntilThisIsFixed")}</strong>{snapshot.diagnostics.map((diagnostic, index) => <p key={index}>{diagnostic.line !== null ? i18n.t("settings:agentSettings.diagnosticLine", { line: formatNumber(diagnostic.line), message: diagnostic.message }) : i18n.t("settings:agentSettings.diagnostic", { message: diagnostic.message })}</p>)}</div>;
}

export function AgentSettings({ bridge, loupists, catalog, scope, onScopeChange, onConnectAccount, onChatDefaultSaved }: {
  onConnectAccount?: () => void;
  bridge: LoupistBridge; loupists: LoupistSummary[]; catalog: ModelCatalog | null; scope: ConfigScope; onScopeChange?: (scope: ConfigScope) => void;
  /** A saved Chat model, reasoning level or run option, so the composer picks it covers yield to it. */
  onChatDefaultSaved?: (scope: ConfigScope) => void;
}) {
  useTranslation("settings");
  const config = useConfiguration(bridge, scope);
  const snapshot = config.snapshot;
  const disabled = config.busy || Boolean(snapshot?.diagnostics.length);
  const scopeKey = scope.kind === "global" ? "global" : scope.loupistId;
  const [savedScope, setSavedScope] = useState<string | null>(null);
  const [dirtyNumbers, setDirtyNumbers] = useState<ReadonlySet<string>>(() => new Set());
  const onNumberDirtyChange = useCallback((path: string, dirty: boolean) => {
    setDirtyNumbers((current) => {
      if (current.has(path) === dirty) return current;
      const next = new Set(current);
      if (dirty) next.add(path);
      else next.delete(path);
      return next;
    });
    if (dirty) setSavedScope(null);
  }, []);
  useEffect(() => { setSavedScope(null); }, [scopeKey]);
  const update = async (set: ConfigDocument, unset: string[][] = []) => {
    setSavedScope(null);
    const saved = await config.update(set, unset);
    if (saved) setSavedScope(scopeKey);
    // "Applies from the next reply" holds for a chat that uses the composer's earlier pick too.
    if (saved && savesChatModel(set, unset)) onChatDefaultSaved?.(scope);
    return saved;
  };
  const save = (path: string, value: unknown) => update(patch(path, value));
  const reset = (path: string) => { void update({}, [path.split(".")]); };
  const saveModel = ({ model_profile_id, run_options }: ModelRunSelection) => {
    // A model change replaces its controls at this scope in the same write.
    const obsolete = Object.keys(snapshot?.explicit?.chat?.run_options ?? {})
      .filter((key) => !Object.hasOwn(run_options, key))
      .map((key) => ["chat", "run_options", key]);
    return update({ chat: { model_profile_id, run_options } }, obsolete);
  };
  const field = (path: string, label: string, description?: string): FieldProps => ({ snapshot: snapshot!, path, label, description, disabled, onReset: reset });
  const models = visibleCatalogModels(catalog).filter((model) => model.provider !== "google-antigravity");
  const resolved = snapshot?.modelSelection;
  // A stored model that cannot run now stays shown here, by its name even after its
  // account's models left the catalog; Chat uses Auto until it can run.
  const storedId = resolved?.stored_unavailable ? snapshot?.effective.chat.model_profile_id || undefined : undefined;
  const storedModel = storedId ? catalog?.models.find((model) => model.id === storedId) : undefined;
  const selection = storedId && snapshot
    ? { model_profile_id: storedId, thinking_level: snapshot.effective.chat.thinking_level ?? "", run_options: { ...(storedModel ? defaultRunOptions(storedModel) : {}), ...snapshot.effective.chat.run_options } }
    : modelRunSelection(resolved);
  const storedName = storedId ? storedModel?.name ?? resolved?.stored_model?.name ?? i18n.t("settings:agentSettings.unavailableModel") : undefined;
  const optionModel = storedId ? storedModel : models.find((model) => model.id === selection.model_profile_id);
  const runOptions = snapshot?.scope.kind === "project" && snapshot.explicit?.chat?.model_profile_id && resolved?.model && !resolved.is_default
    ? resolved.run_options : snapshot?.effective.chat.run_options ?? {};
  // An unlisted stored model's controls are unknown until it is listed again.
  const unavailableOptions = storedId && !storedModel ? [] : Object.entries(runOptions).filter(([key, value]) => !optionModel?.run_controls.some((control) => control.id === key && control.choices.some((choice) => choice.id === value)));
  const thinking = snapshot?.effective.chat.thinking_level;
  const thinkingLevels = optionModel?.thinking_levels ?? [...new Set(models.flatMap((model) => model.thinking_levels))];
  return <>
    {onScopeChange ? <div className="agent-config-scope">
      <div className="agent-config-scope-copy"><label htmlFor="config-scope">{i18n.t("settings:agentSettings.settingsApplyTo")}</label></div>
      <SelectField id="config-scope" value={scopeKey} onValueChange={value => onScopeChange(value === "global" ? { kind: "global" } : { kind: "project", loupistId: value })}><SelectItem value="global">{i18n.t("settings:agentSettings.globalDefaults")}</SelectItem>{loupists.map((loupist) => <SelectItem key={loupist.id} value={loupist.id} disabled={loupist.availability.status !== "available"}>{loupistOptionLabel(loupist, loupists)}</SelectItem>)}</SelectField>
    </div> : null}
    <div className="agent-config-save-status" role="status" aria-live="polite">{config.busy ? i18n.t("settings:agentSettings.saving") : dirtyNumbers.size ? i18n.t("settings:agentSettings.unsavedAdvancedChangesUseSaveBesideEachField") : savedScope === scopeKey && !config.error ? <><CheckIcon aria-hidden="true" /> {i18n.t("settings:agentSettings.savedAppliesToNewResponses")}</> : null}</div>
    {config.error ? <div className="inline-error config-diagnostics" role="alert"><p>{config.error}</p><Button variant="outline" size="sm" onClick={() => notifyConfigurationChanged()} disabled={config.busy}><RefreshCwIcon /> {i18n.t("settings:agentSettings.reload")}</Button></div> : null}
    <ConfigurationDiagnostics snapshot={snapshot} />
    {snapshot ? <>
      <section className="settings-section"><div className="agent-config-fields">
        <SettingField {...field("chat.model_profile_id", i18n.t("settings:agentSettings.defaultModel"))}>
          {resolved?.unavailable_reason === "no_connected_account" ? <Button id="config-chat.model_profile_id" variant="outline" onClick={onConnectAccount}>{i18n.t("chat:chatModelMenu.noAccount")}</Button>
            : <ModelSelectionMenu triggerId="config-chat.model_profile_id" ariaLabel={i18n.t("settings:agentSettings.defaultModel")} disabled={disabled}
                models={models} providers={catalog?.providers ?? []} selection={selection} modelName={storedName ?? resolved?.model?.name} isDefault={!storedId && resolved?.is_default}
                onChooseDefault={() => reset("chat.model_profile_id")}
                onSelectionChange={next => {
                  if (next.model_profile_id !== selection.model_profile_id) void saveModel(next);
                  else if (next.thinking_level !== selection.thinking_level) void save("chat.thinking_level", next.thinking_level);
                  else if (next.run_options !== selection.run_options) void update({ chat: { run_options: next.run_options } });
                  else void saveModel(next);
                }} />}
        </SettingField>
        {storedId ? <p className="agent-config-description" role="note">{i18n.t("settings:agentSettings.storedModelUnavailable")}</p> : null}
        <ProviderPlanLine className="agent-config-plan-line" provider={catalog?.providers.find((provider) => provider.id === optionModel?.provider)} onOpenUsage={(provider) => { void bridge.providerOpenUsage({ provider }).catch(() => {}); }} />
        <SettingField {...field("chat.thinking_level", i18n.t("settings:agentSettings.reasoningLevel"))}><SelectField id="config-chat.thinking_level" disabled={disabled} value={thinking ?? "__automatic__"} onValueChange={value => value === "__automatic__" ? reset("chat.thinking_level") : void save("chat.thinking_level", value)}><SelectItem value="__automatic__">{scope.kind === "project" ? i18n.t("settings:agentSettings.useGlobalDefaultReasoningLevel") : i18n.t("settings:agentSettings.modelDefault")}</SelectItem>{thinking !== null && thinking !== undefined && !thinkingLevels.includes(thinking) ? <SelectItem value={thinking}>{i18n.t("settings:agentSettings.unavailableThinking", { level: thinking })}</SelectItem> : null}{thinkingLevels.map((level) => <SelectItem value={level} key={level}>{thinkingLabel(level) || i18n.t("settings:agentSettings.none")}</SelectItem>)}</SelectField></SettingField>
        <SettingField
          {...field("chat.use_memory", i18n.t("settings:loupistSettings.rememberNewChats"), i18n.t("settings:agentSettings.privateChatDefaultDescription"))}
          relatedPaths={["chat.update_memory"]}
          onReset={() => void update({}, [["chat", "use_memory"], ["chat", "update_memory"]])}
        >
          <Switch
            id="config-chat.use_memory"
            aria-describedby="config-description-chat.use_memory"
            disabled={disabled}
            checked={snapshot.effective.chat.use_memory && snapshot.effective.chat.update_memory}
            onCheckedChange={(remember) => void update({ chat: { use_memory: remember, update_memory: remember } })}
          />
        </SettingField>
        <SettingField {...field("chat.deep_research_minutes", i18n.t("chat:deep.settings.label"), i18n.t("chat:deep.settings.description"))}>
          <SegmentedControl id="config-chat.deep_research_minutes" className="agent-config-presets" aria-label={i18n.t("chat:deep.settings.label")}
            aria-describedby="config-description-chat.deep_research_minutes" disabled={disabled}
            value={String(deepResearchMinutes(snapshot.effective.chat.deep_research_minutes))}
            onValueChange={(value) => { if (value) void update({ chat: { deep_research_minutes: deepResearchMinutes(Number(value)) } }); }}>
            {DEEP_RESEARCH_MINUTES.map((minutes) => <SegmentedControlItem key={minutes} value={String(minutes)} data-deep-research-default={minutes}>{deepResearchOptionLabel(minutes)}</SegmentedControlItem>)}
          </SegmentedControl>
        </SettingField>
        {unavailableOptions.length ? <div className="inline-error config-diagnostics" role="alert"><strong>{optionModel ? i18n.t("settings:agentSettings.unavailableOptionsForModel", { model: optionModel.name }) : i18n.t("settings:agentSettings.unavailableOptions")}</strong><p>{i18n.t("settings:agentSettings.resetTheseOptionsBeforeStartingChatOrChoose")}</p><ul>{unavailableOptions.map(([key], index) => {
          const local = snapshot.explicit?.chat?.run_options?.[key] !== undefined;
          const source = snapshot.sources[`chat.run_options.${key}`];
          const control = models.flatMap((model) => model.run_controls).find((candidate) => candidate.id === key);
          const label = control ? runControlLabel(control) : i18n.t("settings:agentSettings.unavailableOptionIndex", { index: formatNumber(index + 1) });
          return <li key={key}><span>{label}</span> <span>({source === "project" ? i18n.t("settings:agentSettings.thisLoupist") : source === "global" ? i18n.t("settings:agentSettings.global") : i18n.t("settings:agentSettings.appDefault")})</span> {local ? <Button variant="ghost" size="sm" disabled={disabled} onClick={() => void update({}, [["chat", "run_options", key]])} aria-label={i18n.t("settings:agentSettings.resetLabel", { label: label })}>{i18n.t("settings:agentSettings.resetOption")}</Button> : scope.kind === "project" && onScopeChange ? <Button variant="ghost" size="sm" onClick={() => onScopeChange({ kind: "global" })} aria-label={i18n.t("settings:agentSettings.editGlobalLabel", { label: label })}>{i18n.t("settings:agentSettings.editGlobalDefaults")}</Button> : null}</li>;
        })}</ul></div> : null}
      </div></section>
      <Disclosure className="agent-config-advanced" data-testid="agent-config-advanced" title={i18n.t("settings:agentSettings.advanced")} description={i18n.t("settings:agentSettings.advancedDescription")}>
        {optionModel?.run_controls.length ? <div className="agent-config-group" data-run-controls><h4>{i18n.t("settings:agentSettings.performanceGroup")}</h4><div className="agent-config-fields">
          {optionModel?.run_controls.map((control) => <SettingField key={control.id} {...field(`chat.run_options.${control.id}`, runControlLabel(control), control.id === "performance" ? i18n.t("settings:agentSettings.performanceDescription") : undefined)}><SelectField id={`config-chat.run_options.${control.id}`} aria-describedby={control.id === "performance" ? `config-description-chat.run_options.${control.id}` : undefined} disabled={disabled} value={runOptions[control.id] ?? control.default_choice} onValueChange={value => void update({ chat: { run_options: { [control.id]: value } } })}>{runOptions[control.id] !== undefined && !control.choices.some((choice) => choice.id === runOptions[control.id]) ? <SelectItem value={runOptions[control.id] ?? control.default_choice}>{i18n.t("settings:agentSettings.unavailableChoice")}</SelectItem> : null}{control.choices.map((choice) => <SelectItem key={choice.id} value={choice.id}>{runChoiceLabel(control, choice)}</SelectItem>)}</SelectField></SettingField>)}
        </div></div> : null}
        <div className="agent-config-group"><h4>{i18n.t("settings:agentSettings.conversationContext")}</h4><p>{i18n.t("settings:agentSettings.standardFitsANormalResearchChatKeepMore")}</p>{/* The preset shows as chosen only when the kept amount is exactly its own; a custom amount selects neither. */}
          <SegmentedControl className="agent-config-presets" aria-label={i18n.t("settings:agentSettings.conversationContext")} disabled={disabled}
            value={CONTEXT_PRESETS.find(preset => preset.keep === snapshot.effective.pi.compaction.keep_recent_tokens)?.id ?? ""}
            onValueChange={id => { const preset = CONTEXT_PRESETS.find(candidate => candidate.id === id); if (preset) void update({ pi: { compaction: { reserve_tokens: 16384, keep_recent_tokens: preset.keep } } }); }}>
            {CONTEXT_PRESETS.map(preset => <SegmentedControlItem key={preset.id} value={preset.id}>{i18n.t(`settings:agentSettings.${preset.id}`)}</SegmentedControlItem>)}
          </SegmentedControl><Disclosure title={i18n.t("settings:agentSettings.customAmounts")}><div className="agent-config-fields">
          <NumberSetting {...field("pi.compaction.reserve_tokens", i18n.t("settings:agentSettings.reservedTokens"), i18n.t("settings:agentSettings.leaveRoomForTheModelSNextResponse"))} max={Number.MAX_SAFE_INTEGER} onSave={save} onDirtyChange={onNumberDirtyChange} />
          <NumberSetting {...field("pi.compaction.keep_recent_tokens", i18n.t("settings:agentSettings.recentTokensToKeep"), i18n.t("settings:agentSettings.keepThisMuchRecentConversationBeforeSummarizingOlder"))} max={Number.MAX_SAFE_INTEGER} onSave={save} onDirtyChange={onNumberDirtyChange} />
        </div></Disclosure></div>
        <div className="agent-config-group"><h4>{i18n.t("settings:agentSettings.requestRecovery")}</h4><div className="agent-config-fields">
          <SettingField {...field("pi.retry.enabled", i18n.t("settings:agentSettings.retryFailedRequests"))}><Switch id="config-pi.retry.enabled" disabled={disabled} checked={snapshot.effective.pi.retry.enabled} onCheckedChange={(retry) => void save("pi.retry.enabled", retry)} /></SettingField>
          <NumberSetting {...field("pi.retry.max_retries", i18n.t("settings:agentSettings.maximumRetries"), i18n.t("settings:agentSettings.numberOfAttemptsAfterTheFirstFailure"))} max={10} onSave={save} onDirtyChange={onNumberDirtyChange} />
          <Disclosure title={i18n.t("settings:agentSettings.customTiming")}>
          <NumberSetting {...field("pi.retry.base_delay_ms", i18n.t("settings:agentSettings.initialRetryDelayMs"), i18n.t("settings:agentSettings.waitThisLongBeforeTheFirstRetry"))} max={300000} onSave={save} onDirtyChange={onNumberDirtyChange} />
          <NumberSetting {...field("pi.retry.max_agent_delay_ms", i18n.t("settings:agentSettings.maximumRetryDelayMs"), i18n.t("settings:agentSettings.limitHowLongAProviderCanAskThe"))} max={300000} onSave={save} onDirtyChange={onNumberDirtyChange} />
          </Disclosure>
        </div></div>
        <RunDiagnostics bridge={bridge} loupistId={scope.kind === "project" ? scope.loupistId : null} />
      </Disclosure>
    </> : !config.error ? <p className="settings-loading" role="status">{i18n.t("settings:agentSettings.loadingChatSettings")}</p> : null}
    <Disclosure className="agent-config-file-details" data-testid="agent-config-file-details" title={i18n.t("settings:agentSettings.preferencesFile")} description={i18n.t("settings:agentSettings.preferencesFileDescription")}>
      <div className="agent-config-file" data-testid="agent-config-file"><div><Button variant="outline" size="sm" title={snapshot?.path} onClick={() => void config.reveal()}><FolderOpenIcon /> {i18n.t("settings:agentSettings.openPreferencesFile")}</Button>{!config.error ? <Button variant="ghost" size="sm" onClick={() => notifyConfigurationChanged()} disabled={config.busy}><RefreshCwIcon /> {i18n.t("settings:agentSettings.reload")}</Button> : null}</div></div>
    </Disclosure>
  </>;
}
