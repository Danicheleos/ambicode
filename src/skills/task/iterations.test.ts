import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { taskFixture, ORDERS } from '#testing/fixtures/task-fixture';
import { SESSION_A } from '#testing/fixtures/ids';
import { doneIterations } from '#modules/evidence/task/iterations';
import { resolveTaskDir } from '#modules/evidence/task/task-dir';
import { MODULE_HANDLERS } from '../common.ts';
import type { HandlerInput } from '#types/harness';

type Fixture = Awaited<ReturnType<typeof taskFixture>>;

const PLAN = '.ambicode/tasks/ord-7/plan.md';
const TWO = '# Plan\n\n## Iteration 1\nAdd the guard.\n\n## Iteration 2\nSeed the reduce.\n';
const TEXT = 'fix `total` for an empty list';

async function withTask(body: (t: Fixture) => Promise<void>, plan = TWO): Promise<void> {
  const t = await taskFixture();
  try {
    await t.fx.repo.write(PLAN, plan);
    await body(t);
  } finally {
    await t.fx.dispose();
  }
}

const routes = async (t: Fixture) => t.kinds('route');
const iterationOf = async (t: Fixture, route: number): Promise<unknown> => {
  const id = (await routes(t))[route]!.id;
  return (await t.kinds('step')).find((entry) => entry['step'] === 'start' && entry['route'] === id)?.['iteration'];
};
const entriesOf = (t: Fixture) => t.ledger();
const gates = async (t: Fixture): Promise<unknown[]> => (await t.kinds('gate')).map((entry) => entry['gate']);
const stop = (t: Fixture) => t.fx.engine.stopHook({ hook_event_name: 'Stop', session_id: SESSION_A, cwd: t.fx.repo.root, scratchpad_dir: t.fx.scratchpad }, { repositoryRoot: t.fx.repo.root, where: '.' });

