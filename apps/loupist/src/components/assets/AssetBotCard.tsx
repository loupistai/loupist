import { useEffect, useState } from "react";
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

type AssetInfo = {
  name: string;
  followed: boolean;
  ticker: string | null;
  exchange: string | null;
};

function formatSubject(displayName: string, ticker: string | null, exchange: string | null) {
  if (!ticker) return displayName;
  return `${displayName} (${exchange ? `${ticker}, ${exchange}` : ticker})`;
}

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

export function AssetBotCard({ bridge, loupistId, assetId, hasLines, name, followed: followedProp }: {
  bridge: LoupistBridge;
  loupistId: string;
  assetId: string;
  hasLines: boolean;
  /** The page already knows an unfollowed asset; the followed list does not include it. */
  name?: string;
  followed?: boolean;
}) {
  const { t } = useTranslation("briefings");
  const go = useGo();
  const online = useOnline();
  const attention = useAttentionState(bridge);
  const { tasks, refresh, unavailable } = useBotScheduleTasks(bridge, loupistId);
  const learningRunning = useUsageSummary(bridge, 1, true)?.allowance.learningRunning === true;
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [asset, setAsset] = useState<AssetInfo | null>(null);

  useEffect(() => {
    let live = true;
    void bridge.assetsList({ loupistId }).then(rows => {
      const row = rows.find(item => item.assetId === assetId);
      if (!live) return;
      setAsset(row
        ? {
            name: row.name,
            followed: row.followedAtMs !== null,
            ticker: row.reference?.ticker?.trim() || null,
            exchange: row.reference?.exchange?.trim() || null,
          }
        : { name: "", followed: true, ticker: null, exchange: null });
    }).catch(() => {
      if (live) setAsset({ name: "", followed: true, ticker: null, exchange: null });
    });
    return () => { live = false; };
  }, [bridge, loupistId, assetId]);

  const followed = followedProp ?? asset?.followed !== false;
  const resolvedName = name?.trim() || asset?.name?.trim() || "";
  const displayName = resolvedName || t("schedule.learning.thisAsset");
  const subject = formatSubject(displayName, asset?.ticker ?? null, asset?.exchange ?? null);
  const attached = tasks ? assetTasksFor(assetId, [...tasks.values()], resolvedName || null) : null;

  const delegate = (text: string) => {
    if (!go) return;
    void go({ kind: "ask-bot", text });
  };

  const runMutation = (taskId: string, work: () => Promise<unknown>) => {
    setBusy(taskId);
    setError(false);
    void work().then(refresh, () => setError(true)).finally(() => setBusy(null));
  };

  const renderDelegateButton = (variant: "outline" | "ghost") => (
    go ? <Button
      type="button"
      variant={variant}
      size="sm"
      className="asset-bot-delegate"
      data-asset-delegate
      onClick={() => delegate(t("schedule.assetBot.delegatePrompt", { subject }))}
    >
      {t("schedule.assetBot.delegate")}
    </Button> : null
  );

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

  return <section className="asset-card asset-bot-card" aria-label={t("schedule.botOnAsset")} data-followed={followed ? "true" : "false"}>
    <h2 className="asset-card-title">{t("schedule.botOnAsset")}</h2>
    {attached === null ? (
      followed ? <div className="asset-bot-foot">{renderDelegateButton("outline")}</div> : null
    ) : !followed ? (
      <>
        {attached.length > 0 ? renderTaskList(attached) : null}
        <p className="briefings-meta asset-bot-unfollowed">{t("schedule.assetBot.unfollowed", { name: displayName })}</p>
      </>
    ) : attached.length === 0 ? (
      <>
        <p className="briefings-meta asset-bot-empty">{t("schedule.assetBot.empty", { name: displayName })}</p>
        {go ? <>
          <div className="asset-bot-cta">{renderDelegateButton("outline")}</div>
          <ul className="asset-bot-starters" aria-label={t("schedule.assetBot.startersLabel")}>
            <li>
              <Button type="button" variant="ghost" size="sm" className="asset-bot-starter"
                onClick={() => delegate(t("schedule.assetBot.starterMovesPrompt", { subject }))}>
                {t("schedule.assetBot.starterMoves")}
              </Button>
            </li>
            <li>
              <Button type="button" variant="ghost" size="sm" className="asset-bot-starter"
                onClick={() => delegate(t(hasLines ? "schedule.assetBot.starterLinesPrompt" : "schedule.assetBot.starterLearnPrompt", { subject }))}>
                {t(hasLines ? "schedule.assetBot.starterLines" : "schedule.assetBot.starterLearn")}
              </Button>
            </li>
          </ul>
        </> : null}
      </>
    ) : (
      <>
        {renderTaskList(attached)}
        {go ? <div className="asset-bot-foot">{renderDelegateButton("ghost")}</div> : null}
      </>
    )}
    {followed && !online ? <p className="briefings-meta asset-bot-offline">{t("schedule.assetBot.offline")}</p> : null}
    {error ? <p role="alert" className="inline-error">{t("schedule.statusFailed")}</p> : null}
  </section>;
}
