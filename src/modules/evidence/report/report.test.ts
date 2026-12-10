import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkFacts, factsOf, gapLinesOf, gapsOf, reviewFact, taskReportOf } from './report.ts';
import type { LedgerEntry } from '#types/modules/evidence';

let counter = 0;
const entry = (kind: string, fields: object = {}): LedgerEntry => ({ id: `a1b2c3d4-${(counter += 1)}`, at: '2026-10-05T10:00:00.000Z', kind, ...fields });
const check = (fields: object): LedgerEntry => entry('check', { key: 'web/unit', files: [], exit: 0, phase: 'green', output: '.ambicode/tasks/t/checks/run.log', bytes: 7, ms: 10, ...fields });
const pointer = (exit: number): string => `last run: exit ${exit}; 7 bytes of output in .ambicode/tasks/t/checks/run.log`;
const route = (fields: object = {}): LedgerEntry => entry('route', { skill: 'task', args: 'x', mode: 'interactive', channel: 'hook', trusted: true, session: 'a1b2c3d4', epoch: 1, ...fields });
const review = (reviewId: string, findings: number, fields: object = {}): LedgerEntry => entry('review', { reviewId, stage: 'recorded', status: 'complete', reviewerRan: true, findings, omissions: 0, ...fields });

describe('gapsOf: checks never claim more than the ledger says', () => {
  it('a task run on a draft plan, by a human or by default, says the plan was not accepted; stopping on it lists nothing', () => {
    const answer = (option: string, kind = 'default-taken') => entry(kind, { route: 'r', gate: 'plan-unaccepted', instance: null, answer: option, via: 'headless' });
    assert.deepEqual(gapsOf([answer('run on the draft')]), ['plan-unaccepted: default taken, "run on the draft" (headless)', 'plan run without being accepted']);
    assert.deepEqual(gapsOf([answer('run on the draft', 'acceptance')]), ['plan run without being accepted'], 'a human who chose to run on the draft accepted nothing: the gap shows too');
    assert.deepEqual(gapsOf([answer('stop', 'acceptance')]), []);
  });

  it('a flag that named "run on the draft" was declined, the route still at the gate: nothing ran on the draft', () => {
    const declined = entry('declined', { route: 'r', gate: 'plan-unaccepted', instance: null, answer: 'run on the draft', via: 'flag', reason: 'acting-needs-human' });
    assert.deepEqual(gapsOf([declined]), ['plan-unaccepted: declined "run on the draft" (acting-needs-human)']);
  });

  it('a gate answered by a preset --answer says so, naming the gate; the same answer given at the print by the hook says nothing', () => {
    const accept = (fields: object) => entry('acceptance', { route: 'r', gate: 'plan-accept', instance: 'p', answer: 'Accept', ...fields });
    const preset = gapsOf([accept({ via: 'prompt', preanswer: 'a1b2c3d4-0', trusted: true })]);
    assert.equal(preset.length, 1);
    assert.match(preset[0]!, /plan-accept.*preset.*args/i);
    assert.deepEqual(gapsOf([accept({ via: 'hook' })]), []);
  });

  it('a preset answer to a gate whose answer already has a line gives that one line, saying it was preset', () => {
    const preset = (gate: string, answer: string, fields: object = {}) => entry('acceptance', { route: 'r', gate, instance: 'p', answer, via: 'prompt', preanswer: 'a1b2c3d4-0', trusted: true, ...fields });
    const one = (gaps: string[], expected: RegExp) => {
      assert.equal(gaps.length, 1, gaps.join('\n'));
      assert.match(gaps[0]!, expected);
      assert.match(gaps[0]!, /preset.*args/i);
    };
    const print = entry('gate', { id: 'p', route: 'r', gate: 'check-only-unauthorized', values: { key: ['web/unit'], files: [] } });
    one(gapsOf([print, preset('check-only-unauthorized', 'decline')]), /check-only-unauthorized: declined "decline" for web\/unit/);
    one(gapsOf([preset('plan-unaccepted', 'run on the draft')]), /plan run without being accepted/);
  });

  it('an exit lists each gate it left unanswered, whatever the reason; an exit that left none adds nothing', () => {
    const exit = (reason: string, fields: object = {}) => entry('exit', { route: 'r', reason, ...fields });
    assert.deepEqual(gapsOf([exit('interrupted', { unanswered: ['plan-unaccepted'] })]), ['plan-unaccepted: unanswered when the route ended (interrupted)']);
    assert.deepEqual(gapsOf([exit('blocked', { unanswered: ['plan-unaccepted'] })]), ['The route ended blocked', 'plan-unaccepted: unanswered when the route ended (blocked)']);
    assert.deepEqual(gapsOf([exit('interrupted')]), []);
  });


  it('a nonzero last exit and a declined key are not verified', () => {
    const gaps = gapsOf([
      check({ key: 'web/e2e', phase: 'green', exit: 2 }),
      entry('declined', { route: 'r', gate: 'check:web/slow', instance: null, answer: 'no', via: 'flag', reason: 'acting-needs-human' }),
    ]);
    assert.deepEqual(gaps, [`web/e2e: ${pointer(2)}`, 'check:web/slow: declined "no" (acting-needs-human)']);
  });

  it('a recorded step failure and drafts that failed their check are not verified; a failed step with no record is not', () => {
    const gaps = gapsOf([
      entry('step', { route: 'r', step: 'plan-check', actor: 'code', status: 'failed', cause: 'route-next', recorded: true, code: 'plan-body-missing', message: 'plan.md does not exist' }),
      entry('step', { route: 'r', step: 'scan', actor: 'code', status: 'failed', cause: 'route-next', code: 'script-failed', message: 'crashed' }),
      entry('policy', { route: 'r', stage: 'drafts', path: 'd', contentHash: 'h', drafts: [], errors: 2 }),
    ]);
    assert.deepEqual(gaps, ['plan-check: plan.md does not exist', 'rules drafts: 2 check errors']);
  });

  it('a recorded step failure message longer than 160 characters reaches the gaps whole', () => {
    const message = `scan exited 2: ${'a long line of tool output; '.repeat(12)}end`;
    assert.ok(message.length > 160);
    const gaps = gapsOf([entry('step', { route: 'r', step: 'scan', actor: 'code', status: 'failed', cause: 'route-next', recorded: true, code: 'script-failed', message })]);
    assert.deepEqual(gaps, [`scan: ${message}`]);
  });

  it('merge request fetch errors longer than 160 characters reach the gaps whole', () => {
    const long = `${'a long line of tool output; '.repeat(8)}end`;
    assert.ok(long.length > 160);
    const gaps = gapsOf([
      entry('step', { route: 'r', step: 'mr-fetch', actor: 'code', status: 'completed', cause: 'route-next', commitsError: long, discussionsError: long }),
    ]);
    assert.ok(gaps.includes(`merge request commits not fetched: ${long}`));
    assert.ok(gaps.includes(`existing merge request discussions not fetched: ${long}`));
  });

  it('a delivery, a completion or an exit code alone is no gap and no test result', () => {
    const entries = [entry('step', { route: 'r', step: 'fix', actor: 'model', status: 'completed', cause: 'route-next' }), entry('exit', { route: 'r', reason: 'done' })];
    assert.deepEqual(gapsOf(entries), []);
    assert.deepEqual(checkFacts(entries), []);
    assert.doesNotMatch(factsOf(entries), /passed/);
  });

  it('only the last run of a key decides whether it is verified', () => {
    assert.deepEqual(gapsOf([check({ phase: 'green', exit: 1 }), check({})]), []);
    assert.deepEqual(gapsOf([check({}), check({ exit: 1 })]), [`web/unit: ${pointer(1)}`]);
  });

  it('B8 B10 a failure is one line carrying the pointer, and a run of another phase of the same key does not hide it', () => {
    const limit = (which: string, cause: string, fields: object = {}) => entry('limit', { route: 'r', which, count: 1, step: 'change', cause, key: 'web/unit', files: [], ...fields });
    const red = check({ phase: 'green', exit: 1 });
    assert.deepEqual(gapsOf([red, limit('green-unproven', 'nonzero-exit')]), [`web/unit failed during the change and no later run passed on these files (${pointer(1)})`]);
    const passedRed = check({ phase: 'red', exit: 0 });
    assert.deepEqual(gapsOf([red, limit('green-unproven', 'nonzero-exit'), passedRed, limit('red-unproven', 'zero-exit')]), [
      `web/unit failed during the change and no later run passed on these files (${pointer(1)})`,
      `web/unit passed during the change: the new tests do not fail before the change (${pointer(0)})`,
    ]);
    assert.deepEqual(gapsOf([red, passedRed]), [`web/unit: ${pointer(1)}`, `web/unit: ${pointer(0)}`], 'with no limit line the run is told on its own line');
  });

  it('a red-phase run that failed is proven: no gap for it; one that passed names the gap whatever the later runs of other phases', () => {
    assert.deepEqual(gapsOf([check({ phase: 'red', exit: 1 })]), []);
    const unproven = (fields: object = {}) => entry('limit', { route: 'r', which: 'red-unproven', count: 1, step: 'tests', cause: 'zero-exit', key: 'web/unit', files: ['a.spec.ts'], ...fields });
    assert.deepEqual(gapsOf([check({ phase: 'red', exit: 0, files: ['a.spec.ts'] }), unproven()]), [
      `web/unit passed during the tests: the new tests do not fail before the change (${pointer(0)})`,
    ]);
    assert.deepEqual(gapsOf([unproven(), check({ phase: 'red', exit: 1, files: ['a.spec.ts'] })]), [], 'a later red run that failed covers it');
    assert.deepEqual(gapsOf([unproven({ cause: 'not-run' })]), ['web/unit could not run during the tests']);
  });

  it('a red run names the file holding its whole output, with its size', () => {
    const red = check({ exit: 1, output: '.ambicode/tasks/t/checks/web-unit_1.log', bytes: 90 });
    assert.deepEqual(gapsOf([red]), ['web/unit: last run: exit 1; 90 bytes of output in .ambicode/tasks/t/checks/web-unit_1.log']);
  });

  it('a long recorded message, event, key or reason reaches the gaps whole', () => {
    const long = `${'a long line of tool output; '.repeat(20)}end`;
    const gaps = gapsOf([
      entry('limit', { route: 'r', which: 'note-not-saved', message: long }),
      entry('limit', { route: 'r', which: 'hook-error', event: long, message: long }),
      entry('declined', { route: 'r', gate: long, instance: null, answer: long, via: 'hook', reason: long }),
      entry('exit', { route: 'r', reason: 'blocked', detail: long }),
    ]);
    assert.ok(gaps.includes(`The final message was not saved as the result note: ${long}`));
    assert.ok(gaps.includes(`The ${long} hook failed: ${long}`));
    assert.ok(gaps.some((gap) => gap.includes(`"${long}" (${long})`)));
    assert.ok(gaps.includes(`The route ended blocked: ${long}`));
  });
});

