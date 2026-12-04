import { useTranslation } from "@/i18n";

export function SavedPrinciple({ title, statement, undone = false, pending = false, showLabel = true, onUndo, onView, className }: {
  title?: string;
  statement: string;
  undone?: boolean;
  pending?: boolean;
  showLabel?: boolean;
  onUndo?: () => void;
  /** Absent where nothing can open the page: the quote stands without a View control. */
  onView?: () => void;
  className?: string;
}) {
  const { t } = useTranslation("chat");
  return (
    <div className={["saved-principle", className].filter(Boolean).join(" ")} role="status">
      {showLabel ? <p className="saved-principle-label">{t("principles.saved")}</p> : null}
      {!undone && title && title !== statement ? <p className="saved-principle-title" dir="auto">{title}</p> : null}
      <blockquote className="saved-principle-quote" dir="auto">
        <p>{undone ? t("principles.undone") : statement}</p>
      </blockquote>
      <div className="message-actions">
        {!undone && onUndo ? <button type="button" disabled={pending} onClick={onUndo}>{t("principles.undo")}</button> : null}
        {onView ? <button type="button" onClick={onView}>{t("principles.view")}</button> : null}
      </div>
    </div>
  );
}
