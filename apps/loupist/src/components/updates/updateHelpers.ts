import { formatCalendarDate, formatNumber } from "../../i18n/format";
import i18n from "../../i18n";
import { isWindowsPlatform } from "../../lib/platform";
import type { MaintenanceBlocker } from "../../contracts/generated/runs/maintenance";

const RELEASES_TAG_BASE = "https://github.com/loupistai/loupist/releases/tag/v";
const DISMISSED_UPDATE_KEY = "loupist:dismissed-update-version";

/** GitHub release page for a specific Loupist version. */
export function releaseNotesUrl(version: string): string {
  const normalized = version.trim().replace(/^v/i, "");
  return `${RELEASES_TAG_BASE}${encodeURIComponent(normalized)}`;
}

/**
 * The release time in milliseconds. The host sends RFC 3339; an older host sent
 * the updater's own form, `2026-11-14 8:50:41.0 +00:00:00`, which `Date.parse` rejects.
 */
export function publishedAtMs(value: string): number | null {
  const parsed = Date.parse(value);
  if (!Number.isNaN(parsed)) return parsed;
  const legacy = /^(\d{4})-(\d{2})-(\d{2}) (\d{1,2}):(\d{2}):(\d{2})(?:\.\d+)? ([+-])(\d{2}):(\d{2})(?::\d{2})?$/.exec(value.trim());
  if (!legacy) return null;
  const [, year, month, day, hour, minute, second, sign, offsetHours, offsetMinutes] = legacy;
  const offset = (Number(offsetHours) * 60 + Number(offsetMinutes)) * (sign === "-" ? -1 : 1);
  return Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute) - offset, Number(second));
}

/** A date only, in the interface language and this Mac's time zone. */
export function displayPublishedAt(value: string): string | null {
  const timestamp = publishedAtMs(value);
  if (timestamp === null) return null;
  return formatCalendarDate(timestamp);
}

