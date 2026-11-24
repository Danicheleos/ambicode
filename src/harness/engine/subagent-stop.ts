import { dirKindFor } from '#types/defaults';
import type { SessionRepository } from '#types/composition';
import type { HookInput } from '#types/hook';
import type { Runtime } from '#types/composition';
import type { AdvanceInput, RouteRegistry, StepMessage } from '#types/harness';
import { finalReportOf } from '#platform/claude/transcript';
import { claimAdvance, releaseAdvance } from '#platform/claude/hook-state';
import { withLedgerLock } from '#platform/ledger/ledger-lock';
import { saveNote } from '#modules/evidence/notes';
import { gapLinesOf } from '#modules/evidence/report/report';
import { taskDirFor } from '#modules/evidence/task/task-dir';
import { contentHash } from '#util/hash';
import { namesTask, sessionRouteOf } from '../session/active-route.ts';
import { writeSummary, writeTaskReport } from './run-context.ts';

/** The plugin's implementer or test-writer, however the host qualifies its name: the test-writer ends its step with `route next`, the implementer's return advances the route, and both leave a final message the route saves. */
export const isTaskWorker = (agentType: string | undefined): boolean => agentType !== undefined && /(^|:)(implementer|test-writer)$/.test(agentType);

/**
 * The implementer's final message, read from its transcript when it stops: the round's Changed/Gaps list, saved as a note of the session's
 * live route, or of the one that ended last when the transcript names its task (the agent's own `route next` ended it), so the report code
 * builds names every round. An agent that never touched the ended route is skipped. When the route has ended the report is built again with
 * this round, and the summary rewritten.
 */
export async function subagentStopHook(ports: { runtime: Runtime; routes: RouteRegistry; advance: (input: AdvanceInput) => Promise<StepMessage>; deliver: (task: string, scratchpadDir?: string) => Promise<StepMessage | null> }, input: HookInput, found: SessionRepository): Promise<void> {
  await saveRound(ports, input, found);
  await advanceReturned(ports, input, found);
}

/**
 * A background implementer gets no PostToolUse advance on its return, so its stop advances the step it was launched on (the transcript names the
 * step's work file). Once per launch with `implementerReturned`: whichever hook claims the agent's id first advances, so a later fix round is never advanced by an earlier round's late hook.
 * A step with produces (the test-writer's check{red}) is the agent's to finish.
 */
async function advanceReturned(ports: Parameters<typeof subagentStopHook>[0], input: HookInput, found: SessionRepository): Promise<void> {
  const agent = input.agent_id;
  if (agent === undefined || !/(^|:)implementer$/.test(input.agent_type ?? '') || input.agent_transcript_path === undefined || typeof found === 'string') return;
  const route = await sessionRouteOf(ports.runtime.fs, found.repositoryRoot, input.session_id);
  if (route === null || !route.live) return;
  const open = await ports.deliver(route.task, input.scratchpad_dir);
  if (open === null) return;
  const step = ports.routes.route(route.skill)?.steps.find((candidate) => candidate.id === open.position);
  if (step === undefined || step.work === null || step.produces.length > 0) return;
  const raw = await ports.runtime.fs.readText(input.agent_transcript_path).catch(() => '');
  if (!raw.includes(`work-${step.id}.md`)) return;
  if (!(await claimAdvance(ports.runtime.fs, input.session_id, agent))) return;
  try {
    await ports.advance({ task: route.task, cause: 'route-next', ...(input.scratchpad_dir === undefined ? {} : { scratchpadDir: input.scratchpad_dir }) });
  } catch (error) {
    await releaseAdvance(ports.runtime.fs, input.session_id, agent);
    throw error;
  }
}

async function saveRound(ports: { runtime: Runtime; routes: RouteRegistry }, input: HookInput, found: SessionRepository): Promise<void> {
  const { runtime, routes } = ports;
  if (!isTaskWorker(input.agent_type) || input.agent_transcript_path === undefined || typeof found === 'string') return;
  const skip = (reason: string): void => void process.stderr.write(`ambicode subagent-stop: skipped, ${reason}\n`);
  const raw = await runtime.fs.readText(input.agent_transcript_path).catch(() => '');
  const text = finalReportOf(raw);
  if (text === null || text.trim() === '') return skip(`no final report in ${input.agent_transcript_path}`);
  // The pointer line main's own reply carries is no round of work; the test-writer's block is headed `Tests:`, and a `Gaps:` line alone still holds gaps.
  if (!/^\s*(Changed|Tests|Gaps):/im.test(text)) return skip(`no Changed block in the final report of ${input.agent_transcript_path}`);
  const route = await sessionRouteOf(runtime.fs, found.repositoryRoot, input.session_id);
  if (route === null) return skip(`no route for session ${input.session_id}`);
  if (!route.live && !namesTask(raw, route.task)) return skip(`route ${route.routeId} ended and ${input.agent_transcript_path} never names task ${route.task}`);
  const dir = taskDirFor(found.repositoryRoot, route.task, '.', dirKindFor(route.skill));
  await withLedgerLock(runtime.fs, dir.root, () => runtime.clock.now(), async (ledger) => {
    const read = await ledger.read();
    const entries = read.state === 'ok' ? read.entries : [];
    const head = entries.find((entry) => entry.kind === 'route' && entry.id === route.routeId);
    const def = routes.route(route.skill);
    if (head === undefined || def === undefined || def === null) return skip(`route ${route.routeId} is not in the ledger or the route set`);
    // A repeated stop of the same agent saves nothing twice.
    const again = entries.some((entry) => entry.kind === 'note' && entry['note'] === 'changed' && entry['route'] === route.routeId && entry['agent'] === input.agent_id && entry['contentHash'] === contentHash(`${text.trimEnd()}\n`));
    if (again) return;
    await saveNote({ runtime, session: input.session_id, context: null, ledger }, { task: route.task, kind: 'changed', body: text, route: route.routeId, fields: { gaps: gapLinesOf(text), ...(input.agent_id === undefined ? {} : { agent: input.agent_id }) } });
    if (route.live) return;
    // The route ended before this stop: its report and summary were written without this round.
    if (def.skill === 'task') await writeTaskReport(runtime, routes, dir, ledger, def, head);
    else await writeSummary(runtime, routes, dir, ledger);
  });
}
