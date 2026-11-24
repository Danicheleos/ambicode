import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { INVESTIGATE_TAG, NO_RUNS, REAL_TAG, SUITE_TAG, graderFiles, isRealCase, loadRealCases, realTruth, variantsOf, wroteLine, writeReal } from './real-cases.mjs';
import { gradeOne } from './diff-graders.mjs';
import { regradeStamp, runCase } from './run.mjs';

const read = (...parts) => readFileSync(path.join(...parts), 'utf8');
const sources = { r1: { bench: '/bench/r1', context: '/bench/r1/ctx' } };
const sha = (c) => c.repeat(40);

// Generic fixtures: the generator is tested on invented cases. The real ones live in the gitignored local file and are tested below.
const FIXTURE = [
  {
    name: 'task-real-alpha', repo: 'r1', kind: 'feature', slug: 'rl-alpha', commit: sha('a'), parent: sha('b'), description: 'an invented case',
    prompt: 'Add an export button that downloads the list as a file.', relevant: ['src/a.ts'], allowed: ['tests/'], limits: { max_turns: 90, timeout_seconds: 2400 },
    graders: [
      { kind: 'file', name: 'file-has-token', file: 'src/a.ts', pattern: 'TOKEN', weight: 2 },
      { kind: 'file', name: 'no-copy', file: 'src/a.ts', pattern: 'COPY', match: 'not_contains', guard: true },
      { kind: 'trace', name: 'wrote-both', wrote: ['Base', 'class \\w+Repo'] },
      { kind: 'exists', name: 'migration-present', glob: 'migrations/*.py' },
      { kind: 'diff', name: 'diff-has-class', in: 'src/', pattern: 'class \\w+Repo', weight: 2 },
      { kind: 'llm', name: 'design', rubric: 'PASS if layered. FAIL if inline.', weight: 1 },
    ],
    plan: '# Add export\n\n## Iteration 1: button\n\n*Changes*:\n- src/a.ts:3 add the button.\n',
    investigation: 'The list lives at src/a.ts:3 and has no export.\n',
  },
  { name: 'task-real-beta', repo: 'r1', kind: 'hard', slug: 'rl-beta', commit: sha('c'), parent: sha('d'), description: 'another', prompt: 'Make totals use one rule.', relevant: ['src/b.ts'], allowed: [], graders: [{ kind: 'file', name: 'x', file: 'src/b.ts', pattern: 'y' }], investigation: 'Totals are computed at src/b.ts:1.\n' },
];