function isVersionStubLine(line: string, version: string): boolean {
  const normalizedVersion = version.trim().replace(/^v/i, "").toLowerCase();
  if (!normalizedVersion) return false;
  const cleaned = line
    .trim()
    .replace(/^#+\s*/, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
  return (
    cleaned === normalizedVersion ||
    cleaned === `v${normalizedVersion}` ||
    cleaned === `loupist ${normalizedVersion}` ||
    cleaned === `loupist v${normalizedVersion}`
  );
}

/**
 * Returns release notes only when they carry content beyond a bare version title
 * such as `"Loupist 0.1.9"`.
 */
export function meaningfulReleaseNotes(notes: string | null | undefined, version: string): string | null {
  if (!notes) return null;
  const trimmed = notes.trim();
  if (!trimmed) return null;
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  const withoutTitle = isVersionStubLine(lines[0], version) ? lines.slice(1) : lines;
  if (withoutTitle.length === 0) return null;
  return withoutTitle.join("\n");
}

export type ReleaseNoteBlock =
  | { kind: "paragraph"; text: string }
  | { kind: "list"; items: string[] };

const BULLET_PREFIX = /^[-*•]\s+/;

/** Splits release notes into clean paragraphs and bullet lists without raw markdown noise. */
export function parseReleaseNotes(notes: string): ReleaseNoteBlock[] {
  const blocks: ReleaseNoteBlock[] = [];
  const lines = notes.split(/\r?\n/).map((line) => line.trim());
  let currentBullets: string[] = [];

  const flushBullets = () => {
    if (currentBullets.length > 0) {
      blocks.push({ kind: "list", items: currentBullets });
      currentBullets = [];
    }
  };

  for (const line of lines) {
    if (!line) {
      flushBullets();
      continue;
    }
    if (BULLET_PREFIX.test(line)) {
      const item = line.replace(BULLET_PREFIX, "").trim();
      if (item) currentBullets.push(item);
      continue;
    }
    flushBullets();
    const cleaned = line.replace(/^#+\s*/, "").trim();
    if (cleaned) blocks.push({ kind: "paragraph", text: cleaned });
  }
  flushBullets();
  return blocks;
}

/** Short plain-text preview for the floating update notification card. */
export function releaseNotesSummary(notes: string | null | undefined, version: string): string | null {
  const meaningful = meaningfulReleaseNotes(notes, version);
  if (!meaningful) return null;
  const snippets = meaningful
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^#+\s*/, "").replace(BULLET_PREFIX, "").trim())
    .filter(Boolean)
    .slice(0, 2);
  return snippets.length > 0 ? snippets.join(" · ") : null;
}

export function blockerLabel(kind: string): string {
  // The host's labels describe fixed activity kinds, not user-authored titles.
  switch (kind) {
    case "chat": return i18n.t("settings:updateSettingsCard.blockers.chat");
    case "chat_mutation": return i18n.t("settings:updateSettingsCard.blockers.chatChange");
    case "memory_write": return i18n.t("settings:updateSettingsCard.blockers.memoryWrite");
    case "memory_mutation": return i18n.t("settings:updateSettingsCard.blockers.memoryChange");
    case "loupist_mutation": return i18n.t("settings:updateSettingsCard.blockers.loupistChange");
    case "loupist_deletion": return i18n.t("settings:updateSettingsCard.blockers.loupistDeletion");
    case "marketplace_configuration": return i18n.t("settings:updateSettingsCard.blockers.connectionSettings");
    case "marketplace_credential": return i18n.t("settings:updateSettingsCard.blockers.connectionCredentials");
    case "keychain_mutation": return i18n.t(isWindowsPlatform() ? "settings:updateSettingsCard.blockers.keychainMutationWindows" : "settings:updateSettingsCard.blockers.keychainMutation");
    case "provider_inference": return i18n.t("settings:updateSettingsCard.blockers.modelWork");
    case "provider_support": return i18n.t("settings:updateSettingsCard.blockers.modelConnection");
    case "graph": return i18n.t("settings:updateSettingsCard.blockers.map");
    case "update": return i18n.t("settings:updateSettingsCard.blockers.update");
    default: return i18n.t("settings:updateSettingsCard.blockers.other");
  }
}

export type GroupedBlocker = {
  key: string;
  label: string;
  count: number;
};

/** Groups duplicate blocker labels so repeated activities appear once with a count. */
export function groupBlockers(blockers: readonly MaintenanceBlocker[]): GroupedBlocker[] {
  const byLabel = new Map<string, GroupedBlocker>();
  for (const blocker of blockers) {
    const label = blockerLabel(blocker.kind);
    const existing = byLabel.get(label);
    if (existing) {
      existing.count += 1;
    } else {
      byLabel.set(label, { key: blocker.kind, label, count: 1 });
    }
  }
  return [...byLabel.values()];
}

export function readDismissedUpdateVersion(): string | null {
  try {
    return window.sessionStorage.getItem(DISMISSED_UPDATE_KEY);
  } catch {
    return null;
  }
}

export function saveDismissedUpdateVersion(version: string): void {
  try {
    window.sessionStorage.setItem(DISMISSED_UPDATE_KEY, version);
  } catch {
    // Ignore storage failures in restricted contexts; in-memory state still suppresses the card.
  }
}

/**
 * Matches `useNativeBrowserTabs`: a native child browser WebView paints above
 * DOM layers whenever the workspace panel is open on a browser tab with an
 * active `native_id`, including after a subsequent navigation error.
 */
export function isNativeBrowserVisible(
  panelOpen: boolean,
  tabs: readonly { id: string; kind: string; native_id?: string }[],
  activeTabId: string | null | undefined,
): boolean {
  if (!panelOpen || !activeTabId) return false;
  return tabs.some(
    (tab) => tab.id === activeTabId && tab.kind === "browser" && Boolean(tab.native_id),
  );
}

/** Formats downloaded/total bytes in MB or KB when the payload has real size metadata. */
export function formatDownloadBytes(downloadedBytes: number, totalBytes: number | null): string | null {
  if (totalBytes == null || totalBytes < 1_000) return null;
  const clamped = Math.min(Math.max(0, downloadedBytes), totalBytes);
  if (totalBytes >= 1_000_000) {
    const totalMb = totalBytes / 1_000_000;
    const downloadedMb = clamped / 1_000_000;
    const digits = totalMb >= 10 ? 0 : 1;
    return i18n.t("settings:updateSettingsCard.downloadBytesMb", {
      downloaded: formatNumber(downloadedMb, { maximumFractionDigits: digits }),
      total: formatNumber(totalMb, { maximumFractionDigits: digits }),
    });
  }
  return i18n.t("settings:updateSettingsCard.downloadBytesKb", {
    downloaded: formatNumber(clamped / 1_000, { maximumFractionDigits: 0 }),
    total: formatNumber(totalBytes / 1_000, { maximumFractionDigits: 0 }),
  });
}
