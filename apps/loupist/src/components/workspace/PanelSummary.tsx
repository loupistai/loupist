import i18n, { useTranslation } from "@/i18n";
import { SearchIcon, XIcon } from "lucide-react";
import type { ReactNode } from "react";

const t = i18n.getFixedT(null, "chat");

/** A list longer than this gets its filter field. */
export const FILTER_FROM = 8;

/**
 * The first row of every index in the panel: its count, then the actions of that
 * index. An action never gets a row of its own.
 */
export function PanelSummary({ children, actions, busy }: { children: ReactNode; actions?: ReactNode; busy?: ReactNode }) {
  return <div className="panel-summary">
    <p className="panel-summary-count" role="status">{children}{busy ? <span className="panel-summary-busy">{busy}</span> : null}</p>
    {actions ? <div className="panel-summary-actions">{actions}</div> : null}
  </div>;
}

/** The summary row and the filter stay at the top of their list while its rows scroll under them. */
export function PanelIndexHead({ children }: { children: ReactNode }) {
  return <div className="panel-index-head">{children}</div>;
}

/** Narrows one index by the words in its rows. Escape clears it before it reaches the panel. */
export function PanelFilter({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  useTranslation("chat");
  return <div className="panel-filter">
    <SearchIcon aria-hidden="true" />
    <input type="search" aria-label={label} placeholder={label} value={value} onChange={(event) => onChange(event.target.value)}
      onKeyDown={(event) => { if (event.key === "Escape" && value) { event.preventDefault(); event.stopPropagation(); onChange(""); } }} />
    {value ? <button type="button" aria-label={t("sidePanel.filter.clear")} title={t("sidePanel.filter.clear")} onClick={() => onChange("")}><XIcon aria-hidden="true" /></button> : null}
  </div>;
}
