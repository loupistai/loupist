import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "@/i18n";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { TooltipProvider } from "../ui/tooltip";
import type { ChatThread, KnowledgeCatalog, LensKind, LoupistSummary, PageView, SectionView } from "../../types";
import type { MemoryUsage, Principle } from "../../contracts/knowledge";
import { MemoryPage } from "./MemoryPage";

const DAY = 86_400_000;
const OWNER_LENS_NOW = Date.parse("2026-10-28T00:00:00Z");
const at = (daysAgo: number) => OWNER_LENS_NOW - daysAgo * DAY;
const digest = "b".repeat(64);

const OWNER_PRINCIPLE = "앞으로 한국 주식 시세나 정보를 가져올 때는 한빛증권 연결을 먼저 써 줘.";
const OWNER_METHOD = "Separate AI-market moves from memory demand evidence";
const METHOD_SUMMARY = "AI 관련 주가 움직임과 실제 메모리 수요 증거를 나누어 봅니다. 수주, 재고, 가동률 자료가 주가보다 먼저 확인되어야 합니다.";

type Topic = { id: string; title: string; summary?: string; daysAgo: number; sections: [key: string, markdown: string][]; contested?: string };
const OWNER_TOPICS: Topic[] = [
  { id: "owner-topic-norvane", title: "Norvane Software (NVNS) — subscription durability and FY2027 reset", daysAgo: 4,
    summary: "2026-10-24: 구독 갱신율 91%로 유지. FY2027 가이던스 리셋 여부는 다음 분기 콜에서 확인 필요. 대형 고객 이탈 2건은 일회성으로 보이나 재확인. 가격 인상 효과는 아직 수치로 안 나옴. 경쟁사 번들 할인도 같이 볼 것.",
    sections: [["overview", "구독 매출이 전체의 88%이고 갱신율은 91%입니다."], ["risks", "대형 고객 두 곳이 계약을 줄였습니다."], ["open-questions", "FY2027 가이던스가 다시 잡히는지 확인해야 합니다."]] },
  { id: "owner-topic-calloway", title: "Calloway Cloud (CLWY) — organic acceleration versus investment gains", daysAgo: 4,
    sections: [["overview", "Organic growth was 9% while reported profit included a one-time investment gain."], ["views", "The acceleration looks real only if the next quarter repeats it without the gain."]] },
  { id: "owner-topic-hanul", title: "한울정밀 — 증설과 이익률", daysAgo: 7, contested: "facts",
    summary: "2026-10-21: 신규 라인 인증 비용 때문에 영업이익률 14.8%로 하락. 가동률 80% 넘는 분기 나오면 다시 볼 것. 재고일수 54일은 아직 수요가 현금으로 안 돌아왔다는 뜻.",
    sections: [["overview", "정밀부품 제조사로, 새 생산라인을 인증하는 중입니다."], ["facts", "영업이익률은 16.2%에서 14.8%로 내렸습니다."], ["risks", "고객 한 곳이 매출의 31%를 차지합니다."]] },
  { id: "owner-topic-mizuhara", title: "水原電機 (Mizuhara Electric)", daysAgo: 9,
    sections: [["overview", "산업용 전력 변환 장치를 만드는 회사입니다."], ["value-chain", "주요 부품을 국내 협력사 세 곳에서 삽니다."]] },
  { id: "owner-topic-rheinfeld", title: "Rheinfeld Antriebe AG — Auftragseingang", daysAgo: 9,
    summary: "2026-10-19: 수주잔고 14개월치. 유로 강세가 마진에 주는 영향은 계산 안 해 봄. 다음 분기 수주 발표 때 지역별로 나눠 볼 것.",
    sections: [["overview", "산업용 구동 장치 회사로 수주잔고가 14개월치입니다."], ["drivers", "공장 자동화 투자가 수주를 이끕니다."]] },
  { id: "owner-topic-serra", title: "Serra Azul Energia", daysAgo: 12,
    sections: [["overview", "수력과 풍력 발전 자산을 운영합니다."]] },
  { id: "owner-topic-payments", title: "인도 결제 인프라", daysAgo: 13,
    summary: "2026-10-15: 거래 건수는 늘지만 건당 수수료가 낮아 매출 성장은 느림. 규제 상한 논의 따라가야 함.",
    sections: [["overview", "즉시 결제망의 거래 건수가 빠르게 늘고 있습니다."], ["risks", "수수료 상한 규제가 논의되고 있습니다."]] },
  { id: "owner-topic-kestrel", title: "Kestrel Lithium (KSL)", daysAgo: 15,
    sections: [["overview", "A hard-rock lithium miner with one producing asset."], ["risks", "Offtake prices reset every quarter."], ["views", "Costs matter more than volume at current prices."]] },
  { id: "owner-topic-memory", title: "메모리 반도체 사이클", daysAgo: 16,
    summary: "2026-10-12: 재고 주수 줄어드는 중. 고객사 선주문인지 실수요인지 구분 필요. 가격 인상 공지 3건 확인. 설비 투자 계획은 아직 보수적.",
    sections: [["overview", "재고가 줄고 계약 가격이 오르는 구간입니다."], ["drivers", "서버 수요가 가격을 이끕니다."], ["would-break", "재고 주수가 다시 늘면 이 판단은 틀립니다."]] },
  { id: "owner-topic-dawn", title: "Dawn Circuits", daysAgo: 20, sections: [] },
];

