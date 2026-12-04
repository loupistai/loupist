import type { ClaimCorrectRequest, EntityCorrectRequest, GraphEdge, GraphNode, WorldGraphView } from "../../contracts/knowledge";
import { commandError } from "./commandError";

type Graph = Pick<WorldGraphView, "nodes" | "edges">;
const notOffered = (message = "This entity correction is no longer available.") => commandError("correction_not_offered", message);
const malformed = () => commandError("invalid", "Invalid correction request.");
const bytes = (value: string) => new TextEncoder().encode(value).length;

// Keep undo data outside the inspector objects returned through the bridge.
const originalStatus = new WeakMap<GraphEdge, GraphEdge["status"]>();
const originalEnding = new WeakMap<GraphEdge, {
  before: GraphEdge; partner: GraphEdge; partnerConflict: boolean;
}>();

const endingKeys = new Set(["end_basis", "superseded_by_claim", "superseded_by_span"]);
const conflict = (edge: GraphEdge, id: string) => edge.claim.qualifiers.some(q => q.key === "conflicts_with_claim" && q.value === id);

export function correctClaim(graph: Graph, edge: GraphEdge, request: ClaimCorrectRequest, atMs: number) {
  if (Object.keys(request).some(key => !["loupistId", "claimId", "action"].includes(key))) throw malformed();
  const claim = edge.claim;
  switch (request.action) {
    case "dispute":
      if (edge.userDispute) return false;
      if (claim.qualifiers.length + Number(!!edge.userKeepCurrent) >= 16) throw notOffered("claim qualifiers are invalid");
      originalStatus.set(edge, claim.status);
      edge.userDispute = { atMs };
      if (claim.status === "active") claim.status = edge.status = "disputed";
      break;
    case "keep_current": {
      const pair = claim.qualifiers.find(q => q.key === "superseded_by_claim")?.value;
      const partner = graph.edges.find(item => item.claim.id === pair);
      if (!partner || !claim.invalidAt || !claim.qualifiers.some(q => q.key === "end_basis" && q.value === "reference")) {
        throw notOffered("Only an ending inferred from a later Source can be kept current.");
      }
      const partnerConflict = conflict(partner, claim.id);
      const fields = claim.qualifiers.filter(q => !endingKeys.has(q.key));
      if (!conflict(edge, partner.claim.id)) fields.push({ key: "conflicts_with_claim", value: partner.claim.id });
      if (fields.length + 1 + Number(!!edge.userDispute) > 16 || (!partnerConflict && partner.claim.qualifiers.length + Number(!!partner.userDispute) + Number(!!partner.userKeepCurrent) >= 16)) throw notOffered("claim qualifiers are invalid");
      originalEnding.set(edge, { before: structuredClone(edge), partner, partnerConflict });
      claim.qualifiers = fields;
      if (!partnerConflict) partner.claim.qualifiers.push({ key: "conflicts_with_claim", value: claim.id });
      edge.userKeepCurrent = { atMs };
      claim.invalidAt = null;
      claim.expiredAt = null;
      delete edge.ended;
      delete edge.end;
      break;
    }
    case "clear": {
      if (!edge.userDispute && !edge.userKeepCurrent) throw notOffered("This relationship has no correction to clear.");
      const saved = originalEnding.get(edge);
      if (edge.userKeepCurrent && !saved) throw notOffered();
      if (saved) {
        claim.invalidAt = saved.before.claim.invalidAt;
        if (claim.invalidAt?.value && claim.invalidAt.precision !== "unknown" && Date.parse(claim.invalidAt.value) <= atMs) {
          claim.expiredAt = { precision: "instant", value: new Date(atMs).toISOString(), approximate: false };
        }
        const pair = saved.partner.claim.id;
        claim.qualifiers = claim.qualifiers.filter(q => q.key !== "conflicts_with_claim" || q.value !== pair || conflict(saved.before, pair));
        claim.qualifiers.push(...saved.before.claim.qualifiers.filter(q => endingKeys.has(q.key)));
        if (saved.before.ended !== undefined) edge.ended = saved.before.ended;
        if (saved.before.end) edge.end = saved.before.end;
        if (!saved.partnerConflict) saved.partner.claim.qualifiers = saved.partner.claim.qualifiers.filter(q => q.key !== "conflicts_with_claim" || q.value !== claim.id);
        originalEnding.delete(edge);
      }
      if (edge.userDispute && claim.status === "disputed") claim.status = edge.status = originalStatus.get(edge) ?? claim.status;
      originalStatus.delete(edge);
      delete edge.userDispute;
      delete edge.userKeepCurrent;
      break;
    }
    default: throw malformed();
  }
  return true;
}

