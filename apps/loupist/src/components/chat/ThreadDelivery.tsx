import { useContext, useState } from "react";
import { useChatExecution } from "./ChatExecutionContext";
import { BotScheduleTasks } from "./BotScheduleTasks";
import { SavedScripts } from "./SavedScripts";
import i18n, { useTranslation } from "@/i18n";
import { useOpen } from "../navigation/Open";
import { RunRecordRemoved } from "../../chat/navigation";
import type { ChatFailureKind, ChatMessage } from "../../types";
import { formatDateTime } from "@/i18n/format";
import { localizeTriggerReading, runNowRefusal, scheduledTaskTitle, skippedSavedKeyLabel, skippedToolNames } from "../briefings/scheduledPresentation";
import { BotPostBody } from "./BotPost";
import { SafeMessageResponse } from "./SafeMessageResponse";
import { withoutCitationLinks } from "../../chat/citedText";
import { MemorySaveWarning } from "./ChatReceipt";
import { ContextTitle, titlePlaceholder } from "../ui/context-title";
import { TurnProvider } from "./TurnProvider";
import "@/styles/bot-cards.css";

const t = i18n.getFixedT(null, "chat");

/** Bot's copy of a Schedule result opens the original run reader. */
export function ThreadDelivery({ message, failureKind, loupistName }: {
  message: ChatMessage;
  failureKind?: ChatFailureKind;
  loupistName: string;
}) {
  useTranslation("chat");
  const open = useOpen();
  const [removed, setRemoved] = useState(false);
  const delivery = message.delivery!;
  const scope = useChatExecution();
  const { tasks, refresh } = useContext(BotScheduleTasks);
  const savedTask = tasks?.get(delivery.task_id);
  const task = savedTask?.loupist_id === scope?.loupistId ? savedTask : undefined;
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const runNow = async () => {
    if (!scope || !task || busy) return;
    setBusy(true); setError(null);
    try {
      await scope.bridge.scheduledTaskRunNow({ loupist_id: task.loupist_id, task_id: task.id });
      refresh?.();
    } catch (cause) { setError(runNowRefusal(cause) ?? i18n.t("briefings:schedule.statusFailed")); }
    finally { setBusy(false); }
  };
  const trigger = delivery.trigger;
  const triggerRunning = trigger?.state === "running";
  const triggerNoExplanation = trigger?.state === "no_explanation";
  const triggerFailed = trigger?.state === "failed";
  const openResult = () => {
    if (!open) return;
    if (trigger?.has_explanation_run === false) {
      void open({ kind: "schedule", taskId: delivery.task_id });
      return;
    }
    void open({ kind: "run", runId: delivery.run_id, taskId: delivery.task_id }).catch((failure: unknown) => {
      if (failure instanceof RunRecordRemoved) setRemoved(true);
    });
  };
  const skippedSavedKeys = skippedSavedKeyLabel(delivery.skipped_saved_keys);
  const finished = delivery.status === "succeeded" && !triggerRunning && !triggerFailed;
  const occurrence = task?.latest_run?.run_id === delivery.run_id ? task.latest_run : undefined;
  const triggerReasonText = trigger?.reason_code
    ? t(`thread.trigger.reason.${trigger.reason_code}`, { defaultValue: trigger.reason ?? "" })
    : !trigger?.explained && trigger?.reason
      ? i18n.t("briefings:schedule.check.noExplanation", { reason: trigger.reason })
      : null;
  const failure = triggerFailed
    ? (triggerReasonText || t("thread.couldNotFinish"))
    : delivery.status === "failed" && failureKind && failureKind !== "other"
      ? t(`thread.failure.${failureKind}`, { defaultValue: t("thread.couldNotFinish") })
      : t("thread.couldNotFinish");
  const skipped = skippedToolNames(occurrence?.skipped_tools ?? []).ordinary;
  const title = scheduledTaskTitle(delivery.task_kind, delivery.task_title, task?.edition, task?.preset);
  const origin = t("thread.scheduleOrigin", { title: titlePlaceholder, time: formatDateTime(delivery.finished_at_ms) });
  // A met check's explanation keeps the answer's citations, which open as they do in the answer.
  const bodyContent = message.content.trim();
  const localizedReading = trigger ? localizeTriggerReading(trigger.reading) : "";
  const duplicatesReading = Boolean(trigger && bodyContent && (bodyContent === trigger.reading.trim() || bodyContent === localizedReading));
  const hasBody = Boolean(bodyContent) && !duplicatesReading;
  const cited = finished && hasBody && !!message.evidence_refs?.length;
  const explanation = hasBody ? <div className="thread-delivery-text" data-delivery-explanation="">
    <SafeMessageResponse text={cited ? message.content : withoutCitationLinks(message.content)} isAnimating={false} expandTables />
  </div> : null;
  return <article className="message assistant thread-delivery" data-bot-post="" data-delivery-run={delivery.run_id} data-status={triggerRunning ? "running" : delivery.status} aria-label={t("thread.deliveryLabel", { title })}>
    <BotPostBody loupistName={loupistName} at={delivery.finished_at_ms}>
      <div className="bot-card">
        <div className="bot-card-kicker"><span className="bot-card-tag" data-tone={finished || triggerRunning ? undefined : "warning"}><ContextTitle template={origin} title={title} /></span></div>
        {trigger && <p className="thread-delivery-source" data-trigger-reading>{i18n.t("briefings:schedule.check.fromYourCheck")}: {localizedReading}
          {trigger.as_of ? ` · ${trigger.as_of}` : ""}
          {trigger.sources.length > 0 ? ` · ${trigger.sources.join(", ")}` : ""}
          {trigger.coalesced ? ` · ${i18n.t("briefings:schedule.check.checkedAfterClosed", { time: formatDateTime(trigger.checked_at_ms) })}` : ""}
          {!triggerRunning && (triggerNoExplanation || (!trigger.state && !trigger.explained)) && triggerReasonText ? ` · ${triggerReasonText}` : ""}
        </p>}
        {/* The result's explanation is the run's answer in Markdown; a card without its evidence shows no citation. */}
        {triggerRunning ? <p className="thread-delivery-text" role="status">{t("thread.trigger.running")}</p>
          : cited ? <TurnProvider message={message} loupistId={scope?.loupistId ?? ""}>{explanation}</TurnProvider>
          : finished ? explanation
          : <p className="thread-delivery-text">{failure}</p>}
        {!finished && !triggerRunning && task?.next_run_at_ms != null && <p className="thread-delivery-source">{t("messageSchedules.nextRun", { date: formatDateTime(task.next_run_at_ms) })}</p>}
        {skipped.length > 0 && <p className="thread-delivery-source">{i18n.t("briefings:skipped", { names: skipped.join(", ") })}</p>}
        {delivery.firstRun && <p className="thread-delivery-source">{t("thread.firstCheck")}</p>}
        {delivery.evidence && <p className="thread-delivery-source">
          <button type="button" className="morning-link" disabled={!open || removed} onClick={openResult}>
            {t("thread.resultEvidence", { figures: delivery.evidence.figuresChecked, sources: delivery.evidence.sources })}
          </button>
          {delivery.evidence.figuresUnmatched > 0 && <span data-tone="warning"> · {t("thread.unmatchedFigures", { count: delivery.evidence.figuresUnmatched })}</span>}
        </p>}
        {delivery.failure_streak && <p className="thread-delivery-source">{t("thread.failureStreak", { count: delivery.failure_streak.count })}</p>}
        {skippedSavedKeys && <p className="thread-delivery-source">{skippedSavedKeys}</p>}
        <MemorySaveWarning reason={delivery.memory_save_skip} items={delivery.discarded_memory_items} />
        {delivery.learned?.scripts?.length
          ? <SavedScripts scripts={delivery.learned.scripts} bridge={scope?.bridge} loupistId={scope?.loupistId ?? ""} />
          : null}
        {open ? <div className="bot-card-foot">
          {!finished && !triggerRunning && task && <button type="button" className="morning-link" disabled={busy || task.latest_run?.status === "running"} onClick={() => void runNow()}>{i18n.t("briefings:schedule.runNow")}</button>}
          {finished && delivery.run_thread_id && <button type="button" className="morning-link" onClick={() => void open({ kind: "chat", threadId: delivery.run_thread_id! })}>{t("thread.askAboutResult")}</button>}
          <span className="bot-card-spacer" />
          {removed ? <p className="thread-delivery-source" role="status">{t("thread.runRemoved")}</p>
            : <button type="button" className="morning-link" onClick={openResult}>{t("thread.open")}</button>}
        </div> : null}
        {error && <p role="alert" className="inline-error">{error}</p>}
      </div>
    </BotPostBody>
  </article>;
}
