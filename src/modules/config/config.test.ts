import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { projectForPath } from '#modules/config/workspace';
import { DECLARATION_PATTERNS } from '#types/modules/ecosystems';
import { parse as parseYaml } from 'yaml';
import { listBuiltinPackFiles } from '#modules/policy/packs/builtin';
import { builtinPoliciesDirectory } from '#util/plugin-root';
import { loadConfig, parseConfig } from './load.ts';
import { normalizeRelative, toProjectRelative } from '#util/paths';
import { nodeFileSystem } from '#platform/ports/filesystem';
import { REPO_ROOT } from '#testing/paths';
import { CONFIG_HEAD } from '#testing/fixtures/route-fixture';

async function sandbox(t: { after(fn: () => unknown): void }): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), 'ambicode-config-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function withProjects(body: string, extra = ''): string {
  return `${CONFIG_HEAD}\n${body}${extra}`;
}

const ONE = `  - { id: app, root: ".", paths: [src/] }`;

test('U01 an unknown field is an error rather than being ignored', () => {
  assert.throws(
    () => parseConfig(withProjects(ONE, '\nreviewModel: sonnet\n')),
    (error: Error & { details?: string[] }) => error.details?.some((detail) => detail.includes('reviewModel')) === true,
  );
});

test('v5: a project that still carries rules is rejected as an unrecognized key', () => {
  const body = `  - { id: app, root: ".", paths: [], rules: [{ source: manual, rule: "r" }] }`;
  assert.throws(
    () => parseConfig(withProjects(body)),
    (error: Error & { code?: string; details?: string[] }) => error.code === 'config-invalid' && /rules/.test((error.details ?? []).join(' ')),
  );
});

test('keys no code reads are refused as config-invalid: timeoutMinutes, review.maxFindings, init.model, skills.investigate, skills.rules', () => {
  const old = (replace: [string, string]) => withProjects(ONE).replace(...replace);
  const cases: [string, [string, string]][] = [
    ['timeoutMinutes', ['plan: { model: sonnet, effort: medium }', 'plan: { model: sonnet, effort: medium, timeoutMinutes: 30 }']],
    ['maxFindings', ['maxChangedFiles: 50', 'maxFindings: 7, maxChangedFiles: 50']],
    ['model', ['  init: { scout:', '  init: { model: sonnet, effort: medium, scout:']],
    ['investigate', ['  plan: ', '  investigate: { model: sonnet, effort: low }\n  plan: ']],
    ['rules', ['  plan: ', '  rules: { model: sonnet, effort: medium }\n  plan: ']],
  ];
  for (const [key, change] of cases) {
    const text = old(change);
    assert.notEqual(text, withProjects(ONE), `the fixture still has the anchor for ${key}`);
    assert.throws(
      () => parseConfig(text),
      (error: Error & { code?: string; details?: string[] }) => error.code === 'config-invalid' && (error.details ?? []).join(' ').includes(key),
      key,
    );
  }
});

test('older and newer schema versions: one config-invalid asking for init again, or too-new', () => {
  const declare = (version: number) => withProjects(ONE).replace(/^schemaVersion: \d+$/m, `schemaVersion: ${version}`);
  // 5 is the shape that still had `id`, `ecosystem`, `runtimes`, `lsps` and `env`: it gets the one-step remedy, not a list of unknown keys.
  for (const version of [1, 2, 3, 4, 5]) {
    assert.throws(
      () => parseConfig(declare(version)),
      (error: Error & { code?: string; details?: string[] }) => error.code === 'config-invalid' && /run \/ambicode:init again/.test(`${error.message} ${(error.details ?? []).join(' ')}`),
    );
  }
  assert.throws(() => parseConfig(declare(7)), (error: Error & { code?: string }) => error.code === 'config-schema-too-new');
});

