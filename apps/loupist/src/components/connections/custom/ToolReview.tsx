import { attentionKey, isAttentionUnavailable, submitAttention, useAttentionState } from "../../../app/useAttention";
import type { AttentionGuard } from "../../../contracts/attention";
import type { LoupistBridge } from "../../../types";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "../../../i18n";
import type { CustomConnection, CustomToolCard } from "../../../contracts/customConnections";
import { Button } from "../../ui/button";
import { SegmentedControl, SegmentedControlItem } from "../../ui/segmented-control";
import { humanizeToolName } from "./toolTitle";

function Tool({ tool, busy, onChoice }: { tool: CustomToolCard; busy: boolean; onChoice: (choice: "always" | "deny") => void }) {
  const { t } = useTranslation("settings");
  const [expanded, setExpanded] = useState(false);
  // Show more is offered only when the three-line clamp actually hides part of the description.
  const description = useRef<HTMLParagraphElement>(null);
  const [overflows, setOverflows] = useState(false);
  useEffect(() => {
    const element = description.current;
    if (!element || expanded) return;
    const measure = () => setOverflows(element.scrollHeight > element.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure); observer.observe(element);
    return () => observer.disconnect();
  }, [tool.server_description, expanded]);
  const title = humanizeToolName(tool.name);
  return <li className="custom-tool" data-custom-tool={tool.name}>
    <span className="custom-tool-title">{title}</span>
    <span className="custom-tool-id">{tool.name}</span>
    <span className="custom-meta">{t("custom.serverDescription")}</span>
    <p ref={description} className={expanded ? "" : "custom-description-clamp"}>{tool.server_description || t("custom.noDescription")}</p>
    {tool.server_description && (overflows || expanded) ? <Button variant="link" size="sm" className="flush-start" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{t(expanded ? "custom.showLess" : "custom.showMore")}</Button> : null}
    <p className={`custom-status ${tool.eligibility === "read_only" ? "positive" : tool.eligibility === "financial_action" ? "negative" : "muted"}`}>{t(`custom.eligibility.${tool.eligibility}`)}</p>
    {tool.definition_changed && tool.eligibility === "read_only" ? <p className="custom-status warning">{t("custom.changed")}</p> : null}
    {tool.eligibility === "read_only" ? <SegmentedControl className="custom-segments" aria-label={t("custom.approvalFor", { tool: title })} disabled={busy}
      value={!tool.definition_changed && (tool.approval === "always" || tool.approval === "deny") ? tool.approval : ""} onValueChange={value => onChoice(value as "always" | "deny")}>
      <SegmentedControlItem value="always">{t("custom.allow")}</SegmentedControlItem>
      <SegmentedControlItem value="deny">{t("custom.deny")}</SegmentedControlItem>
    </SegmentedControl> : null}
  </li>;
}

export function ToolReview({ bridge, connection, loupistId, onChanged, busy = false, onError, hint = true, sourceKey }: {
  sourceKey?: string;
  bridge: LoupistBridge; connection: CustomConnection; loupistId: string; onChanged: (record: CustomConnection) => void; busy?: boolean; onError: () => void;
  /** False when the caller says "Choose for each tool" beside its own Done button. */
  hint?: boolean;
}) {
  const [saving, setSaving] = useState(false);
  const { t } = useTranslation("settings");
  const attention = useAttentionState(bridge);
  function pending(tool: CustomToolCard) {
    const matching = attention.items.filter(item => item.kind === "approval" && item.loupistId === loupistId
      && item.connectionId === connection.id && item.toolName === tool.name);
    return matching.find(item => attentionKey(item) === sourceKey) ?? matching[0];
  }
  async function choose(tool: CustomToolCard, choice: "always" | "deny") {
    setSaving(true);
    const record = pending(tool);
    const write = (guard?: AttentionGuard) => bridge.customToolApprove({
      loupist_id: loupistId, connection_id: connection.id, tool_name: tool.name, definition_hash: tool.definition_hash, choice, ...guard,
    });
    try { onChanged(await (record ? submitAttention(bridge, record, write) : write())); }
    catch { onError(); }
    finally { setSaving(false); }
  }
  return <>
    <ul className="custom-tools" aria-label={t("custom.tools")}>{connection.tools.map(tool => {
      const item = pending(tool);
      const blocked = saving || busy || !loupistId || Boolean(attention.error || item && (isAttentionUnavailable(attention.snapshot, item) || attention.submitting.has(attentionKey(item))));
      return <Tool key={`${connection.id}:${loupistId}:${tool.name}:${tool.definition_hash}`} tool={tool} busy={blocked} onChoice={choice => void choose(tool, choice)} />;
    })}</ul>
    {hint && !reviewComplete(connection) ? <ReviewHint /> : null}
  </>;
}

/** Why Done waits: shown where the user looks for Done. */
export function ReviewHint() {
  const { t } = useTranslation("settings");
  return <p className="custom-meta custom-review-hint" role="status">{t("custom.chooseEach")}</p>;
}

export function reviewComplete(connection: CustomConnection) {
  return connection.tools.every(tool => tool.eligibility !== "read_only" || (!tool.definition_changed && (tool.approval === "always" || tool.approval === "deny")));
}