describe('real-change task cases: the generator', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'real-cases-'));
  const rows = writeReal({ evalsDir: root, sources, cases: FIXTURE });
  const VARIANTS = FIXTURE.flatMap(variantsOf);
  const dirOf = (c, arm) => path.join(root, arm, REAL_TAG, `${String(VARIANTS.findIndex((v) => v.name === c.name) + 1).padStart(2, '0')}-${c.name}`);

  it('renders a plan variant and an investigation variant per note a spec carries, in both trees, with the truth the spec declares', () => {
    assert.deepEqual(rows.map((r) => r.name), ['task-real-alpha-plan', 'task-real-alpha-inv', 'task-real-alpha', 'task-real-beta-inv', 'task-real-beta']);
    for (const c of VARIANTS) {
      const truth = JSON.parse(read(dirOf(c, 'cases'), 'truth.json'));
      assert.deepEqual([truth.source, truth.relevant, truth.allowed, truth.bench], ['changed', c.relevant, c.allowed, { repo: c.repo, commit: c.commit, parent: c.parent }]);
      assert.equal(realTruth(c.name, root).name, c.name);
      assert.ok(isRealCase(c.name));
    }
    assert.deepEqual(JSON.parse(read(dirOf(VARIANTS[0], 'bare'), 'truth.json')).diffGraders, [{ name: 'diff-has-class', pattern: 'class \\w+Repo', in: 'src/', weight: 2 }]);
  });

  it('the plugin prompt types /ambicode:task and the bare prompt carries the note as text; both say not to run builds, tests or reviews', () => {
    const body = (c, arm) => read(dirOf(c, arm), 'prompt.md').replace(/^---[\s\S]*?---\n\n/, '').trim();
    const [plan, inv] = VARIANTS;
    assert.equal(body(plan, 'cases'), `/ambicode:task --task rl-alphap --headless Go ahead with the plan. ${NO_RUNS}`);
    assert.equal(body(inv, 'cases'), `/ambicode:task --task rl-alphai --headless ${FIXTURE[0].prompt} ${NO_RUNS}`);
    assert.ok(body(plan, 'bare').startsWith('Implement the accepted plan below') && body(plan, 'bare').includes('src/a.ts:3 add the button.') && body(plan, 'bare').endsWith(NO_RUNS));
    assert.ok(body(inv, 'bare').startsWith(FIXTURE[0].prompt) && body(inv, 'bare').includes('The list lives at src/a.ts:3') && body(inv, 'bare').endsWith(NO_RUNS));
    for (const c of VARIANTS) assert.doesNotMatch(body(c, 'bare') + body(c, 'cases'), /ambicode(?!:task)/i, 'the bare prompt names no AMBICODE thing');
    assert.match(read(dirOf(plan, 'bare'), 'prompt.md'), /max_turns: 90\ntimeout_seconds: 2400/);
    assert.match(read(dirOf(plan, 'bare'), 'prompt.md'), /tags: \["task", "task-real", "task-real-plan", "feature"\]/);
    assert.match(read(dirOf(VARIANTS.find((v) => v.name === 'task-real-beta-inv'), 'bare'), 'prompt.md'), /max_turns: 60\ntimeout_seconds: 1500/);
  });

  it('with a keep list only the named variants are rendered, under the numbers the list pins, and nothing else is left in either tree', () => {
    const only = mkdtempSync(path.join(tmpdir(), 'real-cases-keep-'));
    const kept = writeReal({ evalsDir: only, sources, cases: FIXTURE, keep: { 'task-real-alpha-inv': 7, 'task-real-beta': 30 } });
    assert.deepEqual(kept.map((r) => r.name), ['task-real-alpha-inv', 'task-real-beta']);
    for (const arm of ['cases', 'bare']) {
      assert.deepEqual(readdirSync(path.join(only, arm, REAL_TAG)).sort(), ['07-task-real-alpha-inv', '30-task-real-beta']);
    }
    assert.equal(read(path.join(only, 'cases', REAL_TAG, '07-task-real-alpha-inv'), 'truth.json'), read(dirOf(VARIANTS[1], 'cases'), 'truth.json'));
  });

  it('every harness grader kind renders (file regex, trace regex, file_exists glob, llm on the final message); diff graders do not; the plugin arm adds route-done and, after a plan, plan-picked-up', () => {
    const dir = (c, arm) => path.join(dirOf(c, arm), 'graders');
    const [plan, inv] = VARIANTS;
    assert.match(read(dir(plan, 'cases'), 'file-has-token.md'), /type: regex[\s\S]*target: \{ source: file, path: src\/a\.ts \}\nweight: 2/);
    assert.match(read(dir(plan, 'cases'), 'no-copy.md'), /match: not_contains/);
    assert.match(read(dir(plan, 'cases'), 'wrote-both.md'), /target: trace/);
    assert.match(read(dir(plan, 'cases'), 'migration-present.md'), /type: file_exists\npath: migrations\/\*\.py/);
    assert.match(read(dir(plan, 'cases'), 'design.md'), /type: llm\nfocus: \{ source: file, path: \.ambicode\/tasks\/rl-alphap\/report\.md \}\nweight: 1[\s\S]*PASS if layered/);
    assert.match(read(dir(plan, 'bare'), 'design.md'), /type: llm\nfocus: last_message\nweight: 1/);
    assert.ok(!existsSync(path.join(dir(plan, 'cases'), 'diff-has-class.md')), 'a diff grader is not a harness grader');
    assert.ok(existsSync(path.join(dir(plan, 'cases'), 'route-done.md')));
    assert.match(read(dir(plan, 'cases'), 'plan-picked-up.md'), /rl-alphap\/plan\\\.md/);
    assert.ok(!existsSync(path.join(dir(inv, 'cases'), 'plan-picked-up.md')));
    assert.ok(!existsSync(path.join(dir(plan, 'bare'), 'route-done.md')));
  });

  it('the plugin arm seeds the note as an accepted plan or an investigation with a ledger line, switches the bench checks off and copies the seed; the bare arm has none of it', () => {
    const [plan, inv] = VARIANTS;
    const seed = (c) => path.join(dirOf(c, 'cases'), 'seed', 'tasks', c.slug);
    assert.match(read(seed(plan), 'plan.md'), /^---\nstatus: accepted\n---\n\n# Add export/);
    assert.match(read(seed(plan), 'ledger.jsonl'), /"note":"plan","path":".ambicode\/tasks\/rl-alphap\/plan.md"/);
    assert.match(read(seed(inv), 'investigation_2026-03-01T09-00.md'), /The list lives at/);
    for (const c of VARIANTS.filter((v) => v.note !== null)) {
      const plugin = read(dirOf(c, 'cases'), 'scaffold.sh');
      assert.match(plugin, /config-checks-off\.mjs'? \.ambicode\/config\.yaml/);
      assert.match(plugin, /cp -R "\$\(dirname "\$0"\)\/seed\/\." \.ambicode\//);
      assert.ok(!existsSync(path.join(dirOf(c, 'bare'), 'seed')));
    }
  });

  it('wroteLine matches one write call holding every token, and no read, grep or tool result', () => {
    const hit = new RegExp(wroteLine(['Base', 'class \\w+Repo']));
    assert.ok(hit.test(JSON.stringify({ name: 'Write', input: { file_path: 'x', content: 'class AbcRepo(Base):\n pass' } })));
    assert.ok(hit.test(`{"name":"Bash","input":{"command":"python3 - <<E\\nopen(p,'w').write('Base class AbcRepo')"}}`));
    assert.ok(!hit.test(`{"name":"Read","input":{"file_path":"x"}} Base class AbcRepo`));
    assert.ok(!hit.test('{"name":"Bash","input":{"command":"grep Base src; class AbcRepo"}}'));
    assert.ok(!hit.test(`${JSON.stringify({ name: 'Write', input: { content: 'Base' } })}\n${JSON.stringify({ name: 'Write', input: { content: 'class XRepo' } })}`), 'tokens on two lines are two calls');
  });

  it('the scaffold archives the parent commit; only the plugin arm copies the bench config, context and policies, and graders of the bare arm leave the ledger one out', () => {
    for (const c of VARIANTS) {
      const plugin = read(dirOf(c, 'cases'), 'scaffold.sh');
      const bare = read(dirOf(c, 'bare'), 'scaffold.sh');
      for (const script of [plugin, bare]) {
        assert.ok(script.includes(`archive --format=tar ${c.parent}`), c.name);
        assert.match(script, /git init -q/);
      }
      assert.match(plugin, /\.ambicode\/policies/);
      assert.match(plugin, /\[ ! -d \.ambicode\/context \] \|\| node .*context index/);
      assert.doesNotMatch(bare, /\.ambicode/);
    }
  });

  it('the raw variant is the task prompt alone: tag task-real-raw, no seed and no seed copy, no plan-picked-up, the same truth, graders and no-runs sentence', () => {
    const raw = VARIANTS.find((v) => v.name === 'task-real-alpha');
    const plan = VARIANTS.find((v) => v.name === 'task-real-alpha-plan');
    const body = (arm) => read(dirOf(raw, arm), 'prompt.md').replace(/^---[\s\S]*?---\n\n/, '').trim();
    assert.equal(body('cases'), `/ambicode:task --task rl-alpha --headless ${FIXTURE[0].prompt} ${NO_RUNS}`);
    assert.equal(body('bare'), `${FIXTURE[0].prompt}\n\n${NO_RUNS}`);
    assert.match(read(dirOf(raw, 'cases'), 'prompt.md'), /tags: \["task", "task-real", "task-real-raw", "feature"\]/);
    assert.ok(!existsSync(path.join(dirOf(raw, 'cases'), 'seed')));
    assert.doesNotMatch(read(dirOf(raw, 'cases'), 'scaffold.sh'), /seed/);
    assert.match(read(dirOf(raw, 'cases'), 'scaffold.sh'), /config-checks-off/);
    assert.ok(!existsSync(path.join(dirOf(raw, 'cases'), 'graders', 'plan-picked-up.md')));
    assert.ok(existsSync(path.join(dirOf(raw, 'cases'), 'graders', 'route-done.md')));
    assert.equal(read(dirOf(raw, 'cases'), 'truth.json').replace(raw.name, plan.name), read(dirOf(plan, 'cases'), 'truth.json'));
  });

  it('run.mjs scores a real case on the workspace diff from its truth.json', () => {
    const results = mkdtempSync(path.join(tmpdir(), 'real-run-'));
    const result = path.join(results, 'plugin.json');
    const c = VARIANTS[0];
    const diff = path.join(results, 'run.diff');
    writeFileSync(diff, 'diff --git a/src/new.ts b/src/new.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1 @@\n+class FooRepo {}\n');
    const raw = { startedAt: '2026-10-28T10:00:00.000Z', cases: [{ name: c.name, aggregates: { score: 0, passRate: 0 }, arms: { with: [{ graders: [{ name: 'harness', weight: 2, passed: true, scored: true }], changed: [...c.relevant, 'src/unrelated.ts'], diff }] } }] };
    runCase({ argv: [], env: {}, result, arm: 'plugin' }, { tracesRoot: path.join(results, 'traces'), harvest: () => {}, realTruthOf: () => realTruth(c.name, root), spawn: () => { writeFileSync(result, JSON.stringify(raw)); return 0; } });
    const metrics = JSON.parse(read(result)).cases[0].arms.with[0].metrics;
    assert.deepEqual([metrics.recall, metrics.extra], [1, ['src/unrelated.ts']]);
    const run = JSON.parse(read(result)).cases[0].arms.with[0];
    assert.deepEqual(run.graders.map((g) => [g.name, g.passed]), [['harness', true], ['diff-has-class', true]]);
    assert.equal(run.score, 1, 'the diff grader counts in the score with its weight');
    assert.equal(JSON.parse(read(result)).cases[0].aggregates.score, 1);
  });

  it('a rendered case is recognised by its truth.json whatever its name starts with: realTruth finds it and run.mjs scores its diff graders', () => {
    const evalsDir = mkdtempSync(path.join(tmpdir(), 'real-suite-name-'));
    const c = { ...FIXTURE[0], name: 'task-k12-alpha', plan: undefined, investigation: undefined };
    writeReal({ evalsDir, sources, cases: [c], tag: SUITE_TAG });
    assert.equal(realTruth('task-k12-alpha', evalsDir).name, 'task-k12-alpha');
    assert.equal(realTruth('task-k12-other', evalsDir), null);
    const result = path.join(evalsDir, 'plugin.json');
    const diff = path.join(evalsDir, 'run.diff');
    writeFileSync(diff, 'diff --git a/src/new.ts b/src/new.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1 @@\n+class FooRepo {}\n');
    const raw = { startedAt: '2026-10-28T10:00:00.000Z', cases: [{ name: c.name, aggregates: { score: 0, passRate: 0 }, arms: { with: [{ graders: [{ name: 'harness', weight: 2, passed: true, scored: true }], changed: c.relevant, diff }] } }] };
    runCase({ argv: [], env: {}, result, arm: 'plugin' }, { tracesRoot: path.join(evalsDir, 'traces'), harvest: () => {}, realTruthOf: (name) => realTruth(name, evalsDir), spawn: () => { writeFileSync(result, JSON.stringify(raw)); return 0; } });
    const run = JSON.parse(read(result)).cases[0].arms.with[0];
    assert.deepEqual(run.graders.map((g) => g.name), ['harness', 'diff-has-class']);
    assert.equal(run.metrics.recall, 1);
  });

  it('regradeStamp re-folds a finished bare stamp that was scored without its diff graders, in place, and leaves the llm verdicts alone', () => {
    const evalsDir = mkdtempSync(path.join(tmpdir(), 'regrade-'));
    const c = { ...FIXTURE[0], name: 'task-k12-alpha', plan: undefined, investigation: undefined };
    writeReal({ evalsDir, sources, cases: [c], tag: SUITE_TAG });
    const diff = path.join(evalsDir, 'run.diff');
    writeFileSync(diff, 'diff --git a/src/new.ts b/src/new.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1 @@\n+class FooRepo {}\n');
    const graders = [{ name: 'harness', weight: 2, passed: true, scored: true }, { name: 'design', weight: 2, passed: false, scored: true }];
    const stamp = path.join(evalsDir, 'results', 'bare', 'S');
    mkdirSync(stamp, { recursive: true });
    writeFileSync(path.join(stamp, 'aggregate-result.json'), JSON.stringify({ cases: [{ name: c.name, aggregates: { score: 0.5, passRate: 0 }, arms: { with: [{ score: 0.5, passed: false, graders, changed: c.relevant, diff }] } }] }));
    const rows = regradeStamp({ arm: 'bare', stamp: 'S', results: path.join(evalsDir, 'results') }, { realTruthOf: (name) => realTruth(name, evalsDir) });
    assert.deepEqual(rows, [{ name: c.name, before: 0.5, after: 4 / 6 }]);
    const run = JSON.parse(read(stamp, 'aggregate-result.json')).cases[0].arms.with[0];
    assert.deepEqual(run.graders.map((g) => [g.name, g.passed]), [['harness', true], ['design', false], ['diff-has-class', true]]);
    assert.equal(run.metrics.recall, 1);
    assert.deepEqual(regradeStamp({ arm: 'bare', stamp: 'S', results: path.join(evalsDir, 'results') }, { realTruthOf: (name) => realTruth(name, evalsDir) }), [{ name: c.name, before: 4 / 6, after: 4 / 6 }], 'a second pass changes nothing');
  });

  it('diff graders read the added lines of the files they name, a missing diff fails them, a guard on a missing diff holds only by not_contains', () => {
    const diff = 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n-old Base\n+class XRepo(Base):\n+  pass\ndiff --git a/tests/t.py b/tests/t.py\nnew file mode 100644\n--- /dev/null\n+++ b/tests/t.py\n@@ -0,0 +1 @@\n+def test_issue(): pass\n';
    const g = (o) => gradeOne({ name: 'x', ...o }, diff);
    assert.ok(g({ pattern: 'class \\w+Repo' }).passed);
    assert.ok(!g({ pattern: 'old Base' }).passed, 'removed lines are not read');
    assert.ok(g({ pattern: 'test_issue', in: '^tests/' }).passed);
    assert.ok(!g({ pattern: 'class \\w+Repo', in: '^tests/' }).passed, 'a file the grader does not name is not read');
    assert.ok(g({ pattern: 'HttpClient', match: 'not_contains' }).passed);
    assert.ok(!gradeOne({ name: 'x', pattern: 'a' }, '').passed);
    assert.ok(gradeOne({ name: 'x', pattern: 'a', match: 'not_contains' }, '').passed);
  });

  it('an absent local file loads as no cases', () => {
    assert.deepEqual(loadRealCases(path.join(root, 'none.json')), { repos: {}, cases: [] });
  });
});

// The cases of the local file (gitignored, never in git), checked against the bench repositories they name: read-only git show/diff/ls-tree.
const { repos, cases } = loadRealCases();
const benchOf = (repo) => process.env[repos[repo]?.bench];
const have = (repo) => benchOf(repo) && existsSync(path.join(benchOf(repo), '.git'));
const git = (repo, ...args) => execFileSync('git', ['-C', benchOf(repo), ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
const fileAt = (repo, rev, file) => {
  try { return git(repo, 'show', `${rev}:${file}`); } catch { return ''; }
};
const globToRegex = (glob) => new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*')}$`);
const passes = (g, text) => new RegExp(g.kind === 'trace' && g.wrote ? wroteLine(g.wrote) : g.pattern).test(text) === ((g.match ?? 'contains') === 'contains');
// `path:line` and `path:from-to` citations of a note.
const citations = (text) => [...text.matchAll(/(?<![\w./-])((?:[\w@.-]+\/)+[\w@.-]+\.\w+):(\d+)(?:-(\d+))?/g)].map((m) => ({ file: m[1], line: Number(m[3] ?? m[2]) }));
// The trace of a perfect run: one Write call per file the real change added or modified, with the file's content at the real commit.
const syntheticTrace = (repo, commit, parent) => git(repo, 'diff', '--name-only', '--diff-filter=AM', parent, commit).split('\n').filter(Boolean)
  .map((file) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: `/work/${file}`, content: fileAt(repo, commit, file) } }] } })).join('\n');

