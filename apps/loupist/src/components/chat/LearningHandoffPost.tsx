import { useEffect, useState } from "react";
import { useTranslation } from "@/i18n";
import { Message, MessageContent } from "@/components/ai-elements/message";
import { learningHandoffSubjectStart, verifiedLearningHandoff } from "../../chat/learningHandoff";
import { assetTicker } from "../../contracts/assets";
import type { ChatMessage, LoupistBridge } from "../../types";
import { useAssetNames } from "../assets/assetName";
import { subjectChipModel } from "../briefings/scheduledPresentation";

type Props = {
  message: ChatMessage;
  prompt: string | null;
  loupistId: string;
  sourceMessageId?: string;
  bridge?: LoupistBridge;
};

type Verified = NonNullable<Awaited<ReturnType<typeof verifiedLearningHandoff>>>;
type AssetRows = Awaited<ReturnType<LoupistBridge["assetsList"]>>;

export function LearningHandoffPost({ message, prompt, loupistId, sourceMessageId, bridge }: Props) {
  const { t, i18n } = useTranslation("chat");
  const at = prompt === null ? -1 : learningHandoffSubjectStart(prompt);
  const key = JSON.stringify([loupistId, message.id, sourceMessageId, prompt]);
  const [verified, setVerified] = useState<{ key: string; post: Verified; rows: AssetRows }>();
  useEffect(() => {
    if (prompt === null || at < 0 || !sourceMessageId) return;
    let live = true;
    void verifiedLearningHandoff(prompt, at, message.id, loupistId, sourceMessageId).then(async post => {
      if (!live || !post) return;
      const hasAssets = post.subjects.some(subject => "asset" in subject);
      if (hasAssets && !bridge) return;
      const rows = hasAssets && bridge ? await bridge.assetsList({ loupistId }) : [];
      if (live) setVerified({ key, post, rows });
    }).catch(() => undefined);
    return () => { live = false; };
  }, [at, bridge, key, loupistId, message.id, prompt, sourceMessageId]);

  const current = verified?.key === key ? verified : undefined;
  const nameOf = useAssetNames(bridge, loupistId, Boolean(current?.rows.length));
  const names = new Map(current?.rows.map(row => [row.assetId, nameOf({
    name: row.name, assetId: row.assetId, symbol: assetTicker(row) ?? undefined, market: row.reference?.exchange,
  })]));
  const subjects = current?.post.subjects ?? [];
  const { shown } = subjectChipModel(subjects, names, subjects.length);
  const labels = new Intl.ListFormat(i18n.language).format(shown.map(item => item.label));
  return <Message from="assistant" className="max-w-full" data-turn-item="prose">
    <MessageContent className="message-content overflow-visible" data-tone="answer">
      {prompt === null || (at >= 0 && !current) ? <p className="message-user-text">{message.content}</p> : <>
        <strong>{t("learningHandoff.title")}</strong>
        <p className="message-user-text">{current?.post.request ?? prompt}</p>
        {labels && <p className="message-user-text">{t("learningHandoff.subjects", { subjects: labels })}</p>}
        <p>{t("learningHandoff.question")}</p>
      </>}
    </MessageContent>
  </Message>;
}
