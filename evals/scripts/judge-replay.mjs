// Re-scores archived review answers with the `found-<id>` judge, without re-running the reviewer: FOUND(record) + the answer text, three votes per pair.
//   node evals/scripts/judge-replay.mjs --manifest <path> [--model haiku] [--dry-run] [--verbose]
// The manifest is a JSON array of { file, case, item, expected }; `file` resolves against the manifest's folder, `case` is a REVIEW_TRUTHS name or a
// merge request of evals/local/real-cases.review.json. --dry-run prints the prompts and calls nothing; without it every pair costs 3 `claude -p` calls.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REVIEW_TRUTHS, FOUND, truthRecords } from './review-cases.mjs';
import { loadReviewSpec } from './real-review-cases.mjs';

export const VOTES = 3;
// run.mjs DEFAULTS.judgeModel: the model the harness pins for its llm graders.
export const MODEL = 'haiku';
// Flags of review-regrade.mjs claudeRunner (the harness evaluator itself lives inside `claude plugin eval` and its argv is not visible here).
const SYSTEM = 'You grade one output against a rubric. Reply with PASS or FAIL alone on the first line, then the finding that decides it.';

/** The truth record of `item` in `caseName`, resolved as the case builders do (review-cases.mjs truthRecords; real-review-cases.mjs for a merge request). */
export function recordOf(caseName, item, load = { truths: REVIEW_TRUTHS, spec: () => loadReviewSpec() }) {
  const truth = load.truths.find((entry) => entry.name === caseName);
  const records = truth !== undefined
    ? truthRecords(truth)
    : (load.spec().mrs.find((mr) => mr.name === caseName)?.truth ?? []).map((one) => ({ id: one.id, what: one.what, locations: [{ file: one.path, lines: one.lines }] }));
  const record = records.find((one) => one.id === item);
  if (record === undefined) throw new Error(`${caseName}: no truth item ${item}`);
  return record;
}

export const promptOf = (record, answer) => `${FOUND(record).trim()}\n\nThe reviewer's output:\n\n${answer.trim()}\n`;

/** PASS or FAIL from the first line of a judge reply; anything else is FAIL (fail-closed, GRADERS.md section 4). */
export const verdictOf = (text) => (/^\W*PASS\b/i.test(text.trim()) ? 'PASS' : 'FAIL');

/** Majority of the votes. */
export const majority = (votes) => (votes.filter((vote) => vote === 'PASS').length * 2 > votes.length ? 'PASS' : 'FAIL');

function judge(prompt, model) {
  const out = spawnSync('claude', ['-p', '--model', model, '--output-format', 'json', '--tools', '', '--no-session-persistence', '--system-prompt', SYSTEM], { input: prompt, cwd: tmpdir(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (out.status !== 0) throw new Error(`claude -p failed: ${out.stderr.slice(0, 300)}`);
  const reply = JSON.parse(out.stdout);
  return { verdict: verdictOf(reply.result ?? ''), costUsd: reply.total_cost_usd ?? 0, text: reply.result ?? '' };
}

export function main(argv, write = (line) => process.stdout.write(`${line}\n`)) {
  const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);
  const manifest = option('--manifest');
  if (manifest === null) throw new Error('Usage: judge-replay.mjs --manifest <path> [--model haiku] [--dry-run]');
  const model = option('--model') ?? MODEL;
  const dry = argv.includes('--dry-run');
  const verbose = argv.includes('--verbose');
  const dir = path.dirname(path.resolve(manifest));
  const pairs = JSON.parse(readFileSync(manifest, 'utf8')).map((entry) => {
    const file = path.resolve(dir, entry.file);
    return { ...entry, label: path.join(path.basename(path.dirname(file)), path.basename(file)), prompt: promptOf(recordOf(entry.case, entry.item), readFileSync(file, 'utf8')) };
  });
  if (dry) {
    for (const pair of pairs) write(`===== ${pair.label} | ${pair.item} | expected ${pair.expected} | ${VOTES} votes on ${model}\n${pair.prompt}`);
    write(`dry run: ${pairs.length} pairs, ${pairs.length * VOTES} calls not made`);
    return;
  }
  let agree = 0;
  let usd = 0;
  write('file | item | expected | votes | verdict | agree');
  for (const pair of pairs) {
    const ones = Array.from({ length: VOTES }, () => {
      const one = judge(pair.prompt, model);
      usd += one.costUsd;
      return one;
    });
    const votes = ones.map((one) => one.verdict);
    const verdict = majority(votes);
    const same = verdict === pair.expected;
    agree += same ? 1 : 0;
    write(`${pair.label} | ${pair.item} | ${pair.expected} | ${votes.map((vote) => vote[0]).join('')} | ${verdict} | ${same ? 'yes' : 'NO'}`);
    if (verbose) ones.forEach((one, index) => write(`  vote ${index + 1} ${one.verdict}:\n${one.text.trim().replace(/^/gm, '    ')}`));
  }
  write(`agree ${agree}/${pairs.length} (model ${model}, $${usd.toFixed(3)})`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
