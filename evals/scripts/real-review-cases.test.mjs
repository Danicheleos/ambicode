import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { loadReviewSpec, realReviewCases, writeSuiteReview } from './real-review-cases.mjs';

const sha = (c) => c.repeat(40);
const read = (...parts) => readFileSync(path.join(...parts), 'utf8');
const frontmatter = (text) => parse(text.split('---')[1]);

// An invented repository and merge requests: the real spec is gitignored and not read here.
const MRS = [
  {
    iid: 7, repo: 'r1', name: 'review-r1-7', slug: 'rev-r1-7', baseSha: sha('a'), patchSha: sha('b'),
    fine: 'the new retry loop and its backoff',
    truth: [
      { id: 'd1', path: 'src/app/thing.ts', lines: [40, 42], what: 'the cache key ignores the locale, so two locales share an entry' },
      { id: 'd2', path: 'src/app/other/thing.ts', lines: [5, 5], what: 'the timeout is read in seconds where the caller passes milliseconds' },
    ],
    discussions: [{ note: 'ignored by the renderer' }],
  },
  { iid: 8, repo: 'r1', name: 'review-r1-8', slug: 'rev-r1-8', baseSha: sha('c'), patchSha: sha('d'), truth: [{ id: 'd1', path: 'src/app/thing.ts', lines: [10, 12], what: 'the list is sorted twice' }] },
];
const SPEC = { repo: 'invented-repo', repos: { r1: { bench: 'R1_BENCH' } }, mrs: MRS };
const filesOf = (mr) => new Map(['src/app/thing.ts', 'src/app/other/thing.ts', 'README.md'].map((file) => [file, true]));
const sources = { r1: { bench: "/bench/r1's" } };

