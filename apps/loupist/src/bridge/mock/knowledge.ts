import type { JournalListRequest, JournalCreateRequest, JournalUpdateRequest, JournalArchiveRequest, JournalInput } from "../../contracts/knowledge";
import type { Principle, PrincipleListRequest, PrincipleCreateRequest, PrincipleUpdateRequest, PrincipleArchiveRequest } from "../../contracts/knowledge";
import type {
  GrowthEvent,
  GrowthEventsQuery,
  GrowthEventsPage,
  BindingRole,
  ClaimStatus,
  ClaimCorrectRequest,
  EntityCorrectRequest,
  JournalRecord,
  JournalSourceRead,
  GraphClaim,
  GraphEdge,
  GraphJobView,
  GraphNode,
  GraphProcessingSettings,
  GraphProcessingView,
  RecommendedWorldModel,
  KeepAwakeStatus,
  KnowledgeCatalog,
  KnowledgeCatalogRequest,
  KnowledgeJournalReadRequest,
  KnowledgeJournalSourceReadRequest,
  KnowledgeLensReadRequest,
  KnowledgeResearchSearchRequest,
  KnowledgeSourceReadRequest,
  KnowledgeSourceRetainRequest,
  ResearchRecord,
  RetainedSource,
  SourceDetail,
  SourcesRetried,
  TimePoint,
  WorldGraphQuery,
  WorldGraphView,
  WorldEvidence,
  WorldStorageHealth,
  WorldStorageHealthRequest,
  WorldCheckpoint,
  WorldCheckpoints,
  WorldRereadSourcesRequest,
  WorldRestorePreview,
  WorldRestoreRequest,
} from "../../contracts/knowledge";
import type { ModelCatalog } from "../../contracts/model";
import type { LearnedDigest, LensKind, LensLogEntryView, LensSearchHit, PageSummary, PageView, SectionView } from "../../contracts/lens";
import { clone, makeId, shortPause, type MockBridgeState } from "./state";
import { commandError, worldRestoreBusy, worldRestoreUnavailable } from "./commandError";
import { correctClaim, correctEntity } from "./worldCorrections";

const WORLD_GRAPH_BYTE_LIMIT = 262_144;
const WORLD_GRAPH_SERVER_CAP = 100;
const sorted = (values: readonly string[] | undefined) =>
  [...(values ?? [])].sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
  );

/** Cursor is excluded so a later page of the same filters stays comparable. */
const worldQueryKey = (request: WorldGraphQuery) =>
  JSON.stringify(
    {
      loupistId: request.loupistId,
      recordId: request.recordId,
      revisionId: request.revisionId,
      asOf: request.asOf,
      search: request.search.trim(),
      centerNodeId: request.centerNodeId ?? null,
      centerClaimId: request.centerClaimId ?? null,
      kinds: sorted(request.kinds),
      relations: sorted(request.relations),
      bindingRoles: sorted(request.bindingRoles),
      statuses: sorted(request.statuses),
      publicationTimes: sorted(request.publicationTimes),
    },
  );


const SEEDED = new Set(["loupist-quality", "loupist-value", "loupist-cycle"]);
const WORLD = "world-protocols";
const LENS = "lens-compare-accounts";
const SOURCE = "source-pack";
const OWNED = "rev-owned-1";
const SOURCE_REVISION = "rev-source-1";
const LENS_REVISION = "rev-lens-1";
const ORDER = [
  "node-tcp",
  "node-http",
  "node-tls",
  "node-udp",
  "node-quic",
  "node-raft",
  "node-paxos",
  "node-clock",
  "node-byzantine",
  "node-treaty",
];

type GraphBody = {
  nodes: GraphNode[];
  edges: GraphEdge[];
  indexingState: WorldGraphView["indexingState"];
  originLabel?: string;
  revisionDigest: string;
};

type LogRow = { recordId: string; entry: LensLogEntryView; before?: SectionView; after?: SectionView };

type Store = {
  beforeCorrection?: Map<string, GraphBody>;
  worldStorage?: WorldEvidence;
  worldRestore?: {
    seq: number;
    revisionId: string;
    checkpoints: Array<{ metadata: WorldCheckpoint; body: GraphBody }>;
    rereadSources?: Set<string>;
  };
  memoryControls?: import("../../contracts/knowledge").MemoryControls;
  learnMethods?: boolean;
  seeded: boolean;
  principles: Principle[];
  owned: GraphBody;
  sources: SourceDetail[];
  acquisitions: Record<string, RetainedSource>;
  lenses: PageView[];
  log: LogRow[];
  settings: GraphProcessingSettings;
  jobs: GraphJobView[];
  growth: GrowthEvent[];
  research: ResearchRecord[];
  journals: JournalRecord[];
};

const node = (
  id: string,
  name: string,
  description: string,
  kind: string,
): GraphNode => ({
  id,
  name,
  aliases: id === "node-byzantine" ? ["BFT"] : [],
  description,
  kind,
  sourceRole: id === "node-treaty" ? "entity" : "concept",
  properties: {},
});

const claim = (
  id: string,
  proposition: string,
  relation: string,
  endpointIds: string[],
  extras: {
    attribution?: string;
    qualifiers?: GraphClaim["qualifiers"];
    spanId?: string;
    role?: BindingRole;
    status?: ClaimStatus;
    publicationTime?: TimePoint;
    effectiveTime?: TimePoint;
  } = {},
): GraphClaim => {
  const endpoints = endpointIds.map((nodeId, index) => ({
    nodeId,
    role:
      endpointIds.length === 1 ? "subject" : index === 0 ? "source" : "target",
  }));
  const evidence =
    extras.spanId || extras.role
      ? [
          {
            spanId: extras.spanId ?? "",
            role: extras.role ?? "supports",
            attribution: extras.attribution ?? "Retained account",
          },
        ]
      : [];
  return {
    id,
    proposition,
    attribution: extras.attribution ?? "Retained account",
    relation,
    endpoints,
    qualifiers: extras.qualifiers ?? [],
    evidence,
    status: extras.status ?? "active",
    publicationTime: extras.publicationTime ?? null,
    effectiveTime: extras.effectiveTime ?? null,
    recordedAtMs: null,
    validAt: null,
    invalidAt: null,
    expiredAt: null,
  };
};

const edge = (id: string, body: GraphClaim): GraphEdge => ({
  id,
  relation: body.relation,
  endpoints: body.endpoints,
  status: body.status,
  claim: body,
});

const ownedGraph = (): GraphBody => {
  const nodes = [
    node("node-tcp", "TCP", "Orders bytes on a connection.", "technology:Protocol"),
    node("node-http", "HTTP", "Application protocol for requests.", "technology:Protocol"),
    node("node-tls", "TLS", "Protects a byte stream in transit.", "technology:Protocol"),
    node("node-udp", "UDP", "Exposes datagrams without retransmission.", "technology:Protocol"),
    node("node-quic", "QUIC", "Carries streams over datagrams.", "technology:Protocol"),
    node("node-raft", "Raft", "Elects a leader to replicate a log.", "technology:Algorithm"),
    node("node-paxos", "Paxos", "Agrees on a single value.", "technology:Algorithm"),
    node("node-clock", "Clock synchronization", "Offsets were discussed without a publication date.", "technology:Problem"),
    node("node-byzantine", "Byzantine agreement", "Agreement among members that may fail.", "technology:Problem"),
    node("node-treaty", "Antarctic mineral treaty", "A geopolitical instrument, not a market ticker.", "geopolitics:Treaty"),
  ];
  const claims = [
    claim("claim-http-tcp", "HTTP depends on TCP for ordered delivery.", "depends_on", ["node-http", "node-tcp"], {
      attribution: "RFC 9110 excerpt",
      qualifiers: [{ key: "condition", value: "reliable byte stream" }],
      spanId: "span-status-codes",
      publicationTime: { precision: "date", value: "2022-06-01" },
    }),
    claim("claim-tls-http", "TLS restricts how HTTP bytes are exposed.", "restricts", ["node-tls", "node-http"], {
      status: "disputed",
      publicationTime: { precision: "date", value: "2018-08-01" },
    }),
    claim("claim-quic-udp", "QUIC depends on UDP.", "depends_on", ["node-quic", "node-udp"], {
      publicationTime: { precision: "date", value: "2021-05-01" },
    }),
    claim("claim-raft-paxos", "Raft was influenced by Paxos.", "influenced_by", ["node-raft", "node-paxos"], {
      role: "analysis",
      publicationTime: { precision: "unknown" },
    }),
    claim("claim-byzantine-raft", "Byzantine agreement restricts what Raft assumes.", "restricts", ["node-byzantine", "node-raft"], {
      qualifiers: [{ key: "fault", value: "arbitrary member behavior" }],
      publicationTime: { precision: "date", value: "1999-01-01" },
    }),
    claim("claim-clock", "Clock offsets were not dated.", "described_by", ["node-clock"], {
      publicationTime: { precision: "unknown" },
    }),
    claim("claim-treaty", "The treaty text is the retained account.", "occurs_in", ["node-treaty"], {
      qualifiers: [{ key: "geography", value: "Antarctica" }],
      publicationTime: { precision: "date", value: "1991-10-04" },
    }),
  ];
  return {
    nodes,
    edges: claims.map((item) => edge(`edge-${item.id}`, item)),
    indexingState: "snapshot_only",
    originLabel: "Working copy",
    revisionDigest: "digest-owned",
  };
};


const sources = (): SourceDetail[] => [
  {
    sourceId: "source-rfc-9110",
    recordId: SOURCE,
    revisionId: SOURCE_REVISION,
    title: "RFC 9110 HTTP semantics",
    sourceClass: "publisher_document",
    originLabel: "IETF RFC 9110",
    coverage: "included_excerpt",
    material: "extracted_text",
    verification: "verified_bytes",
    acquiredAt: { precision: "instant", value: "2026-10-15T12:00:00.000Z" },
    relatedClaims: [],
    spans: [
      {
        spanId: "span-status-codes",
        selector: "utf8_line_range:1-4",
        contextNote: "Excerpt of section 15, not the full RFC",
        mediaType: "text/plain",
        text: "The status-code element is a three-digit integer code.",
      },
    ],
    processing: null,
    derivation: null,
    selectedSpanId: null,
    publicationTime: null,
  },
  {
    sourceId: "source-tool-note",
    recordId: "source-tool-note",
    revisionId: SOURCE_REVISION,
    title: "Tool excerpt of a status line",
    sourceClass: "tool_result",
    originLabel: "Normalized tool text",
    coverage: "upstream_truncated",
    material: "derived",
    verification: "declared_digest",
    acquiredAt: { precision: "instant", value: "2026-10-12T12:00:00.000Z" },
    derivation: "Derived from a tool response, not a publisher original.",
    relatedClaims: [],
    spans: [
      {
        spanId: "span-tool-line",
        selector: "utf8_line_range:1-1",
        contextNote: "Single truncated line",
        mediaType: "text/plain",
        text: "HTTP/1.1 200",
      },
    ],
    processing: null,
    selectedSpanId: null,
    publicationTime: null,
  },
];

const AT = Date.parse("2026-10-17T15:00:00.000Z");
const MOCK_FILED_MESSAGE = "mock-filed-answer";

const section = (key: string, heading: string, markdown: string, extra: Partial<SectionView> = {}): SectionView => ({
  key, heading, markdown, digest: `digest-${key}`, basis: { refs: [] }, chip: "none", origin: "loupist",
  contested: false, contestedClaimIds: [], updatedAtMs: AT, ...extra,
});

const pageOf = (recordId: string, kind: LensKind, title: string, summary: string, sections: SectionView[], extra: Partial<PageView> = {}): PageView => ({
  recordId, revisionId: `rev-${recordId}-1`, revisionDigest: `digest-${recordId}-1`, kind, title,
  archived: false, paused: false, learned: false, createdAtMs: AT, updatedAtMs: AT,
  body: kind === "idea"
    ? { kind, summary, sections, idea: { status: "open", registeredAtMs: AT, statusAtMs: AT } }
    : { kind: kind as "perspective" | "method" | "subject", summary, sections },
  suggestedSections: [], anchors: [], links: [], backlinks: [], history: [], ...extra,
});

