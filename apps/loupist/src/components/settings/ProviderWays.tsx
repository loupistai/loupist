import { useId, type MouseEventHandler, type ReactNode } from "react";
import { ChevronRightIcon } from "lucide-react";
import { useTranslation } from "@/i18n";
import { formatNumber } from "@/i18n/format";
import { Disclosure } from "@/components/ui/disclosure";
import { FEATURED_KEY_ROWS, SIGN_IN_PROVIDERS, isUpstageEndpoint } from "@/chat/providerManifest";
import { providerKeyName } from "@/chat/providerNames";
import type { ModelCatalog, ModelProviderOption, ProviderStatusView } from "@/types";
import { ClaudeClientHelp, type ClientActions } from "./OfficialClientCheck";
import "@/styles/connect.css";

/*
 * The manifest orders the Pi sign-ins and featured API keys. Google Antigravity
 * uses its own host-managed client, and Upstage Solar is a preset endpoint.
 */
export const SIGN_IN_LABEL = { openai: "wizard.chatgpt", xai: "wizard.supergrok", "google-antigravity": "wizard.googleAntigravity" } as const;
const SIGN_IN_LABELS: Partial<Record<string, (typeof SIGN_IN_LABEL)[keyof typeof SIGN_IN_LABEL]>> = SIGN_IN_LABEL;
export const signInLabelKey = (provider: string) => SIGN_IN_LABELS[provider] ?? null;
const SIGN_IN_NOTE: Partial<Record<string, "wizard.chatgptNote">> = { openai: "wizard.chatgptNote" };
const KEY_NOTE: Partial<Record<string, "wizard.upstageNote" | "wizard.openrouterNote">> = { upstage: "wizard.upstageNote", openrouter: "wizard.openrouterNote" };

type SignInActions = {
  onGoogle: () => void;
  onSignIn: (provider: string) => void;
};

type ProviderWaysActions = ClientActions & {
  onKey: (provider: string) => void;
  onUpstage: () => void;
  onLocal: () => void;
  onCustom: () => void;
};

export function googleConnectionStatus(catalog: ModelCatalog | null): Pick<ProviderStatusView, "state"> | null {
  if (!catalog?.models.some(model => model.provider === "google-antigravity")) return null;
  return catalog.providers.find(option => option.id === "google-antigravity")?.status
    ?? { state: "connected" };
}

const connectedStatus = (option: ModelProviderOption | undefined): ProviderStatusView | null =>
  option && (option.credential_source !== "missing" || option.status.state === "needs_reconnect") ? option.status : null;

/** Text plus an 8 px dot, never color alone; the dot is decorative for screen readers. */
export function ProviderStateLabel({ status }: { status: Pick<ProviderStatusView, "state"> }) {
  const { t } = useTranslation("settings");
  const key = status.state === "needs_reconnect" ? "providers.needsReconnect" : status.state === "disconnected" ? "providers.disconnected" : "providers.connected";
  return <span className="connect-state" data-state={status.state}><span className="connect-state-dot" aria-hidden="true" />{t(key)}</span>;
}

function Row({ id, label, note, trailing, disabled, onClick }: { id: string; label: ReactNode; note?: ReactNode; trailing?: ReactNode; disabled?: boolean; onClick: MouseEventHandler<HTMLButtonElement> }) {
  return <button type="button" className="connect-row" data-connect-row={id} disabled={disabled} onClick={onClick}>
    <span className="connect-row-copy"><span className="connect-row-label">{label}</span>{note ? <span className="connect-row-note">{note}</span> : null}</span>
    {trailing}
    <ChevronRightIcon className="connect-row-chevron" aria-hidden="true" />
  </button>;
}

function GroupLabel({ children }: { children: ReactNode }) {
  return <p className="connect-group-label">{children}</p>;
}

