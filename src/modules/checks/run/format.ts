import path from 'node:path';
import { openWorkspace, projectForPath } from '#modules/config/workspace';
import type { ProjectConfig } from '#types/modules/config';
import { resolvePolicyFor } from '#modules/policy/resolve-for';
import { authorizeCommand } from '../selection/authorize.ts';
import { appendWithOutput, authorizeKey, commandFor, FORMAT_CHECK, projectRelative, routedOf, withLedger } from './check-command.ts';
import { runOne } from './run.ts';
import { hashFiles } from '../workspace/mutations.ts';
import { baselineOf, touchedSet } from '../workspace/baseline.ts';
import { resolveTaskDir } from '#modules/evidence/task/task-dir';
import type { CheckDeps, FormatEntry } from '#types/modules/checks';

/** One `format` entry per project in the touched set (07-F1 … 07-F3). */
export async function runFormat(deps: CheckDeps, input: { task: string; waiting: { key: string; files: string[] }[] }): Promise<FormatEntry[]> {
  const workspace = await openWorkspace(deps.runtime);
  const routed = await routedOf(deps, input.task);
  const baseline = await baselineOf(deps, input.task, routed?.view.chainIds ?? null);
  const { touched } = await touchedSet(deps.runtime, baseline ?? { head: null, dirty: [] });
  const groups = new Map<string, { project: ProjectConfig; files: string[] }>();
  for (const file of touched) {
    // A deleted file has nothing to format, and a formatter given its path fails on the path (scope.ts skips it the same way).
    if (!(await deps.runtime.fs.exists(path.join(workspace.repositoryRoot, file)))) continue;
    const project = projectForPath(workspace.config, file);
    if (project === null) continue;
    const group = groups.get(project.id) ?? { project, files: [] };
    group.files.push(file);
    groups.set(project.id, group);
  }

  const dir = routed?.dir ?? (await resolveTaskDir(deps.runtime, input.task));
  const route = routed === null ? {} : { route: routed.view.routeId };
  const append = (fields: Omit<FormatEntry, 'id' | 'at' | 'kind' | 'route' | 'session'>) =>
    withLedger(deps, dir, (ledger) => ledger.append({ kind: 'format', ...route, ...fields, ...(deps.session === null ? {} : { session: deps.session }) })) as Promise<FormatEntry>;
  // Every key is decided before any is written or run: the questions are asked one per print, and a key run earlier would run again on the re-entry after the next answer.
  const plan: { project: ProjectConfig; files: string[]; key: string; template: string | null; outcome: 'unconfigured' | 'refused' | null }[] = [];
  for (const { project, files } of [...groups.values()].sort((a, b) => a.project.id.localeCompare(b.project.id))) {
    const key = `${project.id}/format`;
    const template = project.checks[FORMAT_CHECK]?.file ?? null;
    if (template === null) {
      plan.push({ project, files, key, template, outcome: 'unconfigured' });
      continue;
    }
    const policy = await resolvePolicyFor({ workspace, project, activity: 'task', paths: files });
    if (authorizeCommand({ policy, commandId: FORMAT_CHECK, approvalKey: key, approvals: new Set(), form: 'file' }).kind === 'refused') {
      plan.push({ project, files, key, template, outcome: 'refused' });
      continue;
    }
    // The task route's code step prints the gate through the engine, so the questions are collected, not raised here.
    const decision = await authorizeKey(deps, routed, { policy, commandId: FORMAT_CHECK, key, form: 'file', files, approve: [], decline: [], raise: false });
    if (decision === 'waiting') input.waiting.push({ key, files });
    else plan.push({ project, files, key, template, outcome: decision === 'declined' ? 'refused' : null });
  }
  const entries: FormatEntry[] = [];
  if (input.waiting.length > 0) return entries;
  for (const { project, files, key, template, outcome: skipped } of plan) {
    if (skipped !== null || template === null) {
      entries.push(await append({ key, files: [], exit: null, outcome: skipped ?? 'unconfigured' }));
      continue;
    }
    const relative = files.map((file) => projectRelative(project, file));
    const hashes = () => hashFiles(deps.runtime.fs, workspace.repositoryRoot, files);
    const before = await hashes();
    const result = await runOne({
      runner: deps.runtime.runner, clock: deps.runtime.clock, repositoryRoot: workspace.repositoryRoot, project,
      command: commandFor(template, relative), timeoutSeconds: workspace.config.skills.task.checkTimeoutSeconds,
    });
    const after = await hashes();
    const changed = files.filter((file) => before.get(file) !== after.get(file));
    const fields = { key, files: changed, exit: result.exitCode, outcome: result.exitCode === 0 ? 'formatted' : 'failed', ...(deps.session === null ? {} : { session: deps.session }), ...route };
    // A command that never started has no output to keep: the entry says why instead. A timeout or a signal kill (exit null, status failed) started, so it keeps its output.
    entries.push((result.status === 'error'
      ? await withLedger(deps, dir, (ledger) => ledger.append({ kind: 'format', ...fields, detail: result.detail ?? 'the formatter did not run' }))
      : await appendWithOutput(deps, dir, 'format', key, result.output, result.exitCode === null ? { ...fields, detail: result.status === 'timed-out' ? 'the formatter timed out' : 'the formatter was killed by a signal' } : fields)) as FormatEntry);
  }
  return entries;
}
