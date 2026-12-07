import { useEffect, useState } from "react";
import { useTranslation } from "@/i18n";
import { Button } from "../ui/button";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";

export function UnfollowDailyDialog({ name, open, onCancel, onConfirm }: {
  name: string;
  open: boolean;
  onCancel: () => void;
  onConfirm: (pauseDaily: boolean) => void;
}) {
  const { t } = useTranslation("briefings");
  const [pauseDaily, setPauseDaily] = useState(true);
  useEffect(() => { if (open) setPauseDaily(true); }, [open]);
  return <Dialog open={open} onOpenChange={next => { if (!next) onCancel(); }}>
    <DialogContent>
      <DialogHeader><DialogTitle>{t("following.stop.confirm", { name })}</DialogTitle></DialogHeader>
      <DialogBody>
        <label className="following-pause-daily">
          <input type="checkbox" checked={pauseDaily} onChange={event => setPauseDaily(event.target.checked)} />
          {t("following.stop.pauseDaily", { name })}
        </label>
      </DialogBody>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onCancel}>{t("following.stop.cancel")}</Button>
        <Button type="button" onClick={() => onConfirm(pauseDaily)}>{t("following.stop.action")}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
