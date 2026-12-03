import type { GraphEdge } from "../../contracts/knowledge";
import { knowledgeCatalog, knowledgeWorldEntityCorrect, knowledgeWorldQuery } from "./knowledge";
import { createMockBridgeState } from "./state";

it.each([false, true])("skips a collapsed claim on live split (dropped ID reused: %s)", async reuse => {
  const state = createMockBridgeState(0);
  const loupistId = "loupist-quality";
  const pair = { loupistId, nodeId: "node-http", otherNodeId: "node-tcp" };
  const read = () => knowledgeWorldQuery(state, {
    loupistId, recordId: "world-protocols", revisionId: "rev-owned-1",
    search: "", statuses: [], kinds: [], relations: [], bindingRoles: [],
    nodeLimit: 100, edgeLimit: 100, byteLimit: 524288,
  });
  await knowledgeCatalog(state, { loupistId });
  const id = "claim-http-tcp";
  expect((await read()).edges.some(edge => edge.claim.id === id)).toBe(true);
  await knowledgeWorldEntityCorrect(state, { ...pair, action: "merge" });
  const joined = await read();
  expect(joined.edges.some(edge => edge.claim.id === id)).toBe(false);

  // A later publication can reuse the ID for a claim involving the survivor.
  const replacement = joined.edges.find(edge => edge.claim.id === "claim-tls-http")!;
  replacement.claim.id = id;
  replacement.id = `edge-${id}`;
  if (reuse) {
    const store = state.knowledgeStores[loupistId] as { owned: { edges: GraphEdge[] } };
    store.owned.edges.push(structuredClone(replacement));
  }
  await knowledgeWorldEntityCorrect(state, { ...pair, action: "split" });
  const split = await read();
  expect(split.nodes.find(node => node.id === pair.otherNodeId)?.keepApart)
    .toContainEqual({ nodeId: pair.nodeId, name: "HTTP" });
  expect(split.edges.filter(edge => edge.claim.id === id)).toEqual(reuse ? [replacement] : []);
});
