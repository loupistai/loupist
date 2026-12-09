import { useEffect, useId, useState } from "react";
import { LoaderCircleIcon } from "lucide-react";
import { useTranslation } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { providerKeyName, providerShortName } from "@/chat/providerNames";
import type { ProviderConnectFailure } from "@/types";
import type { SignInController } from "./signIn";
import "@/styles/connect.css";

/** Copy for a typed connect failure; `warning` rows are recoverable by the user (spec providers §2.1). */
type FailureKey = "wizard.declined" | "wizard.chatgptRejected" | "wizard.connectError" | "wizard.notEligible" | "wizard.portBusy" | "wizard.timedOut" | "wizard.offline" | "wizard.clientUnsupported";
export function signInFailureCopy(provider: string, reason: ProviderConnectFailure | null): { key: FailureKey; warning: boolean } {
  switch (reason) {
    case "chatgpt_connection_rejected": return { key: "wizard.chatgptRejected", warning: true };
    case "plan_permission_declined": return { key: "wizard.declined", warning: true };
    case "denied": return provider === "openai" ? { key: "wizard.declined", warning: true } : { key: "wizard.connectError", warning: false };
    case "plan_not_eligible": return { key: "wizard.notEligible", warning: true };
    case "port_in_use": return { key: "wizard.portBusy", warning: true };
    case "timed_out": return { key: "wizard.timedOut", warning: true };
    case "offline": return { key: "wizard.offline", warning: false };
    case "unsupported_client": return { key: "wizard.clientUnsupported", warning: false };
    default: return { key: "wizard.connectError", warning: false };
  }
}

/**
 * The waiting card, device code card and error row of one sign-in. The owner
 * renders the start button; this replaces it while the flow runs.
 */
export function SignInFlow({ flow, onUseApiKey }: { flow: SignInController; onUseApiKey?: () => void }) {
  const { state } = flow;
  if (state.phase === "waiting" && state.device) {
    return <DeviceCard flow={flow} provider={state.provider} code={state.device.userCode} verificationUri={state.device.verificationUri} opened={state.opened} />;
  }
  if (state.phase === "waiting") return <WaitingCard flow={flow} />;
  if (state.phase === "error") return <SignInError flow={flow} onUseApiKey={onUseApiKey} />;
  return null;
}

