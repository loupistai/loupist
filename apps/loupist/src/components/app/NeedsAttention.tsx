import { useLayoutEffect, useRef, useState } from "react";
import { BellIcon, ChevronLeftIcon } from "lucide-react";
import i18n, { useTranslation } from "@/i18n";
import { formatDate, formatNumber } from "@/i18n/format";
import { Button } from "../ui/button";
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from "../ui/dialog";
import { ApprovalCards } from "../chat/ApprovalCard";
import { QuestionCard } from "../chat/QuestionCard";
import { AskCard, OfferCard, offerPresetLabel } from "../chat/ThreadCards";
import { loupistOptionLabel } from "../../lib/loupistFolder";
import { useCurrentVisit } from "../../app/loupistVisit";
import { attentionKey, isAttentionUnavailable, refreshAttention, useAttentionState } from "../../app/useAttention";
import { dismissAttentionItem, undoProposalDecline } from "../../app/attentionActions";
import type { AttentionItem } from "../../contracts/attention";
import type { LoupistBridge, LoupistSummary } from "../../types";
import { humanizeToolName } from "../connections/custom/toolTitle";

const t = i18n.getFixedT(null, "app");
/** Midnight of a YYYY-MM-DD date in local time. */
const localDay = (date: string) => {
  const [year, month, day] = date.slice(0, 10).split("-").map(Number);
  return new Date(year!, (month ?? 1) - 1, day ?? 1).getTime();
};

/** "Friday" within a week ahead, else "Oct 29". */
function dueDay(date: string, days?: number) {
  const due = localDay(date);
  return days !== undefined && days >= 0 && days < 7
    ? formatDate(due, { weekday: "long", year: undefined, month: undefined, day: undefined })
    : formatDate(due, { year: undefined, month: "short", day: "numeric" });
}

export function attentionWhat(item: AttentionItem) {
  switch (item.kind) {
    case "approval": return t("attention.reviewPermission", {
      title: item.connectionName && item.toolName ? `${item.connectionName} · ${humanizeToolName(item.toolName)}` : item.title,
    });
    case "interactiveApproval": {
      const approval = item.approval;
      return approval ? i18n.t(approval.target ? "chat:approvalCard.body" : "chat:approvalCard.bodyNoTarget", {
        tool: humanizeToolName(approval.toolName), connection: approval.connectionName, target: approval.target,
      }) : item.title;
    }
    case "question": return item.question?.question ?? item.title;
    case "savedKeyPermission": return t("attention.savedKeyPermission", { count: item.count ?? 1 });
    case "proposal": return t("attention.proposal", { title: item.title });
    case "taskPaused": return t("attention.taskPaused", { title: item.title });
    case "lineCrossed": return t("attention.lineCrossed", { name: item.title });
    case "offer": return t("attention.offer", { title: item.offer ? `${item.offer.assetName} · ${i18n.t(offerPresetLabel(item.offer.preset), { ns: "briefings" })}` : item.title });
    case "handoffQuestion":
    case "ask": return item.title;
    case "watchQuiet": return t("attention.watchQuiet", { title: item.title });
    case "watchLoud": return t("attention.watchLoud", { title: item.title });
    case "unreadResults": return t("attention.unreadResultsSingle", { count: item.count ?? 1, formattedCount: formatNumber(item.count ?? 1) });
    case "triggerFailing": return t("attention.triggerFailing", { title: item.title });
    case "triggerUpdate": return t("attention.triggerUpdate", { title: item.title });
    case "checkDue": {
      const due = item.dueDate ?? "";
      const days = item.daysUntilDue;
      return t(days !== undefined && days < 0 ? "attention.checkLate" : "attention.checkDue", { day: due ? dueDay(due, days) : "", title: item.title });
    }
    case "accountAttention": {
      const key = item.accountIssue === "needs_reconnect"
        ? "attention.accountNeedsReconnect"
        : item.accountIssue === "plan_limit"
          ? "attention.accountPlanLimit"
          : item.accountIssue === "plan_not_eligible"
            ? "attention.accountPlanNotEligible"
            : item.accountIssue === "out_of_credit"
              ? "attention.accountOutOfCredit"
              : "attention.accountDisconnected";
      return t(key, { name: item.title });
    }
  }
}

export function attentionCountLabel(count: number | null, incomplete = false) {
  if (incomplete) return t("attention.lastKnown", { countLabel: count === null ? "?" : formatNumber(count) });
  return count === null ? t("shell.needsAttention") : t("attention.count", { formattedCount: formatNumber(count) });
}

export function NeedsAttention({ count, compact = false, incomplete = false, onOpen }: { count: number | null; incomplete?: boolean; compact?: boolean; onOpen: () => void }) {
  useTranslation(["app", "briefings"]);
  const label = attentionCountLabel(count, incomplete);
  return <button type="button" className="needs-attention" data-attention-entry data-compact={compact || undefined}
    aria-haspopup="dialog" aria-label={label} title={label} onClick={onOpen}>
    <BellIcon aria-hidden="true" />
    {!compact && <span>{t("shell.needsAttention")}{count !== null && " ·"}</span>}
    {(count !== null || incomplete) && <span className="attention-count" aria-hidden="true">{count !== null && formatNumber(count)}{incomplete && "?"}</span>}
  </button>;
}

