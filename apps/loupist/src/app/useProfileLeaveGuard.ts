import { useCallback, useRef, useState } from "react";

type PendingLeave = { leave: () => void; cancel?: () => void; restoreFocus?: HTMLElement | null };

/**
 * Blocks leaving a dirty Loupist profile until the user keeps editing or discards.
 * The confirmation dialog lives in `AppDialogs`; this hook owns the decision.
 */
export function useProfileLeaveGuard(onDiscarded: () => void) {
  const profileDirty = useRef(false);
  const profileLeaveFocus = useRef<HTMLElement | null>(null);
  const pendingProfileLeave = useRef<PendingLeave | null>(null);
  const [confirmProfileLeave, setConfirmProfileLeave] = useState(false);
  const onProfileDirtyChange = useCallback((dirty: boolean) => { profileDirty.current = dirty; }, []);
  const guardProfileLeave = useCallback((leave: () => void, cancel?: () => void, restoreFocus?: HTMLElement | null) => {
    if (pendingProfileLeave.current) { cancel?.(); return; }
    if (!profileDirty.current) { leave(); return; }
    profileLeaveFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    pendingProfileLeave.current = { leave, cancel, restoreFocus };
    setConfirmProfileLeave(true);
  }, []);
  const cancelProfileLeave = () => {
    pendingProfileLeave.current?.cancel?.();
    pendingProfileLeave.current = null;
    setConfirmProfileLeave(false);
  };
  const confirmDiscard = () => {
    const pending = pendingProfileLeave.current;
    pendingProfileLeave.current = null;
    profileDirty.current = false;
    const returnFocus = pending?.restoreFocus;
    profileLeaveFocus.current = returnFocus && returnFocus.isConnected && returnFocus !== document.body ? returnFocus : null;
    setConfirmProfileLeave(false);
    onDiscarded();
    pending?.leave();
  };
  const onDialogCloseAutoFocus = (event: { preventDefault: () => void }) => {
    event.preventDefault();
    const target = profileLeaveFocus.current;
    if (target) (target.isConnected && target !== document.body ? target : document.getElementById("loupist-profile-name"))?.focus();
    profileLeaveFocus.current = null;
  };
  return {
    onProfileDirtyChange,
    guardProfileLeave,
    cancelProfileLeave,
    confirmProfileLeave,
    confirmDiscard,
    onDialogCloseAutoFocus,
  };
}
