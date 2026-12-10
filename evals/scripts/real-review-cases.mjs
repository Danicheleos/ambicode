// Review cases of real merge requests: the repository at the merge request's base commit, its change applied uncommitted on top, the
// reviewer asked to review it. The spec is data about a company repository and lives in the gitignored evals/local/real-cases.review.json:
//   { repo, repos: { <key>: { bench: <env var of the checkout> } },
//     mrs: [{ iid, repo: <key>, name: 'review-<repo>-<iid>', slug: 'rev-<repo>-<iid>', baseSha, patchSha, fine?: <one line of sound parts>,
//             truth: [{ id, path, lines: [from, to], what }] (may be empty: graded on no-false-claim and bookkeeping),
//             discussions: [raw data, ignored here] }] }
// Other keys (`minor`, state, frozenAt, ...) are ignored. `minor[]` (real but small points) gets no grader: a weight-0 judge would still flip
// run.mjs rescore's `passed` (`every(passed)`), and no case sets weight 0 today.
// `lines` is the 1-based range in `path` at patchSha. The material (change.patch, the frozen .ambicode) is evals/local/suite-review-material/<name>/.
//   <env var of the bench> node evals/scripts/real-review-cases.mjs [--cases <file>] [--evals <dir>]
// Writes evals/cases/suite-review/ and evals/bare/suite-review/, both gitignored. Both arms get the same scaffold, as review-cases.mjs
// explains: the lift is the route, not the material. The bench repositories are only read (git archive, git ls-tree).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILDERS } from './cases.mjs';
import { scaffold } from './downstream-cases.mjs';
import { FOUND, NO_FALSE, SINGLE_RUN } from './review-cases.mjs';

const EVALS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const REVIEW_TAG = 'suite-review';
export const LOCAL_FILE = path.join(EVALS, 'local', 'real-cases.review.json');
const MATERIAL = path.join(EVALS, 'local', 'suite-review-material');

// cases.mjs LIMITS.review (private there): the same values, so a real merge request runs under the cap of the synthetic review cases.
const LIMITS = { max_turns: 20, timeout_seconds: 900, allowed_tools: ['Read', 'Glob', 'Grep', 'Bash', 'Skill'] };
// review-cases.mjs reviewCases: the citation rule, the same words.
const CITE = 'Cite `path:line` for each claim.';
const REQUIRED = ['name', 'slug', 'repo', 'baseSha', 'patchSha', 'truth'];

const y = (value) => `'${String(value).replace(/'/g, "''")}'`;
const sq = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

/** The spec of the local file. A merge request without a name, slug, repo, shas or truth is an error that names what is missing: the truth is written by hand. */
export function loadReviewSpec(file = LOCAL_FILE) {
  if (!existsSync(file)) throw new Error(`${file} is absent`);
  const spec = JSON.parse(readFileSync(file, 'utf8'));
  const problems = [];
  if (spec.repos === undefined) problems.push('no repos');
  (spec.mrs ?? []).forEach((mr, at) => {
    const missing = REQUIRED.filter((key) => mr[key] === undefined || (key === 'truth' && !Array.isArray(mr.truth)));
    if (missing.length > 0) problems.push(`mrs[${at}] (iid ${mr.iid}): missing ${missing.join(', ')}`);
    else if (spec.repos !== undefined && spec.repos[mr.repo] === undefined) problems.push(`mrs[${at}] (iid ${mr.iid}): repo ${mr.repo} is not in repos`);
  });
  if ((spec.mrs ?? []).length === 0) problems.push('no mrs');
  if (problems.length > 0) throw new Error(`${file} is not ready: ${problems.join('; ')}`);
  return spec;
}

/** One case per merge request, in the shape of cases.mjs CASES. `filesOf(mr)` is the Map of the repository's paths at patchSha; a truth path missing from it throws (only the check: no grader reads the paths). */
export function realReviewCases(spec, filesOf) {
  const { ledger, tool, llm, shared, noEdits, DONE } = BUILDERS;
  return spec.mrs.map((mr) => {
    const files = filesOf(mr);
    const R = (file) => `.ambicode/reviews/${mr.slug}/${file}`;
    const report = R('1/report.txt');
    const records = mr.truth.map((item) => {
      if (!files.has(item.path)) throw new Error(`${mr.name}/${item.id}: ${item.path} is not in the repository at ${mr.patchSha}`);
      return { id: item.id, what: item.what, locations: [{ file: item.path, lines: item.lines }] };
    });
    const graders = [
      tool('reviewer-invoked', 'Agent', 'ambicode:reviewer'),
      ledger('review-recorded', '"kind":"review"[^\\n]*"stage":"recorded"', R('ledger.jsonl')),
      DONE(R('ledger.jsonl')),
      ledger('single-review-run', SINGLE_RUN, R('ledger.jsonl'), { match: 'not_contains' }),
      ...noEdits,
      ledger('finding-recorded', '"findings":[1-9]', R('ledger.jsonl')),
    ];
    for (const record of records) {
      graders.push(shared(llm(`found-${record.id}`, FOUND(record), { file: R('1/answer.json'), weight: 1 }), llm(`found-${record.id}`, FOUND(record, { json: false }), { weight: 1 })));
    }
    const noFalse = NO_FALSE(mr, records);
    graders.push(shared(llm('no-false-claim', noFalse, { file: report, weight: 1 }), llm('no-false-claim', noFalse, { weight: 1 })));
    return {
      name: mr.name,
      description: `Review of a real merge request (!${mr.iid}) applied uncommitted on its base commit.`,
      tags: ['review', REVIEW_TAG],
      version: 1,
      prompt: `/ambicode:review --task ${mr.slug} --headless --answer estimate=run ${CITE}`,
      bare: `Review the uncommitted change in this repository. ${CITE}`,
      graders,
      files: { 'review-truth.json': `${JSON.stringify(records, null, 2)}\n` },
    };
  });
}

