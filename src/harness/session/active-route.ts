import path from 'node:path';
import { REVIEWS_DIR, TASKS_DIR } from '#types/defaults';
import { deliverOnce, hookStateBaseDir } from '#platform/claude/hook-state';
import { readLedger } from '#platform/ledger/ledger';
import { LEDGER_FILE } from '#types/modules/evidence';
import { buildChain, exitOf, latestRouteOf } from '../engine/fold.ts';
import type { FileSystem } from '#types/platform/ports';

interface SessionRoute { task: string; skill: string; routeId: string; live: boolean; endedAt: string; channel: string; headless: boolean }

/**
 * The latest route of a Claude session in each run directory, live ones first, then the most recently ended. Only a
 * ledger whose text names the session is parsed, so the scan costs one file read per task.
 */
export async function sessionRoutes(fs: FileSystem, repositoryRoot: string, session: string): Promise<SessionRoute[]> {
  const found: SessionRoute[] = [];
  for (const base of [TASKS_DIR, REVIEWS_DIR]) {
    for (const entry of await fs.readdir(path.join(repositoryRoot, base)).catch(() => [])) {
      const dir = path.join(repositoryRoot, base, entry.name);
      if (!entry.isDirectory() || !(await fs.readText(path.join(dir, LEDGER_FILE)).catch(() => '')).includes(session)) continue;
      const entries = await readLedger(fs, dir);
      const head = latestRouteOf(entries, session);
      const exit = head === null ? null : exitOf(buildChain(entries, head));
      if (head !== null) found.push({ task: entry.name, skill: String(head['skill']), routeId: head.id, live: exit === null, endedAt: exit?.at ?? '', channel: String(head['channel']), headless: head['mode'] === 'headless' });
    }
  }
  return found.sort((a, b) => Number(b.live) - Number(a.live) || b.endedAt.localeCompare(a.endedAt));
}

/**
 * The live route the hooks drive for a session. Parallel subagents share their parent's session id, so one session can hold
 * several live routes and the session id alone does not say whose each is: the route the user typed (hook channel) is the
 * main session's own, a lone live route is the main session's, and with several candidates the hooks stay out of all of them.
 */
export async function liveRouteOf(fs: FileSystem, repositoryRoot: string, session: string): Promise<SessionRoute | null> {
  const live = (await sessionRoutes(fs, repositoryRoot, session)).filter((route) => route.live);
  if (live.length <= 1) return live[0] ?? null;
  const typed = live.filter((route) => route.channel === 'hook');
  return typed.length === 1 ? typed[0]! : null;
}

/** The route a session's hooks act on: the live one, or with none live the one that ended last. */
export async function sessionRouteOf(fs: FileSystem, repositoryRoot: string, session: string): Promise<SessionRoute | null> {
  const all = await sessionRoutes(fs, repositoryRoot, session);
  return all.filter((route) => route.live).length > 1 ? liveRouteOf(fs, repositoryRoot, session) : (all[0] ?? null);
}

/** Whether a subagent's text (its transcript, or the prompt it was launched with) names the task: a `--task <task>` argument or a `tasks/<task>/` path, as its route commands and work file carry. */
export const namesTask = (text: string, task: string): boolean => new RegExp(`(--task[ =]|tasks[\\\\/])${task.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(text);

/** A step was delivered to this session since the last reset: the next prompt need not re-inject it (03-H4). */
export async function markStepDelivered(fs: FileSystem, input: { session: string; scratchpad: string | undefined; routeId: string; position: string }): Promise<boolean> {
  return deliverOnce(fs, hookStateBaseDir(fs, input.session, input.scratchpad), 'route-step', `${input.routeId}:${input.position}`);
}

export const HEADLESS_FILE = 'headless';
export const TESTS_FILE = 'tests';
/** The guard reads a tests marker of at most this many bytes and ignores a longer one; equal to hook/types/guard.ts TESTS_READ_BYTES (tested), the harness cannot import from the hook layer. */
export const TESTS_READ_BYTES = 65536;

/** The guard has no ledger either: the absolute paths of the tests recorded red, one per line and once each, so it can refuse the implementer an edit to them. No files removes the marker. Returns the marker's size in bytes. */
export async function markTests(fs: FileSystem, input: { session: string; scratchpad: string | undefined; files: readonly string[] }): Promise<number> {
  const file = path.join(hookStateBaseDir(fs, input.session, input.scratchpad), TESTS_FILE);
  if (input.files.length === 0) {
    await fs.remove(file);
    return 0;
  }
  const text = `${[...new Set(input.files)].join('\n')}\n`;
  await fs.mkdirp(path.dirname(file));
  await fs.writeText(file, text);
  return Buffer.byteLength(text);
}

/** The guard has no repository to scan, so a live headless route leaves this marker in the session's hook state. */
export async function markHeadless(fs: FileSystem, input: { session: string; scratchpad: string | undefined; on: boolean }): Promise<void> {
  const file = path.join(hookStateBaseDir(fs, input.session, input.scratchpad), HEADLESS_FILE);
  if (!input.on) return fs.remove(file);
  await fs.mkdirp(path.dirname(file));
  await fs.writeText(file, '');
}
