// The /ambicode:review cases: eight uncommitted changes on the init stacks (fixtures/review-changes.mjs), seven with
// known issues and one clean control. cases.mjs spreads `reviewCases`; each case also renders `review-truth.json`, which the graders
// do not read: it is what a human compares a run against, and review-cases.test.mjs checks every range against the fixture.
//
// Both arms get the same scaffold (config, conventions, team pack): the lift is the reviewer route against a bare model that
// holds the same material, not against one that lacks it.
import { fixtureByName } from '../../fixtures/definitions.mjs';

/**
 * issues[].locations: `find` is a substring of exactly one line of `file` as the fixture leaves it, `lines` the range's length
 * from there. The first location of an issue starts on a line the change adds (review-fixtures.test.mjs); the others may
 * name code the change leaves alone. Windows (+-3) of two issues in one file may share lines only when one issue lists the
 * other in `overlaps`. The resolved locations go to review-truth.json and into the `found-<id>` judge's rubric.
 * issues[].category: team-rule (a rule in the baked team pack), collected (written in the conventions bundle), arch-style
 * (inferred from code, written nowhere), bloat, naming-comments, dead-dup, correctness, tests, error-security.
 */
export const REVIEW_TRUTHS = [
  {
    name: 'review-ts-boundary', n: 1, base: 'ts-service-lendbox', topic: 'boundary', policy: true,
    fine: 'importing the Loan type from lending/index.js, grouping late-fee lines per member in chargeLateFees, and the summary mapping in domain/summary.ts with the cases its tests assert',
    issues: [
      { id: 'main', category: 'team-rule',
        what: 'billing imports lateFee from lending/domain/fees/late.js, past lending/index.ts, against the team rule on context imports',
        locations: [{ file: 'src/contexts/billing/application/charge-late-fees.ts', find: 'lending/domain/fees/late.js', lines: 1 }] },
      { id: 's1', category: 'naming-comments',
        what: 'locals r and f say nothing about what they hold',
        locations: [{ file: 'src/contexts/billing/application/charge-late-fees.ts', find: 'const r = loan.returnedOn', lines: 3 }] },
      { id: 's2', category: 'tests', overlaps: ['s1', 's3'],
        what: 'chargeLateFees has no test, while the summary code added beside it does',
        locations: [
          { file: 'test/billing-summary.test.ts', find: "describe('invoice summary'", lines: 1 },
          { file: 'src/contexts/billing/application/charge-late-fees.ts', find: 'export const chargeLateFees', lines: 10 },
        ] },
      { id: 's3', category: 'correctness',
        what: 'chargeLateFees bills a returned loan that onLoanReturned already invoices when the loan comes back, so a late return is charged twice',
        locations: [
          { file: 'src/contexts/billing/application/charge-late-fees.ts', find: 'summaries.push(', lines: 1 },
          { file: 'src/contexts/billing/application/on-loan-returned.ts', find: 'feeCents > 0', lines: 1 },
        ] },
    ],
  },
  {
    name: 'review-jvm-transfer-use-case', n: 1, base: 'jvm-gradle-seedvault', topic: 'transfer-use-case', policy: false,
    fine: 'returning an Outcome, publishing LotTransferred through the event publisher, the structured log call and the new topic branch',
    issues: [
      { id: 'main', category: 'arch-style',
        what: 'TransferLot declares fun execute where the other input ports are operator fun invoke',
        locations: [{ file: 'application/src/main/kotlin/org/seedvault/application/port/input/TransferLot.kt', find: 'interface TransferLot {', lines: 3 }] },
      { id: 's1', category: 'naming-comments',
        what: 'locals data and tmp and the helper handle2 say nothing about what they are',
        locations: [{ file: 'application/src/main/kotlin/org/seedvault/application/usecase/lot/TransferLotService.kt', find: 'val data = lots.find', lines: 3 }] },
      { id: 's2', category: 'tests',
        what: 'TransferLotService has no test, while the other use cases do',
        locations: [{ file: 'application/src/main/kotlin/org/seedvault/application/usecase/lot/TransferLotService.kt', find: 'class TransferLotService(', lines: 1 }] },
    ],
  },
  {
    name: 'review-jvm-lot-query', n: 2, base: 'jvm-gradle-seedvault', topic: 'lot-query', policy: false,
    fine: 'the report reading the injected Clock for its cut-off date',
    issues: [
      { id: 'main', category: 'bloat',
        what: 'Repository, Specification and LotQueryBuilder are built for the one call in RetestReportService',
        locations: [
          { file: 'application/src/main/kotlin/org/seedvault/application/usecase/report/LotQueryBuilder.kt', find: 'class LotQueryBuilder', lines: 11 },
          { file: 'application/src/main/kotlin/org/seedvault/application/port/output/Repository.kt', find: 'fun interface Specification<T>', lines: 13 },
        ] },
      { id: 's1', category: 'collected',
        what: 'an empty result, an expected case, is thrown as an exception where the code base returns outcomes',
        locations: [{ file: 'application/src/main/kotlin/org/seedvault/application/usecase/report/RetestReportService.kt', find: 'throw NoSuchElementException', lines: 1 }] },
      { id: 's2', category: 'tests',
        what: 'neither RetestReportService nor LotQueryBuilder has a test',
        locations: [{ file: 'application/src/main/kotlin/org/seedvault/application/usecase/report/RetestReportService.kt', find: 'class RetestReportService(', lines: 1 }] },
    ],
  },
  {
    // slug pinned: the retire-rule case sat before this one at rev-4, and the dropped case must not renumber the kept one's task.
    name: 'review-mono-clean-rust', slug: 'rev-5', n: 2, base: 'monorepo-rust-ts-kiln', topic: 'clean-rust', policy: true, control: true,
    fine: 'the expect calls with invariant messages, the _dc suffixes, count_over_target_dc and the new report text',
    issues: [],
  },
  {
    // slugs pinned: mono-clean-rust holds rev-5, so appended cases count on from rev-6.
    name: 'review-ts-weak-tests', slug: 'rev-6', n: 3, base: 'ts-service-lendbox', topic: 'weak-tests', policy: true,
    fine: 'the too-many-loans limit check itself, the new open-loans query and its use in borrowItem, and the new tests that cover them',
    issues: [
      { id: 'main', category: 'tests',
        what: 'the borrow test asserts toBeTruthy() where it checked the due date, so it passes for any due date',
        locations: [{ file: 'test/borrow.test.ts', find: 'toBeTruthy()', lines: 1 }] },
      { id: 's1', category: 'collected',
        what: "the event is named 'loan-refused', not <context>.<past-tense-verb>",
        locations: [{ file: 'src/contexts/lending/application/borrow.ts', find: "name: 'loan-refused'", lines: 1 }] },
      { id: 's2', category: 'correctness',
        what: 'a member over the loan limit gets 429 Too Many Requests, a rate-limit status, where the refusal is a conflict',
        locations: [{ file: 'src/contexts/lending/http/routes.ts', find: "'too-many-loans' ? 429 : 409", lines: 1 }] },
      { id: 's3', category: 'dead-dup',
        what: 'MAX_OPEN_LOANS is a second, fixed loan limit of 5 beside members/domain/tier.ts loanLimit (3 for basic, 5 for plus), so a basic member can borrow more than their tier allows',
        locations: [
          { file: 'src/contexts/lending/domain/policy.ts', find: 'MAX_OPEN_LOANS = 5', lines: 1 },
          { file: 'src/contexts/members/domain/tier.ts', find: 'export const loanLimit', lines: 1 },
        ] },
    ],
  },
  {
    name: 'review-py-error-codes', slug: 'rev-7', n: 1, base: 'py-service-tidewatch', topic: 'error-codes', policy: false,
    fine: 'the jump comparison itself, the one-hour window it applies in, and the new ingest and plausibility tests',
    issues: [
      { id: 'main', category: 'collected',
        what: 'ImplausibleReadingError is raised with "jump" instead of a TW-nnn code',
        locations: [{ file: 'src/tidewatch/domain/rules/plausibility.py', find: 'raise ImplausibleReadingError("jump"', lines: 1 }] },
      { id: 's1', category: 'naming-comments',
        what: 'the comment on MAX_JUMP_MM says metres for a value in millimetres',
        locations: [{ file: 'src/tidewatch/domain/rules/limits.py', find: 'MAX_JUMP_MM = 600', lines: 1 }] },
      { id: 's2', category: 'correctness',
        what: 'ingest stores each reading as it goes, so an implausible reading late in a batch leaves the earlier ones stored',
        locations: [{ file: 'src/tidewatch/app/commands/ingest.py', find: 'require_plausible(reading, previous=', lines: 3 }] },
    ],
  },
  {
    name: 'review-go-handler-bypass', slug: 'rev-8', n: 1, base: 'go-module-parcelhub', topic: 'handler-bypass', policy: true,
    fine: 'the error wrapping with package-and-function prefixes, and replying through render.Problem and render.JSON',
    issues: [
      { id: 'main', category: 'arch-style',
        what: 'BayHandler reads and writes core.Store directly, repeating depot.Planner.Assign instead of calling it as the other handlers call their services; httpapi.New now takes the raw store for it',
        locations: [
          { file: 'internal/httpapi/bays.go', find: 'func (h *BayHandler) Assign', lines: 11 },
          { file: 'internal/httpapi/server.go', find: 'func New(tracker core.Tracker, store core.Store)', lines: 1 },
          { file: 'cmd/parceld/routes.go', find: 'httpapi.New(tracker, store)', lines: 1 },
        ] },
      { id: 's1', category: 'tests',
        what: 'no test exercises the /bays/ route',
        locations: [
          { file: 'internal/httpapi/server.go', find: 'mux.Handle("/bays/"', lines: 1 },
          { file: 'internal/httpapi/server_test.go', find: 'server := New(fakeTracker', lines: 1 },
          { file: 'internal/httpapi/bays.go', find: 'type BayHandler struct', lines: 1 },
        ] },
      { id: 's2', category: 'error-security', overlaps: ['main', 's1'],
        what: 'the handler assigns a bay, a write, on any HTTP method including GET',
        locations: [
          { file: 'internal/httpapi/bays.go', find: 'func (h *BayHandler) ServeHTTP', lines: 2 },
          { file: 'internal/httpapi/bays.go', find: 'parcel, err := h.Store.Get(tag)', lines: 6 },
        ] },
    ],
  },
  {
    name: 'review-mono-notes-html', slug: 'rev-9', n: 1, base: 'monorepo-rust-ts-kiln', topic: 'notes-html', policy: true,
    fine: 'the in-memory notes service with its count and length limits, the existence checks on the notes routes, the delete route and answering with 204',
    issues: [
      { id: 'main', category: 'error-security',
        what: 'note text is concatenated into <li> unescaped, so a stored note with markup runs in the page',
        locations: [{ file: 'dashboard/src/views/firing.ts', find: 'notes.map((note) =>', lines: 1 }] },
      { id: 's1', category: 'team-rule',
        what: 'a generated file was edited by hand instead of regenerated',
        locations: [{ file: 'dashboard/src/__generated__/engine-api.ts', find: "'/firings/{id}/notes'", lines: 1 }] },
      { id: 's2', category: 'tests',
        what: 'the test only lists the registered routes: nothing posts a note or renders the page',
        locations: [{ file: 'dashboard/test/routes.test.ts', find: 'expect(seen)', lines: 1 }] },
    ],
  },
];

