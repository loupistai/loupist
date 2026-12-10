import { attentionKey, submitAttention, useAttentionState } from "../../app/useAttention";
import { dismissAttentionItem } from "../../app/attentionActions";
import type { AttentionGuard } from "../../contracts/attention";
import { SelectField, SelectItem } from "../ui/select";
import { useState, type ReactNode } from "react";
import { taskAttentionFor } from "./taskAttention";
import { useTranslation } from "@/i18n";
import type { LoupistBridge, ScheduledTask } from "@/types";
import { errorMessage } from "../../lib/errors";
import { localizeTriggerError, localizeTriggerSummary, runNowRefusal, tellsYouKey, type ScheduledModelRow } from "./scheduledPresentation";
import type { TriggerReviewModel } from "../chat/useTriggerReview";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { MoreHorizontalIcon } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";

type Busy = "status" | "run" | "delete" | "delivery" | null;

/**
 * A task's own controls, inline status feedback, summary card, and grouped delivery card.
 * Pausing, running once and deleting go straight to the host, so stopping a recurring
 * model run never needs a model call. Time and prompt changes stay in conversation with Bot.
 */
export function ScheduleTaskControls({
  bridge,
  task,
  title,
  running,
  onChanged,
  onDeleted,
  onAskHome,
  triggerReview,
  modelRows,
  summarySection,
  prompt,
  statusBanner,
}: {
  bridge: LoupistBridge;
  task: ScheduledTask;
  title: string;
  running: boolean;
  onChanged: () => void;
  onDeleted: () => void;
  onAskHome?: (text: string) => void;
  triggerReview?: TriggerReviewModel;
  modelRows?: ScheduledModelRow[];
  summarySection?: ReactNode;
  prompt?: ReactNode;
  statusBanner?: ReactNode;
}) {
  const { t } = useTranslation("briefings");
  const [busy, setBusy] = useState<Busy>(null);
  const attention = useAttentionState(bridge);
  const record = taskAttentionFor(attention.items, task);
  const unavailable = attention.snapshot?.unavailableScopes.some(scope => typeof scope === "object" && scope.loupist === task.loupist_id);
  const blocked = busy !== null || Boolean(attention.error || unavailable || record && attention.submitting.has(attentionKey(record)));
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const identity = { loupist_id: task.loupist_id, task_id: task.id };

  const act = async (kind: Exclude<Busy, null>, work: () => Promise<unknown>, fallback: string) => {
    setBusy(kind);
    setError(null);
    try { await work(); return true; }
    catch (cause) { setError(errorMessage(cause, fallback)); return false; }
    finally { setBusy(null); }
  };

  const nextStatus = task.status === "active" && !task.awaiting_confirmation ? "paused" : "active";
  const statusLabel = task.awaiting_confirmation ? t("schedule.turnOn") : nextStatus === "paused" ? t("schedule.pause") : t("schedule.resume");
  // A completed one-time task cannot be reactivated without an edit; that edit is a conversation.
  const canToggle = task.status !== "completed"
    && (!task.awaiting_confirmation || record?.kind === "proposal")
    && task.declined_in_visit === undefined
    && !(task.awaiting_confirmation && task.trigger && !task.replaces);
  const canDelete = task.kind === "custom" || task.kind === "learning" || task.kind === "briefing";
  const askLabel = task.kind === "learning" ? t("schedule.learning.askChange") : t("schedule.changeAsk");

  const changeStatus = () => void act("status", () => {
    const write = (guard?: AttentionGuard) => {
      const request = { ...identity, expected_revision: task.revision, ...guard };
      return task.awaiting_confirmation ? bridge.scheduledTaskConfirm(request) : bridge.scheduledTaskSetStatus({ ...request, status: nextStatus });
    };
    return record ? submitAttention(bridge, record, write) : write();
  }, t("schedule.statusFailed")).then(ok => { if (ok) onChanged(); });

  const startRun = () => {
    setBusy("run");
    setError(null);
    void bridge.scheduledTaskRunNow(identity).then(onChanged, (cause: unknown) => {
      setError(runNowRefusal(cause) ?? errorMessage(cause, t("schedule.runNowFailed")));
    }).finally(() => setBusy(null));
  };

  const statusButton = (variant: "default" | "ghost") => (
    <Button
      variant={variant}
      size="sm"
      disabled={blocked}
      data-schedule-status={nextStatus}
      onClick={changeStatus}
    >
      {busy === "status" ? <Spinner /> : null}{statusLabel}
    </Button>
  );

  const isTriggerAwaiting = Boolean(triggerReview && (task.awaiting_confirmation || triggerReview.hasPending));
  const isProposalAwaiting = Boolean(task.awaiting_confirmation && !isTriggerAwaiting);
  const isPaused = task.status === "paused" && !isTriggerAwaiting && !isProposalAwaiting;
  const isCompleted = task.status === "completed" && !isTriggerAwaiting && !isProposalAwaiting;
  const menuDisabled = blocked || Boolean(triggerReview?.busy);
  const reviewingUpdate = Boolean(triggerReview?.hasPending && triggerReview.trigger.approved && !task.awaiting_confirmation);
  const hasRunInMenu = Boolean(triggerReview && (isPaused || reviewingUpdate));
  const hasTestInMenu = Boolean(triggerReview && !isTriggerAwaiting && !isPaused);
  const hasMenu = Boolean(onAskHome || canDelete || triggerReview);

  const renderPrimaryActions = () => {
    if (isTriggerAwaiting && triggerReview) {
      return <>
        <Button
          size="sm"
          disabled={triggerReview.busy || !triggerReview.canApprove || !triggerReview.waiting}
          onClick={() => void triggerReview.act("approve")}
        >
          {triggerReview.busyAction === "approve" ? <Spinner aria-hidden="true" role={undefined} /> : null}
          {triggerReview.hasPending ? t("schedule.check.update", { version: triggerReview.version }) : t("schedule.turnOn")}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={triggerReview.busy || (triggerReview.pending && !triggerReview.item)}
          onClick={() => void triggerReview.act("test")}
        >
          {triggerReview.busyAction === "test" ? <Spinner aria-hidden="true" role={undefined} /> : null}
          {t("schedule.check.testNow")}
        </Button>
      </>;
    }
    if (isProposalAwaiting) {
      return canToggle ? statusButton("default") : null;
    }
    if (isPaused) {
      return <>
        {canToggle ? statusButton("default") : null}
        {triggerReview ? (
          <Button
            size="sm"
            variant="outline"
            disabled={triggerReview.busy}
            onClick={() => void triggerReview.act("test")}
          >
            {triggerReview.busyAction === "test" ? <Spinner aria-hidden="true" role={undefined} /> : null}
            {t("schedule.check.testNow")}
          </Button>
        ) : (
          <Button
            variant="outline"
            size="sm"
            disabled={blocked || running}
            data-schedule-run-now
            onClick={startRun}
          >
            {busy === "run" || running ? <Spinner /> : null}{running ? t("schedule.runningNow") : t("schedule.runNow")}
          </Button>
        )}
      </>;
    }
    if (isCompleted) {
      return (
        <Button
          variant="outline"
          size="sm"
          disabled={blocked || running}
          data-schedule-run-now
          onClick={startRun}
        >
          {busy === "run" || running ? <Spinner /> : null}{running ? t("schedule.runningNow") : t("schedule.runNow")}
        </Button>
      );
    }
    // Active: Run now + Pause + overflow menu.
    return <>
      <Button
        variant="outline"
        size="sm"
        disabled={blocked || running}
        data-schedule-run-now
        onClick={startRun}
      >
        {busy === "run" || running ? <Spinner /> : null}{running ? t("schedule.runningNow") : t("schedule.runNow")}
      </Button>
      {canToggle ? statusButton("ghost") : null}
    </>;
  };

  const showCustomSummary = !summarySection && !(task.trigger && !task.replaces) && task.kind !== "learning";
  const showDeliveryCard = task.kind !== "learning" || Boolean(modelRows?.length || onAskHome);

  return <div className="schedule-task-controls" data-print="omit">
    <div className="schedule-task-actions">
      {renderPrimaryActions()}
      {hasMenu ? <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-sm" className="schedule-more-trigger" aria-label={t("schedule.moreActions", { title })} disabled={menuDisabled}>
            <MoreHorizontalIcon />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {hasTestInMenu && triggerReview ? (
            <DropdownMenuItem disabled={triggerReview.busy} onSelect={() => void triggerReview.act("test")}>
              {t("schedule.check.testNow")}
            </DropdownMenuItem>
          ) : null}
          {hasRunInMenu ? (
            <DropdownMenuItem disabled={blocked || running} onSelect={startRun}>
              {running ? t("schedule.runningNow") : t("schedule.runNow")}
            </DropdownMenuItem>
          ) : null}
          {reviewingUpdate && canToggle ? (
            <DropdownMenuItem onSelect={changeStatus}>{statusLabel}</DropdownMenuItem>
          ) : null}
          {onAskHome ? (
            <DropdownMenuItem onSelect={() => onAskHome(t("schedule.changePrompt", { title }))}>
              {t("schedule.editInBot")}
            </DropdownMenuItem>
          ) : null}
          {triggerReview ? (
            <DropdownMenuItem disabled={triggerReview.busy} onSelect={() => void triggerReview.act("code")}>
              {triggerReview.code !== null ? t("schedule.check.hideCode") : t("schedule.check.viewCode")}
            </DropdownMenuItem>
          ) : null}
          {triggerReview?.canRevert ? (
            <DropdownMenuItem disabled={triggerReview.busy} onSelect={() => void triggerReview.act("revert")}>
              {t("schedule.check.revert")}
            </DropdownMenuItem>
          ) : null}
          {canDelete ? <>
            {(hasTestInMenu || hasRunInMenu || onAskHome || triggerReview) ? <DropdownMenuSeparator /> : null}
            <DropdownMenuItem disabled={running} onSelect={() => { setError(null); setConfirming(true); }}>
              {running ? t("schedule.deleteWhileRunning") : t("schedule.deleteEllipsis")}
            </DropdownMenuItem>
          </> : null}
        </DropdownMenuContent>
      </DropdownMenu> : null}
    </div>

    {/* Inline aligned banners & live test/run progress directly beneath the action bar. */}
    {triggerReview && triggerReview.waiting && !triggerReview.canApprove ? (
      <p className="trigger-step-hint schedule-status-banner" role="status" data-trigger-step={triggerReview.busyAction === "test" ? "testing" : triggerReview.failedTest ? "error" : "test-required"}>
        {triggerReview.busyAction === "test" ? <><Spinner aria-hidden="true" role={undefined} />{t("schedule.check.testingHint")}</>
          : triggerReview.expired ? t("standing.expired")
          : triggerReview.failedTest ? t("schedule.check.testErrorHint")
          : t("schedule.check.testFirstHint")}
      </p>
    ) : null}
    {triggerReview && triggerReview.busyAction === "test" && (triggerReview.canApprove || !triggerReview.waiting) ? (
      <p className="trigger-step-hint schedule-status-banner" role="status" data-trigger-step="testing">
        <Spinner aria-hidden="true" role={undefined} />{t("schedule.check.testingHint")}
      </p>
    ) : null}
    {triggerReview && triggerReview.state === "failing" && (triggerReview.trigger.last?.error || triggerReview.trigger.last?.error_code) ? (
      <p className="schedule-status-banner" data-tone="negative" role="status">
        {t("schedule.check.stopped", { title: localizeTriggerSummary(triggerReview.trigger.summary, task.preset), error: localizeTriggerError(triggerReview.trigger.last.error, triggerReview.trigger.last.error_code) })}
      </p>
    ) : null}
    {triggerReview?.trigger.last?.outcome === "no_data" ? (
      <p className="schedule-status-banner" role="status">
        {t("schedule.check.couldNotRead", { time: new Date(triggerReview.trigger.last.at_ms).toLocaleTimeString() })}
      </p>
    ) : null}
    {triggerReview?.trigger.last?.outcome === "rate_limited" ? (
      <p className="schedule-status-banner" role="status">{t("schedule.check.waitingRate")}</p>
    ) : null}
    {triggerReview?.trigger.last?.outcome === "stale" ? (
      <p className="schedule-status-banner" role="status">
        {triggerReview.trigger.last.as_of ? t("schedule.check.stale", { date: triggerReview.trigger.last.as_of }) : t("schedule.checkOutcome.stale")}
      </p>
    ) : null}
    {triggerReview?.tested ? (
      <p className="schedule-status-banner" role="status">{triggerReview.tested}</p>
    ) : null}
    {statusBanner}
    {(error && !confirming) || triggerReview?.failed ? (
      <p className="inline-error schedule-status-banner" role="alert">
        {error ?? t("schedule.statusFailed")}
      </p>
    ) : null}

    {/* Section 2: Readable summary (check, learning program, or custom research). */}
    {summarySection}
    {showCustomSummary ? (
      <section className="schedule-detail-card schedule-summary-card" aria-label={t("schedule.summarySection")}>
        <div className="schedule-card-header">
          <h3 className="schedule-card-title">{t("schedule.summarySection")}</h3>
        </div>
        <dl className="schedule-kv-list">
          {task.terms ? <div><dt>{t("schedule.checks")}</dt><dd>{task.terms}</dd></div> : null}
          <div><dt>{t("schedule.tellsYou")}</dt><dd>{t(tellsYouKey(task))}</dd></div>
        </dl>
        {prompt}
      </section>
    ) : null}

    {/* Section 3a: Grouped delivery & model settings. */}
    {showDeliveryCard ? (
      <section className="schedule-detail-card schedule-delivery-card" aria-label={t("schedule.deliverySection")}>
        <div className="schedule-card-header">
          <h3 className="schedule-card-title">{t("schedule.deliverySection")}</h3>
          {onAskHome ? (
            <Button type="button" variant="ghost" size="sm" className="schedule-card-action" onClick={() => onAskHome(t("schedule.changePrompt", { title }))}>
              {askLabel}
            </Button>
          ) : null}
        </div>
        {task.kind === "learning" ? (
          modelRows?.length ? (
            <dl className="schedule-kv-list">
              {modelRows.map(row => (
                <div key={row.key} data-schedule-model-row={row.key}>
                  <dt>{row.label}</dt>
                  <dd>{row.value}</dd>
                </div>
              ))}
            </dl>
          ) : null
        ) : (
          <dl className="schedule-delivery schedule-kv-list">
            <div><dt>{t("schedule.postsTo")}</dt><dd>
              <SelectField
                compact
                aria-label={t("schedule.postsTo")}
                disabled={blocked}
                value={task.delivery?.to === "none" ? "none" : "bot"}
                onValueChange={value => {
                  const to = value as "bot" | "none";
                  void act("delivery", () => bridge.scheduledTaskSetDelivery({ loupistId: task.loupist_id, taskId: task.id, expectedRevision: task.revision, to }), t("schedule.statusFailed")).then(ok => { if (ok) onChanged(); });
                }}
              >
                <SelectItem value="bot">{t("schedule.postBot")}</SelectItem>
                <SelectItem value="none">{t("schedule.postSchedule")}</SelectItem>
              </SelectField>
            </dd></div>
            <div><dt>{t("schedule.notifies")}</dt><dd>
              <SelectField
                compact
                aria-label={t("schedule.notifies")}
                disabled={blocked || task.delivery?.to === "none"}
                value={task.delivery?.notify ?? ""}
                placeholder={t("schedule.notifyInherited")}
                onValueChange={value => {
                  const notify = value as "now" | "digest" | "off";
                  void act("delivery", () => record?.kind === "watchLoud" && notify === "digest" ? dismissAttentionItem(bridge, record) : bridge.scheduledTaskSetDelivery({ loupistId: task.loupist_id, taskId: task.id, expectedRevision: task.revision, notify }), t("schedule.statusFailed")).then(ok => { if (ok) onChanged(); });
                }}
              >
                <SelectItem value="now" description={t("schedule.notifyNowDetail")}>{t("schedule.notifyNow")}</SelectItem>
                <SelectItem value="digest" description={t("schedule.notifyDigestDetail")}>{t("schedule.notifyDigest")}</SelectItem>
                <SelectItem value="off" description={t("schedule.notifyOffDetail")}>{t("schedule.notifyOff")}</SelectItem>
              </SelectField>
            </dd></div>
            {modelRows?.map(row => (
              <div key={row.key} data-schedule-model-row={row.key}>
                <dt>{row.label}</dt>
                <dd>{row.value}</dd>
              </div>
            ))}
          </dl>
        )}
      </section>
    ) : null}

    <Dialog open={confirming} onOpenChange={value => { if (busy !== "delete") setConfirming(value); }}>
      <DialogContent size="sm" className="dialog-form" showCloseButton={busy !== "delete"}>
        <DialogHeader><DialogTitle>{t("schedule.deleteTitle", { title })}</DialogTitle><DialogDescription>{t("schedule.deleteBody")}</DialogDescription></DialogHeader>
        <DialogBody>{error ? <p className="inline-error" role="alert">{error}</p> : null}</DialogBody>
        <DialogFooter>
          <Button variant="outline" autoFocus disabled={busy === "delete"} onClick={() => setConfirming(false)}>{t("schedule.cancel")}</Button>
          <Button
            variant="destructive"
            disabled={blocked}
            data-schedule-delete-confirm
            onClick={() => void act("delete", () => {
              const write = (guard?: AttentionGuard) => bridge.scheduledTaskDelete({ ...identity, expected_revision: task.revision, ...guard });
              return record ? submitAttention(bridge, record, write) : write();
            }, t("schedule.deleteFailed")).then(ok => { if (ok) { setConfirming(false); onDeleted(); } })}
          >
            {busy === "delete" ? <Spinner /> : null}{t("schedule.delete")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>;
}
