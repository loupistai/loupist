/**
 * Bot as a conversation (owner redesign, area D): the greeting, the one-line working
 * state and a short answer, with the prototype's followed assets. Figures are
 * illustrative; each tile is the stored price a saved read last replayed
 * (`watchlist_quotes`), with the date and provider the result stated.
 */
import { MIN_VISIT_MS, recordVisit } from "../../app/loupistVisit";
import { mockAssetId, mockSavedRead } from "../../bridge/mock/assets";
import type { ChatEvidenceRef, ChatMessage } from "../../contracts/chat";
import { FIXTURE_TIME, prepareFixture, PreviewBridge, previewKo } from "../fixtures";
import { base, select, submitPrompt, until, type PreviewScenario } from "./kit";

const LOUPIST = "loupist-quality";

/**
 * The prototype's four followed assets, named in the interface language. Three have a stored
 * price as its provider stated it: a day, a time, and one without a currency; Tesla has none yet.
 */
function followPrototypeAssets(bridge: PreviewBridge) {
  const ko = previewKo();
  const day = new Date(FIXTURE_TIME - 86_400_000).toISOString().slice(0, 10);
  const quoted = new Date(FIXTURE_TIME - 25 * 60_000).toISOString();
  for (const [ticker, exchange, local, english, price] of [
    ["NVDA", "US", "엔비디아", "NVIDIA", { value: 162.85, date: day, currency: "USD", provider: "yfinance" }],
    ["005930", "KS", "삼성전자", "Samsung Electronics", { value: 112_400, date: quoted, currency: "KRW", provider: "krx" }],
    ["000660", "KS", "SK하이닉스", "SK hynix", { value: 618_000, date: day, currency: null, provider: "kis" }],
    ["TSLA", "US", "테슬라", "Tesla", null],
  ] as const) {
    const assetId = mockAssetId(english);
    bridge.assets.installAsset({ assetId, name: ko ? local : english, ticker, exchange });
    if (price) bridge.assets.installPrice(LOUPIST, assetId, { price: { ...price, currencySource: price.currency ? "result" : "none", sourceUrl: null, dataset: { dataset_id: ticker, revision: 1, digest: "preview" } }, savedRead: mockSavedRead("ready") });
  }
}

async function prepareGreeting(bridge: PreviewBridge, visited = true) {
  await prepareFixture(bridge);
  followPrototypeAssets(bridge);
  // Last here two days ago. The answer scenario has no earlier visit,
  // so no "since you were last here" news follows the answer.
  const lastSeenAtMs = FIXTURE_TIME - 2 * 86_400_000;
  if (visited) recordVisit(LOUPIST, lastSeenAtMs - MIN_VISIT_MS, lastSeenAtMs);
}

const QUOTE_ID = `ev_${"c".repeat(32)}`;

/** The price read the answer cites, as Rust keeps it. */
function quoteEvidence(): ChatEvidenceRef {
  return {
    id: QUOTE_ID, title: previewKo() ? "엔비디아 일별 종가 · yfinance" : "NVIDIA daily closes · yfinance", kind: "original", url: "https://finance.yahoo.com/quote/NVDA/history",
    provider: "yfinance", tool_name: "equity_price_historical", retrieved_at: new Date(FIXTURE_TIME).toISOString(), published_at: new Date(FIXTURE_TIME).toISOString().slice(0, 10),
    excerpt: "Close 162.85; previous close 166.19; change -2.01%; close Nov 4 200.13.", excerpt_truncated: false, content_sha256: "c".repeat(64), warnings: [],
  };
}