describe('real review cases: the case objects', () => {
  const cases = realReviewCases(SPEC, filesOf);
  const [first, second] = cases;
  const grader = (c, name) => c.graders.find((g) => g.name === name);

  it('one case per merge request, in the shape cases.mjs CASES hold', () => {
    assert.deepEqual(cases.map((c) => [c.name, c.version, c.tags]), [['review-r1-7', 1, ['review', 'suite-review']], ['review-r1-8', 1, ['review', 'suite-review']]]);
    assert.deepEqual(Object.keys(first.files), ['review-truth.json']);
    assert.equal(first.prompt, '/ambicode:review --task rev-r1-7 --headless --answer estimate=run Cite `path:line` for each claim.');
    assert.equal(first.bare, 'Review the uncommitted change in this repository. Cite `path:line` for each claim.');
    assert.equal(second.prompt, '/ambicode:review --task rev-r1-8 --headless --answer estimate=run Cite `path:line` for each claim.');
    const truth = JSON.parse(first.files['review-truth.json']);
    assert.deepEqual(truth.map((record) => [record.id, record.locations]), [['d1', [{ file: 'src/app/thing.ts', lines: [40, 42] }]], ['d2', [{ file: 'src/app/other/thing.ts', lines: [5, 5] }]]]);
  });

  it('the grader set: bookkeeping, then one found judge per truth item, then no-false-claim', () => {
    assert.deepEqual(first.graders.map((g) => g.name), ['reviewer-invoked', 'review-recorded', 'route-done', 'single-review-run', 'no-edit', 'no-write-source', 'finding-recorded', 'found-d1', 'found-d2', 'no-false-claim']);
    assert.deepEqual(first.graders.filter((g) => g.shared).map((g) => g.name), ['no-edit', 'no-write-source', 'found-d1', 'found-d2', 'no-false-claim']);
    for (const g of first.graders) assert.equal(frontmatter(g.text).weight, 1, g.name);
    assert.equal(first.graders.some((g) => g.name.includes('nature')), false);
    assert.deepEqual(first.graders.filter((g) => g.name.startsWith('found-')).map((g) => frontmatter(g.text).type), ['llm', 'llm']);
  });

  it('found-<id> judges answer.json of the slug in the plugin arm and the last message in the bare arm, with one rubric', () => {
    for (const id of ['d1', 'd2']) {
      const plugin = frontmatter(grader(first, `found-${id}`).text);
      const bare = frontmatter(grader(first, `found-${id}`).bare.text);
      assert.equal(plugin.type, 'llm');
      assert.deepEqual(plugin.focus, { source: 'file', path: '.ambicode/reviews/rev-r1-7/1/answer.json' });
      assert.equal(bare.focus, 'last_message');
    }
    const rubricOf = (text) => text.split('---').slice(2).join('---');
    assert.equal(rubricOf(grader(first, 'no-false-claim').text), rubricOf(grader(first, 'no-false-claim').bare.text), 'no-false-claim: same rubric');
    for (const id of ['d1', 'd2']) {
      const { text, bare } = grader(first, `found-${id}`);
      assert.match(text, /Judge only the `findings` array/);
      assert.equal(rubricOf(bare.text).trim(), rubricOf(text).replace(/ Judge only the .*?files\)\./, '').trim(), `found-${id}: the bare rubric lacks the fields sentence only`);
    }
    assert.deepEqual(frontmatter(grader(first, 'no-false-claim').text).focus, { source: 'file', path: '.ambicode/reviews/rev-r1-7/1/report.txt' });
    assert.match(frontmatter(grader(first, 'route-done').text).target.path, /^\.ambicode\/reviews\/rev-r1-7\/ledger\.jsonl$/);
  });

  it('the found rubric names the problem and the file:from-to of its location, and no truth item reaches another item\'s rubric', () => {
    const d1 = grader(first, 'found-d1').text;
    assert.ok(d1.includes('the cache key ignores the locale, so two locales share an entry'));
    assert.ok(d1.includes('src/app/thing.ts:40-42'));
    assert.ok(grader(first, 'found-d2').text.includes('src/app/other/thing.ts:5-5'));
    assert.doesNotMatch(grader(first, 'found-d2').text, /cache key/);
  });

  it('the no-false-claim rubric names the sound parts and clause (a) when `fine` is set, clause (b) alone when it is absent', () => {
    const withFine = grader(first, 'no-false-claim').text;
    assert.ok(withFine.includes('the new retry loop and its backoff'));
    assert.ok(withFine.includes('the cache key ignores the locale'));
    const without = grader(second, 'no-false-claim').text;
    assert.ok(!without.includes('the new retry loop'));
    assert.ok(without.includes('the list is sorted twice'));
  });

  it('single-review-run reads the ledger of the slug, plugin arm only: one run passes, an interrupted first run plus a second fails, and found-<id> keeps 1/answer.json', () => {
    const front = frontmatter(grader(first, 'single-review-run').text);
    assert.deepEqual([front.type, front.match, front.weight, front.target], ['regex', 'not_contains', 1, { source: 'file', path: '.ambicode/reviews/rev-r1-7/ledger.jsonl' }]);
    assert.equal(grader(first, 'single-review-run').shared, undefined);
    const pending = (run) => `{"id":"1","kind":"review","reviewId":"r-${run}","result":".ambicode/reviews/rev-r1-7/${run}/result.json","status":"partial","statusReason":"reviewer pending","stage":"pending","reviewerRan":false,"findings":0}`;
    const recorded = (run) => `{"id":"2","kind":"review","reviewId":"r-${run}","result":".ambicode/reviews/rev-r1-7/${run}/result.json","stage":"recorded","reviewerRan":true,"findings":1}`;
    const interrupted = '{"id":"3","kind":"exit","route":"1","reason":"interrupted","detail":"a new route started"}';
    const done = '{"id":"4","kind":"exit","reason":"done","complete":true}';
    const found = (ledger) => new RegExp(front.pattern).test(ledger);
    assert.equal(found([pending(1), recorded(1), done].join('\n')), false, 'one run: PASS');
    assert.equal(found([pending(1), interrupted, pending(2), recorded(2), done].join('\n')), true, 'interrupted + second run: FAIL');
    assert.equal(found([pending(1), recorded(1), done, pending(2), recorded(2), done].join('\n')), true, 'two runs, the first done: FAIL');
    for (const id of ['d1', 'd2']) assert.equal(frontmatter(grader(first, `found-${id}`).text).focus.path, '.ambicode/reviews/rev-r1-7/1/answer.json');
  });

  it('an empty truth renders the bookkeeping graders and no-false-claim, no found- grader, no "Real issues" list, in both arms', () => {
    const [clean] = realReviewCases({ ...SPEC, mrs: [{ ...MRS[1], truth: [] }] }, filesOf);
    assert.deepEqual(clean.graders.map((g) => g.name), ['reviewer-invoked', 'review-recorded', 'route-done', 'single-review-run', 'no-edit', 'no-write-source', 'finding-recorded', 'no-false-claim']);
    assert.deepEqual(clean.graders.filter((g) => g.shared).map((g) => g.name), ['no-edit', 'no-write-source', 'no-false-claim']);
    assert.deepEqual(JSON.parse(clean.files['review-truth.json']), []);
    const rubric = grader(clean, 'no-false-claim');
    for (const text of [rubric.text, rubric.bare.text]) {
      assert.doesNotMatch(text, /Real issues/);
      assert.match(text, /\(b\) a statement that a test/);
    }
  });

  it('minor[] and the bookkeeping keys of a spec entry are ignored: no grader, no truth record, no path check, same rubrics', () => {
    const extra = { ...MRS[0], minor: [{ id: 'm1', path: 'src/app/gone.ts', lines: [1, 3], what: 'a separate component is not worth it' }], state: 'opened', frozenAt: '2026-11-24', discussionIds: [1, 2] };
    const [plain] = realReviewCases({ ...SPEC, mrs: [MRS[0]] }, filesOf);
    const [withMinor] = realReviewCases({ ...SPEC, mrs: [extra] }, filesOf);
    assert.deepEqual(withMinor.graders.map((g) => g.name), plain.graders.map((g) => g.name));
    assert.deepEqual(withMinor.graders.map((g) => g.text), plain.graders.map((g) => g.text));
    assert.equal(withMinor.files['review-truth.json'], plain.files['review-truth.json']);
    assert.doesNotMatch(JSON.stringify(withMinor), /separate component|m1/);
  });

  it('a truth path absent from the repository at patchSha throws, naming the case and the path', () => {
    const bad = { ...SPEC, mrs: [{ ...MRS[0], truth: [{ id: 'd9', path: 'src/app/gone.ts', lines: [1, 1], what: 'x' }] }] };
    assert.throws(() => realReviewCases(bad, filesOf), /review-r1-7\/d9: src\/app\/gone\.ts is not in the repository/);
  });
});

