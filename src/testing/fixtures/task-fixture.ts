import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Finding } from '#types/modules/review';
import { skillHandlers } from '#skills/handlers';
import { appendLedger } from '#platform/ledger/ledger';
import { checkFixture, CHECK_CONFIG, CHECK_TASK } from './check-fixture.ts';
import { reviewResult } from './review-fixture.ts';
import { REPO_ROOT } from '../paths.ts';
import type { LedgerEntry } from '#types/modules/evidence';
import type { AdvanceInput, StartInput, StepMessage } from '#types/harness';
import { SESSION_A } from './ids.ts';

const STEPS = ['investigate/fetch', 'task/tests', 'task/tests-work', 'task/change', 'task/change-work', 'task/fix', 'task/fix-work', 'review/agent', 'review/agent-work'];

export const ORDERS = 'export function total(amounts: number[]): number {\n  return amounts.reduce((a, b) => a + b);\n}\n';

/** The shipped task route with its step texts and the real handlers, on `checkFixture`'s repository. */
export async function taskFixture(options: { config?: string; pack?: string; askChecks?: boolean; redPhase?: boolean } = {}) {
  const step: Record<string, string> = {};
  for (const name of STEPS) step[`routes/${name}.md`] = await readFile(path.join(REPO_ROOT, 'routes', `${name}.md`), 'utf8');
  const task = await readFile(path.join(REPO_ROOT, 'routes', 'task', 'task.yaml'), 'utf8');
  // The default has no `propose` key: the end step now stops at its question, which most tests are not about; a test of that passes its own config.
  const config = options.config ?? CHECK_CONFIG.split('\n').filter((line) => !/^\s+e2e:/.test(line)).join('\n');
  const base = await checkFixture({ routes: { task }, handlers: skillHandlers(), step, scriptEngine: true, config, ...(options.pack === undefined ? {} : { pack: options.pack }) });
  const { fx } = base;
  // The engine's own format step now goes through the scripted runner too; it used the real one, where `fmt` exits 0.
  base.runner.out = { exitCode: 0, stdout: '' };
  await fx.repo.write('src/orders.ts', ORDERS);
  await fx.repo.commitAll('orders');
  const dir = path.join(fx.repo.root, '.ambicode', 'tasks', CHECK_TASK);
  let reviews = 0;
  // The tests step runs only for a task that follows a plan: `redPhase` gives the task its own accepted plan.md.
  if (options.redPhase === true) await fx.repo.write('.ambicode/tasks/ord-7/plan.md', '---\nstatus: accepted\n---\n\n# Plan\n\n## Iteration 1\nTest that `total` of an empty list is 0, then make it so.\n');

  // Most tests are about the change, not the tests step: unless `redPhase` is on, a start that lands on it records a failing run and goes on to change.
  const start = async (input: Partial<StartInput> = {}): Promise<StepMessage> => {
    const message = await fx.engine.start({ skill: 'task', text: 'fix `total` for an empty list iteration 1', requirements: [], task: CHECK_TASK, cwd: fx.repo.root, session: SESSION_A, channel: 'hook', scratchpadDir: fx.scratchpad, ...input });
    return message.position === 'tests' && options.redPhase !== true ? check('red', null, 1) : message;
  };
  const next = (input: Partial<AdvanceInput> = {}): Promise<StepMessage> =>
    fx.engine.advance({ task: CHECK_TASK, cause: 'route-next', scratchpadDir: fx.scratchpad, ...input });
  /** The user's answer to the latest print of `gate`, as the AskUserQuestion hook records it. */
  const answer = async (gate: string, option: string): Promise<StepMessage> => {
    const print = (await fx.kinds(CHECK_TASK, 'gate')).findLast((entry) => entry['gate'] === gate);
    return next({ cause: 'gate-hook', answers: [{ gate, option, ...(print === undefined ? {} : { instance: print.id }) }] });
  };
  // Most tests are about the review and the report, not the full-checks question (asked once change ends): it is skipped for them unless `askChecks` is on.
  const skipChecks = async (message: StepMessage): Promise<StepMessage> =>
    message.position === 'checks-offer' && options.askChecks !== true ? answer('checks-offer', 'skip — verification incomplete') : message;
  const hook = (gate: string, option: string): Promise<StepMessage> => answer(gate, option);
  const routeId = async (): Promise<string> => (await fx.kinds(CHECK_TASK, 'route')).at(-1)!.id;
  const append = async (fields: Record<string, unknown> & { kind: string }): Promise<LedgerEntry> =>
    (await appendLedger(fx.runtime.fs, dir, fx.runtime.clock.now(), { route: await routeId(), session: SESSION_A, ...fields })).entry;

  /** What `check --only` leaves for the tail, then the tail itself. */
  const check = async (phase: 'red' | 'green', _summary: { ran: number; failed: number } | null, exit = 0): Promise<StepMessage> => {
    const entry = await append({ kind: 'check', key: 'app/unit', files: ['src/a.spec.ts'], exit, phase, output: '.ambicode/tasks/ord-7/checks/app-unit_0.log', bytes: 0, ms: 3 });
    return skipChecks(await next({ cause: 'check', produced: [entry.id] }));
  };
  /** What `check` leaves at a delegated step: the check entry and no tail, so nothing advances. */
  const held = async (phase: 'red' | 'green', exit = 0): Promise<void> => {
    await append({ kind: 'check', key: 'app/unit', files: ['src/a.spec.ts'], exit, phase, output: '.ambicode/tasks/ord-7/checks/app-unit_0.log', bytes: 0, ms: 3 });
  };
  /** What the route's review pin leaves: the result file and the `review` entry, then the tail. */
  const review = async (findings: Finding[], extra: { reviewerRan?: boolean; status?: string } = {}): Promise<StepMessage> => {
    reviews += 1;
    // The recorded entry answers the pin's pending one, as the route's record step does; another id would leave that review pending for review.record to fail.
    const reviewId = String((await fx.kinds(CHECK_TASK, 'review')).findLast((entry) => entry['stage'] === 'pending')?.['reviewId'] ?? `r-${reviews}`);
    const bundle = path.join('.ambicode', 'tasks', CHECK_TASK, 'reviews', String(reviews));
    const result = path.join(bundle, 'result.json');
    await fx.repo.write(result, JSON.stringify({ ...reviewResult({ kind: 'working', findings }), reviewId, brief: path.join(bundle, 'brief.md') }));
    await fx.repo.write(path.join(bundle, 'changed.diff'), 'diff --git a/src/orders.ts b/src/orders.ts\n--- a/src/orders.ts\n+++ b/src/orders.ts\n@@ -1 +1 @@\n-a\n+b\n');
    const ran = extra.reviewerRan ?? true;
    const entry = await append({ kind: 'review', reviewId, result, status: extra.status ?? 'partial', stage: ran ? 'recorded' : 'pending', reviewerRan: ran, findings: findings.length });
    return next({ cause: 'route-next', produced: [entry.id] });
  };
  /** Edits the committed source, so `src/orders.ts` is in the touched set. */
  const edit = (): Promise<void> => fx.repo.write('src/orders.ts', ORDERS.replace('a + b)', 'a + b, 0)'));
  /** The work file a delegated step wrote for the implementer. */
  const work = (step = 'change'): Promise<string> => readFile(path.join(dir, 'steps', `work-${step}.md`), 'utf8');
  return { ...base, runCheck: base.check, dir, work, start, next, hook, append, check, held, review, edit, ledger: () => fx.ledger(CHECK_TASK), kinds: (kind: string) => fx.kinds(CHECK_TASK, kind) };
}
