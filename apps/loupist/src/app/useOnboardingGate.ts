import { useCallback, useEffect, useRef, useState } from "react";
import type { NoticeSettings } from "../bridge/notice";
import type { AppTab } from "./navigation";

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
  catalogRead,
  needsProviderSetup,
  loupistLoading,
  recovering,
  loupistCount,
  selectedLoupistId,
  setActiveThreadForLoupist,
  setTab,
}: {
  bridge: NoticeBridge;
  catalogRead: boolean;
  needsProviderSetup: boolean;
  loupistLoading: boolean;
  recovering: boolean;
  loupistCount: number;
  selectedLoupistId: string | null;
  setActiveThreadForLoupist: (loupistId: string, threadId: string) => void;
  setTab: (tab: AppTab) => void;
}) {
  const [onboardingActive, setOnboardingActive] = useState(false);
  const [noticeAcknowledgedVersion, setNoticeAcknowledgedVersion] = useState<number | null>(null);
  const [noticeReadFailed, setNoticeReadFailed] = useState(false);
  const noticeRevision = useRef(0);
  const readNotice = useCallback(async () => {
    const revision = ++noticeRevision.current;
    try {
      const settings = await bridge.noticeSettingsGet();
      if (revision !== noticeRevision.current) return;
      setNoticeAcknowledgedVersion(settings.notice_acknowledged_version);
      setNoticeReadFailed(false);
    } catch {
      if (revision !== noticeRevision.current) return;
      setNoticeAcknowledgedVersion(0);
      setNoticeReadFailed(true);
    }
  }, [bridge]);
  useEffect(() => {
    void readNotice();
    return () => { noticeRevision.current += 1; };
  }, [readNotice]);
  const acknowledgeNotice = useCallback(async () => {
    const saved = await bridge.noticeAcknowledge();
    noticeRevision.current += 1;
    setNoticeAcknowledgedVersion(saved.notice_acknowledged_version);
    setNoticeReadFailed(false);
  }, [bridge]);
  const [onboardingFinished, setOnboardingFinished] = useState(false);
  // A new profile has a default Loupist before onboarding finishes. After the
  // notice has been accepted, losing the last AI account must not hide saved research.
  // Finishing onboarding ends the first run even when saving the acknowledgment fails.
  const needsOnboarding = !recovering && !loupistLoading && (loupistCount === 0 ||
    (catalogRead && needsProviderSetup && !noticeReadFailed && noticeAcknowledgedVersion === 0 && !onboardingFinished));
  const routeReady = !loupistLoading && (recovering || needsOnboarding || noticeReadFailed ||
    (noticeAcknowledgedVersion !== null && (noticeAcknowledgedVersion > 0 || catalogRead)));
  // Later workspace switches retain the shell and use its local loading state.
  const [opened, setOpened] = useState(false);
  if (!opened && routeReady) setOpened(true);
  const [onboardingNeeded, setOnboardingNeeded] = useState(false);
  if (needsOnboarding !== onboardingNeeded) {
    setOnboardingNeeded(needsOnboarding);
    if (needsOnboarding) setOnboardingActive(true);
  }
  const finishOnboarding = useCallback(async () => {
    setOnboardingFinished(true);
    // A failed save leaves the shell notice gate active, where the user can retry.
    await acknowledgeNotice().catch(() => {});
    setOnboardingActive(false);
    if (selectedLoupistId) setActiveThreadForLoupist(selectedLoupistId, `home-${selectedLoupistId}`);
    setTab("chat");
  }, [acknowledgeNotice, setTab, selectedLoupistId, setActiveThreadForLoupist]);
  const shellMenuReady = routeReady && !onboardingActive && !needsOnboarding;
  return {
    launchPending: !opened && !routeReady,
    onboardingActive,
    noticeAcknowledgedVersion,
    noticeReadFailed,
    readNotice,
    acknowledgeNotice,
    onboardingFinished,
    needsOnboarding,
    shellMenuReady,
    finishOnboarding,
  };
}
