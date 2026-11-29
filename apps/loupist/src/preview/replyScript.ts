import type { ChatEvidenceRef, ChatProgress, ChatProgressItem, ChatStreamEvent } from "../contracts/chat";

/**
 * A reply as the host streams it, as plain timed events with no clock and no
 * DOM (docs/ui/chat-answer.md#while-a-reply-runs). The design preview plays it on
 * real timers (`chat-live-phases`); the phase machine's and the renderer's tests
 * replay the same events. It goes through every phase: waiting for the first
 * token, a note, the steps, the answer with a table and its citations, the save,
 * the save waiting on another conversation, and the end.
 */
export type ScriptBeat = { at: number; event: ChatStreamEvent };

type Completed = Extract<ChatStreamEvent, { type: "completed" }>;
type Step = Extract<ChatProgressItem, { kind: "tool" | "system" }> & { kind: "tool" };

export type ReplyScriptOptions = {
  /** Counted tool steps; one of every ten web reads fails and is read again. */
  steps?: number;
  /** Distinct sources the answer cites, at most the web reads the script makes. */
  citations?: number;
  /** The answer's length in characters, reached by repeating its closing section. */
  answerChars?: number;
  /** `own`: the save runs on the stream. `blocked`: it first waits on another conversation. */
  save?: "none" | "own" | "blocked";
  /** The conversation a blocked save waits for. */
  blockingChatId?: string;
  /** How it ends. A stop or a failure arrives `endAt` milliseconds in, whatever phase that is. */
  ending?: "complete" | "stopped" | "failed";
  endAt?: number;
  korean?: boolean;
  /** Divides every interval; tests run the script faster than a reader would watch it. */
  speed?: number;
  completed: Pick<Completed, "execution_model" | "agent_harness">;
};

export type ReplyScript = {
  beats: ScriptBeat[];
  /** When each part begins, in the script's own milliseconds. */
  marks: { firstStep: number; answer: number; saving: number | null; blocked: number | null; end: number };
  answer: string;
  evidence: ChatEvidenceRef[];
};

/** Fictional companies and publications from several markets; none is a real issuer or outlet. */
const SOURCES = [
  { host: "nordlys-energi.example", provider: "Nordlys Energi", title: "Nordlys Energi annual report FY2025", titleKo: "노르뤼스 에네르기 FY2025 연차보고서" },
  { host: "kawabe-seimitsu.example", provider: "Kawabe Seimitsu", title: "Kawabe Seimitsu securities report FY2025", titleKo: "가와베 정밀 FY2025 유가증권보고서" },
  { host: "altiplano-minerals.example", provider: "Altiplano Minerals", title: "Altiplano Minerals memoria anual 2025", titleKo: "알티플라노 미네랄스 2025 연차보고서" },
  { host: "hanbada-daily.example", provider: "Hanbada Daily", title: "Hanbada Daily on freight rates", titleKo: "한바다일보 운임 기사" },
  { host: "savanna-ledger.example", provider: "Savanna Ledger", title: "Savanna Ledger on copper supply", titleKo: "사바나 레저 구리 공급 기사" },
  { host: "rheinblick-research.example", provider: "Rheinblick Research", title: "Rheinblick Research sector note", titleKo: "라인블릭 리서치 업종 노트" },
  { host: "maple-street-journal.example", provider: "Maple Street Journal", title: "Maple Street Journal on capital spending", titleKo: "메이플 스트리트 저널 설비투자 기사" },
  { host: "lagos-markets.example", provider: "Lagos Markets Review", title: "Lagos Markets Review weekly", titleKo: "라고스 마켓 리뷰 주간" },
] as const;

const source = (index: number) => SOURCES[index % SOURCES.length]!;
const evidenceId = (index: number) => `ev_script_${index}`;

function evidenceRef(index: number, korean: boolean): ChatEvidenceRef {
  const from = source(index);
  return {
    id: evidenceId(index), title: korean ? from.titleKo : from.title, kind: "original", url: `https://${from.host}/reports/${index + 1}`,
    provider: from.provider, tool_name: "web_fetch", retrieved_at: "2026-03-20T06:00:00Z", published_at: "2026-03-19",
    excerpt: korean ? "영업이익률은 원가 하락으로 개선됐다." : "Operating margin improved as input costs fell.", excerpt_truncated: false,
    content_sha256: (index % 10).toString().repeat(64), warnings: [],
  };
}

