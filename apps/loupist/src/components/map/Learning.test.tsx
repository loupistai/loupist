import { useState } from "react";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { PreviewBridge } from "../../preview/fixtures";
import { prepareLearningFixture } from "../../preview/fixtures/learning";
import { LearningToasts } from "./LearningToast";
import { MapInspector } from "./MapInspector";
import { MapView } from "./MapView";
import { LensLearningPanel } from "../knowledge/LensLearningPanel";
import { isNewMethod, useLearningState } from "./learningState";
import type { KnowledgeLocation } from "../../types";

vi.mock("./MapCanvas", () => ({ default: ({ selectedId, learnedIds, learningGlowIds }: { selectedId?: string; learnedIds?: Set<string>; learningGlowIds?: Set<string> }) => <div data-testid="learning-canvas" data-selected={selectedId} data-new={[...(learnedIds ?? [])].join(",")} data-glow={[...(learningGlowIds ?? [])].join(",")} /> }));
async function fixture() {
  const bridge = new PreviewBridge({ delay_ms: 0 });
  const review = await prepareLearningFixture(bridge);
  const catalog = await bridge.knowledgeCatalog({ loupistId: "loupist-quality" });
  const map = await bridge.knowledgeMap({ loupistId: "loupist-quality" });
  const node = map.nodes.find(node => node.recordId === review.lensRecordId)!;
  const location: KnowledgeLocation = { loupistId: catalog.loupistId, surface: "world", recordId: catalog.worlds[0].recordId, revisionId: catalog.worlds[0].revisionId, selection: { kind: "node", id: node.id } };
  return { bridge, review, catalog, map, node, location };
}

it("Keep clears the recent ring and stays acknowledged across a World remount", async () => {
  const { bridge, catalog, location, node } = await fixture();
  const list = bridge.learningReviewList.bind(bridge);
  bridge.learningReviewList = async request => (await list(request)).map(review => ({ ...review, createdAtMs: review.createdAtMs - 60000 }));
  function Harness() { const [where, setWhere] = useState(location); return <MapView bridge={bridge} catalog={catalog} location={where} onPatch={setWhere} onOpen={setWhere} onAsk={vi.fn()} />; }
  const first = render(<Harness />);
  await screen.findByRole("button", { name: "Keep" });
  expect((await screen.findByTestId("learning-canvas")).getAttribute("data-new")?.split(",")).toContain(node.id);
  await userEvent.click(screen.getByRole("button", { name: "Keep" }));
  expect(screen.getByTestId("learning-canvas").getAttribute("data-new")?.split(",")).not.toContain(node.id);
  first.unmount();
  render(<Harness />);
  expect(await screen.findByRole("button", { name: "Kept" })).toBeDisabled();
  expect(screen.getByTestId("learning-canvas").getAttribute("data-new")?.split(",")).not.toContain(node.id);
});

it("requires inline confirmation before calling the archive bridge", async () => {
  const { bridge, map, node, location, catalog } = await fixture();
  const archive = vi.spyOn(bridge, "knowledgeLensArchive").mockResolvedValue();
  const close = vi.fn(), changed = vi.fn();
  render(<MapInspector bridge={bridge} map={map} node={node} location={location} catalog={catalog} onSelect={vi.fn()} onClose={close} onChanged={changed} onOpen={vi.fn()} onAsk={vi.fn()} />);
  await userEvent.click(await screen.findByRole("button", { name: "Archive" }));
  expect(screen.getByText("Archive this method? Your Loupist will stop using it.")).toBeVisible();
  expect(archive).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(archive).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Archive" }));
  await userEvent.click(screen.getByRole("button", { name: "Archive" }));
  expect(archive).toHaveBeenCalledWith({ loupistId: "loupist-quality", recordId: node.recordId, archived: true });
  expect(changed).toHaveBeenCalledOnce(); expect(close).toHaveBeenCalledOnce();
});

