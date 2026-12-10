import { useEffect, useState } from "react";
import { useTranslation } from "@/i18n";
import { Button } from "@/components/ui/button";
import type { GlobalWorldDefaultsSetRequest, GlobalWorldDefaultsView } from "@/contracts/knowledge";
import type { LoupistBridge, ModelCatalog, ModelProviderOption } from "@/types";
import { isMetered, providerCardTitle, reconnectTarget } from "./ProviderCard";
import type { ConnectSheetTarget } from "./ConnectSheet";

type Bridge = Partial<Pick<LoupistBridge, "worldDefaultsGet" | "worldDefaultsSet">>;

const isolatedReady = (option: ModelProviderOption) =>
  option.supports_isolated_inference && option.credential_source !== "missing" && option.status.state === "connected" && !option.status.notice;

const stalled = (option: ModelProviderOption) =>
  option.status.state === "needs_reconnect" || option.status.state === "disconnected" || option.status.notice !== null;

/** Settings › AI models: the app-wide World model and the opt-in fallback order. */
export function WorldDefaultCard({ catalog, bridge, onConnect }: {
  catalog: ModelCatalog | null;
  bridge: Bridge;
  onConnect: (target: ConnectSheetTarget) => void;
}) {
  const { t } = useTranslation("settings");
  const [view, setView] = useState<GlobalWorldDefaultsView | null>(null);
  const [pick, setPick] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!bridge.worldDefaultsGet) return;
    let live = true;
    void bridge.worldDefaultsGet().then(next => { if (live) setView(next); }, () => { if (live) setView(null); });
    return () => { live = false; };
  }, [bridge]);

  if (!bridge.worldDefaultsGet || !bridge.worldDefaultsSet || !view) return null;
  const save = async (patch: GlobalWorldDefaultsSetRequest) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const next = await bridge.worldDefaultsSet!(patch);
      setView(next);
    } catch {
      setError(t("worldDefaults.saveFailed"));
    } finally {
      setBusy(false);
    }
  };
  const modelId = view.modelProfileId ?? view.resolved?.modelProfileId ?? null;
  const model = catalog?.models.find(item => item.id === modelId);
  const provider = catalog?.providers.find(item => item.id === (view.primaryProvider ?? model?.provider));
  const billing = provider?.status.credential_kind === "plan" ? "subscription" : provider && isMetered(provider) ? "metered" : null;
  const missingModel = view.modelProfileId && !model ? t("worldDefaults.missingModel", {
    model: view.modelProfileId, account: provider ? providerCardTitle(provider) : view.primaryProvider ?? view.modelProfileId,
  }) : null;
  const modelName = view.modelProfileId ? (model?.name ?? missingModel) : t("worldDefaults.auto");
  const candidates = (catalog?.providers ?? []).filter(item => item.supports_isolated_inference && item.credential_source !== "missing" && !view.fallbackProviders.includes(item.id));
  const picked = candidates.find(item => item.id === pick);
  const healthy = (catalog?.providers ?? []).filter(item => isolatedReady(item) && item.id !== provider?.id);
  const held = provider && stalled(provider) ? provider : null;
  const preferFallback = (option: ModelProviderOption) => void save({ fallbackProviders: [option.id, ...view.fallbackProviders.filter(id => id !== option.id)] });

  return <section id="world-default-card" className="settings-section world-default-card" aria-labelledby="world-default-title">
    <h2 id="world-default-title">{t("worldDefaults.title")}</h2>
    <p className="world-default-current">{t("worldDefaults.current", { model: modelName })}
      {billing ? <span className="world-default-badge" data-billing={billing}>{t(`worldDefaults.${billing}`)}</span> : null}
    </p>
    {view.fallbackFromLabel ? <p role="status">{t("worldDefaults.usingFallback", { label: view.fallbackFromLabel })}</p> : null}
    <label className="world-default-model">{t("worldDefaults.model")}
      <select aria-label={t("worldDefaults.model")} value={view.modelProfileId ?? ""} disabled={busy} onChange={event => void save({ modelProfileId: event.target.value })}>
        <option value="">{t("worldDefaults.auto")}</option>
        {view.modelProfileId && missingModel ? <option value={view.modelProfileId}>{missingModel}</option> : null}
        {(catalog?.models ?? []).filter(item => catalog?.providers.find(option => option.id === item.provider)?.supports_isolated_inference).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
    </label>
    {held ? <div className="provider-card-row" data-tone="warning" role="status">
      {!view.fallbackFromProvider ? <p>{t("worldDefaults.stalled", { name: providerCardTitle(held) })}</p> : null}
      {held.status.state === "needs_reconnect" || held.status.state === "disconnected" ? <Button type="button" size="sm" disabled={busy} onClick={() => onConnect(reconnectTarget(held))}>{t("providers.reconnect")}</Button> : null}
      {healthy.length ? <p>{t("worldDefaults.appWideFallback")}</p> : null}
      {healthy.map(option => <Button type="button" size="sm" key={option.id} disabled={busy} onClick={() => preferFallback(option)}>{t("worldDefaults.preferFallback", { name: providerCardTitle(option) })} · {t(isMetered(option) ? "worldDefaults.metered" : "worldDefaults.subscription")}</Button>)}
    </div> : null}
    <h3>{t("worldDefaults.fallbackTitle")}</h3>
    <p className="settings-row-description">{t("worldDefaults.fallbackHelp")}</p>
    {view.fallbackProviders.length ? <ol className="world-default-order">{view.fallbackProviders.map(id => {
      const option = catalog?.providers.find(item => item.id === id);
      const name = option ? providerCardTitle(option) : id;
      const metered = option && isMetered(option);
      return <li key={id}><span>{name}{metered ? <span className="world-default-badge" data-billing="metered">{t("worldDefaults.metered")}</span> : null}</span>
        <Button type="button" size="sm" variant="ghost" disabled={busy} aria-label={t("worldDefaults.removeFallback", { name })} onClick={() => void save({ fallbackProviders: view.fallbackProviders.filter(item => item !== id) })}>{t("worldDefaults.remove")}</Button>
      </li>;
    })}</ol> : <p className="settings-row-description">{t("worldDefaults.none")}</p>}
    <div className="world-default-add">
      <label>{t("worldDefaults.addFallback")}
        <select aria-label={t("worldDefaults.addFallback")} value={pick} disabled={busy || !candidates.length} onChange={event => setPick(event.target.value)}>
          <option value="">{t("worldDefaults.chooseAccount")}</option>
          {candidates.map(option => <option key={option.id} value={option.id}>{providerCardTitle(option)}</option>)}
        </select>
      </label>
      <Button type="button" size="sm" disabled={busy || !picked} onClick={() => { setPick(""); void save({ fallbackProviders: [...view.fallbackProviders, pick] }); }}>{t("worldDefaults.add")}</Button>
    </div>
    {picked && isMetered(picked) ? <p role="status">{t("worldDefaults.meteredWarning")}</p> : null}
    {error ? <p role="alert">{error}</p> : null}
  </section>;
}