/** The same sign-in choices and order in onboarding and Settings. */
export function ProviderSignInWays({ catalog, disabled, actions }: {
  catalog: ModelCatalog | null;
  disabled?: boolean;
  actions: SignInActions;
}) {
  const { t } = useTranslation("onboarding");
  const { t: ts } = useTranslation("settings");
  const heading = useId();
  const googleStatus = googleConnectionStatus(catalog);
  return <div className="connect-sign-in" role="group" aria-labelledby={heading}>
    <p className="connect-group-label" id={heading}>{t("wizard.groupSignIn")}</p>
    {SIGN_IN_PROVIDERS.map(id => {
      const option = catalog?.providers.find(provider => provider.id === id);
      if (catalog && !option?.sign_in_flow) return null;
      const label = SIGN_IN_LABELS[id];
      const note = SIGN_IN_NOTE[id];
      const status = connectedStatus(option);
      return <Row key={id} id={`sign-in-${id}`} label={label ? t(label) : option?.oauth?.label ?? id} note={note ? t(note) : undefined}
        trailing={status?.credential_kind === "plan" ? <ProviderStateLabel status={status} />
          : !status && option?.recommended ? <span className="connect-recommended">{ts("providers.connectedRecommended")}</span> : null}
        disabled={disabled} onClick={() => actions.onSignIn(id)} />;
    })}
    <Row id="sign-in-google-antigravity" label={t(SIGN_IN_LABEL["google-antigravity"])} note={t("wizard.googleAntigravityNote")}
      trailing={googleStatus ? <ProviderStateLabel status={googleStatus} /> : undefined} disabled={disabled} onClick={event => {
        // WKWebView can leave focus on the previous control after a pointer click.
        event.currentTarget.focus();
        actions.onGoogle();
      }} />
  </div>;
}

/** Keys, local models and custom endpoints in onboarding and Settings. */
export function ProviderWays({ catalog, includeMore, disabled, actions, children }: {
  catalog: ModelCatalog | null;
  includeMore: boolean;
  disabled?: boolean;
  actions: ProviderWaysActions;
  children?: ReactNode;
}) {
  const { t } = useTranslation("onboarding");
  const { t: ts } = useTranslation("settings");
  const providers = catalog?.providers ?? [];
  const find = (id: string) => providers.find(option => option.id === id);
  const keyStatus = (option: ModelProviderOption | undefined) => {
    const status = connectedStatus(option);
    return status && status.credential_kind !== "plan" ? <ProviderStateLabel status={status} /> : null;
  };
  const keys = FEATURED_KEY_ROWS.filter(id => id === "upstage" || find(id)?.api_key);
  const upstage = (catalog?.custom_providers ?? []).find(item => isUpstageEndpoint(item.base_url));
  const more = includeMore ? providers.filter(option => option.group === "more" && option.api_key && !FEATURED_KEY_ROWS.includes(option.id)) : [];
  return <div className="connect-ways">
    {children}
    <GroupLabel>{t("wizard.groupKeys")}</GroupLabel>
    {keys.map(id => { const note = KEY_NOTE[id]; return <Row key={id} id={`key-${id}`} label={providerKeyName(id, find(id)?.label ?? id)} note={note ? t(note) : undefined}
      trailing={id === "upstage" ? (upstage?.status ? <ProviderStateLabel status={upstage.status} /> : null) : keyStatus(find(id))}
      disabled={disabled} onClick={() => (id === "upstage" ? actions.onUpstage() : actions.onKey(id))} />; })}
    <GroupLabel>{t("wizard.groupMac")}</GroupLabel>
    <Row id="local" label={t("wizard.local")} note={t("wizard.localNote")} disabled={disabled} onClick={actions.onLocal} />
    <GroupLabel>{t("wizard.groupAdvanced")}</GroupLabel>
    <Row id="custom" label={t("wizard.custom")} disabled={disabled} onClick={actions.onCustom} />
    {more.length ? <Disclosure className="connect-more" title={ts("providers.more", { formattedCount: formatNumber(more.length) })}>
      {more.map(option => <Row key={option.id} id={`key-${option.id}`} label={option.label} trailing={keyStatus(option)} disabled={disabled} onClick={() => actions.onKey(option.id)} />)}
    </Disclosure> : null}
    {import.meta.env.DEV ? <ClaudeClientHelp actions={actions} disabled={disabled} /> : null}
  </div>;
}
