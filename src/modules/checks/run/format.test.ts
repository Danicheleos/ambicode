import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { checkFixture, COMMAND_PACK, CHECK_CONFIG } from '#testing/fixtures/check-fixture';
import { runFormat } from './format.ts';
import { REPO_ROOT } from '#testing/paths';


async function formatFixture(options: { slot?: string; action?: 'run' | 'propose' } = {}) {
  return checkFixture({ pack: COMMAND_PACK.replace('{ command: format, action: run', `{ command: format, action: ${options.action ?? 'run'}`), config: CHECK_CONFIG.replace('format: { all: null, file: "fmt {file}" }', options.slot ?? 'format: { all: null, file: "fmt {file}" }') });
}

const waiting: { key: string; files: string[] }[] = [];
const format = (env: Awaited<ReturnType<typeof checkFixture>>) => runFormat(env.deps(), { task: 'ord-7', waiting });

describe('format (07-F)', () => {
  it('07-F2 a format check with no file form records unconfigured with exit null', async () => {
    const env = await formatFixture({ slot: 'format: { all: null, file: null }' });
    try {
      await env.start();
      await env.fx.repo.write('src/b.ts', 'x\n');
      const [entry] = await format(env);
      assert.deepEqual([entry?.key, entry?.outcome, entry?.exit, entry?.files], ['app/format', 'unconfigured', null, []]);
      assert.deepEqual(env.runner.calls, []);
    } finally {
      await env.fx.dispose();
    }
  });

  it('07-F1/07-F3 the touched files fill {file} in one shell command; files lists only those whose bytes changed', async () => {
    const env = await formatFixture();
    try {
      await env.start();
      await env.fx.repo.write('src/b.ts', 'x\n');
      await env.fx.repo.write('src/c.ts', 'y\n');
      env.runner.out = { exitCode: 0 };
      env.runner.effect = async (request) => writeFile(path.join(request.cwd, 'src/b.ts'), 'x;\n');
      const [entry] = await format(env);
      assert.deepEqual(env.runner.calls, [["fmt 'src/b.ts' 'src/c.ts'"]]);
      assert.deepEqual([entry?.outcome, entry?.exit, entry?.files], ['formatted', 0, ['src/b.ts']]);
      assert.equal(typeof (await env.fx.kinds('ord-7', 'format'))[0]?.['route'], 'string');
    } finally {
      await env.fx.dispose();
    }
  });

  it('07-F2 a nonzero exit records failed', async () => {
    const env = await formatFixture();
    try {
      await env.folder();
      await env.fx.repo.write('src/b.ts', 'x\n');
      env.runner.out = { exitCode: 2 };
      assert.deepEqual((await format(env)).map((entry) => [entry.outcome, entry.exit]), [['failed', 2]]);
    } finally {
      await env.fx.dispose();
    }
  });

  it('B6 a format run keeps its whole output in a file named by the entry; a formatter that never started records why', async () => {
    const env = await formatFixture();
    try {
      await env.start();
      await env.fx.repo.write('src/b.ts', 'x\n');
      env.runner.out = { exitCode: 2, stdout: '[error] No files matching the pattern were found\n' };
      const [failed] = await format(env);
      assert.match(String(failed?.['output']), /^\.ambicode\/tasks\/ord-7\/checks\/app-format_1\.log$/);
      assert.match(await readFile(path.join(env.fx.repo.root, String(failed?.['output'])), 'utf8'), /No files matching/);
      env.runner.out = { kind: 'spawn-failed', exitCode: null, failure: 'spawn sh ENOENT' };
      const [spawn] = await format(env);
      assert.deepEqual([spawn?.outcome, spawn?.exit, spawn?.['output'], spawn?.['detail']], ['failed', null, undefined, 'The check could not be started: spawn sh ENOENT.']);
      // R5: a formatter killed at the deadline did start, so its partial output is kept and the entry says it timed out.
      env.runner.out = { kind: 'timed-out', stdout: 'half\n' };
      const [timedOut] = await format(env);
      assert.deepEqual([timedOut?.outcome, timedOut?.exit, timedOut?.['detail']], ['failed', null, 'the formatter timed out']);
      assert.match(await readFile(path.join(env.fx.repo.root, String(timedOut?.['output'])), 'utf8'), /half/);
    } finally {
      await env.fx.dispose();
    }
  });

  it('B2 a touched file deleted since the baseline is not passed to the formatter, and a project with only deleted files has no entry', async () => {
    const env = await formatFixture();
    try {
      await env.fx.repo.write('src/b.ts', 'x\n');
      await env.fx.repo.write('src/c.ts', 'y\n');
      await env.fx.repo.commitAll('b and c');
      await env.start();
      await rm(path.join(env.fx.repo.root, 'src/b.ts'));
      env.runner.out = { exitCode: 0 };
      assert.deepEqual((await format(env)).map((entry) => [entry.outcome]), []);
      await writeFile(path.join(env.fx.repo.root, 'src/c.ts'), 'z\n');
      const [entry] = await format(env);
      assert.deepEqual([entry?.outcome, env.runner.calls], ['formatted', [["fmt 'src/c.ts'"]]]);
    } finally {
      await env.fx.dispose();
    }
  });

  it('07-F2 propose collects the question under <projectId>/format, raises nothing itself and runs nothing', async () => {
    const env = await formatFixture({ action: 'propose' });
    try {
      await env.start();
      await env.fx.repo.write('src/b.ts', 'x\n');
      assert.deepEqual(await format(env), []);
      assert.deepEqual(waiting.splice(0), [{ key: 'app/format', files: ['src/b.ts'] }]);
      assert.deepEqual(await env.fx.kinds('ord-7', 'gate'), []);
      assert.deepEqual(env.runner.calls, []);
    } finally {
      await env.fx.dispose();
    }
  });

  it('07-F3 no engine module or shared handler calls runFormat; only the task route\'s checks.format handler does', async () => {
    const harness = path.join(REPO_ROOT, 'src', 'harness');
    for (const name of await readdir(harness, { recursive: true })) {
      if (!name.endsWith('.ts') || name.endsWith('.test.ts')) continue;
      assert.doesNotMatch(await readFile(path.join(harness, name), 'utf8'), /runFormat|checks\/format/, name);
    }
    for (const file of [['skills', 'common.ts'], ['skills', 'review', 'handlers.ts']]) {
      assert.doesNotMatch(await readFile(path.join(REPO_ROOT, 'src', ...file), 'utf8'), /runFormat|checks\/format/);
    }
  });
});