function ownerThreads(loupistId: string, homeChatId = "owner-chat-home"): ChatThread[] {
  const thread = (id: string, title: string, daysAgo: number, extra: Partial<ChatThread> = {}): ChatThread => ({
    id, loupist_id: loupistId, title, updated_at: new Date(at(daysAgo)).toISOString(), use_memory: true, update_memory: true, messages: [], ...extra });
  return [
    thread(homeChatId, "", 1, { home: true }),
    thread("owner-chat-orders-1", "반도체 장비 수주 점검", 2),
    thread("owner-chat-orders-2", "반도체 장비 수주 점검", 3),
    thread("owner-chat-untitled", "", 3, { messages: [{ id: "owner-request", role: "user", status: "complete", content: "미즈하라 전기 3분기 실적 요약해 줘", created_at: new Date(at(3)).toISOString() }] }),
    thread("owner-chat-dividend", "배당 성장주 비교", 5),
  ];
}

const section = (key: string, markdown: string, updatedAtMs: number, extra: Partial<SectionView> = {}): SectionView => ({
  key, heading: (key[0]!.toUpperCase() + key.slice(1)).replaceAll("-", " "), markdown, digest: `digest-${key}`, basis: { refs: [] }, chip: "none", origin: "loupist", contested: false, contestedClaimIds: [], updatedAtMs, ...extra });

function pageOf(recordId: string, kind: Exclude<LensKind, "principle" | "idea">, title: string, summary: string, sections: SectionView[], updatedAtMs: number): PageView {
  return { recordId, revisionId: `${recordId}-rev`, revisionDigest: digest, kind, title, archived: false, paused: false, learned: true, createdAtMs: updatedAtMs, updatedAtMs,
    body: { kind, summary, sections }, suggestedSections: [], anchors: [], links: [], backlinks: [],
    history: sections.slice(0, 1).map(item => ({ opId: `${recordId}-op`, op: "put" as const, outcome: "added", key: item.key, origin: "turn" as const, createdAtMs: updatedAtMs })) };
}

function installOwnerLens(bridge: MockLoupistBridge, loupistId: string, homeChatId?: string) {
  const principle: Principle = { recordId: "owner-principle", revisionId: "owner-principle-rev", loupistId, statement: OWNER_PRINCIPLE,
    origin: "chat", originChatId: "owner-chat-dividend", createdAtMs: at(3), updatedAtMs: at(3), archived: false };
  const pages = new Map<string, PageView>([
    pageOf("owner-method", "method", OWNER_METHOD, METHOD_SUMMARY, [
      section("use-when", "AI 뉴스로 주가가 크게 움직인 날, 메모리 수요가 실제로 바뀌었는지 판단할 때 씁니다.", at(1)),
      section("steps", "1. 주가 움직임과 같은 주의 수주·재고 자료를 나란히 놓습니다.\n2. 가격 인상 공지가 계약 가격인지 현물 가격인지 나눕니다.\n3. 가동률 자료가 없으면 결론을 미룹니다.", at(1)),
      section("limits", "분기 자료가 나오기 전에는 방향만 말할 수 있습니다.", at(1)),
    ], at(1)),
    ...OWNER_TOPICS.map(topic => pageOf(topic.id, "subject", topic.title, topic.summary ?? "",
      topic.sections.map(([key, markdown]) => section(key, markdown, at(topic.daysAgo), key === topic.contested ? { contested: true, contestedClaimIds: ["owner-claim"], sinceMs: at(2) } : {})), at(topic.daysAgo))),
  ].map(page => [page.recordId, page]));
  const paused = new Set<string>();
  const usage: MemoryUsage[] = [
    { recordId: principle.recordId, usedCount: 18, lastUsedAtMs: at(1), usedIn: ownerThreads(loupistId, homeChatId).map((thread, index) => ({ chatId: thread.id, atMs: at(index + 1) })) },
    { recordId: "owner-method", usedCount: 3, lastUsedAtMs: at(2), usedIn: [{ chatId: "owner-chat-orders-1", atMs: at(2) }] },
  ];
  const revision = { revisionDigest: digest, readOnly: false, indexingState: "snapshot_only" as const, objects: [] };
  const principleView = (): PageView => ({ recordId: principle.recordId, revisionId: principle.revisionId, revisionDigest: digest, kind: "principle", title: principle.title ?? principle.statement,
    archived: principle.archived, paused: paused.has(principle.recordId), learned: false, createdAtMs: principle.createdAtMs, updatedAtMs: principle.updatedAtMs,
    body: { kind: "principle", statement: principle.statement, why: principle.why ?? "", example: principle.example ?? "", origin: principle.origin },
    suggestedSections: [], anchors: [], links: [], backlinks: [], history: [] });

  bridge.principleList = async request => structuredClone(principle.archived && !request.includeArchived ? [] : [principle]);
  bridge.principleArchive = async request => { principle.archived = request.archived; principle.updatedAtMs = OWNER_LENS_NOW; return structuredClone(principle); };
  bridge.principleUpdate = async request => {
    Object.assign(principle, { statement: request.statement ?? principle.statement, why: request.why ?? principle.why, example: request.example ?? principle.example, revisionId: `${principle.revisionId}+`, updatedAtMs: OWNER_LENS_NOW });
    return structuredClone(principle);
  };
  bridge.knowledgeCatalog = async (): Promise<KnowledgeCatalog> => ({ loupistId, worlds: [], sources: [],
    lenses: [...pages.values()].map(page => ({ ...revision, recordId: page.recordId, kind: "lens" as const, lensKind: page.kind, title: page.title, revisionId: page.revisionId,
      summary: page.body.kind === "principle" ? undefined : page.body.summary || undefined, learned: page.learned, updatedAtMs: page.updatedAtMs, archived: page.archived || undefined })) });
  bridge.knowledgeLensRead = async request => {
    const page = request.recordId === principle.recordId ? principleView() : pages.get(request.recordId);
    if (!page) throw new Error("Lens not found");
    return structuredClone({ ...page, paused: paused.has(page.recordId) });
  };
  bridge.knowledgeLensSearch = async ({ query }) => {
    const terms = query.toLocaleLowerCase().split(/\s+/u).filter(Boolean);
    return [...pages.values()].filter(page => !page.archived && terms.every(term => `${page.title} ${JSON.stringify(page.body)}`.toLocaleLowerCase().includes(term)))
      .map(page => ({ recordId: page.recordId, revisionId: page.revisionId, kind: page.kind, title: page.title, summary: page.body.kind === "principle" ? "" : page.body.summary, snippet: "" }));
  };
  bridge.knowledgeMemoryUsage = async () => structuredClone(usage);
  bridge.knowledgeMemoryControls = async () => ({ paused: [...paused], removed: [] });
  bridge.knowledgeLensPause = async request => { if (request.paused) paused.add(request.recordId); else paused.delete(request.recordId); return { paused: [...paused], removed: [] }; };
  bridge.knowledgeLensArchive = async request => { const page = pages.get(request.recordId); if (!page) throw new Error("Lens not found"); page.archived = request.archived; };
  bridge.learningReviewList = async () => [];
  bridge.knowledgeGrowthEvents = async () => ({ events: [], nextCursor: null });
  return { principle, pages, paused };
}

