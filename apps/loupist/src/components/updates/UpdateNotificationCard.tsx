import { useCallback, useState } from "react";
import { DownloadIcon, ExternalLinkIcon } from "lucide-react";
import { formatNumber } from "../../i18n/format";
import i18n, { useTranslation } from "../../i18n";
import { Button } from "@/components/ui/button";
import { ExternalLinkError, useExternalLink } from "../navigation/ExternalLinkError";
import {
  groupBlockers,
  readDismissedUpdateVersion,
  releaseNotesSummary,
  releaseNotesUrl,
  saveDismissedUpdateVersion,
} from "./updateHelpers";
import { UpdateProgressBar } from "./UpdateProgressBar";
import type { UpdatePhase, UpdateState } from "../../types";
import "../../styles/updates.css";

type Props = {
  status: UpdateState | null;
  phase: UpdatePhase;
  error: string | null;
  hidden?: boolean;
  onInstall: (offerId: string) => Promise<void>;
  onOpenExternalUrl?: (url: string) => void | Promise<void>;
};

export function UpdateNotificationCard({
  status: updateState,
  phase,
  error,
  hidden = false,
  onInstall,
  onOpenExternalUrl,
}: Props) {
  useTranslation("settings");
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(() => readDismissedUpdateVersion());
  const openExternal = useCallback(
    (url: string) => onOpenExternalUrl?.(url),
    [onOpenExternalUrl],
  );
  const { open: openReleaseNotes, failedUrl } = useExternalLink(openExternal);

  const offer = updateState?.supported === true ? updateState.offer : null;
  const activeInstall =
    phase === "confirming" ||
    phase === "downloading" ||
    phase === "installing" ||
    phase === "restarting";
  if (!offer || hidden || (dismissedVersion === offer.version && !activeInstall)) return null;

  const busy = phase !== "idle";
  const summary = releaseNotesSummary(offer.notes, offer.version);
  const notesUrl = releaseNotesUrl(offer.version);
  const groupedBlockers = updateState?.blockers.length ? groupBlockers(updateState.blockers) : [];

  const dismiss = () => {
    saveDismissedUpdateVersion(offer.version);
    setDismissedVersion(offer.version);
  };

  return (
    <aside
      className="update-toast"
      data-testid="update-notification-card"
      aria-label={i18n.t("settings:updateSettingsCard.notification.regionLabel")}
    >
      <div className="update-toast-header">
        <div className="update-toast-title-row">
          <span className="update-toast-dot" aria-hidden="true" />
          <p className="update-toast-title">
            {i18n.t("settings:updateSettingsCard.notification.title", { version: offer.version })}
          </p>
        </div>
      </div>

      {summary ? <p className="update-toast-summary">{summary}</p> : null}

      <div className="update-toast-meta">
        <button
          type="button"
          className="update-notes-link"
          onClick={() => void openReleaseNotes(notesUrl)}
        >
          <span>{i18n.t("settings:updateSettingsCard.viewReleaseNotes")}</span>
          <ExternalLinkIcon aria-hidden="true" />
        </button>
      </div>
      {failedUrl ? <ExternalLinkError url={failedUrl} /> : null}

      <UpdateProgressBar status={updateState} phase={phase} compact />

      {groupedBlockers.length > 0 && updateState ? (
        <div className="update-toast-blockers" role="status">
          <strong>
            {i18n.t("settings:updateSettingsCard.waitingForWork", {
              count: updateState.blockers.length,
              formattedCount: formatNumber(updateState.blockers.length),
            })}
          </strong>
          <ul>
            {groupedBlockers.map((blocker) => (
              <li key={blocker.key}>
                {blocker.count > 1
                  ? i18n.t("settings:updateSettingsCard.blockerWithCount", {
                      label: blocker.label,
                      formattedCount: formatNumber(blocker.count),
                    })
                  : blocker.label}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {error ? (
        <p className="inline-error update-inline-error" role="alert">
          {error}
        </p>
      ) : null}

      <div className="update-toast-actions">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={dismiss}
        >
          {i18n.t("settings:updateSettingsCard.notification.later")}
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={busy}
          onClick={() => void onInstall(offer.offer_id)}
        >
          <DownloadIcon aria-hidden="true" />
          {phase === "confirming"
            ? i18n.t("settings:updateSettingsCard.awaitingApproval")
            : phase === "downloading" || phase === "installing"
              ? i18n.t("settings:updateSettingsCard.installing")
              : phase === "restarting"
                ? i18n.t("settings:updateSettingsCard.restarting")
                : i18n.t("settings:updateSettingsCard.installAndRestart")}
        </Button>
      </div>
    </aside>
  );
}