function ReviewCard({ item, bridge }: { item: AttentionItem; bridge: LoupistBridge }) {
  if (item.question) return <QuestionCard question={item.question} bridge={bridge} loupistId={item.loupistId} />;
  if (item.approval) return <ApprovalCards approvals={[item.approval]} refusals={[]} bridge={bridge} loupistId={item.loupistId} />;
  if (item.kind === "approval" && item.connectionId && item.toolName) return <ApprovalCards approvals={[]} refusals={[{
    connection_id: item.connectionId, connection_name: item.connectionName ?? item.title, tool_name: item.toolName, reason: "needs_approval",
  }]} bridge={bridge} messageId={item.messageId} loupistId={item.loupistId} />;
  if (item.ask) return <AskCard ask={item.ask} bridge={bridge} loupistId={item.loupistId} />;
  if (item.offer) return <OfferCard offer={item.offer} bridge={bridge} loupistId={item.loupistId} />;
  return null;
}

function dismissLabel(item: AttentionItem, visit?: number) {
  switch (item.kind) {
    case "savedKeyPermission":
    case "accountAttention":
    case "approval":
    case "interactiveApproval":
    case "question": return null;
    case "watchQuiet": return i18n.t("briefings:schedule.pause");
    case "watchLoud": return i18n.t("briefings:standing.notifyQuietly");
    case "proposal": return visit === undefined ? null : i18n.t("briefings:standing.notNow");
    case "offer": return item.offer?.dismissalPending ? i18n.t("briefings:retry") : i18n.t("briefings:standing.notNow");
    case "ask":
    case "handoffQuestion":
    case "triggerUpdate": return i18n.t("briefings:standing.notNow");
    default: return t("app.dismiss");
  }
}

function accountAction(item: AttentionItem) {
  if (item.kind !== "accountAttention") return null;
  const reconnect = item.accountIssue === "needs_reconnect" || item.accountIssue === "disconnected";
  return t(reconnect ? "attention.accountReconnect" : "attention.accountReview");
}

function WorklistRow({ item, owner, disabled, onReview, onDismiss }: {
  item: AttentionItem; owner: string; disabled: boolean;
  onReview: () => void; onDismiss: () => void;
}) {
  const visit = useCurrentVisit(item.loupistId)?.id;
  const label = dismissLabel(item, visit);
  const action = accountAction(item);
  return <li className="needs-attention-item" data-worklist-key={attentionKey(item)}>
    <button type="button" className="needs-attention-row" data-kind={item.kind} disabled={disabled} onClick={onReview}>
      <small>{owner}</small><span>{attentionWhat(item)}</span>
    </button>
    {action ? <Button type="button" size="sm" disabled={disabled} onClick={onReview}>{action}</Button> : null}
    {label && <Button type="button" size="sm" variant="ghost" className="needs-attention-dismiss" disabled={disabled}
      onClick={onDismiss}>{label}</Button>}
  </li>;
}

type RowLocation = { key: string; index: number };

function focusWorklistRow(list: HTMLUListElement | null, title: HTMLElement | null, { key, index }: RowLocation) {
  const rows = Array.from(list?.querySelectorAll<HTMLButtonElement>(".needs-attention-row:not(:disabled)") ?? []);
  (rows.find(row => row.parentElement?.dataset.worklistKey === key) ?? rows[Math.min(index, rows.length - 1)] ?? title)?.focus();
}

