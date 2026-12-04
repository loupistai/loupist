import { useEffect, useId, useRef } from "react";
import { XIcon } from "lucide-react";
import { useTranslation } from "@/i18n";
import { Button } from "../ui/button";
import { StandingEntries, type StandingBridge } from "./StandingEntries";

type Props = {
  open: boolean;
  loupistId: string;
  bridge: StandingBridge;
  onClose: () => void;
};

/**
 * Saved preferences and Bot memory the user can read, edit and forget without a model call.
 */
export function StandingSheet({ open, loupistId, bridge, onClose }: Props) {
  const { t } = useTranslation("chat");
  const titleId = useId();
  const root = useRef<HTMLElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return undefined;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    root.current?.focus({ preventScroll: true });
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current();
    };
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("keydown", key);
      if (opener && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, [open]);

  if (!open) return null;

  return <>
    <div className="standing-scrim" onClick={onClose} />
    <aside ref={root} className="standing-sheet" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} data-testid="standing-sheet">
      <header className="standing-sheet-top">
        <h2 id={titleId}>{t("standing.label")}</h2>
        <Button type="button" variant="ghost" size="icon-sm" aria-label={t("standing.close")} onClick={onClose}><XIcon aria-hidden="true" /></Button>
      </header>
      <div className="standing-sheet-body">
        <p className="standing-sheet-intro">{t("standing.intro")}</p>
        <StandingEntries key={loupistId} bridge={bridge} loupistId={loupistId} />
      </div>
    </aside>
  </>;
}
