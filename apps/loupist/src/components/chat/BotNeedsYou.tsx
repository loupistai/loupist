import { useCurrentVisit } from "../../app/loupistVisit";
import { useState } from "react";
import { useTranslation } from "@/i18n";
import type { AttentionItem } from "../../contracts/attention";
import type { LoupistBridge, ScheduledTaskListItem } from "../../types";
import { useBotScheduleTasks } from "./BotScheduleTasks";
import { cadenceLabel, scheduledTaskTitle } from "../briefings/scheduledPresentation";
import { attentionItemKey, attentionWhat, settleAttention, useSettledAttention } from "../app/NeedsAttention";
import { Button } from "../ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";

export function BotNeedsYou({ items, bridge, onOpen, onAsk, loupistId }: {
  items: readonly AttentionItem[];
  loupistId: string;
  bridge: LoupistBridge;
  onOpen: (item: AttentionItem) => void;
  onAsk: (text: string) => void;
}) {
  const { t } = useTranslation("briefings");
  const visit = useCurrentVisit(loupistId);
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [deleting, setDeleting] = useState<AttentionItem | null>(null);
  const settled = useSettledAttention();
  const waiting = items.filter((item) => !settled.has(attentionItemKey(item)));
  const needsTasks = items.some(item => item.kind === "proposal" || item.kind === "triggerFailing");
  const { tasks } = useBotScheduleTasks(bridge, loupistId, needsTasks ? "bot-needs-you" : "");
  const collapsed = waiting.length > 3 && !expanded;
  if (waiting.length === 0) return null;
  const act = async (
    item: AttentionItem,
    action: "discard" | "resume" | "delete" | "confirm" | "revert" | "pause" | "offerAccept" | "offerDismiss" | "notifyQuietly",
    proposal?: ScheduledTaskListItem,
  ) => {
    const taskId = proposal?.id ?? item.recordId;
    const ownerId = proposal?.loupist_id ?? item.loupistId;
    if (!taskId || busy) return;
    const identity = { loupist_id: ownerId, task_id: taskId };
    setBusy(taskId);
    setFailed(false);
    try {
      if (action === "confirm") {
        if (!proposal?.awaiting_confirmation) return;
        await bridge.scheduledTaskConfirm({ ...identity, expected_revision: proposal.revision });
      }
      else if (action === "discard") {
        if (visit) await bridge.scheduledProposalSetDeclined({ ...identity, visit: visit.openedAtMs, declined: true });
        else await bridge.scheduledTaskDiscard(identity);
      }
      else if (action === "offerAccept") {
        await bridge.botOfferAccept({ loupistId: ownerId, offerId: taskId });
      }
      else if (action === "offerDismiss") {
        await bridge.botOfferDismiss({ loupistId: ownerId, offerId: taskId });
      }
      else {
        const task = await bridge.scheduledTaskGet(identity);
        if (!task) return;
        const revision = { ...identity, expected_revision: task.revision };
        if (action === "resume") await bridge.scheduledTaskSetStatus({ ...revision, status: "active" });
        else if (action === "pause") await bridge.scheduledTaskSetStatus({ ...revision, status: "paused" });
        else if (action === "notifyQuietly") await bridge.scheduledTaskSetDelivery({ loupistId: ownerId, taskId, expectedRevision: task.revision, notify: "digest" });
        else if (action === "revert") {
          const prior = task.trigger?.approved_versions.at(-2);
          if (!prior) return;
          await bridge.scheduledTriggerRevert({ loupistId: ownerId, taskId, toVersion: prior.version });
        }
        else {
          await bridge.scheduledTaskDelete(revision);
          setDeleting(null);
        }
      }
      settleAttention(item);
    } catch {
      setFailed(true);
    } finally {
      setBusy(null);
    }
  };
  const heading = t("standing.needsYou", { count: waiting.length });
  return <section className="bot-needs-you" aria-label={heading}>
    {waiting.length > 3 ? <button type="button" className="morning-link" aria-expanded={!collapsed} onClick={() => setExpanded(!expanded)}>{heading}</button> : <strong>{heading}</strong>}
    {!collapsed && <ul>{waiting.map(item => {
      const proposal = item.kind === "proposal" && item.recordId ? tasks?.get(item.recordId) : undefined;
      const failingTask = item.kind === "triggerFailing" && item.recordId ? tasks?.get(item.recordId) : undefined;
      const failingError = failingTask?.trigger?.last?.error || failingTask?.last_error || item.title;
      const canRevert = (failingTask?.trigger?.approved_versions.length ?? 0) >= 2;
      return <li key={`${item.kind}:${item.recordId ?? item.chatId ?? item.title}`}>
      <span>{attentionWhat(proposal ? { ...item, title: scheduledTaskTitle(proposal.kind, proposal.title) } : item)}</span>
      {item.kind === "triggerFailing" ? <div className="bot-needs-you-actions">
        <Button size="sm" onClick={() => onAsk(t("schedule.check.stopped", { title: item.title, error: failingError }))}>{t("schedule.check.askFix")}</Button>
        {canRevert ? <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void act(item, "revert")}>{t("schedule.check.revert")}</Button> : null}
        <Button size="sm" variant="ghost" disabled={busy !== null || !item.recordId} onClick={() => void act(item, "pause")}>{t("schedule.pause")}</Button>
      </div> : item.kind === "triggerUpdate" ? <div className="bot-needs-you-actions">
        <Button size="sm" variant="ghost" onClick={() => onOpen(item)}>{t("schedule.turnOn")}</Button>
      </div> : item.kind === "offer" && item.recordId ? <div className="bot-needs-you-actions">
        {item.dueDate
          ? <Button size="sm" variant="ghost" onClick={() => onOpen(item)}>{t("schedule.open")}</Button>
          : <Button size="sm" disabled={busy !== null} onClick={() => void act(item, "offerAccept")}>{t("schedule.turnOn")}</Button>}
        <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void act(item, "offerDismiss")}>{t("standing.notNow")}</Button>
      </div> : item.kind === "watchQuiet" && item.recordId ? <div className="bot-needs-you-actions">
        <Button size="sm" disabled={busy !== null} onClick={() => void act(item, "pause")}>{t("schedule.pause")}</Button>
      </div> : item.kind === "watchLoud" && item.recordId ? <div className="bot-needs-you-actions">
        <Button size="sm" disabled={busy !== null} onClick={() => void act(item, "notifyQuietly")}>{t("standing.notifyQuietly")}</Button>
      </div> : item.kind === "proposal" && proposal && (proposal.trigger || proposal.preset === "price-move") && !proposal.replaces
        ? <Button size="sm" variant="ghost" onClick={() => onOpen(item)}>{t("schedule.open")}</Button>
        : item.kind === "proposal" ? <div className="bot-needs-you-actions">
        {proposal && <span>{cadenceLabel(proposal.schedule)}</span>}
        <Button size="sm" disabled={busy !== null || !proposal?.awaiting_confirmation} onClick={() => { if (proposal) void act(item, "confirm", proposal); }}>{t("schedule.turnOn")}</Button>
        <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void act(item, "discard")}>{t("standing.notNow")}</Button>
      </div> : item.kind === "taskPaused" ? <div className="bot-needs-you-actions">
        <Button size="sm" disabled={busy !== null} onClick={() => void act(item, "resume")}>{t("schedule.resume")}</Button>
        <Button size="sm" variant="ghost" onClick={() => onAsk(t("schedule.changePrompt", { title: item.title }))}>{t("schedule.askBot")}</Button>
        {item.recordId === `briefing-${item.loupistId}`
          ? <Button size="sm" variant="ghost" onClick={() => onOpen(item)}>{t("schedule.open")}</Button>
          : <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => { setFailed(false); setDeleting(item); }}>{t("schedule.deleteEllipsis")}</Button>}
      </div> : <Button size="sm" variant="ghost" onClick={() => onOpen(item)}>{t("schedule.open")}</Button>}
    </li>;
    })}</ul>}
    {failed && !deleting && <p className="inline-error" role="alert">{t("schedule.statusFailed")}</p>}
    <Dialog open={deleting !== null} onOpenChange={open => { if (!open && busy === null) setDeleting(null); }}>
      {deleting && <DialogContent size="sm">
        <DialogHeader><DialogTitle>{t("schedule.deleteTitle", { title: deleting.title })}</DialogTitle>
          <DialogDescription>{t("schedule.deleteBody")}</DialogDescription></DialogHeader>
        {failed && <DialogBody><p className="inline-error" role="alert">{t("schedule.deleteFailed")}</p></DialogBody>}
        <DialogFooter>
          <Button variant="outline" autoFocus disabled={busy !== null} onClick={() => setDeleting(null)}>{t("schedule.cancel")}</Button>
          <Button variant="destructive" disabled={busy !== null} onClick={() => void act(deleting, "delete")}>{t("schedule.delete")}</Button>
        </DialogFooter>
      </DialogContent>}
    </Dialog>
  </section>;
}
