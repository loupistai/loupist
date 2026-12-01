import i18n, { useTranslation } from "@/i18n";
import type { ChatDraft } from "../../app/useChatDrafts";
import {
  EyeOffIcon,
  XIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
} from "react";
import { hasAiAccount } from "@/lib/modelSelection";
import { useExtensionAvailability } from "@/app/extensionAvailability";
import { visibleSkill } from "@/lib/agentSkills";
import { composeSubmission, composerChipInlineText, type ComposerChip, type ContextOption } from "../../chat/composerChips";
import type { FileUIPart } from "ai";
import type { ChatArtifactRef, KnowledgePin } from "../../types";
import {
  PromptInput,
  PromptInputBody,
  PromptInputFooter,
  PromptInputTextarea,
  PromptInputTools,
} from "@/components/ai-elements/prompt-input";
import { Alert, AlertDescription } from "@/components/ui/alert";
import type {
  ConfiguredModel,
  ModelProviderOption,
  ModelRunSelection,
} from "../../types";
import { cn } from "@/lib/utils";
import { ChatModelMenu } from "./ChatModelMenu";
import { ComposerChipTray, ComposerInlineReferenceControls } from "./ComposerChipTray";
import { DeepResearchChip } from "./DeepResearchControls";
import {
  DEEP_RESEARCH_SKILL_ID, deepResearchAvailability, deepResearchChip, deepResearchMentionSpans, deepResearchMinutes, deepResearchRequest, isDeepResearchChip,
  type DeepResearchMinutes, type DeepResearchRequest,
} from "./deepResearch";
import { useComposerInlineReferences, type InlineComposerItem } from "./useComposerInlineReferences";
import { knowledgePinKey } from "../../knowledge/location";
import { ComposerAssistMenu, ComposerPromptHighlight, type ComposerOption, type ComposerSkill } from "./ComposerAssist";
import { AsOfDatePanel } from "./ComposerAsOf";
import { shortcutFor } from "../../app/shortcuts";
import { formatAsOf } from "../../chat/asOf";
import {
  ComposerAttachmentTray,
  ComposerDropOverlay,
  ComposerIncomingFiles,
  validateAttachment,
  type EvidenceSourceOption,
  type IncomingFiles,
  type MapScreenshot,
  type ReadClipboardImage,
} from "./ComposerAttachments";
import { ComposerAddMenu, ComposerRunExtras, ComposerTile } from "./ComposerControls";
import { hasSteeringBlocker } from "./steerability";
import { useComposerAssist } from "./useComposerAssist";

export type { EvidenceSourceOption, IncomingFiles, MapScreenshot };

const t = i18n.getFixedT(null, "chat");

