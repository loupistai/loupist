import { useCallback, useEffect, useState } from "react";
import { CheckCircleIcon } from "lucide-react";
import { useTranslation } from "@/i18n";
import { Disclosure } from "@/components/ui/disclosure";
import { ConnectSheet, connectedName, type ConnectSheetTarget } from "@/components/settings/ConnectSheet";
import { ProviderSignInWays, ProviderWays } from "@/components/settings/ProviderWays";
import { SignInFlow } from "@/components/settings/SignInFlow";
import { useSignIn } from "@/components/settings/signIn";
import { revealFocused } from "@/lib/revealFocused";
import type { LoupistBridge, ModelCatalog } from "@/types";
import "@/styles/connect.css";

/** Onboarding runs browser and device sign-in in place and opens the shared sheet for the other flows. */
export function ConnectStep({ bridge, catalog, onCatalogChange, connected, onConnected, onWaitingChange }: {
  bridge: LoupistBridge;
  catalog: ModelCatalog | null;
  onCatalogChange: (catalog: ModelCatalog) => void;
  /** The connected provider's name while the step holds before moving on. */
  connected: string | null;
  onConnected: (label: string) => void;
  onWaitingChange: (waiting: boolean) => void;
}) {
  const { t } = useTranslation("onboarding");
  const [otherOpen, setOtherOpen] = useState(false);
  const [sheet, setSheet] = useState<ConnectSheetTarget | null>(null);
  const accept = useCallback((provider: string, next: ModelCatalog) => {
    onCatalogChange(next);
    onConnected(connectedName(next, provider));
  }, [onCatalogChange, onConnected]);
  const flow = useSignIn(bridge, accept);
  useEffect(() => { onWaitingChange(flow.busy); }, [flow.busy, onWaitingChange]);
  // Escape cancels a waiting sign-in, the same as Cancel; an open sheet handles its own Escape.
  useEffect(() => {
    if (!flow.busy || sheet) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); void flow.cancel(); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [flow, sheet]);
  const signIn = (provider: string) => void flow.start(provider);
  const openGoogle = () => setSheet({ kind: "google-antigravity" });
  const locked = flow.busy || Boolean(connected);
  return <>
    <h1 tabIndex={-1}>{t("wizard.connectTitle")}</h1>
    <p>{t("wizard.connectBody")}</p>
    {connected ? <div className="onboarding-success" role="status"><CheckCircleIcon aria-hidden="true" />{t("wizard.connected", { provider: connected })}</div>
      : flow.state.phase === "waiting" ? <SignInFlow flow={flow} />
        : <ProviderSignInWays catalog={catalog} disabled={locked} actions={{ onSignIn: signIn, onGoogle: openGoogle }} />}
    {flow.state.phase === "error" ? <SignInFlow flow={flow} onUseApiKey={() => {
      flow.dismiss();
      const provider = flow.state.phase === "error" ? flow.state.provider : "openai";
      const option = catalog?.providers.find(item => item.id === provider);
      if (option && !option.api_key) return;
      setSheet({ kind: "provider", provider, method: "api_key" });
    }} /> : null}
    <Disclosure className="onboarding-other" title={t("wizard.other")} open={otherOpen || Boolean(sheet)} onOpenChange={setOtherOpen} onFocus={revealFocused} bodyTabIndex={0}>
      <ProviderWays catalog={catalog} includeMore={false} disabled={locked} actions={{
        runtimeFiles: () => bridge.providerRuntimeFiles(),
        checkClient: client => bridge.providerCheckClient({ client }),
        openExternalUrl: url => bridge.openExternalUrl(url),
        onKey: provider => setSheet({ kind: "provider", provider, method: "api_key" }),
        onUpstage: () => setSheet({ kind: "upstage" }),
        onLocal: () => setSheet({ kind: "local" }),
        onCustom: () => setSheet({ kind: "custom" }),
      }} />
    </Disclosure>
    <ConnectSheet target={sheet} catalog={catalog} bridge={bridge} onCatalogChange={onCatalogChange}
      onConnected={(_provider, label) => onConnected(label)} onClose={() => setSheet(null)} />
  </>;
}
