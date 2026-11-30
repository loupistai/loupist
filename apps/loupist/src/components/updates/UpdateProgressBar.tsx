import { formatPercent } from "../../i18n/format";
import i18n, { useTranslation } from "../../i18n";
import { formatDownloadBytes } from "./updateHelpers";
import type { UpdatePhase, UpdateState } from "../../types";

type Props = {
  status: UpdateState | null;
  phase: UpdatePhase;
  compact?: boolean;
};

function finiteNonNegative(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Live update phase status and accessible progress bar shared by Settings -> Updates
 * and the floating update notification card.
 */
export function UpdateProgressBar({ status: updateState, phase, compact = false }: Props) {
  useTranslation("settings");
  const reportedTotal = updateState?.total_bytes;
  const reportedDownloaded = updateState?.downloaded_bytes;
  const totalBytes = finiteNonNegative(reportedTotal) && reportedTotal > 0 ? reportedTotal : null;
  const downloadedBytes = finiteNonNegative(reportedDownloaded) ? reportedDownloaded : null;
  const hasDeterminateDownload = phase === "downloading" && totalBytes !== null && downloadedBytes !== null;
  const downloadRatio = hasDeterminateDownload
    ? Math.min(1, Math.max(0, downloadedBytes / totalBytes))
    : null;
  const roundedPercent = downloadRatio !== null ? Math.round(downloadRatio * 100) : null;
  const percentValue = roundedPercent !== null && Number.isFinite(roundedPercent)
    ? Math.min(100, Math.max(0, roundedPercent))
    : null;

  const statusText =
    phase === "checking"
      ? i18n.t("settings:updateSettingsCard.checkingForUpdates")
      : phase === "confirming"
        ? i18n.t("settings:updateSettingsCard.waitingForYourApproval")
        : phase === "downloading"
          ? downloadRatio !== null
            ? i18n.t("settings:updateSettingsCard.downloadProgress", {
                progress: formatPercent(downloadRatio, { maximumFractionDigits: 0 }),
              })
            : i18n.t("settings:updateSettingsCard.downloadingAndVerifyingTheUpdate")
          : phase === "installing"
            ? i18n.t("settings:updateSettingsCard.installingTheVerifiedUpdate")
            : phase === "restarting"
              ? i18n.t("settings:updateSettingsCard.updateInstalledRestartingLoupist")
              : null;

  if (!statusText) return null;

  const showBar = phase === "downloading" || phase === "installing" || phase === "restarting";
  const byteDetail = hasDeterminateDownload ? formatDownloadBytes(downloadedBytes, totalBytes) : null;

  return (
    <div
      className={compact ? "update-toast-status" : "update-progress-block"}
      role="status"
      aria-live="polite"
    >
      <div className="update-progress-header">
        <p className="update-progress">{statusText}</p>
        {byteDetail ? <span className="update-progress-bytes gg-num">{byteDetail}</span> : null}
      </div>
      {showBar ? (
        <div
          className={
            percentValue !== null
              ? "update-progress-track"
              : "update-progress-track update-progress-indeterminate"
          }
          role="progressbar"
          aria-label={statusText}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percentValue ?? undefined}
        >
          <div
            className="update-progress-fill"
            style={percentValue !== null ? { width: `${percentValue}%` } : undefined}
          />
        </div>
      ) : null}
    </div>
  );
}