describe('local real-change cases: shape', { skip: cases.length === 0 && 'no evals/local/real-cases.json' }, () => {
  it('names and task slugs are unique, and the prompts name no path and no identifier a grader looks for', () => {
    assert.equal(new Set(cases.map((c) => c.name)).size, cases.length);
    assert.equal(new Set(cases.map((c) => c.slug)).size, cases.length);
    for (const c of cases) {
      assert.ok(isRealCase(c.name) && /^[0-9a-f]{40}$/.test(c.parent) && /^[0-9a-f]{40}$/.test(c.commit) && c.repo in repos, c.name);
      assert.doesNotMatch(c.prompt, /[\w-]+\/[\w-]+|\.(ts|py|js|html|json)\b/, `${c.name}: no path`);
      const words = new Set(c.prompt.toLowerCase().match(/[a-z_][a-z0-9_]*/g));
      for (const g of c.graders) for (const token of (g.pattern ?? g.wrote?.join(' ') ?? '').match(/[a-z]+[A-Z]\w*|\w+_\w+/g) ?? []) assert.ok(!words.has(token.toLowerCase()), `${c.name}: prompt mirrors ${token} of ${g.name}`);
    }
  });

  it('every case declares its truth and has measuring graders, marked guards and exactly one llm judge with PASS and FAIL conditions', () => {
    for (const c of cases) {
      assert.ok(c.relevant.length >= 1, `${c.name}: relevant`);
      assert.ok(c.graders.some((g) => g.guard) && c.graders.some((g) => !g.guard && g.kind !== 'llm'), `${c.name}: guards and measuring graders`);
      assert.equal(c.graders.filter((g) => g.kind === 'llm').length, 1, `${c.name}: one llm grader`);
      for (const g of c.graders) {
        assert.ok(['file', 'trace', 'exists', 'diff', 'llm'].includes(g.kind), `${c.name}/${g.name}: kind`);
        if (g.kind === 'llm') {
          assert.match(g.rubric, /PASS[\s\S]*FAIL|FAIL[\s\S]*PASS/, `${c.name}: llm rubric needs both conditions`);
          assert.ok((g.weight ?? 1) <= 1, `${c.name}: the llm judge reads the final message, which differs between arms: weight 1`);
        }
        if (g.kind === 'diff') assert.ok(g.pattern, `${c.name}/${g.name}`);
        if (g.kind === 'trace') assert.ok(g.wrote || g.pattern, `${c.name}/${g.name}`);
        if (g.guard) assert.ok(g.kind === 'file' || g.match === 'not_contains', `${c.name}/${g.name}: a guard must hold on a parent with no trace`);
      }
      assert.ok(c.plan?.trim() && c.investigation?.trim(), `${c.name}: a plan and an investigation note`);
      assert.ok((c.limits?.max_turns ?? 60) >= 60 && (c.limits?.timeout_seconds ?? 1500) >= 1500, `${c.name}: limits`);
    }
  });
});