/** A quick answer: three formal sentences, each figure linked to the read it came from. */
function shortAnswer(): ChatMessage[] {
  const ko = previewKo();
  const link = (text: string) => `[${text}](#evidence-${QUOTE_ID})`;
  const content = ko
    ? `엔비디아는 직전 거래일 ${link("162.85달러")}에 마감했습니다. 하루 ${link("2.01%")} 하락했고, 11월 4일 이후로는 ${link("18.6%")} 내렸습니다. 하락 원인으로 확인된 회사 뉴스는 없습니다.`
    : `NVIDIA closed at ${link("$162.85")} in the last session. It fell ${link("2.01%")} on the day and is down ${link("18.6%")} since Nov 4. No company news was found that explains the drop.`;
  const texts = ko ? ["162.85달러", "2.01%", "18.6%"] : ["$162.85", "2.01%", "18.6%"];
  const asked = new Date(FIXTURE_TIME - 5 * 60_000);
  return [
    { id: "bot-question", role: "user", status: "complete", created_at: asked.toISOString(), content: ko ? "엔비디아 현황을 가격, 실적, 뉴스 중심으로 간단히 알려 줘." : "Where does NVIDIA stand? Give me the price, results and news in brief." },
    { id: "bot-answer", role: "assistant", status: "complete", created_at: new Date(asked.getTime() + 9_000).toISOString(), content,
      evidence_refs: [quoteEvidence()],
      // The change since Nov 4 is not in the read as written: it draws as a number to check, never as sourced.
      number_checks: texts.map((text, index) => ({ link_index: index, text, evidence_id: QUOTE_ID, kind: "passage" as const, status: index === 2 ? "not_found" as const : "matched" as const })),
      progress: { startedAtMs: asked.getTime(), finishedAtMs: asked.getTime() + 9_000, items: [
        { id: "bot-step-price", kind: "tool", toolName: "mcp__openbb__equity_price_historical", category: "finance", operation: "read", action: "Read price history", target: "NVDA", status: "succeeded", href: null, startedAtMs: asked.getTime() + 500, finishedAtMs: asked.getTime() + 2_400, resultIds: [QUOTE_ID] },
      ] } },
  ];
}

/** A reply in flight on its first read, with no text yet. */
function workingRun(bridge: PreviewBridge) {
  bridge.chatSend = async (request, observer) => {
    const run_id = request.run_id;
    observer({ type: "started", run_id });
    observer({ type: "progress", run_id, sequence: 1, progress: { startedAtMs: Date.now() - 4_000, items: [
      { id: "bot-step-price", kind: "tool", toolName: "mcp__openbb__equity_price_historical", category: "finance", operation: "read", action: "Read price history", target: "NVDA", status: "running", href: null, startedAtMs: Date.now() - 2_000, finishedAtMs: null },
    ], finishedAtMs: null } });
    observer({ type: "phase", run_id, phase: "tool" });
    return { run_id };
  };
}