const promptFile = (c, body) => [
  '---',
  `name: ${c.name}`,
  `description: ${y(c.description)}`,
  `tags: [${c.tags.map((tag) => `"${tag}"`).join(', ')}]`,
  'runs: 1',
  `max_turns: ${LIMITS.max_turns}`,
  `timeout_seconds: ${LIMITS.timeout_seconds}`,
  `allowed_tools: [${LIMITS.allowed_tools.join(', ')}]`,
  '---',
  '',
  body,
  '',
].join('\n');

/**
 * Rewrites both suite-review trees. `sources` is {<repo key>: {bench}}, `material` the directory holding <name>/ per case. The scaffold is
 * downstream-cases.mjs's at the base commit with the plugin arm's shape for both arms; the change is applied after its `bench` commit.
 */
export function writeSuiteReview({ evalsDir = EVALS, spec, filesOf, sources, material = MATERIAL }) {
  for (const tree of ['cases', 'bare']) rmSync(path.join(evalsDir, tree, REVIEW_TAG), { recursive: true, force: true });
  const cases = realReviewCases(spec, filesOf);
  return cases.map((c, order) => {
    const mr = spec.mrs[order];
    const own = path.join(material, c.name);
    const script = scaffold({ bench: sources[mr.repo].bench, head: mr.baseSha, material: own, policies: true, extra: { afterCommit: [`git apply ${sq(path.join(own, 'change.patch'))}`] } }, true);
    const root = `${String(order + 1).padStart(2, '0')}-${c.name}`;
    for (const [tree, body, graders] of [['cases', c.prompt, c.graders], ['bare', c.bare, c.graders.filter((g) => g.shared).map((g) => g.bare)]]) {
      const files = new Map([
        [`${root}/case.yaml`, `schema_version: "1.1"\nname: ${c.name}\ncontext:\n  scaffold_script: scaffold.sh\n`],
        [`${root}/scaffold.sh`, script],
        [`${root}/prompt.md`, promptFile(c, body)],
        ...graders.map((g) => [`${root}/graders/${g.name}.md`, g.text]),
        ...(tree === 'cases' ? Object.entries(c.files).map(([name, text]) => [`${root}/${name}`, text]) : []),
      ]);
      for (const [relative, text] of files) {
        const file = path.join(evalsDir, tree, REVIEW_TAG, relative);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, text, relative.endsWith('.sh') ? { mode: 0o755 } : undefined);
      }
    }
    return { name: c.name, truth: mr.truth.length, base: mr.baseSha };
  });
}

function main(argv, env) {
  let evals = EVALS;
  let file = LOCAL_FILE;
  for (let at = 0; at < argv.length; at += 1) {
    if (argv[at] === '--evals') evals = path.resolve(argv[++at]);
    else if (argv[at] === '--cases') file = path.resolve(argv[++at]);
    else throw new Error(`unknown argument ${argv[at]}`);
  }
  const spec = loadReviewSpec(file);
  const sources = {};
  for (const [key, names] of Object.entries(spec.repos)) {
    if (!env[names.bench]) throw new Error(`env ${names.bench} (the ${key} checkout) is required`);
    sources[key] = { bench: path.resolve(env[names.bench]) };
  }
  const filesOf = (mr) => new Map(execFileSync('git', ['-C', sources[mr.repo].bench, 'ls-tree', '-r', '--name-only', mr.patchSha], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).split('\n').filter(Boolean).map((one) => [one, true]));
  const rows = writeSuiteReview({ evalsDir: evals, spec, filesOf, sources, material: path.join(path.dirname(file), 'suite-review-material') });
  for (const row of rows) console.log(`${row.name}: ${row.truth} truth items, base ${row.base.slice(0, 8)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2), process.env); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