describe('local real-change cases against the bench repositories', () => {
  for (const c of cases) {
    it(`${c.name}: guards hold on the parent, measuring graders fail there and pass on the real change, and the truth is the real diff`, { skip: !have(c.repo) && `bench checkout not found (env ${repos[c.repo]?.bench})` }, () => {
      assert.equal(git(c.repo, 'rev-parse', `${c.commit}^1`).trim(), c.parent, 'parent');
      const realFiles = git(c.repo, 'ls-tree', '-r', '--name-only', c.commit).split('\n').filter(Boolean);
      const parentFiles = new Set(git(c.repo, 'ls-tree', '-r', '--name-only', c.parent).split('\n').filter(Boolean));
      const real = syntheticTrace(c.repo, c.commit, c.parent);
      const realDiff = git(c.repo, 'diff', c.parent, c.commit);
      for (const [kind, note] of [['plan', c.plan], ['investigation', c.investigation]]) {
        const cited = citations(note);
        assert.ok(cited.length >= 3, `${c.name}: the ${kind} cites at least three path:line`);
        for (const { file, line } of cited) {
          const text = fileAt(c.repo, c.parent, file);
          assert.ok(text !== '' && line <= text.split('\n').length, `${c.name}: ${kind} cites ${file}:${line}, which is not in the parent tree`);
        }
      }
      for (const g of c.graders) {
        if (g.kind === 'llm') continue;
        if (g.kind === 'exists') {
          const re = globToRegex(g.glob);
          assert.ok(realFiles.some((f) => re.test(f)), `${g.name}: a file of the real change matches the glob`);
          assert.ok(![...parentFiles].some((f) => re.test(f)), `${g.name}: measures nothing, the parent already has a match`);
        } else if (g.kind === 'diff') {
          assert.ok(gradeOne(g, realDiff).passed, `${g.name} accepts the diff of the real change`);
          assert.equal(gradeOne(g, '').passed, Boolean(g.guard), `${g.name}: ${g.guard ? 'a guard holds' : 'a measuring grader fails'} on a run that changed nothing`);
        } else if (g.kind === 'trace') {
          assert.ok(passes(g, real), `${g.name} accepts the trace of the real change`);
          assert.equal(passes(g, ''), Boolean(g.guard), `${g.name}: ${g.guard ? 'a guard holds' : 'a measuring grader fails'} on a run that wrote nothing`);
        } else {
          assert.ok(passes(g, fileAt(c.repo, c.commit, g.file)), `${g.name} accepts the real change`);
          const before = passes(g, fileAt(c.repo, c.parent, g.file));
          if (g.guard) assert.ok(before, `${g.name} is a guard: it must pass on the untouched parent`);
          else assert.ok(!before, `${g.name} measures nothing: it already passes on the parent`);
        }
      }
      const changed = git(c.repo, 'diff', '--name-only', c.parent, c.commit).split('\n').filter(Boolean);
      const within = (file) => c.relevant.includes(file) || c.allowed.some((item) => (item.endsWith('/') ? file.startsWith(item) : item === file));
      for (const file of c.relevant) assert.ok(changed.includes(file), `${file} is changed by the real commit`);
      assert.deepEqual(changed.filter((file) => !within(file)), [], 'every file of the real change is relevant or allowed');
    });
  }
});

