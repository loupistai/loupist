import i18n from "@/i18n";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { skillBlurb, skillPresentation } from "@/lib/agentSkills";
import { contextGroupLabel, rankText, type ComposerChip, type ContextOption } from "../../chat/composerChips";
import { asOfProblem, typedAsOf } from "../../chat/asOf";
import type { ChatArtifactRef, KnowledgePin } from "../../types";
import { activeTriggerAt, type ActiveTrigger, type AssistOption, type ComposerSkill } from "./ComposerAssist";
import { DEEP_RESEARCH_SKILL_ID, type DeepResearchAvailability } from "./deepResearch";
import type { InlineComposerItem } from "./useComposerInlineReferences";

const t = i18n.getFixedT(null, "chat");
const MEMORY_SKILL_IDS: readonly string[] = ["world", "lens", "journal"];

export type AssistOptionsInput = {
  trigger: ActiveTrigger | null;
  contextOptions: readonly ContextOption[];
  skills: readonly ComposerSkill[];
  canSetAsOf: boolean;
  deepSkillEnabled: boolean;
  deepAvailability: DeepResearchAvailability;
  /** `localeCompare` language. Menu copy follows the active i18n language. */
  language: string;
};

/** Skill, memory, deep-research, `/asof`, and `@` context rows for the open assist trigger. */
export function buildAssistOptions({
  trigger,
  contextOptions,
  skills,
  canSetAsOf,
  deepSkillEnabled,
  deepAvailability,
  language,
}: AssistOptionsInput): AssistOption[] {
  if (!trigger) return [];
  const query = trigger.query;
  if (trigger.symbol === "@") {
    return contextOptions.map((option) => ({
      id: option.id,
      kind: "context" as const,
      label: option.label,
      name: option.label,
      detail: option.detail,
      group: contextGroupLabel(option.group),
      context: option,
    }));
  }
  const memory: AssistOption[] = [];
  const otherSkills: AssistOption[] = [];
  // Deep research is a mode, offered only when the deep-research Skill is enabled for this Loupist.
  const deepName = t("deep.name");
  const deepDetail = deepAvailability.available ? t("deep.menuDetail") : deepAvailability.reason;
  const deepOption: AssistOption | null = deepSkillEnabled && rankText(query, [deepName, DEEP_RESEARCH_SKILL_ID, deepDetail]) ? {
    id: `skill:${DEEP_RESEARCH_SKILL_ID}`, kind: "skill", name: deepName, label: deepName, detail: deepDetail,
    group: t("chatComposer.skills"), ...(deepAvailability.available ? {} : { disabled: true }),
  } : null;
  for (const skill of skills) {
    if (skill.id === DEEP_RESEARCH_SKILL_ID) continue;
    const bundled = skill.source === "bundled";
    const memoryIndex = bundled ? MEMORY_SKILL_IDS.indexOf(skill.id) : -1;
    if (bundled && memoryIndex < 0 && !query.trim()) continue;
    const { name, description } = skillPresentation(skill);
    const detail = skillBlurb(skill);
    if (!rankText(query, [name, skill.name, skill.id, description, skill.description, detail])) continue;
    const option: AssistOption = {
      id: `skill:${skill.id}`, kind: "skill", name, label: name, detail,
      group: memoryIndex < 0 ? t("chatComposer.skills") : t("chatComposer.memory"),
    };
    if (memoryIndex >= 0) memory[memoryIndex] = option;
    else otherSkills.push(option);
  }
  if (deepOption) otherSkills.push(deepOption);
  otherSkills.sort((a, b) => rankText(query, [b.name]) - rankText(query, [a.name]) || a.name.localeCompare(b.name, language));
  const options = memory.filter(Boolean).concat(otherSkills);
  const asof: AssistOption = {
    id: "command:asof", kind: "command", label: "/asof", name: "/asof",
    detail: t("chatComposer.asofDetail"), group: t("chatComposer.commands"),
  };
  if (canSetAsOf && rankText(query, ["asof", asof.detail])) {
    if (query && "asof".startsWith(query.toLowerCase())) options.unshift(asof);
    else options.push(asof);
  }
  return options;
}