test('U01 an invalid field reports its path and expected shape without echoing the value', () => {
  try {
    parseConfig(withProjects(`  - { id: "Web App", root: ".", paths: [] }`));
    assert.fail('expected a rejection');
  } catch (error) {
    const details = (error as { details: string[] }).details;
    assert.ok(details.some((detail) => detail.startsWith('projects.0.id:')));
    assert.ok(details.some((detail) => detail.includes('kebab-case')));
    assert.ok(!details.some((detail) => detail.includes('Web App')), 'the offending value is not echoed');
  }
});

test('U02 duplicate project ids are rejected', () => {
  assert.throws(
    () => parseConfig(withProjects([`  - { id: a, root: "apps/web", paths: [] }`, `  - { id: a, root: "apps/web2", paths: [] }`].join('\n'))),
    (error: Error & { details?: string[] }) => error.details?.some((d) => d.includes('duplicate')) === true,
  );
});

test('v4: projectForPath picks the deepest root, then the project whose paths hold the file', () => {
  const config = parseConfig(withProjects([
    `  - { id: root, root: ".", paths: [tools/] }`,
    `  - { id: web, root: "apps/web", paths: [src/, lib/] }`,
    `  - { id: feature, root: "apps/web/feature", paths: [] }`,
  ].join('\n')));
  assert.equal(projectForPath(config, 'apps/web/feature/a.ts')?.id, 'feature');
  assert.equal(projectForPath(config, 'apps/web/src/a.ts')?.id, 'web');
  assert.equal(projectForPath(config, 'tools/x.ts')?.id, 'root');
  assert.equal(projectForPath(config, 'apps/website/a.ts')?.id === 'web', false);
});

test('U02 a repository path seen from a project root, the one definition every caller shares', () => {
  assert.equal(toProjectRelative('', 'src/a.ts'), 'src/a.ts');
  assert.equal(toProjectRelative('apps/web', 'apps/web/src/a.ts'), 'src/a.ts');
  assert.equal(toProjectRelative('apps/web', 'apps/web'), '');
  assert.equal(toProjectRelative('apps/web', 'apps/website/a.ts'), null);
  assert.equal(toProjectRelative('apps/web', 'services/api/a.ts'), null);
  assert.equal(toProjectRelative('apps/web', './apps/web/src/../lib/a.ts'), 'lib/a.ts');
  assert.equal(toProjectRelative('apps/web', 'apps/web/'), '');
});

test('path normalization keeps repository-relative form', () => {
  assert.equal(normalizeRelative('./apps/web/'), 'apps/web');
  assert.equal(normalizeRelative('.'), '');
  assert.equal(normalizeRelative('apps//web'), 'apps/web');
});

test('a stale config fails with one config-invalid error, and loading never writes the file', async (t) => {
  const stale = withProjects(ONE).replace('schemaVersion: 6', 'schemaVersion: 3');
  const directory = await sandbox(t);
  await mkdir(path.join(directory, '.ambicode'), { recursive: true });
  const file = path.join(directory, '.ambicode', 'config.yaml');
  await writeFile(file, stale, 'utf8');
  await assert.rejects(loadConfig(nodeFileSystem, directory), (error: Error & { code?: string }) => error.code === 'config-invalid');
  assert.equal(await readFile(file, 'utf8'), stale);
  assert.throws(() => parseConfig('a: [unclosed'), (error: Error & { code?: string }) => error.code === 'config-invalid');
});

test('03c-S1: search keeps one declaration list and reads no ecosystem', async () => {
  assert.ok(DECLARATION_PATTERNS.length > 0);
  const directory = path.join(process.cwd(), 'src/modules/search');
  const scanned = (await readdir(directory, { recursive: true })).filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts') && !file.startsWith('code-index') && path.basename(file) !== 'navigation.ts');
  for (const name of scanned) {
    assert.doesNotMatch(await readFile(path.join(directory, name), 'utf8'), /\.ecosystem\b/, name);
  }
});

