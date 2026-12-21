import path from 'node:path';
import { openWorkspace, projectById, projectForPath, projectForRequest, toRepositoryRelative } from '#modules/config/workspace';
import { resolvePolicyFor } from '#modules/policy/resolve-for';
import type { ProjectConfig } from '#types/modules/config';
import type { ResolvedPolicy } from '#types/modules/policy';
import { cycleEntries, liveHeads } from '#modules/evidence/ledger-chain';
import { withLedgerLock } from '#platform/ledger/ledger-lock';
import { resolveTaskDir } from '#modules/evidence/task/task-dir';
import { AmbicodeError } from '#util/errors';
import { normalizeRelative, toProjectRelative } from '#util/paths';
import { toPosix } from '#util/glob';
import { writeUniqueFile } from '#util/files';
import { authorizeCommand, checkApprovalKey } from '../selection/authorize.ts';
import { lastLineOf, runOne, shellQuote } from './run.ts';
import { GATE, type CheckDeps, type Routed, type CheckOnlyInput, type CheckOnlyOutcome, type CheckEntry } from '#types/modules/checks';
import type { LedgerEntry, LockedLedger, NoteDeps, TaskDir } from '#types/modules/evidence';
import type { RouteView } from '#types/harness';
import type { Workspace } from '#types/composition';
const CHECK_LIMIT = 5;
// Chosen by the user for a route covering several iterations; below CHECK_LIMIT when only one or two are covered.
const CHECKS_PER_ITERATION = 2;

const badArgument = (message: string, field: string): AmbicodeError => new AmbicodeError('bad-argument', message, { field });

const unauthorized = (key: string, reason: string): AmbicodeError =>
  new AmbicodeError('check-only-unauthorized', `${key} was not run: ${reason}.`, { details: ["Release: configure the check's policy, or run it inside /ambicode:task."] });

/** The open route the call speaks for; `session: null` while the slug has one refuses (07-K5). */
export async function routedOf(deps: CheckDeps, task: string): Promise<Routed | null> {
  const dir = await resolveTaskDir(deps.runtime, task);
  if (deps.session === null) {
    if (liveHeads(await deps.context!.entries(task)).length > 0) {
      throw new AmbicodeError('session-unbound', `Task ${task}: this call has no route owner, so the CLI cannot tell whose route it speaks for.`, {
        details: ['Pass --task <slug> of a task with exactly one live route.'],
      });
    }
    return null;
  }
  const view = await deps.context!.open(task, deps.session);
  return view === null ? null : { view, dir };
}

export const withLedger = <T>(deps: NoteDeps, dir: TaskDir, body: (ledger: LockedLedger) => Promise<T>): Promise<T> =>
  deps.ledger !== undefined ? body(deps.ledger) : withLedgerLock(deps.runtime.fs, dir.root, () => deps.runtime.clock.now(), body);

/** Commands run in the project root; a repository-relative path names the same file from there. */
export const projectRelative = (project: ProjectConfig, file: string): string =>
  toProjectRelative(normalizeRelative(project.root), file) ?? normalizeRelative(file);

/** The check keys of a project, sorted; `command` is false for a key whose `all` and `file` are both null (it exists but cannot run); `tests` is the config's test-key marker. */
const checkKeys = (project: ProjectConfig): { key: string; all: boolean; file: boolean; command: boolean; tests: boolean }[] =>
  Object.keys(project.checks).sort().map((key) => ({ key, all: project.checks[key]!.all !== null, file: project.checks[key]!.file !== null, command: project.checks[key]!.all !== null || project.checks[key]!.file !== null, tests: project.checks[key]!.tests }));

/** The key whose command changes files: formatting is not verification, so it never counts as a runnable check. */
export const FORMAT_CHECK = 'format';

/** The checks a model may run: those with a command (or, with `form`, with that file/all form), formatting left out. */
export const runnableKeys = (project: ProjectConfig, form: 'command' | 'file' = 'command'): ReturnType<typeof checkKeys> => checkKeys(project).filter((entry) => entry[form] && entry.key !== FORMAT_CHECK);

