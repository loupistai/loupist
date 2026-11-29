import { render, screen, within } from "@testing-library/react";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { TooltipProvider } from "../ui/tooltip";
import type { LoupistSummary } from "../../types";
import { hanulFixture } from "../../preview/assets";
import { AssetPage } from "./AssetPage";

it("mounts the Figures card on the asset page, read by the asset's id", async () => {
  const asset = hanulFixture();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const [loupist] = await bridge.loupistList() as LoupistSummary[];
  bridge.assets.installAsset(asset.asset);
  if (asset.page) bridge.assets.install(loupist!.id, asset.asset.assetId, asset.page);
  const read = vi.spyOn(bridge, "knowledgeEntityFigures");
  render(<TooltipProvider><AssetPage bridge={bridge} loupist={loupist!} target={{ loupistId: loupist!.id, assetId: asset.asset.assetId }} threads={[]}
    onBack={vi.fn()} onAsk={vi.fn()} onOpenChat={vi.fn()} onOpenMap={vi.fn()} onOpenLink={vi.fn()} onOpenSource={vi.fn()} onOpenConnections={vi.fn()} /></TooltipProvider>);
  const card = await screen.findByRole("region", { name: "Figures" });
  expect(within(card).getByRole("rowheader", { name: /Umsatzerlöse/u })).toBeVisible();
  expect(read).toHaveBeenCalledWith({ loupistId: loupist!.id, assetId: asset.asset.assetId });
});