/** The Lens an owner could not read: a chat sentence as a principle, a method titled in another language, ten topics. */
async function ownerLens(setup?: (bridge: MockLoupistBridge, loupist: LoupistSummary) => void) {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const [loupist] = await bridge.loupistList();
  const store = installOwnerLens(bridge, loupist!.id);
  setup?.(bridge, loupist!);
  const handlers = { onOpenChat: vi.fn(), onOpenMap: vi.fn(), onOpenLink: vi.fn(), onOpenKnowledge: vi.fn(), onAsk: vi.fn() };
  const view = () => <TooltipProvider><MemoryPage bridge={bridge} loupist={loupist!} threads={ownerThreads(loupist!.id)} {...handlers} /></TooltipProvider>;
  return { bridge, loupist: loupist!, store, handlers, view, user: userEvent.setup() };
}
const group = async (name: string) => within(await screen.findByRole("region", { name }));
const row = (title: string) => screen.findByRole("button", { name: new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) });

it("explains every group in the order of what an investor asks, with no unexplained mark", async () => {
  const { view } = await ownerLens();
  const { container } = render(view());
  await row(OWNER_PRINCIPLE);
  expect(screen.getByText(/What this Loupist believes, how it works and what it has learned/)).toBeVisible();
  expect([...container.querySelectorAll("[data-lens-group]")].map(node => node.getAttribute("data-lens-group"))).toEqual(["principle", "perspective", "method", "subject", "idea", "standing-preferences"]);
  expect((await group("Your principles")).getByText("Rules you taught it. It follows them in every answer.")).toBeVisible();
  expect((await group("Methods")).getByText(/worked out from research and uses again/)).toBeVisible();
  expect((await group("Topics")).getByText("What it has learned about each company, sector or theme.")).toBeVisible();
  // A group with nothing says how it fills.
  expect((await group("Perspective")).getByText("Not written yet. It writes this as it learns how you invest.")).toBeVisible();
  expect((await group("Ideas")).getByText(/None yet\. It files one/)).toBeVisible();
  expect(container.querySelector(".memory-marker")).toBeNull();
  // The tab carries no bare count.
  expect(screen.getByRole("tab", { name: "Pages" })).toHaveTextContent(/^Pages$/);
});

it("opens a named principle by its title and keeps its original statement and message link", async () => {
  const { view, user, handlers, store } = await ownerLens();
  store.principle.title = "Cash flow confirmation";
  store.principle.statement = "Check operating cash flow before accepting reported earnings.";
  store.principle.originMessageId = "original-message";
  render(view());
  const item = await row("Cash flow confirmation");
  expect(item).toHaveAccessibleName(/^Cash flow confirmation, Your principle/);
  await user.click(item);
  const reader = within(screen.getByRole("complementary", { name: "Cash flow confirmation" }));
  expect(reader.getByRole("heading", { level: 2, name: "Cash flow confirmation" })).toHaveFocus();
  expect(reader.getByText(store.principle.statement)).toBeVisible();
  await user.click(reader.getByRole("button", { name: "Open “배당 성장주 비교”" }));
  expect(handlers.onOpenChat).toHaveBeenCalledWith("owner-chat-dividend", "original-message");
  fireEvent.change(screen.getByRole("searchbox", { name: "Search the Lens" }), { target: { value: "operating cash" } });
  expect(await row("Cash flow confirmation")).toBeVisible();
});

