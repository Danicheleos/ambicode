import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { taskFixture } from '#testing/fixtures/task-fixture';
import { CHECK_CONFIG } from '#testing/fixtures/check-fixture';
import { appendLedger } from '#platform/ledger/ledger';
import { SESSION_A } from '#testing/fixtures/ids';
import { taskDirFor } from '#modules/evidence/task/task-dir';
import { closeRoute, writeTaskReport } from '#harness/engine/run-context';

type Fixture = Awaited<ReturnType<typeof taskFixture>>;

const PLAN = '.ambicode/tasks/ord-7/plan.md';
const DRAFT = '---\nstatus: draft\n---\n# Plan\n\n## Iteration 1\nGuard `total` in `src/orders.ts`.\n';
const TWO = '---\nstatus: accepted\n---\n# Plan\n\n## Iteration 1\nAdd the guard.\n\n## Iteration 2\nSeed the reduce.\n';
const CONFIG = CHECK_CONFIG.split('\n').filter((line) => !/^\s+(e2e|lint):/.test(line)).join('\n');
const FAIL = 'FAIL src/orders.spec.ts\n  expected 0 received NaN\n';
const summary = async (t: Fixture): Promise<string> => {
  const text = await readFile(path.join(t.dir, 'summary.md'), 'utf8');
  return text.slice(text.indexOf('## Not verified'));
};
const stop = (t: Fixture) => t.fx.engine.stopHook({ hook_event_name: 'Stop', session_id: SESSION_A, cwd: t.fx.repo.root, scratchpad_dir: t.fx.scratchpad }, { repositoryRoot: t.fx.repo.root, where: '.' });

async function withTask(body: (t: Fixture) => Promise<void>, config?: string): Promise<void> {
  const t = await taskFixture({ ...(config === undefined ? {} : { config }) });
  try {
    await body(t);
  } finally {
    await t.fx.dispose();
  }
}

