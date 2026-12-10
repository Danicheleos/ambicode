import path from 'node:path';
import { openWorkspace } from '#modules/config/workspace';
import { baselineIn, captureBaseline, touchedSet } from '#modules/checks/workspace/baseline';
import { evaluateReview } from '#modules/checks/review-evaluation';
import { ReviewResult } from '#types/modules/review';
import { latestReview } from '#modules/review/answer/captured';
import { removedTestCases, snapshotTree } from '#modules/review/snapshot/target';
import { baselineTree } from '#modules/review/bundle/bundle';
import { AmbicodeError, messageOf } from '#util/errors';
import { openRepository } from '#platform/git/open';
import { chainEntries, failed } from '../common.ts';
import { planStatusOf } from '#modules/evidence/notes';
import { doneIterations } from '#modules/evidence/task/iterations';
import { reviewState } from '#modules/evidence/report/report';
import { briefOf, readPlan } from '../brief.ts';
import { runnableChecks, outputPointer, redRuns, didNotStart } from '#modules/checks/run/check-command';
import { runFormat } from '#modules/checks/run/format';
import { runApprovedChecks } from '#modules/checks/run/approved';
import { runScopeChecks } from '#modules/checks/run/scope';
import { latestBound } from '#modules/evidence/ledger-chain';
import { GATE as CHECK_GATE, type BaselineEntryFields } from '#types/modules/checks';
import type { LedgerEntry } from '#types/modules/evidence';
import type { Handler, HandlerInput, HandlerResult } from '#types/harness';

const PLAN_UNACCEPTED_GATE = 'plan-unaccepted';

const stepEntries = (chain: readonly LedgerEntry[]): LedgerEntry[] => chain.filter((entry) => entry.kind === 'step' && entry['step'] === 'scope-checks' && (entry['status'] === 'completed' || entry['status'] === 'failed'));

/** The latest green-phase run of each key that exited non-zero: what the end checks left red, with the path of its whole output. A run that never started is no red: runCheckOnly records it as a gap. */
const redKeys = (chain: readonly LedgerEntry[]): Map<string, string> => {
  const last = new Map<string, LedgerEntry>();
  for (const entry of chain) if (entry.kind === 'check' && entry['phase'] === 'green') last.set(String(entry['key']), entry);
  return new Map([...last].filter(([, entry]) => entry['exit'] !== 0 && !didNotStart(Number(entry['exit']))).map(([key, entry]) => [key, outputPointer(entry)]));
};

/** The keys the last failed end run sent to the implementer: the fix may leave them green by its own file run, but the scope run is what must pass. */
const sentBack = (chain: readonly LedgerEntry[]): Set<string> => {
  const revise = chain.findLast((entry) => entry.kind === 'revise' && entry['from'] === 'fix' && (entry['args'] as Record<string, string[]> | undefined)?.['Failing checks'] !== undefined);
  const lines = (revise?.['args'] as Record<string, string[]> | undefined)?.['Failing checks'] ?? [];
  return new Set(lines.map((line) => /^(\S+) exited non-zero:/.exec(line)?.[1]).filter((key): key is string => key !== undefined));
};

const redFailure = (red: ReadonlyMap<string, string>): HandlerResult => ({
  state: 'failed',
  code: 'checks-red',
  message: `${red.size} end check(s) red: ${[...red.keys()].join(', ')}.`,
  recoverable: true,
  revise: { args: { 'Failing checks': [...red].map(([key, pointer]) => `${key} exited non-zero: ${pointer}`) } },
});

/** The baseline of the task route before this one, when it was cut short: its work is still in the tree and must stay in this route's review, not become "already changed". */
async function carriedBaseline(input: HandlerInput): Promise<(BaselineEntryFields & { tree?: string }) | null> {
  const read = await input.ledger.read();
  if (read.state !== 'ok') return null;
  const heads = read.entries.filter((entry) => entry.kind === 'route' && entry['skill'] === 'task');
  const before = heads[heads.findIndex((entry) => entry.id === input.view.routeId) - 1];
  if (before === undefined) return null;
  const exit = read.entries.findLast((entry) => entry.kind === 'exit' && entry['route'] === before.id);
  if (exit?.['reason'] !== 'interrupted' && exit?.['reason'] !== 'blocked') return null;
  const baseline = read.entries.findLast((entry) => entry.kind === 'baseline' && entry['route'] === before.id);
  return baseline === undefined ? null : { head: baseline['head'] as string | null, dirty: baseline['dirty'] as BaselineEntryFields['dirty'], tree: typeof baseline['tree'] === 'string' ? baseline['tree'] : undefined };
}