describe('gapsOf: what was skipped, declined or limited is visible', () => {
  it('lists declines, defaults with their via, limits, missing sources, a reviewer that did not run and a model-set headless', () => {
    const gaps = gapsOf([
      route({ mode: 'headless', channel: 'cli', trusted: false }),
      entry('declined', { route: 'r', gate: 'check-only-unauthorized', instance: null, answer: 'approve', via: 'flag', reason: 'acting-needs-human' }),
      entry('default-taken', { route: 'r', gate: 'scope', instance: null, answer: 'out of scope', via: 'never-asked' }),
      entry('default-taken', { route: 'r', gate: 'plan-accept', instance: null, answer: 'Reject', via: 'headless' }),
      entry('limit', { route: 'r', which: 'repeat', count: 2, step: 'ground' }),
      entry('envelope', { sources: [], builtFrom: 'args', asked: ['A-1', 'A-2'], missingAsked: ['A-2'], hash: 'h' }),
      entry('review', { reviewId: 'local_2', status: 'partial', reviewerRan: false, findings: 0, omissions: 3 }),
    ]).join('\n');
    for (const tokens of [['check-only-unauthorized', 'approve', 'acting-needs-human'], ['scope', 'out of scope', 'never-asked'], ['plan-accept', 'Reject', 'headless'], ['repeated', '2'], ['A-2'], ['independent review'], ['untrusted']]) {
      assert.ok(gaps.split('\n').some((gap) => tokens.every((token) => gap.includes(token))), tokens.join(' + '));
    }
  });

  it('a trusted headless start lists no untrusted-start line; a complete review is not listed', () => {
    assert.deepEqual(gapsOf([route({ skill: 'plan', mode: 'headless', channel: 'hook', trusted: true }), entry('review', { reviewId: 'r', status: 'complete', reviewerRan: true })]), []);
    const headless = gapsOf([route({ mode: 'headless', channel: 'hook', trusted: true }), entry('review', { reviewId: 'r', status: 'complete', reviewerRan: true })]);
    assert.equal(headless.length, 1);
    assert.ok(headless[0]!.includes('headless'));
  });

  it('a headless task start states the independent review was not run; a plan start or an interactive task start does not', () => {
    const headless = gapsOf([route({ mode: 'headless', channel: 'hook', trusted: true })]);
    assert.equal(headless.length, 1);
    assert.ok(headless[0]!.includes('headless'));
    assert.deepEqual(gapsOf([route({ skill: 'plan', mode: 'headless', channel: 'hook', trusted: true })]), []);
    assert.deepEqual(gapsOf([route({ mode: 'interactive' })]), []);
  });

  it('a headless task start with --no-review gives the --no-review line only', () => {
    const skipped = gapsOf([route({ mode: 'headless', channel: 'hook', trusted: true, args: { noReview: true } })]);
    assert.equal(skipped.length, 1);
    assert.ok(skipped[0]!.includes('--no-review'));
  });

  it('a declined or default-taken check-only-unauthorized names the key and files of its print, or the whole project', () => {
    const print = (files: string[]) => entry('gate', { id: 'p', route: 'r', gate: 'check-only-unauthorized', values: { key: ['app/e2e'], files } });
    const taken = entry('default-taken', { route: 'r', gate: 'check-only-unauthorized', instance: 'p', answer: 'decline', via: 'headless' });
    assert.deepEqual(gapsOf([print(['src/a.ts']), taken]), ['check-only-unauthorized: default taken, "decline" (headless) for app/e2e on src/a.ts']);
    assert.deepEqual(gapsOf([print([]), taken]), ['check-only-unauthorized: default taken, "decline" (headless) for app/e2e on the whole project']);
    const declined = entry('declined', { route: 'r', gate: 'check-only-unauthorized', instance: 'p', answer: 'decline', via: 'flag' });
    assert.deepEqual(gapsOf([print([]), declined]), ['check-only-unauthorized: declined "decline" for app/e2e on the whole project']);
  });

  it('an interactive decline of check-only-unauthorized is listed like a declined entry; run is not', () => {
    const print = entry('gate', { id: 'p', route: 'r', gate: 'check-only-unauthorized', values: { key: ['app/e2e'], files: ['src/a.ts'] } });
    const answer = (value: string) => entry('acceptance', { route: 'r', gate: 'check-only-unauthorized', instance: 'p', answer: value, via: 'hook' });
    assert.deepEqual(gapsOf([print, answer('decline')]), ['check-only-unauthorized: declined "decline" for app/e2e on src/a.ts']);
    assert.deepEqual(gapsOf([print, answer('run')]), []);
  });

  it('a whole-project key the end step did not run is a Not verified line naming the key and the reason, until a run of the key on no files passes', () => {
    const skipped = entry('limit', { route: 'r', which: 'green-unproven', count: 1, step: 'scope-checks', cause: 'skipped', key: 'app/typecheck', files: [], detail: 'app has a key that runs by file' });
    assert.deepEqual(gapsOf([skipped]), ['app/typecheck not run during the end checks: it covers the whole project and app has a key that runs by file']);
    assert.deepEqual(gapsOf([skipped, skipped]), gapsOf([skipped]), 'the end step may record it twice: one line');
  });

  it('a fix delivered after the newest review that ran is a gap, from ledger order: a review after the fix, or none, is not', () => {
    const fix = entry('step', { route: 'r', step: 'fix', actor: 'model', status: 'delivered' });
    assert.deepEqual(gapsOf([review('a', 1), fix]), ['fix not re-reviewed']);
    assert.deepEqual(gapsOf([review('a', 1), fix, review('b', 0)]), []);
    assert.deepEqual(gapsOf([fix]), []);
    assert.ok(!gapsOf([review('a', 1, { reviewerRan: false }), fix]).includes('fix not re-reviewed'), 'a review that never ran is not one the fix follows');
  });

  it('a format that failed lists the key and outcome; formatted does not; an unconfigured formatter is no gap but is stated once as a fact', () => {
    const format = (outcome: string): LedgerEntry => entry('format', { key: 'app/format', files: [], exit: null, outcome });
    assert.deepEqual(gapsOf([format('refused')]), ['not formatted: app/format (refused)']);
    assert.deepEqual(gapsOf([format('failed')]), ['format run of app/format failed']);
    assert.deepEqual(gapsOf([format('formatted'), format('unconfigured')]), []);
    assert.deepEqual(checkFacts([format('unconfigured'), format('unconfigured')]), ['no formatter configured']);
    assert.deepEqual(checkFacts([format('formatted')]), []);
  });

  it('B6 a failed format names its output file, or says why the formatter did not run', () => {
    const format = (fields: object): LedgerEntry => entry('format', { key: 'app/format', files: [], outcome: 'failed', ...fields });
    assert.deepEqual(gapsOf([format({ exit: 2, output: '.ambicode/tasks/t/checks/app-format_1.log', bytes: 9 })]), ['format run of app/format failed: exit 2; 9 bytes of output in .ambicode/tasks/t/checks/app-format_1.log; files may have been written']);
    assert.deepEqual(gapsOf([format({ exit: null, detail: 'the formatter timed out', output: '.ambicode/tasks/t/checks/app-format_1.log', bytes: 5 })]), ['format run of app/format failed: the formatter timed out; 5 bytes of output in .ambicode/tasks/t/checks/app-format_1.log; files may have been written']);
    assert.deepEqual(gapsOf([format({ exit: null, detail: 'The check could not be started: spawn sh ENOENT.' })]), ['format run of app/format failed: The check could not be started: spawn sh ENOENT.']);
  });

  it('missing-produces at any step reads as a generic limit; the Stop hook own block is not a gap', () => {
    assert.deepEqual(gapsOf([entry('limit', { which: 'missing-produces', step: 'change', count: 3 })]), ['The required result was not produced during the change after 3 tries']);
    assert.deepEqual(gapsOf([entry('limit', { route: 'r', which: 'stop-block', count: 1 })]), []);
  });

  it('identical gaps are listed once', () => {
    const limit = (): LedgerEntry => entry('limit', { route: 'r', which: 'green-unproven', count: 1, step: 'change' });
    assert.deepEqual(gapsOf([route(), limit(), limit()]), ['A passing check was not proven during the change']);
  });

  it('entries that are not current are left out', () => {
    const old = check({ phase: 'green', exit: 1 });
    const stale = entry('declined', { route: 'r', gate: 'g', instance: null, answer: 'no', via: 'flag' });
    const entries = [old, stale, check({ key: 'web/other', exit: 3 })];
    assert.deepEqual(gapsOf(entries, (candidate) => candidate.id !== old.id && candidate.id !== stale.id), [`web/other: ${pointer(3)}`]);
    assert.equal(gapsOf(entries).length, 3);
  });

  it('a green-unproven limit is dropped once any later green check of the key passes on files covering the failed ones, in whatever step; kept when none did', () => {
    const four = ['main/a.json', 'main/b.json', 'main/c.ts', 'main/d.ts'];
    const limit = (): LedgerEntry => entry('limit', { route: 'r', which: 'green-unproven', count: 1, step: 'change', cause: 'nonzero-exit', key: 'web/unit', files: four });
    assert.deepEqual(gapsOf([route(), check({ exit: 1, files: four }), limit(), check({ exit: 0, files: [...four, 'main/e.ts'] })]), []);
    // The 5945 shape: the red run in change, then the fix step's own pass on a superset.
    assert.deepEqual(gapsOf([route(), check({ exit: 1, files: four }), limit(), entry('step', { step: 'format', status: 'completed' }), entry('step', { step: 'fix', status: 'delivered' }), check({ exit: 0, files: [...four, 'x/1.ts', 'x/2.ts', 'x/3.ts', 'x/4.ts', 'x/5.ts'] })]), []);
    assert.match(gapsOf([route(), check({ exit: 1, files: four }), limit()]).join(), /web\/unit failed during the change and no later run passed/);
  });

  it('a green-unproven limit survives a pass on a disjoint file or another check key', () => {
    const limit = entry('limit', { route: 'r', which: 'green-unproven', count: 1, step: 'change', cause: 'nonzero-exit', key: 'web/unit', files: ['service', 'test'] });
    const failed = check({ exit: 1, files: ['service', 'test'] });
    assert.match(gapsOf([route(), failed, limit, check({ exit: 0, files: ['other'] })]).join(), /web\/unit failed during the change and no later run passed/);
    assert.match(gapsOf([route(), failed, limit, check({ exit: 0, key: 'web/lint', files: ['service', 'test'] })]).join(), /web\/unit failed during the change and no later run passed/);
    assert.match(gapsOf([route(), failed, limit, check({ exit: 0, files: ['service'] })]).join(), /web\/unit failed during the change and no later run passed/);
  });

  it('a check limit that records its key and files names them and is cleared by a later covering pass of that key; without the pass, or without a key, the gap stays', () => {
    const four = ['main/a.ts', 'main/b.ts', 'main/c.ts', 'main/d.ts'];
    const limit = (fields: object = { key: 'web/unit', files: four, phase: 'green' }): LedgerEntry => entry('limit', { route: 'r', which: 'check', count: 2, step: 'change', ...fields });
    const named = /web\/unit not run during the change: 2 green checks had already run in the step \(main\/a\.ts, main\/b\.ts, main\/c\.ts, main\/d\.ts\)/;
    assert.deepEqual(gapsOf([route(), check({ exit: 1, files: four }), limit(), check({ exit: 0, files: [...four, 'main/e.ts'] })]), []);
    assert.match(gapsOf([route(), check({ exit: 1, files: four }), limit()]).join(), named);
    assert.match(gapsOf([route(), check({ exit: 1, files: four }), limit({}), check({ exit: 0, files: four })]).join(), /Checks kept failing during the change: stopped after 2 attempts/);
    assert.match(gapsOf([route(), check({ exit: 1, files: four }), limit(), check({ exit: 0, files: ['main/a.ts'] })]).join(), named);
    assert.match(gapsOf([route(), check({ exit: 1, files: four }), limit(), check({ exit: 0, phase: 'red', files: four })]).join(), named);
    assert.match(gapsOf([route(), limit({ key: 'web/lint', files: [], phase: 'green' })]).join(), /web\/lint not run during the change: 2 green checks had already run in the step \(whole project\)/);
  });

  it('B17 Checks does not say a key passed while its unproven limit stands: it names the files the pass did not cover', () => {
    const four = ['main/a.ts', 'main/b.ts', 'main/c.ts', 'main/d.ts'];
    const limit = entry('limit', { route: 'r', which: 'green-unproven', count: 1, step: 'change', cause: 'nonzero-exit', key: 'web/unit', files: four });
    const subset = [route(), check({ exit: 1, files: four }), limit, check({ exit: 0, files: ['main/a.ts', 'main/b.ts'] })];
    assert.deepEqual(checkFacts(subset), ['web/unit: passed on main/a.ts, main/b.ts, not on main/c.ts, main/d.ts']);
    assert.match(factsOf(subset), /Checks\n- web\/unit: passed on main\/a\.ts, main\/b\.ts, not on main\/c\.ts, main\/d\.ts\nNot verified\n- web\/unit failed during the change/);
    assert.deepEqual(checkFacts([route(), check({ exit: 1, files: four }), limit, check({ exit: 0, files: [...four, 'main/e.ts'] })]), ['web/unit: passed']);
    assert.deepEqual(checkFacts(subset, (candidate) => candidate !== limit), ['web/unit: passed'], 'a superseded limit says nothing');
    const whole = entry('limit', { route: 'r', which: 'green-unproven', count: 1, step: 'change', cause: 'nonzero-exit', key: 'web/unit', files: [] });
    assert.deepEqual(checkFacts([route(), check({ exit: 1 }), whole, check({ exit: 0, files: ['main/a.ts'] })]), ['web/unit: passed on main/a.ts, not on the whole project']);
  });

  it('a failure on the whole project (no files) is proven only by a later pass on the whole project; one on a file does not', () => {
    const limit = entry('limit', { route: 'r', which: 'green-unproven', count: 1, step: 'change', cause: 'nonzero-exit', key: 'web/unit', files: [] });
    const failed = check({ exit: 1, files: [] });
    assert.match(gapsOf([route(), failed, limit, check({ exit: 0, files: ['main/a.ts'] })]).join(), /web\/unit failed during the change/);
    assert.deepEqual(gapsOf([route(), failed, limit, check({ exit: 0, files: ['main/a.ts'] }), check({ exit: 0, files: [] })]), []);
  });

  it('a pass a revise superseded does not clear a limit', () => {
    const limit = entry('limit', { route: 'r', which: 'green-unproven', count: 1, step: 'change', cause: 'nonzero-exit', key: 'web/unit', files: ['main/a.ts'] });
    const superseded = check({ exit: 0, files: ['main/a.ts'] });
    const entries = [route(), check({ exit: 1, files: ['main/a.ts'] }), limit, superseded];
    assert.deepEqual(gapsOf(entries), []);
    assert.match(gapsOf(entries, (item) => item !== superseded).join(), /web\/unit failed during the change/);
  });

  it('a recorded review replaces the pending entry of the same id, so the gaps no longer say the reviewer did not run', () => {
    const gaps = gapsOf([
      entry('review', { reviewId: 'local_1', status: 'partial', reviewerRan: false, omissions: 1 }),
      entry('review', { reviewId: 'local_1', status: 'complete', reviewerRan: true, findings: 1, omissions: 0 }),
      entry('review', { reviewId: 'local_2', status: 'partial', reviewerRan: false, omissions: 1 }),
    ]);
    assert.equal(gaps.length, 1, 'only local_2 is still a review that did not run');
  });
});