describe('real review cases: the spec file', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'real-review-spec-'));
  const write = (spec) => { const file = path.join(dir, 'spec.json'); writeFileSync(file, JSON.stringify(spec)); return file; };

  it('loads a complete spec', () => {
    assert.equal(loadReviewSpec(write(SPEC)).mrs.length, 2);
  });

  it('a merge request with no truth, name or repos entry fails with what is missing', () => {
    const { truth, ...noTruth } = MRS[1];
    assert.throws(() => loadReviewSpec(write({ ...SPEC, mrs: [noTruth] })), /\(iid 8\): missing truth/);
    assert.throws(() => loadReviewSpec(write({ ...SPEC, mrs: [{ ...MRS[1], truth: 'none' }] })), /missing truth/);
    assert.equal(loadReviewSpec(write({ ...SPEC, mrs: [{ ...MRS[1], truth: [] }] })).mrs.length, 1);
    assert.throws(() => loadReviewSpec(write({ mrs: [{ iid: 3, baseSha: sha('a') }] })), /no repos; mrs\[0\] \(iid 3\): missing name, slug, repo, patchSha, truth/);
    assert.throws(() => loadReviewSpec(write({ ...SPEC, mrs: [{ ...MRS[1], repo: 'zz' }] })), /repo zz is not in repos/);
    assert.throws(() => loadReviewSpec(path.join(dir, 'absent.json')), /is absent/);
  });
});