it("shows and edits only Bot preferences in Lens and localizes the empty group", async () => {
  const { bridge, loupist, view, user } = await ownerLens();
  const loupistId = loupist.id;
  bridge.botMemory.set(loupistId, [
    { id: "pref-a", kind: "preference", text: "Lead with figures", sinceMs: at(2), updatedMs: at(2) },
    { id: "decision-a", kind: "decision", text: "Wait on the basket", sinceMs: at(2), updatedMs: at(2) },
  ]);
  const update = vi.spyOn(bridge, "botMemoryUpdate");
  const forget = vi.spyOn(bridge, "botMemoryForget");
  render(view());
  const preferences = await group("Standing preferences");
  expect(await preferences.findByText("Lead with figures")).toBeVisible();
  expect(preferences.getByText(/They apply in Bot, research sessions, and scheduled runs/)).toBeVisible();
  expect(screen.queryByText("Wait on the basket")).toBeNull();
  expect((await group("Your principles")).queryByText("Lead with figures")).toBeNull();

  await user.click(preferences.getByRole("button", { name: "Edit" }));
  const text = preferences.getByRole("textbox", { name: "Entry text" });
  await user.clear(text);
  await user.type(text, "Put figures in a table");
  await user.click(preferences.getByRole("button", { name: "Save" }));
  expect(update).toHaveBeenCalledWith({ loupistId, id: "pref-a", text: "Put figures in a table" });
  expect(await preferences.findByText("Put figures in a table")).toBeVisible();

  try {
    await act(async () => { await i18n.changeLanguage("ko"); });
    const korean = await group("작업 선호");
    await user.click(korean.getByRole("button", { name: "잊기" }));
    expect(forget).toHaveBeenCalledWith({ loupistId, id: "pref-a" });
    expect(await korean.findByText("저장된 작업 선호가 없습니다. 봇에게 원하는 작업 방식을 말하면 여기에 표시됩니다.")).toBeVisible();
    expect((await bridge.botMemoryList({ loupistId })).map(entry => entry.id)).toEqual(["decision-a"]);
  } finally {
    await act(async () => { await i18n.changeLanguage("en"); });
  }
  expect(preferences.getByText("No standing preferences yet. Tell Bot how you'd like it to work.")).toBeVisible();
});

it("gives a row with a summary and a row without one the same shape, and says a state in words", async () => {
  const { view, user } = await ownerLens();
  render(view());
  const topics = await group("Topics");
  const withSummary = await row("Norvane Software");
  // One line of the summary, without the note's date stamp and without the rest of the note.
  expect(within(withSummary).getByText("구독 갱신율 91%로 유지. FY2027 가이던스 리셋 여부는 다음 분기 콜에서 확인 필요.")).toBeVisible();
  expect(withSummary).not.toHaveTextContent("2026-10-24");
  expect(withSummary).toHaveTextContent("Changed Oct 24");
  // No summary: the page's sections, once its read arrives.
  await waitFor(async () => expect(await row("Calloway Cloud")).toHaveTextContent("Overview · Views"));
  expect(await row("한울정밀")).toHaveAccessibleName(/Topic, Needs review, Changed Oct 21/);
  await user.click(await row("한울정밀"));
  const reader = within(await screen.findByRole("complementary", { name: "한울정밀 — 증설과 이익률" }));
  // The reader says the row's state in the same words.
  expect(await reader.findByText(/Needs review/)).toBeVisible();
  // Ten topics: the eight newest, then all on request; a page with nothing written says so.
  expect(topics.getAllByTestId("memory-row")).toHaveLength(8);
  await user.click(topics.getByRole("button", { name: "Show all 10" }));
  expect(topics.getAllByTestId("memory-row")).toHaveLength(OWNER_TOPICS.length);
  await waitFor(async () => expect(await row("Dawn Circuits")).toHaveTextContent("Nothing written yet"));
  await user.click(screen.getByRole("radio", { name: "Name" }));
  expect(topics.getAllByTestId("memory-row")[0]).toHaveTextContent("Calloway Cloud");
  // A principle is named by what it is and when it was taught.
  expect(await row(OWNER_PRINCIPLE)).toHaveAccessibleName(/Your principle, Taught Oct 25$/);
});