/** The result a ran review names; a review with no result file to name has none (null), but a named file that cannot be read, parsed or shape-checked throws review-unreadable: that is a failed review, never a clean one. */
async function readResult(input: HandlerInput, review: LedgerEntry): Promise<ReviewResult | null> {
  if (typeof review['result'] !== 'string' || review['reviewerRan'] === false) return null;
  const unreadable = (why: string, cause?: unknown): AmbicodeError => new AmbicodeError('review-unreadable', `The review result ${String(review['result'])} ${why}`, { cause });
  let parsed: ReturnType<typeof ReviewResult.safeParse>;
  try {
    parsed = ReviewResult.safeParse(JSON.parse(await input.runtime.fs.readText(path.join(input.dir.repositoryRoot, review['result']))));
  } catch (cause) {
    throw unreadable(`cannot be read: ${messageOf(cause)}`, cause);
  }
  if (!parsed.success) throw unreadable(`is not a review result: ${parsed.error.issues[0]?.message ?? ''}`);
  return parsed.data;
}

/** Every project's runnable checks: a repository may have none, and then no step waits for a check. */
async function runnableByProject(input: HandlerInput) {
  const workspace = await openWorkspace(input.runtime);
  return Promise.all(workspace.config.projects.map(async (project) => ({ project, runnable: await runnableChecks(workspace, project) })));
}

/**
 * Whether the plan this task would run is not accepted: a plan.md or named plan whose status is anything but `accepted`,
 * a file with no frontmatter or no `status:` line included. An empty file is no plan.
 */