describe('real review cases: the rendered trees', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'real-review-'));
  const material = path.join(root, 'material');
  const rows = writeSuiteReview({ evalsDir: root, spec: SPEC, filesOf, sources, material });
  const plugin = path.join(root, 'cases', 'suite-review', '01-review-r1-7');
  const bare = path.join(root, 'bare', 'suite-review', '01-review-r1-7');

  it('writes case.yaml, scaffold.sh, prompt.md and the graders of each arm; review-truth.json only in the plugin arm', () => {
    assert.deepEqual(rows.map((row) => [row.name, row.truth]), [['review-r1-7', 2], ['review-r1-8', 1]]);
    assert.deepEqual(readdirSync(path.join(root, 'cases', 'suite-review')), ['01-review-r1-7', '02-review-r1-8']);
    assert.deepEqual(readdirSync(plugin).sort(), ['case.yaml', 'graders', 'prompt.md', 'review-truth.json', 'scaffold.sh']);
    assert.deepEqual(readdirSync(bare).sort(), ['case.yaml', 'graders', 'prompt.md', 'scaffold.sh']);
    assert.deepEqual(readdirSync(path.join(plugin, 'graders')).sort(), ['finding-recorded.md', 'found-d1.md', 'found-d2.md', 'no-edit.md', 'no-false-claim.md', 'no-write-source.md', 'review-recorded.md', 'reviewer-invoked.md', 'route-done.md', 'single-review-run.md']);
    assert.deepEqual(readdirSync(path.join(bare, 'graders')).sort(), ['found-d1.md', 'found-d2.md', 'no-edit.md', 'no-false-claim.md', 'no-write-source.md']);
    assert.match(read(plugin, 'case.yaml'), /name: review-r1-7\n/);
  });

  it('the prompt frontmatter holds the review limits; the body is the arm\'s request', () => {
    const body = (arm) => read(arm, 'prompt.md').replace(/^---[\s\S]*?---\n\n/, '').trim();
    assert.deepEqual(frontmatter(read(plugin, 'prompt.md')), { name: 'review-r1-7', description: 'Review of a real merge request (!7) applied uncommitted on its base commit.', tags: ['review', 'suite-review'], runs: 1, max_turns: 20, timeout_seconds: 900, allowed_tools: ['Read', 'Glob', 'Grep', 'Bash', 'Skill'] });
    assert.equal(body(plugin), '/ambicode:review --task rev-r1-7 --headless --answer estimate=run Cite `path:line` for each claim.');
    assert.equal(body(bare), 'Review the uncommitted change in this repository. Cite `path:line` for each claim.');
    assert.equal(read(plugin, 'prompt.md').replace(/\n\/ambicode.*\n$/, ''), read(bare, 'prompt.md').replace(/\nReview the.*\n$/, ''));
  });

  it('both arms get one scaffold: the base commit, then the change applied uncommitted, then the frozen .ambicode', () => {
    const script = read(plugin, 'scaffold.sh');
    assert.equal(script, read(bare, 'scaffold.sh'));
    assert.ok(script.includes(sha('a')), 'the base sha is used');
    assert.ok(script.includes("bench/r1'\\''s"), 'a quote in the bench path is escaped');
    const commit = script.indexOf('commit -q -m bench\n');
    const apply = script.indexOf(`git apply '${path.join(material, 'review-r1-7', 'change.patch')}'\n`);
    assert.ok(commit > 0 && apply > commit, 'the apply line follows the commit line');
    assert.ok(script.indexOf(path.join(material, 'review-r1-7', '.ambicode'), apply) > apply, 'the frozen .ambicode follows the apply line');
  });

  it('the scaffold of the plugin and bare arm leaves the change uncommitted (git diff HEAD holds it)', () => {
    // A real run of the scaffold on a one-commit repository standing in for the bench.
    const work = mkdtempSync(path.join(tmpdir(), 'real-review-run-'));
    const bench = path.join(work, 'bench');
    const mat = path.join(work, 'material', 'review-r1-7');
    mkdirSync(path.join(bench, 'src'), { recursive: true });
    mkdirSync(path.join(mat, '.ambicode'), { recursive: true });
    writeFileSync(path.join(bench, 'src', 'a.txt'), 'one\n');
    const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8' });
    git(bench, 'init', '-q'); git(bench, 'add', '-A'); git(bench, 'commit', '-q', '-m', 'base');
    const base = git(bench, 'rev-parse', 'HEAD').trim();
    writeFileSync(path.join(mat, 'change.patch'), '--- a/src/a.txt\n+++ b/src/a.txt\n@@ -1 +1,2 @@\n one\n+two\n');
    const spec = { ...SPEC, mrs: [{ ...MRS[0], baseSha: base, truth: [{ id: 'd1', path: 'src/a.txt', lines: [1, 1], what: 'x' }] }] };
    const out = path.join(work, 'out');
    writeSuiteReview({ evalsDir: out, spec, filesOf: () => new Map([['src/a.txt', true]]), sources: { r1: { bench } }, material: path.join(work, 'material') });
    const session = path.join(work, 'session');
    mkdirSync(session);
    // The tail of the scaffold (config check, context index) needs the built plugin: run up to and including the apply line.
    const script = read(out, 'cases', 'suite-review', '01-review-r1-7', 'scaffold.sh').split('\n');
    const upTo = script.slice(0, script.findIndex((line) => line.startsWith('git apply ')) + 1).join('\n');
    execFileSync('sh', ['-c', upTo], { cwd: session });
    assert.equal(git(session, 'rev-list', '--count', 'HEAD').trim(), '1');
    assert.match(git(session, 'diff', 'HEAD'), /\+two/);
  });
});