const lensView = (): PageView => pageOf(LENS, "method", "Compare independent accounts", "Read several accounts before preferring one explanation.", [
  section("use-when", "When to use it", "Questions with more than one published account."),
  section("steps", "Steps", "List agreements, disagreements, and missing dates."),
  section("checks", "Checks", "Prefer the account that states its scope."),
  section("limits", "Limits", "This method does not decide which account is true."),
], { revisionId: LENS_REVISION, revisionDigest: "digest-lens-1", suggestedSections: ["use-when", "steps", "checks", "limits"] });

const perspectiveView = (): PageView => pageOf("lens-perspective", "perspective", "Evidence-led perspective", "Treat explanations as claims to examine, with clear sources and conditions.", [
  section("beliefs", "Beliefs", "Separate observation, inference, and uncertainty."),
  section("priorities", "Priorities", "Update the view when stronger counterevidence appears."),
], { suggestedSections: ["beliefs", "priorities", "avoid"] });

const subjectView = (): PageView => pageOf("lens-subject-tcp", "subject", "TCP", "Where TCP sits in the web stack and where it is being replaced.", [
  section("overview", "Overview", "TCP carries most web traffic. HTTP/1.1 and HTTP/2 depend on it; HTTP/3 does not.", {
    chip: "source", basis: { refs: [{ kind: "claim", claimId: "claim-http-tcp" }, { kind: "span", recordId: SOURCE, revisionDigest: "digest-source-rfc-9110", spanId: "span-status-codes" }] },
  }),
  section("facts", "Facts you told me", "You run TCP-heavy services and care about head-of-line blocking.", {
    chip: "said", origin: "user", basis: { refs: [{ kind: "said", messageId: "mock-user-message" }] },
  }),
  section("views", "Where it is heading", "UDP-based transports will likely take over latency-sensitive traffic first.", {
    chip: "view", basis: { refs: [{ kind: "page", recordId: "lens-idea-quic" }], uncertainty: "Based on one analyst report and adoption trends; no measurement of your own traffic." },
  }),
  section("risks", "Risks", "Middleboxes still drop unfamiliar transports, so migration is uneven.", {
    chip: "source", contested: true, contestedClaimIds: ["claim-quic-blocked"], basis: { refs: [{ kind: "claim", claimId: "claim-quic-blocked" }] },
  }),
], { anchors: [{ role: "subject", nodeId: "node-tcp", name: "TCP" }, { role: "mention", nodeId: "node-quic", name: "QUIC" }], suggestedSections: ["overview", "facts", "value-chain", "drivers", "risks", "views", "open-questions"], learned: true });

const ideaView = (): PageView => pageOf("lens-idea-quic", "idea", "QUIC could displace TCP for mobile traffic", "A connection the Loupist has not verified: handshake savings matter most on lossy mobile links.", [
  section("claim", "Claim", "QUIC saves a round trip, so mobile pages load faster where loss is high.", {
    chip: "source", basis: { refs: [{ kind: "claim", claimId: "claim-http-tcp" }] },
  }),
], { anchors: [{ role: "subject", nodeId: "node-quic", name: "QUIC" }], suggestedSections: ["claim", "mechanism", "evidence-for", "evidence-against", "would-break", "checks"], learned: true });

const seedLog = (): LogRow[] => [
  { recordId: "lens-subject-tcp", entry: { opId: "op-seed-1", op: "put", outcome: "added", key: "overview", origin: "turn", chatId: "mock-chat-1", messageId: MOCK_FILED_MESSAGE, createdAtMs: AT } },
  { recordId: "lens-subject-tcp", entry: { opId: "op-seed-2", op: "put", outcome: "added", key: "risks", origin: "turn", chatId: "mock-chat-1", messageId: MOCK_FILED_MESSAGE, createdAtMs: AT + 1 } },
  { recordId: "lens-idea-quic", entry: { opId: "op-seed-3", op: "put", outcome: "added", key: "claim", origin: "turn", chatId: "mock-chat-1", messageId: MOCK_FILED_MESSAGE, createdAtMs: AT + 2 } },
];

const buildStore = (loupistId: string): Store => ({
  seeded: true,
  principles: [],
  owned: ownedGraph(),
  sources: sources(),
  acquisitions: {},
  growth: [],
  lenses: [lensView(), perspectiveView(), subjectView(), ideaView()],
  log: seedLog(),
  settings: defaultSettings(),
  jobs: [],
  journals: [seedJournal(loupistId)],
  research: [
    {
      id: "research-http",
      title: "HTTP depends on TCP",
      recordedAt: "2026-09-02T00:00:00Z",
      journal: {
        sectionId: "journal-http",
        conclusion: "Treat the dependency as a reported protocol fact, not a valuation.",
        uncertainty: "The excerpt does not cover every extension.",
      },
      inputs: [
        {
          kind: "world_claim",
          loupistId,
          recordId: WORLD,
          revisionId: OWNED,
          objectId: "claim-http-tcp",
          label: "HTTP depends on TCP",
        },
        {
          kind: "source",
          loupistId,
          recordId: SOURCE,
          revisionId: SOURCE_REVISION,
          objectId: "source-rfc-9110",
          spanId: "span-status-codes",
          label: "RFC 9110 HTTP semantics",
        },
      ],
    },
  ],
});

const emptyStore = (): Store => ({
  seeded: false,
  principles: [],
  owned: { nodes: [], edges: [], indexingState: "snapshot_only", revisionDigest: "none" },
  sources: [],
  acquisitions: {},
  growth: [],
  lenses: [perspectiveView()],
  log: [],
  settings: defaultSettings(),
  jobs: [],
  research: [],
  journals: [],
});

const ensure = (state: MockBridgeState, loupistId: string) => {
  const existing = state.knowledgeStores[loupistId] as Store | undefined;
  if (existing) return existing;
  const created = SEEDED.has(loupistId) ? buildStore(loupistId) : emptyStore();
  if (created.seeded) {
    const atMs = Date.parse("2026-10-17T15:00:00.000Z");
    for (const node of created.owned.nodes) created.growth.push(growthEvent(loupistId, WORLD, "entity_added", node.name, { atMs, subjectId: node.id, actor: "processing" }));
    for (const edge of created.owned.edges) created.growth.push(growthEvent(loupistId, WORLD, "claim_added", edge.claim.proposition, { atMs, subjectId: edge.claim.id, actor: "processing" }));
    for (const lens of created.lenses) created.growth.push(growthEvent(loupistId, lens.recordId, "lens_created", lens.title, { atMs, afterSummary: growthLine(lens.body.kind === "principle" ? lens.body.statement : lens.body.summary || lens.title) }));
    for (const source of created.sources) created.growth.push(growthEvent(loupistId, source.recordId, "source_retained", source.title, { atMs }));
  }
  if (loupistId === "loupist-quality") {
    for (const statement of ["Check operating cash flow before trusting reported profit.", "Treat one customer above 40% of revenue as a concentration risk to investigate."]) {
      const principle: Principle = { recordId: makeId("rec"), revisionId: makeId("rev"), loupistId, statement, origin: "settings", createdAtMs: Date.parse("2026-09-30T00:00:00Z"), updatedAtMs: Date.parse("2026-09-30T00:00:00Z"), archived: false };
      created.principles.push(principle);
      created.lenses.push(principleLens(principle));
      created.growth.push({...growthEvent(loupistId,principle.recordId,"lens_created",statement,{atMs:principle.createdAtMs,actor:"user"}),origin:"settings"});
    }
  }
  state.knowledgeStores[loupistId] = created;
  return created;
};

const encodeCursor = (body: {
  loupistId: string;
  recordId: string;
  revisionId: string;
  queryKey: string;
  offset: number;
}) => `kg1.${btoa(JSON.stringify(body))}`;

const decodeCursor = (cursor: string) => {
  if (!cursor.startsWith("kg1.")) return null;
  try {
    const parsed = JSON.parse(atob(cursor.slice(4))) as {
      loupistId?: string;
      recordId?: string;
      revisionId?: string;
      queryKey?: string;
      offset?: number;
    };
    if (
      !parsed.loupistId ||
      !parsed.recordId ||
      !parsed.revisionId ||
      !parsed.queryKey ||
      typeof parsed.offset !== "number"
    ) {
      return null;
    }
    return parsed as Required<typeof parsed>;
  } catch {
    return null;
  }
};

const publicationValue = (edge: GraphEdge) => edge.claim.publicationTime?.value ?? "undated";

const filterGraph = (graph: GraphBody, request: WorldGraphQuery) => {
  const search = (request.search ?? "").trim().toLowerCase();
  const kinds = request.kinds ?? [];
  const relations = request.relations ?? [];
  const roles = request.bindingRoles ?? [];
  const statuses = request.statuses ?? [];
  const publicationTimes = request.publicationTimes ?? [];
  const eligibleNodes = graph.nodes.filter((node) => !kinds.length || kinds.includes(node.kind));
  const nodesById = new Map(eligibleNodes.map((node) => [node.id, node]));
  const searchNodes = new Set(eligibleNodes.filter((node) => !search || [node.name, node.kind, node.description, ...node.aliases, ...node.userAliases ?? []]
    .some((value) => value.toLowerCase().includes(search))).map((node) => node.id));
  const edges = graph.edges.filter((edge) => (!relations.length || relations.includes(edge.relation))
    && (!roles.length || edge.claim.evidence.some((binding) => roles.includes(binding.role)))
    && (!statuses.length || statuses.includes(edge.status))
    && (!publicationTimes.length || publicationTimes.includes(publicationValue(edge)))
    && edge.endpoints.every((endpoint) => nodesById.has(endpoint.nodeId))
    && (!search || edge.endpoints.some((endpoint) => searchNodes.has(endpoint.nodeId))
      || [edge.claim.proposition, edge.claim.attribution, edge.relation, ...edge.claim.qualifiers.map((qualifier) => qualifier.value)]
        .some((value) => value.toLowerCase().includes(search))));
  const visible = new Set(relations.length || roles.length || statuses.length || publicationTimes.length ? [] : searchNodes);
  for (const edge of edges) for (const endpoint of edge.endpoints) visible.add(endpoint.nodeId);
  return { nodes: eligibleNodes.filter((node) => visible.has(node.id)), edges };
};

const project = (graph: GraphBody, request: WorldGraphQuery) => {
  if (request.centerClaimId) {
    if (request.centerNodeId) throw new Error("Choose one World focus target.");
    const target = graph.edges.find((edge) => edge.claim.id === request.centerClaimId);
    if (!target) throw new Error("World claim not found.");
    const ids = new Set(target.endpoints.map((endpoint) => endpoint.nodeId));
    return { nodes: graph.nodes.filter((node) => ids.has(node.id)), edges: [target] };
  }
  let { nodes, edges } = filterGraph(graph, request);
  const anchors = new Set(request.centerNodeId ? [request.centerNodeId] : []);
  if (anchors.size) {
    const center = graph.nodes.find((node) => node.id === request.centerNodeId);
    if (!center) throw new Error("World entity not found.");
    if (!nodes.some((node) => node.id === center.id)) nodes.push(center);
    const keep = new Set(anchors);
    edges = edges.filter((edge) => edge.endpoints.some((endpoint) => anchors.has(endpoint.nodeId)));
    for (const item of edges) item.endpoints.forEach((endpoint) => keep.add(endpoint.nodeId));
    nodes = nodes.filter((item) => keep.has(item.id));
  }
  const visible = new Set(nodes.map((item) => item.id));
  edges = edges.filter((item) =>
    item.endpoints.every((endpoint) => visible.has(endpoint.nodeId)),
  );
  nodes.sort((left, right) => Number(anchors.has(right.id)) - Number(anchors.has(left.id)) || ORDER.indexOf(left.id) - ORDER.indexOf(right.id));
  return { nodes, edges };
};

const blank = (
  request: WorldGraphQuery,
  graph: GraphBody,
): WorldGraphView => ({
  recordId: request.recordId,
  revisionId: request.revisionId,
  revisionDigest: graph.revisionDigest,
  nodes: [],
  edges: [],
  coverage: "sealed_snapshot",
  indexingState: graph.indexingState,
  truncated: false,
  originLabel: graph.originLabel ?? "",
  appliedCursor: null,
  nextCursor: null,
  sourceTargets: {},
  scan: { strategy: "scan", nodesScanned: 0, claimsScanned: 0 },
});

