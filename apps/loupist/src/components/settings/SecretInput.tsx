import { useState, type ComponentProps } from "react";
import { useTranslation } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

/** A secret field with Show / Hide beside the value, so a long label never covers it. */
export function SecretInput(props: Omit<ComponentProps<typeof Input>, "type">) {
  const { t } = useTranslation("settings");
  const [shown, setShown] = useState(false);
  return <div className="connect-secret">
    <Input {...props} type={shown ? "text" : "password"} />
    <Button type="button" variant="ghost" size="sm" className="connect-secret-toggle" aria-pressed={shown} disabled={props.disabled} onClick={() => setShown(value => !value)}>{t(shown ? "providers.hideKey" : "providers.showKey")}</Button>
  </div>;
}
