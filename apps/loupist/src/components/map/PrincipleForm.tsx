import { useEffect, useId, useRef, useState } from "react";
import type { LoupistBridge, Principle } from "../../types";
import { useTranslation } from "../../i18n";
import { formatNumber } from "../../i18n/format";
import { Button } from "../ui/button";
import { commandErrorCode } from "@/lib/errors";

export function principleErrorCode(error: unknown) {
  return commandErrorCode(error) ?? "";
}

const STATEMENT_MAX = 280;
const NOTE_MAX = 500;
const COUNTER_LEAD = 40;
const clip = (value: string, max: number) => [...value].slice(0, max).join("");
const showsCounter = (count: number, max: number) => count >= max - COUNTER_LEAD;

export function PrincipleForm({ bridge, loupistId, principle, onSaved, onCancel }: {
  bridge: LoupistBridge; loupistId: string; principle?: Principle;
  onSaved: (principle: Principle) => void; onCancel: () => void;
}) {
  const { t } = useTranslation("knowledge");
  const id = useId();
  const [current, setCurrent] = useState(principle);
  const [statement, setStatement] = useState(principle?.statement ?? "");
  const [why, setWhy] = useState(principle?.why ?? "");
  const [example, setExample] = useState(principle?.example ?? "");
  const [pending, setPending] = useState(false);
  const [error, setFailure] = useState("");
  const busy = useRef(false);
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    const form = formRef.current;
    if (!form) return;
    // The sticky action bar covers a field the browser still treats as visible, so autofocus does not scroll. scroll-margin-bottom applies once we ask.
    const reveal = () => form.querySelector<HTMLElement>("textarea:focus, input:focus")?.scrollIntoView({ block: "nearest" });
    reveal();
    const panel = form.closest("[role=tabpanel]");
    const observer = new ResizeObserver(reveal);
    if (panel) observer.observe(panel);
    return () => observer.disconnect();
  }, []);
  const count = [...statement].length;
  const whyCount = [...why].length;
  const exampleCount = [...example].length;
  const valid = [...statement.trim()].length > 0 && count <= STATEMENT_MAX && whyCount <= NOTE_MAX && exampleCount <= NOTE_MAX;
  const conflict = error === "conflict" || error === "revision_conflict";
  async function save() {
    if (!valid || busy.current || conflict) return;
    busy.current = true; setPending(true); setFailure("");
    try {
      const fields = { statement: statement.trim(), why: why.trim(), example: example.trim() };
      const saved = current
        ? await bridge.principleUpdate({ loupistId, recordId: current.recordId, expectedRevisionId: current.revisionId, ...fields })
        : await bridge.principleCreate({ loupistId, origin: "settings", ...fields });
      onSaved(saved);
    } catch (cause) { setFailure(principleErrorCode(cause) || "failed"); }
    finally { busy.current = false; setPending(false); }
  }
  async function reload() {
    if (!current || busy.current) return;
    busy.current = true; setPending(true);
    try {
      const fresh = (await bridge.principleList({ loupistId, includeArchived: true })).find(item => item.recordId === current.recordId);
      if (!fresh) throw new Error("Missing principle");
      setCurrent(fresh); setFailure("");
    } catch { setFailure("revision_conflict"); }
    finally { busy.current = false; setPending(false); }
  }
  return <form ref={formRef} className="principle-form" data-testid="principle-form" aria-label={t(current ? "principles.edit" : "principles.add")} onFocus={event => { if (event.target instanceof HTMLElement) event.target.scrollIntoView({ block: "nearest" }); }} onSubmit={event => { event.preventDefault(); void save(); }}>
    <label htmlFor={`${id}-statement`}>{t("principles.statement")}</label>
    <textarea id={`${id}-statement`} rows={2} value={statement} onChange={event => setStatement(clip(event.target.value, STATEMENT_MAX))} disabled={pending} autoFocus aria-describedby={showsCounter(count, STATEMENT_MAX) ? `${id}-count` : undefined} />
    {showsCounter(count, STATEMENT_MAX) ? <small id={`${id}-count`}>{t("principles.counter", { current: formatNumber(count), max: formatNumber(STATEMENT_MAX) })}</small> : null}
    <label htmlFor={`${id}-why`}>{t("principles.why")}</label>
    <textarea id={`${id}-why`} rows={2} value={why} onChange={event => setWhy(clip(event.target.value, NOTE_MAX))} disabled={pending} placeholder={t("principles.whyPlaceholder")} aria-describedby={showsCounter(whyCount, NOTE_MAX) ? `${id}-why-count` : undefined} />
    {showsCounter(whyCount, NOTE_MAX) ? <small id={`${id}-why-count`}>{t("principles.counter", { current: formatNumber(whyCount), max: formatNumber(NOTE_MAX) })}</small> : null}
    <label htmlFor={`${id}-example`}>{t("principles.example")}</label>
    <textarea id={`${id}-example`} rows={2} value={example} onChange={event => setExample(clip(event.target.value, NOTE_MAX))} disabled={pending} placeholder={t("principles.examplePlaceholder")} aria-describedby={showsCounter(exampleCount, NOTE_MAX) ? `${id}-example-count` : undefined} />
    {showsCounter(exampleCount, NOTE_MAX) ? <small id={`${id}-example-count`}>{t("principles.counter", { current: formatNumber(exampleCount), max: formatNumber(NOTE_MAX) })}</small> : null}
    <div className="principle-actions"><Button type="submit" disabled={!valid || pending || conflict}>{t("principles.save")}</Button><Button type="button" variant="ghost" disabled={pending} onClick={onCancel}>{t("principles.cancel")}</Button></div>
    {error ? <div role="alert"><p>{t(conflict ? "principles.conflict" : error === "duplicate_principle" ? "principles.duplicate" : "principles.error")}</p>{conflict ? <Button type="button" variant="ghost" disabled={pending} onClick={() => void reload()}>{t("principles.reload")}</Button> : error !== "duplicate_principle" ? <Button type="button" variant="ghost" disabled={pending || !valid} onClick={() => void save()}>{t("principles.retry")}</Button> : null}</div> : null}
  </form>;
}
