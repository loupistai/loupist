import i18n from "@/i18n";
import { formatNumber } from "@/i18n/format";
import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { MemoryUsage } from "../../contracts/knowledge";
import { Button } from "../ui/button";
import { LENS_GROUPS, type LensGroup } from "./lensGroups";
import { dateLine, holdsLine, itemStates, kindName, rowName, sortItems, type LensItem, type PageFacts, type SortOrder } from "./lensRows";
import { factsKey } from "./usePageFacts";

const t = i18n.getFixedT(null, "knowledge");
/** A group shows this many rows until the user asks for all of them. */
export const GROUP_PREVIEW = 8;

export type ShownGroup = { group: LensGroup; items: LensItem[]; rows: LensItem[]; folded: number };

/** Eight rows, shifted so a selection past the first eight stays on screen when the group is collapsed. */
function previewRows(own: readonly LensItem[], selectedId?: string): LensItem[] {
  if (own.length <= GROUP_PREVIEW) return [...own];
  const index = selectedId ? own.findIndex(item => item.id === selectedId) : -1;
  if (index < GROUP_PREVIEW) return own.slice(0, GROUP_PREVIEW);
  const start = Math.min(index, own.length - GROUP_PREVIEW);
  return own.slice(start, start + GROUP_PREVIEW);
}

/** Each group's items in order, and the rows it shows now. Searching shows every match and hides groups without one. */
export function shownGroups(items: readonly LensItem[], options: { order: SortOrder; searching: boolean; expanded: ReadonlySet<string>; selectedId?: string }): ShownGroup[] {
  return LENS_GROUPS.map(group => {
    const own = sortItems(items.filter(item => group.kinds.includes(item.kind)), options.order);
    const open = options.searching || options.expanded.has(group.id) || own.length <= GROUP_PREVIEW;
    const rows = open ? own : previewRows(own, options.selectedId);
    return { group, items: own, rows, folded: own.length - rows.length };
  }).filter(shown => !options.searching || shown.items.length);
}

export function StateChips({ states }: { states: readonly { id: string; label: string }[] }) {
  return <>{states.map(state => <span key={state.id} className="lens-state" data-lens-state={state.id}>{state.label}</span>)}</>;
}

type Props = {
  groups: readonly ShownGroup[];
  removed: readonly LensItem[];
  selectedId?: string;
  usage: ReadonlyMap<string, MemoryUsage>;
  facts: ReadonlyMap<string, PageFacts>;
  query: string;
  expanded: ReadonlySet<string>;
  onToggleGroup: (id: string) => void;
  onOpen: (id: string) => void;
  onClearSearch: () => void;
  onRestore: (item: LensItem) => void;
  /** The form or button that adds an item to a group by hand. */
  adder: (group: LensGroup) => ReactNode;
  lead: ReactNode;
  before?: ReactNode;
  after?: ReactNode;
  busy: boolean;
};

export function LensList({ groups, removed, selectedId, usage, facts, query, expanded, onToggleGroup, onOpen, onClearSearch, onRestore, adder, lead, before, after, busy }: Props) {
  const refs = useRef(new Map<string, HTMLButtonElement>());
  const [removedOpen, setRemovedOpen] = useState(false);
  const flat = groups.flatMap(shown => shown.rows);
  const move = (event: KeyboardEvent, index: number) => {
    const next = event.key === "ArrowDown" ? index + 1 : event.key === "ArrowUp" ? index - 1 : -1;
    if (next < 0 || next >= flat.length) return;
    event.preventDefault();
    refs.current.get(flat[next]!.id)?.focus();
  };
  const searching = Boolean(query.trim());
  return <div className="memory-page-list">
    {lead}
    {before}
    {groups.map(({ group, items, rows, folded }) => {
      // The host reads the same key to tell the agent what the page calls this group.
      const name = t(`memoryPage.groups.${group.id}`);
      const open = expanded.has(group.id);
      return <section key={group.id} className="memory-page-group" data-lens-group={group.id} aria-label={name}>
        <div className="lens-group-head">
          <h2 className="memory-group-label"><span>{name}</span>{items.length ? <><span className="memory-group-count" aria-hidden="true">{formatNumber(items.length)}</span><span className="sr-only">{t("lensPage.groupCount", { count: items.length, formattedCount: formatNumber(items.length) })}</span></> : null}</h2>
          {searching ? null : adder(group)}
        </div>
        {searching ? null : <p className="lens-group-explain">{t(`lensPage.groups.${group.id}.explain`)}</p>}
        {items.length ? <ul>
          {rows.map(item => {
            const itemFacts = facts.get(factsKey(item));
            const line = holdsLine(item, itemFacts);
            return <li key={item.id}>
              <button ref={element => { if (element) refs.current.set(item.id, element); else refs.current.delete(item.id); }} type="button" className="memory-row" data-testid="memory-row" data-lens-item={item.id}
                aria-current={item.id === selectedId || undefined} aria-label={rowName(item, usage.get(item.id), itemFacts)} onClick={() => onOpen(item.id)} onKeyDown={event => move(event, flat.indexOf(item))}>
                <strong dir="auto">{item.title}</strong>
                {line ? <span className="lens-row-line" dir="auto">{line}</span> : null}
                <span className="lens-row-meta"><StateChips states={itemStates(item, usage.get(item.id), itemFacts)} /><span>{dateLine(item)}</span></span>
              </button>
            </li>;
          })}
        </ul> : <p className="memory-empty">{t(`lensPage.groups.${group.id}.empty`)}</p>}
        {folded || (open && items.length > GROUP_PREVIEW && !searching) ? <Button variant="link" size="sm" className="lens-group-more" aria-expanded={!folded} onClick={() => onToggleGroup(group.id)}>
          {folded ? t("lensPage.showAll", { count: items.length, formattedCount: formatNumber(items.length) }) : t("lensPage.showFewer")}
        </Button> : null}
      </section>;
    })}
    {searching && !groups.length ? <div className="memory-empty-state" role="status">
      <p className="memory-empty">{t("lensPage.search.none", { query: query.trim() })}</p>
      <Button variant="outline" size="sm" onClick={onClearSearch}>{t("memoryPage.clearSearch")}</Button>
    </div> : null}
    {removed.length && !searching ? <section className="memory-page-group lens-removed" data-lens-group="removed" aria-label={t("lensPage.removed.name")}>
      <Button variant="ghost" size="sm" className="lens-removed-toggle" aria-expanded={removedOpen} onClick={() => setRemovedOpen(value => !value)}>
        {t("lensPage.removed.toggle", { count: removed.length, formattedCount: formatNumber(removed.length) })}
      </Button>
      {removedOpen ? <>
        <p className="lens-group-explain">{t("lensPage.removed.explain")}</p>
        <ul>{removed.map(item => <li key={item.id} className="lens-removed-row">
          <span><strong dir="auto">{item.title}</strong><span className="lens-row-meta"><span>{kindName(item.kind)}</span></span></span>
          <Button variant="outline" size="sm" disabled={busy} aria-label={t("lensPage.removed.restoreItem", { title: item.title })} onClick={() => onRestore(item)}>{t("lensPage.removed.restore")}</Button>
        </li>)}</ul>
      </> : null}
    </section> : null}
    {after}
  </div>;
}