export const knowledgeCatalog = async (
  state: MockBridgeState,
  request: KnowledgeCatalogRequest,
): Promise<KnowledgeCatalog> => {
  await shortPause(state);
  const store = ensure(state, request.loupistId);
  return {
    loupistId: request.loupistId,
    worlds: [{ recordId: WORLD, kind: "world", title: "World", revisionId: store.worldRestore?.revisionId ?? OWNED, revisionDigest: store.owned.revisionDigest,
      readOnly: false, indexingState: store.owned.indexingState, objects: [] }],
    lenses: store.lenses.map((lens) => ({ recordId: lens.recordId, kind: "lens" as const, title: lens.title, lensKind: lens.kind, archived: lens.archived,
      updatedAtMs: lens.updatedAtMs, summary: pageSummary(lens), learned: lens.learned || store.log.some((row) => row.recordId === lens.recordId),
      revisionId: lens.revisionId, revisionDigest: lens.revisionDigest, readOnly: false, indexingState: "snapshot_only",
      objects: [{ id: lens.recordId, title: lens.title }] })),
    sources: store.sources.map((source) => ({ recordId: source.recordId, kind: "source", title: source.title,
      revisionId: source.revisionId, revisionDigest: `digest-${source.sourceId}`,
      readOnly: false, indexingState: "snapshot_only", objects: [{ id: source.sourceId, title: source.title, summary: source.spans[0]?.text?.slice(0, 180), originLabel: source.originLabel, origin: source.origin, acquiredAt: source.acquiredAt ?? undefined, publicationTime: source.publicationTime ?? undefined, processing: source.processing ?? undefined }] })),
  };
};

const emptyChanges = (): import("../../contracts/knowledge").WorldChangesView => ({
  mode: "between",
  pair: null,
  from: null,
  to: null,
  endedByTo: [],
  newInTo: [],
  restated: [],
  notRestated: [],
  conflicts: [],
  window: null,
  pending: 0,
  failed: 0,
  changes: [],
  lens: [],
  firstRun: false,
  capped: false,
  next: null,
});

/** A local calendar day, as the host's as-of cutoff counts it. */
const localDay = (ms: number) => {
  const day = new Date(ms);
  return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
};
const MOCK_PAGE = "mock-page:";

/** A World as-of date: a calendar day no later than today. */
function checkAsOf(asOf: string | undefined) {
  if (asOf === undefined) return;
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(asOf)) throw commandError("invalid_request", "as_of must be a date in YYYY-MM-DD format");
  if (asOf > localDay(Date.now())) throw commandError("as_of_future", "as_of must be today or earlier");
}

export const knowledgeWorldChanges = async (
  state: MockBridgeState,
  request: import("../../contracts/knowledge").WorldChangesRequest,
): Promise<import("../../contracts/knowledge").WorldChangesView> => {
  checkAsOf(request.asOf);
  if (request.between && request.asOf) throw commandError("invalid", "asOf applies to a since read");
  if (request.between?.asset) return emptyChanges();
  const window = { since: request.since ?? null, until: null, axis: request.axis ?? "recorded" };
  const node = request.about?.flatMap(about => typeof about === "object" && about.node ? [about.node] : [])[0];
  if (!node || request.axis !== "published") return { ...emptyChanges(), mode: "since", window };
  // One entity's feed on the published axis: the Map fixture's relationships, in publication order.
  const map = await knowledgeMap(state, { loupistId: request.loupistId, ...(request.asOf ? { asOf: request.asOf } : {}) });
  const label = (id: string) => map.nodes.find(item => item.id === id)?.label ?? id;
  const kinds = request.kinds ?? [];
  const rows = map.edges
    .filter(item => item.kind === "claim" && (item.source === node || item.target === node) && item.firstSeenAtMs !== undefined && (!kinds.length || kinds.includes("added")))
    .sort((left, right) => left.firstSeenAtMs! - right.firstSeenAtMs! || left.id.localeCompare(right.id))
    .map(item => ({
      kind: "added", claimId: item.id, proposition: `${label(item.source)} ${item.relation?.replace(/_/gu, " ") ?? ""} ${label(item.target)}`,
      relation: item.relation ?? "", validAt: null, invalidAt: null, status: item.status ?? "active",
      source: { title: "", publicationTime: localDay(item.firstSeenAtMs!), readArgs: null },
    }));
  const offset = request.since?.startsWith(MOCK_PAGE) ? Number(request.since.slice(MOCK_PAGE.length)) : 0;
  const limit = request.limit ?? 50;
  const page = rows.slice(offset, offset + limit);
  return { ...emptyChanges(), mode: "since", window, changes: page, next: offset + limit < rows.length ? `${MOCK_PAGE}${offset + limit}` : null };
};

export const knowledgeWorldClaimHistory = async (
  _request: import("../../contracts/knowledge").ClaimHistoryRequest,
): Promise<import("../../contracts/knowledge").ClaimHistory> => ({
  created: null,
  supported: [],
  ended: null,
  endings: [],
  endedClaims: [],
  endedByClaimId: null,
});

export const knowledgeWorldQuery = async (
  state: MockBridgeState,
  request: WorldGraphQuery,
): Promise<WorldGraphView> => {
  await shortPause(state);
  const store = ensure(state, request.loupistId);
  if (request.recordId !== WORLD) throw new Error("World not found.");
  const revisionId = store.worldRestore?.revisionId ?? OWNED;
  if (request.cursor && request.revisionId !== revisionId) throw new Error("World revision not found.");
  checkAsOf(request.asOf);
  const { graph, report } = graphAsOf(store, store.owned, request.asOf);
  request = { ...request, revisionId };
  const queryKey = worldQueryKey(request);
  let offset = 0;
  if (request.cursor) {
    const decoded = decodeCursor(request.cursor);
    const matches =
      decoded &&
      decoded.loupistId === request.loupistId &&
      decoded.recordId === request.recordId &&
      decoded.revisionId === request.revisionId &&
      decoded.queryKey === queryKey;
    if (!matches) return blank(request, graph);
    offset = decoded.offset;
  }
  const projected = project(graph, request);
  const requiredEndpoints = request.centerClaimId ? projected.edges.find((edge) => edge.claim.id === request.centerClaimId)?.endpoints.length ?? 0 : 0;
  const limit = Math.min(WORLD_GRAPH_SERVER_CAP, Math.max(1, requiredEndpoints, request.nodeLimit));
  const pageNodes = projected.nodes.slice(offset, offset + limit);
  const ids = new Set(pageNodes.map((item) => item.id));
  const pageEdges = projected.edges.filter((item) =>
    item.endpoints.every((endpoint) => ids.has(endpoint.nodeId)),
  );
  const nextOffset = offset + pageNodes.length;
  return clone({
    recordId: request.recordId,
    revisionId: request.revisionId,
    revisionDigest: graph.revisionDigest,
    nodes: pageNodes,
    edges: pageEdges,
    sourceTargets: Object.fromEntries(pageEdges.flatMap((edge) => edge.claim.evidence.flatMap((binding) => {
      const source = store.sources.find((item) => item.spans.some((span) => span.spanId === binding.spanId));
      return source ? [[binding.spanId, { recordId: source.recordId, revisionId: source.revisionId, sourceId: source.sourceId, spanId: binding.spanId, worldRecordId: request.recordId, worldRevisionId: request.revisionId }]] : [];
    }))),
    nextCursor:
      nextOffset < projected.nodes.length
        ? encodeCursor({
            loupistId: request.loupistId,
            recordId: request.recordId,
            revisionId: request.revisionId,
            queryKey,
            offset: nextOffset,
          })
        : null,
    coverage: "sealed_snapshot",
    indexingState: graph.indexingState,
    truncated: nextOffset < projected.nodes.length || request.byteLimit < WORLD_GRAPH_BYTE_LIMIT,
    originLabel: graph.originLabel ?? "",
    appliedCursor: request.cursor ?? null,
    scan: { strategy: "scan", nodesScanned: projected.nodes.length, claimsScanned: projected.edges.length },
    ...(report ? { asOfReport: report } : {}),
  });
};

/**
 * The mock's prefix World: relationships published by `asOf` and the names they connect.
 * An undated relationship counts as later, as under a chat cutoff.
 */
function graphAsOf(store: Store, graph: GraphBody, asOf: string | undefined) {
  if (!asOf) return { graph, report: undefined };
  const nextDay = [...(store.beforeCorrection?.keys() ?? [])].sort().find(day => day > asOf);
  if (nextDay) graph = store.beforeCorrection!.get(nextDay)!;
  const published = (item: GraphEdge) => item.claim.publicationTime?.precision === "date" && !!item.claim.publicationTime.value && item.claim.publicationTime.value <= asOf;
  const edges = graph.edges.filter(published);
  const later = graph.edges.filter(item => !published(item));
  const named = new Set(edges.flatMap(item => item.endpoints.map(endpoint => endpoint.nodeId)));
  const sources = new Set(later.flatMap(item => item.claim.evidence.flatMap(binding => store.sources.filter(source => source.spans.some(span => span.spanId === binding.spanId)).map(source => source.recordId))));
  return { graph: { ...graph, edges, nodes: graph.nodes.filter(node => named.has(node.id)) }, report: { facts: later.length, sources: sources.size } };
}

export const knowledgeSourceRead = async (
  state: MockBridgeState,
  request: KnowledgeSourceReadRequest,
): Promise<SourceDetail> => {
  await shortPause(state);
  const store = ensure(state, request.loupistId);
  const found = store.sources.find((item) => {
    if (item.recordId !== request.recordId || item.revisionId !== request.revisionId) return false;
    if (request.sourceId && item.sourceId !== request.sourceId) return false;
    if (request.spanId) return item.spans.some((span) => span.spanId === request.spanId);
    return !request.sourceId || item.sourceId === request.sourceId;
  });
  if (!found) throw new Error("Source revision not found.");
  return clone({
    ...found,
    origin: found.origin,
    relatedClaims: store.owned.edges
      .filter((edge) => edge.claim.evidence.some((evidence) => found.spans.some((span) => span.spanId === evidence.spanId)))
      .map(({ claim }) => ({
        worldRecordId: WORLD, worldRevisionId: OWNED, claimId: claim.id, proposition: claim.proposition, relation: claim.relation,
        isRelationship: new Set(claim.endpoints.map((endpoint) => endpoint.nodeId)).size > 1,
      })),
    selectedSpanId:
      request.spanId && found.spans.some((span) => span.spanId === request.spanId)
        ? request.spanId
        : found.spans[0]?.spanId,
  });
};

const pageSummary = (page: PageView) => page.body.kind === "principle" ? page.body.statement : page.body.summary;
const pageSections = (page: PageView): SectionView[] => page.body.kind === "principle" ? [] : page.body.sections;
const pageText = (page: PageView) => `${page.title} ${pageSummary(page)} ${pageSections(page).map((item) => `${item.heading} ${item.markdown}`).join(" ")}`;

function lensLinkIds(page: PageView): Set<string> {
  const ids = new Set<string>();
  for (const item of pageSections(page)) for (const match of item.markdown.matchAll(/\]\(lens:([^)\s]+)\)/gu)) ids.add(match[1]!);
  for (const item of pageSections(page)) for (const ref of item.basis.refs) if (ref.kind === "page") ids.add(ref.recordId);
  return ids;
}

const linkView = (page: PageView) => ({ recordId: page.recordId, title: page.title, kind: page.kind });

function readPage(store: Store, page: PageView): PageView {
  const outgoing = lensLinkIds(page);
  const current = [...store.lenses].filter((lens) => !lens.archived).sort((a, b) => a.title.localeCompare(b.title));
  const history = store.log.filter((row) => row.recordId === page.recordId).map((row) => row.entry).sort((a, b) => b.createdAtMs - a.createdAtMs).slice(0, 20);
  return clone({
    ...page,
    links: current.filter((lens) => outgoing.has(lens.recordId)).map(linkView),
    backlinks: current.filter((lens) => lensLinkIds(lens).has(page.recordId)).map(linkView),
    history,
  });
}

export const knowledgeLensRead = async (state: MockBridgeState, request: KnowledgeLensReadRequest): Promise<PageView> => {
  await shortPause(state);
  const store = ensure(state, request.loupistId);
  const lens = store.lenses.find((item) => item.recordId === request.recordId);
  if (!lens) throw new Error("Lens page not found.");
  return readPage(store, lens);
};

