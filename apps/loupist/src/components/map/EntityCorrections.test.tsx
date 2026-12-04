import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { commandError } from "../../bridge/mock/commandError";
import type { GraphNode, KnowledgeMap, KnowledgeMapNode } from "../../contracts/knowledge";
import { EntityCorrections, pickerCandidates } from "./EntityCorrections";
import { MapInspector } from "./MapInspector";
import { WorldAsOfContext } from "./useMapData";

const gate = vi.hoisted(() => ({ shown: true }));
vi.mock("./entityCorrectionVisibility", () => ({ get ENTITY_CORRECTIONS_SHOWN() { return gate.shown; } }));
afterEach(() => { gate.shown = true; });

const loupistId = "loupist-quality";
const location = { loupistId, surface: "world" as const, recordId: "world-protocols", revisionId: "rev-owned-1" };
const mapNode = (id: string, label: string, degree = 1, localNames?: string[]): KnowledgeMapNode => ({ id, label, kind: "entity", degree, watched: false, ...(localNames ? { localNames } : {}) }) as KnowledgeMapNode;
const map = { nodes: [mapNode("node-http", "HTTP", 3), mapNode("node-tcp", "TCP", 2), mapNode("node-quic", "QUIC", 1, ["퀵"])], edges: [], counts: {}, unmatchedWatchlist: [], worldRevisionId: "rev-owned-1", generatedAtMs: 1 } as unknown as KnowledgeMap;

async function inspect() {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const correct = vi.spyOn(bridge, "knowledgeWorldEntityCorrect");
  const onChanged = vi.fn();
  render(<MapInspector node={map.nodes[0]!} map={map} bridge={bridge} location={location} onClose={vi.fn()} onSelect={vi.fn()} onOpen={vi.fn()} onAsk={vi.fn()} onChanged={onChanged} />);
  const region = await screen.findByRole("region", { name: "Entity corrections" });
  return { bridge, correct, onChanged, region, user: userEvent.setup() };
}

it("adds a name of the user's own and removes it again", async () => {
  const { correct, region, user } = await inspect();
  await user.type(within(region).getByRole("textbox", { name: "Add a name" }), "Hypertext Transfer Protocol");
  await user.click(within(region).getByRole("button", { name: "Add" }));
  expect(correct).toHaveBeenCalledWith({ loupistId, nodeId: "node-http", action: "add_alias", alias: "Hypertext Transfer Protocol" });
  const chips = await within(region).findByRole("list", { name: "Names you added" });
  expect(within(chips).getByText("Hypertext Transfer Protocol")).toBeVisible();
  expect(within(region).getByRole("textbox", { name: "Add a name" })).toHaveValue("");
  await user.click(within(chips).getByRole("button", { name: "Remove Hypertext Transfer Protocol" }));
  expect(correct).toHaveBeenLastCalledWith({ loupistId, nodeId: "node-http", action: "remove_alias", alias: "Hypertext Transfer Protocol" });
  await waitFor(() => expect(within(region).queryByRole("list", { name: "Names you added" })).toBeNull());
});

it("merges with Same as… through the picker, says who joined what and when, and splits it again", async () => {
  const { correct, onChanged, region, user } = await inspect();
  await user.click(within(region).getByRole("button", { name: "Same as…" }));
  const picker = within(region).getByRole("group", { name: "Same as…" });
  await user.type(within(picker).getByRole("textbox", { name: "Find a name in World" }), "qu");
  expect(within(picker).getAllByRole("button").map(button => button.textContent)).toEqual(["QUIC", "Cancel"]);
  await user.click(within(picker).getByRole("button", { name: "QUIC" }));
  expect(correct).toHaveBeenCalledWith({ loupistId, nodeId: "node-http", action: "merge", otherNodeId: "node-quic" });
  expect(await within(region).findByText(/^You joined QUIC into this on /)).toBeVisible();
  expect(within(region).queryByRole("group", { name: "Same as…" })).toBeNull();
  await waitFor(() => expect(onChanged).toHaveBeenCalled());
  await user.click(within(region).getByRole("button", { name: "Split again" }));
  expect(correct).toHaveBeenLastCalledWith({ loupistId, nodeId: "node-http", action: "split", otherNodeId: "node-quic" });
  await waitFor(() => expect(within(region).queryByText(/You joined QUIC/)).toBeNull());
});

it("keeps two names apart and undoes the mark in the same place", async () => {
  const { bridge, correct, region, user } = await inspect();
  await user.click(within(region).getByRole("button", { name: "Keep apart from…" }));
  await user.click(within(within(region).getByRole("group", { name: "Keep apart from…" })).getByRole("button", { name: "TCP" }));
  expect(correct).toHaveBeenCalledWith({ loupistId, nodeId: "node-http", action: "keep_apart", otherNodeId: "node-tcp" });
  expect(await within(region).findByText("You kept this apart from TCP.")).toBeVisible();
  // The mark is on both names, and a merge of the pair is refused while it stands.
  await expect(bridge.knowledgeWorldEntityCorrect({ loupistId, nodeId: "node-http", action: "merge", otherNodeId: "node-tcp" })).rejects.toMatchObject({ code: "correction_not_offered" });
  await user.click(within(region).getByRole("button", { name: "Undo" }));
  expect(correct).toHaveBeenLastCalledWith({ loupistId, nodeId: "node-http", action: "clear_keep_apart", otherNodeId: "node-tcp" });
  await waitFor(() => expect(within(region).queryByText("You kept this apart from TCP.")).toBeNull());
});