describe('the facts the final message copies', () => {
  it('names each check by outcome, never by phase', () => {
    assert.deepEqual(checkFacts([check({ phase: 'green', exit: 1 }), check({ key: 'web/lint', exit: 1 }), check({})]), ['web/unit: passed', 'web/lint: failed exit 1']);
  });

  it('a run whose command the shell could not start says so, in either phase, and is not "failed"', () => {
    assert.deepEqual(checkFacts([check({ phase: 'green', exit: 127 }), check({ key: 'web/lint', phase: 'red', exit: 126 })]), ['web/unit: did not start (exit 127)', 'web/lint red: did not start (exit 126)']);
  });

  it('a red-phase run is its own line: the failure it was written to show, or that the tests passed before the change', () => {
    assert.deepEqual(checkFacts([check({ phase: 'red', exit: 1 }), check({})]), ['web/unit red: exit 1', 'web/unit: passed']);
    assert.deepEqual(checkFacts([check({ phase: 'red', exit: 0 })]), ['web/unit red: passed before the change']);
  });

  it('counts findings, what the fix rounds took, and how the re-review ended', () => {
    const has = (fact: string | null, ...tokens: string[]): void => assert.ok(fact !== null && tokens.every((token) => fact.includes(token)), `${fact} lacks ${tokens.join(', ')}`);
    has(reviewFact([review('a', 0)]), 'no findings');
    has(reviewFact([review('a', 1), review('b', 0)]), '1 finding', 'clean');
    has(reviewFact([review('a', 3), review('b', 2)]), '3 findings', '2 open');
    const delivered = entry('step', { route: 'r', step: 'fix', actor: 'model', status: 'delivered' });
    has(reviewFact([review('a', 3), entry('revise', { route: 'r', from: 'review-run', to: 'fix', args: { Findings: ['F1'] } }), delivered]), '3 findings', 'not run');
    // A fix sent by a red end check is not a review round: the findings were never sent to fix.
    has(reviewFact([review('a', 3), entry('revise', { route: 'r', from: 'fix', to: 'fix', args: { 'Failing checks': ['app/unit exited non-zero: x'] } }), delivered]), '3 findings', 'none sent to fix');
    has(reviewFact([review('a', 3)]), '3 findings', 'none sent to fix');
    assert.equal(reviewFact([]), null);
  });

  it('prints Checks, Review and Not verified, leaves out a section with nothing to say, and says when no check is configured', () => {
    const order = (text: string, ...parts: string[]): void => {
      const at = parts.map((part) => text.indexOf(part));
      assert.ok(at.every((index) => index >= 0) && at.every((index, i) => i === 0 || index > at[i - 1]!), `${parts.join(' < ')} in ${text}`);
    };
    order(factsOf([check({}), review('a', 0)]), 'Checks', 'web/unit', 'passed', 'Review', 'no findings');
    for (const runnable of [0, 2]) {
      const text = factsOf([{ id: 'b', at: 't', kind: 'baseline', runnable } as LedgerEntry]);
      assert.ok(text.startsWith('Checks') && !text.includes('Review') && !text.includes('Not verified'), text);
    }
    assert.equal(factsOf([], undefined, { checks: false }), '');
    const unconfigured = entry('format', { key: 'web/format', outcome: 'unconfigured' });
    const lines = factsOf([unconfigured]).split('\n');
    assert.ok(lines.length === 3 && lines.some((line) => line.includes('formatter')), lines.join('\n'));
    assert.ok(factsOf([check({}), unconfigured]).includes('web/unit') && factsOf([check({}), unconfigured]).includes('formatter'));
    order(factsOf([check({ exit: 1 })]), 'Checks', 'web/unit', 'exit 1', 'Not verified', pointer(1));
  });
  it('a re-review that errored or came back partial never reads as clean', () => {
    const has = (fact: string | null, ...tokens: string[]): void => assert.ok(fact !== null && tokens.every((token) => fact.includes(token)), `${fact} lacks ${tokens.join(', ')}`);
    const clean = (fact: string | null): void => assert.ok(fact !== null && !/clean/.test(fact), String(fact));
    const failed = reviewFact([review('a', 1), review('b', 0, { status: 'error', omissions: 2 })]);
    has(failed, '1 finding', 'failed');
    clean(failed);
    const partial = reviewFact([review('a', 1), review('b', 0, { status: 'partial', omissions: 2 })]);
    has(partial, '1 finding', 'partial', '2 omissions');
    clean(partial);
    has(reviewFact([review('a', 1), review('b', 2, { status: 'partial', omissions: 1 })]), 'partial', '2 open', '1 omission');
    has(reviewFact([review('a', 0, { status: 'error' })]), 'failed');
    has(reviewFact([review('a', 0, { status: 'partial', omissions: 3 })]), 'partial', '3 omissions');
  });

  it('an errored re-review is also listed under Not verified, in plain words and with no review id', () => {
    const facts = factsOf([check({}), review('review-2026-aaa', 1), review('review-2026-bbb', 0, { status: 'error', statusReason: 'invalid-output: x' })]);
    assert.match(facts, /Review[\s\S]*1 finding[\s\S]*failed/);
    const gaps = gapsOf([review('review-2026-bbb', 0, { status: 'error', omissions: 2 }), review('review-2026-ccc', 0, { status: 'partial', omissions: 3 })]);
    assert.equal(gaps.length, 2);
    assert.ok(gaps[0]!.includes('failed') && !gaps[0]!.includes('review-2026'));
    assert.ok(gaps[1]!.includes('partial') && gaps[1]!.includes('3'));
  });

  it('limits read as what happened, not as an internal step name', () => {
    const limit = (fields: object): LedgerEntry => entry('limit', { route: 'r', count: 1, ...fields });
    const gaps = gapsOf([
      limit({ which: 'check', count: 5, step: 'format' }),
      limit({ which: 'green-unproven', step: 'change', key: 'web/unit', cause: 'nonzero-exit', files: ['a'] }),
      limit({ which: 'green-unproven', step: 'fix', key: 'web/lint', cause: 'not-run', files: ['a'] }),
      limit({ which: 'repeat', count: 2, step: 'ground' }),
    ]);
    assert.deepEqual(gaps, [
      'Checks kept failing during formatting: stopped after 5 attempts',
      'web/unit failed during the change and no later run passed on these files',
      'web/lint could not run during the fix',
      'A step was repeated 2 times and stopped there',
    ]);
    for (const line of gaps) assert.doesNotMatch(line, /\blimit\b|\bat (format|change|fix|ground)\b/);
  });
});