describe('real-change cases of a suite file: own tag, prompt files, no-runs sentence, removed files, focused llm judges', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'real-suite-'));
  mkdirSync(path.join(dir, 'tickets'));
  writeFileSync(path.join(dir, 'tickets', 'T-1.md'), '# T-1: Do a thing\n\n- first\n- second\n');
  const spec = {
    name: 'task-real-suite-one', repo: 'r1', kind: 'bugfix', slug: 'su-one', commit: sha('a'), parent: sha('b'), description: 'a suite case',
    promptFile: 'tickets/T-1.md', remove: ['.claude/rules/x.md'], relevant: ['src/a.ts'], allowed: [],
    graders: [
      { kind: 'diff', name: 'every-file', pattern: 'x', perFile: true, match: 'not_contains', guard: true },
      { kind: 'llm', name: 'judge-file', rubric: 'PASS if ok. FAIL if not.', weight: 2, focus: 'src/a.ts' },
      { kind: 'llm', name: 'judge-message', rubric: 'PASS if ok. FAIL if not.' },
    ],
  };
  mkdirSync(path.join(dir, `${SUITE_TAG}-material`, 'task-real-suite-one', '.ambicode'), { recursive: true });
  writeFileSync(path.join(dir, `${SUITE_TAG}-material`, 'task-real-suite-one', '.ambicode', 'config.yaml'), 'id: frozen\n');
  const file = path.join(dir, 'suite.json');
  writeFileSync(file, JSON.stringify({ tag: SUITE_TAG, noRuns: 'Do not run checks.', repos: {}, cases: [spec] }));
  const loaded = loadRealCases(file);
  const evalsDir = path.join(dir, 'evals');
  writeReal({ evalsDir, sources, cases: loaded.cases, tag: loaded.tag, noRuns: loaded.noRuns });
  const root = (arm) => path.join(evalsDir, arm, SUITE_TAG, '01-task-real-suite-one');

  it('reads the prompt from the ticket file as-is, and the file-level tag and sentence', () => {
    assert.equal(loaded.cases[0].prompt, '# T-1: Do a thing\n\n- first\n- second');
    assert.deepEqual([loaded.tag, loaded.noRuns], [SUITE_TAG, 'Do not run checks.']);
  });

  it('reads an investigationFile into investigation like promptFile into prompt, and a missing or empty one is an error', () => {
    writeFileSync(path.join(dir, 'tickets', 'N-1.md'), 'The thing lives at src/a.ts:3.\n');
    writeFileSync(path.join(dir, 'with-note.json'), JSON.stringify({ cases: [{ ...spec, investigationFile: 'tickets/N-1.md' }] }));
    const [one] = loadRealCases(path.join(dir, 'with-note.json')).cases;
    assert.equal(one.investigation, 'The thing lives at src/a.ts:3.');
    assert.equal(one.prompt, '# T-1: Do a thing\n\n- first\n- second');
    assert.equal(loaded.cases[0].investigation, undefined);
    writeFileSync(path.join(dir, 'tickets', 'empty.md'), '\n');
    for (const investigationFile of ['tickets/none.md', 'tickets/empty.md']) {
      writeFileSync(path.join(dir, 'bad-note.json'), JSON.stringify({ cases: [{ ...spec, investigationFile }] }));
      assert.throws(() => loadRealCases(path.join(dir, 'bad-note.json')), /missing or empty/);
    }
  });

  it('a missing or empty prompt file is an error, not a silent gap', () => {
    writeFileSync(path.join(dir, 'tickets', 'empty.md'), '\n');
    for (const promptFile of ['tickets/none.md', 'tickets/empty.md']) {
      writeFileSync(path.join(dir, 'bad.json'), JSON.stringify({ cases: [{ ...spec, promptFile }] }));
      assert.throws(() => loadRealCases(path.join(dir, 'bad.json')), /missing or empty/);
    }
  });

  it('renders under its own tag in both arms with the same text and the file\'s sentence, and leaves task-real/ alone', () => {
    const body = (arm) => read(root(arm), 'prompt.md').replace(/^---[\s\S]*?---\n\n/, '').trim();
    assert.equal(body('cases'), '/ambicode:task --task su-one --headless # T-1: Do a thing - first - second Do not run checks.');
    assert.equal(body('bare'), '# T-1: Do a thing - first - second\n\nDo not run checks.');
    assert.match(read(root('bare'), 'prompt.md'), /tags: \["task", "suite-real", "suite-real-raw", "bugfix"\]/);
    assert.ok(!existsSync(path.join(evalsDir, 'cases', REAL_TAG)));
    assert.equal(realTruth('task-real-suite-one', evalsDir).name, 'task-real-suite-one');
  });

  it('the plugin arm starts from the case\'s frozen .ambicode, not the bench\'s; the bare arm has none; a suite case without frozen material is an error', () => {
    const plugin = read(root('cases'), 'scaffold.sh');
    const frozen = path.join(dir, `${SUITE_TAG}-material`, 'task-real-suite-one', '.ambicode');
    assert.ok(plugin.includes(`cp -R '${frozen}'/. .ambicode/\n`), 'copies the frozen material');
    assert.doesNotMatch(plugin, /\/bench\/r1\/\.ambicode|\/bench\/r1\/ctx/);
    assert.match(plugin, /config-checks-off\.mjs'? \.ambicode\/config\.yaml/);
    assert.doesNotMatch(read(root('bare'), 'scaffold.sh'), /\.ambicode/);
    writeFileSync(path.join(dir, 'nomaterial.json'), JSON.stringify({ tag: 'other-tag', repos: {}, cases: [spec] }));
    assert.throws(() => loadRealCases(path.join(dir, 'nomaterial.json')), /frozen material .* is missing/);
  });

  it('both scaffolds delete the named files before the commit', () => {
    for (const arm of ['cases', 'bare']) assert.match(read(root(arm), 'scaffold.sh'), /tar xf -\n# [^\n]*\nrm -f '\.claude\/rules\/x\.md'\ngit init -q/);
    assert.doesNotMatch(read(root('cases'), 'scaffold.sh').replace(/rm -f '\.claude\/rules\/x\.md'/, ''), /rm -f/);
  });

  it('an llm grader with a focus judges that workspace file in both arms; without one the final message (bare) or the report (plugin)', () => {
    assert.match(read(root('cases'), 'graders/judge-file.md'), /focus: \{ source: file, path: src\/a\.ts \}\nweight: 2/);
    assert.equal(read(root('bare'), 'graders/judge-file.md'), read(root('cases'), 'graders/judge-file.md'));
    assert.match(read(root('bare'), 'graders/judge-message.md'), /focus: last_message/);
    assert.match(read(root('cases'), 'graders/judge-message.md'), /path: \.ambicode\/tasks\/su-one\/report\.md/);
  });

  it('perFile reaches truth.json, so a per-file diff grader keeps its meaning at run time', () => {
    assert.deepEqual(JSON.parse(read(root('cases'), 'truth.json')).diffGraders, [{ name: 'every-file', pattern: 'x', match: 'not_contains', perFile: true, weight: 1 }]);
  });
});

