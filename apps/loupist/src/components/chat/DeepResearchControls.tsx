import i18n, { useTranslation } from "@/i18n";
import { formatNumber } from "@/i18n/format";
import { ChevronDownIcon, FileTextIcon, PanelRightOpenIcon, PlayIcon, SparklesIcon, SquareIcon, TelescopeIcon, XIcon } from "lucide-react";
import { useId, type ReactNode } from "react";
import type { ChatArtifactRef } from "../../types";
import { clockLabel, useNow } from "../../chat/runStatus";
import { useGo } from "../navigation/Open";
import { PromptInputActionMenuItem } from "../ai-elements/prompt-input";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import {
  DEEP_RESEARCH_MINUTES, deepAfter, deepResearchChipLabel, deepResearchClock, deepResearchMinutes, deepResearchOptionLabel, limitMinutes,
  type DeepReply, type DeepResearchAvailability, type DeepResearchMinutes, type TurnBudget,
} from "./deepResearch";
import "./deepResearch.css";

const t = i18n.getFixedT(null, "chat");

/**
 * "Deep research" in the composer's + menu. Without an AI account it stays in the
 * menu, disabled, with the reason under its label rather than in a tooltip.
 */
export function DeepResearchMenuItem({ availability, onSelect }: { availability: DeepResearchAvailability; onSelect: () => void }) {
  useTranslation("chat");
  const reasonId = useId();
  const reason = availability.available ? null : availability.reason;
  return <PromptInputActionMenuItem className="composer-deep-item" data-deep-research-item disabled={!availability.available}
    aria-describedby={reason ? reasonId : undefined} onSelect={onSelect}>
    <TelescopeIcon aria-hidden="true" />
    <span className="composer-deep-item-copy"><span>{t("deep.name")}</span>
      <small id={reasonId}>{reason ?? t("deep.menuDetail")}</small></span>
  </PromptInputActionMenuItem>;
}

/**
 * The active Deep research split pill in the composer's bottom toolbar. Its label opens
 * the time limit menu; × returns the message to an ordinary reply.
 */
