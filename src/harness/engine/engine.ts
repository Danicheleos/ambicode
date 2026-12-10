import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { loadConfig } from '#modules/config/load';
import { openWorkspace, toRepositoryRelative } from '#modules/config/workspace';
import { latestCaptures } from '#modules/requirements/capture/capture';
import { hasRequirement, requirementsServer } from '#modules/requirements/capture/has-requirement';
import { withLedgerLock } from '#platform/ledger/ledger-lock';
import { saveNote } from '#modules/evidence/notes';
import { TASK_PATH, iterationOf } from '#modules/evidence/task/slug';
import { resolveRepository, resolveTaskDir, taskDirFor, taskNameFor } from '#modules/evidence/task/task-dir';
import { dirKindFor } from '#types/defaults';
import { openRepository } from '#platform/git/open';
import { mrUrlIn, parseMrUrl } from '#platform/gitlab/glab';
import { standaloneReviewName } from '#modules/review/bundle/review-name';
import { AmbicodeError, isAmbicodeError } from '#util/errors';
import { redRuns } from '#modules/checks/run/check-command';
import { markHeadless, markStepDelivered, markTests, sessionRoutes, TESTS_READ_BYTES } from '../session/active-route.ts';
import { matchOption } from '../gates/gates.ts';
import { exitRoute, recordFlagAnswer, recordHookAnswer, unknownGate } from '../gates/answers.ts';
import { commandContext, entriesOf, readEntries, routeNotOpen } from './context.ts';
import { canonicalArgs } from '../definition/flags.ts';
import { buildChain, exitOf, foldRoute, liveHeads, producesOf, windowOf } from './fold.ts';
import { taskForEmptyStart } from './empty-start.ts';
import { stopHook } from './stop.ts';
import { subagentStopHook } from './subagent-stop.ts';
import { EXPLICIT, addNotes, createExecutor, isClosing } from './execute.ts';
import { append, chainOf, closeRoute } from './run-context.ts';
import type { Runtime } from '#types/composition';
import type { LedgerEntry, LockedLedger, TaskDir } from '#types/modules/evidence';
import type { ReviewTargetArgs, AdvanceInput, Answer, CommandName, RouteArgs, CommandScope, Engine, Exit, GuardedCommand, HandlerRegistry, RouteRegistry, StartInput, StepMessage } from '#types/harness';
import type { DeliveryChannel, Part, Run } from '../types/engine.ts';

export type { Answer } from '#types/harness';

interface EngineDeps { runtime: Runtime; routes: RouteRegistry; handlers: HandlerRegistry }

const inside = new AsyncLocalStorage<true>();
/** Handlers run inside the engine; a command tail started from one would advance twice (03-T3). */
export const insideEngine = (): boolean => inside.getStore() === true;

async function reviewRunName(rt: Runtime, target: ReviewTargetArgs | undefined, now: Date): Promise<string> {
  const branching = target?.branch === true;
  const branch = branching ? await openRepository(rt).then(({ git }) => git.currentBranch(), () => null) : null;
  return standaloneReviewName({ mr: target?.mr ?? null, iid: target?.mr == null ? null : parseMrUrl(target.mr).iid, branch, branching, now });
}

