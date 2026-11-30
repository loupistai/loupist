import i18n from "@/i18n";
import { useCallback, useEffect, useMemo, useState } from "react";
import { formatDate, formatNumber } from "@/i18n/format";
import { searchComposerContext } from "../../chat/searchComposerContext";
import { visibleSkill } from "../../lib/agentSkills";
import { useExtensionAvailability } from "../../app/extensionAvailability";
import { isEmptyChatThreadId } from "../../app/emptyChat";
import { useChatMap } from "../workspace/ChatMapContext";
import { composeMapExport } from "../map/export";
import { DEEP_RESEARCH_SKILL_ID } from "./deepResearch";
import type { ComposerOption, ComposerSkill } from "./ComposerAssist";
import type { EvidenceSourceOption, MapScreenshot } from "./ChatComposer";
import type { ChatMessage, ChatThread, LoupistBridge, LoupistSummary } from "../../types";

const t = i18n.getFixedT(null, "chat");

/** Keeps the list the answers already hold when a reload returns the same Skills, so no answer redraws. */
const sameOptions = <T extends ComposerOption,>(current: T[], next: T[]) =>
  current.length === next.length && current.every((option, index) => option.id === next[index]!.id && option.name === next[index]!.name && option.description === next[index]!.description && option.source === next[index]!.source)
    ? current : next;

export function useComposerCatalog({
  bridge,
  loupist,
  activeThread,
  messages,
  skillPreferences,
}: {
  bridge: LoupistBridge;
  loupist: LoupistSummary;
  activeThread: ChatThread | undefined;
  messages: readonly ChatMessage[];
  skillPreferences?: Record<string, { enabled: boolean }>;
}) {
  const { userSkills } = useExtensionAvailability();
  const [skillCatalog, setComposerSkills] = useState<ComposerSkill[]>([]);
  const [composerSkillsLoaded, setComposerSkillsLoaded] = useState(false);
  const composerSkills = useMemo(() => skillCatalog.filter((skill) => visibleSkill(skill, userSkills)), [skillCatalog, userSkills]);
  const deepSkillEnabled = composerSkills.some((skill) => skill.id === DEEP_RESEARCH_SKILL_ID);
  const [composerPlugins, setComposerPlugins] = useState<ComposerOption[]>([]);
  const chatMap = useChatMap();
  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      bridge.skillsList({ scope: { kind: "project", loupistId: loupist.id } }),
      bridge.loupistCapabilityList(loupist.id),
      bridge.marketplaceSnapshot(),
    ])
      .then(([catalog, bindings, marketplace]) => {
        if (cancelled) return;
        setComposerSkills((current) => sameOptions(current,
          catalog.skills
            .filter((skill) => skill.enabled && !skill.shadowed && !skill.error)
            .map(({ id, name, description, source }) => ({ id, name, description, source })),
        ));
        setComposerSkillsLoaded(true);
        const entriesById = new Map(marketplace.catalog.entries.map((entry) => [entry.id, entry]));
        setComposerPlugins((current) => sameOptions(current,
          bindings.flatMap((binding) => {
            if (!binding.enabled) return [];
            const entry = entriesById.get(binding.entry_id);
            const connector = marketplace.connectors.find((item) => item.entry_id === binding.entry_id);
            if (entry?.kind !== "data_source" || connector?.readiness !== "ready") return [];
            return [{ id: binding.entry_id, name: entry.name, description: entry.summary }];
          }),
        ));
      })
      .catch(() => {
        if (cancelled) return;
        setComposerSkills([]);
        setComposerPlugins([]);
        setComposerSkillsLoaded(true);
      });
    return () => { cancelled = true; };
  }, [bridge, loupist.enabled_skill_ids, loupist.id, skillPreferences]);
  const mapScreenshot = useMemo<MapScreenshot>(() => {
    const canvas = () => document.querySelector<HTMLCanvasElement>(".map-view .map-canvas canvas, .chat-mini-map canvas");
    return {
      status: () => !chatMap?.map?.nodes.some((node) => node.kind === "entity") ? "empty" : canvas() ? "ready" : "closed",
      take: async () => {
        const source = canvas();
        if (!source) return null;
        const names = chatMap?.map?.nodes.filter((node) => node.kind === "entity").length ?? 0;
        const composed = composeMapExport(source, { name: loupist.name, stats: t("chatComposer.attach.mapStats", { count: names, formattedCount: formatNumber(names) }), date: formatDate(Date.now()), disclosure: i18n.t("knowledge:map.export.disclosure") });
        const blob = await new Promise<Blob | null>((resolve) => composed.toBlob(resolve, "image/png"));
        const label = i18n.t("knowledge:map.title").toLocaleLowerCase();
        return blob ? new File([blob], `${loupist.name.replace(/[/\\:]/g, "-")}-${label}.png`, { type: "image/png" }) : null;
      },
    };
  }, [chatMap?.map, loupist.name]);
  const evidenceSources = useMemo<EvidenceSourceOption[]>(() => {
    const seen = new Set<string>();
    const options: EvidenceSourceOption[] = [];
    for (const message of [...messages].reverse()) {
      const update = message.memory_update;
      if (update?.status !== "applied") continue;
      for (const change of update.changes) {
        if (change.kind !== "Source" || !change.knowledge || seen.has(change.knowledge.recordId)) continue;
        seen.add(change.knowledge.recordId);
        options.push({ key: change.knowledge.recordId, label: change.title, pin: { kind: "source", loupistId: loupist.id, recordId: change.knowledge.recordId, revisionId: change.knowledge.revisionId, objectId: change.knowledge.objectId, label: change.title } });
        if (options.length >= 8) return options;
      }
    }
    return options;
  }, [messages, loupist.id]);
  const threadId = activeThread && !isEmptyChatThreadId(activeThread.id) ? activeThread.id : null;
  const searchContext = useCallback((query: string) => searchComposerContext(bridge, loupist.id, threadId, query, composerPlugins), [bridge, composerPlugins, loupist.id, threadId]);
  return { composerSkills, composerSkillsLoaded, composerPlugins, deepSkillEnabled, evidenceSources, mapScreenshot, searchContext };
}
