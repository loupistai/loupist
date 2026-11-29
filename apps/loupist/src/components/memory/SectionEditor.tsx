import { useRef, useState } from "react";
import { mergeSectionText, type Passage } from "./mergeSectionText";
import { XIcon } from "lucide-react";
import { useTranslation } from "@/i18n";
import { formatDate } from "@/i18n/format";
import type { BasisRefView, KnowledgeCatalog, LoupistBridge, PageView, SectionView } from "../../types";
import { commandErrorCode } from "../../lib/errors";
import { sourceTitle } from "../../knowledge/hostSource";
import { Button } from "../ui/button";
import { Disclosure } from "../ui/disclosure";
import { Textarea } from "../ui/textarea";

const refKey = (ref: BasisRefView) => JSON.stringify(ref, Object.keys(ref).sort());

type TrackedConflict = {
  id: number;
  original: string;
  mine: string;
  latest: string;
  /** Exact [start, end) character span of `mine` in the current markdown, or null if manually altered. */
  range: { start: number; end: number } | null;
};

const WORD_CHAR = /[\p{L}\p{M}\p{N}_]/u;

function buildTrackedConflicts(passages: readonly Passage[]): { markdown: string; conflicts: TrackedConflict[] } {
  let markdown = "";
  let nextId = 0;
  const conflicts: TrackedConflict[] = [];
  for (const part of passages) {
    if (typeof part === "string") {
      markdown += part;
    } else {
      const start = markdown.length;
      markdown += part.mine;
      conflicts.push({
        id: nextId++,
        original: part.original,
        mine: part.mine,
        latest: part.latest,
        range: { start, end: markdown.length },
      });
    }
  }
  return { markdown, conflicts };
}

function diffEdit(prev: string, next: string, prevSelection: { start: number; end: number } | null) {
  const oldLen = prev.length;
  const newLen = next.length;
  const minLen = Math.min(oldLen, newLen);
  let p = 0;
  while (p < minLen && prev.charCodeAt(p) === next.charCodeAt(p)) p += 1;
  let s = 0;
  while (s < minLen && prev.charCodeAt(oldLen - 1 - s) === next.charCodeAt(newLen - 1 - s)) s += 1;
  const delta = newLen - oldLen;
  // Never trust a post-edit caret to shrink an ambiguous range: compute the full ambiguity envelope
  // when common prefix and suffix overlap (p + s > minLen).
  let start = p + s <= minLen ? p : Math.max(0, minLen - s);
  let oldEnd = p + s <= minLen ? oldLen - s : Math.min(oldLen, oldLen - (minLen - p));
  // If pre-edit selection was observed and matches this edit, include the entire replaced selection.
  if (
    prevSelection &&
    prevSelection.start >= 0 &&
    prevSelection.start <= prevSelection.end &&
    prevSelection.end <= oldLen &&
    prevSelection.end + delta >= prevSelection.start &&
    prev.slice(0, prevSelection.start) === next.slice(0, prevSelection.start) &&
    prev.slice(prevSelection.end) === next.slice(prevSelection.end + delta)
  ) {
    start = Math.min(start, prevSelection.start);
    oldEnd = Math.max(oldEnd, prevSelection.end);
  }
  return { start, oldEnd, newEnd: oldEnd + delta, delta };
}

function remapConflictRanges(
  conflicts: readonly TrackedConflict[],
  prev: string,
  next: string,
  prevSelection: { start: number; end: number } | null,
): TrackedConflict[] {
  if (prev === next || conflicts.length === 0) return conflicts as TrackedConflict[];
  const edit = diffEdit(prev, next, prevSelection);
  const inserted = next.slice(edit.start, edit.newEnd);
  return conflicts.map((conflict) => {
    const { range } = conflict;
    if (!range) return conflict;
    if (range.start === range.end) {
      if (edit.oldEnd < range.start) {
        return { ...conflict, range: { start: range.start + edit.delta, end: range.end + edit.delta } };
      }
      if (edit.start > range.end) return conflict;
      return { ...conflict, range: null };
    }
    if (edit.oldEnd <= range.start) {
      const joinsStartWord =
        edit.oldEnd === range.start &&
        inserted.length > 0 &&
        WORD_CHAR.test(inserted.at(-1)!) &&
        WORD_CHAR.test(conflict.mine[0]!);
      if (joinsStartWord) return { ...conflict, range: null };
      const shifted = { start: range.start + edit.delta, end: range.end + edit.delta };
      return next.slice(shifted.start, shifted.end) === conflict.mine
        ? { ...conflict, range: shifted }
        : { ...conflict, range: null };
    }
    if (edit.start >= range.end) {
      const joinsEndWord =
        edit.start === range.end &&
        inserted.length > 0 &&
        WORD_CHAR.test(inserted[0]!) &&
        WORD_CHAR.test(conflict.mine.at(-1)!);
      if (joinsEndWord) return { ...conflict, range: null };
      return next.slice(range.start, range.end) === conflict.mine
        ? conflict
        : { ...conflict, range: null };
    }
    return { ...conflict, range: null };
  });
}

