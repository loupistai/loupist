import { attentionKey, submitAttention, useAttentionState } from "../../app/useAttention";
import { dismissAttentionItem } from "../../app/attentionActions";
import type { AttentionGuard } from "../../contracts/attention";
import { SelectField, SelectItem } from "../ui/select";
import { useState, type ReactNode } from "react";
import { taskAttentionFor } from "./taskAttention";
import { useTranslation } from "@/i18n";
import type { LoupistBridge, ScheduledTask } from "@/types";
import { errorMessage } from "../../lib/errors";
import { runNowRefusal, tellsYouKey } from "./scheduledPresentation";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { MoreHorizontalIcon } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";

type Busy = "status" | "run" | "delete" | "delivery" | null;

/**
 * A task's own controls. Pausing, running once and deleting go straight to the host,
 * so stopping a recurring model run never needs a model call. Time and prompt changes
 * stay in conversation with Bot.
 */
export function ScheduleTaskControls({ bridge, task, title, running, onChanged, onDeleted, onAskHome, extraActions, prompt }: {
  bridge: LoupistBridge; task: ScheduledTask; title: string; running: boolean;
  onChanged: () => void; onDeleted: () => void; onAskHome?: (text: string) => void;
  extraActions?: ReactNode; prompt?: ReactNode;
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
    setBusy(kind); setError(null);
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
  // A proposed task is not running yet: turning it on is its primary action, as Resume is.
  const paused = nextStatus === "active";
  const startRun = () => {
    setBusy("run"); setError(null);
    void bridge.scheduledTaskRunNow(identity).then(onChanged, (cause: unknown) => {
      setError(runNowRefusal(cause) ?? errorMessage(cause, t("schedule.runNowFailed")));
    }).finally(() => setBusy(null));
  };
  const statusButton = (variant: "default" | "ghost") => <Button variant={variant} size="sm" disabled={blocked} data-schedule-status={nextStatus}
    onClick={() => void act("status", () => {
      const write = (guard?: AttentionGuard) => {
        const request = { ...identity, expected_revision: task.revision, ...guard };
        return task.awaiting_confirmation ? bridge.scheduledTaskConfirm(request) : bridge.scheduledTaskSetStatus({ ...request, status: nextStatus });
      };
      return record ? submitAttention(bridge, record, write) : write();
    }, t("schedule.statusFailed")).then(ok => { if (ok) onChanged(); })}>
    {busy === "status" ? <Spinner /> : null}{statusLabel}
  </Button>;
  return <div className="schedule-task-controls" data-print="omit">
    {/* Active: Run now, then a quiet Pause. Paused: Resume is the one filled button. Delete sits in More. */}
    <div className="schedule-task-actions">
      {paused && canToggle ? statusButton("default") : null}
      <Button variant="outline" size="sm" disabled={blocked || running || task.awaiting_confirmation} data-schedule-run-now
        onClick={startRun}>
        {busy === "run" || running ? <Spinner /> : null}{running ? t("schedule.runningNow") : t("schedule.runNow")}
      </Button>
      {!paused && canToggle ? statusButton("ghost") : null}
      {extraActions}
      {canDelete ? <DropdownMenu>
        <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" aria-label={t("schedule.moreActions", { title })} disabled={blocked}><MoreHorizontalIcon /></Button></DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem disabled={running} onSelect={() => { setError(null); setConfirming(true); }}>{running ? t("schedule.deleteWhileRunning") : t("schedule.deleteEllipsis")}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu> : null}
    </div>
    {prompt}
    {task.kind === "learning" ? null : <dl className="schedule-delivery">
      {!(task.trigger && !task.replaces) && task.terms && <div><dt>{t("schedule.checks")}</dt><dd>{task.terms}</dd></div>}
      {!(task.trigger && !task.replaces) && <div><dt>{t("schedule.tellsYou")}</dt><dd>{t(tellsYouKey(task))}</dd></div>}
      <div><dt>{t("schedule.postsTo")}</dt><dd><SelectField compact aria-label={t("schedule.postsTo")} disabled={blocked}
        value={task.delivery?.to === "none" ? "none" : "bot"} onValueChange={value => {
          const to = value as "bot" | "none";
          void act("delivery", () => bridge.scheduledTaskSetDelivery({ loupistId: task.loupist_id, taskId: task.id, expectedRevision: task.revision, to }), t("schedule.statusFailed")).then(ok => { if (ok) onChanged(); });
        }}>
        <SelectItem value="bot">{t("schedule.postBot")}</SelectItem>
        <SelectItem value="none">{t("schedule.postSchedule")}</SelectItem>
      </SelectField></dd></div>
      <div><dt>{t("schedule.notifies")}</dt><dd><SelectField compact aria-label={t("schedule.notifies")} disabled={blocked || task.delivery?.to === "none"}
        value={task.delivery?.notify ?? ""} placeholder={t("schedule.notifyInherited")} onValueChange={value => {
          const notify = value as "now" | "digest" | "off";
          void act("delivery", () => record?.kind === "watchLoud" && notify === "digest" ? dismissAttentionItem(bridge, record) : bridge.scheduledTaskSetDelivery({ loupistId: task.loupist_id, taskId: task.id, expectedRevision: task.revision, notify }), t("schedule.statusFailed")).then(ok => { if (ok) onChanged(); });
        }}>
        <SelectItem value="now" description={t("schedule.notifyNowDetail")}>{t("schedule.notifyNow")}</SelectItem>
        <SelectItem value="digest" description={t("schedule.notifyDigestDetail")}>{t("schedule.notifyDigest")}</SelectItem>
        <SelectItem value="off" description={t("schedule.notifyOffDetail")}>{t("schedule.notifyOff")}</SelectItem>
      </SelectField></dd></div>
    </dl>}
    {error && !confirming ? <p className="inline-error" role="alert">{error}</p> : null}
    {onAskHome ? <div className="schedule-task-change"><Button variant="link" className="schedule-task-ask" onClick={() => onAskHome(t("schedule.changePrompt", { title }))}>{askLabel}</Button></div> : null}
    <Dialog open={confirming} onOpenChange={value => { if (busy !== "delete") setConfirming(value); }}>
      <DialogContent size="sm" className="dialog-form" showCloseButton={busy !== "delete"}>
        <DialogHeader><DialogTitle>{t("schedule.deleteTitle", { title })}</DialogTitle><DialogDescription>{t("schedule.deleteBody")}</DialogDescription></DialogHeader>
        <DialogBody>{error ? <p className="inline-error" role="alert">{error}</p> : null}</DialogBody>
        <DialogFooter>
          <Button variant="outline" autoFocus disabled={busy === "delete"} onClick={() => setConfirming(false)}>{t("schedule.cancel")}</Button>
          <Button variant="destructive" disabled={blocked} data-schedule-delete-confirm
            onClick={() => void act("delete", () => {
              const write = (guard?: AttentionGuard) => bridge.scheduledTaskDelete({ ...identity, expected_revision: task.revision, ...guard });
              return record ? submitAttention(bridge, record, write) : write();
            }, t("schedule.deleteFailed")).then(ok => { if (ok) { setConfirming(false); onDeleted(); } })}>
            {busy === "delete" ? <Spinner /> : null}{t("schedule.delete")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>;
}
