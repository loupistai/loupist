import { useCallback } from "react";
import { formatNumber } from "../../i18n/format";
import i18n, { useTranslation, Trans } from "../../i18n";
import {
  ArrowRightIcon,
  DownloadIcon,
  ExternalLinkIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { ExternalLinkError, useExternalLink } from "../navigation/ExternalLinkError";
import {
  displayPublishedAt,
  groupBlockers,
  meaningfulReleaseNotes,
  parseReleaseNotes,
  releaseNotesUrl,
} from "../updates/updateHelpers";
import { UpdateProgressBar } from "../updates/UpdateProgressBar";
import { updatesManagedByStore } from "./useAppUpdate";
import type { UpdatePhase, UpdateState } from "../../types";
import "../../styles/updates.css";

type Props = {
  status: UpdateState | null;
  phase: UpdatePhase;
  error: string | null;
  onCheck: () => Promise<void>;
  onInstall: (offerId: string) => Promise<void>;
  onOpenExternalUrl?: (url: string) => void | Promise<void>;
};

export function UpdateSettingsCard({
  status: updateState,
  phase,
  error,
  onCheck,
  onInstall,
  onOpenExternalUrl,
}: Props) {
  useTranslation("settings");
  const openExternal = useCallback(
    (url: string) => onOpenExternalUrl?.(url),
    [onOpenExternalUrl],
  );
  const { open: openReleaseNotes, failedUrl } = useExternalLink(openExternal);
  const storeManaged = updatesManagedByStore(updateState);

  const offer = updateState?.supported === true ? updateState.offer : null;
  const released = offer?.published_at ? displayPublishedAt(offer.published_at) : null;
  const currentVersion = updateState?.current_version ?? i18n.t("settings:updateSettingsCard.loading");
  const busy = phase !== "idle";
  const upToDate =
    updateState?.supported === true &&
    !offer &&
    updateState?.last_checked_at_ms != null &&
    !busy &&
    !error;

  const notesText = offer ? meaningfulReleaseNotes(offer.notes, offer.version) : null;
  const noteBlocks = notesText ? parseReleaseNotes(notesText) : [];
  const notesUrl = offer ? releaseNotesUrl(offer.version) : null;
  const groupedBlockers = updateState?.blockers.length ? groupBlockers(updateState.blockers) : [];

  return (
    <Card className="update-card">
      <CardContent className="update-card-content">
        <div className="update-header">
          <div className="update-header-main">
            <div className="update-title-row">
              {storeManaged ? (
                <h2 className="update-title">{i18n.t("settings:updateSettingsCard.microsoftStoreManaged")}</h2>
              ) : updateState?.supported === false ? (
                <>
                  <span className="update-status-dot update-status-dot-warning" aria-hidden="true" />
                  <h2 className="update-title">{i18n.t("settings:updateSettingsCard.automaticUpdatesAreUnavailable")}</h2>
                </>
              ) : upToDate ? (
                <>
                  <span className="update-status-dot update-status-dot-positive" aria-hidden="true" />
                  <h2 className="update-title">{i18n.t("settings:updateSettingsCard.loupistTerminalIsUpToDate")}</h2>
                </>
              ) : offer ? (
                <>
                  <span className="update-status-dot update-status-dot-accent" aria-hidden="true" />
                  <h2 className="update-title">
                    {i18n.t("settings:updateSettingsCard.availableVersionNotice", { version: offer.version })}
                  </h2>
                </>
              ) : (
                <h2 className="update-title">{i18n.t("settings:updateSettingsCard.currentVersion")}</h2>
              )}
            </div>

            <div className="update-version-row">
              {offer ? (
                <>
                  <span
                    className="sr-only"
                    data-testid="update-version-comparison"
                  >
                    {i18n.t("settings:updateSettingsCard.versionComparison", {
                      current: currentVersion,
                      available: offer.version,
                    })}
                  </span>
                  <span className="update-version-pill gg-num" aria-hidden="true">{currentVersion}</span>
                  <ArrowRightIcon className="update-version-arrow" aria-hidden="true" />
                  <span className="update-version-pill update-version-available gg-num" aria-hidden="true">
                    {offer.version}
                  </span>
                  {released ? (
                    <>
                      <span className="update-meta-sep" aria-hidden="true">·</span>
                      <span className="update-release-date">
                        <Trans
                          ns="settings"
                          i18nKey="updateSettingsCard.released"
                          values={{ date: released }}
                          components={[<time dateTime={offer.published_at ?? undefined} />]}
                        />
                      </span>
                    </>
                  ) : null}
                </>
              ) : (
                <>
                  <span className="update-version-pill gg-num">{currentVersion}</span>
                  {storeManaged ? null : updateState?.supported === false ? (
                    <p className="update-subtitle">
                      {i18n.t("settings:updateSettingsCard.thisDevelopmentBuildDoesNotInstallUpdatesAutomatically")}
                    </p>
                  ) : upToDate ? (
                    <p className="update-subtitle">
                      {i18n.t("settings:updateSettingsCard.noNewerReleaseIsAvailable")}
                    </p>
                  ) : !busy && !error ? (
                    <p className="update-subtitle">
                      {i18n.t("settings:updateSettingsCard.checkForUpdatesToSeeTheInstalledAnd")}
                    </p>
                  ) : null}
                </>
              )}
            </div>
          </div>

          <div className="update-actions">
            {storeManaged ? null : <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => void onCheck()}
            >
              <RefreshCwIcon
                className={phase === "checking" ? "update-spin" : undefined}
                aria-hidden="true"
              />
              {phase === "checking"
                ? i18n.t("settings:updateSettingsCard.checking")
                : i18n.t("settings:updateSettingsCard.checkForUpdates")}
            </Button>}
            {offer ? (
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
            ) : null}
          </div>
        </div>

        <UpdateProgressBar status={updateState} phase={phase} />

        {groupedBlockers.length > 0 && updateState ? (
          <div className="update-blockers" role="status">
            <ShieldAlertIcon aria-hidden="true" />
            <div className="update-blockers-body">
              <strong className="update-blockers-title">
                {i18n.t("settings:updateSettingsCard.waitingForWork", {
                  count: updateState.blockers.length,
                  formattedCount: formatNumber(updateState.blockers.length),
                })}
              </strong>
              <ul className="update-blocker-list">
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
              {offer && !busy ? (
                <p className="update-blockers-hint">
                  {i18n.t("settings:updateSettingsCard.retryAfterWork")}
                </p>
              ) : null}
            </div>
          </div>
        ) : null}

        {error ? (
          <p className="inline-error update-inline-error" role="alert">
            {error}
          </p>
        ) : null}

        {offer && notesUrl ? (
          noteBlocks.length > 0 ? (
            <section className="update-notes" aria-labelledby="update-release-notes-title">
              <div className="update-notes-header">
                <h3 id="update-release-notes-title">{i18n.t("settings:updateSettingsCard.whatsNew")}</h3>
                <button
                  type="button"
                  className="update-notes-link"
                  onClick={() => void openReleaseNotes(notesUrl)}
                >
                  <span>{i18n.t("settings:updateSettingsCard.viewReleaseNotes")}</span>
                  <ExternalLinkIcon aria-hidden="true" />
                </button>
              </div>
              <div className="update-notes-body">
                {noteBlocks.map((block, index) =>
                  block.kind === "list" ? (
                    <ul key={index}>
                      {block.items.map((item, itemIndex) => (
                        <li key={itemIndex}>{item}</li>
                      ))}
                    </ul>
                  ) : (
                    <p key={index}>{block.text}</p>
                  ),
                )}
              </div>
              {failedUrl ? <ExternalLinkError url={failedUrl} /> : null}
            </section>
          ) : (
            <div className="update-notes-footer">
              <button
                type="button"
                className="update-notes-link"
                onClick={() => void openReleaseNotes(notesUrl)}
              >
                <span>{i18n.t("settings:updateSettingsCard.viewReleaseNotes")}</span>
                <ExternalLinkIcon aria-hidden="true" />
              </button>
              {failedUrl ? <ExternalLinkError url={failedUrl} /> : null}
            </div>
          )
        ) : null}
      </CardContent>
    </Card>
  );
}
