import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { dirKindFor } from '#types/defaults';
import { createRuntime } from '#composition/root';
import { EMPTY_HOOK_OUTPUT, HookInput, type AdditionalContextHookOutput, type RouteHookDeps, type HookDeps } from '#types/hook';
import { askedKeys } from '#modules/requirements/envelope/envelope';
import { captureRequirement } from '#modules/requirements/capture/capture';
import { liveRouteOf } from '#harness/session/active-route';
import { isTaskWorker } from '#harness/engine/subagent-stop';
import { openRouteView } from '#harness/engine/context';
import { createApp } from '#composition/app';
import { findSessionRepository } from '#platform/git/session-repository';
import { withLedgerLock } from '#platform/ledger/ledger-lock';
import { taskDirFor } from '#modules/evidence/task/task-dir';
import { answerGates } from './gate-answer.ts';
import { implementerReturned, launchRoute, reinjectRoute } from './prompt-launch.ts';
import { isReviewer, reviewerSendBack } from './reviewer-send-back.ts';
import { loadConfig } from '#modules/config/load';
import { dropIgnoredGlobResults, type GlobResponse } from '#modules/search/glob-ignored';
import { readSessionContract } from '#modules/policy/packs/shared-contract';
import { cleanupSessionState, clearBackgroundAgent, deliverOnce, hookStateBaseDir, markBackgroundAgent, resetDelivered } from '#platform/claude/hook-state';
import { isAmbicodeError } from '#util/errors';
import type { AmbicodeConfig } from '#types/modules/config';
import type { Runtime, SessionRepository } from '#types/composition';
import type { RouteArgs } from '#types/harness';

function defaultHookDeps(runtime: Runtime): HookDeps {
  let loaded: Promise<RouteHookDeps> | undefined;
  return {
    // The hook process cwd is wherever the session started, often above the repository; the engine reads config from `cwd`.
    load: (repositoryRoot) => {
      loaded ??= createRuntime({ ...runtime, cwd: repositoryRoot ?? runtime.cwd }).then(createApp).then(({ routes, engine }) => ({ routes, engine }));
      return loaded;
    },
  };
}

const repositoryOf = (runtime: Runtime, input: HookInput): Promise<SessionRepository> => findSessionRepository(runtime, input.cwd ?? runtime.cwd);

const loadFor = (deps: HookDeps, found: SessionRepository): Promise<RouteHookDeps> => deps.load(typeof found === 'string' ? null : found.repositoryRoot);

const stateDir = (runtime: Runtime, input: HookInput): string => hookStateBaseDir(runtime.fs, input.session_id, input.scratchpad_dir);

/**
 * Never throws: any failure is a no-op, and only `Stop` and the reviewer's `SubagentStop` ever answer a block. The reason goes to stderr, and into the ledger of the session's live route, so a no-op leaves a trace.
 */
export async function runHook(runtime: Runtime, rawStdin: string, injected?: HookDeps): Promise<unknown> {
  const deps = injected ?? defaultHookDeps(runtime);
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawStdin);
  } catch {
    process.stderr.write('ambicode hook: stdin is not JSON\n');
    return EMPTY_HOOK_OUTPUT;
  }
  const result = HookInput.safeParse(parsed);
  if (!result.success) {
    process.stderr.write(`ambicode hook: input rejected: ${result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}\n`);
    return EMPTY_HOOK_OUTPUT;
  }
  const input = result.data;

  try {
    switch (input.hook_event_name) {
      case 'SessionStart':
      case 'PostCompact': {
        // PostCompact has no `hookSpecificOutput` variant in Claude Code's schema (returning one fails
        // validation), so the next `UserPromptSubmit` redelivers the contract instead.
        await resetDelivered(runtime.fs, stateDir(runtime, input));
        return EMPTY_HOOK_OUTPUT;
      }
      case 'UserPromptSubmit': {
        const base = stateDir(runtime, input);
        const routed = await promptContext(runtime, input, deps);
        if (routed === null) return EMPTY_HOOK_OUTPUT;
        const contract = (await deliverSharedContract(runtime, input, base)) as {
          hookSpecificOutput?: { additionalContext: string };
        };
        const context = [contract.hookSpecificOutput?.additionalContext, routed].filter(Boolean).join('\n\n');
        return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: context } };
      }
      case 'Stop': {
        const found = await repositoryOf(runtime, input);
        return (await (await loadFor(deps, found)).engine.stopHook(input, found)) ?? EMPTY_HOOK_OUTPUT;
      }
      case 'SubagentStop': {
        // A reviewer sent back keeps running, so it is still the background agent the marker names.
        if (isReviewer(input.agent_type)) {
          const sent = await reviewerSendBack(runtime, input, await repositoryOf(runtime, input));
          if (sent !== null) return sent;
        }
        if (input.agent_id !== undefined) await clearBackgroundAgent(runtime.fs, input.session_id, input.agent_id);
        if (isTaskWorker(input.agent_type)) {
          const found = await repositoryOf(runtime, input);
          await (await loadFor(deps, found)).engine.subagentStopHook(input, found);
        }
        return EMPTY_HOOK_OUTPUT;
      }
      case 'SessionEnd': {
        const base = stateDir(runtime, input);
        await cleanupSessionState(runtime.fs, base);
        await cleanupSessionState(runtime.fs, hookStateBaseDir(runtime.fs, input.session_id));
        return EMPTY_HOOK_OUTPUT;
      }
      case 'PreToolUse':
        return await handlePreToolUse(runtime, input);
      case 'PostToolUse':
        return await handlePostToolUse(runtime, input, deps);
      default:
        return EMPTY_HOOK_OUTPUT;
    }
  } catch (error) {
    await recordHookFailure(runtime, input, error);
    return EMPTY_HOOK_OUTPUT;
  }
}

