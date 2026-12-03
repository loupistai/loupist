import { useTranslation } from "../../i18n";
import { Button } from "../ui/button";
import type { CorrectionFailure } from "./useCorrection";

/** Why a correction did not apply. A refused merge names the identity rule's reason. */
export function CorrectionFailureLine({ failure }: { failure: CorrectionFailure | null }) {
  const { t } = useTranslation("knowledge");
  if (!failure) return null;
  switch (failure.kind) {
    case "not_offered": return <p role="status" data-correction-failure="not_offered">{t("corrections.notOffered")}</p>;
    case "identity_rule": return <p role="alert" data-correction-failure="identity_rule">{t(`corrections.entity.refused.${failure.reason === "share_class" || failure.reason === "market_split" ? failure.reason : "other"}`)}</p>;
    case "stale": return <p role="status" data-correction-failure="stale">{t("corrections.stale")}</p>;
    case "failed": return <p role="alert" data-correction-failure="failed">{t("corrections.failed")}{failure.retry && <Button variant="link" onClick={failure.retry}>{t("corrections.retry")}</Button>}</p>;
  }
}
