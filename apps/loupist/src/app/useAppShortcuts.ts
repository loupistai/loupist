import { useEffect } from "react";
import { GLOBAL_KEYS, modalDialogOpen } from "./shortcuts";
import { isMacPlatform } from "../lib/platform";

/** Something that takes text (or a menu or dialog) has focus, so a bare "/" belongs to it. */
const typingTarget = (target: EventTarget | null) => target instanceof HTMLElement
  && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)
    || target.closest('[role="dialog"], [role="menu"], [role="listbox"]') !== null);

export function useAppShortcuts({ onSettings, onNewChat, onPalette, onPrint, canCreateChat, enabled = true }: {
  onSettings: () => void;
  onNewChat: () => void;
  onPalette?: () => void;
  onPrint?: () => void;
  canCreateChat: boolean;
  enabled?: boolean;
}) {
  useEffect(() => {
    if (!enabled) return;
    const mac = isMacPlatform();
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229 || event.altKey) return;
      if (!mac) {
        if (event.key === "F5" && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
          event.preventDefault();
          return;
        }
        if (event.ctrlKey && !event.metaKey) {
          const lower = event.key.toLowerCase();
          if (lower === "r") {
            event.preventDefault();
            return;
          }
          if (lower === "p" && !event.shiftKey && !modalDialogOpen()) {
            event.preventDefault();
            onPrint?.();
            return;
          }
        }
      }
      if (event.key === GLOBAL_KEYS.focusComposer && !event.metaKey && !event.ctrlKey && !event.shiftKey && !typingTarget(event.target)) {
        const composer = document.querySelector<HTMLTextAreaElement>("[data-chat-composer]");
        if (composer) { event.preventDefault(); composer.focus(); }
        return;
      }
      if (event.shiftKey || !(event.metaKey || event.ctrlKey) || modalDialogOpen()) return;
      const key = event.key.toLowerCase();
      if (key === GLOBAL_KEYS.settings) {
        event.preventDefault();
        onSettings();
      } else if (key === GLOBAL_KEYS.newChat && canCreateChat) {
        event.preventDefault();
        onNewChat();
      } else if (key === GLOBAL_KEYS.palette && onPalette) {
        event.preventDefault();
        onPalette();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [canCreateChat, enabled, onNewChat, onPalette, onPrint, onSettings]);
}
