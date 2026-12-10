import { useId, useState } from "react";
import { useTranslation } from "@/i18n";
import { cleanExcerpt } from "../../chat/handoffPreview";

export function ProposalPrompt({ prompt }: { prompt: string }) {
  const { t } = useTranslation("briefings");
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const compact = prompt.trim().replace(/\s+/gu, " ");
  const preview = cleanExcerpt(compact, 155);
  const truncated = preview !== compact;
  const excerpt = truncated ? preview.replace(/…$/u, "").replace(/\s+\d+[.)]$/u, "").replace(/[.。]+$/u, "").trimEnd() + "…" : preview;
  return <div className="schedule-prompt">
    <p id={id} className="learning-program-brief-preview" data-expanded={expanded}>{expanded ? prompt : excerpt}</p>
    {truncated && <button type="button" className="schedule-disclosure-toggle" aria-expanded={expanded} aria-controls={id}
      onClick={() => setExpanded(open => !open)}>{t(expanded ? "schedule.showLess" : "schedule.showMore")}</button>}
  </div>;
}
