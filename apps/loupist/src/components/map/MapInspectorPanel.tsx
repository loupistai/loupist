import { useId, type CSSProperties, type ReactNode } from "react";
import { useTranslation } from "../../i18n";
import { PanelResizeHandle } from "../ui/PanelResizeHandle";
import { useResizablePanel } from "../ui/useResizablePanel";

const MIN_WIDTH = 300;
// Matches the bottom sheet container query in map.css.
const SHEET_MAX_WIDTH = 900;

export function MapInspectorPanel({ mapWidth, leftOverlayOpen, children }: {
  mapWidth: number;
  leftOverlayOpen: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation("knowledge");
  const panelId = useId();
  // The Library and What's new cover 360px of the stage when docked.
  const reservedWidth = leftOverlayOpen ? 680 : 480;
  const { width, handleProps } = useResizablePanel({
    panelKey: "worldInspector",
    defaultWidth: 360,
    minWidth: MIN_WIDTH,
    maxWidth: Math.min(960, mapWidth - reservedWidth),
    enabled: mapWidth > SHEET_MAX_WIDTH,
  });
  const style = {
    width,
    "--map-inspector-min-width": `${MIN_WIDTH}px`,
    "--map-stage-reserved-width": `${reservedWidth}px`,
  } as CSSProperties;
  return <div className="map-inspector-panel" id={panelId} style={style}>
    <PanelResizeHandle label={t("map.resizeInspector")} controls={panelId} {...handleProps} />
    {children}
  </div>;
}
