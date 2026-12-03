import { useContext } from "react";
import type { LoupistBridge } from "../../types";
import type { GraphEdge, GraphClaim, ClaimCorrectRequest } from "../../contracts/knowledge";
import { useTranslation } from "../../i18n";
import { formatDate } from "../../i18n/format";
import { Button } from "../ui/button";
import { WorldAsOfContext } from "./useMapData";
import { useCorrection } from "./useCorrection";
import { CorrectionFailureLine } from "./CorrectionFailureLine";

/** Whether the claim's ending came from the publication-date fallback, not from a Source's words. */
const endsByReference = (claim: GraphClaim) => !!claim.invalidAt
  && claim.qualifiers.some(item => item.key === "end_basis" && item.value === "reference")
  && claim.qualifiers.some(item => item.key === "superseded_by_claim" && item.value);

/**
 * "Mark as wrong" and, on an ending whose basis is `reference`, "This did not end".
 * While a mark stands its line and Undo take the actions' place. Under an as-of date
 * the marks show as they stood then, with no controls.
 */
export function ClaimCorrections({ bridge, loupistId, edge, onCorrected }: {
  bridge: Pick<LoupistBridge, "knowledgeWorldClaimCorrect">; loupistId: string; edge: GraphEdge; onCorrected: () => void | Promise<void>;
}) {
  const { t } = useTranslation("knowledge");
  const asOf = useContext(WorldAsOfContext);
  const { busy, failure, run } = useCorrection(onCorrected);
  const correct = (action: ClaimCorrectRequest["action"]) => void run(() => bridge.knowledgeWorldClaimCorrect({ loupistId, claimId: edge.claim.id, action }));
  const marks = [
    edge.userDispute ? { kind: "dispute", line: t("corrections.claim.disputed", { date: formatDate(edge.userDispute.atMs) }) } : null,
    edge.userKeepCurrent ? { kind: "keep_current", line: t("corrections.claim.keptCurrent", { date: formatDate(edge.userKeepCurrent.atMs) }) } : null,
  ].filter(mark => mark !== null);
  if (asOf && !marks.length) return null;
  return <div className="map-claim-corrections" data-claim-corrections aria-busy={busy}>
    {marks.map(mark => <p key={mark.kind} className="map-muted" data-claim-mark={mark.kind}>{mark.line}</p>)}
    {asOf ? null : marks.length
      ? <Button variant="outline" disabled={busy} data-claim-correction="clear" onClick={() => correct("clear")}>{t("corrections.undo")}</Button>
      : <>
        <Button variant="outline" disabled={busy} data-claim-correction="dispute" onClick={() => correct("dispute")}>{t("corrections.claim.dispute")}</Button>
        {endsByReference(edge.claim) ? <Button variant="outline" disabled={busy} data-claim-correction="keep_current" onClick={() => correct("keep_current")}>{t("corrections.claim.keepCurrent")}</Button> : null}
      </>}
    {!asOf && <CorrectionFailureLine failure={failure} />}
  </div>;
}