test('03-C6: no ecosystem or language name in routes, step texts or the route engine', async () => {
  const names = new RegExp(`\\b(${['generic', 'typescript', 'python', 'javascript', 'java', 'go', 'rust'].join('|')})\\b`, 'i');
  const root = REPO_ROOT;
  const files: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (!/\.test\.ts$/.test(entry.name) && /\.(ts|ya?ml|md)$/.test(entry.name)) files.push(full);
    }
  };
  await walk(path.join(root, 'routes'));
  await walk(path.join(root, 'src', 'harness'));
  files.push(path.join(root, 'src', 'skills', 'common.ts'));
  for (const file of files) {
    const match = names.exec(await readFile(file, 'utf8'));
    assert.equal(match, null, `${path.relative(root, file)} names "${match?.[0]}"`);
  }
});

test('context holds maxTotalTokens alone: it is required and positive, and the note limits init no longer uses are refused', async () => {
  const template = (await readFile(path.join(REPO_ROOT, 'templates/config.yaml'), 'utf8')).replace('__PROJECT_ID__', 'p');
  const body = `projects:\n${ONE}\n`;
  assert.doesNotThrow(() => parseConfig(`${template.split('projects:')[0]}${body}`));
  assert.doesNotMatch(template, /maxFileTokens|maxIndexTokens/);
  // Every fresh init copies these: a renamed built-in would give `pack-missing` on each one.
  const builtins = (await listBuiltinPackFiles(nodeFileSystem, builtinPoliciesDirectory(REPO_ROOT))).map((file) => `builtin/${file.id}`);
  const named = parseYaml(template).projects[0].packs as string[];
  assert.equal(named.length, 6);
  for (const id of named) assert.ok(builtins.includes(id), `${id} is not a built-in pack`);
  for (const broken of [template.replace(/ {2}maxTotalTokens: 60000.*\n/, ''), template.replace('maxTotalTokens: 60000', 'maxTotalTokens: 0'), template.replace('maxTotalTokens: 60000', 'maxTotalTokens: 60000\n  maxFileTokens: 2500'), template.replace('maxTotalTokens: 60000', 'maxTotalTokens: 60000\n  maxIndexTokens: 5000')]) {
    assert.throws(() => parseConfig(`${broken.split('projects:')[0]}${body}`), (error: Error & { code?: string }) => error.code === 'config-invalid');
  }
});

test('a check key marked tests: true needs a file form; absent means false', () => {
  const checks = (spec: string): string => `  - { id: app, root: ".", paths: [src/], checks: { unit: ${spec} } }`;
  const unit = (spec: string) => parseConfig(withProjects(checks(spec))).projects[0]!.checks['unit'];
  assert.deepEqual(unit('{ all: "jest", file: "jest {file}", tests: true }'), { all: 'jest', file: 'jest {file}', tests: true });
  assert.deepEqual(unit('{ all: "jest", file: "jest {file}" }'), { all: 'jest', file: 'jest {file}', tests: false });
  assert.deepEqual(unit('null'), { all: null, file: null, tests: false });
  assert.throws(() => parseConfig(withProjects(checks('{ all: "jest", file: null, tests: true }'))), (error: Error & { code?: string; details?: string[] }) => error.code === 'config-invalid' && /tests needs a file form/.test((error.details ?? []).join(' ')));
});

test('skills.review.pagePort is a TCP port or null, and null when unset', () => {
  const doc = withProjects(ONE);
  assert.equal(parseConfig(doc).skills.review.pagePort, null);
  const withPort = (value: string): string => doc.replace('excludePaths: []', `excludePaths: [], pagePort: ${value}`);
  assert.equal(parseConfig(withPort('45831')).skills.review.pagePort, 45831);
  for (const bad of ['0', '70000', '"x"', '1.5']) assert.throws(() => parseConfig(withPort(bad)), (error: Error & { code?: string }) => error.code === 'config-invalid', bad);
});
