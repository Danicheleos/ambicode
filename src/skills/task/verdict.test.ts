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

describe('task.verdict ends the route done whatever the checks left, and the report keeps them as Not verified lines', () => {
  it('a red key, even with a passing key after it, is no exit: the report lists the key and the exit', async () => {
    const entries = [route, check('app/unit', 'green', 1), check('app/typecheck', 'green', 0)];
    assert.equal(exitOf(await verdict(entries)), undefined);
    assert.match(gapsOf(entries).join('\n'), /^app\/unit: last run: exit 1; /m);
  });

  it('a red-phase run is no blocker, in either order: a zero-exit one stays a gap', async () => {
    const red = entry('limit', { which: 'red-unproven', count: 1, step: 'tests', cause: 'zero-exit', key: 'app/unit', files: ['src/a.ts'] });
    for (const entries of [[route, check('app/unit', 'green', 0), check('app/unit', 'red', 0), red], [route, check('app/unit', 'red', 0), red, check('app/unit', 'green', 0)]]) {
      assert.equal(exitOf(await verdict(entries)), undefined);
      assert.match(gapsOf(entries).join('\n'), /app\/unit passed during the tests: the new tests do not fail before the change/);
    }
  });

  it('a green attempt that timed out or could not spawn (a not-run limit), or never started (exit 127), is no exit: a later pass clears its line, nothing else does', async () => {
    const notRun = (key: string) => entry('limit', { which: 'green-unproven', count: 1, step: 'change', cause: 'not-run', key, files: ['src/a.ts'] });
    assert.equal(exitOf(await verdict([route, notRun('app/unit')])), undefined);
    assert.match(gapsOf([route, notRun('app/unit')]).join('\n'), /app\/unit could not run during the change/);
    assert.equal(gapsOf([route, notRun('app/unit'), check('app/unit', 'green', 0)]).length, 0);
    assert.equal(gapsOf([route, notRun('app/lint'), check('app/unit', 'green', 0)]).length, 1, 'another key passing does not clear it');
    const never = [route, check('app/unit', 'green', 127)];
    assert.equal(exitOf(await verdict(never)), undefined);
    assert.match(gapsOf(never).join('\n'), /app\/unit: last run: exit 127/);
  });
});
