import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "../../i18n";
import { formatDateTime, formatNumber } from "../../i18n/format";
import { commandErrorCode } from "../../lib/errors";
import type { WorldCheckpoint, WorldRestorePreview, WorldStorageHealth } from "../../contracts/knowledge";
import type { LoupistBridge } from "../../types";
import { Button } from "../ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";

declare const __WORLD_STORAGE_REPORT_VERSIONS__: { appVersion: string; knowledgeVersion: number; storeVersion: number };

type Props = { bridge: LoupistBridge; loupistId: string; onChanged: () => void };
type Read<T> = T | "loading" | "error";
type Action = "check" | "copy" | "export" | "restore" | "requeue";
type Selection = { checkpoint: WorldCheckpoint };
type RestoreError = "unavailable" | "busy" | "conflict" | "previewFailed" | "restoreFailed";
type RestoreDialog = {
  selection: Selection;
  preview?: { revision: string; changes: WorldRestorePreview };
  error?: RestoreError;
};
type Visit = { action: Action | null; selection: Selection | null; read: number };
type Notice = { kind: "copied" | "copyFailed" | "exported" | "exportFailed" | "requeuePaused" | "requeueFailed" | "requeueConflict" }
  | { kind: "requeued"; continued: number; skipped: number };
type Restored = { revisionId?: string; remaining: string[]; continued: number; skipped: number };

const DIAGNOSTIC_FAILURE_COUNTS = ["mismatch", "unreadable", "roundTripMismatch", "replayMismatch"] as const;
const MAX_CONTINUED_SOURCES = 1000; // Host's Source batch limit.

function restoreError(cause: unknown, fallback: RestoreError): RestoreError {
  switch (commandErrorCode(cause)) {
    case "world_restore_unavailable": return "unavailable";
    case "world_restore_busy": return "busy";
    case "conflict": return "conflict";
    default: return fallback;
  }
}

function StorageStatus({ world }: { world: WorldStorageHealth["worlds"][number] }) {
  const { t } = useTranslation("settings");
  const failures = world.evidence?.publications.failed ?? 0;
  const checks = world.evidence?.checks;
  const mismatches = checks ? DIAGNOSTIC_FAILURE_COUNTS.reduce((sum, kind) => sum + checks[kind], 0) : 0;
  return <li>
    <p>{world.state === "held"
      ? t("worldStorage.state.held", { reason: t(`worldStorage.heldReason.${world.heldReason || "unknown"}`) })
      : world.state === "matched" && world.lastCheckedAtMs !== undefined
        ? t("worldStorage.state.checkedAt", { date: formatDateTime(world.lastCheckedAtMs) })
        : t(`worldStorage.state.${world.state}`)}</p>
    {failures > 0 ? <p>{t("worldStorage.failedPublications", { count: failures, number: formatNumber(failures) })}</p> : null}
    {mismatches > 0 ? <p>{t("worldStorage.failedChecks", { count: mismatches, number: formatNumber(mismatches) })}</p> : null}
  </li>;
}

/** A visit owns its reads, feedback and dialog. Keys keep cached state local to one owner. */
export function WorldStorageCard(props: Props) {
  return <WorldStorageVisit key={props.loupistId} {...props} />;
}