/** What `check` will do with each runnable check: the same decision, so the listing cannot promise a run that is refused. `approval` says per form whether a run needs the user. */
export async function runnableChecks(workspace: Workspace, project: ProjectConfig): Promise<(ReturnType<typeof checkKeys>[number] & { approval: { file: boolean; all: boolean } })[]> {
  const policy = await resolvePolicyFor({ workspace, project, activity: 'task', paths: [] });
  const listed: (ReturnType<typeof checkKeys>[number] & { approval: { file: boolean; all: boolean } })[] = [];
  for (const entry of runnableKeys(project)) {
    const kindOf = (form: 'file' | 'all') => authorizeCommand({ policy, commandId: entry.key, approvalKey: checkApprovalKey(project.id, entry.key), approvals: new Set(), form }).kind;
    if (kindOf('file') !== 'refused') listed.push({ ...entry, approval: { file: entry.file && kindOf('file') === 'needs-approval', all: entry.all && kindOf('all') === 'needs-approval' } });
  }
  return listed;
}

export const stepOf = (view: RouteView): string => (view.position === 'complete' ? 'complete' : view.position);

const keyOf = (entry: LedgerEntry): readonly unknown[] => {
  const keys = (entry['values'] as { key?: unknown } | undefined)?.key;
  return Array.isArray(keys) ? keys : [];
};

/**
 * One consent check and one `declined` writer for a `propose` key (07-K2 … 07-K4): honoured runs; a bound or typed
 * decline declines; otherwise a typed `--approve` records `acting-needs-human` and the gate is raised again.
 */
async function consentForKey(
  deps: CheckDeps,
  routed: Routed,
  input: { key: string; files: readonly string[]; approve: readonly string[]; decline: readonly string[]; raisedBy?: string; raise?: boolean },
): Promise<'honoured' | 'declined' | 'waiting'> {
  const { view, dir } = routed;
  const consent = await deps.context!.consent(view, GATE, { key: input.key });
  if (consent.state === 'honoured') return 'honoured';
  const source = consent.source;
  const prints = (await deps.context!.entries(view.task)).filter((entry) => entry.kind === 'gate' && entry['gate'] === GATE && view.chainIds.includes(String(entry['route'])));
  const forKey = prints.filter((entry) => keyOf(entry).includes(input.key));
  // The gate hook records a decline as an acceptance of the option `decline`; consent calls it not-accepted.
  const answered = source !== null && (source.kind === 'declined' || source.kind === 'default-taken' || (source.kind === 'acceptance' && consent.reason === 'not-accepted'));
  const boundDecline = answered && source['reason'] !== 'acting-needs-human'
    && (forKey.some((print) => print.id === source['instance']) || source['key'] === input.key);
  return withLedger(deps, dir, async (ledger) => {
    const instance = forKey.at(-1)?.id ?? null;
    if (boundDecline) {
      // A typed --approve is recorded even when the key's question was already declined (headless default).
      if (input.approve.includes(input.key)) await ledger.append({ kind: 'declined', route: view.routeId, gate: GATE, instance, answer: 'approve', via: 'flag', reason: 'acting-needs-human', key: input.key });
      return 'declined' as const;
    }
    if (input.decline.includes(input.key)) {
      await ledger.append({ kind: 'declined', route: view.routeId, gate: GATE, instance, answer: 'decline', via: 'flag', key: input.key });
      return 'declined' as const;
    }
    if (input.approve.includes(input.key)) {
      await ledger.append({ kind: 'declined', route: view.routeId, gate: GATE, instance, answer: 'approve', via: 'flag', reason: 'acting-needs-human', key: input.key });
    }
    if (input.raise !== false) await deps.context!.raise(ledger, view, { gate: GATE, values: { key: [input.key], files: [...input.files] }, raisedBy: input.raisedBy ?? stepOf(view) });
    return 'waiting' as const;
  });
}

