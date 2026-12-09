import { useCallback, useEffect, useRef, useState } from "react";
import { ExternalLinkIcon } from "lucide-react";
import { useTranslation } from "@/i18n";
import { ExternalLinkError, ExternalLinkOpened, useExternalLink } from "@/components/navigation/ExternalLinkError";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import type { ModelCatalog } from "@/types";
import { ClientProgress, OfficialClientCheck, type ClientActions } from "./OfficialClientCheck";
import { ProviderStateLabel, SIGN_IN_LABEL, googleConnectionStatus } from "./ProviderWays";

type GoogleActions = ClientActions & {
  onSignIn: (provider: string) => void;
  disconnectGoogle: () => Promise<void>;
};

export function GoogleAntigravityStep({ catalog, actions, active, onBusy }: {
  catalog: ModelCatalog | null;
  actions: GoogleActions;
  active: boolean;
  onBusy: (busy: boolean) => void;
}) {
  const { t } = useTranslation("onboarding");
  const { t: ts } = useTranslation("settings");
  const browser = useExternalLink(actions.openExternalUrl);
  const installGuide = "https://antigravity.google/docs/install/?tab=cli";
  const accountHelp = "https://antigravity.google/docs/faq/";
  const connection = googleConnectionStatus(catalog);
  const [client, setClient] = useState<"checking" | "detected" | "missing" | "failed">("checking");
  const [checkingProtocol, setCheckingProtocol] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [disconnectFailed, setDisconnectFailed] = useState(false);
  const started = useRef(false);

  const { runtimeFiles } = actions;
  const checkFiles = useCallback(async () => {
    setClient("checking");
    try { setClient((await runtimeFiles()).includes("agy") ? "detected" : "missing"); }
    catch { setClient("failed"); }
  }, [runtimeFiles]);
  useEffect(() => {
    // This step mounts only after selecting the Google row. Check once in StrictMode too.
    if (started.current) return;
    started.current = true;
    void checkFiles();
  }, [checkFiles]);

  const disconnect = async () => {
    setDisconnectFailed(false);
    setDisconnecting(true);
    onBusy(true);
    try { await actions.disconnectGoogle(); }
    catch { setDisconnectFailed(true); }
    finally { setDisconnecting(false); onBusy(false); }
  };

  if (!active) return null;
  return <div className="connect-sheet-section">
    {connection ? <p className="connect-meta" role="status"><ProviderStateLabel status={connection} /></p> : null}
    <p className="connect-meta">{t(connection ? "wizard.googleConnectedScope" : "wizard.googlePersonalInstructions")}</p>

    {client === "checking" ? <ClientProgress>{t("wizard.googleCheckingInstall")}</ClientProgress> : null}
    {client === "missing" ? <div className="connect-field">
      <p className="connect-meta">{t("wizard.googleInstallHelp")}</p>
      <div className="connect-link-row">
        <a className="connect-link" href={installGuide} onClick={event => { event.preventDefault(); void browser.open(event.currentTarget.href); }}>
          {t("wizard.googleInstallLink")} <ExternalLinkIcon aria-hidden="true" />
        </a>
        <ExternalLinkOpened active={browser.openedMark === installGuide} />
      </div>
    </div> : null}
    {client === "failed" ? <p className="connect-note" data-tone="negative" role="alert">{t("wizard.clientCheckFailed")}</p> : null}
    {client === "missing" || client === "failed" ? <div className="connect-actions connect-actions-start">
      <Button type="button" variant="outline" disabled={disconnecting} onClick={() => void checkFiles()}>{t("wizard.googleCheckAgain")}</Button>
    </div> : null}

    {connection || client === "detected" ? <div className="connect-actions connect-actions-start">
      <Button type="button" disabled={disconnecting || checkingProtocol || client !== "detected"} onClick={() => actions.onSignIn("google-antigravity")}>
        {t(connection ? "wizard.googleSwitchAccount" : SIGN_IN_LABEL["google-antigravity"])}
      </Button>
      {connection ? <Button type="button" variant="outline" disabled={disconnecting} onClick={() => void disconnect()}>
        {disconnecting ? t("wizard.googleDisconnecting") : ts("providers.disconnect")}
      </Button> : null}
    </div> : null}
    {disconnectFailed ? <p className="connect-note" data-tone="negative" role="alert">{t("wizard.googleDisconnectFailed")}</p> : null}

    {client === "detected" ? <Disclosure title={t("wizard.googleDiagnostics")}>
      <OfficialClientCheck client="agy" checkClient={actions.checkClient} disabled={disconnecting} onChecking={setCheckingProtocol} />
      <div className="connect-link-row">
        <a className="connect-link" href={accountHelp} onClick={event => { event.preventDefault(); void browser.open(event.currentTarget.href); }}>
          {t("wizard.googleAccountHelp")} <ExternalLinkIcon aria-hidden="true" />
        </a>
        <ExternalLinkOpened active={browser.openedMark === accountHelp} />
      </div>
    </Disclosure> : null}
    <ExternalLinkError url={browser.failedUrl} />
  </div>;
}
