import { useLayoutEffect, useRef, type ReactNode } from "react";
import { useTranslation } from "@/i18n";
import type { SettingsSection } from "../../app/navigation";
import { declarativeSettings, focusSetting, settingControls, type SettingResult } from "./settingSearch";

/** The open page is read from its controls. Other pages contribute a fixed list,
 * so a search does not mount every Settings page. */
export function SettingsSearchPanel({ section, active, searching, target, onIndexed, children }: {
  section: SettingsSection; active: boolean; searching: boolean; target?: SettingResult;
  onIndexed?: (section: SettingsSection, entries: SettingResult[]) => void; children: ReactNode;
}) {
  const { i18n } = useTranslation();
  const visible = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!active) {
      if (searching) onIndexed?.(section, declarativeSettings(section));
      return;
    }
    const root = visible.current;
    if (!root || (!searching && !target)) return;
    let focused = false;
    let signature: string | undefined;
    const update = () => {
      const controls = settingControls(root, section);
      if (searching) {
        const entries = Array.from(controls.values(), item => item.result);
        if (section === "loupists") entries.push(...declarativeSettings(section));
        const next = JSON.stringify(entries);
        if (signature !== next) { signature = next; onIndexed?.(section, entries); }
      }
      const match = target ? controls.get(target.label) : undefined;
      if (match && !focused) focused = focusSetting(match.element);
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(root, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["hidden", "aria-label", "disabled"] });
    return () => observer.disconnect();
  }, [active, i18n.language, onIndexed, searching, section, target]);
  if (!active) return null;
  return <div ref={visible} className="settings-active-panel">{children}</div>;
}
