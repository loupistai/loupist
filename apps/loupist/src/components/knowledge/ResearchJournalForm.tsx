import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { focusForKeyboard } from "../../lib/inputModality";
import { commandErrorCode } from "../../lib/errors";
import type { LoupistBridge, JournalCheck, JournalRecord } from "../../types";
import { useTranslation } from "../../i18n";
import { AppDateField } from "../ui/app-date-field";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SelectField, SelectItem } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { ResearchJournalCheck } from "./ResearchJournal";

export function ResearchJournalForm({ bridge, loupistId, entry, checkOpen = false, onReloaded, onSaved, onCancel }: {
  bridge: LoupistBridge; loupistId: string; entry?: JournalRecord; checkOpen?: boolean;
  onReloaded?: (entry: JournalRecord) => void;
  onSaved: (entry: JournalRecord) => void; onCancel: () => void;
}) {
  const { t } = useTranslation("knowledge");
  const id = useId();
  const [judgment, setJudgment] = useState(entry?.judgment ?? "");
  const [reasoning, setReasoning] = useState(entry?.reasoning ?? "");
  const [hasCheck, setHasCheck] = useState(Boolean(entry?.check) || checkOpen);
  const [claim, setClaim] = useState(entry?.check?.claim ?? "");
  const [metric, setMetric] = useState(entry?.check?.metric ?? "");
  const [direction, setDirection] = useState<JournalCheck["direction"]>(entry?.check?.direction ?? "above");
  const [threshold, setThreshold] = useState(entry?.check ? String(entry.check.threshold) : "");
  const [unit, setUnit] = useState(entry?.check?.unit ?? "");
  const [byDate, setByDate] = useState(entry?.check?.byDate ?? "");
  const [confidence, setConfidence] = useState(entry?.check?.confidence === undefined ? "" : String(entry.check.confidence));
  const [busy, setBusy] = useState(false);
  // A reader refresh cannot advance the revision that this draft was based on.
  const [basis, setBasis] = useState(entry);
  const [editState, setEditState] = useState<"original" | "stale" | "reloadFailed" | "reloaded">("original");
  const [error, setError] = useState<"invalid" | "saveFailed" | null>(null);
  const needsReload = editState === "stale" || editState === "reloadFailed";
  // Adding a check replaces its button with the fields, and removing it does the reverse: focus follows.
  const checkFocus = useRef<"fields" | "toggle" | null>(null);
  const claimRef = useRef<HTMLInputElement>(null);
  const checkToggleRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const target = checkFocus.current;
    checkFocus.current = null;
    if (target === "fields") claimRef.current?.focus();
    else if (target === "toggle") focusForKeyboard(checkToggleRef.current);
  }, [hasCheck]);
  const frozen = Boolean(basis?.outcome);
  const reviewedEntry = editState === "reloaded" && basis?.outcome ? basis : null;
  // A line on an asset page may stand without a date.
  const undatedLine = basis?.thesis?.role === "line";
  async function reload() {
    if (!basis || busy) return;
    setBusy(true);
    try {
      const latest = await bridge.knowledgeJournalRead({ loupistId, journalId: basis.journalId });
      if (latest.loupistId !== loupistId || latest.journalId !== basis.journalId || latest.updatedAtMs <= basis.updatedAtMs) {
        setEditState("reloadFailed");
        return;
      }
      setBasis(latest);
      setEditState("reloaded");
      onReloaded?.(latest);
    } catch { setEditState("reloadFailed"); }
    finally { setBusy(false); }
  }
  async function submit(event: FormEvent) {
    event.preventDefault(); if (busy || needsReload) return;
    setBusy(true); setError(null);
    const check: JournalCheck | null = hasCheck ? { claim, metric, direction, threshold: Number(threshold), ...(byDate ? { byDate } : {}), ...(unit ? { unit } : {}), ...(confidence ? { confidence: Number(confidence) } : {}) } : null;
    try {
      const input = { loupistId, judgment, reasoning, check: frozen ? basis?.check ?? null : check, entities: basis?.entities ?? [] };
      const saved = basis ? await bridge.journalUpdate({ ...input, journalId: basis.journalId, expectedUpdatedAtMs: basis.updatedAtMs }) : await bridge.journalCreate(input);
      onSaved(saved);
    } catch (cause) {
      const code = commandErrorCode(cause);
      if (basis && code === "conflict") setEditState("stale");
      else setError(code === "invalid" || code?.startsWith("journal_") ? "invalid" : "saveFailed");
    }
    finally { setBusy(false); }
  }
  return <form className="journal-form" data-testid="journal-form" aria-label={t(entry ? "journal.editEntry" : "journal.newEntry")} onSubmit={event => void submit(event)} onFocus={event => { if (event.target instanceof HTMLElement) event.target.scrollIntoView({ block: "nearest", inline: "nearest" }); }}>
    <label htmlFor={`${id}-judgment`}>{t("journal.judgment")}</label>
    <Textarea id={`${id}-judgment`} value={judgment} onChange={e => setJudgment(e.target.value)} maxLength={1000} rows={3} required autoFocus />
    <label htmlFor={`${id}-reasoning`}>{t("journal.reasoning")}</label>
    <Textarea id={`${id}-reasoning`} value={reasoning} onChange={e => setReasoning(e.target.value)} maxLength={2000} rows={3} />
    {reviewedEntry ? <ResearchJournalCheck entry={reviewedEntry} /> : null}
    {!reviewedEntry && !hasCheck ? <Button ref={checkToggleRef} type="button" variant="ghost" className="journal-check-toggle" disabled={frozen} onClick={() => { checkFocus.current = "fields"; setHasCheck(true); }}>{t("journal.addCheck")}</Button> : null}
    {!reviewedEntry && hasCheck ? <fieldset id={`${id}-check`} className="journal-check-fields" disabled={frozen}>
      <legend>{t("journal.check")}</legend>
      <div className="journal-check-body">
      <label htmlFor={`${id}-claim`}>{t("journal.claim")}</label><Input ref={claimRef} id={`${id}-claim`} value={claim} onChange={e => setClaim(e.target.value)} maxLength={2000} required />
      <label htmlFor={`${id}-metric`}>{t("journal.metric")}</label><Input id={`${id}-metric`} value={metric} onChange={e => setMetric(e.target.value)} maxLength={200} required />
      <div className="journal-form-grid">
        <label>{t("journal.direction")}<SelectField disabled={frozen} value={direction} onValueChange={value => setDirection(value as JournalCheck["direction"])}><SelectItem value="above">{t("journal.above")}</SelectItem><SelectItem value="below">{t("journal.below")}</SelectItem></SelectField></label>
        <label>{t("journal.threshold")}<Input type="number" step="any" value={threshold} onChange={e => setThreshold(e.target.value)} required /></label>
        <label>{t("journal.unit")}<Input value={unit} onChange={e => setUnit(e.target.value)} maxLength={80} /></label>
        <div className="journal-date"><span>{t("journal.byDate")}</span><AppDateField aria-label={t("journal.byDate")} value={byDate} disabled={frozen} onChange={setByDate} required={!undatedLine} /></div>
      </div>
      <label htmlFor={`${id}-confidence`}>{t("journal.confidence")}</label><SelectField id={`${id}-confidence`} value={confidence} disabled={frozen} placeholder={t("journal.notSure")} onValueChange={setConfidence}><SelectItem value="">{t("journal.notSure")}</SelectItem>{Array.from({ length: 9 }, (_, index) => (index + 1) * 10).map(value => <SelectItem key={value} value={String(value)}>{t("journal.confidenceOption", { value })}</SelectItem>)}</SelectField>
      <Button type="button" variant="link" className="journal-check-remove" disabled={frozen} onClick={() => { checkFocus.current = "toggle"; setHasCheck(false); }}>{t("journal.removeCheck")}</Button>
      </div>
    </fieldset> : null}
    {error ? <p role="alert">{t(error === "invalid" ? "journal.saveError" : "journal.saveFailed")}</p> : null}
    {needsReload ? <p role="alert">{t(editState === "stale" ? "journal.staleEdit" : "journal.reloadFailed")}</p> : null}
    {editState === "reloaded" ? <p role="status">{t(frozen ? "journal.reloadedReviewed" : "journal.reloaded")}</p> : null}
    <div className="journal-actions">
      {needsReload ? <Button type="button" disabled={busy} onClick={() => void reload()}>{t(busy ? "journal.reloading" : "journal.reloadEntry")}</Button>
        : <Button type="submit" disabled={busy || !judgment.trim()}>{t(busy ? "journal.saving" : editState === "reloaded" ? "journal.applyDraft" : "journal.save")}</Button>}
      <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>{t("journal.cancel")}</Button>
    </div>
  </form>;
}
