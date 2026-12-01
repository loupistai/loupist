import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "@/i18n";
import { Message, MessageContent } from "@/components/ai-elements/message";
import { formatLearningSubjectLabels, learningHandoffSubjectStart, verifiedLearningHandoff } from "../../chat/learningHandoff";
import { assetTicker } from "../../contracts/assets";
import type { TaskSubject } from "../../contracts/generated";
import type { ChatMessage, LoupistBridge } from "../../types";
import { useAssetNames } from "../assets/assetName";

type Props = {
  message: ChatMessage;
  prompt: string | null;
  loupistId: string;
  sourceMessageId?: string;
  bridge?: LoupistBridge;
  /** Pre-resolved display model shared with Copy / Copy as Markdown when rendered from ChatMessageCard. */
  resolved?: ResolvedLearningHandoff;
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
  const typed = enabled ? message.learning_question : undefined;
  const at = enabled && !typed && prompt !== null ? learningHandoffSubjectStart(prompt) : -1;
  const legacyKey = JSON.stringify([loupistId, message.id, sourceMessageId, prompt]);
  const [verified, setVerified] = useState<{ key: string; post: Verified }>();
  const [assetRows, setAssetRows] = useState<{ owner: string; rows: AssetRows }>();

  // Legacy pre-v0.1.11 verification runs only when the typed record is absent.
  useEffect(() => {
    if (!enabled || typed || prompt === null || at < 0 || !sourceMessageId) return;
    let live = true;
    void verifiedLearningHandoff(prompt, at, message.id, loupistId, sourceMessageId).then((post) => {
      if (live && post) setVerified({ key: legacyKey, post });
    }).catch(() => undefined);
    return () => { live = false; };
  }, [at, enabled, legacyKey, loupistId, message.id, prompt, sourceMessageId, typed]);

  const currentLegacy = enabled && !typed && verified?.key === legacyKey ? verified.post : undefined;
  const subjects: readonly TaskSubject[] = useMemo(
    () => (enabled ? (typed?.subjects ?? currentLegacy?.subjects ?? []) : []),
    [enabled, typed?.subjects, currentLegacy?.subjects],
  );
  const hasAssets = enabled && subjects.some((subject) => "asset" in subject);

  // Resolve asset labels independently of whether the card renders so first paint is never blocked.
  useEffect(() => {
    if (!hasAssets || !bridge) return;
    let live = true;
    void bridge.assetsList({ loupistId }).then((rows) => {
      if (live) setAssetRows({ owner: loupistId, rows });
    }).catch(() => undefined);
    return () => { live = false; };
  }, [bridge, hasAssets, loupistId]);

  const rows = useMemo(
    () => (enabled && assetRows?.owner === loupistId ? assetRows.rows : []),
    [enabled, assetRows, loupistId],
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

export function LearningHandoffPost({ message, prompt, loupistId, sourceMessageId, bridge, resolved }: Props) {
  const { t } = useTranslation("chat");
  const localResolved = useResolvedLearningHandoff(!resolved, message, prompt, loupistId, sourceMessageId, bridge);
  const model = resolved ?? localResolved;

  return <Message from="assistant" className="max-w-full" data-turn-item="prose">
    <MessageContent className="message-content overflow-visible" data-tone="answer">
      <strong>{t("learningHandoff.title")}</strong>
      {model.request ? <p className="message-user-text">{model.request}</p> : null}
      {model.subjectLabels ? <p className="message-user-text">{t("learningHandoff.subjects", { subjects: model.subjectLabels })}</p> : null}
      <p>{t("learningHandoff.question")}</p>
    </MessageContent>
  </Message>;
}