describe('investigate cases of a suite file: question prompt, read-only tools, answer graders, files-section truth', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'real-investigate-'));
  const spec = {
    name: 'investigate-r1-alpha', skill: 'investigate', repo: 'r1', kind: 'trace', slug: 'iv-alpha', commit: sha('a'), parent: sha('b'),
    description: 'an invented question', prompt: 'Where is the limit enforced?', relevant: ['src/a.ts'], allowed: ['src/b.ts'],
    plan: 'ignored note', investigation: 'ignored note',
    graders: [
      { kind: 'ledger', name: 'note-saved', pattern: '"kind":"note"' },
      { kind: 'answer', name: 'cites-a', pattern: 'a\\.ts:\\d+' },
      { kind: 'answer', name: 'no-decoy', pattern: 'decoy', match: 'not_contains' },
      { kind: 'never', name: 'no-edit', tool: 'Edit', input_match: '.' },
      { kind: 'llm', name: 'verdict', rubric: 'PASS if right. FAIL if not.', weight: 2 },
    ],
  };
  const nofiles = { ...spec, name: 'investigate-r1-beta', slug: 'iv-beta', files: false };
  mkdirSync(path.join(dir, `${INVESTIGATE_TAG}-material`, spec.name, '.ambicode'), { recursive: true });
  mkdirSync(path.join(dir, `${INVESTIGATE_TAG}-material`, nofiles.name, '.ambicode'), { recursive: true });
  const file = path.join(dir, 'investigate.json');
  writeFileSync(file, JSON.stringify({ tag: INVESTIGATE_TAG, repos: {}, cases: [spec, nofiles] }));
  const loaded = loadRealCases(file);
  const evalsDir = path.join(dir, 'evals');
  writeReal({ evalsDir, sources, cases: loaded.cases, tag: loaded.tag });
  const root = (arm, name = '01-investigate-r1-alpha') => path.join(evalsDir, arm, INVESTIGATE_TAG, name);
  const body = (arm, name) => read(root(arm, name), 'prompt.md').replace(/^---[\s\S]*?---\n\n/, '').trim();
  const CITE = 'Cite `path:line` for each claim.';
  const FILES = 'End your answer with a `## Files` section: one path per line, only the files that take part in the answer.';

  it('an investigate case has one variant, whatever notes the spec carries', () => {
    assert.deepEqual(variantsOf(spec).map((v) => [v.name, v.variant, v.note]), [['investigate-r1-alpha', 'raw', null]]);
    assert.deepEqual(readdirSync(path.join(evalsDir, 'cases', INVESTIGATE_TAG)), ['01-investigate-r1-alpha', '02-investigate-r1-beta']);
  });

  it('the plugin prompt types /ambicode:investigate with the task slug, the bare prompt is the same question; neither says anything about running checks or headless', () => {
    assert.equal(body('cases'), `/ambicode:investigate --task iv-alpha Where is the limit enforced? ${CITE} ${FILES}`);
    assert.equal(body('bare'), `Where is the limit enforced? ${CITE} ${FILES}`);
    assert.equal(body('cases', '02-investigate-r1-beta'), `/ambicode:investigate --task iv-beta Where is the limit enforced? ${CITE}`);
    assert.doesNotMatch(body('cases'), /headless|Do not run/);
  });

  it('tools are read-only, the limits are the investigate ones, the tags name the skill', () => {
    const plugin = read(root('cases'), 'prompt.md');
    assert.match(plugin, /tags: \["investigate", "suite-investigate", "suite-investigate-raw", "trace"\]/);
    assert.match(plugin, /max_turns: 30\ntimeout_seconds: 900\nallowed_tools: \[Read, Glob, Grep, Bash, Skill\]/);
    assert.match(read(root('bare'), 'prompt.md'), /allowed_tools: \[Read, Glob, Grep, Bash\]/);
  });

  it('answer and no-edit graders read the same in both arms on the final message; ledger graders and route-done exist in the plugin arm only; the llm judge reads the final message in both', () => {
    const names = (arm) => readdirSync(path.join(root(arm), 'graders')).sort();
    assert.deepEqual(names('cases'), ['cites-a.md', 'no-decoy.md', 'no-edit.md', 'note-saved.md', 'route-done.md', 'verdict.md']);
    assert.deepEqual(names('bare'), ['cites-a.md', 'no-decoy.md', 'no-edit.md', 'verdict.md']);
    assert.match(read(root('cases'), 'graders/cites-a.md'), /type: regex\npattern: 'a\\.ts:\\d\+'\nmatch: contains\ntarget: last_message\nweight: 1/);
    assert.match(read(root('cases'), 'graders/no-decoy.md'), /match: not_contains\ntarget: last_message/);
    assert.equal(read(root('bare'), 'graders/cites-a.md'), read(root('cases'), 'graders/cites-a.md'));
    assert.match(read(root('cases'), 'graders/note-saved.md'), /target: \{ source: file, path: \.ambicode\/tasks\/iv-alpha\/ledger\.jsonl \}/);
    assert.match(read(root('cases'), 'graders/no-edit.md'), /type: tool_used\ntool: Edit\ninput_match: '\.'\nmin: 0\nmax: 0/);
    for (const arm of ['cases', 'bare']) assert.match(read(root(arm), 'graders/verdict.md'), /focus: last_message\nweight: 2/);
  });

  it('truth.json scores the files section (the citations when the question has no files list), carries no diff graders, and realTruth finds it under the new tag', () => {
    const truth = JSON.parse(read(root('cases'), 'truth.json'));
    assert.deepEqual([truth.source, truth.level, truth.relevant, truth.allowed, truth.diffGraders], ['files-section', 'file', ['src/a.ts'], ['src/b.ts'], undefined]);
    assert.equal(JSON.parse(read(root('cases', '02-investigate-r1-beta'), 'truth.json')).source, 'citations');
    assert.equal(realTruth('investigate-r1-alpha', evalsDir).source, 'files-section');
  });

  it('the scaffold archives the parent; the plugin arm starts from the frozen .ambicode and has its checks off, the bare arm has none', () => {
    const plugin = read(root('cases'), 'scaffold.sh');
    assert.match(plugin, new RegExp(`archive --format=tar ${sha('b')}`));
    assert.ok(plugin.includes(`cp -R '${path.join(dir, `${INVESTIGATE_TAG}-material`, spec.name, '.ambicode')}'/. .ambicode/\n`));
    assert.doesNotMatch(read(root('bare'), 'scaffold.sh'), /\.ambicode/);
  });
});