type Move = { edge: GraphEdge; roles: Set<string>; dropped: boolean };
type Merge = { absorbed: GraphNode; moves: Move[]; atMs: number; addedAliases: string[]; inheritedNames: Set<string>; inheritedApart: Map<string, boolean> };
const undo = new WeakMap<GraphNode, Map<string, Merge>>();

type PeerList = NonNullable<GraphNode["keepApart"]>;
const separated = (node: GraphNode, id: string) => !!node.keepApart?.some(item => item.nodeId === id);
function stagePair(changes: Map<GraphNode, PeerList>, node: GraphNode, peer: GraphNode, add: boolean) {
  for (const [from, to] of [[node, peer], [peer, node]] as const) {
    const next = (changes.get(from) ?? from.keepApart ?? []).filter(item => item.nodeId !== to.id);
    if (add) next.push({ nodeId: to.id, name: to.name });
    changes.set(from, next.sort((a, b) => a.nodeId.localeCompare(b.nodeId)));
  }
}
function applyPairs(changes: Map<GraphNode, PeerList>) {
  if ([...changes.values()].some(peers => bytes(JSON.stringify(peers)) > 4096)) throw notOffered();
  for (const [node, peers] of changes) {
    if (peers.length) node.keepApart = peers;
    else delete node.keepApart;
  }
}

/** Identity refusals on the mock's ticker fixtures. The real matcher belongs to the host. */
function identityRule(node: GraphNode, peer: GraphNode) {
  const left = node.properties.ticker?.toUpperCase(), right = peer.properties.ticker?.toUpperCase();
  if (!left || !right || left === right || node.properties.exchange !== peer.properties.exchange) return;
  const issuer = (ticker: string) => /^(.+)[.-][A-Z]$/u.exec(ticker)?.[1];
  return issuer(left) && issuer(left) === issuer(right) ? "share_class" : "market_split";
}