export const botScenarios: PreviewScenario[] = [
  { ...base("bot-greeting", "Bot greets: questions to ask, and each followed asset's stored price with its stated date and provider", () => select('.bot-greeting[aria-busy="false"] .bot-tiles li:nth-child(3) .bot-tile-foot')),
    setup: prepareGreeting },
  { ...base("bot-working", "Bot works: one quiet line by the face, which opens the activity", () => select('[data-bot-message] .bot-working[data-kind="step"]'), async root => {
    await submitPrompt(root, previewKo() ? "엔비디아 현황을 가격, 실적, 뉴스 중심으로 간단히 알려 줘." : "Where does NVIDIA stand? Give me the price, results and news in brief.");
    await until(() => select('[data-bot-message] .bot-working[data-kind="step"]'), "The working line did not appear");
  }), setup: async bridge => { await prepareGreeting(bridge); workingRun(bridge); } },
  { ...base("bot-answer", "Bot answers in three sentences; figures checked and sources open the activity", () => select('[data-bot-message] .bot-trace-open')),
    setup: async bridge => {
      await prepareGreeting(bridge, false);
      const original = bridge.loupistSelect.bind(bridge);
      bridge.loupistSelect = async loupistId => {
        const workspace = await original(loupistId);
        const home = workspace.threads.find(thread => thread.home);
        if (home) home.messages = shortAnswer();
        return workspace;
      };
    } },
  { ...base("bot-answer-footer-contract", "Bot answer with document artifact, verification bar, and saved graph relation chip", () => select('[data-bot-message] .answer-map-preview')),
    setup: async bridge => {
      await prepareGreeting(bridge, false);
      const ko = previewKo();
      let homeId = `home-${LOUPIST}`;
      const original = bridge.loupistSelect.bind(bridge);
      bridge.loupistSelect = async loupistId => {
        const workspace = await original(loupistId);
        const home = workspace.threads.find(thread => thread.home);
        if (home) {
          homeId = home.id;
          const messages = shortAnswer();
          const answer = messages[1]!;
          answer.artifact_refs = [{
            artifact_id: "art-doc-footer",
            revision: 1,
            kind: "markdown",
            title: ko ? "엔비디아 딥 리서치: Rubin 성장, 마진, 규제·지배구조" : "NVIDIA deep research: Rubin growth, margin, governance",
            digest: "digest-doc-footer-1",
          }];
          home.messages = messages;
        }
        return workspace;
      };
      const originalMap = bridge.knowledgeMap.bind(bridge);
      bridge.knowledgeMap = async request => {
        const map = await originalMap(request);
        return {
          ...map,
          nodes: [
            ...map.nodes,
            { id: "ent-footer-committee", kind: "entity", label: "Foreign Affairs Committee", entityType: "organization", noteCount: 1, claimCount: 1, factCount: 0, edgeCount: 1, degree: 1, watched: false },
            { id: "ent-footer-jensen", kind: "entity", label: ko ? "젠슨 황" : "Jensen Huang", entityType: "person", noteCount: 1, claimCount: 1, factCount: 0, edgeCount: 1, degree: 1, watched: false },
          ],
          edges: [
            ...map.edges,
            { id: "footer-rel-1", kind: "claim", source: "ent-footer-committee", target: "ent-footer-jensen", relation: "interviews", claimId: "footer-rel-1" },
          ],
        };
      };
      bridge.knowledgeGrowthEvents = async () => ({
        events: [{
          eventId: "footer-claim-1",
          loupistId: LOUPIST,
          originChatId: homeId,
          originMessageId: "bot-answer",
          atMs: FIXTURE_TIME - 60_000,
          kind: "claim_added",
          subjectId: "footer-rel-1",
          recordId: "footer-rel-1",
          actor: "loupist",
          summary: ko ? "Foreign Affairs Committee interviews 젠슨 황" : "Foreign Affairs Committee interviews Jensen Huang",
          beforeSummary: null,
          afterSummary: null,
        }],
        nextCursor: null,
      });
    } },
  { ...base("bot-intraday-check", "Review a one-shot intraday price alert in Bot", () => select(".message-schedule .trigger-review .message-schedule-actions button:not(:disabled)")),
    setup: async bridge => {
      await prepareGreeting(bridge, false);
      const ko = previewKo();
      const title = ko ? "삼성전자 주가 변동" : "Samsung Electronics price move";
      const terms = ko ? "기준가에서 2% 이상 움직이면 알림" : "Alert on a move of 2% from the baseline";
      const schedule = { kind: "interval" as const, every_minutes: 5 };
      const created = await bridge.scheduledTaskFromPreset({ loupistId: LOUPIST, preset: "price-move" });
      const task = { ...created, title, terms, prompt: terms, schedule, trigger: {
        ...created.trigger!, summary: terms, fire_once: true, args: { baseline: 187000, pct: 2, day: "2026-12-10" },
        arg_schema: { baseline: { format: "currency" as const, currency: "KRW" } },
        tools: [{ name: "kis_read", provider: "koreainvestment.market-data" }], reads_per_check: 1,
        expires_at_ms: Date.now() + 3_600_000,
        proposal_test: { today_met: false, today_outcome: "not_met" as const, today_reading: "", replay_mode: "single_day" as const,
          replayed: 0, unreplayed: 0, days: [], fired_on: [], reads: 1, scores: { previous_met: 0, next_met: 0, compared: 0, days: [] } },
      } };
      bridge.installScheduledTask(task);
      const original = bridge.loupistSelect.bind(bridge);
      bridge.loupistSelect = async id => {
        const workspace = await original(id);
        const home = workspace.threads.find(thread => thread.home);
        if (home) {
          const messages = shortAnswer();
          messages[0]!.content = terms;
          messages[1]!.content = title;
          messages[1]!.number_checks = undefined;
          messages[1]!.evidence_refs = [];
          messages[1]!.memory_update = undefined;
          messages[1]!.schedule_receipts = [{ task_id: task.id, title, revision: task.revision, action: "created", status: "paused",
            schedule, target: task.target, next_run_at_ms: null, use_memory: true, update_memory: false, awaiting_confirmation: true }];
          home.messages = messages;
        }
        return workspace;
      };
    } },
  ...[false, true].map((proposal): PreviewScenario => ({
    ...base(proposal ? "chat-learning-proposal" : "chat-learning-program-card",
      proposal ? "Expand a learning proposal and its subjects in Bot" : "Active learning program card in Bot with collapsed details",
      () => select(proposal ? ".learning-program-card .schedule-prompt button" : ".learning-program-card .message-schedule-status")),
    setup: async bridge => {
      await prepareGreeting(bridge, false);
      const ko = previewKo();
      const schedule = { kind: "weekly" as const, days: [2, 5], hour: 7, minute: 30, timezone: "Asia/Seoul" };
      const program = { depth: "standard" as const, scope: { connections: ["web"] as string[], web: true }, keeps: { sources: true, lens: true, asset_reads: false } };
      const budget = { soft: 38, hard: 50 };
      const subjects = proposal
        ? ["NVIDIA", "TSMC", "SK hynix", "Samsung Electronics", "ASML"].map(name => ({ name }))
        : [{ name: ko ? "렌즈" : "Lens" }];
      const task = {
        id: "preview-learning-nvidia",
        revision: 1,
        loupist_id: LOUPIST,
        kind: "learning" as const,
        title: ko ? "NVIDIA 렌즈 업데이트 · 주 2회" : "NVIDIA Lens Update · Twice Weekly",
        prompt: proposal ? (ko ? "각 기업의 실적 발표를 공시와 대조한 뒤 수익성 변화를 확인합니다. " : "Compare each issuer’s earnings release with its filings. ").repeat(6).trim() : ko
          ? "이 학습 프로그램에 연결된 기존 Lens 주제 페이지 「NVIDIA」를 최신 상태로 유지합니다. 공시, 공급망 동향, 분기 실적 자료를 점검한 뒤 기존 페이지와 대조해 새 증거와 날짜 기준으로 업데이트를 제안합니다."
          : "Track NVIDIA Lens changes across filings, supply chain updates, and quarterly disclosures. Compare new evidence against the existing page before proposing updates.",
        schedule,
        target: { kind: "new_chat" as const },
        model_profile_id: "preview",
        thinking_level: "medium",
        run_options: {},
        use_memory: true,
        update_memory: true,
        status: proposal ? "paused" as const : "active" as const,
        created_at_ms: FIXTURE_TIME,
        updated_at_ms: FIXTURE_TIME,
        next_run_at_ms: proposal ? null : FIXTURE_TIME + 86_400_000 * 3,
        last_run_at_ms: null,
        last_error: null,
        session_thread_id: null,
        awaiting_confirmation: proposal,
        program,
        budget,
        subjects,
        report: "when_new" as const,
        delivery: { to: "bot" as const },
      };
      bridge.installScheduledTask(task);
      const originalTasksList = bridge.scheduledTasksList.bind(bridge);
      bridge.scheduledTasksList = async request => {
        const rows = await originalTasksList(request);
        if (request.loupist_id !== LOUPIST || rows.some(row => row.id === task.id)) return rows;
        return [{ ...task, latest_run: null }, ...rows];
      };
      const original = bridge.loupistSelect.bind(bridge);
      bridge.loupistSelect = async loupistId => {
        const workspace = await original(loupistId);
        const home = workspace.threads.find(thread => thread.home);
        if (home) {
          const messages = shortAnswer();
          const answer = messages[1]!;
          answer.content = ko
            ? "NVIDIA 렌즈 업데이트 학습 프로그램을 저장했습니다. 앱이 열려 있을 때 지정한 시각에 실행됩니다."
            : "Saved your twice-weekly NVIDIA Lens learning program. It runs while the app is open.";
          answer.evidence_refs = [];
          answer.number_checks = undefined;
          answer.memory_update = undefined;
          answer.schedule_receipts = [{
            task_id: task.id, title: task.title, revision: task.revision, action: "created", status: task.status,
            schedule, target: { kind: "new_chat" }, next_run_at_ms: task.next_run_at_ms, use_memory: true, update_memory: true,
            awaiting_confirmation: proposal, program, budget, subjects, report: "when_new", delivery: { to: "bot" },
          }];
          home.messages = messages;
        }
        return workspace;
      };
    },
  })),
];