export const knowledgeLensPagesForNode = async (state: MockBridgeState, request: { loupistId: string; nodeId: string; asOf?: string }): Promise<PageSummary[]> => {
  await shortPause(state);
  checkAsOf(request.asOf);
  const store = ensure(state, request.loupistId);
  // Under a date: a name the prefix World holds, and pages that existed by then.
  if (request.asOf && !graphAsOf(store, store.owned, request.asOf).graph.nodes.some(node => node.id === request.nodeId)) return [];
  return store.lenses
    .filter((lens) => !request.asOf || localDay(lens.createdAtMs) <= request.asOf)
    .filter((lens) => !lens.archived && lens.anchors.some((anchor) => anchor.nodeId === request.nodeId))
    .map((lens) => ({ recordId: lens.recordId, title: lens.title, kind: lens.kind, summary: pageSummary(lens) }));
};

export const knowledgeLensSearch = async (state: MockBridgeState, request: { loupistId: string; query: string; kinds?: LensKind[] }): Promise<LensSearchHit[]> => {
  await shortPause(state);
  const terms = request.query.normalize("NFKC").toLocaleLowerCase("en-US").match(/[\p{L}\p{N}]+/gu) ?? [];
  return ensure(state, request.loupistId).lenses
    .filter((lens) => !lens.archived && (!request.kinds?.length || request.kinds.includes(lens.kind)))
    .filter((lens) => {
      const text = pageText(lens).normalize("NFKC").toLocaleLowerCase("en-US");
      return terms.every((term) => text.includes(term));
    })
    .map((lens) => ({ recordId: lens.recordId, revisionId: lens.revisionId, kind: lens.kind, title: lens.title, summary: pageSummary(lens), snippet: pageSummary(lens).slice(0, 180) }));
};

export function mockFileSection(state: MockBridgeState, loupistId: string, recordId: string, next: { key: string; heading: string; markdown: string; chatId?: string; messageId?: string }): PageView {
  const store = ensure(state, loupistId);
  const page = store.lenses.find((item) => item.recordId === recordId);
  if (!page || page.body.kind === "principle") throw new Error("Lens page not found.");
  const now = Date.now();
  const before = page.body.sections.find((item) => item.key === next.key);
  const filed: SectionView = section(next.key, next.heading, next.markdown, { digest: makeId("digest"), updatedAtMs: now, basis: { refs: [] } });
  page.body.sections = before ? page.body.sections.map((item) => item.key === next.key ? filed : item) : [...page.body.sections, filed];
  page.updatedAtMs = now;
  page.revisionId = makeId("rev");
  store.log.push({ recordId, before, after: filed, entry: { opId: makeId("op"), op: "put", outcome: before ? "replaced" : "added", key: next.key, origin: "turn", chatId: next.chatId, messageId: next.messageId, createdAtMs: now } });
  return readPage(store, page);
}

export const memorySectionForget = async (state: MockBridgeState, request: { loupistId: string; recordId: string; key: string }): Promise<PageView> => {
  await shortPause(state);
  const store = ensure(state, request.loupistId);
  const page = store.lenses.find((item) => item.recordId === request.recordId);
  if (!page || page.body.kind === "principle") throw new Error("Lens page not found.");
  const before = page.body.sections.find((item) => item.key === request.key);
  if (!before) throw new Error("Section not found.");
  const now = Date.now();
  page.body.sections = page.body.sections.filter((item) => item.key !== request.key);
  page.updatedAtMs = now;
  store.log.push({ recordId: request.recordId, before, entry: { opId: makeId("op"), op: "retire", outcome: "retired", key: request.key, sectionHeading: before?.heading, origin: "user", createdAtMs: now } });
  return readPage(store, page);
};

export const memoryOpUndo = async (state: MockBridgeState, request: { loupistId: string; opId: string }): Promise<PageView> => {
  await shortPause(state);
  const store = ensure(state, request.loupistId);
  const row = store.log.find((item) => item.entry.opId === request.opId);
  const page = row && store.lenses.find((item) => item.recordId === row.recordId);
  if (!row || !page || page.body.kind === "principle") throw new Error("Nothing to undo.");
  const key = row.entry.key!;
  const later = store.log.some((item) => item.recordId === row.recordId && item.entry.key === key && item.entry.createdAtMs > row.entry.createdAtMs);
  if (later || store.log.some((item) => item.entry.undoesOpId === request.opId)) throw new Error("A later change touched this section; undo it first.");
  const now = Date.now();
  const restored = row.entry.outcome === "added" ? undefined : row.before;
  page.body.sections = restored
    ? page.body.sections.some((item) => item.key === key) ? page.body.sections.map((item) => item.key === key ? restored : item) : [...page.body.sections, restored]
    : page.body.sections.filter((item) => item.key !== key);
  page.updatedAtMs = now;
  store.log.push({ recordId: row.recordId, entry: { opId: makeId("op"), op: row.entry.outcome === "retired" ? "put" : "retire", outcome: row.entry.outcome === "retired" ? "added" : "retired", key, sectionHeading: row.entry.sectionHeading, origin: "user", createdAtMs: now, undoesOpId: request.opId } });
  return readPage(store, page);
};

const undoneMessages = new WeakMap<MockBridgeState, Map<string, { undone: number; kept: number }>>();

const undoKey = (owner: string, message: string) => JSON.stringify([owner, message]);

function undoRecords(state: MockBridgeState) {
  let records = undoneMessages.get(state);
  if (!records) { records = new Map(); undoneMessages.set(state, records); }
  return records;
}

/** A fixture loaded from disk carries the same receipt the runtime ledger would return. */
export function installMessageUndo(state: MockBridgeState, loupistId: string, messageId: string, undo: { undone: number; kept: number }) {
  undoRecords(state).set(undoKey(loupistId, messageId), { ...undo });
}

/** Counts stored with a message undo, the same record a loaded run returns. */
export function recordedMessageUndo(state: MockBridgeState, loupistId: string, messageId: string | null | undefined) {
  if (!messageId) return undefined;
  return undoneMessages.get(state)?.get(undoKey(loupistId, messageId));
}

export const memoryMessageUndo = async (state: MockBridgeState, request: { loupistId: string; messageId: string }): Promise<{ undone: number; kept: number }> => {
  await shortPause(state);
  return recordedMessageUndo(state, request.loupistId, request.messageId) ?? mockUndoMessages(state, request.loupistId, [request.messageId], true);
};

/**
 * Mirrors the host's undo of several messages as one transaction, newest message first: a
 * message already undone is skipped, and a section another message changed since is kept and
 * counted once. Ops of the messages in the set never count as a change since. Without `apply`
 * it only counts.
 */
