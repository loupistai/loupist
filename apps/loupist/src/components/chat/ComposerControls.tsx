import i18n, { useTranslation } from "@/i18n";
import {
  ArrowUpIcon,
  CornerDownRightIcon,
  EyeOffIcon,
  LibraryIcon,
  PlusIcon,
  SquareIcon,
} from "lucide-react";
import { useRef, useState } from "react";
import { useInputModality } from "@/lib/inputModality";
import type { KnowledgePin } from "../../types";
import {
  PromptInputActionAddAttachments,
  PromptInputActionMenu,
  PromptInputActionMenuContent,
  PromptInputActionMenuItem,
  PromptInputActionMenuTrigger,
  PromptInputButton,
  usePromptInputAttachments,
} from "@/components/ai-elements/prompt-input";
import { InputGroupButton } from "@/components/ui/input-group";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { DeepResearchMenuItem } from "./DeepResearchControls";
import type { DeepResearchAvailability } from "./deepResearch";
import { shortcutFor } from "../../app/shortcuts";
import {
  DropdownMenuCheckboxItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import {
  ClipboardAttachmentAction,
  MapScreenshotAction,
  type EvidenceSourceOption,
  type MapScreenshot,
  type ReadClipboardImage,
} from "./ComposerAttachments";

const t = i18n.getFixedT(null, "chat");

/** Space between the composer's top edge and a menu that opens above it (`.composer-assist`). */
const COMPOSER_MENU_GAP = 10;

/** The + menu at the composer's leading edge: files, the clipboard, the map, saved Sources and private chat. */
export function ComposerAddMenu({
  privateChat,
  onPrivateChatChange,
  onAttachmentError,
  mapScreenshot,
  readClipboardImage,
  evidenceSources,
  onAddKnowledgePin,
  deepResearch,
}: {
  /** "Deep research" for the next message, or disabled with its reason; omitted when the Skill is disabled. */
  deepResearch?: { availability: DeepResearchAvailability; onSelect: () => void };
  privateChat: boolean;
  onPrivateChatChange: (enabled: boolean) => void;
  onAttachmentError: (message: string | null) => void;
  mapScreenshot?: MapScreenshot;
  readClipboardImage?: ReadClipboardImage;
  evidenceSources?: readonly EvidenceSourceOption[];
  onAddKnowledgePin?: (pin: KnowledgePin) => void;
}) {
  useTranslation("chat");
  const addTrigger = useRef<HTMLButtonElement>(null);
  const [addMenuOffset, setAddMenuOffset] = useState({ side: 4, align: 0 });
  // The + menu shows its focus ring for keys only (WebKit would ring it after a click from the composer).
  const modality = useInputModality();
  // Radix places a menu against its trigger. The + menu opens from the whole composer instead, like the
  // `@` and `/` menus: left edges aligned, just above the composer's top edge.
  const anchorAddMenu = (open: boolean) => {
    const trigger = addTrigger.current;
    const composer = trigger?.closest<HTMLElement>('[data-slot="input-group"]');
    if (!open || !trigger || !composer) return;
    const from = trigger.getBoundingClientRect(), to = composer.getBoundingClientRect();
    setAddMenuOffset({ side: from.top - to.top + COMPOSER_MENU_GAP, align: to.left - from.left });
  };
  return (
      <PromptInputActionMenu onOpenChange={anchorAddMenu}>
        <PromptInputActionMenuTrigger
          ref={addTrigger}
          className="composer-add-trigger"
          aria-label={t("chatComposer.addToThisMessage")}
          tooltip={t("chatComposer.addToThisMessage")}
          data-input={modality}
        >
          <PlusIcon />
        </PromptInputActionMenuTrigger>
        {/* Closing returns to the message, not the "+" button: its tooltip would cover the Private chip just turned on. */}
        <PromptInputActionMenuContent className="composer-add-menu" data-input={modality} side="top" align="start" sideOffset={addMenuOffset.side} alignOffset={addMenuOffset.align}
          onCloseAutoFocus={(event) => {
            const textarea = addTrigger.current?.closest("form")?.querySelector("textarea");
            if (!textarea) return;
            event.preventDefault();
            textarea.focus();
          }}>
          <DropdownMenuLabel>{t("chatComposer.addToThisMessage")}</DropdownMenuLabel>
          <PromptInputActionAddAttachments label={t("chatComposer.attach.files")} />
          <ClipboardAttachmentAction onError={onAttachmentError} readClipboardImage={readClipboardImage} />
          {mapScreenshot ? <MapScreenshotAction mapScreenshot={mapScreenshot} onError={onAttachmentError} /> : null}
          {evidenceSources?.length && onAddKnowledgePin ? <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{t("chatComposer.attach.fromEvidence")}</DropdownMenuLabel>
            {evidenceSources.map((source) => <PromptInputActionMenuItem key={source.key} title={source.label} onSelect={() => onAddKnowledgePin(source.pin)}>
              <LibraryIcon /><span className="composer-add-menu-label">{source.label}</span>
            </PromptInputActionMenuItem>)}
          </> : null}
          {deepResearch ? <>
            <DropdownMenuSeparator />
            <DeepResearchMenuItem availability={deepResearch.availability} onSelect={deepResearch.onSelect} />
          </> : null}
          <DropdownMenuSeparator />
          <DropdownMenuCheckboxItem className="composer-private-item" data-composer-private checked={privateChat} onCheckedChange={(checked) => onPrivateChatChange(checked === true)}>
            <EyeOffIcon aria-hidden="true" />
            <span className="composer-private-item-copy"><span>{t("chatComposer.privateChat")}</span><small>{t("chatComposer.privateMenuDetail")}</small></span>
          </DropdownMenuCheckboxItem>
        </PromptInputActionMenuContent>
      </PromptInputActionMenu>
  );
}

/**
 * Steer and Queue, offered beside the tile only while a reply runs and the
 * composer has text. When the draft can steer, Guide now is the primary action
 * (Enter) and Queue next is secondary (⌘Enter / Ctrl+Enter); otherwise Queue next is
 * primary (Enter) and Stop steps back to an outline beside them.
 */
export function ComposerRunExtras({
  showSend,
  showGuide,
  canSteer,
  guidePending,
  guideWaiting,
  onQueue,
  onSteer,
  onPreserveFocus,
}: {
  showSend: boolean;
  showGuide: boolean;
  canSteer: boolean;
  guidePending: boolean;
  guideWaiting: boolean;
  onQueue: () => void;
  onSteer: () => void;
  onPreserveFocus: (event: { preventDefault: () => void }) => void;
}) {
  useTranslation("chat");
  return (
    <>
      {showGuide ? (
        <PromptInputButton
          aria-label={t("chatComposer.guideThisResponse")}
          aria-busy={guidePending || guideWaiting || undefined}
          data-composer-steer=""
          className="composer-steer-action"
          data-primary={canSteer ? "true" : undefined}
          disabled={!canSteer || guidePending || guideWaiting}
          tooltip={{
            content: guideWaiting ? t("chatComposer.waitingForReplyToStart") : canSteer
              ? t("chatComposer.guideThisResponseDetail")
              : t("chatComposer.useSendNextToIncludeAttachedFilesOrReferences"),
            shortcut: canSteer && !guideWaiting ? shortcutFor("send") : undefined,
          }}
          variant={canSteer ? "default" : "ghost"}
          onMouseDown={onPreserveFocus}
          onClick={onSteer}
        >
          <CornerDownRightIcon aria-hidden="true" />
          <span className="composer-run-label" aria-hidden="true">{t("chatComposer.steerShort")}</span>
        </PromptInputButton>
      ) : null}
      {showSend ? (
        <PromptInputButton
          aria-label={t("chatComposer.sendNext")}
          className="composer-queue-action"
          data-primary={!canSteer ? "true" : undefined}
          tooltip={{
            content: t("chatComposer.sendNextDetail"),
            shortcut: canSteer ? shortcutFor("guide") : shortcutFor("send"),
          }}
          variant={canSteer ? "ghost" : "default"}
          onMouseDown={onPreserveFocus}
          onClick={onQueue}
        >
          <ArrowUpIcon aria-hidden="true" />
          <span className="composer-run-label" aria-hidden="true">{t("chatComposer.queueShort")}</span>
        </PromptInputButton>
      ) : null}
    </>
  );
}

/**
 * Compact outline Stop button placed to the left of Send while Bot is running with a draft.
 */
export function ComposerBotStop({
  saving,
  stopping,
  onAbort,
  onPreserveFocus,
}: {
  saving: boolean;
  stopping: boolean;
  onAbort: () => void;
  onPreserveFocus: (event: { preventDefault: () => void }) => void;
}) {
  useTranslation("chat");
  const [tooltip, setTooltip] = useState(false);
  const label = saving ? t("memorySaving.skip") : t("chatComposer.stopResponse");
  return (
    <Tooltip open={tooltip} onOpenChange={setTooltip}>
      <TooltipTrigger asChild>
        <InputGroupButton
          className="composer-bot-stop composer-stop-action"
          aria-label={label}
          size="icon-sm"
          variant="ghost"
          type="button"
          aria-disabled={stopping ? true : undefined}
          onMouseDown={onPreserveFocus}
          onClick={(event) => {
            if (stopping) return;
            event.currentTarget.closest("form")?.querySelector("textarea")?.focus();
            onAbort();
          }}
        >
          <SquareIcon aria-hidden="true" />
        </InputGroupButton>
      </TooltipTrigger>
      <TooltipContent side="top">
        {saving ? t("memorySaving.skipDetail") : label}
        <span className="ml-2 text-muted-foreground">{shortcutFor("stop")}</span>
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * Send and Stop are one round accent tile at the composer's trailing edge. The same button stays mounted from idle to running and back: its two
 * icons cross-fade in place (120 ms) and its box never changes. Pressing it
 * leaves focus in the textarea. After Stop it dims and ignores presses until
 * the host confirms.
 */
export function ComposerTile({
  running,
  saving,
  stopping,
  prompt,
  hasModel,
  disabledReason,
  onAbort,
  onPreserveFocus,
}: {
  running: boolean;
  saving: boolean;
  /** Stop was pressed and the host has not confirmed it. */
  stopping: boolean;
  prompt: string;
  hasModel: boolean;
  disabledReason?: string;
  onAbort: () => void;
  onPreserveFocus: (event: { preventDefault: () => void }) => void;
}) {
  useTranslation("chat");
  const attachments = usePromptInputAttachments();
  const [tooltip, setTooltip] = useState(false);
  const submitting = !running && attachments.isSubmitting;
  // A file still being read makes the message sendable: Send waits for it.
  const empty = !prompt.trim() && attachments.files.length === 0 && attachments.reading === 0;
  const label = running ? saving ? t("memorySaving.skip") : t("chatComposer.stopResponse") : t("chatComposer.send");
  return (
    <Tooltip open={running && tooltip} onOpenChange={setTooltip}>
      <TooltipTrigger asChild>
        <InputGroupButton
          className={cn("composer-tile", running ? "composer-stop-action" : "composer-submit")}
          data-state={running ? "stop" : "send"}
          aria-label={label}
          size="icon-sm"
          variant="default"
          type={running ? "button" : "submit"}
          disabled={!running && (empty || !hasModel || submitting)}
          data-blocked={!running && !hasModel ? "" : undefined}
          aria-disabled={running && stopping ? true : undefined}
          title={!running && !hasModel ? disabledReason : undefined}
          onMouseDown={onPreserveFocus}
          onClick={running ? (event) => {
            // Stop turns the tile back into Send, which an empty message disables: the message keeps focus.
            event.currentTarget.closest("form")?.querySelector("textarea")?.focus();
            onAbort();
          } : undefined}
        >
          <span className="composer-tile-icon" data-icon="send" aria-hidden="true">{submitting ? <Spinner /> : <ArrowUpIcon />}</span>
          <span className="composer-tile-icon" data-icon="stop" aria-hidden="true"><SquareIcon /></span>
        </InputGroupButton>
      </TooltipTrigger>
      <TooltipContent side="top">
        {saving ? t("memorySaving.skipDetail") : label}
        <span className="ml-2 text-muted-foreground">{shortcutFor("stop")}</span>
      </TooltipContent>
    </Tooltip>
  );
}
