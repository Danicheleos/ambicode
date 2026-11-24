import { parseArgs } from '#util/args';
import { startTarget } from '#composition/start';
import type { SessionRepository } from '#types/composition';
import type { HookInput, RouteHookDeps } from '#types/hook';
import { liveRouteOf, markStepDelivered, namesTask, sessionRouteOf } from '#harness/session/active-route';
import { claimAdvance, releaseAdvance } from '#platform/claude/hook-state';
import { answersOf } from '#harness/definition/flags';
import { isAmbicodeError } from '#util/errors';
import { dirKindFor } from '#types/defaults';
import { readLedger } from '#platform/ledger/ledger';
import { taskDirFor } from '#modules/evidence/task/task-dir';
import { shown } from '#modules/evidence/notes';
import { ROUTE_START_OPTIONS } from '#types/cli';
import type { Runtime } from '#types/composition';

const LAUNCH = /^\/ambicode:(\w+)\b([\s\S]*)$/;

/** Known `route start` options before and after the request; the request stays as typed, quotes kept (they mark UI text). */
export function splitLaunch(rest: string): { args: string[]; text: string } {
  const takesValue = new Set<string>([...ROUTE_START_OPTIONS.values, ...ROUTE_START_OPTIONS.repeated]);
  const known = new Set<string>([...takesValue, ...ROUTE_START_OPTIONS.flags]);
  const tokens = [...rest.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((match) => ({ raw: match[0], value: match[1] ?? match[2] ?? match[3] ?? '', at: match.index }));
  /** The token count of an option run from `from` (stopping at the first non-option), and whether it reached the end. */
  const options = (from: number): { end: number; complete: boolean } => {
    let index = from;
    while (index < tokens.length) {
      const name = /^--([\w-]+)(=|$)/.exec(tokens[index]!.raw);
      if (name === null || !known.has(name[1]!)) return { end: index, complete: false };
      index += name[2] === '' && takesValue.has(name[1]!) ? 2 : 1;
    }
    return { end: Math.min(index, tokens.length), complete: index <= tokens.length };
  };
  const lead = options(0).end;
  let tail = lead;
  while (tail < tokens.length && !options(tail).complete) tail += 1;
  const take = (from: number, to: number): string[] => tokens.slice(from, to).map((token) => token.value);
  const text = lead >= tokens.length ? '' : rest.slice(tokens[lead]!.at, tail < tokens.length ? tokens[tail]!.at : rest.length).trim();
  return { args: [...take(0, lead), ...take(tail, tokens.length)], text };
}

/** `/ambicode:<skill> …` with a shipped route starts it; the first step comes back as context (03-H3). */
export async function launchRoute(runtime: Runtime, input: HookInput, deps: RouteHookDeps, found: SessionRepository): Promise<string | null> {
  if (input.agent_id !== undefined) return null;
  const match = LAUNCH.exec((input.prompt ?? '').trim());
  if (match === null || deps.routes.route(match[1]!) === null) return null;
  const skill = match[1]!;
  const rest = match[2]!.trim();
  if (typeof found === 'string') return `AMBICODE could not start the ${skill} route: ${found}.`;
  const launch = splitLaunch(rest);
  try {
    const parsed = parseArgs('route start', launch.args, ROUTE_START_OPTIONS);
    const task = parsed.value('task');
    const project = parsed.value('project');
    const plan = parsed.value('plan');
    const target = startTarget(skill, parsed);
    const message = await deps.engine.start({
      skill,
      ...(target === undefined ? {} : { target }),
      text: launch.text,
      requirements: parsed.all('requirement'),
      ...(task === null ? {} : { task }),
      ...(project === null ? {} : { project }),
      ...(plan === null ? {} : { plan }),
      headless: parsed.flag('headless'),
      answers: answersOf(parsed),
      // A session above the repository passes its directory, where a relative --plan was typed; inside the repository the root stays, as plan paths are printed repository-relative.
      cwd: found.where === '.' ? found.repositoryRoot : input.cwd ?? found.repositoryRoot,
      session: input.session_id,
      channel: 'hook',
      ...(input.scratchpad_dir === undefined ? {} : { scratchpadDir: input.scratchpad_dir }),
    });
    return message.text;
  } catch (error) {
    if (!isAmbicodeError(error)) throw error;
    return `AMBICODE could not start the ${skill} route: ${error.code}: ${error.message}${error.details.length === 0 ? '' : `\n${error.details.join('\n')}`}`;
  }
}

/** The route's step was not delivered since the last reset (a resume, a compaction): deliver it again, once (03-H4). */
export async function reinjectRoute(runtime: Runtime, input: HookInput, deps: RouteHookDeps, found: SessionRepository): Promise<string | null> {
  if (input.agent_id !== undefined) return null;
  if (typeof found === 'string') return null;
  const active = await liveRouteOf(runtime.fs, found.repositoryRoot, input.session_id);
  if (active === null) return null;
  const message = await deps.engine.deliver(active.task, input.scratchpad_dir);
  if (message === null) return null;
  return (await markStepDelivered(runtime.fs, { session: input.session_id, scratchpad: input.scratchpad_dir, routeId: active.routeId, position: message.position })) ? message.text : null;
}

/**
 * The route advances when the implementer returns (here, and in SubagentStop), so main gets the step it reached from here, not from a turn of its own (every main
 * turn re-reads a context of ~300k). When that call ended the route (the launch prompt names its task), the report the route's finish
 * saved is all that is left: main answers with its pointer and runs nothing.
 */
export async function implementerReturned(runtime: Runtime, input: HookInput, deps: RouteHookDeps, found: SessionRepository): Promise<string | null> {
  if (input.agent_id !== undefined || typeof found === 'string') return null;
  const active = await sessionRouteOf(runtime.fs, found.repositoryRoot, input.session_id);
  if (active === null) return null;
  if (!active.live) {
    if (!namesTask(String(input.tool_input?.['prompt'] ?? ''), active.task)) return null;
    const dir = taskDirFor(found.repositoryRoot, active.task, found.where, dirKindFor(active.skill));
    const entries = await readLedger(runtime.fs, dir.root).catch(() => []);
    const report = entries.findLast((entry) => entry.kind === 'note' && entry['note'] === 'report' && entry['route'] === active.routeId);
    const at = report === undefined ? '' : shown(dir, String(report['path']));
    return report === undefined ? null : `The route ended and its report is saved at ${at}. Your whole reply is this one line, nothing before or after it, and no command or file read: Task report: ${at}`;
  }
  let message = await deps.engine.deliver(active.task, input.scratchpad_dir);
  if (message === null) return null;
  // The implementer runs no `route next`: the step it was launched on is the step still open, and redelivering it made main relaunch the same brief (a measured run: a second implementer, $.19). Its return is the advance.
  if (String(input.tool_input?.['prompt'] ?? '').includes(`work-${message.position}.md`)) {
    const open = deps.routes.route(active.skill)?.steps.find((step) => step.id === message?.position);
    // A step with produces left unmet (the test-writer's check{red}) is the agent's to finish: advancing would burn its repeat limit.
    if (open === undefined || open.produces.length > 0) return `The subagent returned without finishing step ${message.position}. Do not launch it again. Run \`node "${runtime.pluginRoot}/scripts/ambicode.mjs" route next --task ${active.task}\` yourself; the step prints what is missing.`;
    const agent = (input.tool_response as { agentId?: unknown } | null | undefined)?.agentId;
    // One advance per launch: without the agent's id, or when SubagentStop took it first, this only delivers (a later round's step is then the open one).
    if (typeof agent === 'string' && (await claimAdvance(runtime.fs, input.session_id, agent))) {
      try {
        message = await deps.engine.advance({ task: active.task, cause: 'route-next', ...(input.scratchpad_dir === undefined ? {} : { scratchpadDir: input.scratchpad_dir }) });
      } catch (error) {
        await releaseAdvance(runtime.fs, input.session_id, agent);
        throw error;
      }
    }
  }
  await markStepDelivered(runtime.fs, { session: input.session_id, scratchpad: input.scratchpad_dir, routeId: active.routeId, position: message.position });
  return message.text;
}