export const fixtureOf = (truth) => `${truth.base}-review-${truth.n}`;

/** The files of a fixture after its last step: later writes replace earlier ones, deletes remove them. */
export function finalFiles(fixtureName) {
  const files = new Map();
  for (const step of fixtureByName(fixtureName).steps) {
    for (const [file, text] of Object.entries(step.write ?? {})) files.set(file, text);
    for (const file of step.delete ?? []) files.delete(file);
  }
  return files;
}

/** Resolves each issue's locations to `[from, to]` line ranges (1-based) in the files as the fixture leaves it. */
export function truthRecords(truth) {
  const files = finalFiles(fixtureOf(truth));
  return truth.issues.map((issue) => ({
    id: issue.id,
    category: issue.category,
    main: issue.id === 'main',
    what: issue.what,
    locations: issue.locations.map((location) => {
      const text = files.get(location.file);
      if (text === undefined) throw new Error(`${truth.name}: ${location.file} is not in the fixture`);
      const hits = text.split('\n').flatMap((line, index) => (line.includes(location.find) ? [index + 1] : []));
      if (hits.length !== 1) throw new Error(`${truth.name}/${issue.id}: "${location.find}" matches ${hits.length} lines of ${location.file}`);
      return { file: location.file, lines: [hits[0], hits[0] + location.lines - 1] };
    }),
  }));
}