it("shows the latest revision summary and earlier changes for a learned method", async () => {
  const { bridge, map, node, location, catalog } = await fixture();
  const list = bridge.learningReviewList.bind(bridge);
  bridge.learningReviewList = async request => (await list(request)).map(review => ({ ...review, evidenceCount: 1 }));
  render(<MapInspector bridge={bridge} map={map} node={node} location={location} catalog={catalog} onSelect={vi.fn()} onClose={vi.fn()} onOpen={vi.fn()} onAsk={vi.fn()} />);
  expect(await screen.findByText(/Confirm recovery with operating cash flow/)).toBeVisible();
  expect(screen.getByText(/from 1 research turn$/)).toBeVisible();
  expect(screen.getByText(/^Changed .*: Margin recovery alone/)).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Earlier changes (1)" }));
  expect(screen.getByText(/Three companies reported temporary qualification costs/)).toBeVisible();
});

it("keeps recent learning scoped to seven days and acknowledges each refinement separately", () => {
  const node = { kind: "lens_method" as const, recordId: "method", learnedAtMs: 1000 };
  expect(isNewMethod(node, new Map(), 1000 + 7 * 86400000)).toBe(false);
  expect(isNewMethod(node, new Map([["method", 1000]]), 1001)).toBe(false);
  expect(isNewMethod({ ...node, learnedAtMs: 1001 }, new Map([["method", 1000]]), 1001)).toBe(true);
});


it("moves learning toasts to a new map caption without scanning the page for streamed text", async () => {
  const { review } = await fixture();
  const { container } = render(<LearningToasts notifications={{ toasts: [{ loupistId: "loupist-quality", review, title: "A learned method" }], dismiss: vi.fn() }} onView={vi.fn()} />);
  expect(container.querySelector(".learning-toasts")).not.toBeNull();
  const query = vi.spyOn(document, "querySelector");
  const streaming = document.createElement("p");
  await act(async () => { streaming.textContent = "More reply text"; container.append(streaming); });
  expect(query).not.toHaveBeenCalledWith("[data-map-caption]");
  const caption = document.createElement("div");
  await act(async () => container.append(caption));
  expect(caption.querySelector(".learning-toasts")).toBeNull();
  await act(async () => { caption.dataset.mapCaption = "true"; });
  expect(caption.querySelector(".learning-toasts")).not.toBeNull();
  await act(async () => { delete caption.dataset.mapCaption; });
  expect(caption.querySelector(".learning-toasts")).toBeNull();
  expect(container.querySelector(".learning-toasts")).not.toBeNull();
  await act(async () => { caption.dataset.mapCaption = "true"; });
  expect(caption.querySelector(".learning-toasts")).not.toBeNull();
  await act(async () => caption.remove());
  expect(container.querySelector(".learning-toasts")).not.toBeNull();
  query.mockRestore();
});

it("reconciles Lens Keep with World using knowledgeLearningPublication even after 201+ newer reviews (P1-08)", async () => {
  const { bridge, node } = await fixture();
  const finishedAtMs = Date.now() - 10_000;
  const createdAtMs = finishedAtMs - 120_000;
  // Simulate 200+ newer unrelated reviews crowding out the method from learningReviewList.
  bridge.learningReviewList = async () =>
    Array.from({ length: 200 }, (_, i) => ({
      reviewId: `unrelated-${i}`,
      status: "deferred" as const,
      lensRecordId: null,
      evidenceCount: 0,
      createdAtMs: finishedAtMs + i + 1,
    }));
  const publicationSpy = vi.spyOn(bridge, "knowledgeLearningPublication").mockResolvedValue({
    reviewId: "pub-1",
    recordId: node.recordId!,
    finishedAtMs,
    rationale: "Cash conversion confirmed margin recovery.",
    evidenceCount: 5,
  });

  function LensAndWorldProbe() {
    const learning = useLearningState(bridge, "loupist-quality");
    const worldNode = {
      kind: "lens_method" as const,
      recordId: node.recordId!,
      learnedAtMs: finishedAtMs,
      learningPublication: {
        reviewId: "pub-1",
        recordId: node.recordId!,
        finishedAtMs,
        rationale: "Cash conversion confirmed margin recovery.",
        evidenceCount: 5,
      },
    };
    return (
      <>
        <LensLearningPanel
          bridge={bridge}
          loupistId="loupist-quality"
          node={{ kind: "lens_method", recordId: node.recordId! }}
          onArchived={vi.fn()}
        />
        <output data-testid="world-new">{String(isNewMethod(worldNode, learning.acknowledged))}</output>
      </>
    );
  }

  render(<LensAndWorldProbe />);
  expect(await screen.findByText(/Cash conversion confirmed margin recovery/)).toBeVisible();
  expect(publicationSpy).toHaveBeenCalledWith({ loupistId: "loupist-quality", recordId: node.recordId });
  expect(screen.getByTestId("world-new")).toHaveTextContent("true");

  // Keep in Lens must acknowledge finishedAtMs (not older createdAtMs), clearing World's new badge.
  expect(createdAtMs).toBeLessThan(finishedAtMs);
  await userEvent.click(screen.getByRole("button", { name: "Keep" }));
  expect(screen.getByRole("button", { name: "Kept" })).toBeDisabled();
  expect(screen.getByTestId("world-new")).toHaveTextContent("false");
});