/** `forbid` refuses with a `check-forbidden` limit in route mode; standalone `propose` refuses (07-K1, 07-K5). */
export async function authorizeKey(
  deps: CheckDeps,
  routed: Routed | null,
  input: { policy: ResolvedPolicy; commandId: string; key: string; form: 'file' | 'all'; files: readonly string[]; approve: readonly string[]; decline: readonly string[]; raise?: boolean; consented?: boolean },
): Promise<'allowed' | 'declined' | 'waiting'> {
  const authorization = authorizeCommand({ policy: input.policy, commandId: input.commandId, approvalKey: input.key, approvals: new Set(), form: input.form });
  if (authorization.kind === 'allowed' || (authorization.kind === 'needs-approval' && input.consented === true && authorization.action !== 'propose')) return 'allowed';
  if (authorization.kind === 'refused') {
    if (routed !== null) {
      await withLedger(deps, routed.dir, (ledger) => ledger.append({ kind: 'limit', route: routed.view.routeId, which: 'check-forbidden', count: 1, step: stepOf(routed.view), key: input.key }));
    }
    throw unauthorized(input.key, authorization.reason);
  }
  if (routed === null) throw unauthorized(input.key, `${authorization.reason}, and no route on this task can carry the user's answer`);
  const consent = await consentForKey(deps, routed, input);
  return consent === 'honoured' ? 'allowed' : consent;
}

/** One `change` window of an unnamed route spans every covered iteration, so its limit is a fixed number per iteration, not per window. */
async function limitFor(deps: CheckDeps, routed: Routed): Promise<number> {
  const { view } = routed;
  if (stepOf(view) !== 'change') return CHECK_LIMIT;
  const entries = (await deps.context!.entries(view.task)).filter((entry) => entry['route'] === view.routeId || entry.id === view.routeId);
  const named = (entries.find((entry) => entry.kind === 'route')?.['args'] as { iteration?: unknown } | undefined)?.iteration;
  const start = entries.find((entry) => entry.kind === 'step' && entry['step'] === 'start');
  if (typeof named === 'number' || typeof start?.['iteration'] !== 'number') return CHECK_LIMIT;
  const through = typeof start['through'] === 'number' ? start['through'] : start['iteration'];
  return CHECKS_PER_ITERATION * (through - start['iteration'] + 1);
}

/** The count is of every key of the phase; the refusal is recorded once per refused key, so each key left unrun is named. */
async function limitReached(deps: CheckDeps, routed: Routed, phase: string, key: string, asked: readonly string[]): Promise<number | null> {
  const { view } = routed;
  const window = cycleEntries(await deps.context!.window(view, stepOf(view)));
  const runs = window.filter((entry) => entry.kind === 'check' && entry['phase'] === phase).length;
  const limit = await limitFor(deps, routed);
  if (runs < limit) return null;
  if (!window.some((entry) => entry.kind === 'limit' && entry['which'] === 'check' && entry['phase'] === phase && entry['key'] === key)) {
    // What stays unproven: the refused key on the union of the files it ran on in this window and the files it asked for (none when any of them is the whole project).
    const ran = window.filter((entry) => entry.kind === 'check' && entry['phase'] === phase && entry['key'] === key).map((entry) => (Array.isArray(entry['files']) ? entry['files'] as string[] : []));
    const lists = [...ran, [...asked]];
    const files = lists.some((list) => list.length === 0) ? [] : [...new Set(lists.flat())];
    await withLedger(deps, routed.dir, (ledger) => ledger.append({ kind: 'limit', route: view.routeId, which: 'check', count: limit, step: stepOf(view), phase, key, files }));
  }
  return limit;
}

/** Exits where the shell never started the command: POSIX sh 127 (not found) and 126 (not executable), cmd.exe 9009 (not recognised). Verified for 127 and 126 with `sh -c`; 9009 is documented cmd behaviour, not run on macOS. */
const SHELL_COULD_NOT_START = [127, 126, 9009];

/** Whether the exit says the shell never started the command: the run proves nothing and is a gap, never a failure of the code. skills/review/scripts/brief.mjs mirrors this list. */
export const didNotStart = (exit: number): boolean => SHELL_COULD_NOT_START.includes(exit);

/** What exit proves a phase: a red run proves a test fails before the change, every other phase proves it passes; a command the shell could not start proves none. */
export const proves = (phase: string, exit: number): boolean => !didNotStart(exit) && (phase === 'red' ? exit !== 0 : exit === 0);

/** The tests the tests step recorded: the newest proven red run per key and files; a run that did not start leaves an earlier proven one standing. */
export const redRuns = (chain: readonly LedgerEntry[]): LedgerEntry[] => {
  const newest = new Map<string, LedgerEntry>();
  for (const entry of chain) if (entry.kind === 'check' && entry['phase'] === 'red' && proves('red', Number(entry['exit']))) newest.set(`${String(entry['key'])} ${JSON.stringify(entry['files'])}`, entry);
  return [...newest.values()];
};

