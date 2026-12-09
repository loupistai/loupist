import { useState } from "react";
import { LoaderCircleIcon } from "lucide-react";
import { useTranslation } from "@/i18n";
import { ExternalLinkError, ExternalLinkOpened, useExternalLink } from "@/components/navigation/ExternalLinkError";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import type { ClientCheck, OfficialClient } from "@/contracts/generated";

export type ClientActions = {
  runtimeFiles: () => Promise<string[]>;
  checkClient: (client: OfficialClient) => Promise<ClientCheck>;
  openExternalUrl: (url: string) => Promise<void>;
};

const resultLabels = {
  missing: "wizard.clientMissing",
  unsupported_version: "wizard.clientVersionUnsupported",
  verified_offline_protocol: "wizard.clientOfflineProtocol",
  verified_version: "wizard.clientProtocolAvailable",
  failed: "wizard.clientProtocolFailed",
  busy: "wizard.clientCheckBusy",
} as const satisfies Record<ClientCheck, string>;

export function ClientProgress({ children }: { children: string }) {
  return <p className="connect-progress" role="status">
    <LoaderCircleIcon className="connect-spinner animate-spin" aria-hidden="true" />{children}
  </p>;
}

export function OfficialClientCheck({ client, checkClient, disabled, onChecking }: {
  client: OfficialClient;
  checkClient: ClientActions["checkClient"];
  disabled?: boolean;
  onChecking?: (checking: boolean) => void;
}) {
  const { t } = useTranslation("onboarding");
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<ClientCheck | null>(null);
  const check = async () => {
    setChecking(true);
    onChecking?.(true);
    setResult(null);
    try { setResult(await checkClient(client)); }
    catch { setResult("failed"); }
    finally { setChecking(false); onChecking?.(false); }
  };
  return <>
    <div className="connect-actions connect-actions-start">
      <Button type="button" variant="outline" size="sm" disabled={disabled || checking} onClick={() => void check()}>
        {t(client === "agy" ? "wizard.checkGoogleProtocol" : "wizard.checkClaudeProtocol")}
      </Button>
    </div>
    {checking ? <ClientProgress>{t("wizard.checkingClient")}</ClientProgress> : null}
    {result ? <p className="connect-meta" role={result === "failed" ? "alert" : "status"}>{t(resultLabels[result])}</p> : null}
  </>;
}

export function ClaudeClientHelp({ actions, disabled }: { actions: ClientActions; disabled?: boolean }) {
  const { t } = useTranslation("onboarding");
  const browser = useExternalLink(actions.openExternalUrl);
  const terms = "https://code.claude.com/docs/en/legal-and-compliance";
  const [status, setStatus] = useState<"idle" | "checking" | "found" | "missing" | "failed">("idle");
  const [checkingProtocol, setCheckingProtocol] = useState(false);
  const check = async () => {
    setStatus("checking");
    try { setStatus((await actions.runtimeFiles()).includes("claude") ? "found" : "missing"); }
    catch { setStatus("failed"); }
  };
  return <Disclosure className="connect-dev-help" title={t("wizard.claudeSubscriptionTitle")}>
    <p className="connect-meta">{t("wizard.claudeSubscriptionHelp")}</p>
    <div className="connect-link-row">
      <a className="connect-link" href={terms} onClick={event => { event.preventDefault(); void browser.open(event.currentTarget.href); }}>{t("wizard.claudeTerms")}</a>
      <ExternalLinkOpened active={browser.openedMark === terms} />
    </div>
    <ExternalLinkError url={browser.failedUrl} />
    <div className="connect-actions connect-actions-start">
      <Button type="button" variant="outline" size="sm" disabled={disabled || status === "checking" || checkingProtocol} onClick={() => void check()}>{t("wizard.checkClients")}</Button>
    </div>
    {status === "checking" ? <ClientProgress>{t("wizard.checkingClient")}</ClientProgress> : null}
    {status === "failed" ? <p className="connect-meta" role="alert">{t("wizard.clientCheckFailed")}</p> : null}
    {status === "found" || status === "missing" ? <p className="connect-meta" role="status">{t(status === "found" ? "wizard.claudeFileFound" : "wizard.claudeFileMissing")}</p> : null}
    {status === "found" ? <OfficialClientCheck client="claude" checkClient={actions.checkClient} disabled={disabled} onChecking={setCheckingProtocol} /> : null}
  </Disclosure>;
}