export function correctEntity(graph: Graph, node: GraphNode, request: EntityCorrectRequest, atMs: number) {
  const { action, otherNodeId } = request;
  const aliasAction = action === "add_alias" || action === "remove_alias";
  if (Object.keys(request).some(key => !["loupistId", "nodeId", "action", "alias", "otherNodeId"].includes(key))) throw malformed();
  if (aliasAction ? "otherNodeId" in request || typeof request.alias !== "string" : "alias" in request || typeof otherNodeId !== "string") throw malformed();
  if (aliasAction) {
    const alias = request.alias?.trim();
    if (!alias || bytes(alias) > 200 || Array.from(alias).some(char => /\p{Cc}/u.test(char) && !["\n", "\r", "\t"].includes(char))) throw malformed();
    const aliases = node.userAliases ?? [];
    if (action === "add_alias") {
      if (aliases.includes(alias)) throw notOffered();
      const names = [...aliases, alias].sort();
      if (bytes(JSON.stringify(names)) > 4096) throw notOffered();
      node.userAliases = names;
    } else {
      if (!aliases.includes(alias)) throw notOffered();
      node.userAliases = aliases.filter(name => name !== alias);
      if (!node.userAliases.length) delete node.userAliases;
      for (const record of undo.get(node)?.values() ?? []) record.inheritedNames.delete(alias);
    }
    return;
  }
  if (!otherNodeId || node.id === otherNodeId) throw malformed();
  const peer = graph.nodes.find(item => item.id === otherNodeId);
  const records = undo.get(node) ?? new Map<string, Merge>();
  const pairs = new Map<GraphNode, PeerList>();
  if (action === "split") {
    const record = records.get(otherNodeId);
    if (!record || peer || !node.userMerges?.some(item => item.nodeId === otherNodeId)) throw notOffered();
    for (const [peerId, survivorAlreadyApart] of record.inheritedApart) {
      const partner = graph.nodes.find(item => item.id === peerId);
      if (!partner || !separated(node, peerId)) continue;
      if (!survivorAlreadyApart) stagePair(pairs, node, partner, false);
      stagePair(pairs, record.absorbed, partner, true);
    }
    stagePair(pairs, node, record.absorbed, true);
    applyPairs(pairs);
    graph.nodes.push(record.absorbed);
    node.aliases = node.aliases.filter(alias => !record.addedAliases.includes(alias));
    if (node.userAliases) {
      node.userAliases = node.userAliases.filter(alias => !record.inheritedNames.has(alias));
      if (!node.userAliases.length) delete node.userAliases;
    }
    for (const { edge, roles, dropped } of record.moves) {
      if (dropped || !graph.edges.includes(edge)) continue;
      edge.endpoints = edge.claim.endpoints = edge.endpoints.map(endpoint =>
        endpoint.nodeId === node.id && roles.has(endpoint.role) ? { ...endpoint, nodeId: otherNodeId } : endpoint);
    }
    records.delete(otherNodeId);
    node.userMerges = node.userMerges.filter(item => item.nodeId !== otherNodeId);
    if (!node.userMerges.length) delete node.userMerges;
    return;
  }
  if (!peer) throw commandError("not_found", "World name not found.");
  switch (action) {
    case "keep_apart":
      if (separated(node, peer.id)) throw notOffered();
      stagePair(pairs, node, peer, true);
      applyPairs(pairs);
      break;
    case "clear_keep_apart":
      if (!separated(node, peer.id)) throw notOffered();
      stagePair(pairs, node, peer, false);
      applyPairs(pairs);
      for (const [from, to] of [[node, peer], [peer, node]] as const) {
        for (const record of undo.get(from)?.values() ?? []) record.inheritedApart.delete(to.id);
      }
      break;
    case "merge": {
      const reason = identityRule(node, peer);
      if (reason) throw commandError("identity_rule", "These listings have distinct identities.", { reason });
      if (separated(node, peer.id)) throw notOffered();
      const moves = graph.edges.flatMap(edge => {
        const roles = new Set(edge.endpoints.filter(endpoint => endpoint.nodeId === peer.id).map(endpoint => endpoint.role));
        const collapsed = edge.relation !== "REPORTS" && edge.endpoints.every(endpoint => endpoint.nodeId === node.id || endpoint.nodeId === peer.id);
        return roles.size ? [{ edge, roles, dropped: collapsed }] : [];
      });
      if (moves.length > 500) throw notOffered();
      const spellings = new Set([node.name, ...node.aliases].map(name => name.normalize("NFKC").toLowerCase()));
      const addedAliases = [peer.name, ...peer.aliases].filter(name => {
        const key = name.normalize("NFKC").toLowerCase();
        if (spellings.has(key)) return false;
        spellings.add(key);
        return true;
      });
      const inheritedNames = new Set((peer.userAliases ?? []).filter(name => !node.userAliases?.includes(name)));
      const userAliases = [...node.userAliases ?? [], ...inheritedNames].sort();
      if (bytes(JSON.stringify(userAliases)) > 4096) throw notOffered();
      const inheritedApart = new Map<string, boolean>();
      for (const entry of peer.keepApart ?? []) {
        const partner = graph.nodes.find(item => item.id === entry.nodeId);
        if (!partner) continue;
        inheritedApart.set(partner.id, separated(node, partner.id));
        stagePair(pairs, peer, partner, false);
        stagePair(pairs, node, partner, true);
      }
      const joined = { absorbed: peer, moves, atMs, addedAliases, inheritedNames, inheritedApart };
      const retained = [...records.values(), joined].slice(-20);
      const snapshot = (m: Merge) => ({ atMs: m.atMs, node: m.absorbed, claimIds: m.moves.map(move => move.edge.claim.id) });
      while (retained.length && bytes(JSON.stringify(retained.map(snapshot))) > 4096) retained.shift();
      if (!retained.length) throw notOffered();
      applyPairs(pairs);
      if (userAliases.length) node.userAliases = userAliases;
      for (const { edge, dropped } of moves) {
        if (dropped) graph.edges = graph.edges.filter(item => item !== edge);
        else edge.endpoints = edge.claim.endpoints = edge.endpoints.map(endpoint =>
          endpoint.nodeId === peer.id ? { ...endpoint, nodeId: node.id } : endpoint);
      }
      graph.nodes = graph.nodes.filter(item => item !== peer);
      node.aliases = [...node.aliases, ...addedAliases].sort();
      undo.set(node, new Map(retained.map(record => [record.absorbed.id, record])));
      node.userMerges = retained.map(record => ({ nodeId: record.absorbed.id, name: record.absorbed.name, atMs: record.atMs }));
      break;
    }
    default: throw malformed();
  }
}