/** The one line that names a check run's output file, from its ledger entry. skills/review/scripts/brief.mjs prints the same form: a skill script is plain ESM and cannot import from src. */
export const outputPointer = (entry: Readonly<Record<string, unknown>>): string =>
  `exit ${String(entry['exit'])}; ${String(entry['bytes'])} bytes of output in ${String(entry['output'])}`;

/** `{file}` becomes the quoted files, space-joined: one run, one exit, one ledger entry for the whole selection. */
export const commandFor = (template: string, files: readonly string[]): string => template.replaceAll('{file}', files.map(shellQuote).join(' '));

async function repositoryFile(workspace: Workspace, file: string): Promise<string> {
  let found = await toRepositoryRelative(workspace, file);
  const { runtime, repositoryRoot } = workspace;
  // `cwd` moves into the task's repository, so a path typed from the shell's directory (`repo/src/a.js`) is read from there.
  if (runtime.invokedFrom !== undefined && !(await runtime.fs.exists(path.join(repositoryRoot, found)))) {
    const typed = await toRepositoryRelative({ ...workspace, runtime: { ...runtime, cwd: runtime.invokedFrom } }, file);
    if (await runtime.fs.exists(path.join(repositoryRoot, typed))) found = typed;
  }
  if (found === '' || found === '..' || found.startsWith('../')) throw badArgument(`--file ${file} is outside the repository.`, 'file');
  return found;
}

/** Stdout then stderr, whole, in one file per run (`<key>_<n>.log`, n counting the key's earlier entries of that kind): the entry and every text that names the run carry the path, not a slice of the output. */
export const appendWithOutput = (deps: NoteDeps, dir: TaskDir, kind: 'check' | 'format', key: string, output: string, fields: Record<string, unknown>): Promise<LedgerEntry> =>
  withLedger(deps, dir, async (ledger) => {
    const read = await ledger.read();
    const runs = read.state === 'ok' ? read.entries.filter((earlier) => earlier.kind === kind && earlier['key'] === key).length : 0;
    await deps.runtime.fs.mkdirp(path.join(dir.root, 'checks'));
    const written = await writeUniqueFile(deps.runtime.fs, path.join(dir.root, 'checks', `${key.replace(/[^A-Za-z0-9_-]/g, '-')}_${runs + 1}`), '.log', output);
    return ledger.append({ kind, ...fields, output: toPosix(path.relative(dir.repositoryRoot, written)), bytes: Buffer.byteLength(output) });
  });

/** The project's command for the check, in its `file` form when files are given; refuses a missing key or a missing form. */
function commandTemplate(project: ProjectConfig, name: string, withFiles: boolean): string {
  const spec = project.checks[name];
  const configured = checkKeys(project).map((entry) => (entry.command ? entry.key : `${entry.key} (no command)`)).join(', ') || 'none';
  if (spec === undefined) throw badArgument(`Project "${project.id}" has no check "${name}"; configured: ${configured}.`, 'name');
  const template = withFiles ? spec.file : spec.all;
  if (template === null) {
    throw badArgument(`Project "${project.id}" check "${name}" has no ${withFiles ? '`file`' : '`all`'} command, so it cannot run${withFiles ? ' on --file' : ' without --file'}.`, withFiles ? 'file' : 'name');
  }
  return template;
}

/** Files in several projects run the key once per project, each on its own files, and every project must be able to run it before any does; a file in no project stays one request, which refuses as ambiguous. */
export async function splitByProject(deps: CheckDeps, input: CheckOnlyInput): Promise<CheckOnlyInput[]> {
  if (input.project !== null || input.files.length === 0) return [input];
  const workspace = await openWorkspace(deps.runtime);
  const owners = await Promise.all(input.files.map(async (file) => projectForPath(workspace.config, await repositoryFile(workspace, file))?.id ?? null));
  if (owners.includes(null) || new Set(owners).size === 1) return [input];
  const split = [...new Set(owners as string[])].sort().map((id) => ({ ...input, project: id, files: input.files.filter((_, index) => owners[index] === id) }));
  for (const each of split) commandTemplate(projectById(workspace.config, each.project!), input.name, true);
  return split;
}

