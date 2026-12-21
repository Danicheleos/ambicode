import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { checksOff } from './config-checks-off.mjs';
import { diffOf } from './context.mjs';

describe('checksOff', () => {
  it('nulls every check of every project, format too, and keeps the rest of the config', () => {
    const text = 'schemaVersion: 6\nbaseline: demo\nprojects:\n  - id: a\n    root: .\n    commands: { test: "make test" }\n    checks:\n      test: { all: "make test", file: "make test {file}" }\n      lint: { all: "ruff .", file: null }\n      format: { all: "ruff format --check .", file: "ruff format --check {file}" }\n  - id: b\n    root: b\n';
    const out = parse(checksOff(text));
    assert.deepEqual(out.projects[0].checks, { test: null, lint: null, format: null });
    assert.equal(out.projects[1].checks, undefined);
    assert.deepEqual([out.baseline, out.projects[0].commands], ['demo', { test: 'make test' }]);
  });

  it('leaves the kept keys as configured and nulls the rest', () => {
    const text = 'projects:\n  - id: a\n    root: .\n    checks:\n      test: { all: null, file: "vitest {file}" }\n      lint: { all: "ruff .", file: null }\n      format: { all: "ruff format --check .", file: null }\n';
    assert.deepEqual(parse(checksOff(text, ['test'])).projects[0].checks, { test: { all: null, file: 'vitest {file}' }, lint: null, format: null });
    assert.deepEqual(parse(checksOff(text, ['test', 'lint'])).projects[0].checks.lint, { all: 'ruff .', file: null });
  });
});

describe('a --keep key no project has', () => {
  const text = 'projects:\n  - id: a\n    root: .\n    checks:\n      test: { all: null, file: "vitest {file}" }\n      lint: { all: "ruff .", file: null }\n';
  const script = fileURLToPath(new URL('./config-checks-off.mjs', import.meta.url));

  it('is refused with the configured keys named, and the file is left as it was', () => {
    assert.throws(() => checksOff(text, ['tset']), /--keep tset: no project has that check; configured: test, lint/);
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'keep-')), 'config.yaml');
    writeFileSync(file, text);
    const run = spawnSync(process.execPath, [script, '--keep', 'tset', file], { encoding: 'utf8' });
    assert.equal(run.status, 2);
    assert.match(run.stderr, /configured: test, lint/);
    assert.equal(readFileSync(file, 'utf8'), text);
  });
});

describe('diffOf', () => {
  it('holds modified and untracked files, leaves gitignored ones out, and is null without a repository', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'diff-of-'));
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: dir });
    git('init', '-q');
    writeFileSync(path.join(dir, 'a.txt'), 'one\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    writeFileSync(path.join(dir, '.git', 'info', 'exclude'), '.ambicode/\n');
    writeFileSync(path.join(dir, 'a.txt'), 'two\n');
    mkdirSync(path.join(dir, 'sub'));
    writeFileSync(path.join(dir, 'sub', 'new.py'), 'class X: pass\n');
    mkdirSync(path.join(dir, '.ambicode'));
    writeFileSync(path.join(dir, '.ambicode', 'secret.md'), 'hidden\n');
    const diff = diffOf(dir);
    assert.match(diff, /\+\+\+ b\/a\.txt/);
    assert.match(diff, /\+\+\+ b\/sub\/new\.py/);
    assert.match(diff, /\+class X: pass/);
    assert.doesNotMatch(diff, /secret|hidden/);
    assert.equal(diffOf(mkdtempSync(path.join(tmpdir(), 'no-repo-'))), null);
  });
});