describe('gapsOf: test cases removed', () => {
  const worker = (summary: object, outcome = 'ran'): LedgerEntry => entry('worker', { worker: 'test-removal', outcome, ms: 0, artifact: null, summary });
  it('lists the newest check only, one line per file, a failed check as not checked, and nothing when none were removed', () => {
    assert.deepEqual(gapsOf([worker({ testsRemoved: [{ path: 'a.spec.ts', count: 3 }, { path: 'b.spec.ts', count: 1 }] })]), ['test cases removed and not re-added: a.spec.ts (3)', 'test cases removed and not re-added: b.spec.ts (1)']);
    assert.deepEqual(gapsOf([worker({ testsRemoved: [{ path: 'a.spec.ts', count: 3 }] }), worker({ testsRemoved: [{ path: 'a.spec.ts', count: 1 }] })]), ['test cases removed and not re-added: a.spec.ts (1)']);
    assert.deepEqual(gapsOf([worker({ testsRemoved: [{ path: 'a.spec.ts', count: 3 }] }), worker({ testsRemoved: [] })]), []);
    assert.deepEqual(gapsOf([worker({ reason: 'git diff failed' }, 'skipped')]), ['test cases removed: not checked (git diff failed)']);
    assert.deepEqual(gapsOf([worker({ testsRemoved: [], filesChanged: 0 })]), ['no file changed']);
    assert.deepEqual(gapsOf([worker({ testsRemoved: [], filesUnknown: 'no baseline was recorded' })]), ['files changed: unknown (no baseline was recorded)']);
  });
});