it("shows a principle's content once, the conversations that consulted it by name, and no count", async () => {
  const { view, user, handlers } = await ownerLens();
  render(view());
  await user.click(await row(OWNER_PRINCIPLE));
  const reader = within(screen.getByRole("complementary", { name: OWNER_PRINCIPLE }));
  expect(reader.getByRole("heading", { level: 2, name: OWNER_PRINCIPLE })).toHaveFocus();
  expect(reader.getAllByText(OWNER_PRINCIPLE)).toHaveLength(1);
  expect(reader.queryByText("View Markdown")).toBeNull();
  expect(reader.getByText("Last consulted for an answer on Oct 27")).toBeVisible();
  const consulted = within(reader.getByRole("region", { name: "Consulted in" }));
  const links = consulted.getAllByRole("button");
  // The home Thread, two conversations with one title told apart by time, one named from its request.
  expect(links.map(link => link.textContent)).toEqual(["Bot", "반도체 장비 수주 점검", "반도체 장비 수주 점검", "미즈하라 전기 3분기 실적 요약해 줘", "배당 성장주 비교"]);
  const times = consulted.getAllByRole("listitem").map(item => item.querySelector("small")!.textContent);
  expect(times[1]).not.toBe(times[2]);
  expect(reader.queryByText(/18/)).toBeNull();
  expect(reader.queryByText(/Counted once/)).toBeNull();
  await user.click(links[3]!);
  expect(handlers.onOpenChat).toHaveBeenCalledWith("owner-chat-untitled");
  await user.click(reader.getByRole("button", { name: "Open “배당 성장주 비교”" }));
  expect(handlers.onOpenChat).toHaveBeenLastCalledWith("owner-chat-dividend");
});

it("makes Edit the first action on a principle and keeps asking and the Markdown under More", async () => {
  const { view, user, handlers, bridge } = await ownerLens();
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  const update = vi.spyOn(bridge, "principleUpdate");
  render(view());
  await user.click(await row(OWNER_PRINCIPLE));
  const reader = within(screen.getByRole("complementary", { name: OWNER_PRINCIPLE }));
  const actions = reader.getAllByRole("button").filter(button => button.hasAttribute("data-lens-action")).map(button => button.getAttribute("data-lens-action"));
  expect(actions).toEqual(["edit", "pause", "remove", "more"]);
  expect(reader.queryByRole("button", { name: "Ask Bot to revise" })).toBeNull();
  await user.click(reader.getByRole("button", { name: "More actions" }));
  await user.click(await screen.findByRole("menuitem", { name: "Copy as Markdown" }));
  expect(writeText).toHaveBeenCalledWith(OWNER_PRINCIPLE);
  expect(await reader.findByText("Copied as Markdown.")).toBeVisible();
  await user.click(reader.getByRole("button", { name: "More actions" }));
  await user.click(await screen.findByRole("menuitem", { name: "Ask Bot to revise" }));
  expect(handlers.onAsk).toHaveBeenCalledWith(expect.objectContaining({ recordId: "owner-principle", kind: "lens" }));
  await user.click(reader.getByRole("button", { name: "Edit" }));
  const form = within(await screen.findByTestId("principle-form"));
  await user.type(form.getAllByRole("textbox")[1]!, "Quotes there are the exchange's own.");
  await user.click(form.getByRole("button", { name: /Save/ }));
  await waitFor(() => expect(update).toHaveBeenCalled());
});

it("leaves an item out of answers in words, keeps it so on a new visit, and turns it back on", async () => {
  const { view, user, store } = await ownerLens();
  const first = render(view());
  await user.click(await row(OWNER_PRINCIPLE));
  let reader = within(screen.getByRole("complementary", { name: OWNER_PRINCIPLE }));
  const pause = reader.getByRole("button", { name: "Leave out of answers" });
  await user.hover(pause);
  expect((await screen.findAllByText("Keeps this here but your Loupist stops consulting it. You can turn it back on at any time."))[0]).toBeInTheDocument();
  await user.click(pause);
  expect(await reader.findByRole("button", { name: "Use in answers again" })).toHaveAttribute("aria-pressed", "true");
  expect(reader.getByRole("status")).toHaveTextContent("Left out of answers. Your Loupist will not consult this until you turn it back on.");
  expect(await row(OWNER_PRINCIPLE)).toHaveAccessibleName(/Your principle, Left out of answers, Taught/);
  expect(store.paused.has("owner-principle")).toBe(true);
  // A new visit reads the host again.
  first.unmount();
  render(view());
  expect(await row(OWNER_PRINCIPLE)).toHaveAccessibleName(/Left out of answers/);
  await user.click(await row(OWNER_PRINCIPLE));
  reader = within(screen.getByRole("complementary", { name: OWNER_PRINCIPLE }));
  await user.click(reader.getByRole("button", { name: "Use in answers again" }));
  await waitFor(async () => expect(await row(OWNER_PRINCIPLE)).not.toHaveAccessibleName(/Left out of answers/));
});

it("removes an item with Undo, keeps it under Removed, and restores it from there", async () => {
  const { view, user } = await ownerLens();
  render(view());
  await user.click(await row(OWNER_METHOD));
  const reader = within(await screen.findByRole("complementary", { name: OWNER_METHOD }));
  await user.click(await reader.findByRole("button", { name: "Remove from Lens" }));
  const notice = await screen.findByText(`Removed “${OWNER_METHOD}” from the Lens. It is kept under Removed.`);
  expect(notice.closest("[role=status]")).not.toBeNull();
  expect((await group("Methods")).getByText("None yet. It works these out as it researches.")).toBeVisible();
  await user.click(within(notice.closest("[role=status]") as HTMLElement).getByRole("button", { name: "Undo" }));
  expect(await row(OWNER_METHOD)).toBeVisible();
  expect(screen.queryByText(/It is kept under Removed/)).toBeNull();
  // Later: the Removed group restores it.
  await user.click(await row(OWNER_METHOD));
  await user.click(await within(await screen.findByRole("complementary", { name: OWNER_METHOD })).findByRole("button", { name: "Remove from Lens" }));
  const removed = await group("Removed");
  await user.click(removed.getByRole("button", { name: "Removed (1)" }));
  expect(removed.getByText(OWNER_METHOD)).toBeVisible();
  await user.click(removed.getByRole("button", { name: `Restore ${OWNER_METHOD}` }));
  expect(await row(OWNER_METHOD)).toBeVisible();
  expect(screen.queryByRole("region", { name: "Removed" })).toBeNull();
});

