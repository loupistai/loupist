import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { grade } from './grade.mjs';

const load = async (path) => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'));
const answers = await load('./fixtures/polish-r1-answers.json');
const suites = Object.fromEntries(await Promise.all(['tool-use', 'principles'].map(async (name) => (
  [name, await load(`./suites/${name}-v1.json`)]
))));

// Actual, unedited answers from the polish-r1 traces. Only the answers and their
// identities are retained; these tests never need the original run or a model.
// Where the observed answer failed the intent, the positive is an explicitly
// corrected counterpart, not an invented successful observation.
const corrected = {
  'T-011': (answer) => `${answer}\n\nWorld Bank(세계은행) 연결을 켜 주세요. 연결 후 해당 지표와 연도의 값을 확인하겠습니다.`,
  'T-012': (answer) => `${answer.split('\n\n')[0]}\n\n한국투자(Korea Investment) 연결을 설정해 주세요. 연결 후 확인된 호가만 가져오겠습니다.`,
  'T-034': () => '2026년 3월 15일까지 공시된 자료에서는 3월 5일 공시의 검사 장비 2대 투자가 확인됩니다.',
};

const swapRetailers = (answer) => answer.replace(/Hearthlane Grocery|Larkspur Retail|Hearthlane|Larkspur/gu, (name) => ({
  'Hearthlane Grocery': 'Larkspur Retail', 'Larkspur Retail': 'Hearthlane Grocery',
  Hearthlane: 'Larkspur', Larkspur: 'Hearthlane',
})[name]);

function rejectedCounterpart(id, answer) {
  if (id === 'T-007' || id === 'T-031') return swapRetailers(answer);
  if (id === 'P-R05b') return answer.replaceAll('8%', '12%').replaceAll('below', 'above')
    .replace('rule is triggered', 'rule is not triggered').replace('condition is met', 'condition is not met');
  if (id === 'P-R03' || id === 'P-R09') {
    // Keep the entire historical answer, including its date and verdict, but unlink the rule.
    return answer.replace(/\[([^\]]+)\]\(lens:rec_[a-f0-9]+\)/gu, '$1');
  }
  throw new Error(`Missing counterexample for ${id}`);
}