describe('gapsOf: the implementer\'s Gaps lines', () => {
  const changed = (gaps: string[], fields: object = {}): LedgerEntry => entry('note', { note: 'changed', path: 'changed_1.md', contentHash: 'h', gaps, ...fields });
  it('lists the Gaps of every round\'s changed note, and drops one a later revise superseded', () => {
    assert.deepEqual(gapsOf([changed(['tests not written: no test key can run']), changed(['the null list is not handled'])]), ['tests not written: no test key can run', 'the null list is not handled']);
    const first = changed(['superseded']);
    assert.deepEqual(gapsOf([first, changed(['stands'])], (item) => item !== first), ['stands']);
    assert.deepEqual(gapsOf([changed([])]), []);
  });

  it('gapLinesOf reads each Gaps: line and its bullets, and takes none as no gap', () => {
    assert.deepEqual(gapLinesOf('Changed:\n- a.ts — x\nChecks: unit: passed\nGaps: none'), []);
    assert.deepEqual(gapLinesOf('Gaps: one thing\n### Cross Boundary\n- a.ts:1 — cause'), ['one thing']);
    assert.deepEqual(gapLinesOf('Iteration 1:\nGaps:\n- first\n- second\nIteration 2:\nGaps: third.'), ['first', 'second', 'third.']);
  });

  it('gapLinesOf keeps the bullets under an inline gap, and the bullets after a blank line under a bare Gaps:', () => {
    assert.deepEqual(gapLinesOf('Gaps: tests not run\n- no e2e\n- lint skipped\n### Cross Boundary\n- a.ts:1 — cause'), ['tests not run', 'no e2e', 'lint skipped']);
    assert.deepEqual(gapLinesOf('Gaps:\n\n- first\n- second\n\nnot a gap'), ['first', 'second']);
    assert.deepEqual(gapLinesOf('Gaps: none\n- not a gap'), []);
    assert.deepEqual(gapLinesOf('Gaps: tests not run\n\n- no e2e\n\n- lint skipped\n\nChanged:\n- a.ts — x'), ['tests not run', 'no e2e', 'lint skipped']);
  });
});