it("reads a page's content first, offers its stopping actions after it, and interlocks them while editing a section", async () => {
  const { view, user } = await ownerLens();
  render(view());
  await user.click(await row(OWNER_METHOD));
  const reader = within(await screen.findByRole("complementary", { name: OWNER_METHOD }));
  expect(await reader.findByRole("heading", { level: 2, name: OWNER_METHOD })).toBeVisible();
  expect(reader.getByText(/AI 관련 주가 움직임과 실제 메모리 수요 증거를 나누어 봅니다/)).toBeVisible();
  expect(reader.getByText(/가동률 자료가 없으면 결론을 미룹니다/)).toBeVisible();
  expect(reader.getByText("Last consulted for an answer on Oct 26")).toBeVisible();
  expect(reader.getByRole("button", { name: "Ask Bot to revise" })).toBeVisible();
  const pause = reader.getByRole("button", { name: "Leave out of answers" });
  const remove = reader.getByRole("button", { name: "Remove from Lens" });
  expect(pause).toBeEnabled();
  expect(remove).toBeEnabled();
  expect(reader.queryByText("View Markdown")).toBeNull();
  // Opening an inline section editor disables page-level stopping actions so they cannot race.
  await user.click(reader.getAllByRole("button", { name: /^Edit / })[0]!);
  expect(pause).toBeDisabled();
  expect(remove).toBeDisabled();
  await user.click(reader.getByRole("button", { name: "Cancel" }));
  expect(pause).toBeEnabled();
  expect(remove).toBeEnabled();
});

it("says what matches nothing and clears the search", async () => {
  const { view, user } = await ownerLens();
  render(view());
  await row(OWNER_PRINCIPLE);
  await user.type(screen.getByRole("searchbox", { name: "Search the Lens" }), "zzz");
  const none = await screen.findByText("Nothing in the Lens matches “zzz”.");
  expect(screen.queryByRole("region", { name: "Your principles" })).toBeNull();
  await user.click(within(none.closest("[role=status]") as HTMLElement).getByRole("button", { name: "Clear search" }));
  expect(await row(OWNER_PRINCIPLE)).toBeVisible();
  // A match shows in its group, without the explanation.
  await user.type(screen.getByRole("searchbox", { name: "Search the Lens" }), "lithium");
  expect(await row("Kestrel Lithium")).toBeVisible();
  await waitFor(() => expect(screen.queryByRole("region", { name: "Your principles" })).toBeNull());
  expect(screen.queryByText("What it has learned about each company, sector or theme.")).toBeNull();
});

it("moves between rows across groups with the arrow keys", async () => {
  const { view, user } = await ownerLens();
  render(view());
  (await row(OWNER_PRINCIPLE)).focus();
  await user.keyboard("{ArrowDown}");
  expect(await row(OWNER_METHOD)).toHaveFocus();
  await user.keyboard("{ArrowDown}");
  expect(screen.getAllByTestId("memory-row")[2]).toHaveFocus();
  await user.keyboard("{ArrowUp}{ArrowUp}");
  expect(await row(OWNER_PRINCIPLE)).toHaveFocus();
});

it("reads the rows' pages at most four at a time", async () => {
  let running = 0, most = 0;
  const { view } = await ownerLens(bridge => {
    const read = bridge.knowledgeLensRead.bind(bridge);
    bridge.knowledgeLensRead = async request => {
      most = Math.max(most, ++running);
      await new Promise(resolve => setTimeout(resolve, 5));
      try { return await read(request); } finally { running--; }
    };
  });
  render(view());
  await waitFor(async () => expect(await row("Rheinfeld Antriebe")).toBeVisible());
  await waitFor(async () => expect(await row("Calloway Cloud")).toHaveTextContent("Overview · Views"));
  await waitFor(() => expect(running).toBe(0));
  expect(most).toBeLessThanOrEqual(4);
  expect(most).toBeGreaterThan(1);
});

it("shows a new Loupist every group, how each fills, and Add principle, with nothing to search", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const [loupist] = await bridge.loupistList();
  bridge.principleList = async () => [];
  bridge.knowledgeCatalog = async () => ({ loupistId: loupist!.id, worlds: [], lenses: [], sources: [] });
  bridge.knowledgeGrowthEvents = async () => ({ events: [], nextCursor: null });
  bridge.learningReviewList = async () => [];
  const handlers = { onOpenChat: vi.fn(), onOpenMap: vi.fn(), onOpenLink: vi.fn(), onOpenKnowledge: vi.fn(), onAsk: vi.fn() };
  render(<TooltipProvider><MemoryPage bridge={bridge} loupist={loupist!} threads={[]} {...handlers} /></TooltipProvider>);
  const principles = await group("Your principles");
  expect(principles.getByText("None yet. Tell it a rule in a chat, or add one here.")).toBeVisible();
  expect(principles.getByRole("button", { name: "+ Add principle" })).toBeVisible();
  expect((await group("Topics")).getByText("None yet. Ask about a company or a topic and its notes appear here.")).toBeVisible();
  expect(screen.queryByRole("searchbox")).toBeNull();
  expect(screen.queryByRole("radiogroup", { name: "Order" })).toBeNull();
  await userEvent.setup().click(screen.getByRole("tab", { name: "History" }));
  expect(await screen.findByText(/Nothing has changed yet/)).toBeVisible();
});

