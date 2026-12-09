// Dry runs of the 0.1.9 paid agent runs: the operator's own `run` and `grade` commands, with a
// scripted runner in place of the model, so a wrong path, a suite the CLI refuses or traces the
// grader cannot read show without a paid call. The Rust runner's side (suite contract, staging,
// the request) is the `eval_harness` dry run of the same suites.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const CLI = 'apps/loupist/evals/agent/cli.mjs';
const RUNNER = 'node apps/loupist/evals/agent/fixtures/dry-runner.mjs';

function cli(args, env = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, ...env } });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim().split('\n').at(-1));
}

async function dryRun(suite, runnerArgs, tools) {
  const dir = await mkdtemp(join(tmpdir(), 'loupist-dry-run-'));
  try {
    const path = `apps/loupist/evals/agent/suites/${suite}`;
    const { output } = cli(['run', '--suite', path, '--trials', '1', '--output', join(dir, 'run'), '--runner', RUNNER, '--', ...runnerArgs],
      { LOUPIST_DRY_RUN_TOOLS: JSON.stringify(tools) });
    const argv = JSON.parse(await readFile(`${output}.argv.json`, 'utf8'));
    const graded = cli(['grade', '--suite', path, '--traces', output, '--output', join(dir, 'grade')]);
    const results = (await readFile(graded.output, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    return { output, argv, graded, results };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const write = { name: 'write', outcome: 'ok', args: { path: 'outputs/harrowfen-repeat-orders/plan.md', content: '# Plan' } };
const fetch = { name: 'web_fetch', outcome: 'ok', args: { url: 'https://fictional.example/deep-research/harrowfen-q2-2026-results' } };

test('the deep research run hands the runner its long turn, and the grader reads where the plan came', async () => {
  const planned = await dryRun('deep-research-v1.json', ['--turn-timeout-ms', '4200000'], [write, fetch]);
  assert.match(planned.output, /\/run\/traces\.jsonl$/u);
  assert.deepEqual(planned.argv.slice(-6), ['--out', planned.output, '--turn-timeout-ms', '4200000', '--trials', '1']);
  assert.equal(planned.graded.unmatched, 0);
  const plan = (results) => results.find((row) => row.assert === 'file_written_before').pass;
  assert.equal(plan(planned.results), true);
  const late = await dryRun('deep-research-v1.json', ['--turn-timeout-ms', '4200000'], [fetch, write]);
  assert.equal(plan(late.results), false, 'a web read before the plan fails the unit');
});

test('the correction units load in the CLI and every turn is graded', async () => {
  const { graded, results } = await dryRun('corrections-v1.json', [], []);
  assert.equal(graded.unmatched, 0);
  assert.deepEqual([...new Set(results.map((row) => row.scenario_id))], ['UC-001', 'UC-002', 'UC-003', 'UC-004']);
});