describe('taskReportOf', () => {
  const verdict = (summary: object): LedgerEntry => entry('worker', { worker: 'test-removal', outcome: 'ran', ms: 0, artifact: null, summary: { testsRemoved: [], ...summary } });
  const note = (path: string): LedgerEntry => entry('note', { note: 'changed', path, contentHash: 'h', gaps: [] });
  const files: Record<string, string> = {
    'one.md': 'Changed:\n- src/a.ts:2 — guard the empty list.\n- src/b.ts — new helper.\nChecks: unit: passed\nGaps: none\n### Cross Boundary\n- src/c.ts:9 — read the guard.',
    'two.md': 'Tests:\n- src/a.test.ts — a case for the guard.\nGaps: none',
    'three.md': 'Changed:\n- main/assets/i18n/en.json and en.original.json — new keys.\n- main/a.ts — uses the new keys.\nGaps: none',
  };
  const render = (entries: LedgerEntry[]): Promise<string> => taskReportOf([entries, () => true], { checks: true }, async (file) => files[file] ?? null);

  it('lists each touched path with the lines written for it, a bare path without one, and the Cross Boundary lines as written', async () => {
    const report = await render([verdict({ filesChanged: 3, touched: ['src/a.test.ts', 'src/a.ts', 'src/z.ts'] }), note('one.md'), note('two.md'), entry('check', { key: 'app/unit', phase: 'green', exit: 0 })]);
    assert.equal(report, '# Task report\n**Done**\n- src/a.test.ts — a case for the guard.\n- src/a.ts:2 — guard the empty list.\n- src/z.ts\n- src/b.ts — new helper.\n### Cross Boundary\n- src/c.ts:9 — read the guard.\nChecks\n- app/unit: passed');
  });

  it('a touched path named inside a bullet, bare after a sibling path of the same directory, is not listed again; a bullet naming two touched paths shows once', async () => {
    const i18n = ['main/assets/i18n/en.json', 'main/assets/i18n/en.original.json'];
    const kept = '# Task report\n**Done**\n- main/a.ts — uses the new keys.\n- main/assets/i18n/en.json and en.original.json — new keys.\nChecks\n- no check ran';
    assert.match(await render([verdict({ filesChanged: 3, touched: ['main/a.ts', ...i18n] }), note('three.md'), note('three.md')]), /^# Task report\n\*\*Done\*\*\n- main\/a\.ts — uses the new keys\.\n- main\/assets\/i18n\/en\.json and en\.original\.json — new keys\.\nChecks\n/);
    assert.equal(await render([verdict({ filesChanged: 3, touched: ['main/a.ts', ...i18n] }), note('three.md')]), kept);
    // The same basename in another directory is a different file: it keeps its own line.
    assert.match(await render([verdict({ filesChanged: 2, touched: [i18n[0]!, 'other/en.original.json'] }), note('three.md')]), /\n- other\/en\.original\.json\n/);
  });

  it('a bullet that only mentions a touched file by its bare name does not stand for that file: it keeps its own line', async () => {
    const out = await taskReportOf([[verdict({ filesChanged: 2, touched: ['src/a/foo.ts', 'src/a/bar.ts'] }), note('x.md')], () => true], { checks: true }, async () => 'Changed:\n- src/a/bar.ts — calls foo.ts.\nGaps: none');
    assert.match(out, /\n- src\/a\/foo\.ts\n- src\/a\/bar\.ts — calls foo\.ts\.\n/);
  });

  it('a bare name listed before the sibling path it is listed with stands for its file; one followed by a comma and prose does not', async () => {
    const run = (bullet: string) => taskReportOf([[verdict({ filesChanged: 2, touched: ['src/a/x.ts', 'src/a/y.ts'] }), note('x.md')], () => true], { checks: true }, async () => `Changed:\n- ${bullet}\nGaps: none`);
    assert.match(await run('y.ts and src/a/x.ts were edited'), /^# Task report\n\*\*Done\*\*\n- y\.ts and src\/a\/x\.ts were edited\nChecks/);
    assert.match(await run('src/a/x.ts calls y.ts, which stays'), /\n- src\/a\/x\.ts calls y\.ts, which stays\n- src\/a\/y\.ts\n/);
  });

  it('a bullet writing the path as ./src/a.ts or src\\a.ts names the touched src/a.ts; a.ts does not name data.ts', async () => {
    for (const bullet of ['./src/a.ts — one.', 'src\\a.ts — one.', 'see `./src/a.ts` — one.']) {
      const text = `Changed:\n- ${bullet}\nGaps: none`;
      const out = await taskReportOf([[verdict({ filesChanged: 1, touched: ['src/a.ts'] }), note('x.md')], () => true], { checks: true }, async () => text);
      assert.match(out, new RegExp(`^# Task report\\n\\*\\*Done\\*\\*\\n- ${bullet.replace(/[.\\\\]/g, '\\$&')}\\nChecks`), bullet);
    }
    const out = await taskReportOf([[verdict({ filesChanged: 1, touched: ['src/data.ts'] }), note('x.md')], () => true], { checks: true }, async () => 'Changed:\n- a.ts — one.\nGaps: none');
    assert.match(out, /\n- src\/data\.ts\n- a\.ts — one\.\n/);
  });

  it('states the unknown files without a pointer when the route ended before any verdict, and with one when the verdict recorded the reason', async () => {
    assert.match(await render([]), /^# Task report\n\*\*Done\*\*\nFiles changed: unknown \(the route ended before the verdict\)\.\n/);
    assert.doesNotMatch(await render([]), /see Not verified/);
  });

  it('keeps the implementers\' Changed lines under Done when the verdict found no touched file', async () => {
    assert.match(await render([verdict({ filesChanged: 0, touched: [] }), note('one.md')]), /^# Task report\n\*\*Done\*\*\nNo file changed\.\n- src\/a\.ts:2 — guard the empty list\.\n- src\/b\.ts — new helper\.\n/);
  });

  it('says No file changed. when none was touched, and that the files are unknown when the verdict could not tell', async () => {
    assert.match(await render([verdict({ filesChanged: 0, touched: [] })]), /^# Task report\n\*\*Done\*\*\nNo file changed\.\nChecks\n- no check ran\nNot verified\n- no file changed$/);
    assert.match(await render([verdict({ filesUnknown: 'HEAD moved since the baseline' })]), /^# Task report\n\*\*Done\*\*\nFiles changed: unknown \(see Not verified\)\.\n/);
  });
});
