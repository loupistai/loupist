import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { ChevronsUpDownIcon, PlusIcon, Settings2Icon } from "lucide-react";
import i18n, { useTranslation } from "@/i18n";
import { formatNumber } from "@/i18n/format";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup,
  DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../ui/tooltip";
import { loupistIdentity, loupistOptionLabel } from "../../lib/loupistFolder";
import type { LoupistSummary } from "../../types";
import { LoupistAvatar } from "./LoupistAvatar";

/**
 * The first thing in the sidebar: the current Loupist's face, name and focus. The row opens
 * the switcher, which lists every Loupist, its settings and New Loupist.
 */
export function LoupistSwitcher({ loupist, loupists, runningLoupists, unreadCounts, iconOnly, active = false, locationKey, onSelect, onCreate, onSettings }: {
  loupist: LoupistSummary;
  loupists: LoupistSummary[];
  runningLoupists: ReadonlySet<string>;
  unreadCounts: Record<string, number>;
  iconOnly: boolean;
  active?: boolean;
  locationKey: string;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onSettings: () => void;
}) {
  useTranslation();
  const [menuOpen, setMenuOpen] = useState(false);
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const hoverTimer = useRef<number | undefined>(undefined);
  const windowFocused = useRef(document.hasFocus());
  const dismissTooltip = useCallback(() => {
    window.clearTimeout(hoverTimer.current);
    hoverTimer.current = undefined;
    setTooltipOpen(false);
  }, []);
  useLayoutEffect(() => {
    dismissTooltip();
    const onBlur = () => { windowFocused.current = false; dismissTooltip(); };
    const onFocus = () => { windowFocused.current = true; };
    const onVisibility = () => { if (document.hidden) dismissTooltip(); };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") dismissTooltip(); };
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    window.addEventListener("keydown", onKey);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearTimeout(hoverTimer.current);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [dismissTooltip, loupist.id, iconOnly, locationKey]);
  const { label, distinction } = loupistIdentity(loupist, loupists);
  const focus = distinction || loupist.philosophy.trim();
  // Unread scheduled results for the current Loupist show on its Schedule row; the switcher marks the others.
  const otherUnread = loupists.some(item => item.id !== loupist.id && (unreadCounts[item.id] ?? 0) > 0);
  // The menu may open to the right on the icon rail. The tooltip always opens
  // below: a right-side tooltip is clamped to the trigger's bottom edge, which
  // is the window-control band on Linux and Windows (no macOS titlebar spacer).
  const menuSide = iconOnly ? "right" : "bottom";
  return <nav className="loupist-header-selector" data-testid="loupist-header-selector" aria-label={i18n.t("app:shell.loupists")}>
    <TooltipProvider delayDuration={300}>
      <DropdownMenu open={menuOpen} onOpenChange={(next) => { setMenuOpen(next); if (next) dismissTooltip(); }}>
        <Tooltip open={!menuOpen && tooltipOpen} onOpenChange={next => setTooltipOpen(next && !menuOpen && windowFocused.current && !document.hidden)}>
          <TooltipTrigger asChild
            onFocus={() => { windowFocused.current = document.hasFocus(); }}
            onBlur={dismissTooltip}
            onPointerLeave={dismissTooltip}
            onPointerMove={event => {
              // Own the hover delay so window blur and navigation can cancel it.
              event.preventDefault();
              if (event.pointerType === "touch" || !windowFocused.current || document.hidden
                || menuOpen || tooltipOpen || hoverTimer.current !== undefined) return;
              hoverTimer.current = window.setTimeout(() => {
                hoverTimer.current = undefined;
                if (windowFocused.current && !document.hidden) setTooltipOpen(true);
              }, 300);
            }}>
            <DropdownMenuTrigger asChild>
              <button type="button" className="loupist-header-identity" data-testid="loupist-header-identity" data-loupist-id={loupist.id} data-active={active || undefined}
                aria-label={iconOnly || distinction ? label : undefined}>
                <span className="loupist-header-avatar">
                  <LoupistAvatar loupist={loupist} size={32} busy={runningLoupists.has(loupist.id)} />
                  {otherUnread ? <span className="loupist-switcher-unread" aria-hidden="true" /> : null}
                </span>
                {iconOnly ? null : <>
                  <span className="loupist-identity-text"><strong>{loupist.name}</strong>{focus ? <small>{focus}</small> : null}</span>
                  <ChevronsUpDownIcon className="loupist-switcher-icon" aria-hidden="true" />
                </>}
              </button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent
            side="bottom"
            align="start"
            sideOffset={12}
            collisionPadding={{ top: 56, right: 8, bottom: 8, left: 8 }}
          >
            {i18n.t("app:shell.switchLoupist")}
          </TooltipContent>
        </Tooltip>
        <DropdownMenuContent className="loupist-switcher-menu" align="start" side={menuSide}>
        <DropdownMenuLabel>{i18n.t("app:shell.loupists")}</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={loupist.id}>
          {loupists.map(item => {
            const unread = unreadCounts[item.id] ?? 0;
            const { label, distinction } = loupistIdentity(item, loupists);
            const subtitle = distinction || item.philosophy.trim();
            return <DropdownMenuRadioItem key={item.id} value={item.id} data-loupist-option={item.id}
              aria-label={label} aria-describedby={unread > 0 ? `switcher-unread-${item.id}` : undefined} onSelect={() => onSelect(item.id)}>
              <span className="loupist-header-avatar">
                <LoupistAvatar loupist={item} size={24} busy={runningLoupists.has(item.id)} />
              </span>
              <span className="loupist-switcher-text">
                <span className="loupist-switcher-name">{item.name}</span>
                {subtitle ? <small className="loupist-switcher-subtitle">{subtitle}</small> : null}
              </span>
              {unread > 0 ? <><span className="shell-unread" aria-hidden="true">{formatNumber(unread)}</span><span className="sr-only" aria-hidden="true" id={`switcher-unread-${item.id}`}>{i18n.t("app:shell.unreadScheduledResults", { count: unread })}</span></> : null}
            </DropdownMenuRadioItem>;
          })}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem data-header-loupist-settings onSelect={onSettings}><Settings2Icon aria-hidden="true" />{i18n.t("app:shell.loupistSettings")}</DropdownMenuItem>
        <DropdownMenuItem className="loupist-header-new" data-testid="loupist-header-new" onSelect={onCreate}><PlusIcon aria-hidden="true" />{i18n.t("app:shell.newLoupist")}</DropdownMenuItem>
      </DropdownMenuContent>
      </DropdownMenu>
    </TooltipProvider>
    {/* Background work stays announced while the switcher is closed. */}
    {loupists.filter(item => runningLoupists.has(item.id)).map(item => <span key={item.id} className="sr-only" role="status" aria-label={i18n.t("app:loupistNavigationGroup.hasActiveSessions", { label: loupistOptionLabel(item, loupists) })} />)}
  </nav>;
}
