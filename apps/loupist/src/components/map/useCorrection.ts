import { useCallback, useRef, useState } from "react";
import { commandErrorCode } from "../../lib/errors";

/** Why a correction command did not apply, in the terms the interface words. */
export type CorrectionFailure =
  | { kind: "not_offered" }
  | { kind: "identity_rule"; reason?: string }
  | { kind: "stale" }
  | { kind: "failed"; retry?: () => void };

/** The one place a correction command's rejection is read. */
function correctionFailure(cause: unknown, retry: () => void): CorrectionFailure {
  const code = commandErrorCode(cause);
  if (code === "correction_not_offered") return { kind: "not_offered" };
  if (code === "revision_conflict" || code === "stale_revision" || code === "conflict" || code === "not_found") return { kind: "stale" };
  if (code === "identity_rule") {
    const detail = cause && typeof cause === "object" && "detail" in cause ? cause.detail : undefined;
    const reason = detail && typeof detail === "object" && "reason" in detail && typeof detail.reason === "string" ? detail.reason : undefined;
    return { kind: "identity_rule", reason };
  }
  return code === "world_busy" || code === "memory_busy" || code === "store_busy" || code === "io" || code === "sqlite"
    ? { kind: "failed", retry }
    : { kind: "failed" };
}

/**
 * Runs one correction command at a time. Its result is not used: after success
 * `reread` reads the claim, the node or the page again. A correction the host no
 * longer offers is read again too, so the controls match what stands.
 */
export function useCorrection(reread: () => void | Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<CorrectionFailure | null>(null);
  const running = useRef(false);
  const run = useCallback(async (command: () => Promise<void>, onSaved?: () => void): Promise<void> => {
    if (running.current) return;
    running.current = true;
    setBusy(true); setFailure(null);
    try {
      try {
        await command();
      } catch (cause) {
        const next = correctionFailure(cause, () => void run(command, onSaved));
        setFailure(next);
        if (next.kind === "not_offered" || next.kind === "stale") await reread();
        return;
      }
      onSaved?.();
      await reread();
    } finally {
      running.current = false;
      setBusy(false);
    }
  }, [reread]);
  return { busy, failure, run, dismiss: () => setFailure(null) };
}
