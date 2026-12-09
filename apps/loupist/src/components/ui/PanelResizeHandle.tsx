import type { useResizablePanel } from "./useResizablePanel";
import "./panel-resize-handle.css";

type Props = ReturnType<typeof useResizablePanel>["handleProps"] & {
  label: string;
  controls: string;
};

export function PanelResizeHandle({ label, controls, ...handleProps }: Props) {
  return <div
    className="panel-resize-handle"
    role="separator"
    aria-orientation="vertical"
    aria-label={label}
    aria-controls={controls}
    tabIndex={0}
    {...handleProps}
  />;
}
