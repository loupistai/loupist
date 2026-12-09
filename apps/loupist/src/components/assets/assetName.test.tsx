import { act, renderHook, waitFor } from "@testing-library/react";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { useAssetNames } from "./assetName";

it("scopes aliases to the active Loupist before a cold switch finishes loading", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const map = await bridge.knowledgeMap({ loupistId: "a", maxNodes: 1000 });
  const withAlias = (label: string): typeof map => ({
    ...map,
    nodes: [{ id: "same-entity", kind: "entity", label, degree: 0, watched: true }],
  });
  let resolveSecondMap!: (value: typeof map) => void;
  const secondMap = new Promise<typeof map>(resolve => { resolveSecondMap = resolve; });
  vi.spyOn(bridge, "knowledgeMap").mockImplementation(({ loupistId }) => (
    loupistId === "a" ? Promise.resolve(withAlias("Hanmi A")) : secondMap
  ));
  const asset = { name: "HANMI SEMICONDUCTOR CO LTD", entityId: "same-entity" };
  const { result, rerender } = renderHook(
    ({ loupistId }) => useAssetNames(bridge, loupistId)(asset),
    { initialProps: { loupistId: "a" } },
  );

  await waitFor(() => expect(result.current).toBe("Hanmi A"));
  rerender({ loupistId: "b" });
  expect(result.current).toBe(asset.name);
  await act(async () => { resolveSecondMap(withAlias("Hanmi B")); });
  expect(result.current).toBe("Hanmi B");
  rerender({ loupistId: "a" });
  expect(result.current).toBe("Hanmi A");
});