/** The failure goes to stderr, and a live route keeps it in its ledger, where the report lists it; this runs in the catch, so it never throws. */
async function recordHookFailure(runtime: Runtime, input: HookInput, error: unknown): Promise<void> {
  process.stderr.write(`ambicode hook ${input.hook_event_name}: ${error instanceof Error ? (error.stack ?? error.message).split('\n').slice(0, 3).join(' | ') : String(error)}\n`);
  const message = error instanceof Error ? error.message : String(error);
  try {
    const found = await repositoryOf(runtime, input);
    if (typeof found === 'string') return;
    const active = await liveRouteOf(runtime.fs, found.repositoryRoot, input.session_id);
    if (active === null) return;
    const dir = taskDirFor(found.repositoryRoot, active.task, '.', dirKindFor(active.skill));
    await withLedgerLock(runtime.fs, dir.root, () => runtime.clock.now(), (ledger) => ledger.append({ kind: 'limit', route: active.routeId, which: 'hook-error', count: 1, event: input.hook_event_name, message }));
  } catch (inner) {
    process.stderr.write(`ambicode hook ${input.hook_event_name}: failure not recorded, ${inner instanceof Error ? inner.message : String(inner)}\n`);
  }
}

async function deliverSharedContract(
  runtime: Runtime,
  input: HookInput,
  baseDir: string,
): Promise<unknown> {
  const contract = await readSessionContract(runtime.fs, runtime.pluginRoot);
  // Still consulted after a reset: two events can reach it together (a `SessionStart` matcher firing alongside a resume).
  if (!(await deliverOnce(runtime.fs, baseDir, `contract-${input.agent_id ?? 'main'}`, `${contract.reference}:${contract.contentHash}`))) return EMPTY_HOOK_OUTPUT;

  const output: AdditionalContextHookOutput = {
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: contract.content.trimEnd(),
    },
  };
  return output;
}

/** A route launch first, then re-injection of the active route's step. */
async function promptContext(runtime: Runtime, input: HookInput, deps: HookDeps): Promise<string | null> {
  const prompt = (input.prompt ?? '').trim();
  if (/^\/ambicode:\w+/.test(prompt)) {
    const found = await repositoryOf(runtime, input);
    return launchRoute(runtime, input, await loadFor(deps, found), found);
  }
  if (input.agent_id !== undefined) return null;
  const found = await repositoryOf(runtime, input);
  if (typeof found === 'string' || (await liveRouteOf(runtime.fs, found.repositoryRoot, input.session_id)) === null) return null;
  return reinjectRoute(runtime, input, await deps.load(found.repositoryRoot), found);
}

/** The requirement an MCP read returned, recorded for the active route; a call with no route costs one file read (03-H6). */
async function captureForRoute(runtime: Runtime, input: HookInput, deps: HookDeps): Promise<void> {
  if (input.agent_id !== undefined) return;
  const found = await repositoryOf(runtime, input);
  if (typeof found === 'string') return;
  const active = await liveRouteOf(runtime.fs, found.repositoryRoot, input.session_id);
  if (active === null) return;
  const routeRuntime = await createRuntime({ ...runtime, cwd: found.repositoryRoot });
  const { routes } = await deps.load(found.repositoryRoot);
  const view = await openRouteView(routeRuntime, routes, active.task, input.session_id);
  if (view === null) return;
  const dir = taskDirFor(found.repositoryRoot, active.task, '.', dirKindFor(active.skill));
  await withLedgerLock(runtime.fs, dir.root, () => runtime.clock.now(), async (ledger) => {
    const read = await ledger.read();
    const head = read.state === 'ok' ? read.entries.find((entry) => entry.id === view.routeId) : undefined;
    await captureRequirement(input, { runtime: routeRuntime, dir, ledger, view, asked: askedKeys((head?.['args'] ?? { requirements: [], text: '' }) as Pick<RouteArgs, 'requirements' | 'text'>, read.state === 'ok' ? read.entries.filter((entry) => entry['route'] === view.routeId) : []) });
  });
}