function tool(id: string, toolName: string, category: Step["category"], operation: Step["operation"], action: string, running: string, target: string): Step {
  return { id, kind: "tool", toolName, category, operation, action, running, target, href: null, status: "running", startedAtMs: 0, finishedAtMs: null };
}

/**
 * The steps a research reply takes, in the rhythm a real one has: a saved-notes
 * read, a search, then runs of web reads in parallel (a repeated step, so the
 * trail counts them as a group), a calculation now and then, and one failed
 * read that is read again.
 */
function plannedSteps(count: number, korean: boolean) {
  const steps: Array<{ step: Step; starts: number; ends: number; failed: boolean; cites: number | null }> = [];
  let at = 0;
  let reads = 0;
  const add = (step: Step, lasts: number, extra: { failed?: boolean; cites?: number | null; parallel?: boolean } = {}) => {
    if (steps.length >= count) return;
    steps.push({ step, starts: at, ends: at + lasts, failed: Boolean(extra.failed), cites: extra.cites ?? null });
    if (!extra.parallel) at += lasts + 120;
    else at += 90;
  };
  add(tool("script-memory", "world_read", "memory", "read", "Read saved notes", "Reading saved notes", korean ? "저장한 노트" : "Saved notes"), 700);
  for (let round = 0; steps.length < count; round += 1) {
    add(tool(`script-search-${round}`, "web_search", "web", "search", "Searched the web", "Searching the web", korean ? `FY2025 실적 ${round + 1}` : `FY2025 results ${round + 1}`), 650);
    // A run of reads in parallel: the live line names the newest and counts the others.
    const run = 3 + (round % 3);
    for (let index = 0; index < run && steps.length < count; index += 1) {
      const from = source(reads);
      const failed = reads % 10 === 6;
      add(tool(`script-read-${reads}`, "web_fetch", "web", "read", "Read a web source", `Reading ${from.host}`, from.host), 900 + (reads % 4) * 260, { failed, cites: failed ? null : reads, parallel: index < run - 1 });
      reads += 1;
    }
    at += 400;
    if (round % 2 === 1) add(tool(`script-calc-${round}`, "run_python", "compute", "execute", "Ran Python", "Running Python", ""), 1_100);
  }
  return { steps, end: Math.max(0, ...steps.map((entry) => entry.ends)) };
}

