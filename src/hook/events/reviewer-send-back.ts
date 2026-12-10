import path from 'node:path';
import { dirKindFor } from '#types/defaults';
import type { Runtime, SessionRepository } from '#types/composition';
import type { HookInput, StopHookOutput } from '#types/hook';
import { ReviewResult, ReviewedFile, ReviewerOutput } from '#types/modules/review';
import { sessionRouteOf } from '#harness/session/active-route';
import { readLedger } from '#platform/ledger/ledger';
import { readPathsOf } from '#platform/claude/transcript';
import { taskDirFor } from '#modules/evidence/task/task-dir';
import { pendingReview } from '#modules/review/answer/captured';
import { ANSWER_FILE, candidates } from '#skills/review/record-answer';

/** The same expression as the guard's reviewer rule (src/hook/guard/rules/reviewer.ts): the guard is bundled apart and cannot be imported. */
export const isReviewer = (agentType: string | undefined): boolean => agentType !== undefined && /^(?:ambicode:)?reviewer$/.test(agentType);

/** Beside the answer: its presence is the one evaluation of this launch; `sentBack` says whether it blocked, the lists are what it sent. */
const SEND_BACK_FILE = 'send-back.json';

/** A key two names share when they are one file: resolved from `root`, through symlinks when the file exists, lower-cased where the file system ignores case (win32, darwin). */
async function keyOf(runtime: Runtime, root: string, name: string): Promise<string> {
  const resolved = path.resolve(root, name);
  const real = await runtime.fs.realpath(resolved).catch(() => resolved);
  return process.platform === 'win32' || process.platform === 'darwin' ? real.toLowerCase() : real;
}

/**
 * When the reviewer stops, its answer is checked once for what code can see: a changed file with no `files` row, and a `compared` path its
 * transcript never Read. Either list makes a Stop-style block, so the reviewer fixes the answer in its own context; the route records nothing
 * and does not advance. The first stop that finds an answer writes the marker, so a later stop of the launch, a missing answer or a failure does nothing here.
 * An unreadable transcript skips the compared check; any failure is no block, so the hook goes on to clear the agent's marker.
 */
export async function reviewerSendBack(runtime: Runtime, input: HookInput, found: SessionRepository): Promise<StopHookOutput | null> {
  if (typeof found === 'string') return null;
  try {
    const route = await sessionRouteOf(runtime.fs, found.repositoryRoot, input.session_id);
    if (route === null || !route.live) return null;
    const dir = taskDirFor(found.repositoryRoot, route.task, '.', dirKindFor(route.skill));
    const pending = pendingReview((await readLedger(runtime.fs, dir.root)).filter((entry) => entry['route'] === route.routeId), null);
    if (pending === undefined) return null;
    const resultPath = path.join(found.repositoryRoot, String(pending['result']));
    const folder = path.dirname(resultPath);
    const answer = await runtime.fs.readText(path.join(folder, ANSWER_FILE)).catch(() => null);
    if (answer === null || (await runtime.fs.readText(path.join(folder, SEND_BACK_FILE)).catch(() => null)) !== null) return null;
    const mark = (sentBack: boolean, unassessed: string[], unread: string[]): Promise<void> =>
      runtime.fs.writeText(path.join(folder, SEND_BACK_FILE), `${JSON.stringify({ at: runtime.clock.now().toISOString(), sentBack, unassessed, unread }, null, 2)}\n`);
    const output = parsed(answer);
    if (output === null) {
      await mark(false, [], []);
      return null;
    }
    const result = ReviewResult.parse(JSON.parse(await runtime.fs.readText(resultPath)));

    // The files that entered the review (result.changedFiles without an exclusion reason, as record-answer hands the validator); a row names either path of a file.
    const rows: ReviewedFile[] = [];
    const unassessed: string[] = [];
    const reviewable = result.changedFiles.filter((file) => file.exclusionReason === null);
    for (const row of output.files) {
      const kept = ReviewedFile.safeParse(row);
      const changed = kept.success ? reviewable.find((file) => file.newPath === kept.data.path || file.oldPath === kept.data.path) : undefined;
      if (kept.success && changed !== undefined && !rows.some((have) => have.path === (changed.newPath ?? changed.oldPath))) rows.push({ ...kept.data, path: changed.newPath ?? changed.oldPath ?? '' });
    }
    for (const file of reviewable) {
      const name = file.newPath ?? file.oldPath ?? '';
      if (!rows.some((row) => row.path === name)) unassessed.push(name);
    }
    // A Read is called with an absolute path or the repository-relative one; they are the same file when both resolve to it from the review's root or the session's.
    const roots = [...new Set([result.target.repositoryRoot, found.repositoryRoot])];
    const transcript = input.agent_transcript_path === undefined ? null : await runtime.fs.readText(input.agent_transcript_path).catch(() => null);
    const unread: string[] = [];
    if (transcript !== null) {
      const read = readPathsOf(transcript);
      const called = await Promise.all(roots.map(async (root) => new Set(await Promise.all(read.map((name) => keyOf(runtime, root, name))))));
      for (const name of new Set(rows.flatMap((row) => row.compared))) {
        const keys = await Promise.all(roots.map((root) => keyOf(runtime, root, name)));
        if (!keys.some((key, at) => called[at]!.has(key))) unread.push(name);
      }
    }
    const sentBack = unassessed.length > 0 || unread.length > 0;
    await mark(sentBack, unassessed, unread);
    if (!sentBack) return null;
    const reason = [
      'Your answer is incomplete.',
      unassessed.length === 0 ? '' : `Add a files row for each of: ${unassessed.join(', ')}.`,
      unread.length === 0 ? '' : `These compared paths have no Read in your transcript: read each or remove it: ${unread.join(', ')}.`,
      'Write the answer file again (the whole file with Write; Edit is refused), then reply Answer written.',
    ].filter((part) => part !== '').join(' ');
    return { decision: 'block', reason };
  } catch (error) {
    process.stderr.write(`ambicode subagent-stop: reviewer send-back skipped, ${(error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').slice(0, 200)}\n`);
    return null;
  }
}

/** The answer record-answer would take: the last fenced block that parses and fits the shape. */
function parsed(raw: string): ReviewerOutput | null {
  for (const text of candidates(raw)) {
    try {
      const output = ReviewerOutput.safeParse(JSON.parse(text));
      if (output.success) return output.data;
    } catch {
      // Not JSON: the next block, or no answer here.
    }
  }
  return null;
}
