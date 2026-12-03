import { ResolutionTime } from "./ResolutionTime";
import { useLayoutEffect, useMemo, useState } from "react";
import { useTranslation } from "@/i18n";
import { Message, MessageContent } from "@/components/ai-elements/message";
import { formatLearningSubjectLabels, learningHandoffSubjectStart, verifiedLearningHandoff } from "../../chat/learningHandoff";
import { assetTicker } from "../../contracts/assets";
import type { HandoffOutcome, TaskSubject } from "../../contracts/generated";
import type { ChatMessage, LoupistBridge } from "../../types";
import { useAssetNames } from "../assets/assetName";
import { currentVisit, useCurrentVisit } from "../../app/loupistVisit";
import { useChatExecution } from "./ChatExecutionContext";
import "@/styles/bot-cards.css";

type Props = {
  message: ChatMessage;
  prompt: string | null;
  loupistId: string;
  sourceMessageId?: string;
  bridge?: LoupistBridge;
  /** Pre-resolved display model shared with Copy / Copy as Markdown when rendered from ChatMessageCard. */
  resolved?: ResolvedLearningHandoff;
  outcome?: HandoffOutcome;
  settledAt?: number;
};

type Verified = NonNullable<Awaited<ReturnType<typeof verifiedLearningHandoff>>>;
type AssetRows = Awaited<ReturnType<LoupistBridge["assetsList"]>>;

export type ResolvedLearningHandoff = {
  request: string | null;
  subjects: readonly TaskSubject[];
  subjectLabels: string;
  assetNames: ReadonlyMap<string, string>;
};

export function useResolvedLearningHandoff(
  enabled: boolean,
  message: ChatMessage,
  prompt: string | null,
  loupistId: string,
  sourceMessageId?: string,
  bridge?: LoupistBridge,
): ResolvedLearningHandoff {
  useTranslation("chat");
  const scope = useChatExecution();
  const visit = useCurrentVisit(loupistId)?.id;
  const lookupScope = JSON.stringify([loupistId, scope?.threadId, scope?.active, visit]);
  const typed = enabled ? message.learning_question : undefined;
  const at = enabled && !typed && prompt !== null ? learningHandoffSubjectStart(prompt) : -1;
  const legacyKey = JSON.stringify([lookupScope, message.id, sourceMessageId, prompt]);
  const [verified, setVerified] = useState<{ key: string; post: Verified }>();
  const [assetRows, setAssetRows] = useState<{ scope: string; bridge: LoupistBridge; rows: AssetRows }>();

  // Legacy pre-v0.1.11 verification runs only when the typed record is absent.
  useLayoutEffect(() => {
    if (!enabled || scope?.active === false || typed || prompt === null || at < 0 || !sourceMessageId) return;
    let live = true;
    void verifiedLearningHandoff(prompt, at, message.id, loupistId, sourceMessageId).then((post) => {
      if (live && post && currentVisit(loupistId)?.id === visit) setVerified({ key: legacyKey, post });
    }).catch(() => undefined);
    return () => { live = false; };
  }, [at, enabled, legacyKey, loupistId, message.id, prompt, scope?.active, sourceMessageId, typed, visit]);

  const currentLegacy = enabled && !typed && verified?.key === legacyKey ? verified.post : undefined;
  const subjects: readonly TaskSubject[] = useMemo(
    () => (enabled ? (typed?.subjects ?? currentLegacy?.subjects ?? []) : []),
    [enabled, typed?.subjects, currentLegacy?.subjects],
  );
  const hasAssets = enabled && subjects.some((subject) => "asset" in subject);

  // Resolve asset labels independently of whether the card renders so first paint is never blocked.
  useLayoutEffect(() => {
    if (!hasAssets || !bridge || scope?.active === false) return;
    let live = true;
    void bridge.assetsList({ loupistId }).then((rows) => {
      if (live && currentVisit(loupistId)?.id === visit) setAssetRows({ scope: lookupScope, bridge, rows });
    }).catch(() => undefined);
    return () => { live = false; };
  }, [bridge, hasAssets, lookupScope, loupistId, scope?.active, visit]);

  const rows = useMemo(
    () => (enabled && assetRows?.scope === lookupScope && assetRows.bridge === bridge ? assetRows.rows : []),
    [enabled, assetRows, bridge, lookupScope],
  );
  const nameOf = useAssetNames(bridge, loupistId, rows.length > 0);
  const assetNames = useMemo(() => new Map(rows.map((row) => [row.assetId, nameOf({
    name: row.name, assetId: row.assetId, symbol: assetTicker(row) ?? undefined, market: row.reference?.exchange,
  })])), [rows, nameOf]);
  const subjectLabels = formatLearningSubjectLabels(subjects, assetNames);

  // Synchronous first-paint rendering: typed records always render directly; legacy records
  // never paint raw candidate suffixes and cleanly omit unverifiable fields until verified.
  const request = !enabled
    ? null
    : typed
      ? typed.request.trim()
      : currentLegacy
        ? currentLegacy.request
        : prompt !== null && at < 0
          ? prompt
          : null;

  return { request, subjects, subjectLabels, assetNames };
}

export function handoffStatusKey(outcome?: HandoffOutcome) {
  switch (outcome) {
    case "proposed": return "learningHandoff.proposed";
    case "active": return "messageSchedules.active";
    case "paused": return "messageSchedules.paused";
    case "completed": return "messageSchedules.completed";
    case "declined": return "messageSchedules.notTurnedOn";
    case "deleted": return "messageSchedules.deleted";
    case "expired": return "messageSchedules.expired";
  }
}

export function HandoffStatus({ outcome, at }: { outcome?: HandoffOutcome; at?: number }) {
  const { t } = useTranslation("chat");
  const key = handoffStatusKey(outcome);
  return key ? <><span className="handoff-post-status" data-handoff-outcome={outcome}>{t(key)}</span> <ResolutionTime at={at} /></> : null;
}

export function LearningHandoffPost({ message, prompt, loupistId, sourceMessageId, bridge, resolved, outcome, settledAt }: Props) {
  const { t } = useTranslation("chat");
  const localResolved = useResolvedLearningHandoff(!resolved, message, prompt, loupistId, sourceMessageId, bridge);
  const model = resolved ?? localResolved;

  return <Message from="assistant" className="max-w-full" data-turn-item="prose">
    <MessageContent className="message-content overflow-visible" data-tone="answer">
      <strong>{t("learningHandoff.title")}</strong>
      {model.request ? <p className="message-user-text">{model.request}</p> : null}
      {model.subjectLabels ? <p className="message-user-text">{t("learningHandoff.subjects", { subjects: model.subjectLabels })}</p> : null}
      {handoffStatusKey(outcome) ? <div><HandoffStatus outcome={outcome} at={settledAt} /></div> : outcome === "pending" && <p>{t("learningHandoff.question")}</p>}
    </MessageContent>
  </Message>;
}
