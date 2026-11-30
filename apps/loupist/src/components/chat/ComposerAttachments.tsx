import i18n, { useTranslation } from "@/i18n";
import {
  ClipboardIcon,
  FileIcon,
  MapIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { formatNumber } from "@/i18n/format";
import type { KnowledgePin, LoupistBridge } from "../../types";
import {
  PromptInputActionMenuItem,
  pastedImage,
  usePromptInputAttachments,
} from "@/components/ai-elements/prompt-input";
import { Spinner } from "@/components/ui/spinner";
import { isMacPlatform } from "../../app/shortcuts";
import { fileSize } from "../../chat/fileSize";

const t = i18n.getFixedT(null, "chat");

export type ReadClipboardImage = LoupistBridge["clipboardReadImage"];

export const validateAttachment = (file: File) =>
  file.type.startsWith("image/") && file.size > 5 * 1024 * 1024
    ? t("chatComposer.imageAttachmentsMustBe5MBOrSmaller")
    : undefined;

export type IncomingFiles = { id: number; files: File[] };

/** Attaches files handed in from outside through the tray's own checks: size, count and type. */
export function ComposerIncomingFiles({ request, onTaken }: { request?: IncomingFiles; onTaken?: () => void }) {
  const attachments = usePromptInputAttachments();
  const taken = useRef<number | null>(null);
  useEffect(() => {
    if (!request || taken.current === request.id) return;
    taken.current = request.id;
    attachments.add(request.files);
    onTaken?.();
  }, [attachments, onTaken, request]);
  return null;
}

/** The files attached to the next message; a file still being read counts, and the tray says so until it is in. */
export function ComposerAttachmentTray({ onFilesChange }: { onFilesChange: (count: number) => void}) {
  useTranslation("chat");
  const attachments = usePromptInputAttachments();
  const { reading } = attachments;
  useEffect(() => {
    onFilesChange(attachments.files.length + reading);
  }, [attachments.files, reading, onFilesChange]);
  if (attachments.files.length === 0 && reading === 0) return null;
  const count = attachments.files.length;
  const readingLabel = t("chatComposer.attachments.reading", { count: reading, formattedCount: formatNumber(reading) });
  const name = (filename?: string) => filename ?? t("chatComposer.attachmentName");
  // The size of the file the user picked, in the one format files use everywhere ("1.2 MB").
  const size = (bytes?: number) => bytes === undefined ? "" : fileSize(bytes);
  const titled = (file: { filename?: string; sizeBytes?: number }) => [name(file.filename), size(file.sizeBytes)].filter(Boolean).join(" · ");
  // The × goes away with its file, so focus returns to the message rather than to the page.
  const remove = (id: string, event: { currentTarget: HTMLElement }) => {
    const message = event.currentTarget.closest("form")?.querySelector("textarea");
    attachments.remove(id);
    message?.focus();
  };
  return (
    <div className="composer-attachments" role="group" aria-label={count ? t("chatComposer.attachments.count", { count, formattedCount: formatNumber(count) }) : readingLabel}>
      {attachments.files.map((file) => file.mediaType.startsWith("image/") ? (
        <figure className="composer-thumb" key={file.id} title={titled(file)}>
          <img src={file.url} alt={name(file.filename)} />
          <button type="button" aria-label={t("chatComposer.removeAttachment", { value1: name(file.filename) })} onClick={(event) => remove(file.id, event)}>
            <XIcon aria-hidden="true" />
          </button>
        </figure>
      ) : (
        <span className="composer-file-chip" key={file.id} title={titled(file)}>
          <FileIcon aria-hidden="true" />
          <span className="composer-file-name">{name(file.filename)}</span>
          {file.sizeBytes === undefined ? null : <span className="composer-file-size gg-num">{size(file.sizeBytes)}</span>}
          <button type="button" aria-label={t("chatComposer.removeAttachment", { value1: name(file.filename) })} onClick={(event) => remove(file.id, event)}>
            <XIcon aria-hidden="true" />
          </button>
        </span>
      ))}
      <span className="composer-attachments-meta">
        {reading ? <span className="composer-attachments-reading" role="status"><Spinner aria-hidden="true" />{readingLabel}</span> : null}
        {count ? t("chatComposer.attachments.count", { count, formattedCount: formatNumber(count) }) : null}
        {count >= 2 ? <button type="button" onClick={(event) => { const message = event.currentTarget.closest("form")?.querySelector("textarea"); for (const file of [...attachments.files]) attachments.remove(file.id); message?.focus(); }}>{t("chatComposer.attachments.clearAll")}</button> : null}
      </span>
    </div>
  );
}

/**
 * While files are dragged over the chat column, one overlay names the drop and
 * its limits; dropping anywhere in the column attaches (context-rail.md R2).
 */
export function ComposerDropOverlay() {
  useTranslation("chat");
  const attachments = usePromptInputAttachments();
  const anchor = useRef<HTMLSpanElement>(null);
  const [column, setColumn] = useState<HTMLElement | null>(null);
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    const element = anchor.current?.closest<HTMLElement>(".chat-workspace") ?? null;
    setColumn(element);
    if (!element) return undefined;
    let depth = 0;
    const hasFiles = (event: DragEvent) => Boolean(event.dataTransfer?.types?.includes("Files"));
    const enter = (event: DragEvent) => { if (!hasFiles(event)) return; depth += 1; setDragging(true); };
    const over = (event: DragEvent) => { if (hasFiles(event)) event.preventDefault(); };
    const leave = (event: DragEvent) => { if (!hasFiles(event)) return; depth = Math.max(0, depth - 1); if (!depth) setDragging(false); };
    const drop = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      depth = 0;
      setDragging(false);
      // The composer form handles drops on itself; everything else in the column lands here.
      if ((event.target as Element | null)?.closest?.("form")) return;
      if (event.dataTransfer?.files.length) attachments.add(event.dataTransfer.files);
    };
    element.addEventListener("dragenter", enter);
    element.addEventListener("dragover", over);
    element.addEventListener("dragleave", leave);
    element.addEventListener("drop", drop);
    return () => {
      element.removeEventListener("dragenter", enter);
      element.removeEventListener("dragover", over);
      element.removeEventListener("dragleave", leave);
      element.removeEventListener("drop", drop);
    };
  }, [attachments]);
  return <>
    <span ref={anchor} hidden />
    {dragging && column ? createPortal(
      <div className="composer-drop-overlay" aria-live="polite">
        <p className="composer-drop-title">{t("chatComposer.drop.title")}</p>
        <p className="composer-drop-limits">{t("chatComposer.drop.limits")}</p>
      </div>,
      column,
    ) : null}
  </>;
}

