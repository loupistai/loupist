import { useEffect, useState } from "react";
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
  useEffect(() => {
    setTooltipOpen(false);
  }, [loupist.id, iconOnly, locationKey]);
  useEffect(() => {
    const dismiss = () => setTooltipOpen(false);
    window.addEventListener("blur", dismiss);
    return () => window.removeEventListener("blur", dismiss);
  }, []);
  const { label, distinction } = loupistIdentity(loupist, loupists);
  const focus = distinction || loupist.philosophy.trim();
  // Unread scheduled results for the current Loupist show on its Schedule row; the switcher marks the others.
  const otherUnread = loupists.some(item => item.id !== loupist.id && (unreadCounts[item.id] ?? 0) > 0);
  const tooltipSide = iconOnly ? "right" : "bottom";
  return <nav className="loupist-header-selector" data-testid="loupist-header-selector" aria-label={i18n.t("app:shell.loupists")}>
    <TooltipProvider delayDuration={300}>
      <DropdownMenu open={menuOpen} onOpenChange={(next) => { setMenuOpen(next); if (next) setTooltipOpen(false); }}>
        <Tooltip open={!menuOpen && tooltipOpen} onOpenChange={(next) => setTooltipOpen(menuOpen ? false : next)}>
          <TooltipTrigger asChild>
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
            side={tooltipSide}
            align="start"
            sideOffset={6}
            collisionPadding={{ top: 53, right: 8, bottom: 8, left: 8 }}
          >
            {i18n.t("app:shell.switchLoupist")}
          </TooltipContent>
        </Tooltip>
        <DropdownMenuContent className="loupist-switcher-menu" align="start" side={tooltipSide}>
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
