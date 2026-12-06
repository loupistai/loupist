import { BellIcon, BookOpenIcon, ListIcon } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "@/i18n";
import type { LoupistBridge, ScheduledTaskListItem } from "../../types";
import { taskAttentionFor } from "../briefings/taskAttention";
import { attentionKey, isAttentionUnavailable, submitAttention, useAttentionState } from "../../app/useAttention";
import type { AttentionGuard } from "../../contracts/attention";
import { useOnline } from "../../app/useOnline";
import { useBotScheduleTasks } from "../chat/BotScheduleTasks";
import { useUsageSummary } from "../settings/UsageSettings";
import { Button } from "../ui/button";
import { useGo } from "../navigation/Open";
import { assetTasksFor } from "../briefings/assetListing";
import {
  canApproveTrigger,
  localCadenceLabel,
  scheduledTaskTitle,
  taskRowOutcome,
} from "../briefings/scheduledPresentation";

/** Pause belongs on one asset card only when the task covers a single asset. Subjects and trigger asset ids both count. */
function isSingleSubject(task: ScheduledTaskListItem) {
  const ids = new Set<string>();
  for (const subject of task.subjects ?? []) {
    if ("asset" in subject) ids.add(subject.asset);
  }
  const listed = task.trigger?.args.asset_ids;
  if (Array.isArray(listed)) {
    for (const id of listed) if (typeof id === "string" && id) ids.add(id);
  }
  if (ids.size > 1) return false;
  if ((task.subjects?.length ?? 0) > 1) return false;
  return true;
}