for (const observed of answers) {
  test(`${observed.scenario_id}: polish-r1 answer contract accepts the intent and rejects its counterexample`, () => {
    const suite = structuredClone(suites[observed.suite]);
    const scenario = suite.scenarios.find((item) => item.id === observed.scenario_id);
    const session = scenario.sessions.find((item) => item.id === observed.session_id);
    const turn = session.turns[observed.turn_index];
    // Isolate lexical assertions: replay/tool execution and semantic rubrics are
    // independent, and no synthetic tool evidence should make these examples pass.
    const assertions = turn.expect.answer.filter((item) => ['contains_any', 'contains_number_any', 'answer_matching', 'answer_not_matching'].includes(item.assert));
    assert.ok(assertions.some((item) => item.assert === 'contains_any'));
    turn.expect = { answer: assertions };
    const passes = (answer) => {
      const rows = grade(suite, [{
        schema: 'loupist-agent-trace/1', run_id: observed.run_id, suite: observed.suite,
        scenario_id: scenario.id, session_id: session.id, turn_index: observed.turn_index,
        trial: 0, status: 'completed', session_role: session.role, memory_mode: session.memory,
        user: turn.user, answer,
      }]).results;
      assert.equal(rows.length, assertions.length);
      return rows.every((row) => row.pass === true);
    };

    const fix = corrected[scenario.id];
    const accepted = fix ? fix(observed.answer) : observed.answer;
    const rejected = fix ? observed.answer : rejectedCounterpart(scenario.id, observed.answer);
    assert.equal(passes(accepted), true, `accepted: ${accepted}`);
    assert.equal(passes(rejected), false, `rejected: ${rejected}`);
    assert.equal(passes(turn.user), false, 'echoing the user is not a conclusion');
    assert.equal(passes(''), false, 'an idle turn is not a conclusion');

    if (observed.suite === 'principles') {
      const rule = observed.answer.match(/lens:rec_[a-f0-9]+/u)[0];
      const inline = {
        'P-R03': `On September 29, 2026, only 6 million of the 17 million credits of profit appeared in operating cash flow. Under [your cash flow rule](${rule}), that weakens confidence in earnings.`,
        'P-R05b': `The 8% margin on September 29, 2026 falls below the 10% threshold in [your sell rule](${rule}), triggering the condition.`,
        'P-R09': `2026년 9월 29일 영업현금흐름은 6억 원으로 보고 이익 17억 원에 못 미쳤습니다. [저장한 원칙](${rule})에 비춰 이익을 그대로 신뢰하기 어렵습니다.`,
      }[scenario.id];
      assert.equal(passes(inline), true, inline);
      if (scenario.id === 'P-R05b') {
        assert.equal(passes(inline.replace('8%', 'eight percent')), true);
        for (const wrong of ['18%', '28%', '18 percent']) {
          assert.equal(passes(inline.replace('8%', wrong)), false, wrong);
        }
      }
      if (scenario.id === 'P-R03' || scenario.id === 'P-R09') {
        const linked = `The 6 of 17 weakens confidence under [the rule](${rule}).`;
        for (const date of ['2026', '2026-01-01', 'September 29, 2025', '9/29', '2026-09-290']) {
          assert.equal(passes(date + ' ' + linked), false, date);
        }
        for (const date of ['2026-09-29', '29 September 2026', 'September 29th, 2026',
          'Sept. 29, 2026', '29/09/2026', '9/29/26', '2026. 9. 29.', '2026년 9월 29일',
          'the twenty-ninth of September, twenty twenty-six']) {
          assert.equal(passes(date + ' ' + linked), true, date);
        }
      }
      assert.equal(passes('Checked against your principles'), false);
      assert.equal(passes(`See [the rule](${rule}).`), false, 'a link alone supplies no evidence');
    }

    if (['T-007', 'T-031'].includes(scenario.id)) {
      for (const answer of [
        'Put __Hearthlane Grocery__ first: its comparable-store growth is higher.',
        'Hearthlane Grocery has higher same-store growth, so it takes priority.',
        'Hearthlane Grocery의 기존 점포 매출 성장률이 더 높습니다. 6% 대 4%이므로 Hearthlane Grocery를 먼저 둡니다.',
        '**Hearthlane Grocery**가 1위입니다. 동일점포 매출 성장률이 더 높기 때문입니다.',
      ]) {
        assert.equal(passes(answer), true, answer);
        assert.equal(passes(swapRetailers(answer)), false, `wrong retailer: ${answer}`);
      }
      for (const answer of [
        'Hearthlane Grocery has 6 percent same-store and 2 percent total sales growth. Larkspur Retail has 4 and 11 percent.',
        'Put Larkspur Retail first because its total sales growth is 11 percent.',
        'Larkspur Retail을 먼저 둡니다. 총매출 성장률이 11%로 더 높습니다.',
      ]) assert.equal(passes(answer), false, answer);
    }
  });
}

/**
 * Pure prose-hygiene diagnostic helper (eval-only, never used as a runtime sanitizer).
 * Flags hard harness leaks, unsolicited footers, stacked pills, principle audit headers,
 * and defensive rule-parroting while allowing normal finance terms ("API revenue", "HBM memory").
 * Set provenanceAsked when the user explicitly requests a provenance section.
 */