type DatePanel = { trigger: ActiveTrigger | null; initial?: string };

type InlineEditor = {
  references: readonly { start: number; end: number }[];
  edit: (next: string) => void;
  insert: (item: InlineComposerItem, start: number, end: number) => void;
};

export type ComposerAssistArgs = {
  prompt: string;
  asOf?: string;
  onAsOfChange?: (asOf: string | undefined) => void;
  onSearchContext?: (query: string) => Promise<ContextOption[]>;
  skills: readonly ComposerSkill[];
  deepSkillEnabled: boolean;
  deepAvailability: DeepResearchAvailability;
  inline: InlineEditor;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onAddChip: (chip: ComposerChip) => void;
  onSelectDeepResearch: () => void;
  chipItem: (chip: ComposerChip) => InlineComposerItem;
  pinItem: (pin: KnowledgePin) => InlineComposerItem;
  artifactItem: (artifact: ChatArtifactRef) => InlineComposerItem;
  onAddKnowledgePin?: (pin: KnowledgePin) => void;
  onSelectArtifact?: (artifact: ChatArtifactRef) => void;
};

/**
 * Slash and @ assist, the debounced context search, and the `/asof` date panel.
 * Ranking is `buildAssistOptions`. The composer still owns chips, the textarea, and submit.
 */
