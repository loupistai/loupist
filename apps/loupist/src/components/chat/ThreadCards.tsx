import { dismissAttentionItem } from "../../app/attentionActions";
import { submitAttention } from "../../app/useAttention";
import { useAttentionRecord } from "./attentionRecord";
import { useState } from "react";
import { formatDateTime, formatDay } from "@/i18n/format";
import { useTranslation } from "@/i18n";
import type { ChatMessage, LoupistBridge } from "../../types";
import type { HomeAsk, HomeOffer } from "../../contracts/chat";
import { Button } from "../ui/button";
import { ResolutionTime } from "./ResolutionTime";
import { BotPostBody } from "./BotPost";
import "@/styles/bot-cards.css";

export function offerPresetLabel(preset: HomeOffer["preset"]) {
  switch (preset) {
    case "filings-and-results": return "schedule.filings" as const;
    case "thesis-lines": return "schedule.lines" as const;
    case "results-follow-up": return "schedule.results" as const;
    case "week-in-review": return "schedule.week" as const;
    case "price-move": return "schedule.priceMoves" as const;
    case "fact-changes": return "schedule.factChanges" as const;
    case "asset-daily": return "schedule.learning.trackDaily" as const;
    default: return "schedule.kind.custom" as const;
  }
}

export function ThreadCards({ message, bridge, loupistId, loupistName, host }: {
  message: ChatMessage;
  bridge?: LoupistBridge;
  loupistId: string;
  loupistName: string;
  /** The message is only the card, so it carries the Loupist's face. */
  host?: boolean;
}) {
  const cards = <>
    {message.offers?.map(offer => <OfferCard key={JSON.stringify([loupistId, offer.id])} offer={offer} bridge={bridge} loupistId={loupistId} />)}
    {message.ask ? <AskCard key={JSON.stringify([loupistId, message.ask.id])} ask={message.ask} bridge={bridge} loupistId={loupistId} /> : null}
  </>;
  if (!host) return cards;
  return <BotPostBody loupistName={loupistName} at={Date.parse(message.created_at)}>{cards}</BotPostBody>;
}

export function OfferCard({ offer, bridge, loupistId }: { offer: HomeOffer; bridge?: LoupistBridge; loupistId: string }) {
  const { t } = useTranslation("briefings");
  const { t: chatT } = useTranslation("chat");
  const { item, resolved, busy, key } = useAttentionRecord(bridge, loupistId, "offer", offer.id, { atMs: offer.createdAtMs });
  const [error, setError] = useState(false);
  const committed = resolved?.item.offer;
  offer = item?.offer ?? (committed?.taskId || committed?.dismissed ? committed : offer);
  const state = item ? "open" : offer.taskId ? "on" : offer.dismissed || resolved?.disposition === "declined" ? "dismissed" : "recorded";
  const expired = !item && resolved?.disposition === "expired";
  const act = async (action: "accept" | "dismiss") => {
    if (!bridge || !item || busy || (action === "accept" && offer.dismissalPending)) return;
    setError(false);
    try {
      if (action === "accept") await submitAttention(bridge, item, guard => bridge.botOfferAccept({ loupistId, offerId: offer.id, ...guard }));
      else await dismissAttentionItem(bridge, item);
    } catch { setError(true); }
  };
  return <section className="bot-card" data-offer={offer.id} data-attention-key={key} tabIndex={-1} aria-label={t("standing.offer")}>
    <div className="bot-card-kicker"><span className="bot-card-tag">{t("standing.offer")}</span></div>
    <h3>{t(offerPresetLabel(offer.preset))} · {offer.assetName}</h3>
    <p>{offer.reason}</p>
    {offer.resultsDate && <p className="briefings-meta">
      <time dateTime={offer.resultsDate}>{formatDay(offer.resultsDate)}</time>
      {offer.runAtMs != null && <> · <span>{chatT("messageSchedules.nextRun", { date: formatDateTime(offer.runAtMs) })}</span></>}
    </p>}
    {expired ? <p className="briefings-meta">{t("standing.expired")}</p>
      : state === "on" ? <p className="briefings-meta">{chatT("messageSchedules.active")}</p>
      : state === "dismissed" ? <p className="briefings-meta">{chatT("messageSchedules.notTurnedOn")}</p>
      : state === "open" && <div className="thread-alert-actions">
        <Button size="sm" disabled={busy || offer.dismissalPending} onClick={() => void act("accept")}>{t("schedule.turnOn")}</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act("dismiss")}>{offer.dismissalPending ? t("retry") : t("standing.notNow")}</Button>
      </div>}
    {!item && <ResolutionTime at={resolved?.atMs ?? offer.resolvedAtMs} />}
    {error ? <p className="inline-error" role="alert">{t("schedule.statusFailed")}</p> : null}
  </section>;
}

export function AskCard({ ask, bridge, loupistId }: { ask: HomeAsk; bridge?: LoupistBridge; loupistId: string }) {
  const { t } = useTranslation("briefings");
  const { t: chatT } = useTranslation("chat");
  const { item, resolved, busy, key } = useAttentionRecord(bridge, loupistId, "ask", ask.id, { atMs: ask.createdAtMs });
  const [error, setError] = useState(false);
  const committed = resolved?.item.ask;
  ask = item?.ask ?? (committed && (committed.choice !== undefined || committed.dismissed) ? committed : ask);
  const choice = item ? null : ask.choice ?? null;
  const dismissed = !item && (ask.dismissed || resolved?.disposition === "declined");
  const expired = !item && resolved?.disposition === "expired";
  const pick = async (index: number) => {
    if (!bridge || !item || busy) return;
    setError(false);
    try {
      await submitAttention(bridge, item, guard => bridge.botAskAnswer({ loupistId, askId: ask.id, choice: index, ...guard }));
    } catch { setError(true); }
  };
  return <section className="bot-card" data-ask={ask.id} data-attention-key={key} tabIndex={-1} data-ask-state={dismissed ? "dismissed" : choice !== null ? "chosen" : expired ? "expired" : item ? "open" : "recorded"} aria-label={t("standing.ask")}>
    <div className="bot-card-kicker"><span className="bot-card-tag">{t("standing.ask")}</span></div>
    <h3>{ask.question}</h3>
    {dismissed ? <p className="briefings-meta">{chatT("messageSchedules.notTurnedOn")}</p>
      : expired ? <p className="briefings-meta">{t("standing.expired")}</p> : (item || choice !== null) && <div className="thread-alert-actions">
      {ask.options.map((option, index) => <Button key={option.label} size="sm" variant={choice === index || (choice === null && index === ask.recommended) ? "default" : "outline"} disabled={choice !== null || busy} onClick={() => void pick(index)}>
        {option.label}{index === ask.recommended ? ` · ${t("standing.recommended")}` : ""}
      </Button>)}
    </div>}
    {!dismissed && choice !== null ? <p className="briefings-meta">{t("standing.chosen", { choice: ask.options[choice]?.label ?? "" })}</p> : null}
    {!item && <ResolutionTime at={resolved?.atMs ?? ask.resolvedAtMs} />}
    {!dismissed && choice === null && error ? <p className="inline-error" role="alert">{t("schedule.statusFailed")}</p> : null}
  </section>;
}