it("shows no skeleton for a fast load, one for a slow load, and Try again after a failure", async () => {
  vi.useFakeTimers();
  try {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const [loupist] = await bridge.loupistList();
    let release!: (fail: boolean) => void;
    const calls = vi.fn();
    bridge.principleList = () => { calls(); return calls.mock.calls.length > 1 ? Promise.resolve([]) : new Promise((resolve, reject) => { release = fail => fail ? reject(new Error("offline")) : resolve([]); }); };
    const handlers = { onOpenChat: vi.fn(), onOpenMap: vi.fn(), onOpenLink: vi.fn(), onOpenKnowledge: vi.fn(), onAsk: vi.fn() };
    render(<TooltipProvider><MemoryPage bridge={bridge} loupist={loupist!} threads={[]} {...handlers} /></TooltipProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(screen.queryByRole("status", { name: "Loading the Lens" })).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(screen.getByRole("status", { name: "Loading the Lens" })).toBeInTheDocument();
    await act(async () => { release(true); await vi.advanceTimersByTimeAsync(10); });
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t load the Lens.");
    expect(screen.queryByRole("status", { name: "Loading the Lens" })).toBeNull();
    await act(async () => { screen.getByRole("button", { name: "Try again" }).click(); await vi.advanceTimersByTimeAsync(50); });
    expect(screen.getByRole("region", { name: "Your principles" })).toBeInTheDocument();
  } finally { vi.useRealTimers(); }
});

it("says what a failed change means, never the host's message, and reads a changed page again", async () => {
  const { bridge, view, user } = await ownerLens();
  const fail = (code: string) => Object.assign(new Error(`${code}: lens rec_owner-method revision rev_9f2 is not current (internal)`), { code });
  bridge.knowledgeLensPause = vi.fn().mockRejectedValueOnce(fail("revision_conflict")).mockRejectedValueOnce(fail("not_found")).mockRejectedValueOnce(fail("sqlite"));
  render(view());
  await user.click(await row(OWNER_METHOD));
  const reader = within(await screen.findByRole("complementary", { name: OWNER_METHOD }));
  const pause = await reader.findByRole("button", { name: "Leave out of answers" });
  for (const words of [/This changed since you opened it/, /no longer in the Lens/, /^Couldn’t make that change\. Try again\.$/]) {
    await user.click(pause);
    expect(await reader.findByRole("alert")).toHaveTextContent(words);
    expect(reader.getByRole("alert")).not.toHaveTextContent(/rec_|rev_|revision_conflict|internal|not_found|sqlite/);
  }
  // Forgetting a section that changed elsewhere reads the page again in place.
  const read = vi.spyOn(bridge, "knowledgeLensRead");
  bridge.memorySectionForget = vi.fn().mockRejectedValue(fail("revision_conflict"));
  const before = read.mock.calls.length;
  await user.click(reader.getAllByRole("button", { name: /^Forget / })[0]!);
  expect(await reader.findByText(/This changed since you opened it/)).toBeVisible();
  await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(before));
  expect(reader.getByRole("heading", { level: 2, name: OWNER_METHOD })).toBeVisible();
});

