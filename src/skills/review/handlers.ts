import path from 'node:path';
import { chainKey, loadPayload } from '#harness/engine/execute';
import { onGatePrint } from '#harness/gates/gates';
import { Git } from '#platform/git/git';
import { pinMergeRequestCheckout, removeMrCheckout } from '#modules/review/snapshot/checkout';
import { chainEntries, failed } from '../common.ts';
import { isAmbicodeError } from '#util/errors';
import { fetchCommits, fetchDiscussions, fetchMr } from '#platform/gitlab/glab';
import { requirementsIn } from '#modules/requirements/capture/has-requirement';
import { MR_DIFF_JSON, MR_COMMITS, MR_DIFF_PATCH, MR_DISCUSSIONS } from '#modules/review/snapshot/target';
import { estimateReview, parseNarrow, renderEstimate } from '#modules/review/bundle/estimate';
import { assembleBundle, baselineScope, baselineTree, envelopeRequirements, pinAssembled, recordedChecks } from '#modules/review/bundle/bundle';
import { attention } from '#modules/review/omission';
import { runReviewChecks } from './checks.ts';
import { page } from './page.ts';
import { ANSWER_FILE, recordReviewerAnswer, renderRecord, reportLink } from './record-answer.ts';
import { pendingReview } from '#modules/review/answer/captured';
import { briefOf, readPlan } from '../brief.ts';
import { taskDirFor } from '#modules/evidence/task/task-dir';
import { GATE as CHECK_GATE } from '#types/modules/checks';
import { baselineOf } from '#modules/checks/workspace/baseline';
import type { LedgerEntry } from '#types/modules/evidence';
import type { ReviewTargetArgs, Handler, HandlerInput } from '#types/harness';
import type { Omission, TargetSelection } from '#types/modules/review';
const ESTIMATE_STEP = 'estimate-step';
/** Beside the pinned result: the whole plan (header and every iteration), read by the brief script. */
const TASK_PLAN_FILE = 'plan-iteration.md';
const NARROW_HINT = 'give the --only/--exclude tokens as your answer';

const selectionOf = (target: ReviewTargetArgs | undefined): TargetSelection =>
  target === undefined ? { kind: 'working' } : target.mr !== null ? { kind: 'merge-request', url: target.mr } : { kind: 'branch', baseRef: target.base };

const narrowOf = (entry: LedgerEntry): string | null => ((entry['args'] as { narrow?: string[] } | undefined)?.narrow ?? [])[0] ?? null;

/** The narrowing estimate-step last used: the latest re-entry whose tokens parsed; `narrow` and bad tokens keep it (08-E6). */
export function narrowingInForce(chain: readonly LedgerEntry[]): string | null {
  let inForce: string | null = null;
  for (const entry of chain.filter((candidate) => candidate.kind === 'revise' && candidate['from'] === ESTIMATE_STEP)) {
    const text = narrowOf(entry);
    if (text === null || text === 'narrow') continue;
    try {
      parseNarrow(text);
      inForce = text;
    } catch {
      // A bad answer is refused at the gate; the previous narrowing stands.
    }
  }
  return inForce;
}

const estimate: Handler = async (input) => {
  const chain = await chainEntries(input);
  const asked = input.revise === null ? null : (input.revise.args['narrow'] ?? [])[0] ?? null;
  const notes: string[] = [];
  if (asked === 'narrow') notes.push(NARROW_HINT);
  else if (asked !== null) {
    try {
      parseNarrow(asked);
    } catch (error) {
      if (!isAmbicodeError(error)) throw error;
      notes.push(`bad-argument (narrow): ${error.message} The previous narrowing stands.`);
    }
  }
  const narrowing = input.revise === null ? null : narrowingInForce(chain);
  const narrowed = narrowing === null ? { onlyPaths: [], excludePaths: [] } : parseNarrow(narrowing);
  try {
    const requirements = (await envelopeRequirements({ runtime: input.runtime, session: input.view.session, context: input.context }, { view: input.view, dir: input.dir })) ?? [];
    const estimated = await estimateReview(input.runtime, {
      runtime: input.runtime, target: selectionOf(input.args.target), requirements, task: input.view.task, ...narrowed,
    });
    const payload = [...notes, ...(narrowing === null ? [] : [`narrowed: ${narrowing}`]), renderEstimate(estimated)].join('\n');
    // Headless nobody can narrow or decline, and a preanswered `run` would deliver a command that refuses the same way and leave the route open.
    if (input.args.headless && estimated.refusal !== null) return { state: 'ok', payload, exit: 'blocked', exitDetail: `${estimated.refusal.code}: ${estimated.refusal.message}` };
    return { state: 'ok', payload, record: { asks: estimated.refusal !== null } };
  } catch (error) {
    if (!isAmbicodeError(error)) throw error;
    const unavailable = `Review estimate unavailable: ${error.code}: ${error.message}`;
    // Nothing to narrow or skip: the route ends, and a folder this start created goes (engine.start, `discard`).
    if (error.code === 'nothing-to-review') return { state: 'ok', payload: [...notes, `Nothing to review: ${error.message}`].join('\n'), record: { asks: false, discard: true }, exit: 'done', exitDetail: `${error.code}: ${error.message}` };
    if (input.args.headless) return { state: 'ok', payload: [...notes, unavailable].join('\n'), exit: 'blocked', exitDetail: `${error.code}: ${error.message}` };
    return { state: 'ok', payload: [...notes, unavailable].join('\n'), record: { asks: true } };
  }
};

