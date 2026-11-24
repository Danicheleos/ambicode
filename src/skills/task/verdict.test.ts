import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { gapsOf } from '#modules/evidence/report/report';
import type { LedgerEntry } from '#types/modules/evidence';
import type { HandlerInput, HandlerResult } from '#types/harness';
import { TASK_HANDLERS } from './handlers.ts';

let counter = 0;
const entry = (kind: string, fields: object = {}): LedgerEntry => ({ id: `${(counter += 1)}`, at: '2026-11-17T10:00:00.000Z', kind, route: '1', ...fields });
const check = (key: string, phase: string, exit: number): LedgerEntry => entry('check', { key, phase, exit, files: ['src/a.ts'], output: '.ambicode/tasks/t/checks/run.log', bytes: 10, ms: 1 });
const route = { id: '1', at: '2026-11-17T09:59:00.000Z', kind: 'route', skill: 'task', args: {}, mode: 'interactive', channel: 'hook' } as LedgerEntry;

/** `task.verdict` on a ledger alone: no baseline tree and no baseline, so only the check facts decide. */
const verdict = (entries: LedgerEntry[]): Promise<HandlerResult> => {
  const input = {
    view: { task: 't', routeId: '1', chainIds: ['1'], skill: 'task', position: 'report-step', session: 's' },
    ledger: { read: async () => ({ state: 'ok', entries }), append: async (appended: LedgerEntry) => appended },
    runtime: {}, dir: {}, context: {}, args: {}, params: [], raisedBy: '', revise: null, produced: [],
  } as unknown as HandlerInput;
  return TASK_HANDLERS['task.verdict']!(input);
};
const exitOf = (result: HandlerResult): string | undefined => (result as { exit?: string }).exit;
const detailOf = (result: HandlerResult): string => String((result as { exitDetail?: string }).exitDetail);

describe('task.verdict reads the newest green run of every key', () => {
  it('B7 a red key followed by a passing key is blocked, naming the red key', async () => {
    const result = await verdict([route, check('app/unit', 'green', 1), check('app/typecheck', 'green', 0)]);
    assert.equal(exitOf(result), 'blocked');
    assert.match(detailOf(result), /app\/unit/);
  });

  it('B7 a key whose newest green run passed is not blocked by its earlier red run', async () => {
    assert.equal(exitOf(await verdict([route, check('app/unit', 'green', 1), check('app/typecheck', 'green', 0), check('app/unit', 'green', 0)])), undefined);
  });

  it('B7 a red-phase run is no blocker, in either order: a zero-exit one stays a gap', async () => {
    const red = entry('limit', { which: 'red-unproven', count: 1, step: 'tests', cause: 'zero-exit', key: 'app/unit', files: ['src/a.ts'] });
    for (const entries of [[route, check('app/unit', 'green', 0), check('app/unit', 'red', 0), red], [route, check('app/unit', 'red', 0), red, check('app/unit', 'green', 0)]]) {
      assert.equal(exitOf(await verdict(entries)), undefined);
      assert.match(gapsOf(entries).join('\n'), /app\/unit passed during the tests: the new tests do not fail before the change/);
    }
  });

  it('R2 a green attempt that timed out or could not spawn leaves only a not-run limit: it blocks, newer than a pass, and a later pass lifts it', async () => {
    const notRun = (key: string) => entry('limit', { which: 'green-unproven', count: 1, step: 'change', cause: 'not-run', key, files: ['src/a.ts'] });
    for (const entries of [[route, notRun('app/unit')], [route, check('app/unit', 'green', 0), notRun('app/unit')]]) {
      const result = await verdict(entries);
      assert.equal(exitOf(result), 'blocked');
      assert.match(detailOf(result), /app\/unit.*did not start/);
    }
    assert.equal(exitOf(await verdict([route, notRun('app/unit'), check('app/unit', 'green', 0)])), undefined);
    assert.equal(exitOf(await verdict([route, notRun('app/lint'), check('app/unit', 'green', 0)])), 'blocked', 'another key passing does not lift it');
  });

  it('a green run that never started blocks and says so', async () => {
    const result = await verdict([route, check('app/unit', 'green', 127)]);
    assert.equal(exitOf(result), 'blocked');
    assert.match(detailOf(result), /app\/unit.*did not start \(exit 127\)/);
  });
});
