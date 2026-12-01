import { useEffect, useRef, useState } from "react";
import type { LoupistBridge } from "../../types";
import { pageFacts, type PageFacts } from "./lensRows";

const AT_ONCE = 4;
export const factsKey = (page: { id: string; revisionId: string }) => `${page.id}:${page.revisionId}`;

/**
 * Reads the pages of the rows on screen, at most four at a time, and hands each row its
 * facts as its read arrives. A page is read once per revision; a failed read leaves its
 * row as the list delivered it.
 */
export function usePageFacts(bridge: LoupistBridge, loupistId: string, wanted: readonly { id: string; revisionId: string }[]): ReadonlyMap<string, PageFacts> {
  const [facts, setFacts] = useState<ReadonlyMap<string, PageFacts>>(new Map());
  const asked = useRef(new Set<string>());
  const queue = useRef<{ id: string; revisionId: string }[]>([]);
  const running = useRef(0);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  useEffect(() => { asked.current = new Set(); queue.current = []; setFacts(new Map()); }, [bridge, loupistId]);
  const key = wanted.map(factsKey).join("|");
  useEffect(() => {
    const pump = () => {
      while (running.current < AT_ONCE && queue.current.length) {
        const page = queue.current.shift()!;
        running.current++;
        void bridge.knowledgeLensRead({ loupistId, recordId: page.id }).then(view => {
          if (live.current) setFacts(current => new Map(current).set(factsKey(page), pageFacts(view)));
        }).catch(() => undefined).finally(() => { running.current--; if (live.current) pump(); });
      }
    };
    for (const page of wanted) {
      if (asked.current.has(factsKey(page))) continue;
      asked.current.add(factsKey(page));
      queue.current.push(page);
    }
    pump();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` is `wanted` by value.
  }, [bridge, loupistId, key]);
  return facts;
}
