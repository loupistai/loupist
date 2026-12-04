import { useLayoutEffect, useRef } from "react";
import type { LoupistBridge } from "../../types";
import { currentVisit } from "../../app/loupistVisit";

/** Capture the mounted view and visit before a request can yield. */
export function useChatAction(bridge: LoupistBridge | undefined, owner: string | undefined, visit: number | undefined) {
  const mounted = useRef<{ active: boolean }>(null);
  useLayoutEffect(() => {
    const view = { active: true };
    mounted.current = view;
    return () => { view.active = false; };
  }, [bridge, owner, visit]);

  return () => {
    const view = mounted.current;
    return () => view?.active === true && (!owner || currentVisit(owner)?.id === visit);
  };
}