export async function runCheckOnly(deps: CheckDeps, input: CheckOnlyInput): Promise<CheckOnlyOutcome> {
  if (input.phase !== 'green' && input.phase !== 'red') throw badArgument('"check" runs only --phase red or green.', 'phase');

  const workspace = await openWorkspace(deps.runtime);
  const files = await Promise.all(input.files.map((file) => repositoryFile(workspace, file)));
  const project = projectForRequest(workspace.config, input.project, files);
  for (const file of files) {
    const owner = projectForPath(workspace.config, file);
    if (owner?.id !== project.id) throw badArgument(`--file ${file} belongs to ${owner === null ? 'no project' : `project "${owner.id}"`}, not "${project.id}"; run the check under its own project.`, 'file');
  }
  const template = commandTemplate(project, input.name, files.length > 0);
  if (input.phase === 'red' && !project.checks[input.name]!.tests) throw badArgument(`Project "${project.id}" check "${input.name}" is not a test key (\`tests: true\`): the red phase proves tests, so it runs only a test key.`, 'name');
  const routed = await routedOf(deps, input.task);
  // The pack's commandPolicy names the check by its config name (`unit`, `e2e`), so the check name is the command id.
  const key = checkApprovalKey(project.id, input.name);
  const reached = routed === null ? null : await limitReached(deps, routed, input.phase, key, files);
  if (reached !== null) {
    throw new AmbicodeError('check-limit', `${reached} ${input.phase} checks already ran in this step; nothing was run.`, {
      details: [`Release: state the gap in the report; route next --task ${input.task}`],
    });
  }

  const policy = await resolvePolicyFor({ workspace, project, activity: 'task', paths: files });
  const form = files.length > 0 ? 'file' : 'all';
  const decision = await authorizeKey(deps, routed, { policy, commandId: input.name, key, form, files, approve: input.approve, decline: input.decline, ...(input.raise === undefined ? {} : { raise: input.raise }), ...(input.consented === true ? { consented: true } : {}) });
  if (decision === 'waiting') return { outcome: 'waiting', gate: GATE, key };
  if (decision === 'declined') return { outcome: 'declined', key };

  const dir = routed?.dir ?? (await resolveTaskDir(deps.runtime, input.task));
  const result = await runOne({
    runner: deps.runtime.runner, clock: deps.runtime.clock, repositoryRoot: workspace.repositoryRoot, project,
    command: commandFor(template, files.map((file) => projectRelative(project, file))), timeoutSeconds: workspace.config.skills.task.checkTimeoutSeconds,
  });
  const step = routed === null ? null : stepOf(routed.view);
  const route = routed === null ? {} : { route: routed.view.routeId };
  // key and files let the report drop this gap only for a later pass of the same check that covers these files.
  const unproven = (which: string, cause: string) =>
    routed === null ? Promise.resolve() : withLedger(deps, dir, (ledger) => ledger.append({ kind: 'limit', ...route, which, count: 1, step, cause, key, files }).then(() => undefined));

  if (result.exitCode === null) {
    await unproven(`${input.phase}-unproven`, 'not-run');
    return { outcome: 'not-run', key, status: result.status === 'timed-out' ? 'timeout' : 'spawn-failed', detail: result.detail ?? 'the check did not run' };
  }

  // A command the shell could not start has no cause in its output; a failed one carries its last line, so no reader opens the log for it.
  const lastLine = result.exitCode === 0 || didNotStart(result.exitCode) ? undefined : lastLineOf(result.output);
  const entry = await appendWithOutput(deps, dir, 'check', key, result.output, {
    ...route, key, files, exit: result.exitCode, phase: input.phase, ms: result.ms, ...(lastLine === undefined ? {} : { lastLine }), ...(deps.session === null ? {} : { session: deps.session }),
  }) as CheckEntry;
  // An exit the phase does not prove is recorded as a gap, never as proof.
  const cause = proves(input.phase, result.exitCode) ? null : SHELL_COULD_NOT_START.includes(result.exitCode) ? 'not-run' : input.phase === 'red' ? 'zero-exit' : 'nonzero-exit';
  if (cause !== null) await unproven(`${input.phase}-unproven`, cause);
  return { outcome: 'ran', entry, proof: cause === null ? { proven: true } : { proven: false, cause } };
}