it("shows the identity rule's refusal in the picker and changes nothing", async () => {
  const correct = vi.fn().mockRejectedValueOnce(commandError("identity_rule", "refused", { reason: "market_split" }))
    .mockRejectedValueOnce(commandError("identity_rule", "refused", { reason: "share_class" }))
    .mockRejectedValueOnce(commandError("identity_rule", "refused", { reason: "something_new" }));
  const onCorrected = vi.fn();
  const user = userEvent.setup();
  const entity: GraphNode = { id: "node-http", name: "HTTP", aliases: [], description: "", kind: "Technology", sourceRole: "", properties: {} };
  render(<EntityCorrections bridge={{ knowledgeWorldEntityCorrect: correct }} loupistId={loupistId} node={map.nodes[0]!} entity={entity} map={map} onCorrected={onCorrected} />);
  await user.click(screen.getByRole("button", { name: "Same as…" }));
  await user.click(screen.getByRole("button", { name: "TCP" }));
  const picker = screen.getByRole("group", { name: "Same as…" });
  expect(await within(picker).findByRole("alert")).toHaveTextContent("These listings have different codes in the same market.");
  await user.click(within(picker).getByRole("button", { name: "QUIC" }));
  expect(await within(picker).findByRole("alert")).toHaveTextContent("These listings represent different share classes.");
  await user.click(within(picker).getByRole("button", { name: "QUIC" }));
  expect(await within(picker).findByRole("alert")).toHaveTextContent("World keeps these apart under its identity rule.");
  expect(onCorrected).not.toHaveBeenCalled();
});

it("under an as-of date shows the marks as they stood, with no controls, and nothing without marks", () => {
  const entity: GraphNode = { id: "node-http", name: "HTTP", aliases: [], description: "", kind: "Technology", sourceRole: "", properties: {},
    userAliases: ["하이퍼텍스트"], userMerges: [{ nodeId: "node-old", name: "HTTP/1.1", atMs: Date.UTC(2026, 3, 2) }], keepApart: [{ nodeId: "node-tcp", name: "TCP" }] };
  const bridge = { knowledgeWorldEntityCorrect: vi.fn() };
  const { unmount } = render(<WorldAsOfContext.Provider value="2026-05-01"><EntityCorrections bridge={bridge} loupistId={loupistId} node={map.nodes[0]!} entity={entity} map={map} onCorrected={vi.fn()} /></WorldAsOfContext.Provider>);
  const region = screen.getByRole("region", { name: "Entity corrections" });
  expect(within(region).getByText("하이퍼텍스트")).toBeVisible();
  expect(within(region).getByText(/^You joined HTTP\/1.1 into this on /)).toBeVisible();
  expect(within(region).getByText("You kept this apart from TCP.")).toBeVisible();
  expect(within(region).queryAllByRole("button")).toEqual([]);
  expect(within(region).queryByRole("textbox")).toBeNull();
  unmount();
  const { container } = render(<WorldAsOfContext.Provider value="2026-05-01"><EntityCorrections bridge={bridge} loupistId={loupistId} node={map.nodes[0]!} entity={{ ...entity, userAliases: undefined, userMerges: undefined, keepApart: undefined }} map={map} onCorrected={vi.fn()} /></WorldAsOfContext.Provider>);
  expect(container).toBeEmptyDOMElement();
});

it("finds picker names by shown, canonical and local names, never the name itself", () => {
  expect(pickerCandidates(map, "node-http", "퀵", "en", new Set()).map(node => node.id)).toEqual(["node-quic"]);
  expect(pickerCandidates(map, "node-http", "", "en", new Set(["node-tcp"])).map(node => node.id)).toEqual(["node-quic"]);
  expect(pickerCandidates(map, "node-http", "http", "en", new Set())).toEqual([]);
});

it("hides all entity marks and controls behind the release gate in live and dated inspectors", () => {
  gate.shown = false;
  const entity: GraphNode = { id: "a", name: "A", aliases: [], description: "", kind: "Person", sourceRole: "", properties: {},
    userAliases: ["Private name"], userMerges: [{ nodeId: "b", name: "B", atMs: 1 }], keepApart: [{ nodeId: "c", name: "C" }] };
  const panel = <EntityCorrections bridge={{ knowledgeWorldEntityCorrect: vi.fn() }} loupistId={loupistId} node={map.nodes[0]!} entity={entity} map={map} onCorrected={vi.fn()} />;
  const view = render(panel);
  expect(view.container).toBeEmptyDOMElement();
  view.rerender(<WorldAsOfContext.Provider value="2026-01-01">{panel}</WorldAsOfContext.Provider>);
  expect(view.container).toBeEmptyDOMElement();
});

it("commits a Korean spelling only after IME composition and returns picker focus on Escape", async () => {
  const { correct, region, user } = await inspect();
  const input = within(region).getByRole("textbox", { name: "Add a name" });
  await user.click(input);
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: "별칭" } });
  expect(fireEvent.keyDown(input, { key: "Enter", keyCode: 229, isComposing: true })).toBe(false);
  fireEvent.submit(input.closest("form")!);
  expect(correct).not.toHaveBeenCalled();
  fireEvent.compositionEnd(input);
  await user.keyboard("{Enter}");
  expect(await within(region).findByText("별칭")).toBeVisible();
  expect(correct).toHaveBeenCalledTimes(1);
  await user.click(within(region).getByRole("button", { name: "Same as…" }));
  expect(within(region).getByRole("textbox", { name: "Find a name in World" })).toHaveFocus();
  await user.tab();
  expect(within(region).getByRole("button", { name: "TCP" })).toHaveFocus();
  await user.keyboard("{Escape}");
  expect(within(region).getByRole("button", { name: "Same as…" })).toHaveFocus();
});