describe('task route: the iteration loop', { concurrency: 4 }, () => {
  it('--plan typed as ./path or an absolute path is recorded as the repository path the plan note carries', async () => {
    for (const typed of [`./${PLAN}`, (root: string) => path.join(root, PLAN)]) {
      await withTask(async (t) => {
        await t.start({ plan: typeof typed === 'string' ? typed : typed(t.fx.repo.root), text: TEXT });
        assert.equal(((await routes(t))[0]!['args'] as { plan?: unknown }).plan, PLAN);
      });
    }
  });

  it('no iteration in the request: one route briefs every iteration in order, one review follows, and the run ends done for all of them', async () => {
    await withTask(async (t) => {
      const started = await t.start({ plan: PLAN, text: TEXT });
      assert.match(started.text.split('\n')[0]!, /· iteration 1-2\/2 · step change/);
      const work = await t.work();
      assert.match(work, /iterations 1-2 of 2\n\n# Plan\n\n## Iteration 1\nAdd the guard\.\n\n## Iteration 2\nSeed the reduce\./);
      await t.edit();
      assert.equal((await t.check('green', { ran: 1, failed: 0 })).position, 'review-agent', 'the one review starts with no question');
      assert.equal((await t.review([])).position, 'complete');
      assert.equal((await routes(t)).length, 1, 'no second route');
      assert.equal((await t.kinds('review')).filter((entry) => entry['stage'] === 'recorded').length, 1);
      assert.deepEqual(await gates(t), ['checks-offer'], 'no review question, no next-offer; the full key is asked once');
      assert.deepEqual((await t.kinds('exit')).map((entry) => entry['reason']), ['done'], 'the route ends at its review');
      assert.deepEqual([...doneIterations(await entriesOf(t))], [1, 2], 'a done exit marks every covered iteration');
      await t.start({ plan: PLAN, text: TEXT });
      assert.deepEqual((await t.kinds('exit')).map((entry) => entry['reason']).at(-1), 'iterations-complete');
    });
  });

  it('headless with no iteration in the request: one route covers every iteration, and no review runs', async () => {
    await withTask(async (t) => {
      const started = await t.start({ plan: PLAN, text: TEXT, headless: true });
      assert.match(started.text.split('\n')[0]!, /· iteration 1-2\/2 · step change/, 'the header names the range');
      await t.edit();
      const after = await t.check('green', { ran: 1, failed: 0 });
      assert.equal(after.position, 'complete', 'no review step: the route ends');
      assert.equal((await t.kinds('review')).length, 0);
      assert.equal((await routes(t)).length, 1);
    });
  });

  it('`iteration 2` in the request: only iteration 2, its review runs with no question, and the route ends done', async () => {
    await withTask(async (t) => {
      await t.start({ plan: PLAN, text: `${TEXT} iteration 2` });
      await t.edit();
      const reviewed = await t.check('green', { ran: 1, failed: 0 });
      assert.equal(reviewed.position, 'review-agent');
      assert.equal((await t.review([])).position, 'complete');
      await stop(t);
      assert.equal((await routes(t)).length, 1);
      assert.equal(await iterationOf(t, 0), 2);
      assert.equal((await t.kinds('exit')).at(-1)?.['reason'], 'done');
    });
  });

  it('`iteration 1` of two: iteration 1 only, its review ends the task and no second route opens', async () => {
    await withTask(async (t) => {
      await t.start({ plan: PLAN, text: `iteration 1 ${TEXT}` });
      await t.edit();
      await t.check('green', { ran: 1, failed: 0 });
      assert.equal((await t.review([])).position, 'complete');
      await stop(t);
      assert.equal((await routes(t)).length, 1);
      assert.deepEqual(await gates(t), ['checks-offer']);
      assert.equal((await t.kinds('exit')).at(-1)?.['reason'], 'done');
    });
  });

  it('a later start with no iteration picks the first one not done', async () => {
    await withTask(async (t) => {
      await t.start({ plan: PLAN, text: `${TEXT} iteration 1` });
      await t.edit();
      await t.check('green', { ran: 1, failed: 0 });
      await t.review([]);
      await stop(t);
      await t.start({ plan: PLAN, text: TEXT });
      assert.equal(await iterationOf(t, 1), 2);
      assert.match(await t.work(), /iteration 2 of 2/);
    });
  });

  it('a failed change released by the check limit ends the loop: no second route', async () => {
    await withTask(async (t) => {
      await t.start({ plan: PLAN, text: TEXT });
      await t.edit();
      await t.check('green', null, 1);
      await t.append({ kind: 'limit', which: 'check', step: 'change', phase: 'green', count: 5 });
      let message = await t.next();
      for (let round = 0; round < 4 && message.position === 'review-agent'; round += 1) message = await t.review([]);
      assert.equal((await routes(t)).length, 1);
    });
  });

  it('a route stopped blocked after its change is not done: the next start redoes from iteration 1', async () => {
    await withTask(async (t) => {
      await t.start({ plan: PLAN, text: TEXT });
      await t.edit();
      await t.fx.engine.stop('ord-7', 'blocked', 'stopped');
      assert.deepEqual((await t.kinds('exit')).map((entry) => entry['reason']), ['blocked']);
      await t.start({ plan: PLAN, text: TEXT });
      assert.deepEqual([await iterationOf(t, 0), await iterationOf(t, 1)], [1, 1]);
    });
  });

  it('a route that ends blocked marks no iteration done', async () => {
    await withTask(async (t) => {
      await t.start({ plan: PLAN, text: TEXT });
      await t.edit();
      await t.check('green', null, 1);
      await t.fx.engine.stop('ord-7', 'blocked', 'fix limit spent');
      assert.deepEqual((await t.kinds('exit')).map((entry) => entry['reason']), ['blocked']);
      assert.equal((await routes(t)).length, 1);
      assert.deepEqual([...doneIterations(await entriesOf(t))], []);
    });
  });

  it('a route interrupted mid-change is not an iteration done: the restart redoes the same iteration', async () => {
    await withTask(async (t) => {
      await t.start({ plan: PLAN });
      await t.start({ plan: PLAN });
      assert.deepEqual((await t.kinds('exit')).map((entry) => entry['reason']), ['interrupted']);
      assert.deepEqual([await iterationOf(t, 0), await iterationOf(t, 1)], [1, 1]);
    });
  });

  it('the last iteration of a plan ends at the one write, with no second route', async () => {
    await withTask(async (t) => {
      await t.start({ plan: PLAN, text: TEXT });
      await t.edit();
      await t.check('green', { ran: 1, failed: 0 });
      assert.equal((await t.review([])).position, 'complete');
      assert.equal((await routes(t)).length, 1);
    }, '# Plan\n\n## Iteration 1\nAdd the guard.\n');
  });
  it('an unnamed start skips an iteration already done: the brief holds the others in order, and a done exit marks them all', async () => {
    await withTask(async (t) => {
      await t.start({ plan: PLAN, text: `${TEXT} iteration 2` });
      await t.edit();
      await t.check('green', { ran: 1, failed: 0 });
      await t.review([]);
      await stop(t);
      await t.start({ plan: PLAN, text: TEXT });
      const work = await t.work();
      assert.match(work, /iterations 1-3 of 3/);
      assert.match(work, /## Iteration 1\nAdd the guard\.\n\n## Iteration 3\nWire it\./);
      assert.doesNotMatch(work, /## Iteration 2/);
    }, `${TWO}\n## Iteration 3\nWire it.\n`);
  });

  it('the change step of an unnamed route allows 2 checks per phase for each covered iteration; a named one keeps 5', async () => {
    const THREE = `${TWO}\n## Iteration 3\nWire it.\n`;
    await withTask(async (t) => {
      await t.start({ plan: PLAN, text: TEXT });
      t.runner.out = { exitCode: 1, stdout: 'Tests: 1 failed\n' };
      for (let run = 0; run < 6; run += 1) assert.equal((await t.runCheck({ phase: 'green' })).outcome, 'ran');
      await assert.rejects(t.runCheck({ phase: 'green' }), /6 green checks already ran/);
    }, THREE);
    await withTask(async (t) => {
      await t.start({ plan: PLAN, text: `${TEXT} iteration 2` });
      t.runner.out = { exitCode: 1, stdout: 'Tests: 1 failed\n' };
      for (let run = 0; run < 5; run += 1) assert.equal((await t.runCheck({ phase: 'green' })).outcome, 'ran');
      await assert.rejects(t.runCheck({ phase: 'green' }), /5 green checks already ran/);
    }, THREE);
  });

  it('a route started after one that was interrupted keeps its baseline: the work it left is not "already changed"', async () => {
    await withTask(async (t) => {
      await t.start({ plan: PLAN, text: TEXT });
      await t.edit();
      await t.start({ plan: PLAN, text: TEXT });
      const baselines = await t.kinds('baseline');
      assert.equal(baselines.length, 2);
      assert.deepEqual(baselines[1]!['dirty'], baselines[0]!['dirty']);
      assert.equal(baselines[1]!['tree'], baselines[0]!['tree']);
      assert.deepEqual((baselines[1]!['dirty'] as unknown[]), [], 'the interrupted route edited after its baseline, so the edit is not in it');
    });
  });

  it('a route started after one that finished takes a fresh baseline: the finished work is already changed', async () => {
    await withTask(async (t) => {
      await t.start({ plan: PLAN, text: `${TEXT} iteration 1` });
      await t.edit();
      await t.check('green', { ran: 1, failed: 0 });
      await t.review([]);
      await stop(t);
      await t.start({ plan: PLAN, text: TEXT });
      const baselines = await t.kinds('baseline');
      assert.deepEqual((baselines[1]!['dirty'] as { path: string }[]).map((entry) => entry.path), ['src/orders.ts']);
    });
  });

  it('R3 an unreadable plan is a failed step: it is recorded on the ledger and the error names the retry and give-up commands', async () => {
    const t = await taskFixture();
    try {
      await mkdir(path.join(t.fx.repo.root, PLAN), { recursive: true });
      await assert.rejects(t.start({ text: TEXT }), (error: { code?: string; details?: string[] }) => {
        assert.equal(error.code, 'plan-unreadable');
        assert.match((error.details ?? []).join('\n'), /still open at step start\. Retry: .*route next --task ord-7\n.*Give up: .*route stop --task ord-7 --reason blocked --detail "start: plan-unreadable"/);
        return true;
      });
      const failed = (await t.kinds('step')).filter((entry) => entry['step'] === 'start' && entry['status'] === 'failed');
      assert.deepEqual(failed.map((entry) => entry['code']), ['plan-unreadable']);
    } finally {
      await t.fx.dispose();
    }
  });

  it('R4 search.map states an unreadable plan as a failed step instead of throwing it raw', async () => {
    const t = await taskFixture();
    try {
      await mkdir(path.join(t.fx.repo.root, PLAN), { recursive: true });
      const route = { id: '1', at: '2026-11-18T09:00:00.000Z', kind: 'route', skill: 'task' };
      const input = {
        view: { task: 'ord-7', routeId: '1', chainIds: ['1'], skill: 'task', position: 'map', session: SESSION_A },
        ledger: { read: async () => ({ state: 'ok', entries: [route] }), append: async (entry: object) => entry },
        runtime: t.fx.runtime, dir: await resolveTaskDir(t.fx.runtime, 'ord-7'), context: {}, args: { text: TEXT, plan: null, iteration: null, project: null, requirements: [] }, params: [], raisedBy: 'map', revise: null, produced: [],
      } as unknown as HandlerInput;
      const result = await MODULE_HANDLERS['search.map']!(input);
      assert.equal(result.state, 'failed');
      assert.equal((result as { code?: string }).code, 'plan-unreadable');
    } finally {
      await t.fx.dispose();
    }
  });

  it('a plan that exists but cannot be read stops the start with its cause; a missing plan stays no plan', async () => {
    const t = await taskFixture();
    try {
      const rejected = { code: 'plan-unreadable', message: /plan\.md cannot be read: [A-Z]+\./ };
      await mkdir(path.join(t.fx.repo.root, PLAN), { recursive: true });
      await assert.rejects(t.start({ text: TEXT }), rejected);
      await assert.rejects(t.start({ plan: PLAN, text: TEXT }), rejected);
      assert.deepEqual(await t.kinds('gate'), []);
      await rm(path.join(t.fx.repo.root, PLAN), { recursive: true });
      assert.equal((await t.start({ text: TEXT })).position, 'change');
      assert.equal((await t.start({ plan: PLAN, text: TEXT })).position, 'change');
      // A path under a file (ENOTDIR) names nothing either.
      assert.equal((await t.start({ plan: 'package.json/plan.md', text: TEXT })).position, 'change');
    } finally {
      await t.fx.dispose();
    }
  });

});
