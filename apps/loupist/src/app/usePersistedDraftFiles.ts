import { useEffect, type MutableRefObject } from "react";
import i18n from "@/i18n";
import type { ChatDraft, DraftFilesOwner } from "./useChatDrafts";
import type { LoupistBridge } from "../types";

function draftFilesOwner(
  draft: ChatDraft,
  writes: MutableRefObject<Promise<void>>,
  bridge: LoupistBridge,
  report: (message: string) => void,
): DraftFilesOwner {
  const owner: DraftFilesOwner = {
    identity: { loupist_id: "", thread_id: "" },
    mounted: true,
    writes,
    bridge,
    report,
    write: (files) => {
      // A user edit replaces the hydration baseline. Drop the read so its data URLs are not kept.
      if (owner.hydrationBaseline && files !== owner.hydrationBaseline) {
        owner.pendingRead = undefined;
        owner.hydrationBaseline = undefined;
      }
      const target = { loupist_id: owner.identity.loupist_id, thread_id: owner.identity.thread_id };
      const value = files.map(file => ({ id: file.id, filename: file.filename ?? "attachment", mediaType: file.mediaType, url: file.url }));
      owner.writes.current = owner.writes.current.then(async () => {
        if (value.some(file => !file.url.startsWith("data:"))) throw new Error("draft_attachment_unreadable");
        await owner.bridge.chatDraftFilesWrite(target, value);
      }).catch(() => { if (owner.mounted) owner.report(i18n.t("chat:messageSchedules.draftFilesFailed")); });
    },
  };
  draft.filesOwner = owner;
  return owner;
}

/**
 * Reads a chat's saved attachments once, then writes later tray edits through one
 * serial queue shared with session creation (`fileWrites`).
 */
export function usePersistedDraftFiles(
  bridge: LoupistBridge,
  draft: ChatDraft | null,
  loupistId: string | null,
  threadId: string | null,
  refresh: () => void,
  writes: MutableRefObject<Promise<void>>,
  report: (message: string) => void,
) {
  useEffect(() => {
    if (!draft || !loupistId || !threadId) return;
    const identity = { loupist_id: loupistId, thread_id: threadId };
    const initialFiles = draft.files;
    let current = true;
    // One owner for the draft's lifetime. Adoption and later visits retarget its key;
    // unmount drops only the live callback, so a send still in flight can finish the write.
    const owner = draft.filesOwner ?? draftFilesOwner(draft, writes, bridge, report);
    owner.identity = identity;
    owner.writes = writes;
    owner.bridge = bridge;
    owner.report = report;
    owner.mounted = true;
    draft.onFilesChanged = owner.write;
    if (!initialFiles.length) {
      // Promotion reads this promise. The visit flag only decides whether this effect paints the tray.
      owner.hydrationBaseline = initialFiles;
      const pending = writes.current.then(() => bridge.chatDraftFilesRead(identity));
      owner.pendingRead = pending;
      void pending.then(files => {
        if (current && draft.files === initialFiles && files.length) {
          draft.files = files.map(file => ({ ...file, type: "file" as const }));
          refresh();
        }
        // Applied, empty, or already replaced. A rejected read stays while the tray still matches the baseline.
        if (owner.pendingRead === pending) {
          owner.pendingRead = undefined;
          owner.hydrationBaseline = undefined;
        }
      }).catch(() => {});
    }
    return () => {
      current = false;
      owner.mounted = false;
      if (draft.onFilesChanged === owner.write) delete draft.onFilesChanged;
    };
  }, [bridge, draft, loupistId, threadId, refresh, writes, report]);
}