export function DeepResearchChip({ minutes, onMinutesChange, onRemove }: {
  minutes: DeepResearchMinutes;
  onMinutesChange: (minutes: DeepResearchMinutes) => void;
  onRemove: () => void;
}) {
  useTranslation("chat");
  const label = deepResearchChipLabel(minutes);
  const separator = label.indexOf("·");
  const name = separator > 0 ? label.slice(0, separator).trimEnd() : t("deep.name");
  const duration = separator > 0 ? ` ${label.slice(separator)}` : "";
  const shortDuration = formatNumber(minutes, { style: "unit", unit: "minute", unitDisplay: "narrow" });
  return <div role="group" aria-label={t("deep.name")} className="composer-chip composer-deep-chip" data-kind="deep_research" data-deep-research-chip>
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className="composer-deep-label" aria-label={`${label} · ${t("deep.timeLimit")}`} data-deep-research-minutes>
          <TelescopeIcon aria-hidden="true" />
          <span className="composer-deep-copy">
            <span className="composer-deep-name">{name}</span>
            {duration ? <span className="composer-deep-duration">{duration}</span> : null}
            <span className="composer-deep-duration-short">{shortDuration}</span>
          </span>
          <ChevronDownIcon aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" sideOffset={8}>
        <DropdownMenuLabel>{t("deep.timeLimit")}</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={String(minutes)} onValueChange={(value) => onMinutesChange(deepResearchMinutes(Number(value)))}>
          {DEEP_RESEARCH_MINUTES.map((option) => <DropdownMenuRadioItem key={option} value={String(option)} data-deep-research-option={option}>
            {deepResearchOptionLabel(option)}
          </DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
    <button type="button" aria-label={t("deep.remove")} data-deep-research-remove onClick={onRemove}><XIcon aria-hidden="true" /></button>
  </div>;
}

/**
 * The session header while a deep research reply runs: elapsed time against the limit,
 * the reply's usual activity steps (passed in) and Stop. Past the limit the clock says
 * the reply is finishing with what it has.
 */
export function DeepResearchHeader({ budget, stopping = false, waiting = false, planPath, onJumpToWaiting, onStop, children }: {
  budget: TurnBudget;
  /** Stop was pressed and the host has not confirmed yet. */
  stopping?: boolean;
  /** A QuestionCard or ApprovalCard is waiting for the user's answer. */
  waiting?: boolean;
  /** Live qualifying plan path while research is running. */
  planPath?: string;
  /** Scroll/focus the active waiting card without duplicating Needs you. */
  onJumpToWaiting?: () => void;
  onStop: () => void;
  /** The usual activity steps of the running reply. */
  children?: ReactNode;
}) {
  useTranslation("chat");
  const now = useNow(budget.pausedAtMs == null, budget.elapsedMs != null);
  const clock = deepResearchClock(budget, now);
  const limit = formatNumber(limitMinutes(budget.limitMs));
  return <section className="deep-research-header" data-deep-research-header data-over-limit={clock.overLimit || undefined} data-waiting={waiting || undefined} data-paused={clock.paused || undefined} aria-label={t("deep.name")}>
    <div className="deep-research-header-row">
      <TelescopeIcon aria-hidden="true" />
      <span className="deep-research-header-title">{t("deep.name")}</span>
      <span className="deep-research-header-status">
        <span className="deep-research-header-clock" data-deep-research-clock role="timer">
          {clock.overLimit
            ? t("deep.header.finishing")
            : clock.paused
              ? t("deep.header.paused", { elapsed: clockLabel(clock.elapsedMs), limit })
              : t("deep.header.elapsed", { elapsed: clockLabel(clock.elapsedMs), limit })}
        </span>
        {waiting ? (
          onJumpToWaiting ? (
            <button type="button" className="deep-research-header-waiting" data-deep-research-waiting onClick={onJumpToWaiting}>
              {t("deep.header.waiting")}
            </button>
          ) : (
            <span className="deep-research-header-waiting" data-deep-research-waiting>{t("deep.header.waiting")}</span>
          )
        ) : null}
      </span>
      <div className="deep-research-header-actions">
        {planPath ? <DeepResearchPlanLink path={planPath} /> : null}
        <Button type="button" variant="outline" size="sm" className="deep-research-stop" data-deep-research-stop disabled={stopping} aria-disabled={stopping}
          onClick={onStop}><SquareIcon aria-hidden="true" />{t("deep.header.stop")}</Button>
      </div>
    </div>
    <div className="deep-research-header-meter" aria-hidden="true"><span style={{ inlineSize: `${clock.fraction * 100}%` }} /></div>
    {children ? <div className="deep-research-header-steps">{children}</div> : null}
  </section>;
}

/** Beside the plan question: opens the plan file in the side panel. */
export function DeepResearchPlanLink({ path }: { path: string }) {
  useTranslation("chat");
  const go = useGo();
  if (!go) return null;
  return <Button type="button" variant="ghost" size="sm" className="deep-research-plan-link" data-deep-research-plan title={path}
    onClick={() => go({ kind: "file", path })}>
    <PanelRightOpenIcon aria-hidden="true" />{t("deep.plan.open")}
  </Button>;
}

/**
 * Under a stored deep research reply: what it ended as, and what comes next. After
 * `finished`, the report card and Keep learning about this; after `limit`, `stopped`
 * or `failed`, Continue with the same time again. An action shows only where the
 * surface gives it a handler.
 */
export function DeepResearchAfter({ deep, report, chatId, planPath, continueBlocked, keepLearningBlocked, onContinue, onKeepLearning }: {
  deep: DeepReply;
  /** The Markdown document the research delivered, when it delivered one. */
  report?: ChatArtifactRef;
  /** Producing chat thread id so historical report opens carry exact producerThreadId + pinned revision. */
  chatId?: string;
  planPath?: string;
  /** Why Continue cannot go now (a reply running, no AI account); it stays visible, disabled. */
  continueBlocked?: string;
  /** Why Keep learning cannot ask Bot now (no AI account, Memory off); it stays visible, disabled. */
  keepLearningBlocked?: string;
  onContinue?: (minutes: number) => void;
  onKeepLearning?: () => void;
}) {
  useTranslation("chat");
  const go = useGo();
  const reasonId = useId();
  const learnReasonId = useId();
  const after = deepAfter(deep);
  const showStatus = !after.finished;
  const hasActions = Boolean((after.continueMinutes !== null && onContinue) || ((report || after.finished) && onKeepLearning) || planPath);
  if (!showStatus && !report && !hasActions) return null;
  return <section className="deep-research-after" data-deep-research-after data-outcome={after.outcome} aria-label={t("deep.name")}>
    {showStatus ? <p className="deep-research-after-status" data-deep-research-status>{t(`deep.after.${after.outcome}`, { minutes: formatNumber(limitMinutes(deep.limitMs)) })}</p> : null}
    {report ? <div className="deep-research-report" data-deep-research-report>
      <FileTextIcon aria-hidden="true" />
      <span className="deep-research-report-copy"><span className="deep-research-report-kicker">{t(deep.outcome === "stopped" || deep.outcome === "failed" ? "artifactContent.localDraft" : "deep.after.report")}</span><span>{report.title}</span></span>
      {go ? <Button type="button" variant="outline" size="sm" onClick={() => go({ kind: "artifact", artifact: report, threadId: chatId, pinned: true })}>{t("deep.after.openReport")}</Button> : null}
    </div> : null}
    {hasActions ? <div className="deep-research-after-actions">
      {after.continueMinutes !== null && onContinue ? <>
        <Button type="button" size="sm" data-deep-research-continue disabled={Boolean(continueBlocked)} aria-describedby={continueBlocked ? reasonId : undefined}
          onClick={() => onContinue(after.continueMinutes!)}>
          <PlayIcon aria-hidden="true" />{t("deep.after.continue")}
          <span className="deep-research-continue-detail">{t("deep.after.continueDetail", { minutes: formatNumber(after.continueMinutes) })}</span>
        </Button>
        {continueBlocked ? <small id={reasonId} className="deep-research-blocked">{continueBlocked}</small> : null}
      </> : null}
      {(report || after.finished) && onKeepLearning ? <>
        <Button type="button" variant="outline" size="sm" data-deep-research-keep-learning disabled={Boolean(keepLearningBlocked)}
          aria-describedby={keepLearningBlocked ? learnReasonId : undefined} onClick={onKeepLearning}>
          <SparklesIcon aria-hidden="true" />{t("deep.after.keepLearning")}
        </Button>
        {keepLearningBlocked ? <small id={learnReasonId} className="deep-research-blocked">{keepLearningBlocked}</small> : null}
      </> : null}
      {planPath ? <DeepResearchPlanLink path={planPath} /> : null}
    </div> : null}
  </section>;
}