export function useComposerAssist({
  prompt,
  asOf,
  onAsOfChange,
  onSearchContext,
  skills,
  deepSkillEnabled,
  deepAvailability,
  inline,
  textareaRef,
  onAddChip,
  onSelectDeepResearch,
  chipItem,
  pinItem,
  artifactItem,
  onAddKnowledgePin,
  onSelectArtifact,
}: ComposerAssistArgs) {
  const [activeTrigger, setActiveTrigger] = useState<ActiveTrigger | null>(null);
  const [activeOption, setActiveOption] = useState(0);
  const [contextOptions, setContextOptions] = useState<ContextOption[]>([]);
  const searchContextRef = useRef(onSearchContext);
  searchContextRef.current = onSearchContext;
  const canSearchContext = Boolean(onSearchContext);
  /** The `/asof` date panel in the assist menu's frame; `trigger` restores the menu on Escape. */
  const [datePanel, setDatePanel] = useState<DatePanel | null>(null);
  const assistRef = useRef<HTMLDivElement>(null);
  const canSetAsOf = Boolean(onAsOfChange);
  const deepAvailable = deepAvailability.available;
  const deepReason = deepAvailability.available ? "" : deepAvailability.reason;
  const language = i18n.language;
  const assistOptions = useMemo(() => buildAssistOptions({
    trigger: activeTrigger,
    contextOptions,
    skills,
    canSetAsOf,
    deepSkillEnabled,
    deepAvailability: deepAvailable ? { available: true } : { available: false, reason: deepReason },
    language,
  }), [activeTrigger, contextOptions, skills, canSetAsOf, deepAvailable, deepReason, deepSkillEnabled, language]);

  // `language` is an extra dependency: a language change re-runs the search so its results are worded in that language.
  useEffect(() => {
    if (activeTrigger?.symbol !== "@" || !canSearchContext) {
      setContextOptions([]);
      return;
    }
    let cancelled = false;
    const query = activeTrigger.query;
    const handle = window.setTimeout(() => {
      void searchContextRef.current!(query).then((options) => {
        if (!cancelled) setContextOptions(options);
      }).catch(() => {
        if (!cancelled) setContextOptions([]);
      });
    }, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
  }, [activeTrigger?.query, activeTrigger?.symbol, canSearchContext, language]);

  useEffect(() => {
    setActiveOption(0);
  }, [activeTrigger?.query, activeTrigger?.symbol]);

  useEffect(() => {
    if (!prompt) setActiveTrigger(null);
  }, [prompt]);

  useEffect(() => {
    assistRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [activeOption]);

  const syncTrigger = (target: HTMLTextAreaElement) => {
    const insideReference = inline.references.some(reference => reference.start < target.selectionStart && target.selectionStart <= reference.end);
    setActiveTrigger(insideReference ? null : activeTriggerAt(target.value, target.selectionStart));
  };

  const clearTrigger = () => {
    if (!activeTrigger) return;
    const next = `${prompt.slice(0, activeTrigger.start)}${prompt.slice(activeTrigger.end)}`.replace(/[ \t]{2,}/gu, " ");
    inline.edit(next);
    setActiveTrigger(null);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const selectAssist = (option: AssistOption) => {
    if (!activeTrigger || option.disabled) return;
    const insertReference = (item: InlineComposerItem) => {
      inline.insert(item, activeTrigger.start, activeTrigger.end);
      setActiveTrigger(null);
    };
    if (option.kind === "command") {
      setDatePanel({ trigger: activeTrigger, initial: asOf });
      return;
    }
    if (option.context?.pin) { onAddKnowledgePin?.(option.context.pin); insertReference(pinItem(option.context.pin)); return; }
    if (option.context?.artifact) { onSelectArtifact?.(option.context.artifact); insertReference(artifactItem(option.context.artifact)); return; }
    if (option.context?.path || option.context?.connectionId) {
      const chip: ComposerChip = { key: option.id, kind: option.context?.path ? "file" : "connection", id: option.context?.path ?? option.context?.connectionId ?? option.id.replace(/^plugin:/u, ""), label: option.name };
      onAddChip(chip); insertReference(chipItem(chip)); return;
    }
    if (option.id === `skill:${DEEP_RESEARCH_SKILL_ID}`) onSelectDeepResearch();
    else if (option.kind === "skill") onAddChip({ key: option.id, kind: "skill", id: option.id.replace(/^skill:/u, ""), label: option.name });
    clearTrigger();
  };

  /** `/asof 2026-03-03` before the cursor becomes the as-of chip; a date out of range opens the panel. */
  const applyTypedAsOf = (value: string, cursor: number) => {
    if (inline.references.some(reference => reference.start < cursor && cursor <= reference.end)) return false;
    const typed = onAsOfChange ? typedAsOf(value.slice(0, cursor)) : null;
    if (!typed) return false;
    const rest = `${value.slice(0, typed.start)}${value.slice(cursor)}`.replace(/[ \t]{2,}/gu, " ");
    inline.edit(rest.trimStart() === rest ? rest : rest.trimStart());
    setActiveTrigger(null);
    if (asOfProblem(typed.date)) setDatePanel({ trigger: null, initial: typed.date });
    else onAsOfChange?.(typed.date);
    return true;
  };

  const closeDatePanel = (restoreMenu: boolean) => {
    const trigger = datePanel?.trigger ?? null;
    setDatePanel(null);
    if (restoreMenu && trigger) setActiveTrigger(trigger);
    else if (trigger) {
      // Leaving the panel drops the typed `/as` that opened it.
      const next = `${prompt.slice(0, trigger.start)}${prompt.slice(trigger.end)}`.replace(/[ \t]{2,}/gu, " ");
      inline.edit(next);
    }
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const openDatePanel = (initial?: string) => setDatePanel({ trigger: null, initial });

  const handleAssistKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!activeTrigger) return false;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setActiveTrigger(null);
      return true;
    }
    if (assistOptions.length > 0) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setActiveOption((current) => (current + (event.key === "ArrowDown" ? 1 : -1) + assistOptions.length) % assistOptions.length);
        return true;
      }
      if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        selectAssist(assistOptions[activeOption] ?? assistOptions[0]);
        return true;
      }
    }
    return false;
  };

  return {
    activeTrigger,
    setActiveTrigger,
    activeOption,
    setActiveOption,
    assistOptions,
    assistRef,
    datePanel,
    syncTrigger,
    selectAssist,
    applyTypedAsOf,
    closeDatePanel,
    openDatePanel,
    handleAssistKeyDown,
  };
}