export type MapScreenshot = {
  /** Read when the menu opens: whether a drawn map is there to capture. */
  status: () => "ready" | "empty" | "closed";
  take: () => Promise<File | null>;
};
export type EvidenceSourceOption = { key: string; label: string; pin: KnowledgePin };

/** Attaches a PNG of the map the user is looking at, with the export footer (context-rail.md X14). */
export function MapScreenshotAction({ mapScreenshot, onError }: { mapScreenshot: MapScreenshot; onError: (message: string | null) => void }) {
  useTranslation("chat");
  const attachments = usePromptInputAttachments();
  const status = mapScreenshot.status();
  const reason = status === "empty" ? t("chatComposer.attach.mapEmpty") : status === "closed" ? t("chatComposer.attach.mapClosed") : undefined;
  return (
    <PromptInputActionMenuItem
      disabled={status !== "ready"}
      title={reason}
      onSelect={(event) => {
        event.preventDefault();
        onError(null);
        void mapScreenshot.take().then((file) => {
          if (file) attachments.add([file]);
          else onError(t("chatComposer.attach.mapFailed"));
        }).catch(() => onError(t("chatComposer.attach.mapFailed")));
      }}
    >
      {/* Why it is unavailable is the row's tooltip, so the label never wraps. */}
      <MapIcon />{t("chatComposer.attach.mapScreenshot")}
    </PromptInputActionMenuItem>
  );
}

export function ClipboardAttachmentAction({
  onError,
  readClipboardImage,
}: {
  onError: (message: string | null) => void;
  readClipboardImage?: ReadClipboardImage;
}) {
  useTranslation("chat");
  const attachments = usePromptInputAttachments();

  const attachClipboard = async () => {
    onError(null);
    try {
      const image = await readClipboardImage?.();
      switch (image?.status) {
        case "image": {
          const bytes = Uint8Array.from(atob(image.dataBase64), (byte) => byte.charCodeAt(0));
          attachments.add([pastedImage(new Blob([bytes], { type: "image/png" }))]);
          break;
        }
        case "noImage":
          onError(t("chatComposer.theClipboardDoesNotContainAnAttachableImage"));
          break;
        case "tooLarge":
          onError(t("chatComposer.imageAttachmentsMustBe5MBOrSmaller"));
          break;
        default:
          onError(t("chatComposer.clipboardNotRead", { paste: isMacPlatform() ? "⌘V" : "Ctrl+V" }));
      }
    } catch {
      onError(t("chatComposer.couldNotAttachClipboardContents"));
    }
  };

  return (
    <PromptInputActionMenuItem onSelect={() => { void attachClipboard(); }}>
      <ClipboardIcon />{t("chatComposer.attach.pasteImage")}</PromptInputActionMenuItem>
  );
}
