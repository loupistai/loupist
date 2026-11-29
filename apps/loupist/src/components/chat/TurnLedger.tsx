import type { RevealedResult } from "./TurnProvider";
import i18n, { useTranslation } from "@/i18n";
import { useEffect, useId, useMemo, useState } from "react";
import { CheckIcon, ChevronRightIcon } from "lucide-react";
import type { ChatPlan } from "../../types";
import { ChatExecutionProvider, useChatExecution } from "./ChatExecutionContext";
import { TrailGroups } from "./TrailGroups";
import { ReplyCount } from "./replyMotion";
import { useArrived } from "./turnMotion";
import { useConversationScroll } from "../ai-elements/conversation";
import type { TurnSegment } from "../../chat/turnView";
import { withoutIdentifiers } from "../../chat/runStatus";

const t = i18n.getFixedT(null, "chat");

type Props = {
  segment: Extract<TurnSegment, { kind: "ledger" }>;
  revealedResult?: RevealedResult | null;
  focusItemId?: string | null;
  /** The answer's as-of date (`YYYY-MM-DD`). */
  asOf?: string;
};

/** A stored reply's checklist, from before the agent's plan tool was removed. */
function PlanList({ plan }: { plan: ChatPlan }) {
  return (
    <ol className="chat-plan" aria-label={t("chatProgressTimeline.plan")}>
      {plan.items.map((item) => {
        const label = withoutIdentifiers(item.label) || item.label;
        return (
          <li key={item.id} className="chat-plan-item" data-plan-status={item.status} aria-current={item.status === "active" ? "step" : undefined}>
            <div className="chat-plan-row">
              <span className="chat-plan-glyph" aria-hidden="true">{item.status === "done" ? <CheckIcon /> : <span className="chat-plan-dot" />}</span>
              <span className="chat-plan-label" title={label}>{label}</span>
              {item.status === "not_done" ? <span className="chat-plan-note">{t("chatProgressTimeline.notDone")}</span>
                : item.status === "done" ? <span className="sr-only">{t("chatProgressTimeline.planDone")}</span>
                : item.status === "pending" ? <span className="sr-only">{t("chatProgressTimeline.planPending")}</span>
                : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * The reply's step trail (docs/ui/chat-answer.md#the-step-trail): one line that
 * says what was read, computed and kept, what did not work and how long it took,
 * at the same height while the reply runs and once it settles. It is the
 * disclosure for the steps by kind. It never opens by itself.
 */
export function TurnLedger({ segment, revealedResult, focusItemId, asOf }: Props) {
  useTranslation("chat");
  const { ledger, trail, progress, evidence, memoryReads, live } = segment;
  const execution = useChatExecution();
  const conversation = useConversationScroll();
  const arrived = useArrived();
  const detailsId = useId();
  const [expanded, setExpanded] = useState(false);
  const [opening, setOpening] = useState(false);

  useEffect(() => {
    if (revealedResult) setExpanded(true);
  }, [revealedResult]);
  useEffect(() => {
    if (!focusItemId) return;
    const step = progress.items.find((item) => item.id === focusItemId);
    if (step && step.kind !== "commentary") setExpanded(true);
  }, [focusItemId, progress.items]);
  useEffect(() => {
    if (!opening) return;
    const timer = window.setTimeout(() => setOpening(false), 400);
    return () => window.clearTimeout(timer);
  }, [opening]);

  const unlinked = useMemo(() => {
    const linked = new Set(progress.items.flatMap((item) => item.kind === "tool" ? item.resultIds ?? [] : []));
    return evidence.filter((item) => !linked.has(item.id));
  }, [progress.items, evidence]);
  const detailScope = useMemo(() => execution ? { ...execution, active: execution.active && expanded } : null, [execution, expanded]);

  return (
    <section className="chat-progress turn-ledger" data-testid="chat-progress" aria-label={t("chatProgressTimeline.workProgress")} aria-busy={live || undefined}
      data-turn-item="tools" data-live={live || undefined} data-expanded={expanded} data-enter={arrived || undefined}>
      <button
        type="button"
        data-research-summary=""
        className="chat-progress-toggle turn-ledger-toggle" data-testid="chat-progress-toggle"
        aria-expanded={expanded}
        aria-controls={expanded ? detailsId : undefined}
        onClick={() => { conversation?.holdScrollPosition(); setExpanded(!expanded); setOpening(!expanded); }}
      >
        <ChevronRightIcon className="turn-ledger-chevron" aria-hidden="true" />
        <span className="chat-progress-heading turn-ledger-text" data-testid="chat-progress-heading">
          <ReplyCount value={ledger.settled ? `settled:${ledger.text}` : `live:${ledger.text}`} dwell={false}>{ledger.text}</ReplyCount>
        </span>
      </button>
      {expanded ? (
        <ChatExecutionProvider value={detailScope}>
          <div id={detailsId} className="chat-progress-items" data-opening={opening || undefined}>
            <TrailGroups trail={trail} variant="ledger" asOf={asOf} revealedResult={revealedResult} focusItemId={focusItemId} memoryReads={memoryReads} unlinked={unlinked}>
              {progress.plan ? <PlanList plan={progress.plan} /> : null}
            </TrailGroups>
          </div>
        </ChatExecutionProvider>
      ) : null}
    </section>
  );
}