function answerText(cited: number[], chars: number, korean: boolean): string {
  const cite = (order: number) => cited[order] === undefined ? "" : ` [${order + 1}](#evidence-${evidenceId(cited[order]!)})`;
  const lead = korean
    ? `세 회사 가운데 영업이익률은 노르뤼스 에네르기가 **14.2%**로 가장 높습니다.${cite(0)} 가와베 정밀은 9.6%, 알티플라노 미네랄스는 7.1%입니다.${cite(1)}${cite(2)}\n\n`
    : `Nordlys Energi has the widest operating margin of the three, at **14.2%**.${cite(0)} Kawabe Seimitsu follows at 9.6% and Altiplano Minerals at 7.1%.${cite(1)}${cite(2)}\n\n`;
  const drivers = korean
    ? `### 차이를 만든 요인\n\n- **원가.** 하반기 운임이 내려가 노르뤼스의 원가율이 개선됐습니다.${cite(3)}\n- **가격.** 구리 공급이 줄어 알티플라노의 판매가는 올랐지만 물량이 줄었습니다.${cite(4)}\n- **투자.** 가와베는 설비투자를 늘려 감가상각 부담이 커졌습니다.${cite(5)}\n\n`
    : `### What sets them apart\n\n- **Costs.** Freight rates fell through the second half, which lowered Nordlys's cost ratio.${cite(3)}\n- **Prices.** Tighter copper supply lifted Altiplano's prices while its volumes fell.${cite(4)}\n- **Investment.** Kawabe raised capital spending, so depreciation weighs on its margin.${cite(5)}\n\n`;
  const table = korean
    ? "### 이익률 비교\n\n| 회사 | 보고 통화 | 매출 | 영업이익률 | 순이익률 |\n| --- | --- | ---: | ---: | ---: |\n| 노르뤼스 에네르기 | NOK | 48.2bn | 14.2% | 9.1% |\n| 가와베 정밀 | JPY | 612.0bn | 9.6% | 6.3% |\n| 알티플라노 미네랄스 | CLP | 2,940.5bn | 7.1% | 3.8% |\n| 세 회사 중앙값 | | | 9.6% | 6.3% |\n\n"
    : "### Margins side by side\n\n| Company | Reporting currency | Revenue | Operating margin | Net margin |\n| --- | --- | ---: | ---: | ---: |\n| Nordlys Energi | NOK | 48.2bn | 14.2% | 9.1% |\n| Kawabe Seimitsu | JPY | 612.0bn | 9.6% | 6.3% |\n| Altiplano Minerals | CLP | 2,940.5bn | 7.1% | 3.8% |\n| Median of the three | | | 9.6% | 6.3% |\n\n";
  const close = korean
    ? "세 회사는 보고 통화와 회계연도 말이 서로 다릅니다. 이익률은 비율이라 그대로 비교할 수 있지만, 매출 규모는 같은 통화로 바꾼 뒤 비교하십시오. "
    : "The three report in different currencies and close their fiscal years in different months. Margins are ratios and compare as they are; convert revenue to one currency before comparing size. ";
  let text = lead + drivers + table + close;
  for (let section = 2; text.length < chars; section += 1) {
    text += korean
      ? `\n\n### 참고 ${section}\n\n${close}${close}`
      : `\n\n### Further note ${section}\n\n${close}${close}`;
  }
  return text;
}

/** Provider-sized pieces, with a stall and a burst now and then, flushed as Rust does: at most every 32 ms. */
function textBeats(id: string, text: string, start: number, final: boolean, patch: (at: number, next: PatchBody) => void, emit: (at: number, event: ScriptEvent) => void): number {
  const parts = text.match(/[\s\S]{1,6}/gu) ?? [text];
  let at = start;
  let flushAt = start;
  let pending = "";
  let published = false;
  const flush = (when: number) => {
    if (!pending) return;
    if (published) patch(when, { appendText: [{ id, text: pending }] });
    else patch(when, { upsertItems: [{ id, kind: "commentary", text: pending }] });
    published = true;
    pending = "";
  };
  parts.forEach((part, index) => {
    at += index % 31 === 30 ? 420 : index % 7 === 6 ? 90 : 14;
    pending += part;
    if (at - flushAt >= 32) { flushAt = at; flush(at); }
  });
  flush(flushAt + 40);
  const end = flushAt + 60;
  if (final) {
    emit(end, { type: "delta", text, settles: id });
    patch(end + 1, { removeItemIds: [id] });
  }
  return end + 1;
}

type PatchBody = Omit<Extract<ChatStreamEvent, { type: "progress_patch" }>["patch"], "sequence">;
type ScriptEvent = ChatStreamEvent extends infer Event ? Event extends { run_id: string } ? Omit<Event, "run_id"> : never : never;