/** The exit reason is a gap: summary.md ## Not verified names every exit that is not done, iterations-complete or interrupted. */
describe('task route: the exit is listed under Not verified', { concurrency: 4 }, () => {
  it('inconclusive: a headless session that stops mid-route', async () => {
    await withTask(async (t) => {
      await t.start({ headless: true });
      await t.edit();
      await stop(t);
      assert.equal((await t.kinds('exit')).at(-1)?.['reason'], 'inconclusive');
      assert.match(await summary(t), /- The route ended inconclusive: the headless session stopped at step change/);
    });
  });

  it('gate stop: stopping plan-unaccepted', async () => {
    await withTask(async (t) => {
      await t.fx.repo.write(PLAN, DRAFT);
      await appendLedger(t.fx.runtime.fs, t.dir, t.fx.runtime.clock.now(), { kind: 'note', note: 'plan', path: PLAN, contentHash: 'sha256:0' });
      await t.start({ text: 'ord-7' });
      await t.hook('plan-unaccepted', 'stop');
      assert.equal((await t.kinds('exit')).at(-1)?.['reason'], 'blocked');
      assert.match(await summary(t), /- The route ended blocked: .*plan-unaccepted: stop/);
    });
  });

  it('a key whose newest green run is red does not block: the route ends done and the report lists the key and the exit', async () => {
    await withTask(async (t) => {
      t.runner.outFor = (command) => (command.startsWith('jest') ? { exitCode: 1, stdout: FAIL } : null);
      await t.fx.repo.write(PLAN, TWO);
      await t.start({ plan: PLAN, text: 'fix `total` for an empty list iteration 2' });
      await t.edit();
      await t.check('green', { ran: 1, failed: 0 });
      await t.review([]);
      await t.check('green', { ran: 1, failed: 0 });
      assert.equal((await t.kinds('exit')).at(-1)?.['reason'], 'done');
      const text = await summary(t);
      assert.match(text, /app\/unit failed during .*\(last run: exit 1; /);
      assert.doesNotMatch(text, /The route ended/);
    }, CONFIG);
  });

  it('a last check that never started does not block: the route ends done and the report says it did not run, not that it is red or passed', async () => {
    await withTask(async (t) => {
      t.runner.outFor = (command) => (command.startsWith('jest') ? { exitCode: 127, stdout: 'sh: jest: command not found\n' } : null);
      await t.start({ text: 'fix `total` for an empty list', headless: true });
      await t.edit();
      await t.check('green', { ran: 1, failed: 0 });
      await stop(t);
      assert.equal((await t.kinds('exit')).at(-1)?.['reason'], 'done');
      const text = await summary(t);
      assert.match(text, /app\/unit could not run during the end checks \(last run: exit 127; /);
      assert.doesNotMatch(text, /The route ended|is red/);
    }, CONFIG);
  });

  it('the verdict reads green runs only: a red-phase run, failed or passed, does not block (a passed one is a gap)', async () => {
    const NO_CHECKS = CONFIG.replace(/^(\s+)(unit|typecheck|format):.*$/gm, '$1$2: null');
    for (const [exit, blocked] of [[1, false], [0, false]] as const) {
      await withTask(async (t) => {
        await t.start({ text: 'fix `total` for an empty list', headless: true });
        await t.edit();
        const message = await t.check('red', null, exit);
        assert.equal((await t.kinds('exit')).at(-1)?.['reason'] === 'blocked', blocked, `last check red, exit ${exit}: ${message.position}`);
      }, NO_CHECKS);
    }
  });

  it('(d) a failed independent review does not block, nor does a partial one: the route ends done and the failed one is a Not verified line', async () => {
    for (const [status, reason] of [['error', 'done'], ['partial', 'done']] as const) {
      await withTask(async (t) => {
        await t.fx.repo.write(PLAN, TWO);
        await t.start({ plan: PLAN, text: 'fix `total` for an empty list iteration 2' });
        await t.edit();
        await t.check('green', { ran: 1, failed: 0 });
        await t.review([], { status });
        await stop(t);
        const exit = (await t.kinds('exit')).at(-1)?.['reason'];
        assert.equal(exit, reason, status);
        if (status === 'error') assert.match(await summary(t), /- The independent review failed/);
        assert.doesNotMatch(await summary(t), /The route ended/);
      });
    }
  });

  it('a refused reviewer answer is a failed review in the report and never a pass: the Review line says failed, with no "no findings" or "clean"', async () => {
    await withTask(async (t) => {
      await t.fx.repo.write(PLAN, TWO);
      await t.start({ plan: PLAN, text: 'fix `total` for an empty list iteration 2' });
      await t.edit();
      await t.check('green', { ran: 1, failed: 0 });
      await t.review([], { status: 'error' });
      const report = await readFile(path.join(t.dir, 'report.md'), 'utf8');
      assert.match(report, /^- review failed$/m);
      assert.match(report, /^- The independent review failed/m);
      assert.doesNotMatch(report, /no findings|clean/);
    });
  });

  it('a failed review is stated once for the model: the report has the reason, the exit header does not repeat it', async () => {
    await withTask(async (t) => {
      await t.fx.repo.write(PLAN, TWO);
      await t.start({ plan: PLAN, text: 'fix `total` for an empty list iteration 2' });
      await t.edit();
      await t.check('green', { ran: 1, failed: 0 });
      const ended = await t.review([], { status: 'error' });
      assert.doesNotMatch(ended.text, /ended: blocked/);
      const report = await readFile(path.join(t.dir, 'report.md'), 'utf8');
      assert.doesNotMatch(ended.text, /independent review failed/i);
      assert.equal(`${ended.text}\n${report}`.match(/^- The independent review failed/gm)?.length, 1);
      assert.doesNotMatch(report, /The route ended/);
    });
  });

  it('a task route that ends without finish still writes report.md, and says why it ended', async () => {
    await withTask(async (t) => {
      await t.start({});
      await t.edit();
      await t.start({});
      assert.deepEqual((await t.kinds('exit')).map((entry) => entry['reason']), ['interrupted']);
      const interrupted = await readFile(path.join(t.dir, 'report.md'), 'utf8');
      assert.match(interrupted, /^# Task report\n\*\*Done\*\*\nFiles changed: unknown \(the route ended before the verdict\)\.\n/);
      assert.match(interrupted, /\n- route ended without finish: interrupted \(a new route started\)/);
      await t.fx.engine.stop('ord-7', 'human', 'user stopped');
      assert.match(await readFile(path.join(t.dir, 'report.md'), 'utf8'), /\n- The route ended human: user stopped/);
    });
  });

  it('a report that cannot be built from an unreadable ledger says so, with the reason', async () => {
    await withTask(async (t) => {
      await t.start({});
      const head = (await t.kinds('route')).at(-1)!;
      const broken = { append: async () => head, read: async () => ({ state: 'unreadable' as const, reason: 'line 3 is not JSON', line: 3 }) };
      const out = await writeTaskReport(t.fx.runtime, t.fx.routes, taskDirFor(t.fx.repo.root, 'ord-7'), broken, t.fx.routes.route('task')!, head);
      assert.deepEqual(out, { unreadable: 'line 3 is not JSON' });
    });
  });

  it('an end of the route on an unreadable ledger returns the reason, so the interrupt and route stop can say nothing was written', async () => {
    await withTask(async (t) => {
      await t.start({});
      const head = (await t.kinds('route')).at(-1)!;
      const broken = { append: async () => head, read: async () => ({ state: 'unreadable' as const, reason: 'line 3 is not JSON', line: 3 }) };
      const out = await closeRoute(t.fx.runtime, t.fx.routes, taskDirFor(t.fx.repo.root, 'ord-7'), broken, { route: head.id, reason: 'human' });
      assert.deepEqual(out, { unanswered: [], unreadable: 'line 3 is not JSON' });
    });
  });

  it('done adds no exit line', async () => {
    await withTask(async (t) => {
      await t.start({});
      await t.fx.engine.stop('ord-7', 'done');
      assert.doesNotMatch(await readFile(path.join(t.dir, 'summary.md'), 'utf8'), /The route ended/);
    });
  });
});
