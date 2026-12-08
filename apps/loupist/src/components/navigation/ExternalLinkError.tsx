import { useCallback, useRef, useState } from "react";
import { useTranslation } from "@/i18n";

/** Keep the last failed browser address, and which control just opened, beside that control. */
export function useExternalLink(openUrl: (url: string) => void | Promise<void>) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const [openedMark, setOpenedMark] = useState<string | null>(null);
  const attempt = useRef(0);
  const clear = useCallback(() => {
    attempt.current += 1;
    setFailedUrl(null);
    setOpenedMark(null);
  }, []);
  const open = useCallback(async (url: string, mark?: string) => {
    clear();
    const current = attempt.current;
    try {
      await openUrl(url);
      if (attempt.current === current) setOpenedMark(mark ?? url);
    } catch {
      if (attempt.current === current) setFailedUrl(url);
    }
  }, [clear, openUrl]);
  return { open, failedUrl, openedMark, clear };
}

/** Immediate, non-blocking confirmation that the browser accepted the link. */
export function ExternalLinkOpened({ active }: { active: boolean }) {
  const { t } = useTranslation("common");
  return active ? <span className="external-link-opened" role="status">{t("externalLink.opened")}</span> : null;
}

export function ExternalLinkError({ url }: { url: string | null }) {
  const { t } = useTranslation("common");
  return url ? <span className="inline-error external-link-error" role="alert">
    <span>{t("externalLink.couldNotOpen")}</span>
    <span className="external-link-url">{url}</span>
  </span> : null;
}