async function isDraftPlan(input: HandlerInput, planPath: string | null): Promise<boolean> {
  const text = await readPlan(input, planPath === null ? input.dir.plan : path.resolve(input.dir.repositoryRoot, planPath));
  return text !== null && text.trim() !== '' && planStatusOf(text) !== 'accepted';
}
export const TASK_HANDLERS: Readonly<Record<string, Handler>> = {
  'task.start': async (input) => {
    const read = await input.ledger.read();
    let planFacts: Awaited<ReturnType<typeof briefOf>>;
    let draft: boolean;
    try {
      planFacts = await briefOf(input, read.state === 'ok' ? read.entries : []);
      // A file named with --plan is the user's own choice and is read as is; any other plan that is not `status: accepted` is asked about once.
      draft = input.args.plan === null && await isDraftPlan(input, planFacts.planPath);
    } catch (error) {
      return failed(error);
    }
    if (draft) {
      // `stop` ends the route when it is answered (answers.ts), so an answer found here is `run on the draft`.
      if (latestBound(await chainEntries(input), PLAN_UNACCEPTED_GATE)?.['answer'] === undefined) return { state: 'raise', gate: PLAN_UNACCEPTED_GATE, values: {} };
    }
    const { planPath, iteration, iterations, through, brief } = planFacts;
    if (iteration > iterations) return { state: 'ok', payload: `Every iteration of ${planPath ?? 'the plan'} is done (${iterations}).`, record: { planPath, iterations }, exit: 'iterations-complete' };
    // plan.tests reads this record: a --plan file that is missing or empty gave no brief, so no plan is followed and the tests step has nothing to write.
    const record = { planPath: brief === null || brief.trim() === '' ? null : planPath, iteration, iterations, through };
    const head = `Task ${input.view.task} · ${through > iteration ? `iterations ${iteration}-${through}` : `iteration ${iteration}`} of ${iterations}`;
    return { state: 'ok', payload: [head, brief].filter((part) => part !== null).join('\n\n'), record };
  },

  'checks.baseline': async (input) => {
    if ((await chainEntries(input)).some((entry) => entry.kind === 'baseline')) return { state: 'ok', payload: null };
    const carried = await carriedBaseline(input);
    const baseline = carried ?? (await captureBaseline(input.runtime));
    const byProject = await runnableByProject(input);
    const runnable = byProject.reduce((sum, entry) => sum + entry.runnable.length, 0);
    // Test keys (`tests: true`, which needs a file form): plan.tests writes the plan's tests only when one can run them.
    const tests = byProject.reduce((sum, entry) => sum + entry.runnable.filter((key) => key.tests).length, 0);
    const { git } = await openRepository(input.runtime);
    await input.ledger.append({ kind: 'baseline', route: input.view.routeId, head: baseline.head, dirty: baseline.dirty, runnable, tests, tree: carried?.tree ?? (await snapshotTree(input.runtime.fs, git)) });
    const dirty = baseline.dirty.length === 0 ? '' : ` ${baseline.dirty.length} file(s) already changed stay out of this task's review.`;
    return { state: 'ok', payload: `Baseline: HEAD ${baseline.head?.slice(0, 12) ?? 'none (unborn branch)'}.${dirty}` };
  },

  'checks.runnable': async (input) => {
    // Every project: a review spans the repository.
    const forms = (entry: { all: boolean; file: boolean; tests: boolean; approval: { file: boolean; all: boolean } }): string =>
      // A raw `tsc | grep` through Bash left a red result outside the ledger when the all form asked for approval (a real session): the end step runs it, once.
      !entry.file ? 'no file form: left to the end step, never run it' : [entry.tests ? 'test key' : '', entry.file ? `--file ${entry.approval.file ? 'needs approval' : 'runs freely'}` : '', entry.all ? `all ${entry.approval.all ? 'needs approval' : 'runs freely'}` : ''].filter(Boolean).join(', ');
    const lines: string[] = [];
    let testKey = false;
    for (const { project, runnable } of await runnableByProject(input)) {
      if (runnable.length > 0) lines.push(`Project ${project.id}: ${runnable.map((entry) => `${entry.key} (${forms(entry)})`).join(', ')}.`);
      testKey ||= runnable.some((entry) => entry.tests);
    }
    // Only a test key runs a written test by file: a lint key with a file form, or a key with only the all form (scope.ts runs it only at the end, in a project with no file-form key), cannot.
    return { state: 'ok', payload: testKey ? lines.join('\n') : ['No test key can run (a test key is marked `tests: true`), so no test can. Write the tests the request asks for and run none; list under Gaps: "tests written, not run: no test key can run". Write no other new tests; list under Gaps: "tests not written: no test key can run". Nothing was verified by execution.', ...lines].join('\n') };
  },

  /** The tests the tests step recorded red, for change and fix to make pass: the files, and the rule that the guard denies edits to them. */
  'checks.red': async (input) => {
    const lines = redRuns(await chainEntries(input)).flatMap((entry) => (entry['files'] as string[]).map((file) => `- ${file} — ${String(entry['key'])} exit ${String(entry['exit'])}, output ${String(entry['output'])}`));
    return { state: 'ok', payload: lines.length === 0 ? null : ['Tests recorded red by the tests step: make them pass, include them in your check run, and edit none of them (the guard denies it); a test that looks wrong goes under Gaps.', ...lines].join('\n') };
  },

  /** Formatting the touched files is a fact of the change, not a model choice; an approval-needing format raises the same question as a check, and the answer re-runs this step. */
  'checks.format': async (input) => {
    // The format step runs it once before the review; the report step runs it again only for a fix round delivered after the last format entry.
    const chain = await chainEntries(input);
    const formatted = chain.findLastIndex((entry) => entry.kind === 'format');
    if (formatted !== -1 && chain.findLastIndex((entry) => entry.kind === 'step' && entry['step'] === 'fix' && entry['status'] === 'delivered') < formatted) return { state: 'ok', payload: null };
    const waiting: { key: string; files: string[] }[] = [];
    await runFormat({ runtime: input.runtime, session: input.view.session, context: input.context, ledger: input.ledger }, { task: input.view.task, waiting });
    // One key per print, like checks.scope: the answer re-runs the step for the next key, and approved.ts runs a key on its own files.
    if (waiting[0] === undefined) return { state: 'ok', payload: null };
    return { state: 'raise', gate: CHECK_GATE, values: { key: [waiting[0].key], files: waiting[0].files } };
  },

  /** An answered check question runs here, once the step that raised it is behind the route; the entry it writes is the route's evidence. */
  'checks.approved': async (input) => {
    await runApprovedChecks({ runtime: input.runtime, session: input.view.session, context: input.context, ledger: input.ledger }, { task: input.view.task });
    return { state: 'ok', payload: null };
  },

  /**
   * The checks of the whole change, once: the keys with a file form unasked, a propose key once the user approved it, a key without a file form
   * only at the end of the task and only in a project with no file-form key. Red: the first round goes back to the implementer on its own with
   * the output and re-runs only the red keys; a second red run asks nothing: the step ends ok and the key stays in Not verified.
   */
  'checks.scope': async (input): Promise<HandlerResult> => {
    const chain = await chainEntries(input);
    const previous = stepEntries(chain).at(-1);
    const rerun = previous?.['failed'] === true ? sentBack(chain) : null;
    const deps = { runtime: input.runtime, session: input.view.session, context: input.context, ledger: input.ledger };
    // The end: an unnamed run, or a named one after which every iteration of the plan is done or inside this route's own span (a later iteration may be done already).
    const start = chain.findLast((entry) => entry.kind === 'step' && entry['step'] === 'start' && entry['status'] === 'completed');
    const taskLedger = await input.ledger.read();
    const done = doneIterations(taskLedger.state === 'ok' ? taskLedger.entries : []);
    const first = Number(start?.['iteration']);
    const through = Number(start?.['through'] ?? first);
    const end = typeof input.args.iteration !== 'number' || through >= Number(start?.['iterations']) || Array.from({ length: Number(start?.['iterations']) }, (_, at) => at + 1).every((number) => done.has(number) || (number >= first && number <= through));
    const waiting: { key: string; files: string[] }[] = [];
    await runScopeChecks(deps, { task: input.view.task, only: rerun, end, waiting });
    // A propose key without the user's answer parks the step on check-only-unauthorized (headless: its decline default), one key per print: the gate asks "Run {key} on {files}?" and the answer re-runs the step for the next.
    if (waiting[0] !== undefined) return { state: 'raise', gate: CHECK_GATE, values: { key: [waiting[0].key], files: waiting[0].files } };
    const red = redKeys(await chainEntries(input));
    if (red.size === 0) return { state: 'ok', payload: null };
    const rounds = chain.filter((entry) => entry.kind === 'step' && entry['step'] === 'scope-checks' && entry['status'] === 'failed' && entry['code'] === 'checks-red').length;
    return rounds === 0 ? redFailure(red) : { state: 'ok', payload: null };
  },

  /** 07-V1 on the latest review; the route's onFail turns `review-findings` into the revise to fix. A fix delivered after the newest review is never reviewed again: that is a Not verified line, not a second round. */
  'review.evaluate': async (input): Promise<HandlerResult> => {
    const chain = await chainEntries(input);
    const review = latestReview(chain);
    if (review === undefined || chain.findLastIndex((entry) => entry.kind === 'step' && entry['step'] === 'fix' && entry['status'] === 'delivered') > chain.lastIndexOf(review)) return { state: 'ok', payload: null };
    let result: ReviewResult | null;
    try {
      result = await readResult(input, review);
    } catch (error) {
      if (!(error instanceof AmbicodeError)) throw error;
      // Recorded as the failed review the recorder writes for an answer it refused (same id, newest wins): the report lists its gap. Written once: the report step evaluates again.
      if (!reviewState(review).failed) {
        const carried = Object.fromEntries(['route', 'session', 'baseline', 'preexisting'].filter((key) => review[key] !== undefined).map((key) => [key, review[key]]));
        await input.ledger.append({ ...carried, kind: 'review', reviewId: review['reviewId'], result: review['result'], stage: 'recorded', reviewerRan: true, findings: 0, status: 'error', statusReason: error.message, omissions: 0 });
      }
      return { state: 'ok', payload: error.message };
    }
    const evaluation = evaluateReview(review, result, (await openWorkspace(input.runtime)).config.skills.task.fixThreshold);
    // The findings below the threshold ride on the step's own entry, failed or completed: the report lists them for the author.
    const record = evaluation.notFixed.length === 0 ? {} : { notFixed: evaluation.notFixed };
    return evaluation.next === 'revise-fix'
      ? { state: 'failed', code: 'review-findings', message: `${evaluation.findings.length} review finding(s) to fix.`, recoverable: true, revise: { args: { Findings: evaluation.findings } }, record }
      : { state: 'ok', payload: null, record };
  },

  /** The route ends done whatever the checks and the review left: a red or never-started check and a failed review are not exits, they are the report's Not verified lines. */
  'task.verdict': async (input) => {
    const chain = await chainEntries(input);
    // Two runs overwrote a spec, deleting 16/16 and 2/2 cases, and reported a "new spec" (plan 06 p1). Written to the ledger now, not as the step's record, so the report the route builds at its end lists it; the verdict does not depend on it.
    const base = baselineTree(chain);
    const summary: { testsRemoved: { path: string; count: number }[] } | { reason: string } = base === null ? { reason: 'no baseline tree was recorded' } : await (async () => {
      try {
        return { testsRemoved: await removedTestCases({ fs: input.runtime.fs, git: (await openRepository(input.runtime)).git, baseTree: base }) };
      } catch (error) {
        return { reason: messageOf(error) };
      }
    })();
    // The change step ends with no edit when no check can run, and **Done** was unconditional: the count of files touched since the baseline goes beside the test-removal facts. A moved HEAD hides commits from the working tree, so the count is unknown then; the reason is recorded, never dropped.
    const baseline = baselineIn(chain);
    const count = baseline === null ? { filesUnknown: 'no baseline was recorded' } : await touchedSet(input.runtime, baseline).then((touched) => touched.headMoved ? { filesUnknown: 'HEAD moved since the baseline' } : { filesChanged: touched.touched.length, touched: touched.touched }, (error) => ({ filesUnknown: messageOf(error).split('\n')[0]! }));
    await input.ledger.append({ kind: 'worker', worker: 'test-removal', outcome: 'testsRemoved' in summary ? 'ran' : 'skipped', ms: 0, artifact: null, summary: { ...summary, ...count } });
    return { state: 'ok', payload: null };
  },
};
