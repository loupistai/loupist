import { clockLabel, useNow } from "../../chat/runStatus";
import i18n, { useTranslation } from "@/i18n";
import { useExtensionAvailability } from "../../app/extensionAvailability";
import { useRef, useState } from "react";
import type { AttentionItem } from "../../contracts/attention";
import { attentionKey, isAttentionUnavailable, submitAttention, useAttentionState } from "../../app/useAttention";
import { ResolutionTime } from "./ResolutionTime";
import { committedRequest, useAttentionRecord } from "./attentionRecord";
import type { LoupistBridge } from "../../types";
import type { ChatApproval, ChatApprovalDecision, ChatToolRefusal } from "../../contracts/chat";
import type { CustomConnection } from "../../contracts/customConnections";
import { Button } from "../ui/button";
import { ConnectionDetail } from "../connections/custom/ConnectionDetail";
import { humanizeToolName } from "../connections/custom/toolTitle";
import { keepFocusOnSettle, useSettledFocus } from "./QuestionCard";

const t = i18n.getFixedT(null, "chat");

/** Opens a connection's detail sheet, where approvals are reviewed and revoked. */
function useConnectionDetail(bridge: LoupistBridge, loupistId: string) {
  const [selected, setSelected] = useState<{ connection: CustomConnection; toolName: string; sourceKey?: string } | null>(null);
  const [failed, setFailed] = useState(false);
  const open = async (connectionId: string, toolName: string, sourceKey?: string) => {
    setFailed(false);
    try {
      const connection = (await bridge.customConnectionList({ loupist_id: loupistId })).find((record) => record.id === connectionId);
      if (!connection) throw new Error("Connection unavailable");
      setSelected({ connection, toolName, sourceKey });
    } catch {
      setFailed(true);
    }
  };
  const sheet = selected ? <ConnectionDetail bridge={bridge} connection={selected.connection} focusTool={selected.toolName} sourceKey={selected.sourceKey} loupistId={loupistId}
    onChanged={connection => setSelected({ ...selected, connection })} onClose={() => setSelected(null)} onRemoved={() => setSelected(null)} /> : null;
  return { open, sheet, failed };
}

/** The card's heading, body and note; `target` is the call's plain values. */
function cardCopy(approval: ChatApproval, tool: string) {
  return {
    label: t("approvalCard.label", { tool }),
    body: approval.target
      ? t("approvalCard.body", { connection: approval.connectionName, tool, target: approval.target })
      : t("approvalCard.bodyNoTarget", { connection: approval.connectionName, tool }),
    note: t("approvalCard.readOnly"),
  };
}

function WaitingCard({ approval, onDecide, busy, identity }: { busy: boolean; identity: string; approval: ChatApproval; onDecide: (decision: ChatApprovalDecision) => Promise<void> }) {
  const nowMs = useNow(true);
  const cardRef = useRef<HTMLElement>(null);
  const [failed, setFailed] = useState(false);
  const tool = humanizeToolName(approval.toolName);
  const copy = cardCopy(approval, tool);
  const decide = async (decision: ChatApprovalDecision) => {
    const forget = keepFocusOnSettle(identity, cardRef.current);
    setFailed(false);
    try {
      await onDecide(decision);
    } catch {
      forget();
      setFailed(true);
    }
  };
  // The rail's "Needs your OK" row scrolls here and moves focus to the card, never to a button.
  return <section ref={cardRef} className="approval-card" data-request-id={approval.requestId} data-attention-key={identity} tabIndex={-1} aria-label={copy.label}>
    <header>
      <strong>{t("approvalCard.title")}</strong>
      <span className="approval-card-clock">{t("approvalCard.waiting", { time: clockLabel(nowMs - approval.requestedAtMs) })}</span>
    </header>
    <p>{copy.body}</p>
    <p className="approval-card-note">{copy.note}</p>
    <div className="approval-card-actions">
      <Button type="button" disabled={busy} onClick={() => void decide("once")}>{t("approvalCard.allowOnce")}</Button>
      <Button type="button" variant="outline" disabled={busy} onClick={() => void decide("deny")}>{t("approvalCard.notNow")}</Button>
      <Button type="button" variant="ghost" className="approval-card-always" aria-description={t("approvalCard.always")} disabled={busy} onClick={() => void decide("always")}>{t("approvalCard.alwaysShort")}</Button>
    </div>
    {failed ? <p role="alert" className="approval-card-error">{t("approvalCard.error")}</p> : null}
  </section>;
}

/**
 * Approval cards for a reply (composer spec D3): a waiting card with Allow once,
 * Always allow for this connection and Not now, and one quiet line once decided.
 * The inline card and worklist review share the same pending decision. "Always"
 * is stored by Rust per connection and tool and
 * is revocable in the connection's settings. Refusals from runs that could not
 * ask (scheduled runs) point to the same settings.
 */
