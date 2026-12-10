import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
// @ts-expect-error untyped fixture modules
import { fixtureByName } from '../../../fixtures/definitions.mjs';
// @ts-expect-error untyped fixture modules
import { materialize } from '../../../fixtures/materialize.mjs';
import { parseArgs } from '#util/args';
import { routeTools, runRouteStart } from '#cli/commands/route/route';
import { createRuntime } from '#composition/root';
import { ReviewResult } from '#types/modules/review';
import { ROUTE_START_OPTIONS } from '#types/cli';
import { SESSION_A } from '#testing/fixtures/ids';
import { taskFixture } from '#testing/fixtures/task-fixture';
import { markBackgroundAgent, runningBackgroundAgents } from '#platform/claude/hook-state';
import { runHook } from './run-hook.ts';
import { isReviewer } from './reviewer-send-back.ts';

const TASK = 'src-regression';
const WRITE_AGAIN = 'Write the answer file again (the whole file with Write; Edit is refused), then reply Answer written.';

/** `ts-source-regression` reviewed on the review route, left at the reviewer's step with the reviewer's folder and the files it may answer for. */
async function reviewing() {
  const scratch = await mkdtemp(path.join(tmpdir(), 'ambicode-send-back-'));
  const root = path.join(scratch, 'repo');
  await materialize(fixtureByName('ts-source-regression'), root, { ambicodeInit: true });
  execFileSync('git', ['add', '-f', '.ambicode'], { cwd: root });
  execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'wire config', '--allow-empty'], { cwd: root });
  await appendFile(path.join(root, 'eslint.config.mjs'), '\n// second changed file\n');
  const base = await createRuntime({ cwd: root });
  const runtime = { ...base, env: { ...base.env, CLAUDE_CODE_SESSION_ID: SESSION_A } };
  await runRouteStart(runtime, parseArgs('route start', ['review', '--task', TASK, 'review my change'], ROUTE_START_OPTIONS));
  const brief = (await readFile(path.join(root, '.ambicode', 'reviews', TASK, 'steps', 'work-review-agent.md'), 'utf8')).match(/brief: (.*brief\.md)/)![1]!;
  const folder = path.dirname(brief);
  const result = ReviewResult.parse(JSON.parse(await readFile(path.join(folder, 'result.json'), 'utf8')));
  const changed = result.changedFiles.filter((file) => file.exclusionReason === null).map((file) => file.newPath ?? file.oldPath!);
  const transcript = path.join(scratch, 'reviewer.jsonl');
  const reads = async (...paths: string[]): Promise<void> =>
    writeFile(transcript, paths.map((file) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Read', input: { file_path: file } }] } })).join('\n') + '\n');
  const answer = (files: unknown[]): Promise<void> => writeFile(path.join(folder, 'answer.json'), `\`\`\`json\n${JSON.stringify({ findings: [], files })}\n\`\`\``);
  const stop = (extra: Record<string, unknown> = {}): Promise<unknown> =>
    runHook(runtime, JSON.stringify({ hook_event_name: 'SubagentStop', session_id: SESSION_A, cwd: root, agent_id: 'agent-1', agent_type: 'ambicode:reviewer', agent_transcript_path: transcript, ...extra }));
  const ledger = async (): Promise<string> => readFile(path.join(root, '.ambicode', 'reviews', TASK, 'ledger.jsonl'), 'utf8');
  // The root the brief names (realpath: /tmp is a symlink on macOS); the reviewer's Reads carry it.
  return { root: result.target.repositoryRoot, rawRoot: root, runtime, folder, changed, reads, answer, stop, ledger, advance: () => routeTools(runtime).then((tools) => tools.engine.advance({ task: TASK, cause: 'route-next' })), dispose: () => rm(scratch, { recursive: true, force: true }) };
}

describe('the reviewer is sent back once with its own gaps', () => {
  it('a changed file with no files row and a compared path never Read: the stop is blocked with both lists, and nothing is recorded', async () => {
    const t = await reviewing();
    try {
      assert.equal(t.changed.length, 2, 'the fixture changes two reviewable files');
      await t.reads(path.join(t.root, 'src', 'seen.ts'));
      await t.answer([{ path: t.changed[0], compared: ['src/never-read.ts', 'src/seen.ts'], note: 'n' }]);
      const before = await t.ledger();
      const out = await t.stop();
      assert.deepEqual(out, { decision: 'block', reason: `Your answer is incomplete. Add a files row for each of: ${t.changed[1]}. These compared paths have no Read in your transcript: read each or remove it: src/never-read.ts. ${WRITE_AGAIN}` });
      assert.equal(await t.ledger(), before, 'a send-back records nothing in the ledger');
      const marker = JSON.parse(await readFile(path.join(t.folder, 'send-back.json'), 'utf8'));
      assert.deepEqual([marker.unassessed, marker.unread], [[t.changed[1]], ['src/never-read.ts']]);
    } finally {
      await t.dispose();
    }
  });

  it('compared paths: a Read by absolute path or by the written relative path counts, an unread one is listed; a row for every changed file leaves only that list', async () => {
    const t = await reviewing();
    try {
      await t.reads(path.join(t.root, 'src', 'abs.ts'), 'src/rel.ts');
      await t.answer(t.changed.map((file, at) => ({ path: file, compared: at === 0 ? ['src/abs.ts', 'src/rel.ts', 'src/never.ts', 'src/also-never.ts'] : [], note: '' })));
      assert.deepEqual(await t.stop(), { decision: 'block', reason: `Your answer is incomplete. These compared paths have no Read in your transcript: read each or remove it: src/never.ts, src/also-never.ts. ${WRITE_AGAIN}` });
    } finally {
      await t.dispose();
    }
  });

  it('a second stop of the same launch is not sent back and the answer records as today', async () => {
    const t = await reviewing();
    try {
      await t.reads();
      await t.answer([]);
      assert.equal(((await t.stop()) as { decision?: string }).decision, 'block');
      assert.deepEqual(await t.stop(), {});
      const readback = await t.advance();
      assert.match(readback.text, /step readback/);
      assert.match(await t.ledger(), /"stage":"recorded"/);
    } finally {
      await t.dispose();
    }
  });

  it('no answer file: let through and no marker; a complete first answer is marked sentBack false, and a later incomplete one of the same launch is not sent back', async () => {
    const t = await reviewing();
    try {
      await t.reads();
      assert.deepEqual(await t.stop(), {}, 'no answer file yet');
      assert.equal(existsSync(path.join(t.folder, 'send-back.json')), false);
      await t.answer(t.changed.map((file) => ({ path: file, compared: [], note: '' })));
      assert.deepEqual(await t.stop(), {}, 'a row for every changed file and nothing compared');
      assert.equal(JSON.parse(await readFile(path.join(t.folder, 'send-back.json'), 'utf8')).sentBack, false);
      await t.answer([]);
      assert.deepEqual(await t.stop(), {}, 'the launch was evaluated at its first stop');
    } finally {
      await t.dispose();
    }
  });

  it('an unparseable answer is let through and marked; an agent that is not the reviewer is never checked, whatever the host prefixes', async () => {
    const t = await reviewing();
    try {
      await t.reads();
      assert.equal(isReviewer('ambicode:reviewer') && isReviewer('reviewer'), true);
      assert.equal(isReviewer('x:reviewer') || isReviewer('ambicode:plan-critic') || isReviewer(undefined), false);
      await t.answer([]);
      for (const agent of ['x:reviewer', 'ambicode:plan-critic']) assert.deepEqual(await t.stop({ agent_type: agent }), {});
      assert.equal(existsSync(path.join(t.folder, 'send-back.json')), false);
      await writeFile(path.join(t.folder, 'answer.json'), 'this is not json');
      assert.deepEqual(await t.stop(), {});
      assert.equal(JSON.parse(await readFile(path.join(t.folder, 'send-back.json'), 'utf8')).sentBack, false);
    } finally {
      await t.dispose();
    }
  });

  it('a transcript that is missing or not given skips the compared check; the files check still runs', async () => {
    const t = await reviewing();
    try {
      await t.answer(t.changed.map((file) => ({ path: file, compared: ['src/never-read.ts'], note: '' })));
      assert.deepEqual(await t.stop({ agent_transcript_path: path.join(t.rawRoot, 'no-such-transcript.jsonl') }), {});
      await rm(path.join(t.folder, 'send-back.json'));
      await t.answer([{ path: t.changed[0], compared: ['src/never-read.ts'], note: '' }]);
      assert.deepEqual(await t.stop({ agent_transcript_path: undefined }), { decision: 'block', reason: `Your answer is incomplete. Add a files row for each of: ${t.changed[1]}. ${WRITE_AGAIN}` });
    } finally {
      await t.dispose();
    }
  });

  it('a compared path counts as read when the Read named the same file another way: ./ or .. segments, the unresolved temp path', async () => {
    const t = await reviewing();
    try {
      await t.reads(path.join(t.rawRoot, 'src', '..', 'src', 'math.js'), path.join(t.root, 'package.json'));
      await t.answer(t.changed.map((file, at) => ({ path: file, compared: at === 0 ? ['./src/math.js', 'package.json'] : [], note: '' })));
      assert.deepEqual(await t.stop(), {});
    } finally {
      await t.dispose();
    }
  });

  it('a failure inside the check is no block, and the stop goes on to clear the agent from the running ones', async () => {
    const t = await reviewing();
    try {
      await t.answer([]);
      await writeFile(path.join(t.folder, 'result.json'), '{}');
      await markBackgroundAgent(t.runtime.fs, SESSION_A, 'agent-1', t.runtime.clock.now());
      assert.equal(await runningBackgroundAgents(t.runtime.fs, SESSION_A, t.runtime.clock.now()), 1);
      assert.deepEqual(await t.stop(), {});
      assert.equal(await runningBackgroundAgents(t.runtime.fs, SESSION_A, t.runtime.clock.now()), 0);
    } finally {
      await t.dispose();
    }
  });
});

describe('a reviewer stop that is not at a pending review of the route', () => {
  it('a task route with no review pending lets the stop through', async () => {
    const t = await taskFixture();
    const scratch = await mkdtemp(path.join(tmpdir(), 'ambicode-send-back-task-'));
    try {
      await t.start();
      const transcript = path.join(scratch, 'reviewer.jsonl');
      await writeFile(transcript, '');
      const out = await runHook(t.fx.runtime, JSON.stringify({ hook_event_name: 'SubagentStop', session_id: SESSION_A, cwd: t.fx.repo.root, scratchpad_dir: t.fx.scratchpad, agent_id: 'agent-9', agent_type: 'ambicode:reviewer', agent_transcript_path: transcript }), { load: async () => ({ engine: t.fx.engine, routes: t.fx.routes }) });
      assert.deepEqual(out, {});
    } finally {
      await rm(scratch, { recursive: true, force: true });
      await t.fx.dispose();
    }
  });
});