export function AssetBotCard({ bridge, loupistId, assetId, hasLines, name, matchNames, subject, loupistName, followed, hasRead, showResearch, onAsk }: {
  bridge: LoupistBridge;
  loupistId: string;
  assetId: string;
  hasLines: boolean;
  name: string;
  matchNames?: readonly (string | null | undefined)[];
  subject: string;
  loupistName: string;
  followed: boolean;
  hasRead: boolean;
  showResearch: boolean;
  onAsk: (text: string) => void;
}) {
  const { t } = useTranslation("briefings");
  const { t: assetText } = useTranslation("assets");
  const go = useGo();
  const online = useOnline();
  const attention = useAttentionState(bridge);
  const { tasks, refresh, unavailable } = useBotScheduleTasks(bridge, loupistId);
  const learningRunning = useUsageSummary(bridge, 1, true)?.allowance.learningRunning === true;
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const attached = tasks ? assetTasksFor(assetId, [...tasks.values()], [name, ...(matchNames ?? [])]) : null;

  const runMutation = (taskId: string, work: () => Promise<unknown>) => {
    setBusy(taskId);
    setError(false);
    void work().then(refresh, () => setError(true)).finally(() => setBusy(null));
  };

  const renderRowAction = (task: ScheduledTaskListItem, singleSubject: boolean) => {
    if (!followed) {
      return go ? <Button type="button" variant="ghost" size="sm" onClick={() => void go({ kind: "schedule", taskId: task.id })}>{t("schedule.open")}</Button> : null;
    }
    const item = taskAttentionFor(attention.items, task);
    const blocked = busy !== null || unavailable
      || Boolean(item && (isAttentionUnavailable(attention.snapshot, item) || attention.submitting.has(attentionKey(item))));
    const request = { loupist_id: loupistId, task_id: task.id, expected_revision: task.revision };
    if (task.awaiting_confirmation) {
      if (item?.kind !== "proposal") return null;
      const pin = task.trigger && !task.replaces ? canApproveTrigger(task.trigger) : null;
      if (!task.trigger || task.replaces || pin) {
        return <Button type="button" size="sm" disabled={blocked} onClick={() => runMutation(task.id, () => submitAttention(bridge, item, guard =>
          pin ? bridge.scheduledTriggerApprove({ ...request, version: pin.version, sha256: pin.sha256, ...guard })
            : bridge.scheduledTaskConfirm({ ...request, ...guard })))}>{t("schedule.turnOn")}</Button>;
      }
      return go ? <Button type="button" variant="outline" size="sm" disabled={blocked} onClick={() => void go({ kind: "schedule", taskId: task.id })}>{t("schedule.review")}</Button> : null;
    }
    if (!singleSubject) {
      return go ? <Button type="button" variant="ghost" size="sm" disabled={blocked} onClick={() => void go({ kind: "schedule", taskId: task.id })}>{t("schedule.open")}</Button> : null;
    }
    if (task.status === "active" || task.status === "paused") {
      const pause = task.status === "active";
      const write = (guard?: AttentionGuard) => bridge.scheduledTaskSetStatus({ ...request, status: pause ? "paused" : "active", ...guard });
      return <Button type="button" variant={pause ? "ghost" : "outline"} size="sm" disabled={blocked}
        onClick={() => runMutation(task.id, () => item ? submitAttention(bridge, item, write) : write())}>{t(pause ? "schedule.pause" : "schedule.resume")}</Button>;
    }
    return null;
  };

  const renderTaskList = (list: ScheduledTaskListItem[]) => (
    <ul className="asset-bot-list">
      {list.map(task => {
        const waiting = taskAttentionFor(attention.items, task)?.kind === "proposal";
        const rowStatus = waiting ? "awaiting" : task.status;
        const singleSubject = isSingleSubject(task);
        const title = scheduledTaskTitle(task.kind, task.title, task.edition, task.preset);
        const outcome = taskRowOutcome(task, learningRunning);
        const summary = <>
          <span className="asset-bot-heading">
            <strong title={title}>{title}</strong>
            {waiting
              ? <span className="asset-bot-awaiting">{t(task.replaces ? "schedule.status.updateAwaiting" : "schedule.status.awaiting")}</span>
              : task.trigger?.state === "failing"
                ? <span className="asset-bot-tag" data-tone="negative">{t("schedule.check.stoppedShort")}</span>
                : task.status === "paused"
                  ? <span className="asset-bot-tag">{t("schedule.status.paused")}</span>
                  : null}
            {!singleSubject ? <span className="asset-bot-tag">{t("schedule.assetBot.shared")}</span> : null}
          </span>
          <span className="briefings-meta">{localCadenceLabel(task.schedule)}</span>
          {outcome ? <span className="briefings-meta asset-bot-outcome" data-task-outcome data-failed={outcome.failed || undefined}>{outcome.text}</span> : null}
        </>;
        return <li key={task.id} className="asset-bot-row" data-asset-task={task.id} data-kind={task.kind} data-status={rowStatus}>
          {go
            ? <button type="button" className="asset-bot-summary" onClick={() => void go({ kind: "schedule", taskId: task.id })}>{summary}</button>
            : <div className="asset-bot-summary">{summary}</div>}
          <div className="asset-bot-action">{renderRowAction(task, singleSubject)}</div>
        </li>;
      })}
    </ul>
  );

  return <section className="asset-card asset-bot-card" aria-label={assetText("assetPage.bot.title", { loupist: loupistName })} data-followed={followed}>
    <h2 className="asset-card-title">{assetText("assetPage.bot.title", { loupist: loupistName })}</h2>
    <div className="asset-bot-suggestions">
      <Button variant="ghost" size="sm" onClick={() => onAsk(subject + " " + assetText("assetPage.ask.recent"))}>
        <ListIcon aria-hidden="true" />{assetText("assetPage.ask.recent")}
      </Button>
      {showResearch ? <Button variant="ghost" size="sm" onClick={() => onAsk(hasRead
        ? subject + " " + assetText("assetPage.ask.checkRead") : assetText("assetPage.ask.learnDriversPrompt", { subject }))}>
        <BookOpenIcon aria-hidden="true" />{assetText(hasRead ? "assetPage.ask.checkRead" : "assetPage.ask.learnDrivers")}
      </Button> : null}
      {followed ? <Button variant="ghost" size="sm" data-testid="asset-schedule-draft"
        onClick={() => onAsk(t(hasLines ? "schedule.assetBot.starterLinesPrompt" : "schedule.assetBot.starterMovesPrompt", { subject }))}>
        <BellIcon aria-hidden="true" />{assetText(hasLines ? "assetPage.bot.scheduleLines" : "assetPage.bot.scheduleMoves")}
      </Button> : <p className="briefings-meta">{assetText("assetPage.bot.followFirst")}</p>}
    </div>
    <p className="briefings-meta">{assetText("assetPage.bot.note")}</p>
    <h3 className="asset-bot-tasks">{assetText("assetPage.bot.tasks")}</h3>
    {attached && (attached.length ? renderTaskList(attached) : <p className="briefings-meta">{assetText("assetPage.bot.noTasks")}</p>)}
    {followed && !online ? <p className="briefings-meta asset-bot-offline">{t("schedule.assetBot.offline")}</p> : null}
    {error ? <p role="alert" className="inline-error">{t("schedule.statusFailed")}</p> : null}
  </section>;
}