/** The config entry whose `model` and `effort` each `ambicode:*` subagent launches with. */
const AGENT_RUN: Record<string, (skills: AmbicodeConfig['skills']) => { model: string; effort: string }> = {
  implementer: (skills) => skills.task,
  'test-writer': (skills) => skills.task,
  reviewer: (skills) => skills.review,
  'plan-critic': (skills) => skills.plan,
  scout: (skills) => skills.init.scout,
};

/** Proven on Claude Code 2.1.353: `updatedInput` with no `permissionDecision` changes the subagent's model and effort and leaves the user's permission prompts as they are. */
async function handlePreToolUse(runtime: Runtime, input: HookInput): Promise<unknown> {
  if (input.tool_name !== 'Agent' && input.tool_name !== 'Task') return EMPTY_HOOK_OUTPUT;
  const subagent = input.tool_input?.['subagent_type'];
  const agent = typeof subagent === 'string' && subagent.startsWith('ambicode:') ? subagent.slice('ambicode:'.length) : undefined;
  if (agent === undefined || !Object.hasOwn(AGENT_RUN, agent)) return EMPTY_HOOK_OUTPUT;
  const found = await repositoryOf(runtime, input);
  if (typeof found === 'string') return EMPTY_HOOK_OUTPUT;
  let skills: AmbicodeConfig['skills'];
  try {
    skills = (await loadConfig(runtime.fs, found.repositoryRoot)).config.skills;
  } catch (error) {
    if (!isAmbicodeError(error)) throw error;
    // Init launches the scout before it rewrites a config that does not load (old schemaVersion), so the scout takes the template's default.
    if (agent === 'scout' && error.code !== 'config-missing') await recordHookFailure(runtime, input, error);
    if (agent === 'scout') skills = (parseYaml(await runtime.fs.readText(path.join(runtime.pluginRoot, 'templates', 'config.yaml'))) as { skills: AmbicodeConfig['skills'] }).skills;
    else if (error.code === 'config-missing') return EMPTY_HOOK_OUTPUT;
    else throw error;
  }
  const { model, effort } = AGENT_RUN[agent]!(skills);
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...input.tool_input, model, effort } } };
}

async function handlePostToolUse(runtime: Runtime, input: HookInput, deps: HookDeps): Promise<unknown> {
  if (input.tool_name === 'AskUserQuestion') {
    const found = await repositoryOf(runtime, input);
    const context = await answerGates(runtime, input, await loadFor(deps, found), found);
    return context === null ? EMPTY_HOOK_OUTPUT : { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: context } };
  }
  if (input.tool_name === 'Agent' || input.tool_name === 'Task') {
    // Recorded from a real headless session: the hook gets the structured result {isAsync, status: 'async_launched', agentId}, not the
    // "Async agent launched" text the model reads. The text regex never matched, so no marker was ever written.
    const response = input.tool_response as { status?: unknown; agentId?: unknown } | null | undefined;
    const id = response?.status === 'async_launched' && typeof response.agentId === 'string' ? response.agentId : undefined;
    if (id !== undefined) await markBackgroundAgent(runtime.fs, input.session_id, id, runtime.clock.now());
    else if (isTaskWorker(input.tool_input?.['subagent_type'] as string | undefined)) {
      const found = await repositoryOf(runtime, input);
      const context = await implementerReturned(runtime, input, await loadFor(deps, found), found);
      if (context !== null) return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: context } };
    }
    return EMPTY_HOOK_OUTPUT;
  }
  if (input.tool_name === 'Glob') return await filterGlob(runtime, input);
  if (input.tool_name === 'WebFetch' || input.tool_name?.startsWith('mcp__')) {
    await captureForRoute(runtime, input, deps);
    return EMPTY_HOOK_OUTPUT;
  }
  return EMPTY_HOOK_OUTPUT;
}

async function filterGlob(runtime: Runtime, input: HookInput): Promise<unknown> {
  const response = input.tool_response as GlobResponse | undefined;
  if (!Array.isArray(response?.filenames)) return EMPTY_HOOK_OUTPUT;
  const found = await repositoryOf(runtime, input);
  if (typeof found === 'string') return EMPTY_HOOK_OUTPUT;
  // Git reports the real root; macOS reaches /tmp and /var through symlinks, so a lexical relative path would climb out.
  const cwd = await runtime.fs.realpath(input.cwd ?? runtime.cwd);
  const { config } = await loadConfig(runtime.fs, found.repositoryRoot);
  const toolInput = input.tool_input as { pattern?: unknown; path?: unknown } | undefined;
  const filtered = dropIgnoredGlobResults(response, {
    cwd,
    repositoryRoot: await runtime.fs.realpath(found.repositoryRoot),
    projects: config.projects,
    ...(typeof toolInput?.pattern === 'string' ? { pattern: toolInput.pattern } : {}),
    ...(typeof toolInput?.path === 'string' ? { searchPath: toolInput.path } : {}),
  });
  return filtered === null ? EMPTY_HOOK_OUTPUT : { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: filtered } };
}