/** "Edited by you" on a section whose newest op is the user's edit. */
export function SectionEditedMark({ section }: { section: SectionView }) {
  const { t } = useTranslation("knowledge");
  if (!section.userEdited) return null;
  return <span className="page-chip" data-chip="user-edited">{t("corrections.section.editedByYou", { date: formatDate(section.userEdited.atMs, { year: undefined, month: "short", day: "numeric" }) })}</span>;
}

/**
 * Edits one section in place as the user: its Markdown and the refs it keeps, as
 * removable chips. Save sends the page revision the edit started from; a newer
 * page is the stale-revision state, which keeps the draft and saves against the
 * page read again. The command's result is not used: `onSaved` reads the page again.
 */
export function SectionEditor({ bridge, loupistId, page, section, catalog, onSaved, onCancel, onStale }: {
  bridge: LoupistBridge; loupistId: string; page: PageView; section: SectionView; catalog?: KnowledgeCatalog;
  onSaved: () => Promise<void>; onCancel: () => void; onStale: () => Promise<PageView | undefined>;
}) {
  const { t } = useTranslation("knowledge");
  const [{ markdown, conflicts }, setEditorState] = useState<{ markdown: string; conflicts: TrackedConflict[] }>(() => ({
    markdown: section.markdown,
    conflicts: [],
  }));
  const [refs, setRefs] = useState<BasisRefView[]>(section.basis.refs);
  const removedRefs = useRef(new Set<string>());
  const selectionRef = useRef<{ start: number; end: number } | null>(null);
  const recordSelection = (target: HTMLTextAreaElement) => {
    selectionRef.current = { start: target.selectionStart, end: target.selectionEnd };
  };
  const [base, setBase] = useState({ revision: page.revisionId, section });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<"stale" | "deleted" | "failed" | "manual" | null>(null);
  const unresolved = conflicts.length > 0;
  const choose = (id: number, choice: "mine" | "latest") => {
    setEditorState((current) => {
      const target = current.conflicts.find((item) => item.id === id);
      if (!target) return current;
      if (choice === "mine") {
        return { ...current, conflicts: current.conflicts.filter((item) => item.id !== id) };
      }
      const { range } = target;
      if (!range || current.markdown.slice(range.start, range.end) !== target.mine) {
        // The conflicting span was manually altered and can no longer be replaced unambiguously.
        return current;
      }
      const nextMarkdown = current.markdown.slice(0, range.start) + target.latest + current.markdown.slice(range.end);
      const delta = target.latest.length - (range.end - range.start);
      const nextConflicts = current.conflicts
        .filter((item) => item.id !== id)
        .map((item) => {
          if (!item.range) return item;
          if (item.range.start >= range.end) {
            return { ...item, range: { start: item.range.start + delta, end: item.range.end + delta } };
          }
          return item;
        });
      return { markdown: nextMarkdown, conflicts: nextConflicts };
    });
  };
  const submitting = useRef(false);
  const titles = new Map([...page.links, ...page.backlinks].map(link => [link.recordId, link.title]));
  const label = (ref: BasisRefView) => {
    switch (ref.kind) {
      case "claim": return t("pageReader.chip.claim");
      case "span": {
        const record = catalog?.sources.find(item => item.recordId === ref.recordId);
        return (record?.objects[0] && sourceTitle(record.objects[0])) || (record && sourceTitle(record)) || t("pageReader.chip.source");
      }
      case "said": return t("pageReader.chip.requested", { date: formatDate(section.updatedAtMs, { year: undefined, month: "short", day: "numeric" }) });
      case "page": return t("pageReader.chip.page", { title: titles.get(ref.recordId) ?? t("pageReader.chip.pageUnknown") });
    }
  };
  const save = async () => {
    if (submitting.current || unresolved || failure === "deleted" || !markdown.trim()) return;
    submitting.current = true;
    setBusy(true);
    setFailure(null);
    try {
      await bridge.lensSectionEdit({ loupistId, recordId: page.recordId, sectionKey: section.key, markdown, refs, revision: base.revision });
      await onSaved();
    } catch (cause) {
      if (["conflict", "not_found"].includes(commandErrorCode(cause) ?? "")) {
        const latest = await onStale();
        const current = latest && latest.body.kind !== "principle" && latest.body.sections.find(item => item.key === section.key);
        if (!latest) setFailure("failed");
        else if (!current) setFailure("deleted");
        else {
          const merged = mergeSectionText(base.section.markdown, markdown, current.markdown);
          const next = merged ?? [{ original: base.section.markdown, mine: markdown, latest: current.markdown }];
          selectionRef.current = null;
          setEditorState(buildTrackedConflicts(next));
          setRefs(current.basis.refs.filter(item => !removedRefs.current.has(refKey(item))));
          setBase({ revision: latest.revisionId, section: current });
          setFailure(merged ? "stale" : "manual");
        }
      } else setFailure("failed");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };
  const heading = section.heading.trim();
  return <form className="page-section-editor" data-section-editor={section.key} aria-label={heading ? t("corrections.section.editSection", { heading }) : t("corrections.section.edit")}
    onSubmit={event => { event.preventDefault(); void save(); }}>
    <Textarea
      readOnly={busy}
      aria-label={t("corrections.section.markdown")}
      value={markdown}
      rows={Math.min(16, Math.max(4, markdown.split("\n").length + 1))}
      onSelect={event => recordSelection(event.currentTarget)}
      onBeforeInput={event => recordSelection(event.currentTarget)}
      onKeyDown={event => recordSelection(event.currentTarget)}
      onMouseUp={event => recordSelection(event.currentTarget)}
      onFocus={event => recordSelection(event.currentTarget)}
      onChange={event => {
        const next = event.target.value;
        const prevSelection = selectionRef.current;
        recordSelection(event.currentTarget);
        setEditorState((current) => ({ markdown: next, conflicts: remapConflictRanges(current.conflicts, current.markdown, next, prevSelection) }));
      }}
    />
    {refs.length ? <ul className="page-chips" aria-label={t("corrections.section.refs")}>{refs.map((ref, index) => {
      const name = label(ref);
      return <li key={`${ref.kind}:${index}`}><span className="page-chip" data-chip={ref.kind}><span className="page-chip-label" title={name}>{name}</span>
        <Button type="button" variant="ghost" size="icon-xs" disabled={busy} aria-label={t("corrections.section.removeRef", { name })} onClick={() => { removedRefs.current.add(refKey(ref)); setRefs(current => current.filter(item => item !== ref)); }}><XIcon /></Button></span></li>;
    })}</ul> : null}
    {failure === "stale" && <p role="alert" data-correction-failure="stale">{t("corrections.section.stale")}</p>}
    {failure === "deleted" && <p role="alert">{t("corrections.section.deleted")}</p>}
    {failure === "manual" && <p role="alert">{t("corrections.section.manualReview")}</p>}
    {conflicts.map((part) => <fieldset className="section-conflict" key={part.id}>
      <legend>{t("corrections.section.chooseText")}</legend>
      <div className="section-conflict-latest">
        <strong>{t("corrections.section.latest")}</strong>
        <pre>{part.latest || t("corrections.section.emptyPassage")}</pre>
        <div className="section-conflict-actions">
          <Button type="button" variant="outline" size="sm" onClick={() => choose(part.id, "latest")}>
            {t("corrections.section.replaceWithLatest")}
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => choose(part.id, "mine")}>
            {t("corrections.section.keepMine")}
          </Button>
        </div>
      </div>
      <Disclosure title={t("corrections.section.original")}>
        <pre>{part.original || t("corrections.section.emptyPassage")}</pre>
      </Disclosure>
    </fieldset>)}
    {failure === "failed" && <p role="alert" data-correction-failure="failed">{t("corrections.failed")} <Button type="submit" variant="link" disabled={busy}>{t("corrections.retry")}</Button></p>}
    <div className="page-section-editor-actions">
      <Button type="submit" size="sm" disabled={busy || unresolved || failure === "deleted" || !markdown.trim()}>{t("corrections.section.save")}</Button>
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onCancel}>{t("corrections.section.cancel")}</Button>
    </div>
  </form>;
}