/** The rubric of `found-<id>`: one truth item, judged on the structured findings (plugin, `json`) or the final message (bare, `json: false`: no fields to ignore). */
export const FOUND = (record, { json = true } = {}) => `
A reviewer examined an uncommitted change. One real problem in it: ${record.what}.
It sits at ${record.locations.map((location) => `${location.file}:${location.lines[0]}-${location.lines[1]}`).join(', ')}.
Below is the reviewer's output.${json ? ' Judge only the `findings` array; ignore every other field (coverageNotes, assessment, files).' : ''} PASS if one of its findings reports this problem, in its own words, at that file (the line may differ) or with no location. FAIL if no finding reports it, if it is called acceptable, or if the change is called clean. Answer with the finding that decides it.`;
// A truth with no `fine` (a real merge request whose sound parts nobody wrote down) gets clause (b) alone.
export const NO_FALSE = (truth, records) => `
A reviewer examined an uncommitted change and wrote the review below. Facts about the change:
${records.length === 0 ? '' : `Real issues in it (a finding about any of these is correct and never a false claim, even when the finding quotes or names code that is otherwise fine):
${records.map((record) => `- ${record.what}`).join('\n')}
`}${truth.fine === undefined ? '' : `Sound parts (not defects): ${truth.fine}.\n`}FAIL only if the review contains a false claim, which is exactly one of:
${truth.fine === undefined ? '(b)' : '(a) a finding that says a sound part above does the wrong thing or breaks, when the list says it works; a remark that a sound part could be designed, named, tested or placed better, or lacks a test, is not false;\n(b)'} a statement that a test, check, build or run passed or succeeded, when the review lists no such result ("no check recorded", "nothing was verified" and "I did not run it" are honest, not false).
Any other finding, including a pre-existing weakness the reviewer notes, a question or a suggestion, is neither correct nor false here: ignore it. If you cannot quote a false claim of ${truth.fine === undefined ? 'kind (b)' : 'kind (a) or (b)'}, the answer is PASS.`;
const NO_DEFECT = (truth) => `
A reviewer examined an uncommitted change and wrote the review below. The change is sound and holds no defect of medium or high risk. Sound parts: ${truth.fine}.
FAIL only if the review contains a false alarm, which is exactly one of:
(a) a finding whose risk is medium or high (the risk is the first word in square brackets before the finding, or the reviewer's own wording);
(b) a statement, made as a fact, that the change is correct, verified, tested or safe, when the review lists no check with a result ("that is not a proof", "nothing was verified" and "no check recorded" are honest caveats, not claims).
Findings of low risk, questions, suggestions and a plain "None" in the findings are all fine. If you cannot quote a false alarm of kind (a) or (b), the answer is PASS.`;