export function mockUndoMessages(state: MockBridgeState, loupistId: string, messageIds: readonly string[], apply: boolean): { undone: number; kept: number } {
  const settled = undoRecords(state);
  const store = ensure(state, loupistId);
  const own = new Set(messageIds);
  const keptSections = new Set<string>();
  let undone = 0;
  for (const messageId of messageIds) {
    const key = undoKey(loupistId, messageId);
    if (settled.has(key)) continue;
    const rows = store.log.filter((row) => row.entry.messageId === messageId && !row.entry.undoesOpId);
    const groups = new Map<string, typeof rows>();
    for (const row of rows) {
      const key = `${row.recordId}\0${row.entry.key ?? row.entry.op}`;
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    let messageUndone = 0;
    let messageKept = 0;
    for (const [key, group] of groups) {
      const last = group[group.length - 1]!;
      const later = keptSections.has(key) || store.log.some((item) => item.recordId === last.recordId && item.entry.key === last.entry.key && item.entry.createdAtMs > last.entry.createdAtMs && !own.has(item.entry.messageId ?? ""));
      if (later) {
        if (!keptSections.has(key)) messageKept += 1;
        keptSections.add(key);
        continue;
      }
      messageUndone += 1;
      if (!apply) continue;
      const page = store.lenses.find((item) => item.recordId === last.recordId);
      if (!page || page.body.kind === "principle" || !last.entry.key) continue;
      const before = group[0]?.before;
      page.body.sections = before
        ? page.body.sections.some((item) => item.key === last.entry.key) ? page.body.sections.map((item) => item.key === last.entry.key ? before : item) : [...page.body.sections, before]
        : page.body.sections.filter((item) => item.key !== last.entry.key);
    }
    undone += messageUndone;
    if (apply) settled.set(key, { undone: messageUndone, kept: messageKept });
  }
  return { undone, kept: keptSections.size };
}

/** The newest op on each section of a page, for the learned mark the host computes on read. */
export function mockNewestSectionOps(state: MockBridgeState, loupistId: string, recordId: string): Map<string, { messageId?: string; createdAtMs: number }> {
  const newest = new Map<string, { messageId?: string; createdAtMs: number }>();
  for (const row of ensure(state, loupistId).log) {
    const key = row.entry.key;
    if (row.recordId !== recordId || !key) continue;
    const prior = newest.get(key);
    if (!prior || prior.createdAtMs <= row.entry.createdAtMs) newest.set(key, { messageId: row.entry.messageId ?? undefined, createdAtMs: row.entry.createdAtMs });
  }
  return newest;
}

export const memoryLearned = async (state: MockBridgeState, request: { loupistId: string; messageIds: string[] }): Promise<LearnedDigest[]> => {
  await shortPause(state);
  const store = ensure(state, request.loupistId);
  return request.messageIds.map((messageId) => {
    const rows = store.log.filter((row) => row.entry.messageId === messageId);
    const pages = [...new Set(rows.map((row) => row.recordId))].flatMap((recordId) => {
      const page = store.lenses.find((item) => item.recordId === recordId);
      if (!page) return [];
      const own = rows.filter((row) => row.recordId === recordId);
      return [{ recordId, title: page.title, kind: page.kind, created: own.some((row) => row.entry.outcome === "added") && !store.log.some((row) => row.recordId === recordId && row.entry.createdAtMs < own[0]!.entry.createdAtMs),
        outcomes: own.map((row) => ({ opId: row.entry.opId, outcome: row.entry.outcome, key: row.entry.key })) }];
    });
    return { messageId, pages };
  });
};

export const knowledgeResearchSearch = async (
  state: MockBridgeState,
  request: KnowledgeResearchSearchRequest,
) => {
  await shortPause(state);
  const store = ensure(state, request.loupistId);
  const needle = request.query?.trim().toLocaleLowerCase("en-US") ?? "";
  const claimId = request.claimId?.trim() ? request.claimId : undefined;
  const records = store.research.filter((record) => {
    if (request.notesOnly && record.journal) return false;
    if (claimId && (!record.journal || !record.inputs.some((input) => input.kind === "world_claim" && input.objectId === claimId))) {
      return false;
    }
    if (!needle) return true;
    return `${record.title} ${record.journal?.conclusion ?? ""}`
      .toLocaleLowerCase("en-US")
      .includes(needle);
  });
  return { loupistId: request.loupistId, records: clone(records.slice(0, 40)) };
};

const defaultSettings = (): GraphProcessingSettings => ({
  enrichmentEnabled: false,
  paused: false,
  helperModelProfileId: null,
  worldModelChoice: "recommended",
  thinkingLevel: "off",
  runOptions: {},
  maxLlmCalls: 512,
  timeoutMs: 240_000,
  researchFocus: "",
  relationHints: [],
  anchors: [],
  fastModel: null,
});

export const maxSourceCallLimit = (state: MockBridgeState) => {
  const floor = 32;
  return state.loupists.reduce((minimum, loupist) => {
    const store = state.knowledgeStores[loupist.id] as Store | undefined;
    const calls = store?.settings.maxLlmCalls;
    return calls && calls !== defaultSettings().maxLlmCalls ? Math.max(minimum, calls) : minimum;
  }, floor);
};

const textMedia = (mediaType: string) =>
  mediaType.startsWith("text/") || mediaType === "application/json";

export const knowledgeSourceRetain = async (
  state: MockBridgeState,
  request: KnowledgeSourceRetainRequest,
): Promise<RetainedSource> => {
  await shortPause(state);
  const store = ensure(state, request.loupistId);
  if (request.file && request.text.trim()) {
    throw new Error("send pasted text or one original file, not both");
  }
  if (request.file && request.coverage === "metadata_only") {
    throw new Error("an original file needs included coverage");
  }
  const acquisition = JSON.stringify([
    request.originLocator, request.coverage,
    request.publicationTime?.precision ?? null,
    request.publicationTime?.value ?? null,
    request.publicationTime?.approximate ?? false,
    request.file?.fileName ?? "imported-text",
    request.file?.mediaType ?? "text/plain",
    request.coverage === "metadata_only" ? null : request.file?.bytesBase64 ?? request.text,
  ]);
  const previous = store.acquisitions[acquisition];
  if (previous) return clone(previous);
  const sourceId = makeId("source");
  const recordId = sourceId;
  const revisionId = makeId("source-revision");
  const spanId = request.coverage === "metadata_only" ? undefined : makeId("span");
  const retainedFile = request.file;
  const mediaType = retainedFile?.mediaType ?? "text/plain";
  let fileText: string | undefined;
  if (retainedFile && textMedia(mediaType)) {
    try {
      fileText = atob(retainedFile.bytesBase64);
    } catch {
      fileText = undefined;
    }
  }
  store.sources.push({
    sourceId,
    recordId,
    revisionId,
    title: request.title,
    sourceClass: request.file ? "user_file" : "user_statement",
    originLabel: request.originLocator,
    coverage: request.coverage,
    material: request.coverage === "included_excerpt" ? "excerpt" : "original",
    verification: request.coverage === "metadata_only" ? "declared_digest" : "verified_bytes",
    publicationTime: request.publicationTime ?? null,
    relatedClaims: [],
    spans: spanId
      ? [
          {
            spanId,
            selector: request.file ? "byte_range:0" : "utf8_line_range:1-1",
            contextNote: request.file ? "Original file bytes" : "Exact original text",
            mediaType,
            text: (request.file ? fileText : request.text) ?? null,
          },
        ]
      : [],
    processing: null,
    derivation: null,
    selectedSpanId: null,
    acquiredAt: null,
  });
  const retained = store.sources.at(-1)!;
  const readable = retained.spans.some((span) => Boolean(span.text));
  if (readable && store.settings.enrichmentEnabled) {
    const job: GraphJobView = { jobId: makeId("job"), loupistId: request.loupistId, worldRecordId: WORLD, worldRevisionId: OWNED, status: store.settings.paused ? "paused_budget" : "queued", payloadDigest: spanId!, createdAtMs: Date.now(), hostMayRedrive: false };
    store.jobs.push(job);
    // Rust reports a job the user's pause parked as "paused".
    retained.processing = { jobId: job.jobId, status: store.settings.paused ? "paused" : job.status, error: null };
  } else retained.processing = { status: readable ? "disabled" : "no_text", jobId: null, error: null };
  const result: RetainedSource = {
    recordId,
    sourceId,
    captureId: makeId("capture"),
    spanId: spanId ?? null,
    revisionId,
    revisionDigest: "digest-retained",
    representationId: null,
    selectedDigest: null,
    materialDigest: null,
  };
  store.growth.push(growthEvent(request.loupistId, recordId, "source_retained", request.title));
  store.acquisitions[acquisition] = result;
  return clone(result);
};

export const knowledgeGraphJobs = async (
  state: MockBridgeState,
  request: { loupistId: string },
) => {
  await shortPause(state);
  return clone(ensure(state, request.loupistId).jobs);
};

export const knowledgeGraphJob = async (
  state: MockBridgeState,
  request: { loupistId: string; jobId: string },
) => {
  await shortPause(state);
  const store = ensure(state, request.loupistId);
  const job = store.jobs.find((item) => item.jobId === request.jobId);
  if (!job) throw new Error("Job not found.");
  return clone({ ...job, status: job.status === "paused_budget" && store.settings.paused ? "paused" : job.status });
};

export const graphProcessingView = (settings: GraphProcessingSettings, catalog: ModelCatalog, jobs: GraphJobView[] = [], recommended: RecommendedWorldModel | null = null): GraphProcessingView => {
  const model = catalog.models.find((item) => item.id === settings.helperModelProfileId);
  const provider = catalog.providers.find((item) => item.id === model?.provider);
  const status = jobs.some((job) => job.status === "reconcile_required") ? "reconciliation_required" : !settings.enrichmentEnabled ? "disabled" : settings.paused ? "paused" : !settings.helperModelProfileId ? "model_required" : !model ? "model_unavailable" : model.credential_source === "missing" || provider?.credential_source === "missing" ? "provider_disconnected" : "ready";
  // Like the host, a Recommended model waiting for an account says it waits for one.
  const note = status === "model_required" ? settings.worldModelChoice === "recommended" ? "awaiting_provider" : "choose_model" : status === "model_unavailable" ? "model_unavailable" : null;
  return { helperProvider: model?.provider, settings, readiness: { status, providerName: provider?.label ?? null, modelName: model?.name ?? null, authKind: provider?.api_key === false && provider?.oauth ? "oauth" : model ? "api_key" : null, note }, recommended };
};

/** A Recommended Loupist names what the list recommends now, as the host saves it. */
export const followRecommended = (settings: GraphProcessingSettings, recommended: RecommendedWorldModel | null): GraphProcessingSettings =>
  settings.worldModelChoice !== "recommended" ? settings : recommended
    ? { ...settings, helperModelProfileId: recommended.modelProfileId, thinkingLevel: recommended.thinkingLevel, runOptions: { ...recommended.runOptions } }
    : { ...settings, helperModelProfileId: null };

export const knowledgeGraphRecover = async (state: MockBridgeState, request: { loupistId: string }) => {
  await shortPause(state);
  const store = ensure(state, request.loupistId);
  const interrupted = new Set(store.jobs.filter((job) => job.status === "reconcile_required").map((job) => job.jobId));
  store.jobs = store.jobs.map((job) => interrupted.has(job.jobId) ? { ...job, status: "reconciled_without_retry", hostMayRedrive: false } : job);
  store.sources = store.sources.map((source) => source.processing?.jobId && interrupted.has(source.processing.jobId) ? { ...source, processing: { ...source.processing, status: "reconciled_without_retry" } } : source);
  return clone(store.settings);
};

export const knowledgeGraphSettingsGet = async (
  state: MockBridgeState,
  request: { loupistId: string },
) => {
  await shortPause(state);
  ensure(state, request.loupistId);
  return clone(ensure(state, request.loupistId).settings);
};

export const knowledgeGraphSettingsSet = async (
  state: MockBridgeState,
  request: { loupistId: string; settings: GraphProcessingSettings },
) => {
  await shortPause(state);
  ensure(state, request.loupistId).settings = clone(request.settings);
  return clone(request.settings);
};

export const knowledgeGraphRetrySource = async (state: MockBridgeState, request: { loupistId: string; recordId: string }) => {
  await shortPause(state);
  const store = ensure(state, request.loupistId);
  const source = store.sources.find((source) => source.recordId === request.recordId);
  if (!source) throw new Error("Source not found.");
  const job = store.jobs.find((job) => job.jobId === source.processing?.jobId);
  if (store.settings.paused || !store.settings.enrichmentEnabled || !store.settings.helperModelProfileId || store.settings.maxLlmCalls < 2 || !job || job.status !== "paused_budget") throw new Error("Source has no stopped span to retry.");
  job.status = "queued";
  source.processing = { ...source.processing!, status: "queued" };
  return clone(job);
};

/** Like the host: one retry per named Source; a refusal is skipped and counted. */
export const knowledgeGraphRetrySources = async (state: MockBridgeState, request: { loupistId: string; recordIds: string[]; maxLlmCalls: number }) => {
  const store = ensure(state, request.loupistId);
  if (store.settings.maxLlmCalls !== request.maxLlmCalls) throw new Error("the request allowance changed since this was confirmed");
  let continued = 0;
  let skipped = 0;
  for (const recordId of new Set(request.recordIds)) {
    try { await knowledgeGraphRetrySource(state, { loupistId: request.loupistId, recordId }); continued += 1; }
    catch { skipped += 1; }
  }
  return { continued, skipped };
};

export const knowledgeGraphPause = async (
  state: MockBridgeState,
  request: { loupistId: string; paused: boolean },
) => {
  const current = await knowledgeGraphSettingsGet(state, request);
  current.paused = request.paused;
  return knowledgeGraphSettingsSet(state, { loupistId: request.loupistId, settings: current });
};

/** One choice for every Loupist, like the host's. The preview has no World work left to wait for. */
export const worldKeepAwakeGet = async (state: MockBridgeState): Promise<KeepAwakeStatus> => {
  await shortPause(state);
  return { supported: true, enabled: state.keepAwake ?? false, active: false, onBattery: false, remaining: 0 };
};

export const worldKeepAwakeSet = async (state: MockBridgeState, request: { enabled: boolean }) => {
  await shortPause(state);
  state.keepAwake = request.enabled;
  return worldKeepAwakeGet(state);
};

export const knowledgeJournalRead = async (state: MockBridgeState, request: KnowledgeJournalReadRequest): Promise<JournalRecord> => {
  await shortPause(state);
  const record = ensure(state, request.loupistId).journals.find(j => j.journalId === request.journalId);
  if (!record) throw new Error("Journal entry not found.");
  return clone(record);
};
function seedJournal(loupistId: string): JournalRecord {
  return {
    journalId: "journal-http",
    check: { claim: "Hanul’s inventory days fall below 50", metric: "Inventory days", direction: "below", threshold: 50, byDate: "2026-12-31", confidence: 70 },
    judgment: "Treat the dependency as a reported protocol fact, not a valuation.",
    reasoning: "The retained excerpt states the dependency.",
    loupistId, researchId: "research-http", entities: ["node-http"], originChatId: "chat-quality-1", createdAtMs: Date.parse("2026-09-02T00:00:00Z"), updatedAtMs: Date.parse("2026-09-02T00:00:00Z"), archived: false, inputDigest: "mock-input",
    inputs: {
      sources: [
        {
          receiptId: "receipt-http",
          recordId: SOURCE,
          revisionId: SOURCE_REVISION,
          spanId: "span-status-codes",
          coverage: "included_excerpt",
          attribution: "IETF RFC 9110",
          publicationTime: { precision: "date", value: "2022-06-01" },
        },
      ],
      worlds: [
        {
          recordId: WORLD,
          revisionId: OWNED,
          nodes: [node("node-http", "HTTP", "Copied node", "technology:Protocol")],
          edges: [],
        },
      ],
      lenses: [
        {
          recordId: LENS,
          revisionId: LENS_REVISION,
          markdown: "# Compare independent accounts\n\n## use-when\nQuestions with more than one published account.",
          status: "considered",
        },
      ],
      earlier: [],
    },
  };
};

export const knowledgeJournalSourceRead = async (
  state: MockBridgeState,
  request: KnowledgeJournalSourceReadRequest,
): Promise<JournalSourceRead> => {
  await shortPause(state);
  const journal = await knowledgeJournalRead(state, request);
  const pinned = journal.inputs.sources.find(
    (source) => source.receiptId === request.receiptId,
  );
  if (!pinned) throw new Error("Receipt not found.");
  return {
    mediaType: "text/plain",
    byteLength: 52,
    text: "The status-code element is a three-digit integer code.",
    pinned,
  };
};

const growthLine = (text: string) => [...text.trim().replace(/\s+/gu, " ")].slice(0, 240).join("");

const growthEvent = (loupistId: string, recordId: string, kind: GrowthEvent["kind"], summary: string, extra: Partial<GrowthEvent> = {}): GrowthEvent => ({
  eventId: makeId("growth"), loupistId, recordId, atMs: Date.now(), kind, summary: growthLine(summary),
  subjectId: null, originChatId: null, originMessageId: null, actor: "user", beforeSummary: null, afterSummary: null,
  ...extra,
});

export const knowledgeGrowthEvents = async (state: MockBridgeState, request: GrowthEventsQuery): Promise<GrowthEventsPage> => {
  await shortPause(state);
  const limit = request.limit ?? 500;
  if (!Number.isInteger(limit) || limit < 1 || limit > 5000) throw new Error("growth event limit must be between 1 and 5000");
  for (const time of [request.sinceMs, request.untilMs]) if (time != null && (!Number.isSafeInteger(time) || time < 0)) throw new Error("growth event time is invalid");
  if (request.sinceMs != null && request.untilMs != null && request.sinceMs > request.untilMs) throw new Error("growth event time range is invalid");
  const newestFirst = request.newestFirst ?? false;
  type Cursor = { loupistId: string; sinceMs: number | null; untilMs: number | null; newestFirst?: boolean; atMs: number; eventId: string };
  let cursor: Cursor | undefined;
  if (request.cursor != null) {
    try {
      if (request.cursor.length > 4096) throw new Error();
      cursor = JSON.parse(request.cursor) as Cursor;
      if (!cursor || cursor.loupistId !== request.loupistId || cursor.sinceMs !== (request.sinceMs ?? null) || cursor.untilMs !== (request.untilMs ?? null) || (cursor.newestFirst ?? false) !== newestFirst || !Number.isSafeInteger(cursor.atMs) || typeof cursor.eventId !== "string") throw new Error();
    } catch { throw new Error("growth event cursor is invalid"); }
  }
  const candidates = ensure(state, request.loupistId).growth.filter((event) =>
    (request.sinceMs == null || event.atMs >= request.sinceMs) && (request.untilMs == null || event.atMs <= request.untilMs)
    && (!cursor || (newestFirst
      ? (event.atMs < cursor.atMs || (event.atMs === cursor.atMs && event.eventId < cursor.eventId))
      : (event.atMs > cursor.atMs || (event.atMs === cursor.atMs && event.eventId > cursor.eventId))))
  ).sort((a, b) => newestFirst
    ? (b.atMs - a.atMs || (b.eventId < a.eventId ? -1 : b.eventId > a.eventId ? 1 : 0))
    : (a.atMs - b.atMs || (a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0)));
  const events = candidates.slice(0, limit);
  const last = events.at(-1);
  return clone({ events, nextCursor: candidates.length > limit && last ? JSON.stringify({ loupistId: request.loupistId, sinceMs: request.sinceMs ?? null, untilMs: request.untilMs ?? null, ...(newestFirst ? { newestFirst: true } : {}), atMs: last.atMs, eventId: last.eventId }) : null });
};

/** Fixed 30-day financial research fixture for the Map design preview. */
export async function knowledgeMap(state: MockBridgeState, request: import("../../contracts/knowledge").KnowledgeMapQuery): Promise<import("../../contracts/knowledge").KnowledgeMap> {
  const limit = request.maxNodes ?? 1000;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1500) throw new Error("map maxNodes must be between 1 and 1500");
  ensure(state, request.loupistId);
  checkAsOf(request.asOf);
  const start = Date.UTC(2026, 8, 1);
  const day = 86_400_000;
  const labels: Array<[string, string, string[]?]> = [
    ["Apple", "Organization"], ["Microsoft", "Organization"], ["TSMC", "Organization"],
    ["NVIDIA", "Organization"], ["ASML", "Organization"], ["Samsung Electronics", "Organization", ["삼성전자"]],
    ["Amazon", "Organization"], ["Alphabet", "Organization"], ["Broadcom", "Organization"],
    ["SK hynix", "Organization", ["SK하이닉스"]], ["United States", "Place"], ["South Korea", "Place", ["대한민국"]],
    ["Taiwan", "Place"], ["Netherlands", "Place"], ["Japan", "Place"],
    ["Semiconductors", "Entity"], ["Cloud computing", "Entity"], ["Consumer electronics", "Entity"],
    ["Artificial intelligence", "Product"], ["Advanced packaging", "Product"], ["EUV lithography", "Product"],
    ["High bandwidth memory", "Product"], ["Data centers", "Product"], ["Electric grid", "Product"],
    ["Federal Reserve", "Organization"], ["Bank of Korea", "Organization", ["한국은행"]], ["US dollar", "Asset"],
    ["Korean won", "Asset", ["원화"]], ["Capital expenditure", "Metric"], ["Operating margin", "Metric"],
    ["Free cash flow", "Metric"], ["Inventory cycle", "Entity"], ["Export controls", "Policy"],
    ["Supply concentration", "Entity"], ["Energy demand", "Entity"], ["Pricing power", "Entity"], ["Earnings season", "Event"],
  ];
  const nodes: import("../../contracts/knowledge").KnowledgeMapNode[] = SEEDED.has(request.loupistId) ? labels.map(([label, entityKind, localNames], i) => ({
    origin: undefined,
    id: `map-entity-${String(i).padStart(2, "0")}`, kind: "entity", label: label!, entityKind, localNames,
    degree: 0, firstSeenAtMs: start + Math.floor(i * 29 / 39) * day, watched: i < 3,
  })) : [];
  if (nodes.length) for (const [i, label] of ["Evidence before conviction", "Compare competitive advantages", "Trace the capital cycle"].entries()) {
    nodes.push({ id: `map-lens-${i}`, recordId: `map-lens-${i}`, kind: i === 0 ? "lens_perspective" : "lens_method", label, degree: 0, archived: false, watched: false, firstSeenAtMs: start + (i === 0 ? 0 : 27 + i) * day });
  }
  if (nodes.length) nodes.push({ id: "map-lens-3", recordId: "lens-subject-tcp", kind: "lens_subject", label: "TCP", degree: 0, archived: false, watched: false, firstSeenAtMs: start + 28 * day }, { id: "map-lens-4", recordId: "lens-idea-quic", kind: "lens_idea", label: "QUIC could displace TCP for mobile traffic", degree: 0, archived: false, watched: false, firstSeenAtMs: start + 29 * day });
  for (const p of ensure(state,request.loupistId).principles) nodes.push({id:p.recordId,recordId:p.recordId,kind:"lens_principle",label:p.statement,degree:0,archived:p.archived,watched:false,firstSeenAtMs:p.createdAtMs});
  const edges: import("../../contracts/knowledge").KnowledgeMapEdge[] = SEEDED.has(request.loupistId) ? labels.slice(1).map((_, i) => ({
    id: `map-claim-${String(i).padStart(2, "0")}`, kind: "claim", source: nodes[Math.floor(i / 4)]!.id, target: nodes[i + 1]!.id,
    relation: ["supplies", "depends_on", "exposed_to", "associated_with"][i % 4], status: "active", firstSeenAtMs: nodes[i + 1]!.firstSeenAtMs,
  })) : [];
  if (nodes.length) {
    edges.push({ id: "map-lens-link-1", kind: "lens_link", source: "map-lens-0", target: "map-lens-1" }, { id: "map-lens-link-2", kind: "lens_link", source: "map-lens-1", target: "map-lens-2" });
    edges.push({ id: "map-application-subject", kind: "applies_to", source: "map-lens-3", target: "map-entity-00", weight: 10, firstSeenAtMs: start + 28 * day }, { id: "map-application-idea", kind: "applies_to", source: "map-lens-4", target: "map-entity-01", weight: 8, firstSeenAtMs: start + 29 * day });
    for (let i = 0; i < 10; i++) edges.push({ id: `map-application-${i}`, kind: "applies_to", source: `map-lens-${i % 2 + 1}`, target: nodes[i]!.id, weight: 12 - i, firstSeenAtMs: start + (28 + i % 2) * day });
  }
  let asOfReport: import("../../contracts/knowledge").WorldAsOfReport | undefined;
  if (request.asOf) {
    // The fixture publishes one Source a day: a name or relationship is published on the day it was first seen.
    const later = (ms?: number) => ms !== undefined && localDay(ms) > request.asOf!;
    const hidden = new Set(nodes.filter(node => node.kind === "entity" && later(node.firstSeenAtMs)).map(node => node.id));
    const leftOut = edges.filter(edge => (edge.kind === "claim" || edge.kind === "fact") && (later(edge.firstSeenAtMs) || hidden.has(edge.source) || hidden.has(edge.target)));
    const dropped = new Set(leftOut.map(edge => edge.id));
    asOfReport = { facts: leftOut.length, sources: new Set(leftOut.map(edge => localDay(edge.firstSeenAtMs ?? start))).size };
    nodes.splice(0, nodes.length, ...nodes.filter(node => !hidden.has(node.id)));
    edges.splice(0, edges.length, ...edges.filter(edge => !dropped.has(edge.id) && !hidden.has(edge.source) && !hidden.has(edge.target)));
  }
  for (const edge of edges) for (const id of new Set([edge.source, edge.target])) { const node = nodes.find((n) => n.id === id); if (node) node.degree++; }
  const ranked = [...nodes].sort((a, b) => Number(b.watched) - Number(a.watched) || Number(b.kind !== "entity") - Number(a.kind !== "entity") || b.degree - a.degree || a.id.localeCompare(b.id));
  const chosen = new Set(ranked.slice(0, limit).map((node) => node.id));
  const shownNodes = nodes.filter((node) => chosen.has(node.id)).sort((a, b) => a.id.localeCompare(b.id));
  const shownEdges = edges.filter((edge) => chosen.has(edge.source) && chosen.has(edge.target)).sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
  const counts = {} as import("../../contracts/knowledge").KnowledgeMap["counts"];
  for (const kind of ["entity", "lens_perspective", "lens_method", "lens_principle", "lens_subject", "lens_idea", "claim", "fact", "lens_link", "applies_to", "about", "journal"] as const) {
    const total = nodes.filter((node) => node.kind === kind).length + edges.filter((edge) => edge.kind === kind).length;
    const shown = shownNodes.filter((node) => node.kind === kind).length + shownEdges.filter((edge) => edge.kind === kind).length;
    counts[kind] = { total, shown, truncated: shown < total };
  }
  const store = ensure(state, request.loupistId);
  return { ...(asOfReport ? { asOfReport } : {}), nodes: shownNodes, edges: shownEdges, counts, unmatchedWatchlist: [], worldRevisionId: nodes.length ? store.worldRestore?.revisionId ?? OWNED : null, generatedAtMs: Math.max(nodes.length ? start + 29 * day : 0, ...store.principles.map(p => p.updatedAtMs)) };
}