it("uses MockLoupistBridge record-first lookup with 201+ unrelated reviews and reloads Keep on same-record refinement (Finding 8)", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const loupistId = "loupist-quality";
  const recordId = "method-refine-1";
  const t0 = Date.now() - 60_000;
  const firstFinished = t0 + 10_000;
  const refinedFinished = t0 + 40_000;
  const state = (bridge as unknown as { state: import("../../bridge/mock/state").MockBridgeState }).state;
  // Seed 201 newer unrelated reviews plus the target method whose finishedAtMs differs from createdAtMs.
  state.learningReviews = {
    [loupistId]: [
      {
        reviewId: "rev-initial",
        status: "created",
        lensRecordId: recordId,
        rationale: "Initial margin check rationale.",
        evidenceCount: 3,
        createdAtMs: t0,
        finishedAtMs: firstFinished,
      },
      ...Array.from({ length: 201 }, (_, i) => ({
        reviewId: `unrelated-${i}`,
        status: "deferred" as const,
        lensRecordId: null,
        rationale: null,
        evidenceCount: 0,
        createdAtMs: t0 + 1000 + i,
      })),
    ],
  };

  // Real MockLoupistBridge must still find the method behind 201 newer reviews with its finishedAtMs!
  const firstPub = await bridge.knowledgeLearningPublication({ loupistId, recordId });
  expect(firstPub).toEqual({
    reviewId: "rev-initial",
    recordId,
    finishedAtMs: firstFinished,
    rationale: "Initial margin check rationale.",
    evidenceCount: 3,
  });

  const view = render(
    <LensLearningPanel
      bridge={bridge}
      loupistId={loupistId}
      node={{ kind: "lens_method", recordId }}
      revisionId="rev-1"
      onArchived={vi.fn()}
    />,
  );
  expect(await screen.findByText(/Initial margin check rationale/)).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Keep" }));
  expect(screen.getByRole("button", { name: "Kept" })).toBeDisabled();

  // Publish a same-record refinement: panel must reload, display the new rationale, and re-enable Keep!
  state.learningReviews[loupistId]!.push({
    reviewId: "rev-refined",
    status: "refined",
    lensRecordId: recordId,
    rationale: "Refined cash conversion rationale.",
    evidenceCount: 5,
    createdAtMs: t0 + 30_000,
    finishedAtMs: refinedFinished,
  });
  act(() => {
    bridge.emitLearningReviewFinished({
      loupistId,
      review: {
        reviewId: "rev-refined",
        status: "refined",
        lensRecordId: recordId,
        rationale: "Refined cash conversion rationale.",
        evidenceCount: 5,
        createdAtMs: t0 + 30_000,
      },
    });
  });
  view.rerender(
    <LensLearningPanel
      bridge={bridge}
      loupistId={loupistId}
      node={{ kind: "lens_method", recordId }}
      revisionId="rev-2"
      onArchived={vi.fn()}
    />,
  );
  expect(await screen.findByText(/Refined cash conversion rationale/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Keep" })).toBeEnabled();
});