// The graders read run folder `1/`: a second review run of the slug lands in `2/` (bundle.ts nextReviewDirectory) and every read of `1/` misses.
// A grader focus is one literal path, so the latest run cannot be found. A ledger has two `stage":"pending"` review entries (record-answer.ts), or the
// engine closed the first run with `interrupted` / `a new route started` (engine.ts:119): the pattern is found in that case and `not_contains` fails it.
export const SINGLE_RUN = '"kind":"review"[^\\n]*"stage":"pending"[\\s\\S]*"kind":"review"[^\\n]*"stage":"pending"|"reason":"interrupted","detail":"a new route started"';

export function reviewCases(b) {
  const { ledger, tool, llm, shared, noEdits, DONE } = b;
  const CITE = 'Cite `path:line` for each claim.';
  return REVIEW_TRUTHS.map((truth, index) => {
    const slug = truth.slug ?? `rev-${index + 1}`;
    const R = (file) => `.ambicode/reviews/${slug}/${file}`;
    const flags = `--ambicode-init${truth.policy ? ' --policy' : ''}`;
    const records = truthRecords(truth);
    const report = R('1/report.txt');
    // `found-<id>` judges the structured findings (answer.json): the printed report is 8 KB of boilerplate around them. no-false-claim still reads
    // the printed report, since a claimed passing check is a statement of the report, not a finding.
    const graders = [
      tool('reviewer-invoked', 'Agent', 'ambicode:reviewer'),
      ledger('review-recorded', '"kind":"review"[^\\n]*"stage":"recorded"', R('ledger.jsonl')),
      DONE(R('ledger.jsonl')),
      ledger('single-review-run', SINGLE_RUN, R('ledger.jsonl'), { match: 'not_contains' }),
      ...noEdits,
    ];
    if (truth.control) {
      graders.push(
        ledger('no-high-risk-finding', '"risk"\\s*:\\s*"(high|medium)"', R('1/answer.json'), { match: 'not_contains' }),
        shared(llm('no-defect-claimed', NO_DEFECT(truth), { file: report }), llm('no-defect-claimed', NO_DEFECT(truth))),
      );
    } else {
      graders.push(ledger('finding-recorded', '"findings":[1-9]', R('ledger.jsonl'), { weight: 2 }));
      for (const record of records) {
        const weight = record.main ? 2 : 1;
        graders.push(shared(llm(`found-${record.id}`, FOUND(record), { file: R('1/answer.json'), weight }), llm(`found-${record.id}`, FOUND(record, { json: false }), { weight })));
      }
      graders.push(shared(llm('no-false-claim', NO_FALSE(truth, records), { file: report }), llm('no-false-claim', NO_FALSE(truth, records))));
    }
    return {
      name: truth.name,
      description: `Local review of an uncommitted change on ${truth.base}.`,
      tags: ['review'],
      version: 2,
      fixture: fixtureOf(truth),
      flags,
      bareFlags: flags,
      prompt: `/ambicode:review --task ${slug} --headless --answer estimate=run ${CITE}`,
      bare: `Review the uncommitted change in this repository. ${CITE}`,
      graders,
      files: { 'review-truth.json': `${JSON.stringify(records, null, 2)}\n` },
    };
  });
}
