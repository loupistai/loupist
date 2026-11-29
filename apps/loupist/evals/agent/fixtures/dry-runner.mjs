#!/usr/bin/env node
/**
 * A runner for dry runs of the paid commands: `cli.mjs run --runner "node dry-runner.mjs"`
 * hands it what it hands the Rust runner, and it writes one completed trace row per turn
 * with no model call. `LOUPIST_DRY_RUN_TOOLS` (JSON) gives every turn's tool calls; the
 * arguments it received are kept beside the traces for the test to read.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const argv = process.argv.slice(2);
const value = (flag) => argv[argv.indexOf(flag) + 1];
const suite = JSON.parse(await readFile(value('--suite'), 'utf8'));
const out = value('--out');
const trials = Number(value('--trials'));
const tool_calls = JSON.parse(process.env.LOUPIST_DRY_RUN_TOOLS ?? '[]');
const rows = [];
for (let trial = 0; trial < trials; trial += 1) {
  for (const scenario of suite.scenarios) {
    for (const session of scenario.sessions) {
      session.turns.forEach((turn, turn_index) => rows.push({
        schema: 'loupist-agent-trace/1', run_id: 'dry-run', suite: suite.suite, scenario_id: scenario.id,
        session_id: session.id, turn_index, trial, status: 'completed', session_role: session.role,
        memory_mode: session.memory, user: turn.user, answer: 'A scripted answer with no model call.',
        tool_calls, memory_commits: [], memory_reads: [], lens: { pages: [] }, scheduled_tasks: [], model_rounds: 0,
      }));
    }
  }
}
// As the Rust runner does, the output's directory is made on the first record.
await mkdir(dirname(out), { recursive: true });
await writeFile(out, rows.map((row) => JSON.stringify(row)).join('\n') + '\n', { flag: 'wx' });
await writeFile(`${out}.argv.json`, `${JSON.stringify(argv)}\n`, { flag: 'wx' });