type Props = {
  attachmentDraft?: ChatDraft;
  inputLabel?: string;
  placeholder?: string;
  prompt: string;
  privateChat: boolean;
  isRunning: boolean;
  isSaving?: boolean;
  isStopping?: boolean;
  error: string | null;
  sendDisabledReason?: string;
  streamAnnouncement: string;
  models: ConfiguredModel[];
  providers: ModelProviderOption[];
  modelSelection: ModelRunSelection;
  skills: ComposerSkill[];
  plugins: ComposerOption[];
  knowledgePins?: readonly KnowledgePin[];
  chips?: readonly ComposerChip[];
  selectedArtifact?: ChatArtifactRef;
  onClearSelectedArtifact?: () => void;
  onRemoveKnowledgePin?: (pin: KnowledgePin) => void;
  onChipsChange?: (chips: ComposerChip[]) => void;
  onSearchContext?: (query: string) => Promise<ContextOption[]>;
  onAddKnowledgePin?: (pin: KnowledgePin) => void;
  /** "Screenshot of World" in the + menu, available when the conversation has a World view. */
  mapScreenshot?: MapScreenshot;
  readClipboardImage?: ReadClipboardImage;
  /** The chat's saved Sources, offered as "Add from Evidence". */
  evidenceSources?: readonly EvidenceSourceOption[];
  onSelectArtifact?: (artifact: ChatArtifactRef) => void;
  onPromptChange: (prompt: string) => void;
  onPrivateChatChange: (enabled: boolean) => void;
  onModelSelectionChange: (selection: ModelRunSelection) => void;
  /** The composer shows the host’s default model until a choice is saved. */
  modelIsDefault: boolean;
  modelName?: string;
  noAccount?: boolean;
  onChooseDefault: () => void;
  /** `deepResearch`: the message selects the deep research Skill, with the chip's limit; absent for an ordinary message. */
  onSend: (prompt: string, files: FileUIPart[], draftText?: string, deepResearch?: DeepResearchRequest, submittedChips?: readonly ComposerChip[]) => boolean | void | Promise<boolean | void>;
  onFollowUp: (text?: string, files?: FileUIPart[], draftText?: string, deepResearch?: DeepResearchRequest, submittedChips?: readonly ComposerChip[]) => boolean | void | Promise<boolean | void>;
  /** Settings › Chat defaults `deep_research_minutes`: where the deep research chip starts. */
  deepResearchDefaultMinutes?: number;
  onAbort: () => void;
  onOpenModelSettings?: () => void;
  /** Rust opens the provider's usage page from the menu's plan line. */
  onOpenUsage?: (provider: string) => void;
  /** Opens the run-profile menu from outside (the default-changed line's Change). */
  openModelMenuSignal?: number;
  /** The next message's as-of date (`YYYY-MM-DD`); it stays for follow-ups until removed. */
  asOf?: string;
  onAsOfChange?: (asOf: string | undefined) => void;
  /** Files to attach from outside the composer (the lightbox's "Add to question"); never sends. */
  incomingFiles?: IncomingFiles;
  /** The composer took `incomingFiles` into its tray (or refused them with its usual alert). */
  onIncomingFilesTaken?: () => void;
  /** A layer over the conversation (the overlaying activity sheet) is open: Esc closes it before it stops a reply. */
  layerOpen?: boolean;
  /** False while the Loupist's Skill catalog is still loading; avoids clearing a saved Deep research chip prematurely. */
  skillsLoaded?: boolean;
  /** Configuration error that blocks submitting a message even if a model profile is selected. */
  blockedSendReason?: string;
};

/**
 * Sizes the message to its text; the CSS max-height caps it and the rest scrolls.
 * `field-sizing: content` is missing from the WebKit of supported macOS releases,
 * where a one-row textarea stayed one row high and cut off a second line.
 * The scroll position is kept, so the line the browser scrolled to (the caret's) stays in view;
 * with the caret at the end, the message scrolls to its last line.
 */
function fitPromptHeight(textarea: HTMLTextAreaElement) {
  // An empty editor is one row. WebKit can still report the old text extent
  // after the first send changes the docked layout and clears the textarea.
  if (!textarea.value) {
    textarea.style.height = "";
    textarea.scrollTop = 0;
    return;
  }
  const { scrollTop } = textarea;
  // Measured without a scrollbar, so a classic one cannot add a line that is not there.
  textarea.style.overflowY = "hidden";
  textarea.style.height = "auto";
  const style = getComputedStyle(textarea);
  const borders = (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0);
  textarea.style.height = `${textarea.scrollHeight + borders}px`;
  textarea.style.overflowY = "";
  // Typing at the end keeps the last line in view even where WebKit has not yet scrolled
  // to the caret when the height changes; elsewhere the browser's own scroll position stays.
  const atEnd = textarea.selectionStart === textarea.value.length && textarea.selectionEnd === textarea.value.length;
  textarea.scrollTop = atEnd ? textarea.scrollHeight : scrollTop;
}