export function replyScript(runId: string, startedAtMs: number, options: ReplyScriptOptions): ReplyScript {
  const { steps: stepCount = 30, citations = 6, answerChars = 0, save = "blocked", ending = "complete", korean = false, speed = 1 } = options;
  const raw: Array<{ at: number; order: number; event: ScriptEvent | { patch: PatchBody } }> = [];
  let order = 0;
  const emit = (at: number, event: ScriptEvent) => { raw.push({ at, order: order += 1, event }); };
  const patch = (at: number, next: PatchBody) => { raw.push({ at, order: order += 1, event: { patch: next } }); };

  emit(0, { type: "started" });
  emit(0, { type: "progress", sequence: 0, progress: { startedAtMs, items: [], finishedAtMs: null } satisfies ChatProgress });
  emit(900, { type: "phase", phase: "thinking" });
  emit(1_700, { type: "phase", phase: "writing" });
  const noteEnd = textBeats("script-note", korean
    ? "저장한 노트와 세 회사의 FY2025 보고서를 먼저 읽고, 이익률을 표로 나란히 놓아 보겠습니다."
    : "I’ll start with your saved notes and the three FY2025 reports, then line the margins up in a table.", 1_720, false, patch, emit);

  const firstStep = noteEnd + 300;
  emit(firstStep - 40, { type: "phase", phase: "tool" });
  const planned = plannedSteps(stepCount, korean);
  const cited: number[] = [];
  const evidence: ChatEvidenceRef[] = [];
  for (const { step, starts, ends, failed, cites } of planned.steps) {
    const begun = { ...step, startedAtMs: startedAtMs + firstStep + starts };
    patch(firstStep + starts, { upsertItems: [begun] });
    const linked = cites !== null && cited.length < citations;
    if (linked) {
      cited.push(cites);
      const ref = evidenceRef(cites, korean);
      evidence.push(ref);
      emit(firstStep + ends - 5, { type: "evidence", evidence: ref });
    }
    patch(firstStep + ends, { upsertItems: [{ ...begun, status: failed ? "failed" : "succeeded", finishedAtMs: startedAtMs + firstStep + ends, ...(linked ? { resultIds: [evidenceId(cites!)] } : {}) }] });
  }

  const answerAt = firstStep + planned.end + 500;
  const answer = answerText(cited, answerChars, korean);
  emit(answerAt - 200, { type: "phase", phase: "thinking" });
  emit(answerAt, { type: "phase", phase: "writing" });
  const answerEnd = textBeats("script-answer", answer, answerAt + 20, true, patch, emit);

  let at = answerEnd + 250;
  let saving: number | null = null;
  let blocked: number | null = null;
  if (save !== "none") {
    saving = at;
    emit(at, { type: "saving", waiting_for_other_chat: false, final_text: answer });
    at += 1_400;
    if (save === "blocked") {
      blocked = at;
      emit(at, { type: "saving", waiting_for_other_chat: true, ...(options.blockingChatId ? { blocking_chat_id: options.blockingChatId } : {}) });
      at += 3_200;
      emit(at, { type: "saving", waiting_for_other_chat: false });
      at += 1_200;
    }
  }
  patch(at - 1, { finishedAtMs: startedAtMs + at });
  emit(at, {
    type: "completed", lens_receipts: [], tool_refusals: [], host_composed: false, message_id: `script-${runId}`, final_text: answer,
    created_at: new Date(startedAtMs + at).toISOString(),
    performance: { setupMs: 40, generationMs: answerEnd, totalMs: at, sessionCache: "warm", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    ...options.completed,
  });

  raw.sort((left, right) => left.at - right.at || left.order - right.order);
  const endAt = options.endAt ?? at;
  const kept = ending === "complete" ? raw : raw.filter((entry) => entry.at < endAt);
  let sequence = 0;
  const beats: ScriptBeat[] = kept.map(({ at: when, event }) => ({
    at: Math.round(when / speed),
    event: ("patch" in event
      ? { type: "progress_patch", run_id: runId, patch: { sequence: sequence += 1, ...event.patch } }
      : { ...event, run_id: runId }) as ChatStreamEvent,
  }));
  if (ending === "stopped") beats.push({ at: Math.round(endAt / speed), event: { type: "aborted", run_id: runId } });
  if (ending === "failed") {
    beats.push({ at: Math.round(endAt / speed), event: {
      type: "error", run_id: runId, failure_kind: "provider_unavailable", message: "Provider unavailable", message_id: `script-${runId}`,
      final_text: "", created_at: new Date(startedAtMs + endAt).toISOString(), ...options.completed,
    } as ChatStreamEvent });
  }
  const scale = (value: number | null) => value === null ? null : Math.round(value / speed);
  return {
    beats, answer, evidence,
    marks: { firstStep: scale(firstStep)!, answer: scale(answerAt)!, saving: scale(saving), blocked: scale(blocked), end: scale(endAt)! },
  };
}