export function AttentionWorklist({ bridge, loupists = [], open, initialReview, onOpenChange, onNavigate }: {
  bridge: LoupistBridge; loupists?: readonly LoupistSummary[];
  open: boolean; initialReview?: AttentionItem; onOpenChange: (open: boolean) => void; onNavigate: (item: AttentionItem) => void;
}) {
  useTranslation(["app", "briefings", "chat"]);
  const { snapshot, items, submitting, error } = useAttentionState(bridge);
  const [review, setReview] = useState<AttentionItem>();
  const reviewPanel = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  const list = useRef<HTMLUListElement>(null);
  const focusRow = useRef<RowLocation | null>(null);
  const reviewedRow = useRef<RowLocation | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const navigating = useRef(false);
  const detail = review ?? initialReview;
  const labels = new Map(loupists.map(owner => [owner.id, loupistOptionLabel(owner, loupists)]));
  const ownerName = (item: AttentionItem) => labels.get(item.loupistId) ?? (item.loupistName || t("attention.workspace"));
  useLayoutEffect(() => {
    if (!open) return;
    if (detail) {
      reviewPanel.current?.querySelector<HTMLElement>("button:not(:disabled), [tabindex='-1']")?.focus();
    } else if (reviewedRow.current) {
      focusWorklistRow(list.current, title.current, reviewedRow.current);
      reviewedRow.current = null;
    }
  }, [open, detail]);
  const close = (next: boolean) => {
    if (!next) { focusRow.current = null; reviewedRow.current = null; setReview(undefined); setFailed(false); }
    onOpenChange(next);
  };
  const navigate = (item: AttentionItem) => {
    navigating.current = true;
    close(false);
    onNavigate(item);
  };
  const select = (item: AttentionItem, index: number) => {
    const inline = document.querySelector(`#main-panel-chat [data-attention-key="${CSS.escape(attentionKey(item))}"]`);
    if (!inline && (item.approval || item.question || item.offer || item.ask || item.kind === "approval")) {
      reviewedRow.current = { key: attentionKey(item), index };
      setReview(item);
    } else {
      navigate(item);
    }
  };
  const dismiss = async (item: AttentionItem, index: number) => {
    setFailed(false);
    focusRow.current = { key: attentionKey(item), index };
    try {
      await dismissAttentionItem(bridge, item);
    } catch {
      if (list.current) setFailed(true);
    }
  };
  useLayoutEffect(() => {
    const target = focusRow.current;
    if (!target || submitting.has(target.key) || (!failed && items.some(item => attentionKey(item) === target.key))) return;
    focusRow.current = null;
    if (document.activeElement !== document.body && document.activeElement?.isConnected) return;
    focusWorklistRow(list.current, title.current, target);
  }, [items, failed, submitting]);
  const undo = (snapshot?.resolved ?? []).flatMap(({ item, disposition }) => {
    if (disposition !== "declinedThisVisit") return [];
    const task = snapshot?.tasks.find(task => task.id === item.recordId && task.loupist_id === item.loupistId);
    return task?.declined_in_visit === undefined ? [] : [{ item, visit: task.declined_in_visit }];
  });
  const unavailable = snapshot?.unavailableScopes.map(scope => scope === "global" ? t("attention.workspace") : labels.get(scope.loupist) ?? items.find(item => item.loupistId === scope.loupist)?.loupistName ?? scope.loupist) ?? [];
  const incomplete = Boolean(error || unavailable.length);
  return <Dialog open={open} onOpenChange={close}>
    <DialogContent className="attention-worklist" aria-describedby={undefined}
      onOpenAutoFocus={event => {
        opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        navigating.current = false;
        const first = list.current?.querySelector<HTMLElement>(".needs-attention-row:not(:disabled)");
        if (first) { event.preventDefault(); first.focus(); }
        else if (!detail) { event.preventDefault(); title.current?.focus(); }
      }}
      onCloseAutoFocus={event => {
        event.preventDefault();
        if (!navigating.current) {
          const target = opener.current;
          if (target && target !== document.body && target.isConnected && !target.closest("[inert],[aria-hidden='true']")) target.focus();
          else Array.from(document.querySelectorAll<HTMLElement>("[data-attention-entry]")).find(entry => entry.getClientRects().length > 0)?.focus();
        }
      }}>
      <DialogHeader><DialogTitle ref={title}>{detail ? ownerName(detail) : t("shell.needsAttention")}</DialogTitle></DialogHeader>
      <DialogBody>
        {incomplete && <p role="status">{t("attention.unavailable")}{unavailable.length > 0 && ` (${unavailable.join(", ")})`} <Button variant="link" onClick={() => refreshAttention(bridge)}>{i18n.t("briefings:retry")}</Button></p>}
        {detail ? <div ref={reviewPanel}><ReviewCard item={detail} bridge={bridge} />
          {review && <Button type="button" variant="ghost" onClick={() => setReview(undefined)}><ChevronLeftIcon />{t("shell.needsAttention")}</Button>}
        </div> : <>
          {items.length === 0 && !incomplete && <p role="status">{snapshot ? t("palette.nothingWaiting") : i18n.t("common:spinner.loading")}</p>}
          <ul ref={list} className="attention-worklist-rows">{items.map((item, i) => <WorklistRow key={attentionKey(item)} item={item} owner={ownerName(item)}
            disabled={Boolean(error) || submitting.has(attentionKey(item)) || isAttentionUnavailable(snapshot, item)}
            onReview={() => select(item, i)} onDismiss={() => void dismiss(item, i)} />)}</ul>
          {undo.map(entry => <UndoDecline key={attentionKey(entry.item)} bridge={bridge} entry={entry} busy={Boolean(error) || isAttentionUnavailable(snapshot, entry.item) || submitting.has(attentionKey(entry.item))}
            onError={() => setFailed(true)} />)}
          {failed && <p role="alert">{t("attention.changed")}</p>}
        </>}
      </DialogBody>
    </DialogContent>
  </Dialog>;
}

function UndoDecline({ bridge, entry, busy, onError }: {
  bridge: LoupistBridge; entry: {item: AttentionItem; visit: number}; busy: boolean; onError: () => void;
}) {
  const current = useCurrentVisit(entry.item.loupistId);
  if (current?.id !== entry.visit) return null;
  return <p className="attention-undo">{entry.item.title} <Button variant="link" disabled={busy} onClick={() => {
    void undoProposalDecline(bridge, entry.item, entry.visit).catch(onError);
  }}>{i18n.t("chat:messageSchedules.undoDecline")}</Button></p>;
}
