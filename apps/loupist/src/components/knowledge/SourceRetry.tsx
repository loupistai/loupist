import { useEffect, useRef, useState } from "react";
import { useTranslation } from "../../i18n";
import { formatNumber } from "../../i18n/format";
import { commandErrorCode, errorMessage } from "../../lib/errors";
import type { GraphJobView, KnowledgeRecordSummary, LoupistBridge, SourceProcessing } from "../../types";
import { Button } from "../ui/button";
import { sourceHold, sourceHoldLine, sourceRetryOffered, stoppedSourceLine } from "../../knowledge/mapProcessing";
import { sourceTitle } from "../../knowledge/hostSource";
import { Disclosure } from "../ui/disclosure";

function sourceRetryError(cause: unknown, t: (key: string) => string, fallbackKey: string): string {
  const code = commandErrorCode(cause);
  if (code === "world_worker_unavailable") return t("sourceRetry.workerUnavailable");
  if (code === "allowance_changed") return t("sourceRetry.allowanceChanged");
  return errorMessage(cause, t(fallbackKey));
}

/**
 * Asks the host to give one Source whose Map building stopped (`paused_budget`) one more
 * allowance of model requests. The host decides; its refusal is shown as it gave it.
 */
export function useSourceRetry(retry: () => Promise<GraphJobView>, onRetried: (job: GraphJobView) => void) {
  const { t } = useTranslation("knowledge");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const sending = useRef(false);
  const run = async () => {
    if (sending.current) return;
    sending.current = true;
    setPending(true); setError(null);
    try {
      const job = await retry();
      if (live.current) { setPending(false); onRetried(job); }
    } catch (cause) {
      if (!live.current) return;
      setPending(false);
      setError(sourceRetryError(cause, t, "sourceRetry.couldNotTryAgain"));
    } finally { sending.current = false; }
  };
  return { pending, error, run };
}

export function SourceRetry({ retry, onRetried, readNow = false, renewAllowance = false }: { retry: () => Promise<GraphJobView>; onRetried: (job: GraphJobView) => void; readNow?: boolean; renewAllowance?: boolean }) {
  const { t } = useTranslation("knowledge");
  const { pending, error, run } = useSourceRetry(retry, onRetried);
  const label = readNow ? "sourceWorkspace.readNow" : renewAllowance ? "sourceRetry.continueWithAllowance" : "sourceRetry.tryAgain";
  return <div className="source-retry">
    <Button type="button" variant="ghost" size="xs" disabled={pending} onClick={() => void run()}>{pending ? t("sourceRetry.tryingAgain") : t(label)}</Button>
    {error ? <p role="alert">{error}</p> : null}
  </div>;
}

type Source = KnowledgeRecordSummary;
const stopped = (record: Source) => record.objects.map(o => o.processing).find(p => sourceRetryOffered(p))
  ?? record.objects.map(o => o.processing).find(p => !!p?.failure || p?.status === "paused_budget");
const identity = (r: Source) => JSON.stringify([r.recordId, r.revisionId, stopped(r)?.jobId]);

export const hasStoppedSources = (records: readonly Source[]) => records.some(r => Boolean(stopped(r)));

