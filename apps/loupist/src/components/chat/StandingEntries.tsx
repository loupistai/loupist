import { useEffect, useState } from "react";
import { useTranslation } from "@/i18n";
import { formatDate } from "@/i18n/format";
import { errorMessage } from "../../lib/errors";
import type { BotMemoryListEntry, BotMemoryPrinciple } from "../../contracts/generated";
import type { LoupistBridge } from "../../types";
import { Button } from "../ui/button";
import "@/styles/standing-sheet.css";

const KINDS = {
  preference: "standing.kinds.preference",
  decision: "standing.kinds.decision",
  open: "standing.kinds.open",
  context: "standing.kinds.context",
} as const;

export type StandingBridge = Pick<LoupistBridge, "botMemoryList" | "botMemoryForget" | "botMemoryUpdate">;

export function StandingEntries({ bridge, loupistId, onlyPreferences = false, empty }: {
  bridge: StandingBridge;
  loupistId: string;
  onlyPreferences?: boolean;
  empty?: string;
}) {
  const { t } = useTranslation("chat");
  const [entries, setEntries] = useState<BotMemoryListEntry[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [remainingPrinciples, setRemainingPrinciples] = useState<BotMemoryPrinciple[]>([]);

  useEffect(() => {
    let current = true;
    void bridge.botMemoryList({ loupistId }).then(
      list => { if (current) { setEntries(list); setLoadError(false); } },
      () => { if (current) setLoadError(true); },
    );
    return () => { current = false; };
  }, [bridge, loupistId]);

  const save = (id: string, text: string) => {
    setBusy(id);
    setActionError(null);
    setRemainingPrinciples([]);
    void bridge.botMemoryUpdate({ loupistId, id, text }).then(
      list => { setEntries(list); setEditing(null); setBusy(null); },
      cause => { setActionError(errorMessage(cause, t("standing.saveError"))); setBusy(null); },
    );
  };
  const forget = (id: string) => {
    setBusy(id);
    setActionError(null);
    setRemainingPrinciples([]);
    void bridge.botMemoryForget({ loupistId, id }).then(
      result => {
        setEntries(result.entries);
        setRemainingPrinciples(result.principles);
        setEditing(current => current?.id === id ? null : current);
        setBusy(null);
      },
      cause => { setActionError(errorMessage(cause, t("standing.saveError"))); setBusy(null); },
    );
  };

  const shown = onlyPreferences ? entries?.filter(entry => entry.kind === "preference") : entries;
  return <>
    {remainingPrinciples.length > 0 ? <p className="standing-sheet-status" role="status">{t("standing.principlesRemain", {
      titles: remainingPrinciples.map(item => item.title).join(", "),
    })}</p> : null}
    {loadError ? <p className="standing-error" role="alert">{t("standing.loadError")}</p> : null}
    {actionError ? <p className="standing-error" role="alert">{actionError}</p> : null}
    {entries === null && !loadError ? <p className="standing-sheet-status" role="status">{t("standing.loading")}</p> : null}
    {shown?.length === 0 ? <p className="standing-sheet-status" role="status">{empty ?? t("standing.empty")}</p> : null}
    {shown && shown.length > 0 ? <ul className="standing-list">{shown.map(entry => {
      const editingThis = editing?.id === entry.id;
      const waiting = busy !== null;
      return <li key={entry.id} className="standing-entry">
        {onlyPreferences ? null : <span className="standing-entry-kind">{t(KINDS[entry.kind])}</span>}
        {editingThis ? <textarea aria-label={t("standing.editText")} maxLength={300} value={editing.text}
          onChange={event => setEditing({ id: entry.id, text: event.target.value })} /> : <p dir="auto">{entry.text}</p>}
        <p className="standing-entry-meta">
          <time dateTime={new Date(entry.sinceMs).toISOString()}>{formatDate(entry.sinceMs)}</time>
          {entry.updatedMs !== entry.sinceMs ? <span> · {t("standing.updated", { date: formatDate(entry.updatedMs) })}</span> : null}
        </p>
        <div className="standing-entry-actions">
          {editingThis ? <>
            <Button type="button" size="sm" disabled={waiting || editing.text.trim() === "" || editing.text.trim() === entry.text}
              onClick={() => save(entry.id, editing.text)}>{busy === entry.id ? t("standing.saving") : t("standing.save")}</Button>
            <Button type="button" size="sm" variant="ghost" disabled={waiting} onClick={() => setEditing(null)}>{t("standing.cancel")}</Button>
          </> : <>
            <Button type="button" size="sm" variant="ghost" disabled={waiting} onClick={() => { setEditing({ id: entry.id, text: entry.text }); setActionError(null); }}>{t("standing.edit")}</Button>
            <Button type="button" size="sm" variant="ghost" disabled={waiting} onClick={() => forget(entry.id)}>{t("standing.forget")}</Button>
          </>}
        </div>
      </li>;
    })}</ul> : null}
  </>;
}