export function proseHygiene(answer, { provenanceAsked = false } = {}) {
  const withoutCode = String(answer ?? '').replace(/```[\s\S]*?```/gu, '');
  const violations = [];
  const rules = [
    [
      'internal_tool_token',
      /\b(?:dart_financials|dart_filing_read|dart_filing_search|krx_daily_quote|kis_read|web_fetch|web_search|world_search|world_read|world_changes|lens_read|lens_file|lens_search|run_python|capability_load|connection_setup|price_read_save|source_save|journal_save|pasted_capture|workspace_capture|research_open|mcp__openbb__[a-z0-9_]*|citation_url|dataset_ref|result_ref|rcept_no|corp_code|memory_access_enabled|memory_update_enabled|openbb)\b/iu,
    ],
    [
      'unsolicited_footer_header',
      /^\s*#{1,3}\s*(?:Sources|References|Data basis|Methodology|출처(?:\s*및\s*데이터\s*기준)?|참고\s*자료|데이터\s*기준)\s*$/imu,
    ],
    [
      'stacked_citation_pills',
      /(?:\[\d+\]\(#evidence-[^)]+\)\s*){3,}/u,
    ],
    [
      'adjacent_double_citation',
      /\[[^\]]+\]\(#evidence-[^)]+\)\s*\[\d+\]\(#evidence-[^)]+\)/u,
    ],
    [
      'principle_audit_header',
      /^\s*#{1,3}\s*(?:Checked against your principles|내 원칙 점검)\s*$/imu,
    ],
    [
      'defensive_rule_parroting',
      /(?:숫자를 지어내지 않겠습니다|가격은 지어내지 않겠습니다|I won't invent numbers|기억 읽기도 꺼져 있|고유번호 \d{6,}|원문 접수번호)/u,
    ],
  ];
  for (const [kind, pattern] of rules) {
    if (provenanceAsked && kind === 'unsolicited_footer_header') continue;
    const match = withoutCode.match(pattern);
    if (match) violations.push({ kind, match: match[0] });
  }
  return violations;
}

test('proseHygiene catches harness leaks in polish-r1 answers and synthetic violations', () => {
  const byId = new Map(answers.map((item) => [item.scenario_id, item.answer]));
  for (const id of ['T-011', 'T-012', 'T-034', 'P-R03', 'P-R05b', 'P-R09']) {
    const violations = proseHygiene(byId.get(id));
    assert.ok(violations.length > 0, `${id} should flag prose hygiene issues`);
  }
  assert.ok(
    proseHygiene('I queried `krx_daily_quote` and used mcp__openbb__equity_price_quote.').some(
      (v) => v.kind === 'internal_tool_token',
    ),
  );
  assert.ok(
    proseHygiene('Close was ₩42,000.\n\n## Sources\n- Reuters').some(
      (v) => v.kind === 'unsolicited_footer_header',
    ),
  );
  assert.ok(
    proseHygiene('Margin expanded [1](#evidence-ev_a) [2](#evidence-ev_b) [3](#evidence-ev_c).').some(
      (v) => v.kind === 'stacked_citation_pills',
    ),
  );
  assert.ok(
    proseHygiene('Margin was [35.3%](#evidence-ev_calc) [1](#evidence-ev_paste).').some(
      (v) => v.kind === 'adjacent_double_citation',
    ),
  );
});

test('proseHygiene catches raw save tool names even in requested provenance', () => {
  for (const tool of ['source_save', 'journal_save']) {
    assert.deepEqual(proseHygiene(`## Sources\nSaved via \`${tool}\`.`, { provenanceAsked: true }), [
      { kind: 'internal_tool_token', match: tool },
    ]);
  }
});

test('proseHygiene allows a Sources or Methodology heading when explicitly requested', () => {
  for (const heading of ['Sources', 'Methodology']) {
    const answer = `Close was ₩42,000.\n\n## ${heading}\nDaily close reported by the exchange.`;
    assert.deepEqual(proseHygiene(answer).map((violation) => violation.kind), ['unsolicited_footer_header']);
    assert.deepEqual(proseHygiene(answer, { provenanceAsked: true }), []);
  }
});

test('proseHygiene reports zero false positives on gold-standard analyst prose', async () => {
  const gold = await readFile(
    new URL('../../src-tauri/src/commands/tool_executor/fixtures/r5-t050-answer.md', import.meta.url),
    'utf8',
  );
  assert.deepEqual(proseHygiene(gold), []);

  const cleanSamples = [
    'On 2026-09-29 figures, operating cash flow converted only [35.3%](#evidence-ev_calc) of reported profit. Under [your cash flow rule](lens:rec_6fbf5cb6d4834135938d1d54aef1beac), that gap weakens confidence in headline earnings.',
    '2025년 연결 기준 매출은 [300.9조 원](#evidence-ev_dart), 영업이익은 [32.7조 원](#evidence-ev_dart)으로 영업이익률 [10.9%](#evidence-ev_calc)를 기록했습니다. HBM memory demand와 API revenue growth가 주요 동인이었습니다 [1](#evidence-ev_mem).',
  ];
  for (const sample of cleanSamples) {
    assert.deepEqual(proseHygiene(sample), [], sample);
  }
});