export function ChatComposer({
  attachmentDraft,
  inputLabel = t("chatComposer.messageLoupist"),
  placeholder = t("chatComposer.askLoupistToAddContextForCommands", { loupistName: "Loupist" }),
  prompt,
  privateChat,
  isRunning,
  isStopping = false,
  isSaving = false,
  error,
  sendDisabledReason,
  streamAnnouncement,
  models,
  providers,
  modelSelection,
  skills,
  plugins,
  knowledgePins = [],
  chips,
  selectedArtifact,
  onClearSelectedArtifact,
  onRemoveKnowledgePin,
  onChipsChange,
  onSearchContext,
  onAddKnowledgePin,
  mapScreenshot,
  readClipboardImage,
  evidenceSources,
  onSelectArtifact,
  onPromptChange,
  onPrivateChatChange,
  onModelSelectionChange,
  modelIsDefault,
  modelName,
  noAccount,
  onChooseDefault,
  onSend,
  onFollowUp,
  onAbort,
  onOpenModelSettings,
  onOpenUsage,
  openModelMenuSignal = 0,
  asOf,
  onAsOfChange,
  incomingFiles,
  onIncomingFilesTaken,
  layerOpen = false,
  deepResearchDefaultMinutes,
  skillsLoaded = true,
  blockedSendReason,
}: Props) {
  useTranslation("chat");
  const { userSkills } = useExtensionAvailability();
  const availableSkills = useMemo(() => skills.filter(skill => visibleSkill(skill, userSkills)), [skills, userSkills]);
  const deepSkillEnabled = availableSkills.some((skill) => skill.id === DEEP_RESEARCH_SKILL_ID);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [attachmentCount, setAttachmentCount] = useState(0);
  const onFilesChange = useCallback((count: number) => {
    setAttachmentCount(count);
  }, []);
  const [localChips, setOwnedChips] = useState<ComposerChip[]>(() => [...(chips ?? [])]);
  // Controlled draft chips are read in the same render as pins/ranges on native restoration.
  const ownedChips = chips ?? localChips;
  const deepChip = ownedChips.find(isDeepResearchChip);
  const defaultDeepMinutes = deepResearchMinutes(deepResearchDefaultMinutes);
  // The chip's limit lives in draft.chips so it survives session switches, async config load and post-send resets.
  const deepMinutes = deepChip?.minutes !== undefined ? deepResearchMinutes(deepChip.minutes) : defaultDeepMinutes;
  const ownedChipsRef = useRef(ownedChips);
  ownedChipsRef.current = ownedChips;
  const onChipsChangeRef = useRef(onChipsChange);
  onChipsChangeRef.current = onChipsChange;
  const updateChips = useCallback((next: ComposerChip[]) => {
    ownedChipsRef.current = next;
    setOwnedChips(next);
    onChipsChangeRef.current?.(next);
  }, []);
  useEffect(() => {
    if (!skillsLoaded || deepSkillEnabled || !deepChip) return;
    updateChips(ownedChipsRef.current.filter((existing) => !isDeepResearchChip(existing)));
  }, [skillsLoaded, deepSkillEnabled, deepChip, updateChips]);
  const [isComposing, setIsComposing] = useState(false);
  const assistId = useId();
  const runHelpId = useId();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const highlightRef = useRef<HTMLDivElement>(null);
  const chipItem = (chip: ComposerChip): InlineComposerItem => ({ key: `chip:${chip.key}`, kind: chip.kind, text: composerChipInlineText(chip), label: chip.label,
    onRemove: () => updateChips(ownedChipsRef.current.filter(existing => existing.key !== chip.key)),
    onRestore: () => updateChips([...ownedChipsRef.current.filter(existing => existing.key !== chip.key), chip]) });
  const pinItem = (pin: KnowledgePin): InlineComposerItem => ({ key: `pin:${knowledgePinKey(pin)}`, kind: pin.kind === "source" && pin.spanId ? "source_span" : pin.kind, text: pin.selection?.text ? `“${pin.selection.text}”` : `⟦${pin.label}⟧`, label: pin.label,
    onRemove: () => onRemoveKnowledgePin?.(pin), onRestore: () => onAddKnowledgePin?.(pin) });
  const artifactItem = (artifact: ChatArtifactRef): InlineComposerItem => ({ key: `artifact:${artifact.artifact_id}:${artifact.revision}`, kind: "artifact", text: `⟦${artifact.title}⟧`, label: artifact.title,
    onRemove: () => onClearSelectedArtifact?.(), onRestore: () => onSelectArtifact?.(artifact) });
  const inlineItems = [...ownedChips.filter(chip => chip.kind !== "skill").map(chipItem), ...knowledgePins.map(pinItem), ...(selectedArtifact ? [artifactItem(selectedArtifact)] : [])];
  const inline = useComposerInlineReferences({ prompt, onPromptChange, items: inlineItems, draft: attachmentDraft, textarea: textareaRef });
  const deepMentionSpans = useMemo(
    () => (deepSkillEnabled ? deepResearchMentionSpans(prompt, inline.references) : []),
    [deepSkillEnabled, prompt, inline.references],
  );
  const typedDeepMention = deepMentionSpans.length > 0;
  const deepActive = deepSkillEnabled && (Boolean(deepChip) || typedDeepMention);
  // Deep research, like files and references, makes Send queue the message rather than guide the reply.
  const hasAttachedContext = hasSteeringBlocker({
    hasFiles: attachmentCount > 0,
    hasPins: knowledgePins.length > 0,
    hasSelectedArtifact: Boolean(selectedArtifact),
    hasAsOf: Boolean(asOf),
    hasDeepResearch: Boolean(deepChip) || typedDeepMention,
  });

  const steering = useRef(false);
  const mountedRef = useRef(true);
  const admittedTimer = useRef<number | null>(null);
  const [guidance, setGuidance] = useState<{ text: string; phase: "pending" | "admitted" } | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (admittedTimer.current !== null) window.clearTimeout(admittedTimer.current);
    };
  }, []);
  const selectedModel = models.find(
    (model) => model.id === modelSelection.model_profile_id,
  );
  const accountConnected = noAccount === undefined ? hasAiAccount({ models, providers }) : !noAccount;
  const deepAvailability = deepResearchAvailability({ accountConnected });
  const syncHighlightScroll = (target: HTMLTextAreaElement) => {
    const highlight = highlightRef.current;
    if (!highlight) return;
    // A classic (always shown) scrollbar narrows the textarea's lines; the highlight wraps at the same width.
    const style = getComputedStyle(target);
    const scrollbar = Math.max(0, target.offsetWidth - target.clientWidth - (parseFloat(style.borderLeftWidth) || 0) - (parseFloat(style.borderRightWidth) || 0));
    highlight.style.setProperty("--composer-scrollbar", `${scrollbar}px`);
    highlight.scrollTop = target.scrollTop;
    highlight.scrollLeft = target.scrollLeft;
  };

  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    fitPromptHeight(textarea);
    syncHighlightScroll(textarea);
  }, [prompt]);

  // A wider or narrower window rewraps the text, so the message is fitted again.
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea || typeof ResizeObserver === "undefined") return;
    let width = textarea.clientWidth;
    const observer = new ResizeObserver(() => {
      if (textarea.clientWidth === width) return;
      fitPromptHeight(textarea);
      syncHighlightScroll(textarea);
      width = textarea.clientWidth;
    });
    observer.observe(textarea);
    return () => observer.disconnect();
  }, []);

  const addChip = (chip: ComposerChip) => {
    updateChips([...ownedChips.filter((existing) => existing.key !== chip.key), chip]);
  };

  /** The + menu's, bottom toolbar's, and Skill list's "Deep research": the chip, at Chat defaults' limit unless it is already there. */
  const selectDeepResearch = () => {
    if (!deepSkillEnabled || !deepAvailability.available) return;
    addChip(deepResearchChip(deepChip?.minutes));
  };

  const setDeepMinutes = (minutes: DeepResearchMinutes) => {
    if (deepChip) {
      updateChips(ownedChipsRef.current.map((existing) => (isDeepResearchChip(existing) ? { ...existing, minutes } : existing)));
      return;
    }
    if (typedDeepMention) addChip(deepResearchChip(minutes));
  };

  const keepComposerFocus = () => {
    textareaRef.current?.focus();
  };

  const removeDeepResearch = () => {
    const removedDeepChip = ownedChipsRef.current.find(isDeepResearchChip);
    const clearDeepChip = () => {
      if (ownedChipsRef.current.some(isDeepResearchChip)) {
        updateChips(ownedChipsRef.current.filter((existing) => !isDeepResearchChip(existing)));
      }
    };
    const restoreDeepChip = () => {
      if (!removedDeepChip) return;
      updateChips([...ownedChipsRef.current.filter((existing) => !isDeepResearchChip(existing)), removedDeepChip]);
    };
    clearDeepChip();
    if (deepMentionSpans.length) {
      inline.removeSpans(deepMentionSpans, {
        collapseSpace: true,
        focus: true,
        onUndo: removedDeepChip ? restoreDeepChip : undefined,
        onRedo: removedDeepChip ? clearDeepChip : undefined,
      });
    } else {
      keepComposerFocus();
    }
  };

  const assist = useComposerAssist({
    prompt,
    asOf,
    onAsOfChange,
    onSearchContext,
    skills: availableSkills,
    deepSkillEnabled,
    deepAvailability,
    inline,
    textareaRef,
    onAddChip: addChip,
    onSelectDeepResearch: selectDeepResearch,
    chipItem,
    pinItem,
    artifactItem,
    onAddKnowledgePin,
    onSelectArtifact,
  });

  const handlePromptChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const { value, selectionStart } = event.target;
    inline.rememberSelection(event.target);
    if (!isComposing && value.slice(0, selectionStart).endsWith(" ") && assist.applyTypedAsOf(value, selectionStart)) return;
    inline.edit(value);
    if (!isComposing) assist.syncTrigger(event.target);
  };

  const preserveComposerFocus = (
    event: { preventDefault: () => void },
  ) => {
    event.preventDefault();
  };

  const queueFollowUp = () => {
    textareaRef.current?.form?.requestSubmit();
    keepComposerFocus();
  };

  const showAdmitted = (text: string) => {
    setGuidance({ text, phase: "admitted" });
    if (admittedTimer.current !== null) window.clearTimeout(admittedTimer.current);
    admittedTimer.current = window.setTimeout(() => {
      admittedTimer.current = null;
      setGuidance((current) => current?.phase === "admitted" && current.text === text ? null : current);
    }, 1600);
  };

  const steerCurrent = () => {
    // A second press while the first is still waiting must not drop the draft or start another steer.
    // The keyboard shortcut reaches here without the Guide button's disabled state.
    if (steering.current || sendDisabledReason) return;
    const source = prompt;
    const text = composeSubmission(source, ownedChips, inline.references);
    if (!text) return;
    if (hasAttachedContext) {
      setAttachmentError(t("chatComposer.useSendNextToIncludeAttachedFilesOrReferences"));
      return;
    }
    if (admittedTimer.current !== null) {
      window.clearTimeout(admittedTimer.current);
      admittedTimer.current = null;
    }
    steering.current = true;
    setGuidance({ text, phase: "pending" });
    const submittedChips = [...ownedChipsRef.current];
    const finish = (sent: boolean | void) => {
      steering.current = false;
      // The composer can unmount while the steer is in flight (thread switch). The
      // cleanup already cleared the admitted timer; do not schedule another or set state.
      if (!mountedRef.current) return;
      if (sent === false) {
        setGuidance((current) => current?.phase === "pending" && current.text === text ? null : current);
        return;
      }
      updateChips(ownedChipsRef.current.filter((chip) => !submittedChips.includes(chip)));
      showAdmitted(text);
    };
    void Promise.resolve(onSend(text, [], source, undefined, submittedChips)).then(finish, () => finish(false));
    keepComposerFocus();
  };

  const handlePromptKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      if (event.key === "Enter") event.preventDefault();
      return;
    }
    if (inline.keyDown(event)) return;
    if (event.key === "Enter" && !event.shiftKey && assist.applyTypedAsOf(event.currentTarget.value, event.currentTarget.selectionStart)) {
      event.preventDefault();
      return;
    }
    if (event.key === "Backspace" && !event.currentTarget.value && event.currentTarget.selectionStart === 0) {
      // Backspace at the start of an empty message removes the last chip; the as-of chip goes last.
      if (ownedChips.length) { event.preventDefault(); updateChips(ownedChips.slice(0, -1)); return; }
      const lastPin = knowledgePins.at(-1);
      if (lastPin && onRemoveKnowledgePin) { event.preventDefault(); onRemoveKnowledgePin(lastPin); return; }
      if (selectedArtifact && onClearSelectedArtifact) { event.preventDefault(); onClearSelectedArtifact(); return; }
      if (asOf && onAsOfChange) { event.preventDefault(); onAsOfChange(undefined); return; }
    }
    if (assist.handleAssistKeyDown(event)) return;
    // Esc stops the reply in progress (the Stop tile's shortcut); an open menu took it above, and a
    // layer over the conversation closes first.
    if (isRunning && event.key === "Escape" && !isStopping && !layerOpen) {
      event.preventDefault();
      onAbort();
      return;
    }
    // Enter queues. ⌘Enter / Ctrl+Enter guides the reply in progress. Shift+Enter stays a new line.
    if (isRunning && event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (canSteer && !(event.metaKey || event.ctrlKey)) steerCurrent();
      else queueFollowUp();
    }
  };

  const submission = composeSubmission(prompt, ownedChips, inline.references);
  const showSend = isRunning && !sendDisabledReason && (Boolean(submission) || attachmentCount > 0);
  const showGuide = isRunning && !isSaving && Boolean(submission);
  const canSteer = showGuide && !sendDisabledReason && !hasAttachedContext;
  const showRunHelp = isRunning && (Boolean(submission) || hasAttachedContext);

  return (
    // Not aria-busy while a reply runs: the reply is what changes, and a busy composer would hold back
    // its own status region (start, stop, guidance) until the reply ended.
    <div className="composer-shell"
      onChangeCapture={(event) => {
        if (event.target instanceof HTMLInputElement && event.target.type === "file") setAttachmentError(null);
      }}
      onPasteCapture={(event) => {
        const items = event.clipboardData?.items;
        if (items && [...items].some((item) => item.kind === "file")) setAttachmentError(null);
      }}
      onDropCapture={(event) => {
        if (event.dataTransfer.types.includes("Files")) setAttachmentError(null);
      }}>
      <span className="sr-only" role="status" aria-live="polite">
        {streamAnnouncement}
      </span>

      {(error || attachmentError) && (
        <Alert variant="destructive" className="composer-error" role="alert">
          <AlertDescription>{error ?? attachmentError}</AlertDescription>
        </Alert>
      )}

      {assist.datePanel ? (
        <AsOfDatePanel
          initial={assist.datePanel.initial}
          onSet={(date) => { onAsOfChange?.(date); assist.closeDatePanel(false); }}
          onCancel={() => assist.closeDatePanel(false)}
          onBack={() => assist.closeDatePanel(true)}
        />
      ) : assist.activeTrigger ? (
        <ComposerAssistMenu
          id={assistId}
          menuRef={assist.assistRef}
          trigger={assist.activeTrigger}
          options={assist.assistOptions}
          activeOption={assist.activeOption}
          onHover={assist.setActiveOption}
          onSelect={assist.selectAssist}
        />
      ) : null}

      <PromptInput
        attachmentDraft={attachmentDraft}
        className={cn(
          "composer",
          isRunning && "composer-running",
          privateChat && "composer-private",
          isStopping && "composer-stopping",
        )}
        multiple
        maxFiles={4}
        maxFileSize={25 * 1024 * 1024}
        validateFile={validateAttachment}
        onError={({ message }) => setAttachmentError(message)}
        captureSnapshot={(text) => {
          const chips = [...ownedChipsRef.current];
          const next = composeSubmission(text, chips, inline.references);
          const deepResearch = deepSkillEnabled ? deepResearchRequest(next, deepMinutes) : undefined;
          return { text, chips, next, deepResearch, sendDisabledReason };
        }}
        onSubmit={async ({ text, files, snapshot }) => {
          const disabledReason = snapshot ? snapshot.sendDisabledReason : sendDisabledReason;
          if (disabledReason) return false;
          const submittedText = snapshot ? snapshot.text : text;
          const submittedChips = snapshot ? snapshot.chips : [...ownedChipsRef.current];
          const next = snapshot ? snapshot.next : composeSubmission(submittedText, submittedChips, inline.references);
          if (!next && files.length === 0) return false;
          if (
            files.some((file) => file.mediaType.startsWith("image/")) &&
            !selectedModel?.input.includes("image")
          ) {
            setAttachmentError(t("chatComposer.theSelectedModelDoesNotAcceptImages"));
            return false;
          }
          setAttachmentError(null);
          const deepResearch = snapshot ? snapshot.deepResearch : (deepSkillEnabled ? deepResearchRequest(next, deepMinutes) : undefined);
          const extraArgs: [DeepResearchRequest?, (readonly ComposerChip[])?] =
            submittedChips.length > 0
              ? [deepResearch, submittedChips]
              : deepResearch ? [deepResearch] : [];
          if (isRunning) {
            const queued = await onFollowUp(next, files, submittedText, ...extraArgs);
            keepComposerFocus();
            if (queued !== false && mountedRef.current) {
              updateChips(ownedChipsRef.current.filter((chip) => !submittedChips.includes(chip)));
            }
            return queued !== false;
          }
          const sent = (await onSend(next, files, submittedText, ...extraArgs)) !== false;
          if (sent && mountedRef.current) {
            updateChips(ownedChipsRef.current.filter((chip) => !submittedChips.includes(chip)));
            // Sent from the tile with the keyboard: the emptied message disables it, so the message takes focus back.
            const focused = document.activeElement;
            if (!focused || focused === document.body || (focused instanceof HTMLElement && focused.closest(".composer-run-actions"))) keepComposerFocus();
          }
          return sent;
        }}
      >
        {/* Non-visual helpers stay before Band 0 so hidden anchors never sit between Band 0 and .composer-body. */}
        <ComposerIncomingFiles request={incomingFiles} onTaken={onIncomingFilesTaken} />
        <ComposerDropOverlay />

        {/* Band 0: optional top context strip (0px when empty). */}
        <ComposerAttachmentTray onFilesChange={onFilesChange} />
        {/* Waiting is said here. Once accepted, the Guiding row the conversation log adds says it,
            so the accepted note is a new element that only shows. */}
        {guidance ? (
          <p key={guidance.phase} className="composer-guidance" data-state={guidance.phase} role={guidance.phase === "pending" ? "status" : undefined} title={guidance.text}>
            {t(guidance.phase === "pending" ? "chatComposer.guidancePending" : "chatComposer.guidanceAdmitted", { text: guidance.text })}
          </p>
        ) : null}
        {privateChat ? <div className="composer-private-status"><span className="composer-private-chip">
          <EyeOffIcon aria-hidden="true" /><span>{t("chatComposer.privateChip")}</span>
          <button type="button" aria-label={t("chatComposer.privateOff")} onClick={() => { onPrivateChatChange(false); keepComposerFocus(); }}><XIcon aria-hidden="true" /></button>
        </span><p className="composer-private-note">{t("chatComposer.privateStatus")}</p></div> : null}
        <ComposerChipTray
          chips={ownedChips.filter(chip => chip.kind === "skill" && !isDeepResearchChip(chip))}
          asOf={asOf}
          onRemoveChip={(chip) => { updateChips(ownedChips.filter((existing) => existing.key !== chip.key)); keepComposerFocus(); }}
          onEditAsOf={() => assist.openDatePanel(asOf)}
          onRemoveAsOf={() => { onAsOfChange?.(undefined); textareaRef.current?.focus(); }}
        />

        {/* Row 1: full-width auto-growing textarea, plus inline reference controls and run help. */}
        <PromptInputBody className="composer-body">
          <div
            className={cn("composer-prompt", isComposing && "is-composing")}
            onCompositionStart={() => setIsComposing(true)}
            onCompositionEnd={() => setIsComposing(false)}
          >
            <ComposerPromptHighlight
              prompt={prompt}
              skills={availableSkills}
              plugins={plugins}
              highlightRef={highlightRef}
              references={inline.references}
            />
            <PromptInputTextarea
              ref={textareaRef}
              data-chat-composer="true" aria-label={inputLabel} rows={1}
              aria-describedby={showRunHelp ? runHelpId : undefined}
              aria-keyshortcuts={isRunning ? "Enter Shift+Enter Control+Enter Meta+Enter" : "Enter Shift+Enter"}
              aria-autocomplete="list"
              aria-controls={assist.activeTrigger ? assistId : undefined}
              aria-activedescendant={assist.activeTrigger && assist.assistOptions.length ? `${assistId}-${assist.activeOption}` : undefined}
              placeholder={asOf ? t("asOf.placeholder", { date: formatAsOf(asOf) }) : !accountConnected && onOpenModelSettings ? t("chatComposer.connectToAsk") : placeholder}
              value={prompt}
              onChange={handlePromptChange}
              onSelect={event => inline.rememberSelection(event.currentTarget)}
              onBlur={event => { inline.rememberSelection(event.currentTarget); assist.setActiveTrigger(null); }}
              onClick={(event) => { inline.rememberSelection(event.currentTarget); assist.syncTrigger(event.currentTarget); }}
              onScroll={(event) => syncHighlightScroll(event.currentTarget)}
              onKeyDown={handlePromptKeyDown}
              onKeyUp={(event) => {
                if (
                  ["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)
                ) {
                  assist.syncTrigger(event.currentTarget);
                }
              }}
            />
          </div>
          <ComposerInlineReferenceControls items={inlineItems} onRemove={(key) => { inline.remove(key); keepComposerFocus(); }} />
          {showRunHelp ? (
            <p id={runHelpId} className="composer-run-help">
              {isSaving ? (
                <><kbd>{shortcutFor("send").replace("Enter", "↵")}</kbd><span>{t("chatComposer.queueShort")}</span></>
              ) : hasAttachedContext ? (
                <><kbd>{shortcutFor("send").replace("Enter", "↵")}</kbd><span>{t("chatComposer.queueShort")}</span><span className="composer-run-help-sep" aria-hidden="true">·</span><span>{t("chatComposer.queueOnlyWithContext")}</span></>
              ) : (
                <>
                  <kbd>{shortcutFor("send").replace("Enter", "↵")}</kbd>
                  <span>{t("chatComposer.steerShort")}</span>
                  <span className="composer-run-help-sep" aria-hidden="true">·</span>
                  <kbd>{shortcutFor("guide").replace("Enter", "↵")}</kbd>
                  <span>{t("chatComposer.queueShort")}</span>
                </>
              )}
            </p>
          ) : null}
        </PromptInputBody>

        {/* Row 2: unified bottom toolbar (+, Deep research launcher/chip, model picker, run actions). */}
        <PromptInputFooter className="composer-footer">
          <div className="composer-toolbar-start">
            <ComposerAddMenu
              privateChat={privateChat}
              onPrivateChatChange={onPrivateChatChange}
              onAttachmentError={setAttachmentError}
              mapScreenshot={mapScreenshot}
              readClipboardImage={readClipboardImage}
              evidenceSources={evidenceSources}
              onAddKnowledgePin={onAddKnowledgePin}
              deepResearch={deepSkillEnabled ? { availability: deepAvailability, onSelect: selectDeepResearch } : undefined}
            />
            {deepActive ? (
              <DeepResearchChip
                minutes={deepMinutes}
                onMinutesChange={setDeepMinutes}
                onRemove={removeDeepResearch}
              />
            ) : null}
          </div>
          <PromptInputTools className="composer-tools">
          {/* Without an AI account the connect action takes the send slot. */}
          {accountConnected ? <ChatModelMenu
            models={models}
            providers={providers}
            selection={modelSelection}
            openSignal={openModelMenuSignal}
            onSelectionChange={onModelSelectionChange}
            onManageModels={onOpenModelSettings}
            onOpenUsage={onOpenUsage}
            modelName={modelName}
            isDefault={modelIsDefault}
            onChooseDefault={onChooseDefault}
          /> : null}
          {!isRunning && !accountConnected && onOpenModelSettings ? (
            <ChatModelMenu noAccount models={models} providers={providers} selection={modelSelection} onSelectionChange={onModelSelectionChange}
              onManageModels={onOpenModelSettings} isDefault={modelIsDefault} onChooseDefault={onChooseDefault} />
          ) : (
            <div className="composer-run-actions">
              {isRunning ? <ComposerRunExtras
                showSend={showSend}
                showGuide={showGuide}
                canSteer={canSteer}
                guidePending={guidance?.phase === "pending"}
                onQueue={queueFollowUp}
                onSteer={steerCurrent}
                onPreserveFocus={preserveComposerFocus}
              /> : null}
              <ComposerTile
                running={isRunning}
                saving={isSaving}
                stopping={isStopping}
                prompt={submission}
                hasModel={Boolean(
                  !sendDisabledReason && !blockedSendReason && selectedModel && selectedModel.credential_source !== "missing" &&
                  modelSelection.thinking_level,
                )}
                disabledReason={
                  sendDisabledReason ?? blockedSendReason ?? (selectedModel?.credential_source === "missing"
                    ? t("chatComposer.connectAModelProvider")
                    : modelSelection.model_profile_id
                    ? t("chatComposer.chooseAThinkingLevel")
                    : t("chatComposer.chooseAModel"))
                }
                onAbort={onAbort}
                onPreserveFocus={preserveComposerFocus}
              />
            </div>
          )}
          </PromptInputTools>
        </PromptInputFooter>
      </PromptInput>
      <p className="composer-disclosure">{t("chatComposer.informationDisclosure")}</p>
    </div>
  );
}