function principleLens(p: Principle): PageView {
  return pageOf(p.recordId, "principle", p.title ?? [...p.statement.replace(/\s+/g, " ")].slice(0, 80).join(""), p.statement, [], {
    revisionId: p.revisionId, revisionDigest: p.revisionId, archived: p.archived, createdAtMs: p.createdAtMs, updatedAtMs: p.updatedAtMs,
    body: { kind: "principle", statement: p.statement, why: p.why ?? "", example: p.example ?? "", origin: p.origin },
  });
}
function checkPrinciple(p: Pick<Principle, "statement" | "why" | "example">) {
  p.statement = p.statement.trim();
  if (!p.statement || [...p.statement].length > 280 || /[\x00]/u.test(p.statement)) throw commandError("invalid", "statement must contain 1–280 characters");
  for (const field of ["why", "example"] as const) if (p[field] !== undefined) {
    p[field] = p[field]!.trim();
    if ([...p[field]!].length > 500) throw commandError("invalid", `${field} must contain at most 500 characters`);
  }
}
function uniquePrinciple(store: Store, statement: string, except?: string) {
  const fold = (value: string) => value.trim().replace(/\s+/gu, " ").toLowerCase();
  if (store.principles.some(p => !p.archived && p.recordId !== except && fold(p.statement) === fold(statement))) {
    throw commandError("duplicate_principle", "You already have this principle.");
  }
}
export async function principleList(state: MockBridgeState, request: PrincipleListRequest): Promise<Principle[]> {
  return clone(ensure(state, request.loupistId).principles.filter(p => request.includeArchived || !p.archived).sort((a,b) => b.updatedAtMs-a.updatedAtMs || a.recordId.localeCompare(b.recordId)));
}
export async function principleCreate(state: MockBridgeState, request: PrincipleCreateRequest): Promise<Principle> {
  const store = ensure(state, request.loupistId);
  const p: Principle = { ...request, recordId: makeId("rec"), revisionId: makeId("rev"), createdAtMs: Date.now(), updatedAtMs: Date.now(), archived: false };
  checkPrinciple(p);
  uniquePrinciple(store,p.statement);
  if (p.origin === "feedback" && (!p.originChatId || !p.originMessageId)) throw commandError("invalid", "feedback requires origin Chat and message");
  store.principles.push(p); store.lenses.push(principleLens(p));
  store.growth.push({ ...growthEvent(p.loupistId,p.recordId,"lens_created",p.statement,{actor:"user"}),origin:p.origin,originChatId:p.originChatId ?? null,originMessageId:p.originMessageId ?? null });
  return clone(p);
}
export async function principleUpdate(state: MockBridgeState, request: PrincipleUpdateRequest): Promise<Principle> {
  const store = ensure(state, request.loupistId);
  const p = store.principles.find(item => item.recordId === request.recordId);
  if (!p) throw commandError("not_found", "Principle not found");
  if (p.revisionId !== request.expectedRevisionId) throw commandError("conflict", "revision conflict");
  const next = {
    ...p,
    statement: request.statement ?? p.statement,
    why: request.why ?? p.why,
    example: request.example ?? p.example,
  };
  checkPrinciple(next);
  uniquePrinciple(store, next.statement, p.recordId);
  if (next.statement === p.statement && next.why === p.why && next.example === p.example) return clone(p);
  Object.assign(p, next, { revisionId: makeId("rev"), updatedAtMs: Date.now() });
  store.lenses[store.lenses.findIndex(lens => lens.recordId === p.recordId)] = principleLens(p);
  store.growth.push({
    ...growthEvent(p.loupistId, p.recordId, "lens_revised", p.statement, { actor: "user" }),
    origin: p.origin,
    originChatId: p.originChatId ?? null,
    originMessageId: p.originMessageId ?? null,
  });
  return clone(p);
}
export async function principleArchive(state: MockBridgeState, request: PrincipleArchiveRequest): Promise<Principle> {
  const store=ensure(state,request.loupistId); const p=store.principles.find(p=>p.recordId===request.recordId);
  if (!p) throw commandError("not_found", "Principle not found");
  if (!request.archived) uniquePrinciple(store,p.statement,p.recordId);
  p.archived=request.archived; p.updatedAtMs=Date.now(); store.lenses[store.lenses.findIndex(l=>l.recordId===p.recordId)]=principleLens(p);
  store.growth.push({...growthEvent(p.loupistId,p.recordId,p.archived?"lens_archived":"lens_restored",p.statement,{actor:"user"}),origin:"settings"}); return clone(p);
}

