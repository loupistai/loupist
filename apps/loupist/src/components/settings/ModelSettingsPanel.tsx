import i18n, { useTranslation } from "../../i18n";
import { KeyRoundIcon, LoaderCircleIcon, PlusIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { commandErrorCode, errorMessage } from "../../lib/errors";
import { formatNumber } from "../../i18n/format";
import type { ProviderModelsVisibilityRequest } from "../../contracts/model";
import type {
  ConfiguredModel,
  CustomModelProvider,
  LoupistBridge,
  ModelCatalog,
  ModelProviderOption,
  ModelVisibilityUpdateRequest,
} from "../../types";
import { ConnectSheet, type ConnectSheetBridge, type ConnectSheetTarget } from "./ConnectSheet";
import { ProviderCard, providerCardTitle, reconnectTarget, stillUsed } from "./ProviderCard";
import { useUsageSummary } from "./UsageSettings";
import { WorldDefaultCard } from "./WorldDefaultCard";

export type ModelProviderActions = {
  onLoadModels: (provider: string) => Promise<ModelCatalog>;
  onUpdateModelVisibility: (
    request: ModelVisibilityUpdateRequest,
  ) => Promise<ModelCatalog>;
  /** One call hides or shows every model of a provider. Absent callers keep the per-model path. */
  onSetProviderModelsVisibility?: (request: ProviderModelsVisibilityRequest) => Promise<ModelCatalog>;
  /** Signs a built-in provider out; for a Disconnected card it dismisses the leftover record. */
  onDisconnect: (provider: string) => Promise<ModelCatalog>;
  onRemoveCustomProvider: (provider: string) => Promise<ModelCatalog>;
  /** Every catalog the connect sheet returns. */
  onCatalogChange: (catalog: ModelCatalog) => void;
};

type Props = ModelProviderActions & {
  catalog: ModelCatalog | null;
  loadError: string | null;
  bridge: ConnectSheetBridge & Pick<LoupistBridge, "providerOpenUsage" | "usageSummary"> & Partial<Pick<LoupistBridge, "providerQuotaRead" | "worldDefaultsGet" | "worldDefaultsSet" | "loupistList" | "knowledgeGraphSettingsGet" | "knowledgeGraphSettingsSet">>;
  /** Open this account’s reconnect flow after a Needs you action. */
  reconnectProvider?: string | null;
  onReconnectProviderConsumed?: () => void;
  /** The effective Chat default; null or empty means no model is available. */
  chatModelProfileId?: string | null;
  discoverModels?: boolean;
  searchControls?: boolean;
  onOpenUsageSettings?: () => void;
  /** A connect sheet another surface asked for (a Chat error's "Use an API key"). */
  connectTarget?: ConnectSheetTarget | null;
  onConnectTargetConsumed?: () => void;
};

/** A user-added endpoint shown alongside the built-in providers; its key is entered in the custom sheet. */
const customOption = (provider: CustomModelProvider): ModelProviderOption => ({
  id: provider.id,
  label: provider.name,
  credential_label: "",
  description: provider.base_url,
  api_key: false,
  oauth: null,
  credential_source: provider.credential_source,
  recommended: false,
  group: "advanced",
  console_url: null,
  sign_in_flow: null,
  billing_note: null,
  supports_isolated_inference: false,
  status: provider.status,
  custom: provider,
});

/** A card appears for a working credential, one that needs reconnecting, or a disconnected account something still uses. */
const shownAsCard = (option: ModelProviderOption) =>
  option.credential_source !== "missing"
  || option.status.state === "needs_reconnect"
  || (option.status.state === "disconnected" && stillUsed(option.status));

const modelsForProvider = (
  catalog: ModelCatalog | null,
  providerId: string,
): ConfiguredModel[] =>
  (catalog?.models ?? []).filter((model) => model.provider === providerId);

type BusyOperation = "disconnect" | null;

/** Settings › Models & providers (spec providers §2.3): one card per account, connecting through the shared sheet. */
export function ModelSettingsPanel({
  discoverModels = true, searchControls = false,
  catalog,
  loadError,
  bridge,
  chatModelProfileId,
  connectTarget,
  onConnectTargetConsumed,
  reconnectProvider,
  onReconnectProviderConsumed,
  onLoadModels,
  onUpdateModelVisibility,
  onSetProviderModelsVisibility,
  onDisconnect,
  onRemoveCustomProvider,
  onCatalogChange,
  onOpenUsageSettings,
}: Props) {
  useTranslation("settings");
  const [sheet, setSheet] = useState<ConnectSheetTarget | null>(null);
  const [busy, setBusy] = useState<BusyOperation>(null);
  const [busyProviderId, setBusyProviderId] = useState<string | null>(null);
  const [loadingProviderIds, setLoadingProviderIds] = useState<ReadonlySet<string>>(() => new Set());
  const [modelLoadErrors, setModelLoadErrors] = useState<Record<string, string | null>>({});
  const [visibilityBusyId, setVisibilityBusyId] = useState<string | null>(null);
  const [discoveredProviderIds, setDiscoveredProviderIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingDisconnect, setPendingDisconnect] = useState<ModelProviderOption | null>(null);
  const [moveWorld, setMoveWorld] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const operationRef = useRef(0);
  const operationActiveRef = useRef(false);
  const discoveryGenerationRef = useRef(0);
  const loadingProviderIdsRef = useRef(new Set<string>());

  useEffect(() => () => {
    operationRef.current += 1;
    discoveryGenerationRef.current += 1;
    loadingProviderIdsRef.current.clear();
  }, []);

  useEffect(() => {
    if (!connectTarget) return;
    setSheet(connectTarget);
    onConnectTargetConsumed?.();
  }, [connectTarget, onConnectTargetConsumed]);

  const options = useMemo(() => {
    const builtIn = catalog?.providers ?? [];
    const googleModels = modelsForProvider(catalog, "google-antigravity");
    const extra: ModelProviderOption[] = googleModels.length > 0 && !builtIn.some((option) => option.id === "google-antigravity")
      ? [{
          id: "google-antigravity",
          label: "Google Antigravity",
          credential_label: "",
          description: "",
          api_key: false,
          oauth: null,
          credential_source: "saved",
          supports_isolated_inference: true,
          recommended: false,
          group: "sign_in",
          console_url: null,
          sign_in_flow: null,
          billing_note: null,
          status: {
            state: "connected",
            credential_kind: "plan",
            connected_at_ms: null,
            notice: null,
            last_limit_at_ms: null,
            used_by: { chat_default: false, world_models: 0, schedules: 0 },
          },
        }]
      : [];
    return [...builtIn, ...extra, ...(catalog?.custom_providers ?? []).map(customOption)];
  }, [catalog]);
  useEffect(() => {
    const provider = options.find(option => option.id === reconnectProvider);
    if (!provider) return;
    setSheet(reconnectTarget(provider));
    onReconnectProviderConsumed?.();
  }, [options, reconnectProvider, onReconnectProviderConsumed]);
  const cards = useMemo(() => options.filter(shownAsCard), [options]);
  const weeklyUsage = useUsageSummary(bridge, 7, discoverModels && cards.length > 0);
  const connectedProviders = useMemo(() => cards.filter((option) => option.credential_source !== "missing"), [cards]);
  const hiddenModels = useMemo(() => new Set(catalog?.hidden_model_profile_ids ?? []), [catalog]);
  const chatDefault = chatModelProfileId ? catalog?.models.find((model) => model.id === chatModelProfileId) : undefined;
  const providerMutationBusy = busy !== null;

  const markDiscovered = useCallback((nextProviderId: string) => {
    setDiscoveredProviderIds((current) => {
      if (current.has(nextProviderId)) return current;
      const next = new Set(current);
      next.add(nextProviderId);
      return next;
    });
  }, []);

  const refreshModels = async (nextProviderId: string) => {
    if (operationActiveRef.current || loadingProviderIdsRef.current.size > 0) return;
    const generation = discoveryGenerationRef.current;
    loadingProviderIdsRef.current.add(nextProviderId);
    setLoadingProviderIds(new Set(loadingProviderIdsRef.current));
    setModelLoadErrors((current) => ({ ...current, [nextProviderId]: null }));
    markDiscovered(nextProviderId);
    try {
      await onLoadModels(nextProviderId);
    } catch (cause) {
      if (generation !== discoveryGenerationRef.current) return;
      // Pi and Rust word these failures in English for logs; the card words its own.
      const busy = commandErrorCode(cause) === "conflict";
      setModelLoadErrors((current) => ({ ...current, [nextProviderId]: i18n.t(busy ? "settings:modelSettingsPanel.modelsBusy" : "settings:modelSettingsPanel.couldNotRefreshModels") }));
    } finally {
      if (generation === discoveryGenerationRef.current) {
        loadingProviderIdsRef.current.delete(nextProviderId);
        setLoadingProviderIds(new Set(loadingProviderIdsRef.current));
      }
    }
  };
  const refreshModelsRef = useRef(refreshModels);
  refreshModelsRef.current = refreshModels;

  useEffect(() => {
    // A sign-in or key returns the provider's models itself; loading them alongside it collides.
    if (!discoverModels || !catalog || busy !== null || sheet !== null || loadingProviderIds.size > 0) return;
    const pending = connectedProviders.find((option) => {
      const hasModels = catalog.models.some((model) => model.provider === option.id);
      return !hasModels && !discoveredProviderIds.has(option.id);
    });
    if (!pending) return;
    void refreshModelsRef.current(pending.id);
  }, [busy, catalog, connectedProviders, discoverModels, discoveredProviderIds, loadingProviderIds, sheet]);

  const updateVisibility = async (request: ModelVisibilityUpdateRequest) => {
    if (visibilityBusyId) return;
    setVisibilityBusyId(request.model_profile_id);
    setError(null);
    try {
      await onUpdateModelVisibility(request);
    } catch (cause) {
      setError(errorMessage(cause, i18n.t("settings:modelSettingsPanel.couldNotUpdateModelVisibility")));
    } finally {
      setVisibilityBusyId(null);
    }
  };

  const setProviderVisibility = async (nextProviderId: string, visible: boolean) => {
    if (visibilityBusyId || !catalog) return;
    setVisibilityBusyId(nextProviderId);
    setError(null);
    try {
      if (onSetProviderModelsVisibility) {
        await onSetProviderModelsVisibility({ provider: nextProviderId, visible_in_chat: visible });
        return;
      }
      const models = modelsForProvider(catalog, nextProviderId);
      const remainingHidden = new Set(hiddenModels);
      for (const model of models) {
        const currentlyVisible = !remainingHidden.has(model.id);
        if (currentlyVisible === visible) continue;
        await onUpdateModelVisibility({ model_profile_id: model.id, visible_in_chat: visible });
        if (visible) remainingHidden.delete(model.id);
        else remainingHidden.add(model.id);
      }
    } catch (cause) {
      setError(errorMessage(cause, i18n.t("settings:modelSettingsPanel.couldNotUpdateModelVisibility")));
    } finally {
      setVisibilityBusyId(null);
    }
  };

  const moveChosenWorldModels = async (providerId: string, moved: string[]) => {
    if (!bridge.loupistList || !bridge.knowledgeGraphSettingsGet || !bridge.knowledgeGraphSettingsSet) {
      throw new Error(i18n.t("settings:modelSettingsPanel.migrationUnavailable"));
    }
    const pending = [];
    for (const loupist of await bridge.loupistList()) {
      const view = await bridge.knowledgeGraphSettingsGet({ loupistId: loupist.id });
      if (view.settings.worldModelChoice !== "chosen") continue;
      const pin = view.settings.helperModelProfileId;
      const owner = view.helperProvider ?? catalog?.models.find(model => model.id === pin)?.provider
        ?? (pin?.includes("/") ? pin.split("/")[0] : null);
      if (!owner) throw new Error(i18n.t("settings:modelSettingsPanel.migrationUnknown", { name: loupist.name }));
      if (owner === providerId) pending.push({ loupist, settings: view.settings });
    }
    for (const { loupist, settings } of pending) {
      await bridge.knowledgeGraphSettingsSet({ loupistId: loupist.id, settings: { ...settings, worldModelChoice: "recommended" } });
      moved.push(loupist.name || loupist.id);
    }
  };

  const disconnect = async (option: ModelProviderOption, migrateWorld = false) => {
    const dismissing = option.status.state === "disconnected";
    const removable = dismissing || option.credential_source === "saved" || (option.credential_source === "missing" && option.status.state === "needs_reconnect");
    if (!removable || busy || operationActiveRef.current) return;
    operationActiveRef.current = true;
    const operation = ++operationRef.current;
    const label = providerCardTitle(option);
    // A custom endpoint and a leftover Disconnected card are removed; a working built-in account is disconnected.
    const removal = Boolean(option.custom) || dismissing;
    const moved: string[] = [];
    setBusy("disconnect");
    setBusyProviderId(option.id);
    setError(null);
    setStatus(dismissing ? null : i18n.t(removal ? "settings:modelSettingsPanel.removingLabel" : "settings:modelSettingsPanel.disconnectingLabel", { label }));
    try {
      if (migrateWorld) await moveChosenWorldModels(option.id, moved);
      await (option.custom ? onRemoveCustomProvider(option.id) : onDisconnect(option.id));
      if (operation !== operationRef.current) return;
      setPendingDisconnect(null);
      setStatus(dismissing ? null : i18n.t(removal ? "settings:modelSettingsPanel.labelWasRemoved" : "settings:modelSettingsPanel.labelWasDisconnected", { label }));
    } catch (cause) {
      if (operation !== operationRef.current) return;
      const failure = errorMessage(cause, i18n.t(removal ? "settings:modelSettingsPanel.couldNotRemoveLabel" : "settings:modelSettingsPanel.couldNotDisconnectLabel", { label }));
      setError(moved.length ? i18n.t("settings:modelSettingsPanel.migrationPartial", { names: moved.join(", "), failure }) : failure);
      setStatus(null);
    } finally {
      operationActiveRef.current = false;
      if (operation === operationRef.current) {
        setBusy(null);
        setBusyProviderId(null);
      }
    }
  };

  const openSheet = (target: ConnectSheetTarget) => {
    setStatus(null);
    setError(null);
    setSheet(target);
  };

  return (
    <div className="settings-stack">
      <WorldDefaultCard catalog={catalog} bridge={bridge} onConnect={openSheet} />
      {loadError ? (
        <Alert variant="destructive">
          <KeyRoundIcon />
          <AlertTitle>{i18n.t("settings:modelSettingsPanel.modelsUnavailable")}</AlertTitle>
          <AlertDescription>{loadError}</AlertDescription>
        </Alert>
      ) : null}

      <section aria-labelledby="connected-provider-title" className="grid gap-3">
        <div className="settings-section-heading">
          <div>
            <h2 id="connected-provider-title" className="sr-only">
              {i18n.t("settings:modelSettingsPanel.modelProviders")}</h2>
          </div>
          {cards.length ? (
            // With an account listed, adding another is secondary; a card's own Reconnect or Connect stays the filled one.
            <Button type="button" variant="outline" data-provider-connect disabled={providerMutationBusy} onClick={() => openSheet({ kind: "picker" })}>
              <PlusIcon />{i18n.t("settings:providers.addProvider")}</Button>
          ) : null}
        </div>

        {status ? (
          <Alert>
            <AlertTitle>{i18n.t("settings:modelSettingsPanel.providerUpdated")}</AlertTitle>
            <AlertDescription>{status}</AlertDescription>
          </Alert>
        ) : null}
        {error && !pendingDisconnect ? (
          <Alert variant="destructive">
            <KeyRoundIcon />
            <AlertTitle>{i18n.t("settings:modelSettingsPanel.providerUpdateFailed")}</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}

        {cards.length ? (
          <ul className="provider-card-list" aria-label={i18n.t("settings:modelSettingsPanel.connectedProviders")}>
            {cards.map((option) => (
              <ProviderCard searchControls={searchControls}
                key={option.id}
                option={option}
                canReload
                models={modelsForProvider(catalog, option.id)}
                hiddenModels={hiddenModels}
                chatModel={chatModelProfileId ? (chatDefault?.provider === option.id ? chatDefault : undefined) : null}
                loading={loadingProviderIds.has(option.id)}
                removing={busy === "disconnect" && busyProviderId === option.id}
                loadError={modelLoadErrors[option.id]}
                locked={providerMutationBusy || visibilityBusyId !== null}
                reloadDisabled={loadingProviderIds.size > 0 || providerMutationBusy || visibilityBusyId !== null}
                visibilityBusyId={visibilityBusyId}
                weeklyUsage={weeklyUsage ? weeklyUsage.accounts.find(({ provider }) => provider === option.id)?.totals ?? { requests: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 } : undefined}
                readQuota={bridge.providerQuotaRead}
                onOpenUsageSettings={onOpenUsageSettings}
                onReload={() => void refreshModels(option.id)}
                onConnect={openSheet}
                onOpenUsage={(provider) => { void bridge.providerOpenUsage({ provider }).catch((cause) => setError(errorMessage(cause, i18n.t("settings:modelSettingsPanel.providerUpdateFailed")))); }}
                onRemove={() => {
                  setError(null);
                  setMoveWorld(false);
                  if (option.status.state === "disconnected") void disconnect(option);
                  else setPendingDisconnect(option);
                }}
                onSwitchWorld={() => document.getElementById("world-default-card")?.scrollIntoView({ block: "nearest" })}
                onSetVisibility={(model_profile_id, visible_in_chat) => void updateVisibility({ model_profile_id, visible_in_chat })}
                onSetAllVisible={(visible) => void setProviderVisibility(option.id, visible)}
              />
            ))}
          </ul>
        ) : catalog ? (
          <div className="settings-provider-empty">
            <p className="text-base font-medium">{i18n.t("settings:modelSettingsPanel.bringYourPreferredAI")}</p>
            <p className="mt-1 text-sm text-muted-foreground">
              {i18n.t("settings:modelSettingsPanel.signInWithAnExistingAccountOrAdd")}</p>
            <Button type="button" className="mt-4" data-provider-connect disabled={providerMutationBusy} onClick={() => openSheet({ kind: "picker" })}>
              <PlusIcon />{i18n.t("settings:providers.addProvider")}</Button>
          </div>
        ) : !loadError ? (
          <div className="settings-provider-empty" role="status">
            <LoaderCircleIcon className="mx-auto size-5 animate-spin text-muted-foreground" aria-hidden="true" />
            <p className="mt-3 text-sm text-muted-foreground">{i18n.t("settings:modelSettingsPanel.loadingModelProviders")}</p>
          </div>
        ) : null}
      </section>

      <ConnectSheet
        target={sheet}
        catalog={catalog}
        bridge={bridge}
        onCatalogChange={onCatalogChange}
        onConnected={(provider, label) => {
          markDiscovered(provider);
          setStatus(i18n.t("settings:modelSettingsPanel.providerConnected", { provider: label }));
        }}
        onClose={() => setSheet(null)}
      />

      <Dialog
        open={pendingDisconnect !== null}
        onOpenChange={(open) => {
          if (!open && busy !== "disconnect") setPendingDisconnect(null);
        }}
      >
        <DialogContent showCloseButton={busy !== "disconnect"}>
          <DialogHeader>
            <DialogTitle>
              {pendingDisconnect
                ? i18n.t(pendingDisconnect.custom ? "settings:modelSettingsPanel.customRemoveTitle" : "settings:modelSettingsPanel.disconnectConfirmationTitle", { label: providerCardTitle(pendingDisconnect) })
                : i18n.t("settings:modelSettingsPanel.disconnectProvider")}
            </DialogTitle>
            <DialogDescription>
              {pendingDisconnect
                ? i18n.t(pendingDisconnect.custom ? "settings:modelSettingsPanel.customRemoveBody" : "settings:modelSettingsPanel.savedCredentialsForLabelWillBeRemovedIts", { label: providerCardTitle(pendingDisconnect) })
                : i18n.t("settings:modelSettingsPanel.savedCredentialsWillBeRemoved")}
            </DialogDescription>
          </DialogHeader>
          {pendingDisconnect && pendingDisconnect.status.used_by.world_models > 0 ? <label className="world-default-migrate">
            <input type="checkbox" checked={moveWorld} disabled={busy === "disconnect"} onChange={event => setMoveWorld(event.target.checked)} />
            <span>{i18n.t("settings:modelSettingsPanel.moveWorldToAuto")}</span>
            <small>{i18n.t("settings:modelSettingsPanel.moveWorldToAutoHelp", { formattedCount: formatNumber(pendingDisconnect.status.used_by.world_models) })}</small>
          </label> : null}
          {error ? <Alert variant="destructive"><AlertTitle>{i18n.t("settings:modelSettingsPanel.couldNotDisconnectProvider")}</AlertTitle><AlertDescription>{error}</AlertDescription></Alert> : null}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy === "disconnect"} onClick={() => setPendingDisconnect(null)}>
              {i18n.t("settings:modelSettingsPanel.cancel")}</Button>
            <Button
              type="button"
              variant="destructive"
              disabled={busy === "disconnect" || !pendingDisconnect}
              onClick={() => {
                if (pendingDisconnect) void disconnect(pendingDisconnect, moveWorld);
              }}
            >
              {busy === "disconnect" ? i18n.t("settings:modelSettingsPanel.disconnecting") : i18n.t(pendingDisconnect?.custom ? "settings:modelSettingsPanel.customRemove" : "settings:modelSettingsPanel.disconnect")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