function WaitingCard({ flow }: { flow: SignInController }) {
  const { t } = useTranslation("onboarding");
  const id = useId();
  const state = flow.state.phase === "waiting" ? flow.state : null;
  const [pasteOpen, setPasteOpen] = useState(false);
  const [value, setValue] = useState("");
  const [pasteError, setPasteError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [copied, setCopied] = useState(false);
  const [reopenFailed, setReopenFailed] = useState(false);
  useEffect(() => { setReopenFailed(false); setCopied(false); }, [state?.provider]);
  if (!state) return null;
  const google = state.provider === "google-antigravity";
  const name = google ? "Google Antigravity" : providerShortName(state.provider) ?? state.provider;
  const submit = async () => {
    if (!value.trim() || submitting) return;
    setSubmitting(true); setPasteError(null);
    const outcome = await flow.submitCode(value);
    setSubmitting(false);
    if (outcome === "ok") setValue("");
    if (outcome === "invalid") setPasteError(t(google ? "wizard.googleInvalidCode" : "wizard.pasteInvalid"));
    else if (outcome === "failed") setPasteError(t("wizard.connectError"));
  };
  const copyLink = async () => {
    if (!state.url) return;
    try { await navigator.clipboard.writeText(state.url); setCopied(true); } catch { setCopied(false); }
  };
  const handleOpenAgain = async () => {
    setReopenFailed(false);
    const opened = await flow.openAgain();
    if (!opened) setReopenFailed(true);
  };
  // Only the status line is announced; the actions and the paste form are not live.
  return <div className="signin-card" data-signin="waiting">
    <p className="signin-title" role="status" aria-live="polite"><LoaderCircleIcon className="signin-spinner animate-spin" aria-hidden="true" />{t("wizard.waitingTitle", { provider: name })}</p>
    <p className="signin-body">{t(state.provider === "openai" ? "wizard.waitingBody" : "wizard.waitingBodyOther")}</p>
    <div className="signin-actions">
      <Button type="button" variant="outline" onClick={() => void handleOpenAgain()}>{t("wizard.openAgain")}</Button>
      {(!state.opened || reopenFailed) && state.url ? <Button type="button" variant="outline" data-copy-link onClick={() => void copyLink()}>{t("wizard.copyLink")}</Button> : null}
      <Button type="button" variant="ghost" data-signin-cancel onClick={() => void flow.cancel()}>{t("wizard.cancel")}</Button>
    </div>
    {reopenFailed ? <p className="signin-paste-error" role="alert">{t(state.url ? "wizard.openBrowserFailed" : "wizard.connectError")}</p> : null}
    <span className="sr-only" aria-live="polite">{copied ? t("wizard.linkCopied") : ""}</span>
    {!google && state.pasteAvailable && state.manual && !pasteOpen ? <button type="button" className="signin-link" data-paste-toggle onClick={() => setPasteOpen(true)}>{t("wizard.pasteToggle")}</button> : null}
    {state.manual && (google || (state.pasteAvailable && pasteOpen)) ? <form className="signin-paste" onSubmit={event => { event.preventDefault(); void submit(); }}>
      <Label htmlFor={`${id}-paste`}>{t(google ? "wizard.googlePasteCode" : "wizard.pasteLabel")}</Label>
      <div className="signin-paste-row">
        <Input id={`${id}-paste`} type={google ? "password" : "text"} autoFocus value={value} maxLength={2048} autoComplete="off" spellCheck={false} aria-invalid={pasteError ? true : undefined} aria-describedby={pasteError ? `${id}-paste-error` : undefined} onChange={event => { setValue(event.target.value); setPasteError(null); }} />
        <Button type="submit" disabled={!value.trim() || submitting}>{t("wizard.continue")}</Button>
      </div>
      {pasteError ? <p id={`${id}-paste-error`} className="signin-paste-error" role="alert">{pasteError}</p> : null}
    </form> : null}
  </div>;
}

function DeviceCard({ flow, provider, code, verificationUri, opened }: { flow: SignInController; provider: string; code: string; verificationUri: string; opened: boolean }) {
  const { t } = useTranslation("onboarding");
  const [copied, setCopied] = useState<"code" | "link" | null>(null);
  const [reopenFailed, setReopenFailed] = useState(false);
  useEffect(() => { setCopied(null); setReopenFailed(false); }, [code]);
  const copyCode = async () => {
    try { await navigator.clipboard.writeText(code); setCopied("code"); } catch { setCopied(null); }
  };
  const copyLink = async () => {
    if (!verificationUri) return;
    try { await navigator.clipboard.writeText(verificationUri); setCopied("link"); } catch { setCopied(null); }
  };
  const handleOpenAgain = async () => {
    setReopenFailed(false);
    const ok = await flow.openAgain();
    if (!ok) setReopenFailed(true);
  };
  return <div className="signin-card" data-signin="device">
    <p className="signin-title" role="status" aria-live="polite"><LoaderCircleIcon className="signin-spinner animate-spin" aria-hidden="true" />{t("wizard.deviceCodeTitle", { provider: providerKeyName(provider, provider) })}</p>
    {/* An output is a status: its label, spelled character by character, is announced. */}
    <output className="signin-device-code gg-num" aria-label={code.split("").join(" ")}>{code}</output>
    <div className="signin-actions">
      <Button type="button" variant="outline" data-copy-code onClick={() => void copyCode()}>{t("wizard.copyCode")}</Button>
      {(!opened || reopenFailed) && verificationUri ? <Button type="button" variant="outline" data-copy-link onClick={() => void copyLink()}>{t("wizard.copyLink")}</Button> : null}
      <Button type="button" variant="ghost" onClick={() => void handleOpenAgain()}>{t("wizard.openPageAgain")}</Button>
      <Button type="button" variant="ghost" data-signin-cancel onClick={() => void flow.cancel()}>{t("wizard.cancel")}</Button>
    </div>
    {reopenFailed ? <p className="signin-paste-error" role="alert">{t(verificationUri ? "wizard.openBrowserFailed" : "wizard.connectError")}</p> : null}
    <span className="sr-only" aria-live="polite">{copied === "code" ? t("wizard.codeCopied") : copied === "link" ? t("wizard.linkCopied") : ""}</span>
  </div>;
}

function SignInError({ flow, onUseApiKey }: { flow: SignInController; onUseApiKey?: () => void }) {
  const { t } = useTranslation("onboarding");
  if (flow.state.phase !== "error") return null;
  const { provider, reason, message } = flow.state;
  const copy = signInFailureCopy(provider, reason);
  const text = reason || !message ? t(copy.key) : message;
  return <div className="signin-error" role="alert" data-tone={copy.warning ? "warning" : "negative"} data-reason={reason ?? "other"}>
    <p>{text}</p>
    <div className="signin-error-actions">
      {provider === "openai" && (reason === "plan_not_eligible" || reason === "plan_permission_declined" || reason === "denied" || reason === "chatgpt_connection_rejected") && onUseApiKey ? <Button type="button" size="sm" variant="outline" onClick={onUseApiKey}>{t("wizard.useApiKey")}</Button> : null}
      <Button type="button" size="sm" variant="outline" onClick={() => void flow.start(provider)}>{t("wizard.retry")}</Button>
    </div>
  </div>;
}
