import { useTranslation } from "@/i18n";
import type { ChatMessage } from "../../types";

export function SaveItemOutcomes({ items }: { items: NonNullable<ChatMessage["itemOutcomes"]> }) {
  const { t } = useTranslation("chat");
  return <ol className="memory-item-outcomes" aria-label={t("memorySaving.outcomes.label")}>
    {items.map(item => {
      const notKept = item.outcome === "moved" || item.outcome === "dependent" || item.outcome === "refused";
      return <li key={JSON.stringify([item.itemRef, item.ordinal])} data-item-outcome={item.outcome}>
        {t(`memorySaving.discardedKind.${item.kind}`)} · {item.title}
        <span> · {notKept ? `${t("memorySaving.notKept")} · ` : ""}{t(`memorySaving.outcomes.${item.outcome}`)}</span>
      </li>;
    })}
  </ol>;
}