export function createEngine(deps: EngineDeps): Engine {
  const { runtime, routes, handlers } = deps;
  const context = commandContext({ runtime, routes });
  const now = (): Date => runtime.clock.now();
  const cli = `node "${runtime.pluginRoot}/scripts/ambicode.mjs"`;

  function newRun(input: { runtime: Runtime; def: Run['def']; task: string; dir: TaskDir; ledger: LockedLedger; entries: LedgerEntry[]; head: LedgerEntry; session: string; cause: string; channel: DeliveryChannel; scratchpadDir?: string; deliverOnly?: boolean }): Run {
    const written: string[] = [];
    const tracked: LockedLedger = {
      append: async (entry) => {
        const stored = await input.ledger.append(entry.kind === 'route' ? entry : { route: input.head.id, ...entry });
        input.entries.push(stored);
        written.push(stored.id);
        return stored;
      },
      read: () => input.ledger.read(),
    };
    return {
      runtime: input.runtime,
      routes,
      def: input.def,
      task: input.task,
      dir: input.dir,
      ledger: tracked,
      entries: input.entries,
      head: input.head,
      session: input.session,
      cause: input.cause,
      channel: input.channel,
      scratchpadDir: input.scratchpadDir,
      deliverOnly: input.deliverOnly ?? false,
      written,
      notes: [],
      exited: null,
    };
  }

  const { execute, messageOf } = createExecutor({ runtime, routes, handlers, context, cli });

  /** A hook-launched route remembers its Claude scratchpad, so a CLI call without one uses the same state files. */
  function scratchOf(head: LedgerEntry, given: string | undefined): { scratchpadDir?: string } {
    const dir = given ?? (typeof head['scratchpad'] === 'string' ? head['scratchpad'] : undefined);
    return dir === undefined ? {} : { scratchpadDir: dir };
  }

  async function settle(run: Run, part: Part): Promise<void> {
    const live = part.position !== 'complete' && run.exited === null && exitOf(chainOf(run)) === null;
    await markHeadless(run.runtime.fs, { session: run.session, scratchpad: run.scratchpadDir, on: live && run.head['mode'] === 'headless' });
    const marker = await markTests(run.runtime.fs, { session: run.session, scratchpad: run.scratchpadDir, files: live ? redRuns(chainOf(run).entries).flatMap((entry) => (entry['files'] as string[]).map((file) => path.join(run.dir.repositoryRoot, file))) : [] });
    // The guard ignores a marker past its read size and denies nothing; the report says so, once per route (the lock is released by now, so this takes its own).
    if (marker > TESTS_READ_BYTES && !chainOf(run).entries.some((entry) => entry.kind === 'limit' && entry['which'] === 'tests-marker')) {
      await withLedgerLock(run.runtime.fs, run.dir.root, now, (ledger) => ledger.append({ kind: 'limit', route: run.head.id, which: 'tests-marker', count: marker, cap: TESTS_READ_BYTES }));
    }
    if (live) await markStepDelivered(run.runtime.fs, { session: run.session, scratchpad: run.scratchpadDir, routeId: run.head.id, position: part.position });
  }

  /** Markers are per session, not per route (parallel subagents share the id). With another route of the session live, the headless marker follows whether any remaining one is headless and the tests marker stays for that route's next settle to rewrite; with none, both are removed. */
  async function releaseMarkers(repositoryRoot: string, head: LedgerEntry, given: string | undefined): Promise<void> {
    const session = String(head['session']);
    const live = (await sessionRoutes(runtime.fs, repositoryRoot, session)).filter((route) => route.live);
    const { scratchpadDir: scratchpad } = scratchOf(head, given);
    await markHeadless(runtime.fs, { session, scratchpad, on: live.some((route) => route.headless) });
    if (live.length === 0) await markTests(runtime.fs, { session, scratchpad, files: [] });
  }

  /** One live route per task: whatever stands is ended before another begins, whichever session started it. */
  async function interrupt(dir: TaskDir, ledger: LockedLedger, entries: readonly LedgerEntry[], otherTask: boolean, startingSession: string): Promise<string[]> {
    const closed: string[] = [];
    for (const head of liveHeads(entries)) {
      const skill = String(head['skill']);
      const def = routes.route(skill);
      const step = def === null ? null : foldRoute(def, buildChain(entries, head)).position?.id ?? null;
      const { unanswered, unreadable } = await closeRoute(runtime, routes, dir, ledger, { route: head.id, reason: 'interrupted', detail: 'a new route started' });
      // The starting session's markers are settle's, which sets them for the new route (before or after this close).
      if (head['session'] !== startingSession) await releaseMarkers(dir.repositoryRoot, head, undefined);
      closed.push(`Closed by this start: ${skill} route of task ${dir.slug}${step === null ? '' : ` at step ${step}`}${unanswered.length === 0 ? '' : `, gate ${unanswered.join(', ')} unanswered`}${unreadable === null ? '' : `; no report or summary was written: the ledger could not be read (${unreadable})`}${otherTask ? `. Continue it with /ambicode:${skill} --task ${dir.slug}` : ''}`);
    }
    return closed;
  }

  // ---------------------------------------------------------------- start

  function validateAnswers(def: Run['def'], answers: readonly Answer[]): void {
    for (const answer of answers) {
      const declared = def.steps.find((step) => step.gate?.id === answer.gate)?.gate;
      const gate = declared ?? routes.gate(answer.gate);
      if (gate === null || gate === undefined) {
        throw unknownGate(def, routes, answer.gate);
      }
      if (gate.class !== 'decision' && !gate.free && matchOption(gate.options, answer.option) === null && !gate.options.some((option) => /\{.*\}/.test(option))) {
        throw new AmbicodeError('gate-option-unknown', `Gate ${gate.id} has no option "${answer.option}".`, { details: [`Options: ${gate.options.join(', ')}.`] });
      }
    }
  }

  async function start(input: StartInput): Promise<StepMessage> {
    const def = routes.route(input.skill);
    if (def === null) {
      throw new AmbicodeError('route-unknown', `No route ships for "${input.skill}".`, { details: [`Shipped routes: ${routes.skills().join(', ') || 'none'}.`] });
    }
    if (input.target !== undefined && def.skill !== 'review') {
      const field = input.target.mr !== null ? '--mr' : input.target.base !== null ? '--base' : '--branch';
      throw new AmbicodeError('bad-argument', `${field} names a review target; route ${def.skill} takes none.`, { field });
    }
    if (input.noReview === true && def.skill !== 'task') {
      throw new AmbicodeError('bad-argument', `--no-review skips the review of the task route; route ${def.skill} has none to skip.`, { field: 'no-review' });
    }
    const answers = input.answers ?? [];
    validateAnswers(def, answers);
    // A start from the directory above the configured repository runs in that repository (every handler opens it from the cwd); a relative path is read from the directory it was typed in.
    const typedIn: Runtime = input.cwd === runtime.cwd ? runtime : { ...runtime, cwd: input.cwd };
    const session = await resolveRepository(typedIn);
    const rt: Runtime = session.where === '.' ? typedIn : { ...typedIn, cwd: session.repositoryRoot };
    const trusted = input.channel !== 'cli';
    const headless = input.headless === true;

    // A merge-request URL as the text is the target, not a requirement to fetch.
    const textMr = def.skill === 'review' && input.target === undefined ? mrUrlIn(input.text) : null;
    const target = textMr === null ? input.target : { branch: false, base: null, mr: textMr };
    // The plan is recorded as the repository path the plan note carries: a typed ./path or absolute path would never match it.
    // `invokedFrom` is the shell's directory when the CLI moved the cwd into the task's repository (as check-command.ts reads a typed --file).
    const plan = input.plan === undefined ? undefined : await toRepositoryRelative({ ...(await openWorkspace(rt)), runtime: { ...typedIn, cwd: typedIn.invokedFrom ?? typedIn.cwd } }, input.plan);
    const request = input.requirements[0] ?? (input.text.trim() === '' ? plan ?? '' : input.text);
    let slug = input.task ?? (plan === undefined ? undefined : TASK_PATH.exec(plan)?.[1]) ?? (def.skill === 'review' ? await reviewRunName(rt, target, now()) : await taskNameFor(rt, 'task', request));
    let text = textMr === null ? input.text : '';
    if (slug === null && def.needsRequest === true) {
      slug = await taskForEmptyStart(rt, routes, input.skill, input.session);
      text = slug;
    }
    slug ??= input.skill;
    const dir = await resolveTaskDir(rt, slug, dirKindFor(input.skill));
    const config = (await loadConfig(rt.fs, dir.repositoryRoot)).config;
    const inputArgs = canonicalArgs({
      text,
      iteration: iterationOf(text, slug),
      requirements: input.requirements,
      project: input.project ?? null,
      plan: plan ?? null,
      answers,
      headless,
      ...(input.noReview === true ? { noReview: true } : {}),
      ...(target === undefined ? {} : { target }),
      hasRequirement: hasRequirement({ text, requirements: input.requirements, headless }, { mcpServer: requirementsServer(config.requirements.mcps) }),
    });
    const delivery: DeliveryChannel = input.channel === 'hook' ? 'hook' : 'cli';

    // Only a route the user typed replaces the session's others. A CLI start is what each parallel subagent of one session does,
    // and ending its siblings (or waiting on a lock they hold through a slow step) made 4 of 5 parallel reviews fail ledger-busy.
    const existed = await rt.fs.exists(dir.root);
    const result = await withLedgerLock(rt.fs, dir.root, now, async (ledger): Promise<{ message: StepMessage; run: Run; part: Part }> => {
      const entries = entriesOf(slug, await ledger.read());
      const closed = await interrupt(dir, ledger, entries, false, input.session);

      const head = await ledger.append({
        kind: 'route',
        skill: def.skill,
        args: inputArgs,
        captured: [...(await latestCaptures(rt.fs, dir, entries)).keys()],
        mode: headless ? 'headless' : 'interactive',
        channel: input.channel,
        trusted,
        session: input.session,
        ...(input.scratchpadDir === undefined ? {} : { scratchpad: input.scratchpadDir }),
        epoch: 1,
      });
      entries.push(head);
      const active = newRun({ runtime: rt, def, task: slug, dir, ledger, entries, head, session: input.session, cause: 'start', channel: delivery, ...(input.scratchpadDir === undefined ? {} : { scratchpadDir: input.scratchpadDir }) });
      active.written.push(head.id);
      active.notes.push(...closed);
      // A typed plan that is missing or empty was dropped with no word (planPath null); the user typed a path and must hear it names no plan.
      if (plan !== undefined) {
        // As readPlan (skills/brief.ts): a path that is not there names nothing, any other read error is stated as itself.
        const read = await rt.fs.readText(path.resolve(dir.repositoryRoot, plan)).catch((cause: NodeJS.ErrnoException) => (cause.code === 'ENOENT' || cause.code === 'ENOTDIR' ? '' : cause));
        if (typeof read !== 'string') active.notes.push(`--plan ${input.plan} cannot be read: ${read.code ?? read.message}.`);
        else if (read.trim() === '') active.notes.push(`--plan ${input.plan} names no plan: ${plan} is missing or empty in ${dir.repositoryRoot}.`);
      }
      if (headless) active.notes.push(trusted ? 'Mode: headless (set by the user).' : 'Mode: headless (set by the model); the report lists it under Not verified.');
      for (const answer of answers) {
        const gate = def.steps.find((step) => step.gate?.id === answer.gate)?.gate ?? routes.gate(answer.gate)!;
        if (!trusted && gate.acting.includes(answer.option)) {
          await append(active, { kind: 'declined', gate: gate.id, instance: null, answer: answer.option, via: 'flag', reason: 'acting-needs-human' });
        } else {
          await append(active, { kind: 'preanswer', gate: gate.id, option: answer.option, via: 'prompt', trusted });
        }
      }
      const part = await execute(active);
      return { message: messageOf(active, part), run: active, part };
    }, { creates: true });
    await settle(result.run, result.part);
    // Each other ledger is locked and released on its own, after this task's lock is gone: nesting the two would deadlock two starts that cross,
    // and a start that failed above must leave the session's other routes as they were.
    const closedOthers: string[] = [];
    if (delivery === 'hook') {
      for (const other of (await sessionRoutes(rt.fs, dir.repositoryRoot, input.session)).filter((route) => route.live && route.task !== slug)) {
        const otherDir = taskDirFor(dir.repositoryRoot, other.task, '.', dirKindFor(other.skill));
        await withLedgerLock(rt.fs, otherDir.root, now, async (ledger) => {
          const read = await ledger.read();
          if (read.state === 'ok') closedOthers.push(...await interrupt(otherDir, ledger, read.entries, true, input.session));
        }).catch((error: unknown) => {
          // A route whose ledger is locked is being driven right now: it is not abandoned. Any other failure comes after the new route is written, so it is a note, not a throw.
          if (!(error instanceof AmbicodeError && error.code === 'ledger-busy')) closedOthers.push(`Could not finish closing the ${other.skill} route of task ${other.task}: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
    }
    const message = closedOthers.length === 0 ? result.message : await addNotes(rt.fs, result.message, dir, closedOthers);
    // A start that created the folder and ended on a step recording `discard` (a review with nothing to review) leaves no folder: the message goes inline, its file would be gone.
    if (existed || !chainOf(result.run).entries.some((entry) => entry.kind === 'step' && entry['discard'] === true)) return message;
    const inline = message.file === null ? message.text : (await rt.fs.readText(message.file)).replace(/^<!--.*-->\n/, '').trimEnd();
    // Removed under the lock and only while every entry is this route's: a second start that wrote into the folder meanwhile keeps it.
    const headId = result.run.head.id;
    const removed = await withLedgerLock(rt.fs, dir.root, now, async (ledger) => {
      const read = await ledger.read();
      if (read.state !== 'ok' || !read.entries.every((entry) => entry.id === headId || entry['route'] === headId)) return false;
      await rt.fs.remove(dir.root);
      return true;
    });
    return removed ? { ...message, text: inline, file: null } : message;
  }

  // ---------------------------------------------------------------- advance

  async function advance(input: AdvanceInput): Promise<StepMessage> {
    const dir = await resolveTaskDir(runtime, input.task);
    const result = await withLedgerLock(runtime.fs, dir.root, now, async (ledger) => {
      const entries = entriesOf(input.task, await ledger.read());
      const head = liveHeads(entries).at(-1);
      const def = head === undefined ? null : routes.route(String(head['skill']));
      if (head === undefined || def === null) throw routeNotOpen(input.task);
      const chain = buildChain(entries, head);
      const run = newRun({ runtime, def, task: input.task, dir, ledger, entries, head, session: String(head['session']), cause: input.cause, channel: input.cause === 'gate-hook' ? 'hook' : (input.channel ?? 'cli'), ...scratchOf(head, input.scratchpadDir) });
      if (input.produced !== undefined) run.produced = input.produced;
      const fold = foldRoute(def, chain);
      const position = fold.position;
      // A held record moves the fold past a delegated step before `route next`: the step after it was never delivered, so it is not finished.
      if (position?.actor === 'model' && producesOf(position, chain.entries).length === 0 && EXPLICIT.has(input.cause) && windowOf(fold, position).some((entry) => entry.kind === 'step' && entry['step'] === position.id && entry['status'] === 'delivered')) {
        await append(run, { kind: 'step', step: position.id, actor: 'model', status: 'completed', cause: input.cause });
      }

      for (const answer of input.answers ?? []) {
        if (input.cause === 'gate-hook') await recordHookAnswer(run, answer);
        else await recordFlagAnswer(run, answer);
      }
      const part = await execute(run);
      return { run, message: messageOf(run, part), part };
    });
    await settle(result.run, result.part);
    return result.message;
  }

  async function deliver(task: string, scratchpadDir?: string): Promise<StepMessage | null> {
    const dir = await resolveTaskDir(runtime, task);
    return withLedgerLock(runtime.fs, dir.root, now, async (ledger) => {
      const entries = entriesOf(task, await ledger.read());
      const head = liveHeads(entries).at(-1);
      const def = head === undefined ? null : routes.route(String(head['skill']));
      if (head === undefined || def === null) return null;
      const run = newRun({ runtime, def, task, dir, ledger, entries, head, session: String(head['session']), cause: 'resume', channel: 'hook', ...scratchOf(head, scratchpadDir), deliverOnly: true });
      return messageOf(run, await execute(run));
    });
  }

  async function stop(task: string, reason: Exit, detail: string | undefined, scratchpadDir?: string): Promise<string | null> {
    const dir = await resolveTaskDir(runtime, task);
    const { head, unreadable } = await withLedgerLock(runtime.fs, dir.root, now, async (ledger) => {
      const route = liveHeads(entriesOf(task, await ledger.read())).at(-1);
      if (route === undefined) throw routeNotOpen(task);
      const closed = await closeRoute(runtime, routes, dir, ledger, { route: route.id, reason, ...(detail === undefined ? {} : { detail }) });
      return { head: route, unreadable: closed.unreadable };
    });
    await releaseMarkers(dir.repositoryRoot, head, scratchpadDir);
    return unreadable === null ? null : `No report or summary was written: the ledger could not be read (${unreadable}).`;
  }

  async function closeFinal(task: string, routeId: string, scratchpadDir?: string): Promise<boolean> {
    const dir = await resolveTaskDir(runtime, task);
    return withLedgerLock(runtime.fs, dir.root, now, async (ledger) => {
      const entries = entriesOf(task, await ledger.read());
      const head = liveHeads(entries).find((entry) => entry.id === routeId);
      const def = head === undefined ? null : routes.route(String(head['skill']));
      if (head === undefined || def === null) return false;
      const fold = foldRoute(def, buildChain(entries, head));
      const step = fold.position;
      const closing = step !== null && isClosing(fold, step) && windowOf(fold, step).some((entry) => entry.kind === 'step' && entry['step'] === step.id && entry['status'] === 'delivered');
      const headless = head['mode'] === 'headless' && head['trusted'] === true;
      if (!closing && !headless) return false;
      const session = String(head['session']);
      const run = newRun({ runtime, def, task, dir, ledger, entries, head, session, cause: 'stop', channel: 'hook', ...scratchOf(head, scratchpadDir), deliverOnly: true });
      if (closing) {
        await append(run, { kind: 'step', step: step.id, actor: 'model', status: 'completed', cause: 'stop' });
        await execute(run);
      } else {
        await exitRoute(run, 'inconclusive', `the headless session stopped at step ${step?.id ?? 'none'}`);
      }
      await markHeadless(runtime.fs, { session, scratchpad: run.scratchpadDir, on: false });
      await markTests(runtime.fs, { session, scratchpad: run.scratchpadDir, files: [] });
      return true;
    });
  }

  /** What `note save --kind investigation` then its command tail do, for a final message the Stop hook was handed. */
  async function answerNote(task: string, session: string, routeId: string, body: string, scratchpadDir?: string): Promise<StepMessage> {
    await saveNote({ runtime, session, context }, { task, kind: 'investigation', body, route: routeId });
    return advance({ task, cause: 'note save', channel: 'hook', ...(scratchpadDir === undefined ? {} : { scratchpadDir }) });
  }

  const stopPorts = { runtime, routes, closeFinal, answerNote };

  return {
    start: (input) => inside.run(true, () => start(input)),
    advance: (input) => inside.run(true, () => advance(input)),
    deliver: (task, scratchpadDir) => inside.run(true, () => deliver(task, scratchpadDir)),
    stopHook: (input, found) => inside.run(true, () => stopHook(stopPorts, input, found)),
    subagentStopHook: (input, found) => inside.run(true, () => subagentStopHook({ runtime, routes, advance, deliver }, input, found)),
    stop: (task, reason, detail, scratchpadDir) => inside.run(true, () => stop(task, reason, detail, scratchpadDir)),
    command: (spec, request, body) => runCommand({ runtime, routes }, spec, request, body),
  };
}

/** Resolves whom a guarded command speaks for and hands its body the route context; the body does the module's work. */
async function runCommand<T>(
  deps: { runtime: Runtime; routes: RouteRegistry },
  spec: GuardedCommand,
  request: { task: string },
  body: (scope: CommandScope) => Promise<T>,
): Promise<T> {
  const { runtime } = deps;
  const context = commandContext(deps);
  const head = liveHeads(await readEntries(runtime, request.task)).at(-1);
  if (spec.route === 'owned' && head === undefined) throw routeNotOpen(request.task);
  const session = head === undefined ? null : String(head['session']);
  const view = session === null ? null : await context.open(request.task, session);
  return body({ task: request.task, session, view, context });
}

/**
 * Called once by each evidence-writing wrapper after its own ledger write. No live route means the write stands and
 * nothing advances (03-T1). A handler inside the engine never reaches here (03-T3).
 */
export async function runCommandTail(
  deps: { engine: Engine },
  input: { task: string; cause: CommandName; scratchpadDir?: string; produced?: readonly string[] },
): Promise<StepMessage | null> {
  if (insideEngine()) throw new Error(`The ${input.cause} tail ran inside the route engine; a handler must not call a command tail.`);
  try {
    return await deps.engine.advance({ task: input.task, cause: input.cause, ...(input.produced === undefined ? {} : { produced: input.produced }), ...(input.scratchpadDir === undefined ? {} : { scratchpadDir: input.scratchpadDir }) });
  } catch (error) {
    if (isAmbicodeError(error) && (error.code === 'route-not-open' || error.code === 'task-unknown')) return null;
    throw error;
  }
}
