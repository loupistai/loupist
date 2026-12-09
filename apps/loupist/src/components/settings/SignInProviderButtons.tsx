import { Fragment } from "react";
import { useTranslation } from "@/i18n";
import { Button } from "@/components/ui/button";
import { SIGN_IN_PROVIDERS } from "@/chat/providerManifest";
import { providerShortName } from "@/chat/providerNames";
import type { ModelCatalog } from "@/types";
import { signInLabelKey } from "./ProviderWays";

/** Up-front sign-in buttons. The plan note belongs only to ChatGPT, not every sign-in. */
export function SignInProviderButtons({ catalog, disabled, onSignIn }: {
  catalog: ModelCatalog | null;
  disabled?: boolean;
  onSignIn: (provider: string) => void;
}) {
  const { t } = useTranslation("onboarding");
  const shown = SIGN_IN_PROVIDERS.filter(id => {
    const option = catalog?.providers.find(item => item.id === id);
    return !option || Boolean(option.sign_in_flow);
  });
  return <div className="connect-primary-block">
    {shown.map((provider, index) => {
      const key = signInLabelKey(provider);
      return <Fragment key={provider}>
        <Button type="button" className="onboarding-primary" variant={index === 0 ? undefined : "outline"} data-onboarding-connect={provider} disabled={disabled} onClick={() => onSignIn(provider)}>
          {key ? t(key) : providerShortName(provider) ?? provider}
        </Button>
        {provider === "openai" ? <p className="connect-meta onboarding-connect-note">{t("wizard.planNote")}</p> : null}
      </Fragment>;
    })}
  </div>;
}