export function ApprovalCards({ approvals, refusals, bridge, loupistId, messageId }: {
  messageId?: string;
  approvals: readonly ChatApproval[];
  refusals: readonly ChatToolRefusal[];
  bridge: LoupistBridge;
  loupistId: string;
}) {
  useTranslation("chat");
  const { customConnections } = useExtensionAvailability();
  const { items, snapshot, submitting, error } = useAttentionState(bridge);
  const detail = useConnectionDetail(bridge, loupistId);
  const reviewedRefusal = snapshot?.resolved.some(entry => entry.item.kind === "approval" && entry.item.loupistId === loupistId && entry.item.messageId === messageId);
  const shownApprovals = approvals.filter(approval => customConnections || approval.state !== "waiting" || items.some(row =>
    row.kind === "interactiveApproval" && row.loupistId === loupistId && row.recordId === approval.requestId));
  const settingsOnly = customConnections || reviewedRefusal || items.some(row => row.kind === "approval" && row.loupistId === loupistId && row.messageId === messageId) ? refusals.filter((refusal) => refusal.reason === "needs_approval" || refusal.reason === "blocked_unattended") : [];
  if (!shownApprovals.length && !settingsOnly.length) return null;
  return <div className="approval-cards">
    {shownApprovals.map(approval => <ApprovalRequest key={approval.requestId} approval={approval} bridge={bridge} owner={loupistId}
      onOpenSettings={customConnections ? () => void detail.open(approval.connectionId, approval.toolName) : undefined} />)}
    {settingsOnly.map((refusal, index) => {
      const identifies = (row: AttentionItem) => row.kind === "approval" && row.loupistId === loupistId
        && row.messageId === messageId && row.connectionId === refusal.connection_id && row.toolName === refusal.tool_name;
      const item = items.find(identifies);
      const resolvedAt = snapshot?.resolved.find(entry => identifies(entry.item))?.atMs;
      return <p key={`${refusal.connection_id}:${refusal.tool_name}:${index}`} className="approval-line" data-state={item ? "settings" : "recorded"}
        data-connection-id={refusal.connection_id} data-tool-name={refusal.tool_name} data-attention-key={item && attentionKey(item)} tabIndex={-1}>
        <span title={refusal.tool_name}>{item ? t("approvalCard.needsSettings", { connection: refusal.connection_name, tool: humanizeToolName(refusal.tool_name) })
          : t("approvalCard.recordedRefusal", { connection: refusal.connection_name, tool: humanizeToolName(refusal.tool_name) })}</span>
        {item && <>{" "}<Button type="button" variant="link" disabled={Boolean(error) || isAttentionUnavailable(snapshot, item) || submitting.has(attentionKey(item))} onClick={() => void detail.open(refusal.connection_id, refusal.tool_name, attentionKey(item))}>{t("approvalCard.review")}</Button></>}
        {!item && <ResolutionTime at={resolvedAt} />}
      </p>;
    })}
    {detail.failed ? <p role="alert" className="approval-card-error">{i18n.t("settings:custom.error")}</p> : null}
    {detail.sheet}
  </div>;
}

function ApprovalRequest({ approval, bridge, owner, onOpenSettings }: {
  approval: ChatApproval; bridge: LoupistBridge; owner: string; onOpenSettings?: () => void;
}) {
  const { item, resolved, busy, key } = useAttentionRecord(bridge, owner, "interactiveApproval", approval.requestId, { atMs: approval.requestedAtMs });
  if (item && key) return <WaitingCard key={key} approval={item.approval ?? approval} busy={busy} identity={key}
    onDecide={async decision => { await submitAttention(bridge, item, guard => bridge.chatApprovalDecide({
      loupist_id: owner, request_id: approval.requestId, decision, ...guard,
    })); }} />;
  const committed = resolved && committedRequest(resolved.item.approval ?? approval, resolved.disposition);
  const terminal = committed && committed.state !== "waiting" ? committed : approval;
  const tool = humanizeToolName(terminal.toolName);
  if (terminal.state === "waiting") return <p tabIndex={-1} className="approval-line" data-request-id={approval.requestId}>{cardCopy(approval, tool).body}</p>;
  return <ApprovalLine approval={terminal} tool={tool} onOpenSettings={onOpenSettings} identity={key ?? approval.requestId} at={resolved?.atMs} />;
}

/** A decided approval's one line; it takes focus when the user decided from the focused card. */
function ApprovalLine({ approval, tool, onOpenSettings, identity, at }: { identity: string; at?: number; approval: ChatApproval; tool: string; onOpenSettings?: () => void }) {
  useTranslation("chat");
  const ref = useSettledFocus<HTMLParagraphElement>(identity);
  return <p ref={ref} tabIndex={-1} className="approval-line" data-request-id={approval.requestId} data-state={approval.state}>
    {approval.state === "allowed_once" ? t("approvalCard.allowedOnce", { tool })
      : approval.state === "always_allowed" ? <>{t("approvalCard.alwaysAllowed", { tool, connection: approval.connectionName })}{onOpenSettings
        ? <> · <Button type="button" variant="link" onClick={onOpenSettings}>{t("approvalCard.changeInSettings")}</Button></> : null}</>
        : approval.state === "declined" ? t("approvalCard.declined", { tool })
          : t("approvalCard.expired", { tool })}
    {at !== undefined && <> · <ResolutionTime at={at} /></>}
    {!onOpenSettings && approval.state !== "always_allowed" ? <> · {approval.connectionName}</> : null}
  </p>;
}