/** The step after the reviewer: records what it wrote to its answer file (none is a failed review) and hands the report on as this step's payload. A review already recorded is left alone. */
const record: Handler = async (input) => {
  const chain = await chainEntries(input);
  const pending = pendingReview(chain, null);
  if (pending === undefined) return { state: 'ok', payload: null };
  const policy = chain.findLast((entry) => entry.kind === 'policy' && entry['stage'] === 'before-work' && entry['activity'] === 'review');
  const answerFile = path.join(path.dirname(path.join(input.dir.repositoryRoot, String(pending['result']))), ANSWER_FILE);
  const answer = await input.runtime.fs.readText(answerFile).catch(() => null);
  const recorded = await recordReviewerAnswer(input.runtime, { pending, ...(policy === undefined ? {} : { policy }), answer, append: (fields) => input.ledger.append(fields) });
  if (input.args.target?.mr != null) await removeMrCheckout(input.runtime, gitOf(input), input.dir.root);
  // renderRecord names the report only beside findings; the readback links the file whatever the result, so its URL is always printed.
  return { state: 'ok', payload: `${renderRecord(recorded)}${recorded.result.findings.length === 0 ? `\n\nThe full report: ${reportLink(recorded.reportPath)}` : ''}` };
};

const mrFetch: Handler = async (input) => {
  try {
    const url = input.args.target?.mr ?? '';
    const mr = await fetchMr(input.runtime.runner, input.dir.repositoryRoot, url);
    await input.runtime.fs.mkdirp(input.dir.root);
    await input.runtime.fs.writeText(path.join(input.dir.root, MR_DIFF_PATCH), mr.diff);
    await input.runtime.fs.writeText(path.join(input.dir.root, MR_DIFF_JSON), `${JSON.stringify({ url: input.args.target?.mr, sha: mr.refs.head_sha, refs: mr.refs, title: mr.title }, null, 2)}\n`);
    // Other people's notes are context for the reviewer, never a reason to fail the review: a failed read is a gap, written where the brief reads it.
    let discussionsError: string | null = null;
    try {
      await input.runtime.fs.writeText(path.join(input.dir.root, MR_DISCUSSIONS), `${JSON.stringify({ discussions: await fetchDiscussions(input.runtime.runner, input.dir.repositoryRoot, url) }, null, 2)}\n`);
    } catch (error) {
      discussionsError = (error as Error).message;
      await input.runtime.fs.writeText(path.join(input.dir.root, MR_DISCUSSIONS), `${JSON.stringify({ error: discussionsError })}\n`);
    }
    // Who made a change is context the reviewer cannot see in the diff: a failed read is a gap, as with the discussions.
    let commitsError: string | null = null;
    try {
      await input.runtime.fs.writeText(path.join(input.dir.root, MR_COMMITS), `${JSON.stringify({ commits: await fetchCommits(input.runtime.runner, input.dir.repositoryRoot, url) }, null, 2)}\n`);
    } catch (error) {
      commitsError = (error as Error).message;
      await input.runtime.fs.writeText(path.join(input.dir.root, MR_COMMITS), `${JSON.stringify({ error: commitsError })}\n`);
    }
    const requirements = requirementsIn(mr.title, mr.description, mr.links);
    return {
      state: 'ok',
      payload: requirements.length === 0 ? null : `The merge request names these requirements in its title or description: ${requirements.join(', ')}.`,
      record: { ...(requirements.length === 0 ? {} : { requirements }), ...(discussionsError === null ? {} : { discussionsError }), ...(commitsError === null ? {} : { commitsError }) },
    };
  } catch (error) {
    return failed(error);
  }
};

const gitOf = (input: HandlerInput): Git => new Git({ runner: input.runtime.runner, repositoryRoot: input.dir.repositoryRoot });

const readMrMeta = async (input: HandlerInput): Promise<{ sha?: string }> =>
  JSON.parse(await input.runtime.fs.readText(path.join(input.dir.root, MR_DIFF_JSON)).catch(() => '{}')) as { sha?: string };