describe('a case that keeps a check: `checks` and `scaffoldExtra` in the case data', () => {
  const kept = { ...FIXTURE[1], name: 'task-real-keeps', slug: 'rl-keeps', checks: ['test'], scaffoldExtra: { afterArchive: ['# deps', "cp -R '/bench/r1/node_modules' node_modules"], beforeInit: ['# setup', "echo patched > setup.ts"] } };
  const plain = { ...FIXTURE[1], name: 'task-real-plain', slug: 'rl-plain' };
  const evalsDir = mkdtempSync(path.join(tmpdir(), 'real-keeps-'));
  writeReal({ evalsDir, sources, cases: [kept, plain], tag: SUITE_TAG });
  const dirOf = (name, arm) => path.join(evalsDir, arm, SUITE_TAG, `${String([kept, plain].flatMap(variantsOf).findIndex((v) => v.name === name) + 1).padStart(2, '0')}-${name}`);
  const body = (name, arm) => read(dirOf(name, arm), 'prompt.md').replace(/^---[\s\S]*?---\n\n/, '').trim();

  it('the plugin scaffold keeps the test check, runs the extra lines after the archive and before git init, in both arms for the extras', () => {
    for (const arm of ['cases', 'bare']) {
      const script = read(dirOf('task-real-keeps', arm), 'scaffold.sh');
      assert.ok(script.indexOf('archive --format=tar') < script.indexOf("cp -R '/bench/r1/node_modules' node_modules\n"), arm);
      assert.ok(script.indexOf("cp -R '/bench/r1/node_modules'") < script.indexOf('git init -q') && script.indexOf('echo patched > setup.ts') < script.indexOf('git init -q'), arm);
    }
    assert.match(read(dirOf('task-real-keeps', 'cases'), 'scaffold.sh'), /config-checks-off\.mjs'? --keep 'test' \.ambicode\/config\.yaml/);
  });

  it('the prompt of both arms has no no-runs sentence', () => {
    assert.equal(body('task-real-keeps', 'cases'), `/ambicode:task --task rl-keeps --headless ${FIXTURE[1].prompt}`);
    assert.equal(body('task-real-keeps', 'bare'), FIXTURE[1].prompt);
  });

  it('a case without them renders as before: every check off, no extra line, the sentence', () => {
    const script = read(dirOf('task-real-plain', 'cases'), 'scaffold.sh');
    assert.match(script, /config-checks-off\.mjs'? \.ambicode\/config\.yaml/);
    assert.doesNotMatch(script + read(dirOf('task-real-plain', 'bare'), 'scaffold.sh'), /--keep|node_modules|# deps/);
    assert.equal(body('task-real-plain', 'cases'), `/ambicode:task --task rl-plain --headless ${FIXTURE[1].prompt} ${NO_RUNS}`);
    assert.equal(body('task-real-plain', 'bare'), `${FIXTURE[1].prompt}\n\n${NO_RUNS}`);
  });
});