function WorldStorageVisit({ bridge, loupistId, onChanged }: Props) {
  const { t } = useTranslation("settings");
  const storageId = useId();
  const versionsId = useId();
  const versionsHeading = useRef<HTMLHeadingElement>(null);
  const returnFocus = useRef<HTMLButtonElement>(null);
  const requeueButton = useRef<HTMLButtonElement>(null);
  const restoredStatus = useRef<HTMLParagraphElement>(null);
  const visit = useRef<Visit | null>(null);
  const [health, setHealth] = useState<Read<WorldStorageHealth>>("loading");
  const [checkpoints, setCheckpoints] = useState<Read<WorldCheckpoint[]>>("loading");
  const [action, setAction] = useState<Action | null>(null);
  const [dialog, setDialog] = useState<RestoreDialog | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [restored, setRestored] = useState<Restored | null>(null);

  useLayoutEffect(() => {
    visit.current = { action: null, selection: null, read: 0 };
    return () => { visit.current = null; };
  }, [bridge]);

  const refresh = useCallback((current: Visit) => {
    const read = ++current.read;
    const live = () => visit.current === current && current.read === read;
    setHealth("loading");
    setCheckpoints("loading");
    void bridge.knowledgeWorldStorageHealth({ loupistId }).then(value => {
      if (live()) setHealth(value);
    }).catch(() => { if (live()) setHealth("error"); });
    void bridge.knowledgeWorldCheckpoints({ loupistId }).then(value => {
      if (live()) setCheckpoints(value.checkpoints);
    }).catch(() => { if (live()) setCheckpoints("error"); });
  }, [bridge, loupistId]);

  useEffect(() => { if (visit.current) refresh(visit.current); }, [refresh]);

  async function run(kind: Action, task: (current: Visit) => Promise<void>) {
    const current = visit.current;
    if (!current || current.action || (current.selection && kind !== "restore")) return;
    current.action = kind;
    setAction(kind);
    setNotice(null);
    try { await task(current); }
    finally {
      if (visit.current === current) {
        current.action = null;
        setAction(null);
      }
    }
  }

  const check = () => run("check", async (current) => {
    if (health === "loading") return;
    try {
      const value = await bridge.knowledgeWorldStorageHealth({ loupistId, check: true });
      if (visit.current === current) setHealth(value);
    } catch { if (visit.current === current) setHealth("error"); }
  });

  const copy = () => run("copy", async (current) => {
    if (typeof health === "string") return;
    try {
      // The host supplies content-free evidence. The clipboard write starts in the click gesture.
      const worlds = health.worlds.map(({ evidence }) => evidence);
      await navigator.clipboard.writeText(JSON.stringify({ ...__WORLD_STORAGE_REPORT_VERSIONS__, worlds }, null, 2));
      if (visit.current === current) setNotice({ kind: "copied" });
    } catch { if (visit.current === current) setNotice({ kind: "copyFailed" }); }
  });

  const exportWorld = () => run("export", async (current) => {
    try {
      const path = await bridge.knowledgeWorldExport({ loupistId });
      if (visit.current === current && path !== null) setNotice({ kind: "exported" });
    } catch { if (visit.current === current) setNotice({ kind: "exportFailed" }); }
  });

  const openRestore = async (checkpoint: WorldCheckpoint, trigger: HTMLButtonElement) => {
    const current = visit.current;
    if (!current || current.action || current.selection) return;
    const selection = { checkpoint };
    current.selection = selection;
    returnFocus.current = trigger;
    setDialog({ selection });
    setNotice(null);
    const live = () => visit.current === current && current.selection === selection;
    try {
      const catalog = await bridge.knowledgeCatalog({ loupistId });
      if (!live()) return;
      const revision = catalog.loupistId === loupistId && catalog.worlds.find(world => !world.readOnly)?.revisionId;
      if (!revision) {
        setDialog({ selection, error: "unavailable" });
        refresh(current);
        return;
      }
      const changes = await bridge.knowledgeWorldRestore({ loupistId, checkpointSeq: checkpoint.seq, preview: true, revision });
      if (live()) setDialog({ selection, preview: { revision, changes } });
    } catch (cause) {
      if (!live()) return;
      const error = restoreError(cause, "previewFailed");
      setDialog({ selection, error });
      if (error === "unavailable" || error === "conflict") refresh(current);
    }
  };

  const closeRestore = () => {
    const current = visit.current;
    if (!current || current.action === "restore") return;
    current.selection = null;
    setDialog(null);
  };

  const restore = () => run("restore", async (current) => {
    if (!dialog?.preview || current.selection !== dialog.selection) return;
    const { selection, preview } = dialog;
    setDialog({ selection, preview });
    try {
      const result = await bridge.knowledgeWorldRestore({
        loupistId, checkpointSeq: selection.checkpoint.seq, preview: false, revision: preview.revision,
      });
      if (visit.current !== current) return;
      current.selection = null;
      returnFocus.current = null;
      setDialog(null);
      setRestored({
        revisionId: result.revisionId,
        remaining: result.revisionId ? [...new Set(result.sourcesReadSince)] : [],
        continued: 0, skipped: 0,
      });
      refresh(current);
      onChanged();
    } catch (cause) {
      if (visit.current !== current) return;
      const error = restoreError(cause, "restoreFailed");
      const expired = error === "unavailable" || error === "conflict";
      setDialog({ selection, preview: expired ? undefined : preview, error });
      if (expired) refresh(current);
    }
  });

  const requeue = () => run("requeue", async (current) => {
    if (!restored?.revisionId || !restored.remaining.length) return;
    const restoredRevisionId = restored.revisionId;
    let { remaining, continued, skipped } = restored;
    const focusRestored = () => {
      if (document.activeElement === requeueButton.current) restoredStatus.current?.focus();
    };
    try {
      const view = await bridge.knowledgeGraphSettingsGet({ loupistId });
      if (visit.current !== current) return;
      if (view.settings.paused) {
        setNotice({ kind: "requeuePaused" });
        return;
      }
      while (remaining.length) {
        const result = await bridge.knowledgeWorldRereadSources({
          loupistId, restoredRevisionId, recordIds: remaining.slice(0, MAX_CONTINUED_SOURCES), maxLlmCalls: view.settings.maxLlmCalls,
        });
        if (visit.current !== current) return;
        remaining = remaining.slice(MAX_CONTINUED_SOURCES);
        continued += result.continued;
        skipped += result.skipped;
        setRestored({ revisionId: restoredRevisionId, remaining, continued, skipped });
        if (result.continued) onChanged();
      }
      setNotice({ kind: "requeued", continued, skipped });
      focusRestored();
    } catch (cause) {
      if (visit.current !== current) return;
      if (commandErrorCode(cause) === "conflict") {
        focusRestored();
        setRestored({ revisionId: restoredRevisionId, remaining: [], continued, skipped });
        setNotice({ kind: "requeueConflict" });
      } else {
        setNotice({ kind: "requeueFailed" });
      }
    }
  });

  const working = action !== null;
  const restoring = action === "restore";
  const readyHealth = typeof health !== "string";
  const changes = dialog?.preview?.changes;
  const noticeError = notice?.kind.endsWith("Failed") || notice?.kind === "requeueConflict";
  const feedback = notice?.kind === "requeued"
    ? t("worldStorage.feedback.requeued", { continued: formatNumber(notice.continued), skipped: formatNumber(notice.skipped) })
    : notice ? t(`worldStorage.feedback.${notice.kind}`) : null;
  return <section className="world-storage" aria-labelledby={storageId} data-testid="world-storage-row">
    <h2 id={storageId}>{t("worldStorage.title")}</h2>
    <div role={health === "error" ? "alert" : "status"} className="world-storage-detail">
      {action === "check" ? <p>{t("worldStorage.state.checking")}</p>
        : !readyHealth ? <p>{t(health === "loading" ? "worldStorage.loadingHealth" : "worldStorage.healthFailed")}</p>
          : health.worlds.length ? <ul>{health.worlds.map(world => <StorageStatus key={world.recordId} world={world} />)}</ul>
            : <p>{t("worldStorage.noWorld")}</p>}
    </div>
    <div className="world-storage-actions">
      <Button type="button" variant="outline" size="sm" data-testid="world-storage-check" aria-disabled={working || health === "loading"} onClick={() => void check()}>{t("worldStorage.check")}</Button>
      <Button type="button" variant="outline" size="sm" data-testid="world-storage-report" aria-disabled={working || !readyHealth} onClick={() => void copy()}>{t("worldStorage.copy")}</Button>
      <Button type="button" variant="outline" size="sm" data-testid="world-export" aria-disabled={working} onClick={() => void exportWorld()}>{t("worldStorage.export")}</Button>
    </div>
    <div className="world-storage-versions" data-testid="world-restore-list" role="group" aria-labelledby={versionsId}>
      <h3 id={versionsId} ref={versionsHeading} tabIndex={-1}>{t("worldStorage.versions")}</h3>
      {checkpoints === "loading" ? <p role="status" className="world-storage-detail">{t("worldStorage.loadingVersions")}</p>
        : checkpoints === "error" ? <div className="world-storage-actions">
          <p role="alert" className="world-storage-detail">{t("worldStorage.versionsFailed")}</p>
          <Button variant="outline" size="sm" aria-disabled={working} onClick={() => {
            if (!visit.current || visit.current.action) return;
            versionsHeading.current?.focus();
            refresh(visit.current);
          }}>{t("worldStorage.retry")}</Button>
        </div>
          : checkpoints.length ? <ul>{checkpoints.map(checkpoint => <li key={checkpoint.seq}>
            <Button type="button" variant="ghost" data-testid={`world-restore-row-${checkpoint.seq}`} className="world-storage-checkpoint" aria-haspopup="dialog" aria-disabled={working}
              onClick={event => void openRestore(checkpoint, event.currentTarget)}>
              <time dateTime={new Date(checkpoint.takenAtMs).toISOString()}>{formatDateTime(checkpoint.takenAtMs)}</time>
              <span>{t("worldStorage.checkpointCounts", { claims: formatNumber(checkpoint.counts.claims), nodes: formatNumber(checkpoint.counts.nodes) })}</span>
              <span>{t(checkpoint.reason === "first" || checkpoint.reason === "periodic" || checkpoint.reason === "before_restore" || checkpoint.reason === "after_reset"
                ? `worldStorage.reason.${checkpoint.reason}` : "worldStorage.reason.unknown")}</span>
            </Button>
          </li>)}</ul> : <p className="world-storage-detail">{t("worldStorage.noVersions")}</p>}
    </div>
    {restored ? <div className="world-storage-actions">
      <p ref={restoredStatus} tabIndex={-1} role="status">{t("worldStorage.restored")}</p>
      {restored.remaining.length > 0 ? <Button ref={requeueButton} type="button" variant="outline" size="sm" data-testid="world-restore-requeue" aria-disabled={working}
        onClick={() => void requeue()}>{action === "requeue" ? t("worldStorage.requeueing") : t("worldStorage.requeue", { count: restored.remaining.length, number: formatNumber(restored.remaining.length) })}</Button> : null}
    </div> : null}
    <p className="world-storage-feedback world-storage-detail" data-world-storage-feedback={noticeError ? undefined : notice?.kind} role="status">{noticeError ? null : feedback}</p>
    {noticeError ? <p className="world-storage-detail" role="alert">{feedback}</p> : null}
    <Dialog open={dialog !== null} onOpenChange={open => { if (!open) closeRestore(); }}>
      <DialogContent size="sm" className="world-restore-dialog" showCloseButton={false} onCloseAutoFocus={event => {
        event.preventDefault();
        if (!visit.current || visit.current.selection) return;
        const trigger = returnFocus.current;
        (trigger?.isConnected ? trigger : versionsHeading.current)?.focus();
      }}>
        <DialogHeader>
          <DialogTitle>{t("worldStorage.dialog.title")}</DialogTitle>
          <DialogDescription>{dialog ? t("worldStorage.dialog.description", { date: formatDateTime(dialog.selection.checkpoint.takenAtMs) }) : null}</DialogDescription>
        </DialogHeader>
        <DialogBody>
          {changes ? <dl className="world-restore-counts">{([
            ["claimsRemoved", changes.claimsRemoved], ["claimsReturned", changes.claimsReturned],
            ["nodesRemoved", changes.nodesRemoved], ["nodesReturned", changes.nodesReturned],
            ["sources", changes.sourcesReadSince.length], ["lens", changes.lensSectionsAffected],
          ] as const).map(([key, value]) => <div key={key}><dt>{t(`worldStorage.dialog.counts.${key}`)}</dt><dd>{formatNumber(value)}</dd></div>)}</dl>
            : !dialog?.error ? <p role="status">{t("worldStorage.dialog.previewing")}</p> : null}
          {restoring ? <p role="status">{t("worldStorage.dialog.restoring")}</p> : null}
          {dialog?.error ? <p role="alert" className="world-storage-detail">{t(`worldStorage.dialog.errors.${dialog.error}`)}</p> : null}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="outline" aria-disabled={restoring} onClick={closeRestore}>{t("worldStorage.dialog.cancel")}</Button>
          <Button type="button" variant="destructive" data-testid="world-restore-confirm" aria-disabled={!changes || restoring}
            onClick={() => { if (changes) void restore(); }}>{t("worldStorage.dialog.restore")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </section>;
}