export function ContinueStoppedSources({ bridge, loupistId, records, onContinued, flat = false, onActiveChange }: {
  bridge: Pick<LoupistBridge, "knowledgeCatalog" | "knowledgeGraphSettingsGet" | "knowledgeGraphRetrySources">;
  loupistId: string;
  records: Source[];
  onContinued?: () => void;
  /** Render unavailable sources in a flat list instead of a nested `<details>` disclosure. */
  flat?: boolean;
  /** Notifies the parent while a bulk retry is pending, errored, or holding a result report. */
  onActiveChange?: (active: boolean) => void;
}) {
  const { t } = useTranslation("knowledge");
  const live = useRef(true);
  const sending = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<{ continued: number; skipped: number; lines: string[] } | null>(null);
  const [completed, setCompleted] = useState<string[]>([]);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const active = pending || Boolean(error) || report !== null;
  const activeChangeRef = useRef(onActiveChange);
  activeChangeRef.current = onActiveChange;
  useEffect(() => {
    activeChangeRef.current?.(active);
  }, [active]);
  useEffect(() => () => { activeChangeRef.current?.(false); }, []);
  // A later stop of the same job can be retried after the catalog has shown it moving again.
  useEffect(() => {
    const current = new Set(records.filter(r => sourceRetryOffered(stopped(r))).map(identity));
    setCompleted(previous => previous.some(key => !current.has(key)) ? previous.filter(key => current.has(key)) : previous);
  }, [records]);
  const eligible = records.filter(r => sourceRetryOffered(stopped(r)) && !completed.includes(identity(r))).slice(0, 1000);
  const reason = (p?: SourceProcessing) => {
    const hold = sourceHold(p);
    if (hold) return sourceHoldLine(hold);
    if (p?.error) return p.error;
    if (p?.failure) return stoppedSourceLine({ ...p, status: p.failure.kind });
    if (!p || p.status === "paused_budget" || sourceRetryOffered(p)) return t("sourceRetry.unknownReason");
    const label = stoppedSourceLine(p);
    return label === t("sourceWorkspace.sourceSaved") ? t("sourceRetry.unknownReason") : label;
  };
  const unavailable = records.filter(r => stopped(r) && !sourceRetryOffered(stopped(r)));
  const run = async () => {
    if (sending.current || !eligible.length) return;
    sending.current = true;
    setPending(true); setError(null); setReport(null);
    const selected = [...eligible];
    try {
      const [view, catalog] = await Promise.all([bridge.knowledgeGraphSettingsGet({ loupistId }), bridge.knowledgeCatalog({ loupistId })]);
      if (!live.current) return;
      const current = new Map(catalog.sources.map(r => [r.recordId, r]));
      const ids: string[] = [];
      const lines: string[] = [];
      for (const record of selected) {
        const now = current.get(record.recordId);
        if (!now || now.revisionId !== record.revisionId) lines.push(`${sourceTitle(record)} · ${t("sourceRetry.staleRecord")}`);
        else if (!sourceRetryOffered(stopped(now)) || identity(record) !== identity(now)) lines.push(`${sourceTitle(record)} · ${reason(stopped(now) ?? now.objects[0]?.processing)}`);
        else ids.push(record.recordId);
      }
      const result = ids.length ? await bridge.knowledgeGraphRetrySources({ loupistId, recordIds: ids, maxLlmCalls: view.settings.maxLlmCalls }) : { continued: 0, skipped: 0 };
      if (!live.current) return;
      // The host returns counts only. Describe current records without guessing which write succeeded.
      if (result.skipped) {
        const after = await bridge.knowledgeCatalog({ loupistId }).catch(() => null);
        if (!live.current) return;
        const byId = new Map(after?.sources.map(r => [r.recordId, r]));
        const succeeded = new Set<string>();
        for (const id of ids) {
          const was = current.get(id)!;
          const now = byId.get(id);
          if (
            after &&
            now &&
            !stopped(now) &&
            now.objects.some(o => o.processing?.status === "queued" || o.processing?.status === "running" || o.processing?.status === "completed")
          ) {
            succeeded.add(id);
            continue;
          }
          const explanation = !after ? t("sourceRetry.unknownReason") : !now || was.revisionId !== now.revisionId
            ? t("sourceRetry.staleRecord") : reason(stopped(now) ?? now.objects[0]?.processing);
          lines.push(`${sourceTitle(was)} · ${explanation}`);
        }
        if (succeeded.size) {
          setCompleted(previous => [...new Set([...previous, ...selected.filter(r => succeeded.has(r.recordId)).map(identity)])]);
        }
      } else setCompleted(previous => [...new Set([...previous, ...selected.filter(r => ids.includes(r.recordId)).map(identity)])]);
      setReport({ continued: result.continued, skipped: selected.length - ids.length + result.skipped, lines });
      onContinued?.();
    } catch (cause) {
      if (live.current) setError(sourceRetryError(cause, t, "sourceRetry.couldNotContinue"));
    } finally {
      sending.current = false;
      if (live.current) setPending(false);
    }
  };
  return <>
    {eligible.length > 0 && <Button type="button" variant="link" disabled={pending} onClick={event => { if (event.detail < 2) void run(); }}>
      {t("sourceRetry.reread", { count: eligible.length, formattedCount: formatNumber(eligible.length) })}
    </Button>}
    {pending && <span role="status">{t("sourceRetry.continuing")}</span>}
    {error && <span role="alert">{error}</span>}
    {unavailable.length > 0 && (flat
      ? <div className="source-retry-unavailable">
          <p className="knowledge-hint">{t("sourceRetry.unavailable", { count: unavailable.length, formattedCount: formatNumber(unavailable.length) })}</p>
          <ul>{unavailable.map(r => <li key={r.recordId}>{sourceTitle(r)} · {reason(stopped(r))}</li>)}</ul>
        </div>
      : <Disclosure title={t("sourceRetry.unavailable", { count: unavailable.length, formattedCount: formatNumber(unavailable.length) })}>
          <ul>{unavailable.map(r => <li key={r.recordId}>{sourceTitle(r)} · {reason(stopped(r))}</li>)}</ul>
        </Disclosure>)}
    {report && <div role="status">
      <span>{t("sourceRetry.result", { continued: formatNumber(report.continued), skipped: formatNumber(report.skipped) })}</span>
      {report.lines.length > 0 && <ul className="source-retry-results">{report.lines.map((line, i) => <li key={i}>{line}</li>)}</ul>}
    </div>}
  </>;
}
