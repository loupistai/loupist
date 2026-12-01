import i18n from "@/i18n";
import { commandErrorCode } from "../../lib/errors";

const t = i18n.getFixedT(null, "knowledge");

export type LensFailure = "changed" | "gone" | "busy" | "other";

/** What a failed Lens read or change means to the user, from the host's code alone. */
export function lensFailure(cause: unknown): LensFailure {
  switch (commandErrorCode(cause)) {
    case "revision_conflict": case "conflict": case "stale_revision": return "changed";
    case "not_found": return "gone";
    case "memory_busy": case "world_busy": case "maintenance_active": return "busy";
    default: return "other";
  }
}

/**
 * The words for a failed Lens read or change. The host's message is never shown: it is
 * English, can name internal keys, and says nothing about what to do next.
 */
export function lensFailureText(cause: unknown, action: "change" | "open"): string {
  const failure = lensFailure(cause);
  return failure === "other" ? t(action === "open" ? "pageReader.loadError" : "lensPage.failure.other") : t(`lensPage.failure.${failure}`);
}