/** Pins the head checkout and records in mr-diff.json why there is none (`diffOnly`, null when there is one). */
async function pinCheckout(input: HandlerInput): Promise<void> {
  const meta = await readMrMeta(input);
  const diffOnly = await pinMergeRequestCheckout(input.runtime, gitOf(input), input.dir.root, input.args.target!.mr!, meta.sha ?? null);
  await input.runtime.fs.writeText(path.join(input.dir.root, MR_DIFF_JSON), `${JSON.stringify({ ...meta, diffOnly }, null, 2)}\n`);
}

/** The plan of the task the review run is named after (`--task <slug>` on the review route), whole, then its latest investigation; no plan.md, no section. */
async function taskPlanOf(input: HandlerInput): Promise<string | null> {
  const task = taskDirFor(input.dir.repositoryRoot, input.view.task, input.dir.where);
  const plan = await readPlan(input, task.plan);
  if (plan === null || plan.trim() === '') return null;
  const latest = (await input.runtime.fs.readdir(task.root).catch(() => [])).map((entry) => entry.name).filter((name) => /^investigation_.*\.md$/.test(name)).sort().at(-1);
  const found = latest === undefined ? null : await input.runtime.fs.readText(path.join(task.root, latest));
  return found === null || found.trim() === '' ? plan.trim() : `${plan.trim()}\n\n## Investigation\n\n${found.trim()}`;
}

/** Both routes pin their own review: the model never runs a pin command itself, so no step can be skipped past an absent pin. The review route also runs its checks first, since the pinned result lists them. */
const pin: Handler = async (input) => {
  if ((await input.context.window(input.view, input.raisedBy)).some((entry) => entry.kind === 'review')) return { state: 'ok', payload: null };
  const { view, runtime } = input;
  const deps = { runtime, session: view.session, context: input.context, ledger: input.ledger };
  const routed = { view, dir: input.dir };
  const reviewing = view.skill === 'review';
  try {
    if (input.args.target?.mr != null) await pinCheckout(input);
    const chain = await chainEntries(input);
    const baseline = reviewing ? null : await baselineOf(deps, view.task, view.chainIds);
    const scope = reviewing ? { preexisting: [], omissions: [] as Omission[], ledger: { route: view.routeId, session: view.session } } : await baselineScope(runtime, baseline, { route: view.routeId, session: view.session });
    const requirements = (await envelopeRequirements(deps, routed)) ?? [];
    const narrowing = reviewing ? narrowingInForce(chain) : null;
    const assemble = { target: selectionOf(input.args.target), task: view.task, requirements, preexisting: scope.preexisting, baseTree: reviewing ? null : baselineTree(chain), ...(narrowing === null ? {} : parseNarrow(narrowing)) };
    const bundle = await assembleBundle({ runtime, ...assemble });
    if (reviewing && assemble.target.kind !== 'merge-request') {
      const checks = await runReviewChecks(input, bundle.files, chain);
      if (checks.waiting.length > 0) return { state: 'raise', gate: CHECK_GATE, values: { key: checks.waiting.map((entry) => entry.key), files: checks.waiting.flatMap((entry) => entry.files) } };
      scope.omissions.push(...checks.notes.map(attention));
      bundle.result.checks = await recordedChecks(runtime, bundle.taskDirectory);
    }
    const pinned = await pinAssembled(runtime, bundle, { omissions: scope.omissions, ledger: scope.ledger, append: (fields) => input.ledger.append(fields) });
    const started = reviewing ? undefined : chain.find((entry) => entry.kind === 'step' && entry['step'] === 'start');
    const section = reviewing ? await taskPlanOf(input) : started === undefined ? null : (await briefOf({ ...input, args: { ...input.args, plan: started['planPath'] as string | null, iteration: null } }, [])).brief;
    if (section !== null) await runtime.fs.writeText(path.join(pinned.bundle.reviewDirectory, TASK_PLAN_FILE), `${section}\n`);
    return { state: 'ok', payload: null };
  } catch (error) {
    // The task route never ends blocked: a change over the review limits skips the review (`brief` has onFail: record), the exceeded limits being the Not verified line.
    if (!reviewing && isAmbicodeError(error) && error.code === 'input-too-large') return { state: 'failed', code: error.code, message: `${error.message} ${error.details.filter((line) => /\(skills\.review\.max\w+\)/.test(line)).join('; ')}`, recoverable: true };
    return failed(error);
  }
};

export const REVIEW_HANDLERS: Readonly<Record<string, Handler>> = { 'review.pin': pin, 'review.estimate': estimate, 'review.record': record, 'review.page': page, 'review.mrFetch': mrFetch };

onGatePrint('estimate', async ({ runtime, dir, chain }) => {
  const text = await loadPayload(runtime.fs, dir, chainKey(chain.filter((entry) => entry.kind === 'route').map((entry) => entry.id).reverse()), 'review.estimate');
  return text === null || text === '' ? null : { details: text };
});

