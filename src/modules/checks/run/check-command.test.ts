import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { RouteFixture } from '#testing/fixtures/route-fixture';
import { checkFixture, CHECK_CONFIG, CHECK_TASK } from '#testing/fixtures/check-fixture';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { proves, redRuns, runCheckOnly } from './check-command.ts';
import type { LedgerEntry } from '#types/modules/evidence';
import { AmbicodeError } from '#util/errors';
import { SESSION_A } from '#testing/fixtures/ids';

const code = (expected: string) => (error: unknown) => error instanceof AmbicodeError && error.code === expected;
const kinds = async (fx: RouteFixture, kind: string) => fx.kinds(CHECK_TASK, kind);

describe('check --name (07-C)', () => {
  it('07-C1 a missing --phase value, an unknown check and an unknown project refuse', async () => {
    const { fx, check } = await checkFixture();
    try {
      await assert.rejects(check({ phase: 'blue' as never }), code('bad-argument'));
      await assert.rejects(check({ phase: 'refactor' as never }), code('bad-argument'));
      await assert.rejects(check({ name: 'nope' }), code('bad-argument'));
      await assert.rejects(check({ project: 'web' }), code('unknown-project'));
    } finally {
      await fx.dispose();
    }
  });

  it('an unknown check name lists every configured key and marks the ones with no command', async () => {
    const nulls = CHECK_CONFIG.replace('unit: { all: "jest", file: "jest {file}", tests: true }', 'unit: { all: null, file: null }').replace('lint: { all: "eslint .", file: "eslint {file}" }', 'lint: { all: null, file: null }');
    const { fx, check } = await checkFixture({ config: nulls });
    try {
      await assert.rejects(check({ name: 'pytest' }), (error: unknown) => {
        assert.ok(error instanceof AmbicodeError);
        assert.match(error.message, /configured: e2e, format, lint \(no command\), typecheck, unit \(no command\)\./);
        return true;
      });
    } finally {
      await fx.dispose();
    }
  });

  it('a check configured as bare null is listed as having no command', async () => {
    const bare = CHECK_CONFIG.replace('unit: { all: "jest", file: "jest {file}", tests: true }', 'unit: null');
    assert.notEqual(bare, CHECK_CONFIG);
    const { fx, check } = await checkFixture({ config: bare });
    try {
      await assert.rejects(check({ name: 'pytest' }), (error: unknown) => error instanceof AmbicodeError && /unit \(no command\)/.test(error.message));
      await assert.rejects(check({ name: 'unit' }), (error: unknown) => error instanceof AmbicodeError && /no `(all|file)` command/.test(error.message));
    } finally {
      await fx.dispose();
    }
  });

  it('a check with no `file` form refuses --file, and one with no `all` form refuses a whole run, naming what runs', async () => {
    const { fx, check } = await checkFixture();
    try {
      await assert.rejects(check({ name: 'e2e', files: [] }), (error: unknown) => {
        assert.ok(error instanceof AmbicodeError && error.code === 'bad-argument');
        assert.match(error.message, /check "e2e" has no `all` command/);
        return true;
      });
      await assert.rejects(check({ name: 'format', files: [] }), (error: unknown) => error instanceof AmbicodeError && /has no `all` command/.test(error.message));
      await assert.rejects(check({ name: 'typecheck' }), (error: unknown) => error instanceof AmbicodeError && /has no `file` command/.test(error.message));
    } finally {
      await fx.dispose();
    }
  });

  it('07-C3/07-C4/07-P3 a run appends one check entry with the exit code, the output file, files and route', async () => {
    const { fx, start, check, runner } = await checkFixture();
    try {
      await start();
      runner.out = { exitCode: 0, stdout: 'Tests:       1 passed, 1 total\n' };
      const result = await check();
      assert.equal(result.outcome, 'ran');
      assert.deepEqual(runner.calls, [["jest 'src/a.spec.ts'"]]);
      const [entry] = await kinds(fx, 'check');
      assert.equal(entry?.['phase'], 'green');
      assert.equal(typeof entry?.['output'], 'string');
      assert.deepEqual(entry?.['files'], ['src/a.spec.ts']);
      assert.equal(entry?.['key'], 'app/unit');
      assert.equal(typeof entry?.['route'], 'string');
      assert.equal(entry?.['session'], SESSION_A);
      assert.ok(result.outcome === 'ran' && result.proof.proven);
    } finally {
      await fx.dispose();
    }
  });

  it('--file resolves against the repository: a relative or absolute path inside runs as `src/a.spec.ts`; a path outside is refused', async () => {
    const { fx, start, check, runner } = await checkFixture();
    try {
      await start();
      await check({ files: ['src/a.spec.ts'] });
      await check({ files: [path.join(fx.repo.root, 'src/a.spec.ts')] });
      assert.deepEqual(runner.calls, [["jest 'src/a.spec.ts'"], ["jest 'src/a.spec.ts'"]]);
      assert.deepEqual((await kinds(fx, 'check')).map((entry) => entry['files']), [['src/a.spec.ts'], ['src/a.spec.ts']]);
      await assert.rejects(check({ files: ['../elsewhere/x.test.js'] }), code('bad-argument'));
    } finally {
      await fx.dispose();
    }
  });

  it('B4 --project X with a file of another project refuses, runs nothing and records nothing under X', async () => {
    const two = `${CHECK_CONFIG}  - { id: web, root: "web", paths: [web/], ecosystem: { languages: [typescript], frameworks: [], packageManager: null }, checks: { unit: { all: "jest", file: "jest {file}" } } }\n`;
    const { fx, start, check, runner } = await checkFixture({ config: two });
    try {
      await start();
      await fx.repo.write('web/x.ts', 'x\n');
      await assert.rejects(check({ project: 'app', files: ['web/x.ts'] }), (error: unknown) => code('bad-argument')(error) && /web\/x\.ts.*web.*not.*app/s.test((error as Error).message));
      assert.deepEqual(runner.calls, []);
      assert.deepEqual(await kinds(fx, 'check'), []);
      await check({ project: 'web', files: ['web/x.ts'] });
      assert.deepEqual((await kinds(fx, 'check')).map((entry) => entry['key']), ['web/unit']);
    } finally {
      await fx.dispose();
    }
  });

  it('R4 --project web with a file in no project refuses with bad-argument and runs nothing', async () => {
    const rooted = `${CHECK_CONFIG.replace('root: "."', 'root: "app"')}  - { id: web, root: "web", paths: [web/], ecosystem: { languages: [typescript], frameworks: [], packageManager: null }, checks: { unit: { all: "jest", file: "jest {file}" } } }\n`;
    const { fx, start, check, runner } = await checkFixture({ config: rooted });
    try {
      await start();
      await assert.rejects(check({ project: 'web', files: ['src/a.spec.ts'] }), (error: unknown) => code('bad-argument')(error) && /src\/a\.spec\.ts belongs to no project, not "web"/.test((error as Error).message));
      assert.deepEqual(runner.calls, []);
      assert.deepEqual(await kinds(fx, 'check'), []);
    } finally {
      await fx.dispose();
    }
  });

  it('--file typed from the shell directory above the repository names the repo file; a path that exists nowhere stays as typed', async () => {
    const { fx, start, deps, runner } = await checkFixture();
    try {
      await start();
      const above = { ...deps(), runtime: { ...deps().runtime, invokedFrom: path.dirname(fx.repo.root) } };
      const typed = path.join(path.basename(fx.repo.root), 'src', 'a.spec.ts');
      const run = (file: string) => runCheckOnly(above, { task: CHECK_TASK, name: 'unit', project: null, files: [file], phase: 'green', approve: [], decline: [] });
      await run(typed);
      await run('src/nope.spec.ts');
      assert.deepEqual(runner.calls[0], ["jest 'src/a.spec.ts'"]);
      assert.deepEqual((await kinds(fx, 'check'))[0]?.['files'], ['src/a.spec.ts']);
      assert.deepEqual(runner.calls[1], ["jest 'src/nope.spec.ts'"]);
    } finally {
      await fx.dispose();
    }
  });

  it('without --file the `all` command runs once the user approved it', async () => {
    const { fx, start, check, runner } = await checkFixture();
    try {
      await start();
      assert.equal((await check({ files: [] })).outcome, 'waiting');
      const [print] = await kinds(fx, 'gate');
      await fx.engine.advance({ task: CHECK_TASK, cause: 'gate-hook', answers: [{ gate: 'check-only-unauthorized', option: 'approve', instance: print!.id }], scratchpadDir: fx.scratchpad });
      await check({ files: [] });
      assert.deepEqual(runner.calls, [['jest']]);
      assert.deepEqual((await kinds(fx, 'check'))[0]?.['files'], []);
    } finally {
      await fx.dispose();
    }
  });

  it('07-P3 a green with a non-zero exit appends the check, then limit green-unproven with its cause', async () => {
    const { fx, start, check, runner } = await checkFixture();
    try {
      await start();
      runner.out = { exitCode: 1, stdout: 'Tests:       1 failed, 1 total\n' };
      const result = await check({ phase: 'green' });
      assert.ok(result.outcome === 'ran' && !result.proof.proven && result.proof.cause === 'nonzero-exit');
      const limits = await kinds(fx, 'limit');
      assert.deepEqual(limits.map((entry) => [entry['which'], entry['cause'], entry['step']]), [['green-unproven', 'nonzero-exit', 'change']]);
      assert.deepEqual([limits[0]?.['key'], limits[0]?.['files']], ['app/unit', ['src/a.spec.ts']]);
    } finally {
      await fx.dispose();
    }
  });

  it('a failed run records its last output line on the check entry; a pass and a command the shell could not start record none', async () => {
    const { fx, start, check, runner } = await checkFixture();
    try {
      await start();
      runner.out = { exitCode: 1, stdout: 'Tests:       1 failed, 1 total\n' };
      await check({ phase: 'green' });
      runner.out = { exitCode: 0, stdout: 'Tests:       1 passed, 1 total\n' };
      await check({ phase: 'green' });
      runner.out = { exitCode: 127, stdout: 'sh: npx: command not found\n' };
      await check({ phase: 'green' });
      assert.deepEqual((await kinds(fx, 'check')).map((entry) => [entry['exit'], entry['lastLine']]), [[1, 'Tests:       1 failed, 1 total'], [0, undefined], [127, undefined]]);
    } finally {
      await fx.dispose();
    }
  });

  it('a red run of a key that is not a test key is refused before anything runs: the red phase proves tests', async () => {
    const { fx, start, check, runner } = await checkFixture();
    try {
      await start();
      await assert.rejects(check({ name: 'e2e', phase: 'red' }), (error: unknown) => error instanceof AmbicodeError && error.code === 'bad-argument' && /not a test key.*tests: true/.test(error.message));
      assert.deepEqual([runner.calls.length, (await kinds(fx, 'check')).length], [0, 0]);
    } finally {
      await fx.dispose();
    }
  });

  it('a red run that exits non-zero is proven and leaves no limit; one that exits 0 appends limit red-unproven with cause zero-exit', async () => {
    const { fx, start, check, runner } = await checkFixture();
    try {
      await start();
      runner.out = { exitCode: 1, stdout: 'Tests:       1 failed, 1 total\n' };
      const failing = await check({ phase: 'red' });
      assert.ok(failing.outcome === 'ran' && failing.proof.proven);
      assert.equal((await kinds(fx, 'check'))[0]?.['phase'], 'red');
      assert.deepEqual(await kinds(fx, 'limit'), []);
      runner.out = { exitCode: 0, stdout: 'Tests:       1 passed, 1 total\n' };
      const passing = await check({ phase: 'red' });
      assert.ok(passing.outcome === 'ran' && !passing.proof.proven && passing.proof.cause === 'zero-exit');
      const limits = await kinds(fx, 'limit');
      assert.deepEqual(limits.map((entry) => [entry['which'], entry['cause']]), [['red-unproven', 'zero-exit']]);
      assert.deepEqual([limits[0]?.['key'], limits[0]?.['files']], ['app/unit', ['src/a.spec.ts']]);
    } finally {
      await fx.dispose();
    }
  });

  it('an exit that means the shell could not start the command proves neither phase', () => {
    for (const exit of [127, 126, 9009]) assert.deepEqual([proves('red', exit), proves('green', exit)], [false, false], `exit ${exit}`);
    assert.deepEqual([proves('red', 1), proves('green', 0)], [true, true]);
  });

  it('a later red run that did not start leaves the earlier proven red standing in redRuns', () => {
    const run = (id: string, exit: number): LedgerEntry => ({ id, at: '2026-10-05T10:00:00.000Z', kind: 'check', key: 'app/unit', files: ['src/a.spec.ts'], phase: 'red', exit });
    assert.deepEqual(redRuns([run('c1', 1), run('c2', 127)]).map((entry) => entry.id), ['c1']);
    assert.deepEqual(redRuns([run('c1', 1), run('c2', 2)]).map((entry) => entry.id), ['c2']);  });

  it('a red run whose command the shell could not start records the check and its log, then limit red-unproven with cause not-run', async () => {
    const { fx, start, check, runner } = await checkFixture();
    try {
      await start();
      runner.out = { exitCode: 127, stdout: 'sh: npx: command not found\n' };
      const result = await check({ phase: 'red' });
      assert.ok(result.outcome === 'ran' && !result.proof.proven && result.proof.cause === 'not-run');
      const [entry] = await kinds(fx, 'check');
      assert.equal(entry?.['exit'], 127);
      assert.match(await readFile(path.join(fx.repo.root, String(entry?.['output'])), 'utf8'), /command not found/);
      assert.deepEqual((await kinds(fx, 'limit')).map((each) => [each['which'], each['cause']]), [['red-unproven', 'not-run']]);
    } finally {
      await fx.dispose();
    }
  });

  it('07-C4 a timeout appends no check entry, only limit green-unproven not-run', async () => {
    const { fx, start, check, runner } = await checkFixture();
    try {
      await start();
      runner.out = { kind: 'timed-out', exitCode: null };
      const result = await check();
      assert.equal(result.outcome, 'not-run');
      assert.equal((await kinds(fx, 'check')).length, 0);
      assert.deepEqual((await kinds(fx, 'limit')).map((entry) => [entry['which'], entry['cause']]), [['green-unproven', 'not-run']]);
    } finally {
      await fx.dispose();
    }
  });

  it('the whole output of a run goes to its own file in the task folder, the entry points at it with no tail, and a nonzero exit is a gap', async () => {
    const { fx, start, check, runner } = await checkFixture();
    try {
      await start();
      const lines = Array.from({ length: 60 }, (_, index) => `line ${index}`).join('\n');
      runner.out = { exitCode: 1, stdout: lines };
      const result = await check();
      assert.ok(result.outcome === 'ran' && !result.proof.proven && result.proof.cause === 'nonzero-exit');
      const [entry] = await kinds(fx, 'check');
      assert.match(String(entry?.['output']), /^\.ambicode\/tasks\/ord-7\/checks\/app-unit_1\.log$/);
      const saved = await readFile(path.join(fx.repo.root, String(entry?.['output'])), 'utf8');
      assert.equal(entry?.['bytes'], Buffer.byteLength(saved));
      assert.ok(saved.includes(lines), 'every line, first to last');
      runner.out = { exitCode: 0, stdout: 'ok\n' };
      await check();
      const files = (await kinds(fx, 'check')).map((each) => each['output']);
      assert.equal(new Set(files).size, 2, 'one file per run');
      assert.ok((await readFile(path.join(fx.repo.root, String(files[0])), 'utf8')).includes(lines), 'a later run does not overwrite an earlier one');
    } finally {
      await fx.dispose();
    }
  });

  it('07-C5 the sixth run of a phase in one step refuses check-limit, records the limit once, and standalone has no limit', async () => {
    const { fx, start, check, runner, folder } = await checkFixture();
    try {
      await folder();
      for (let index = 0; index < 5; index += 1) await check();
      assert.equal((await kinds(fx, 'check')).length, 5, 'standalone runs are not limited');
      await start(); // a fresh route: its window holds none of the standalone entries
      runner.out = { exitCode: 0, stdout: 'Tests:       1 passed, 1 total\n' };
      for (let index = 0; index < 5; index += 1) await check({ phase: 'green' });
      await assert.rejects(check({ phase: 'green' }), code('check-limit'));
      await assert.rejects(check({ phase: 'green' }), code('check-limit'));
      assert.equal(runner.calls.length, 10);
      assert.deepEqual((await kinds(fx, 'limit')).map((entry) => [entry['which'], entry['count']]), [['check', 5]]);
    } finally {
      await fx.dispose();
    }
  });

  it('B15 a key refused by the count of another key records its own limit, naming it and the files it asked for', async () => {
    const { fx, start, check, runner } = await checkFixture();
    try {
      await start();
      runner.out = { exitCode: 0, stdout: 'ok\n' };
      for (let index = 0; index < 5; index += 1) await check({ phase: 'green' });
      await assert.rejects(check({ name: 'lint', phase: 'green' }), code('check-limit'));
      await assert.rejects(check({ name: 'unit', phase: 'green' }), code('check-limit'));
      await assert.rejects(check({ name: 'lint', phase: 'green' }), code('check-limit'));
      assert.deepEqual((await kinds(fx, 'limit')).map((entry) => [entry['which'], entry['key'], entry['files']]), [['check', 'app/lint', ['src/a.spec.ts']], ['check', 'app/unit', ['src/a.spec.ts']]]);
    } finally {
      await fx.dispose();
    }
  });

  it('07-K1 forbid refuses check-only-unauthorized with a check-forbidden limit and raises no gate', async () => {
    const { fx, start, check, runner } = await checkFixture();
    try {
      await start();
      await assert.rejects(check({ name: 'lint' }), code('check-only-unauthorized'));
      assert.deepEqual(runner.calls, []);
      assert.deepEqual((await kinds(fx, 'limit')).map((entry) => [entry['which'], entry['key']]), [['check-forbidden', 'app/lint']]);
      assert.equal((await kinds(fx, 'gate')).length, 0);
    } finally {
      await fx.dispose();
    }
  });

  it('07-K4 propose without consent raises check-only-unauthorized with key, files and raisedBy, and runs nothing', async () => {
    const { fx, start, check, runner } = await checkFixture();
    try {
      await start();
      assert.deepEqual(await check({ name: 'e2e' }), { outcome: 'waiting', gate: 'check-only-unauthorized', key: 'app/e2e' });
      const [gate] = await kinds(fx, 'gate');
      assert.deepEqual(gate?.['values'], { key: ['app/e2e'], files: ['src/a.spec.ts'] });
      assert.equal(gate?.['raisedBy'], 'change');
      assert.match(String(gate?.['question']), /Run app\/e2e on src\/a\.spec\.ts\?$/);
      assert.deepEqual(runner.calls, []);
    } finally {
      await fx.dispose();
    }
  });

  it('raise: false reports waiting and prints no gate, so a code step raises it through the engine', async () => {
    const { fx, start, check, runner } = await checkFixture();
    try {
      await start();
      assert.deepEqual(await check({ name: 'e2e', raise: false }), { outcome: 'waiting', gate: 'check-only-unauthorized', key: 'app/e2e' });
      assert.deepEqual(await kinds(fx, 'gate'), []);
      assert.deepEqual(runner.calls, []);
    } finally {
      await fx.dispose();
    }
  });

  for (const channel of ['hook', 'cli'] as const) {
    for (const headless of [false, true]) {
      it(`07-K3 a typed --approve on the ${channel} channel, ${headless ? 'headless' : 'interactive'}, records acting-needs-human and prints again`, async () => {
        const { fx, start, check, runner } = await checkFixture();
        try {
          await start(channel, headless);
          await check({ name: 'e2e' });
          assert.equal((await check({ name: 'e2e', approve: ['app/e2e'] })).outcome, 'waiting');
          const [declined] = await kinds(fx, 'declined');
          assert.equal(declined?.['reason'], 'acting-needs-human');
          assert.equal(declined?.['via'], 'flag');
          assert.equal(declined?.['key'], 'app/e2e');
          assert.equal(declined?.['instance'], (await kinds(fx, 'gate'))[0]?.id);
          assert.deepEqual((await kinds(fx, 'gate')).map((entry) => entry['print']), [1, 2]);
          assert.deepEqual(runner.calls, []);
        } finally {
          await fx.dispose();
        }
      });
    }
  }

  it('07-K2 an honoured bound hook answer runs the check and asks nothing again', async () => {
    const { fx, start, check, runner } = await checkFixture();
    try {
      await start();
      await check({ name: 'e2e' });
      const [print] = await kinds(fx, 'gate');
      await fx.engine.advance({ task: CHECK_TASK, cause: 'gate-hook', answers: [{ gate: 'check-only-unauthorized', option: 'approve', instance: print!.id }], scratchpadDir: fx.scratchpad });
      runner.out = { exitCode: 1, stdout: '  1 failed\n  3 passed\n' };
      assert.equal((await check({ name: 'e2e' })).outcome, 'ran');
      assert.equal((await check({ name: 'e2e' })).outcome, 'ran');
      assert.equal((await kinds(fx, 'gate')).length, 1);
      assert.equal(runner.calls.length, 2);
    } finally {
      await fx.dispose();
    }
  });

  it('07-K2 a consumed trusted preanswer runs the check', async () => {
    const { fx, start, check, runner } = await checkFixture();
    try {
      await start('hook', true, { answers: [{ gate: 'check-only-unauthorized', option: 'approve' }] });
      assert.equal((await check({ name: 'e2e' })).outcome, 'waiting');
      await fx.engine.advance({ task: CHECK_TASK, cause: 'check', scratchpadDir: fx.scratchpad });
      assert.equal((await kinds(fx, 'acceptance')).at(-1)?.['via'], 'prompt');
      assert.equal((await check({ name: 'e2e' })).outcome, 'ran');
      assert.equal(runner.calls.length, 1);
    } finally {
      await fx.dispose();
    }
  });

  it('07-K4 a typed --decline declines without running, and the bound decline is not asked again', async () => {
    const { fx, start, check, runner } = await checkFixture();
    try {
      await start();
      await check({ name: 'e2e' });
      assert.deepEqual(await check({ name: 'e2e', decline: ['app/e2e'] }), { outcome: 'declined', key: 'app/e2e' });
      assert.deepEqual(await check({ name: 'e2e' }), { outcome: 'declined', key: 'app/e2e' });
      assert.equal((await kinds(fx, 'declined')).length, 1);
      assert.deepEqual(runner.calls, []);
    } finally {
      await fx.dispose();
    }
  });

  it('07-K5 standalone propose refuses and writes nothing; session null with an open route refuses session-unbound', async () => {
    const { fx, start, check, folder } = await checkFixture();
    try {
      await folder();
      await assert.rejects(check({ name: 'e2e' }), code('check-only-unauthorized'));
      assert.deepEqual(await fx.ledger(CHECK_TASK), []);
      await start();
      await assert.rejects(check({}, null), code('session-unbound'));
    } finally {
      await fx.dispose();
    }
  });
});