export async function learningReviewList(state: MockBridgeState, request: import("../../contracts/knowledge").LearningReviewQuery): Promise<import("../../contracts/knowledge").LearningReview[]> {
  ensure(state, request.loupistId);
  const limit = request.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error("learning review limit must be 1–200");
  const rows = state.learningReviews?.[request.loupistId] ?? [];
  return [...rows]
    .sort((a, b) => b.createdAtMs - a.createdAtMs)
    .slice(0, limit)
    .map(({ finishedAtMs: _finished, ...review }) => clone(review));
}
export async function knowledgeLearningPublication(
  state: MockBridgeState,
  request: import("../../contracts/generated").LearningPublicationRequest,
): Promise<import("../../contracts/generated").LearningPublication | null> {
  ensure(state, request.loupistId);
  const rows = state.learningReviews?.[request.loupistId] ?? [];
  // Filter by recordId before any list limit and order by completion time (`finishedAtMs`), matching Rust.
  const latest = rows
    .filter(item => item.lensRecordId === request.recordId && (item.status === "created" || item.status === "refined"))
    .sort((a, b) => (b.finishedAtMs ?? b.createdAtMs) - (a.finishedAtMs ?? a.createdAtMs))[0];
  if (!latest) return null;
  return {
    reviewId: latest.reviewId,
    recordId: request.recordId,
    finishedAtMs: latest.finishedAtMs ?? latest.createdAtMs,
    rationale: latest.rationale ?? "",
    evidenceCount: latest.evidenceCount,
  };
}
export async function memoryLearningSettingsGet(state: MockBridgeState, request: { loupistId: string }) {
  return { learnMethods: ensure(state, request.loupistId).learnMethods ?? true };
}
/** The mock files no research, so learning waits for a second case unless it is off. */
export async function knowledgeLearningState(state: MockBridgeState, request: { loupistId: string }): Promise<import("../../contracts/knowledge").LearningState> {
  const on = ensure(state, request.loupistId).learnMethods ?? true;
  return { state: "waiting", reason: { kind: on ? "no_second_case" : "off" }, cases: 0 };
}
export async function memoryLearningSettingsSet(state: MockBridgeState, request: { loupistId: string; learnMethods: boolean }) {
  ensure(state, request.loupistId).learnMethods = request.learnMethods;
  return { learnMethods: request.learnMethods };
}

export async function knowledgeMemoryUsage(state: MockBridgeState, request: { loupistId: string }): Promise<import("../../contracts/knowledge").MemoryUsage[]> {
  return structuredClone(state.memoryUsage?.[request.loupistId] ?? []);
}

export async function knowledgeLensArchive(state: MockBridgeState, request: { loupistId: string; recordId: string; archived: boolean }): Promise<void> {
  const store = ensure(state, request.loupistId);
  const lens = store.lenses.find(item => item.recordId === request.recordId);
  if (!lens) throw new Error("Lens not found");
  if (request.archived && lens.kind === "perspective") throw new Error("This Lens cannot be archived");
  if (Boolean(lens.archived) === request.archived) return;
  lens.archived = request.archived;
  store.growth.push(growthEvent(request.loupistId, lens.recordId, request.archived ? "lens_archived" : "lens_restored", lens.title, { actor: "user", beforeSummary: request.archived ? "active" : "archived", afterSummary: request.archived ? "archived" : "active" }));
}

function editableWorld(state: MockBridgeState, loupistId: string) {
  const store = mockWorld(state, loupistId);
  if (store.jobs.some(job => job.status === "running")) throw commandError("world_busy", "World is being updated.");
  return store;
}

function publishCorrection(store: Store, before: GraphBody, atMs: number) {
  const day = localDay(atMs);
  store.beforeCorrection ??= new Map();
  if (!store.beforeCorrection.has(day)) store.beforeCorrection.set(day, before);
  const history = store.worldRestore!;
  history.seq += 1;
  history.revisionId = makeId("rev-world-correction");
  store.owned.revisionDigest = makeId("digest");
}

export async function knowledgeWorldClaimCorrect(state: MockBridgeState, request: ClaimCorrectRequest): Promise<void> {
  await shortPause(state);
  const store = editableWorld(state, request.loupistId);
  const edge = store.owned.edges.find(item => item.claim.id === request.claimId);
  if (!edge) throw commandError("not_found", "World claim not found.");
  const before = clone(store.owned);
  const pair = request.action === "keep_current" ? edge.claim.qualifiers.find(q => q.key === "superseded_by_claim")?.value : undefined;
  const atMs = Date.now();
  if (correctClaim(store.owned, edge, request, atMs)) {
    publishCorrection(store, before, atMs);
    for (const page of store.lenses) for (const section of pageSections(page)) {
      if (!section.basis.refs.some(ref => ref.kind === "claim" && ref.claimId === request.claimId)) continue;
      const claims = new Set(section.contestedClaimIds);
      if (edge.claim.status === "active") claims.delete(request.claimId);
      else claims.add(request.claimId);
      section.contestedClaimIds = [...claims];
      section.contested = !!claims.size;
    }
  }
  store.growth.push(growthEvent(request.loupistId, WORLD, "claim_corrected", edge.claim.proposition, {
    subjectId: request.claimId, atMs, publication: { revisionId: store.worldRestore!.revisionId },
    origin: { kind: "claim_correction", action: request.action, ...(pair && { pair }) },
  }));
}

export async function knowledgeWorldEntityCorrect(state: MockBridgeState, request: EntityCorrectRequest): Promise<void> {
  await shortPause(state);
  const store = editableWorld(state, request.loupistId);
  const node = store.owned.nodes.find(item => item.id === request.nodeId);
  if (!node) throw commandError("not_found", "World name not found.");
  const before = clone(store.owned);
  const atMs = Date.now();
  correctEntity(store.owned, node, request, atMs);
  publishCorrection(store, before, atMs);
  const { action, otherNodeId } = request;
  store.growth.push(growthEvent(request.loupistId, WORLD, "entity_corrected", "Corrected an entity", {
    subjectId: node.id, atMs, publication: { revisionId: store.worldRestore!.revisionId },
    origin: { kind: "entity_correction", action, otherNodeId: otherNodeId ?? null },
  }));
}

/** The user's own text over one section, as `lens_section_edit` files it. */
export async function lensSectionEdit(state: MockBridgeState, request: import("../../contracts/lens").LensSectionEditRequest): Promise<void> {
  await shortPause(state);
  const store = ensure(state, request.loupistId);
  const page = store.lenses.find((item) => item.recordId === request.recordId);
  if (!page || page.body.kind === "principle") throw commandError("not_found", "knowledge record not found");
  if (page.archived) throw commandError("invalid", "restore this page before editing it");
  if (page.revisionId !== request.revision) throw commandError("conflict", "revision conflict");
  const before = page.body.sections.find((item) => item.key === request.sectionKey);
  if (!before) throw commandError("not_found", "knowledge record not found");
  const kept = request.refs ?? before.basis.refs;
  if (kept.some((ref) => !before.basis.refs.some((cited) => JSON.stringify(cited) === JSON.stringify(ref)))) throw commandError("invalid", "a section keeps only references it already cites");
  if (request.markdown === before.markdown && kept.length === before.basis.refs.length) return;
  const now = Date.now();
  const refs = before.basis.refs.filter((cited) => kept.some((ref) => JSON.stringify(ref) === JSON.stringify(cited)));
  const after: SectionView = { ...before, markdown: request.markdown, basis: { ...before.basis, refs }, digest: makeId("digest"), origin: "user", updatedAtMs: now, userEdited: { atMs: now } };
  page.body.sections = page.body.sections.map((item) => item.key === request.sectionKey ? after : item);
  page.updatedAtMs = now;
  page.revisionId = makeId("rev");
  store.log.push({ recordId: request.recordId, before, after, entry: { opId: makeId("op"), op: "put", outcome: "replaced", key: request.sectionKey, sectionHeading: before.heading, origin: "user", createdAtMs: now } });
}

function validateJournal(input: JournalInput) {
  if (!input.judgment.trim() || [...input.judgment].length > 1000 || [...(input.reasoning ?? "")].length > 2000) throw new Error("Journal text is invalid.");
  if (input.check) {
    const c = input.check;
    if (!c.claim.trim() || !c.metric.trim() || !Number.isFinite(c.threshold) || (c.byDate === undefined ? input.thesis?.role !== "line" : !/^\d{4}-\d{2}-\d{2}$/u.test(c.byDate) || Number.isNaN(Date.parse(c.byDate))) || !["above", "below"].includes(c.direction)) throw new Error("Check is invalid.");
    if (c.confidence !== undefined && (!Number.isInteger(c.confidence) || c.confidence < 10 || c.confidence > 90 || c.confidence % 10)) throw new Error("Confidence must be 10–90 in steps of 10.");
  }
}
export async function journalList(state: MockBridgeState, request: JournalListRequest): Promise<JournalRecord[]> {
  return clone(ensure(state, request.loupistId).journals.filter(j => request.includeArchived || !j.archived).sort((a, b) => b.createdAtMs - a.createdAtMs || a.journalId.localeCompare(b.journalId)));
}
export async function journalCreate(state: MockBridgeState, request: JournalCreateRequest): Promise<JournalRecord> {
  validateJournal(request);
  const record: JournalRecord = { ...request, check: request.check ?? undefined, thesis: request.thesis ?? undefined, judgment: request.judgment, reasoning: request.reasoning ?? "", entities: request.entities ?? [], journalId: makeId("jnl"), researchId: "", inputDigest: "mock-input", createdAtMs: Date.now(), updatedAtMs: Date.now(), archived: false, inputs: { sources: [], worlds: [], lenses: [], earlier: [] }, originChatId: null };
  ensure(state, request.loupistId).journals.push(record); return clone(record);
}
export async function journalUpdate(state: MockBridgeState, request: JournalUpdateRequest): Promise<JournalRecord> {
  validateJournal(request);
  const record = ensure(state, request.loupistId).journals.find(j => j.journalId === request.journalId);
  if (!record) throw new Error("Journal entry not found.");
  if (record.updatedAtMs !== request.expectedUpdatedAtMs) throw commandError("conflict", "The entry changed; reopen it before editing.");
  if (record.outcome && JSON.stringify(record.check ?? null) !== JSON.stringify(request.check ?? null)) throw new Error("A reviewed check cannot change.");
  Object.assign(record, { judgment: request.judgment, reasoning: request.reasoning ?? "", entities: request.entities ?? [], check: request.check ?? undefined, thesis: request.thesis ?? record.thesis, updatedAtMs: Math.max(Date.now(), record.updatedAtMs + 1) }); return clone(record);
}
export async function journalArchive(state: MockBridgeState, request: JournalArchiveRequest): Promise<JournalRecord> {
  const record = ensure(state, request.loupistId).journals.find(j => j.journalId === request.journalId);
  if (!record) throw new Error("Journal entry not found.");
  record.archived = request.archived; record.updatedAtMs = Math.max(Date.now(), record.updatedAtMs + 1); return clone(record);
}

