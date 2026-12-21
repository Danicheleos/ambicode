import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parse, stringify } from 'yaml';
// @ts-expect-error untyped fixture modules
import { fixtureByName } from '../../../fixtures/definitions.mjs';
// @ts-expect-error untyped fixture modules
import { materialize } from '../../../fixtures/materialize.mjs';
import { parseArgs } from '#util/args';
import { routeTools, runRouteStart } from '#cli/commands/route/route';
import { createRuntime } from '#composition/root';
import { ReviewResult } from '#types/modules/review';
import { nodeFileSystem } from '#platform/ports/filesystem';
import { readLedger } from '#platform/ledger/ledger';
import { SplitRunner } from '#testing/fixtures/check-fixture';
import { ROUTE_START_OPTIONS } from '#types/cli';
import type { Runtime } from '#types/composition';
import type { LedgerEntry } from '#types/modules/evidence';

const TASK = 'src-regression';

/** `ts-source-regression` with the runner scripted, so a check the review ran would show in `runner.calls`. */
async function regression() {
  const scratch = await mkdtemp(path.join(tmpdir(), 'ambicode-review-int-'));
  const root = path.join(scratch, 'repo');
  await materialize(fixtureByName('ts-source-regression'), root, { ambicodeInit: true });
  const configPath = path.join(root, '.ambicode', 'config.yaml');
  const config = parse(await readFile(configPath, 'utf8'));
  await writeFile(configPath, stringify(config));
  execFileSync('git', ['add', '-f', '.ambicode'], { cwd: root });
  execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'wire config', '--allow-empty'], { cwd: root });

  const base = await createRuntime({ cwd: root });
  const runner = new SplitRunner(base.runner);
  runner.out = { exitCode: 0, stdout: '' };
  const runtime: Runtime = { ...base, runner };
  const tools = await routeTools(runtime);
  const dir = path.join(root, '.ambicode', 'reviews', TASK);
  const ledger = (): Promise<LedgerEntry[]> => readLedger(nodeFileSystem, dir);
  return {
    root, runtime, runner, ledger,
    answerNext: () => tools.engine.advance({ task: TASK, cause: 'route-next' }),
    start: (...argv: string[]) => runRouteStart(runtime, parseArgs('route start', ['review', '--task', TASK, ...argv, 'review my change'], ROUTE_START_OPTIONS)),
    /** The user's answer to the latest print of `gate`, as the AskUserQuestion hook records it. */
    answer: async (gate: string, option: string) => {
      const print = (await ledger()).findLast((entry) => entry.kind === 'gate' && entry['gate'] === gate);
      return tools.engine.advance({ task: TASK, cause: 'gate-hook', answers: [{ gate, option, ...(print === undefined ? {} : { instance: print.id }) }] });
    },
    dispose: () => rm(scratch, { recursive: true, force: true }),
  };
}

describe('review route on ts-source-regression (08-I3)', () => {
  it('08-I3: start → estimate (nothing refused, no question) → pin and brief in code → brief → one reviewer run → readback; the report keeps part 4', async () => {
    const t = await regression();
    try {
      const started = await t.start();
      const done = started;
      assert.equal(done.position, 'review-agent');
      assert.doesNotMatch(started.text, /waiting:/);
      assert.ok(Buffer.byteLength(started.text) <= 3072, `${Buffer.byteLength(started.text)}`);
      assert.equal(t.runner.calls.length, 0, 'the fixture configures no check with a file form, so the route runs none');
      assert.doesNotMatch(done.text, /review --task/);
      const brief = (await readFile(path.join(t.root, '.ambicode', 'reviews', TASK, 'steps', 'work-review-agent.md'), 'utf8')).match(/brief: (.*brief\.md)/)![1]!;
      assert.deepEqual((await t.ledger()).filter((entry) => entry.kind === 'check'), []);

      await writeFile(path.join(path.dirname(brief), 'answer.json'), '```json\n{"findings":[],"coverageNotes":["read src/index.ts"]}\n```');
      const readback = await t.answerNext();
      assert.match(readback.text, /step readback/);
      const recordFile = /^## review\.record\nRead (.+) \(\d+ bytes\) with your first reads\.$/m.exec(readback.text)?.[1];
      assert.ok(recordFile !== undefined, readback.text.slice(0, 300));
      assert.match(await readFile(recordFile, 'utf8'), /^1\. WHAT WAS REVIEWED[\s\S]*read src\/index\.ts/);
      const entries = (await t.ledger()).filter((entry) => entry.kind === 'review');
      assert.deepEqual(entries.map((entry) => entry['stage']), ['pending', 'recorded']);

      const result = ReviewResult.parse(JSON.parse(await readFile(path.join(t.root, String(entries.at(-1)!['result'])), 'utf8')));
      assert.match(await readFile(path.join(path.dirname(path.join(t.root, String(entries.at(-1)!['result']))), 'report.txt'), 'utf8'), /4\. OMISSIONS, UNCERTAINTY AND UNAVAILABLE COVERAGE/);
      assert.deepEqual([result.reviewer?.status, result.status], ['ok', 'partial']);
      assert.equal(result.checks.length, 0);
    } finally {
      await t.dispose();
    }
  });

  it('the brief step runs search.map(review) on the pinned change: the map lists the files sharing its names, never the changed files, and the brief lists them as the Related section', async () => {
    const t = await regression();
    try {
      await writeFile(path.join(t.root, 'src', 'other.js'), 'module.exports.lineTotal = (line) => computeLineTotal(line);\nmodule.exports.pad1 = 1;\nmodule.exports.pad2 = 2;\n');
      execFileSync('git', ['add', 'src/other.js'], { cwd: t.root });
      execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'other'], { cwd: t.root });
      await writeFile(path.join(t.root, 'src', 'math.js'), 'const computeLineTotal = (line) => line.price * line.count;\nmodule.exports.add = (a, b) => a - b;\n');
      await t.start();
      const steps = path.join(t.root, '.ambicode', 'reviews', TASK, 'steps');
      const saved = (await readdir(steps)).filter((name) => name.endsWith('-map-review.md'));
      assert.equal(saved.length, 1, 'the review map has its own payload key: the task map is not overwritten');
      const lines = (await readFile(path.join(steps, saved[0]!), 'utf8')).split('\n');
      const at = lines.findIndex((line) => line.startsWith('Read ('));
      const rows = lines.slice(at + 1, at + 1 + Number(/\((\d+) files/.exec(lines[at]!)![1])).map((line) => line.split(':')[0]);
      assert.deepEqual(rows, ['src/other.js']);
      assert.doesNotMatch(lines.join('\n'), /\{"candidates"/);
      assert.ok((await t.ledger()).some((entry) => entry.kind === 'map'), 'the review map is recorded in the ledger');
      const brief = (await readFile(path.join(steps, 'work-review-agent.md'), 'utf8')).match(/brief: (.*brief\.md)/)![1]!;
      const row = (await readFile(brief, 'utf8')).split('\n').find((line) => line.startsWith('Compare with:'));
      assert.equal(row, 'Compare with: src/other.js');
    } finally {
      await t.dispose();
    }
  });
});
