import { useCallback, useEffect, useState } from "react";
import type { AppTab } from "./navigation";

type NoticeSettings = { notice_acknowledged_version: number };

type NoticeBridge = {
  noticeSettingsGet: () => Promise<NoticeSettings>;
  noticeAcknowledge: () => Promise<NoticeSettings>;
};

/**
 * First-run gate. The needed/active latch is applied while rendering, not in an effect:
 * without an AI account, creating the Loupist makes onboarding needed again until the
 * notice is saved, and an effect from that commit could run after finishOnboarding and
 * reopen the name step.
 */
export function useOnboardingGate({
  bridge,
  modelResolved,
  needsProviderSetup,
  loupistLoading,
  loupistError,
  loupistCount,
  selectedLoupistId,
  setActiveThreadForLoupist,
  setTab,
}: {
  bridge: NoticeBridge;
  modelResolved: boolean;
  needsProviderSetup: boolean;
  loupistLoading: boolean;
  loupistError: unknown;
  loupistCount: number;
  selectedLoupistId: string | null;
  setActiveThreadForLoupist: (loupistId: string, threadId: string) => void;
  setTab: (tab: AppTab) => void;
}) {
  const [onboardingActive, setOnboardingActive] = useState(false);
  const [noticeAcknowledgedVersion, setNoticeAcknowledgedVersion] = useState<number | null>(null);
  useEffect(() => {
    let active = true;
    void bridge.noticeSettingsGet().then(settings => {
      if (active) setNoticeAcknowledgedVersion(settings.notice_acknowledged_version);
    }).catch(() => { if (active) setNoticeAcknowledgedVersion(0); });
    return () => { active = false; };
  }, [bridge]);
  const [onboardingFinished, setOnboardingFinished] = useState(false);
  // A new profile has a default Loupist before onboarding finishes. After the
  // notice has been accepted, losing the last AI account must not hide saved research.
  // Finishing onboarding ends the first run even when saving the acknowledgment fails.
  const needsOnboarding = modelResolved && noticeAcknowledgedVersion !== null && !loupistLoading && !loupistError
    && (loupistCount === 0 || (needsProviderSetup && noticeAcknowledgedVersion === 0 && !onboardingFinished));
  const [onboardingNeeded, setOnboardingNeeded] = useState(false);
  if (needsOnboarding !== onboardingNeeded) {
    setOnboardingNeeded(needsOnboarding);
    if (needsOnboarding) setOnboardingActive(true);
  }
  const finishOnboarding = useCallback(async () => {
    setOnboardingFinished(true);
    // A failed save leaves the shell notice gate active, where the user can retry.
    await bridge.noticeAcknowledge().then(settings => setNoticeAcknowledgedVersion(settings.notice_acknowledged_version)).catch(() => {});
    setOnboardingActive(false);
    if (selectedLoupistId) setActiveThreadForLoupist(selectedLoupistId, `home-${selectedLoupistId}`);
    setTab("chat");
  }, [bridge, setTab, selectedLoupistId, setActiveThreadForLoupist]);
  const shellMenuReady = modelResolved && noticeAcknowledgedVersion !== null && !loupistLoading && !onboardingActive && !needsOnboarding;
  return {
    onboardingActive,
    noticeAcknowledgedVersion,
    onboardingFinished,
    needsOnboarding,
    shellMenuReady,
    finishOnboarding,
  };
}