it("copies the page on screen after an edit, Forget, and Undo", async () => {
  const { view, user, bridge, store } = await ownerLens();
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  const edited = "Edited limit: wait for the filing.";
  let removed: SectionView | undefined;
  bridge.lensSectionEdit = async request => {
    const page = store.pages.get(request.recordId);
    if (!page || page.body.kind === "principle") return;
    const target = page.body.sections.find(item => item.key === request.sectionKey);
    if (target) target.markdown = request.markdown;
  };
  bridge.memorySectionForget = async request => {
    const page = store.pages.get(request.recordId)!;
    if (page.body.kind === "principle") throw new Error("no section");
    removed = page.body.sections.find(item => item.key === request.key);
    page.body.sections = page.body.sections.filter(item => item.key !== request.key);
    page.history = [{ opId: "forgot-limits", op: "retire", outcome: "retired", key: request.key, sectionHeading: removed?.heading, origin: "user", createdAtMs: OWNER_LENS_NOW }, ...page.history];
    return structuredClone(page);
  };
  bridge.memoryOpUndo = async () => {
    const page = store.pages.get("owner-method")!;
    if (page.body.kind !== "principle" && removed && !page.body.sections.some(item => item.key === removed!.key)) page.body.sections = [...page.body.sections, removed];
    return structuredClone(page);
  };
  const copy = async (reader: ReturnType<typeof within>) => {
    writeText.mockClear();
    await user.click(reader.getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Copy as Markdown" }));
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    return writeText.mock.calls.at(-1)![0] as string;
  };
  render(view());
  await user.click(await row(OWNER_METHOD));
  const reader = within(await screen.findByRole("complementary", { name: OWNER_METHOD }));
  await user.click(await reader.findByRole("button", { name: "Edit Limits" }));
  const editor = within(reader.getByRole("form", { name: "Edit Limits" }));
  await user.clear(editor.getByRole("textbox", { name: "Section text" }));
  await user.type(editor.getByRole("textbox", { name: "Section text" }), edited);
  await user.click(editor.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(reader.getByText(edited)).toBeVisible());
  expect(await copy(reader)).toContain(edited);
  expect(writeText.mock.calls[0]![0]).not.toContain("분기 자료가 나오기 전에는 방향만 말할 수 있습니다.");
  await user.click(reader.getByRole("button", { name: "Forget Limits" }));
  await waitFor(() => expect(reader.queryByRole("heading", { name: "Limits" })).toBeNull());
  expect(await copy(reader)).not.toContain("## Limits");
  await user.click(reader.getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(reader.getByRole("heading", { name: "Limits" })).toBeVisible());
  expect(await copy(reader)).toContain(edited);
});

it("keeps a learned method's Archive shut while a section draft is open", async () => {
  const { view, user, bridge } = await ownerLens();
  bridge.learningReviewList = async () => [{ reviewId: "review-method", status: "created", lensRecordId: "owner-method", evidenceCount: 2, createdAtMs: at(1) }];
  const archive = vi.spyOn(bridge, "knowledgeLensArchive");
  render(view());
  await user.click(await row(OWNER_METHOD));
  const reader = within(await screen.findByRole("complementary", { name: OWNER_METHOD }));
  const trigger = await reader.findByRole("button", { name: "Archive" });
  expect(trigger).toBeEnabled();
  await user.click(reader.getAllByRole("button", { name: /^Edit / })[0]!);
  expect(reader.getByRole("button", { name: "Remove from Lens" })).toBeDisabled();
  expect(reader.getByRole("button", { name: "Archive" })).toBeDisabled();
  await user.click(reader.getByRole("button", { name: "Cancel" }));
  await user.click(reader.getByRole("button", { name: "Archive" }));
  expect(reader.getByText("Archive this method? Your Loupist will stop using it.")).toBeVisible();
  await user.click(reader.getAllByRole("button", { name: /^Edit / })[0]!);
  const confirm = reader.getByRole("button", { name: "Archive" });
  expect(confirm).toBeDisabled();
  expect(reader.getByRole("button", { name: "Remove from Lens" })).toBeDisabled();
  fireEvent.click(confirm);
  expect(archive).not.toHaveBeenCalled();
});

it("leaves a newer Lens open when an earlier removal finishes", async () => {
  const { view, user, bridge } = await ownerLens();
  let finish!: () => void;
  const archive = bridge.knowledgeLensArchive.bind(bridge);
  bridge.knowledgeLensArchive = async request => { await new Promise<void>(resolve => { finish = resolve; }); return archive(request); };
  const { container } = render(view());
  await user.click(await row(OWNER_METHOD));
  await user.click(await within(screen.getByTestId("memory-reader")).findByRole("button", { name: "Remove from Lens" }));
  await user.click(screen.getByTestId("memory-reader-back"));
  await user.click(await row(OWNER_PRINCIPLE));
  expect(container.querySelector(".memory-page")).toHaveAttribute("data-reader-open");
  await act(async () => { finish(); });
  expect(container.querySelector(".memory-page")).toHaveAttribute("data-reader-open");
  expect(screen.getByRole("complementary", { name: OWNER_PRINCIPLE })).toBeVisible();
  expect(screen.getByText(`Removed “${OWNER_METHOD}” from the Lens. It is kept under Removed.`)).toBeVisible();
});

it("translates a mounted row preview when the interface language changes", async () => {
  const { view } = await ownerLens();
  render(view());
  const item = await row("Calloway Cloud");
  await waitFor(() => expect(item).toHaveTextContent("Overview · Views"));
  try {
    await act(async () => { await i18n.changeLanguage("ko"); });
    expect(screen.getByRole("region", { name: "주제" })).toBeVisible();
    expect(item).toHaveTextContent(`${i18n.t("knowledge:pageReader.sectionHeading.overview")} · ${i18n.t("knowledge:pageReader.sectionHeading.views")}`);
    expect(item).not.toHaveTextContent("Overview · Views");
  } finally {
    await act(async () => { await i18n.changeLanguage("en"); });
  }
});

it("collapses a group with Show fewer while keeping a selected row past the preview", async () => {
  const { view, user } = await ownerLens();
  render(view());
  const topics = await group("Topics");
  await user.click(topics.getByRole("button", { name: "Show all 10" }));
  const last = topics.getAllByTestId("memory-row")[9]!;
  const title = last.querySelector("strong")!.textContent!;
  await user.click(last);
  await user.click(topics.getByRole("button", { name: "Show fewer" }));
  expect(topics.getAllByTestId("memory-row")).toHaveLength(8);
  expect(topics.getByRole("button", { name: "Show all 10" })).toBeVisible();
  expect(topics.getByRole("button", { current: true })).toHaveTextContent(title);
});