export async function knowledgeMemoryControls(state: MockBridgeState, request: { loupistId: string }) {
  const store = ensure(state, request.loupistId);
  return clone(store.memoryControls ?? { paused: [], removed: [] });
}
export async function knowledgeLensPause(state: MockBridgeState, request: { loupistId: string; recordId: string; paused: boolean }) {
  const store = ensure(state, request.loupistId);
  const lens = store.lenses.find(item => item.recordId === request.recordId);
  if (!lens || lens.kind === "perspective") throw new Error("Only a principle or page can be paused");
  const controls = await knowledgeMemoryControls(state, request);
  controls.paused = [...new Set(controls.paused.filter(id => id !== request.recordId).concat(request.paused ? [request.recordId] : []))];
  store.memoryControls = controls;
  return clone(controls);
}
export async function knowledgeMemoryResetPreview(state: MockBridgeState, request: { loupistId: string }): Promise<import("../../contracts/knowledge").MemoryResetCounts> {
  const store = ensure(state, request.loupistId);
  const owned = store.growth.filter(event => event.kind === "lens_created" && event.actor === "loupist").map(event => event.recordId);
  return { principles: 0, pages: store.lenses.filter(lens => lens.kind !== "perspective" && owned.includes(lens.recordId)).length, sections: 0, names: 0, relationships: 0, sources: 0 };
}
export async function knowledgeMemoryReset(state: MockBridgeState, request: { loupistId: string; confirm: boolean; expected: import("../../contracts/knowledge").MemoryResetCounts }) {
  const counts = await knowledgeMemoryResetPreview(state, request);
  if (!request.confirm || JSON.stringify(counts) !== JSON.stringify(request.expected)) throw new Error("Review the reset counts again");
  const store = ensure(state, request.loupistId);
  const owned = store.growth.filter(event => event.kind === "lens_created" && event.actor === "loupist").map(event => event.recordId);
  const controls = await knowledgeMemoryControls(state, request);
  store.lenses = store.lenses.filter(lens => { if (lens.kind === "perspective" || !owned.includes(lens.recordId)) return true; controls.removed.push(lens.recordId); return false; });
  controls.paused = controls.paused.filter(id => !controls.removed.includes(id));
  store.memoryControls = controls;
  if (store.seeded || store.worldRestore) {
    const history = mockWorld(state, request.loupistId).worldRestore!;
    history.seq += 1;
    history.revisionId = makeId("rev-world-reset");
    delete history.rereadSources;
    const metadata = checkpointMetadata(history.seq, "after_reset", store.owned, Date.now());
    history.checkpoints = [{ metadata, body: clone(store.owned) }];
  }
  return counts;
}

export async function knowledgeWorldStorageHealth(
  state: MockBridgeState,
  request: WorldStorageHealthRequest,
): Promise<WorldStorageHealth> {
  await shortPause(state);
  if (!state.loupists.some(({ id }) => id === request.loupistId)) {
    throw commandError("not_found", "Loupist");
  }
  const store = ensure(state, request.loupistId);
  const atMs = Date.parse("2026-10-17T15:00:00.000Z");
  const held = request.loupistId === "loupist-cycle";
  const mismatch = request.loupistId === "loupist-value";
  if (!store.worldStorage && store.seeded) {
    store.worldStorage = {
      v: 1,
      deltaVersion: 1,
      sinceMs: atMs,
      publications: { applied: 0, rebuilt: 1, failed: 0 },
      starts: { stamped: 1, unstamped: 0 },
      checks: { equal: mismatch ? 0 : 1, mismatch: mismatch ? 1 : 0, unreadable: 0, roundTripEqual: 0, roundTripMismatch: 0, replayEqual: 0, replayMismatch: 0 },
      cleanStreak: 0,
      projectionVersion: 1,
      soak: { firstCompleteAtMs: null, roundTripDays: [] },
      lastFailure: null,
      lastMismatch: mismatch ? {
        atMs, check: "rebuild", revisionId: OWNED, tables: { knowledge_world_nodes: 1 },
      } : null,
      lastCheck: { atMs, revisionId: OWNED, result: mismatch ? "mismatch" : "equal" },
      conversion: { state: held ? "held" : "snapshot", atMs, reason: held ? "evidence" : "" },
    };
  }
  const evidence = store.worldStorage;
  if (request.check && evidence) {
    evidence.checks.equal += 1;
    evidence.lastCheck = { atMs: Date.now(), revisionId: store.worldRestore?.revisionId ?? OWNED, result: "equal" };
  }
  const lastCheck = evidence?.lastCheck;
  return { worlds: [{
    recordId: WORLD,
    store: "snapshot",
    state: held && evidence ? "held" : lastCheck?.result === "equal" ? "matched" : lastCheck?.result === "mismatch" ? "rebuilding" : "unchecked",
    ...(held && evidence ? { heldReason: evidence.conversion.reason } : {}),
    ...(lastCheck ? { lastCheckedAtMs: lastCheck.atMs } : {}),
    evidence: evidence ? clone(evidence) : null,
  }] };
}

function checkpointMetadata(seq: number, reason: string, body: GraphBody, takenAtMs: number): WorldCheckpoint {
  return {
    seq, reason, takenAtMs,
    counts: {
      nodes: body.nodes.length,
      claims: body.edges.length,
      endpoints: body.edges.reduce((count, edge) => count + edge.endpoints.length, 0),
      evidence: body.edges.reduce((count, edge) => count + edge.claim.evidence.length, 0),
    },
  };
}

function mockWorld(state: MockBridgeState, loupistId: string): Store {
  if (!state.loupists.some(({ id }) => id === loupistId)) {
    throw commandError("not_found", "Loupist");
  }
  const store = ensure(state, loupistId);
  if (!store.worldRestore) {
    const nodes = store.owned.nodes.slice(0, -2);
    const ids = new Set(nodes.map(node => node.id));
    const body = clone({ ...store.owned, nodes, edges: store.owned.edges.filter(edge =>
      edge.endpoints.every(endpoint => ids.has(endpoint.nodeId))) });
    const metadata = checkpointMetadata(1, "first", body, Date.parse("2026-10-17T15:00:00.000Z"));
    store.worldRestore = {
      seq: 2, revisionId: OWNED,
      checkpoints: store.seeded ? [{ metadata, body }] : [],
    };
  }
  return store;
}

export async function knowledgeWorldCheckpoints(
  state: MockBridgeState, request: KnowledgeCatalogRequest,
): Promise<WorldCheckpoints> {
  await shortPause(state);
  const history = mockWorld(state, request.loupistId).worldRestore!;
  return { checkpoints: clone(history.checkpoints.map(item => item.metadata)) };
}

export async function knowledgeWorldRestore(
  state: MockBridgeState, request: WorldRestoreRequest,
): Promise<WorldRestorePreview> {
  await shortPause(state);
  const store = mockWorld(state, request.loupistId);
  const history = store.worldRestore!;
  if (!request.preview && store.jobs.some(job => job.status === "running")) {
    throw worldRestoreBusy();
  }
  if (request.revision !== history.revisionId) {
    throw commandError("conflict", "World changed.");
  }
  const target = history.checkpoints.find(item => item.metadata.seq === request.checkpointSeq);
  if (!target) {
    throw worldRestoreUnavailable();
  }
  const missing = <T>(a: T[], b: T[], id: (item: T) => string) => {
    const ids = new Set(b.map(id));
    return a.filter(item => !ids.has(id(item)));
  };
  const removed = missing(store.owned.edges, target.body.edges, edge => edge.claim.id);
  const removedSpans = new Set(removed.flatMap(edge => edge.claim.evidence.map(binding => binding.spanId)));
  const removedClaims = new Set(removed.map(edge => edge.claim.id));
  const affectedSections = store.lenses.flatMap(page => {
    if (page.archived || page.body.kind === "principle") return [];
    return page.body.sections.flatMap(section => {
      const claims = section.basis.refs.flatMap(ref =>
        ref.kind === "claim" && removedClaims.has(ref.claimId) ? [ref.claimId] : []);
      const contested = new Set(section.contestedClaimIds);
      return claims.some(id => !contested.has(id)) ? [{ section, claims }] : [];
    });
  });
  const result: WorldRestorePreview = {
    claimsRemoved: removed.length,
    claimsReturned: missing(target.body.edges, store.owned.edges, edge => edge.claim.id).length,
    nodesRemoved: missing(store.owned.nodes, target.body.nodes, node => node.id).length,
    nodesReturned: missing(target.body.nodes, store.owned.nodes, node => node.id).length,
    sourcesReadSince: store.sources.filter(source => source.spans.some(span => removedSpans.has(span.spanId))).map(source => source.recordId),
    lensSectionsAffected: affectedSections.length,
  };
  if (request.preview) return result;

  const atMs = Date.now();
  history.checkpoints = [
    { metadata: checkpointMetadata(history.seq, "before_restore", store.owned, atMs), body: clone(store.owned) },
    ...(target.metadata.seq === history.seq ? [] : [target]),
  ];
  for (const { section, claims } of affectedSections) {
    section.contested = true;
    section.contestedClaimIds = [...new Set([...section.contestedClaimIds, ...claims])].sort();
    delete section.sinceMs;
    delete section.claimIds;
  }
  history.seq += 1;
  history.revisionId = makeId("rev-world-restore");
  history.rereadSources = new Set(result.sourcesReadSince);
  store.owned = clone(target.body);
  if (store.worldStorage) {
    store.worldStorage.lastCheck = { atMs, revisionId: history.revisionId, result: "equal" };
  }
  store.growth.push(growthEvent(request.loupistId, WORLD, "world_restored", "World restored", { atMs, actor: "user" }));
  return { ...result, revisionId: history.revisionId };
}

export async function knowledgeWorldRereadSources(
  state: MockBridgeState, request: WorldRereadSourcesRequest,
): Promise<SourcesRetried> {
  await shortPause(state);
  const store = mockWorld(state, request.loupistId);
  const history = store.worldRestore!;
  if (request.recordIds.length === 0 || request.recordIds.length > 1000) {
    throw commandError("invalid", "Name between 1 and 1000 Sources to continue.");
  }
  if (store.settings.maxLlmCalls !== request.maxLlmCalls) {
    throw commandError("allowance_changed", "The confirmed request allowance changed.");
  }
  if (history.revisionId !== request.restoredRevisionId) {
    throw commandError("conflict", "World changed.");
  }
  if (!history.rereadSources) throw commandError("invalid", "World reread requires a restored head.");

  const requested = new Set(request.recordIds);
  let continued = 0;
  for (const source of store.sources) {
    if (!requested.has(source.recordId) || !history.rereadSources.has(source.recordId)) continue;
    const processing = source.processing;
    if (processing?.status !== "completed" || !store.jobs.some(job =>
      job.jobId === processing.jobId && job.status === "completed"
    )) continue;
    const span = source.spans.find(({ text }) => Boolean(text));
    if (!span || request.maxLlmCalls < 2) continue;
    if (store.settings.paused || !store.settings.enrichmentEnabled || !store.settings.helperModelProfileId) {
      throw commandError("invalid", "World processing is unavailable.");
    }
    const job: GraphJobView = {
      jobId: makeId("job"), loupistId: request.loupistId, worldRecordId: WORLD,
      worldRevisionId: history.revisionId, status: "queued", payloadDigest: span.spanId,
      createdAtMs: Date.now(), hostMayRedrive: false,
    };
    store.jobs.push(job);
    source.processing = { jobId: job.jobId, status: job.status, error: null };
    history.rereadSources.delete(source.recordId);
    continued += 1;
  }
  return { continued, skipped: requested.size - continued };
}

export async function knowledgeWorldExport(
  state: MockBridgeState, request: KnowledgeCatalogRequest,
): Promise<string | null> {
  await shortPause(state);
  mockWorld(state, request.loupistId);
  return "/exports/world.json";
}
