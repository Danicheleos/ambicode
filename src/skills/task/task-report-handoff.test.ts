import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { criticGaps, gapsOf } from '#modules/evidence/report/report';
import { appendLedger } from '#platform/ledger/ledger';
import { withLedgerLock } from '#platform/ledger/ledger-lock';
import { taskDirFor } from '#modules/evidence/task/task-dir';
import { writeTaskReport } from '#harness/engine/run-context';
import { runHook } from '#hook/events/run-hook';
import { implementerReturned } from '#hook/events/prompt-launch';
import type { HookInput } from '#types/hook';
import { taskFixture } from '#testing/fixtures/task-fixture';
import { finding } from '#testing/fixtures/review-fixture';
import { CHECK_TASK, CHECK_CONFIG } from '#testing/fixtures/check-fixture';
import { SESSION_A } from '#testing/fixtures/ids';
import { REPO_ROOT } from '#testing/paths';

const text = (...parts: string[]): Promise<string> => readFile(path.join(REPO_ROOT, ...parts), 'utf8');

type Fixture = Awaited<ReturnType<typeof taskFixture>>;

const GAP = 'check-only-unauthorized: declined "approve" (acting-needs-human)';
const DECLINED = { kind: 'declined', gate: 'check-only-unauthorized', instance: null, answer: 'approve', via: 'flag', reason: 'acting-needs-human', key: 'app/e2e' };
const CHANGED = 'Changed:\n- src/orders.ts:2 seed the reduce so an empty list totals 0.\nChecks: app/unit: passed\nGaps: none';

/** A subagent transcript as Claude Code writes it: JSON lines, the final report in one assistant entry. */
const transcript = (final: 'handback' | 'text', text: string, command = 'route next --task ord-7'): string => {
  const line = (type: string, content: unknown): string => JSON.stringify({ type, message: { role: type, content } });
  return [
    line('user', 'Implement the work described in work-change.md.'),
    line('assistant', [{ type: 'text', text: 'Reading the work file.' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command } }]),
    line('user', [{ type: 'tool_result', tool_use_id: 't1', content: 'Step checks-offer' }]),
    line('assistant', final === 'handback' ? [{ type: 'tool_use', id: 't2', name: 'SubagentHandback', input: { message: text } }] : [{ type: 'text', text }]),
  ].join('\n') + '\n';
};

async function withTask(body: (t: Fixture, send: (event: Record<string, unknown>) => Promise<unknown>, file: (form: 'handback' | 'text', text: string, command?: string) => Promise<string>) => Promise<void>, options: Parameters<typeof taskFixture>[0] = {}): Promise<void> {
  const t = await taskFixture(options);
  const scratch = await mkdtemp(path.join(tmpdir(), 'ambicode-transcript-'));
  const deps = { load: async () => ({ engine: t.fx.engine, routes: t.fx.routes }) };
  const send = (event: Record<string, unknown>): Promise<unknown> => runHook(t.fx.runtime, JSON.stringify({ session_id: SESSION_A, cwd: t.fx.repo.root, scratchpad_dir: t.fx.scratchpad, ...event }), deps);
  let serial = 0;
  const file = async (form: 'handback' | 'text', text: string, command?: string): Promise<string> => {
    serial += 1;
    const target = path.join(scratch, `agent-${serial}.jsonl`);
    await writeFile(target, transcript(form, text, command));
    return target;
  };
  try {
    await body(t, send, file);
  } finally {
    await rm(scratch, { recursive: true, force: true });
    await t.fx.dispose();
  }
}

const stopped = (transcriptPath: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ hook_event_name: 'SubagentStop', agent_id: transcriptPath, agent_type: 'ambicode:implementer', agent_transcript_path: transcriptPath, ...extra });
/** Agent ids are unique per launch, and the hook state outlives a test: a fixed id would be claimed already. */
const returned = () => ({ hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_input: { subagent_type: 'ambicode:implementer', prompt: 'Implement it' }, tool_response: { status: 'completed', agentId: randomUUID(), content: [{ type: 'text', text: 'Changed: ...' }] } });
const notes = async (t: Fixture, kind: string) => (await t.kinds('note')).filter((entry) => entry['note'] === kind);
const REPORT_PATH = `.ambicode/tasks/${CHECK_TASK}/report.md`;

/** The implementer's route next, the last call of its brief: the green check is held, then the step after it prints. */
async function implementerNext(t: Fixture): Promise<Awaited<ReturnType<Fixture['next']>>> {
  await t.edit();
  await t.held('green');
  return t.next();
}

describe('the implementer closes its own step and the route builds the report', { concurrency: 4 }, () => {
  it('SubagentStop saves a Changed: message as a note of the live route, from either transcript form', async () => {
    for (const form of ['handback', 'text'] as const) {
      await withTask(async (t, send, file) => {
        await t.start();
        assert.equal((await implementerNext(t)).position, 'checks-offer');
        await send(stopped(await file(form, CHANGED)));
        const [note] = await notes(t, 'changed');
        assert.ok(note !== undefined, form);
        assert.equal(note['route'], await t.kinds('route').then((routes) => routes.at(-1)!.id));
        assert.equal((await readFile(path.join(t.fx.repo.root, String(note['path'])), 'utf8')).trim(), CHANGED);
        assert.deepEqual(await notes(t, 'report'), [], 'a Changed: list is not the report');
      });
    }
  });

  it('SubagentStop saves nothing for a final message with no Changed: block, such as the pointer line', async () => {
    await withTask(async (t, send, file) => {
      await t.start();
      assert.equal((await implementerNext(t)).position, 'checks-offer');
      await send(stopped(await file('text', `Task report: ${REPORT_PATH}`)));
      assert.deepEqual(await notes(t, 'changed'), []);
    });
  });

  it('SubagentStop saves a message that has Gaps: lines and no Changed: block, so its gaps reach the report', async () => {
    await withTask(async (t, send, file) => {
      await t.start();
      assert.equal((await implementerNext(t)).position, 'checks-offer');
      await send(stopped(await file('text', 'Checks: app/unit: passed\nGaps: the null list is not handled')));
      const [note] = await notes(t, 'changed');
      assert.deepEqual(note?.['gaps'], ['the null list is not handled']);
    });
  });

  it('the test-writer is handled like the implementer: its final message is saved as a note, and main gets the step its route next reached', async () => {
    const TESTS = 'Tests:\n- src/orders.spec.ts — an empty list totals 0; fails on `expected 0, received NaN`\nChecks: app/unit: red\nGaps: none';
    await withTask(async (t, send, file) => {
      assert.equal((await t.start()).position, 'tests');
      await t.held('red', 1);
      assert.equal((await t.next()).position, 'change');
      await send(stopped(await file('handback', TESTS), { agent_type: 'ambicode:test-writer' }));
      const [note] = await notes(t, 'changed');
      assert.equal((await readFile(path.join(t.fx.repo.root, String(note?.['path'])), 'utf8')).trim(), TESTS);
      const prompt = `Write the failing tests for the work described in ${path.join(t.dir, 'steps', 'work-tests.md')}. The code is in the checkout.`;
      const out = (await send({ ...returned(), tool_input: { subagent_type: 'ambicode:test-writer', prompt } })) as { hookSpecificOutput?: { additionalContext: string } };
      assert.match(out.hookSpecificOutput!.additionalContext, /Launch the `ambicode:implementer` subagent/);
    }, { redPhase: true });
  });

  it('a route its implementer\'s own route next ended still gets that last round\'s note, once, and its Gaps line reaches Not verified', async () => {
    const NO_CHECKS = CHECK_CONFIG.split('\n').filter((line) => !/^\s+(e2e|lint):/.test(line)).join('\n').replace(/^(\s+)(unit|typecheck|format):.*$/gm, '$1$2: null');
    const LAST = 'Changed:\n- src/orders.ts:2 seed the reduce so an empty list totals 0.\nChecks: app/unit: red\nGaps: the null list is not handled';
    await withTask(async (t, send, file) => {
      await t.start({ headless: true });
      await t.edit();
      await t.check('green', null, 1);
      await t.check('green', null, 1); // the first red green run sends the first round to fix; the second leaves the key's newest green run red, so the verdict ends the route blocked
      assert.equal((await t.kinds('exit')).at(-1)?.['reason'], 'blocked', 'the implementer\'s route next ended the route');
      const final = await file('handback', LAST);
      await send(stopped(final));
      await send(stopped(final));
      const [note, ...rest] = await notes(t, 'changed');
      assert.ok(note !== undefined, 'the last round was not saved');
      assert.deepEqual(rest, [], 'one note per round');
      assert.deepEqual(note['gaps'], ['the null list is not handled']);
      assert.ok(gapsOf(await t.ledger()).includes('the null list is not handled'));
    }, { config: NO_CHECKS });
  });

  it('SubagentStop takes the last SubagentHandback, not earlier prose, and ignores another agent', async () => {
    await withTask(async (t, send, file) => {
      await t.start();
      await implementerNext(t);
      await send(stopped(await file('text', CHANGED), { agent_type: 'ambicode:reviewer' }));
      assert.deepEqual(await notes(t, 'changed'), []);
      await send(stopped(await file('handback', CHANGED)));
      assert.equal((await notes(t, 'changed')).length, 1);
    });
  });

  it('the route ends in the implementer\'s route next with report.md built from the ledger; its stop adds that round\'s lines, once, and the Not verified lines stay', async () => {
    await withTask(async (t, send, file) => {
      await t.start({ headless: true });
      await t.append(DECLINED);
      assert.equal((await implementerNext(t)).position, 'complete');
      assert.deepEqual((await t.kinds('exit')).map((entry) => entry['reason']), ['done']);
      const before = await readFile(path.join(t.fx.repo.root, REPORT_PATH), 'utf8');
      assert.match(before, /^# Task report\n\*\*Done\*\*\n- src\/orders\.ts\n/, 'a file with no model line is listed bare');
      const final = await file('handback', CHANGED);
      await send(stopped(final));
      const saved = await readFile(path.join(t.fx.repo.root, REPORT_PATH), 'utf8');
      assert.match(saved, /^# Task report\n\*\*Done\*\*\n- src\/orders\.ts:2 seed the reduce so an empty list totals 0\.\nChecks\n/);
      assert.ok(saved.includes(GAP), saved);
      assert.equal((await notes(t, 'report')).length, 2);
      await send(stopped(final));
      assert.equal((await notes(t, 'report')).length, 2, 'the same stop again saves nothing');
      assert.equal((await notes(t, 'changed')).length, 1);
    });
  });

  it('the pointer main gets after the implementer ended the route carries the where prefix a session above the repository opens', async () => {
    await withTask(async (t) => {
      await t.start({ headless: true });
      assert.equal((await implementerNext(t)).position, 'complete');
      const root = t.fx.repo.root;
      const input = { hook_event_name: 'PostToolUse', session_id: SESSION_A, cwd: root, tool_name: 'Agent', tool_input: { prompt: `Implement the work in ${path.join(t.dir, 'steps', 'work-change.md')}` } } as unknown as HookInput;
      const context = await implementerReturned(t.fx.runtime, input, { load: async () => ({ engine: t.fx.engine, routes: t.fx.routes }) } as never, { repositoryRoot: root, where: path.basename(root) });
      const pointer = /Task report: (\S+)$/.exec(context ?? '')?.[1];
      assert.equal(pointer, `${path.basename(root)}/${REPORT_PATH}`);
      assert.match(await readFile(path.join(path.dirname(root), pointer!), 'utf8'), /^# Task report/);
    });
  });

  it('the Task report: pointer is the path a session above the repository opens, the one the report note carries', async () => {
    await withTask(async (t) => {
      await t.start({ headless: true });
      assert.equal((await implementerNext(t)).position, 'complete');
      const root = t.fx.repo.root;
      const dir = taskDirFor(root, CHECK_TASK, path.basename(root));
      const head = (await t.kinds('route')).at(-1)!;
      const pointer = await withLedgerLock(t.fx.runtime.fs, dir.root, () => t.fx.runtime.clock.now(), (ledger) => writeTaskReport(t.fx.runtime, t.fx.routes, dir, ledger, t.fx.routes.route('task')!, head));
      assert.match(await readFile(path.join(path.dirname(root), String(pointer)), 'utf8'), /^# Task report/);
    });
  });

  it('an unrelated implementer launched after the task ended leaves the task\'s notes, report.md and summary.md alone and gets no pointer', async () => {
    await withTask(async (t, send, file) => {
      await t.start({ headless: true });
      assert.equal((await implementerNext(t)).position, 'complete');
      await send(stopped(await file('handback', CHANGED)));
      const [report, summary] = await Promise.all([REPORT_PATH, path.join('.ambicode', 'tasks', CHECK_TASK, 'summary.md')].map((name) => readFile(path.join(t.fx.repo.root, name), 'utf8')));
      const ledger = (await t.ledger()).length;
      await send(stopped(await file('handback', 'Changed:\n- src/footer.ts — a new footer.\nGaps: unrelated gap', 'ls src'), { agent_id: 'a9' }));
      const out = (await send({ ...returned(), tool_input: { subagent_type: 'ambicode:implementer', prompt: 'Add a footer to src/footer.ts.' } })) as { hookSpecificOutput?: unknown };
      assert.equal((await t.ledger()).length, ledger, 'no note and no report was saved for the unrelated agent');
      assert.equal(await readFile(path.join(t.fx.repo.root, REPORT_PATH), 'utf8'), report);
      assert.equal(await readFile(path.join(t.fx.repo.root, '.ambicode', 'tasks', CHECK_TASK, 'summary.md'), 'utf8'), summary);
      assert.equal(out.hookSpecificOutput, undefined, 'main is not handed the finished task\'s pointer');
    });
  });

  it('a task run on a plan from the plan skill lists the plan critic\'s open defects in report.md', async () => {
    await withTask(async (t) => {
      const put = async (fields: Record<string, unknown> & { kind: string }) => (await appendLedger(t.fx.runtime.fs, t.dir, t.fx.runtime.clock.now(), { session: SESSION_A, ...fields })).entry;
      const plan = await put({ kind: 'route', skill: 'plan', args: { text: 'x' }, captured: [], mode: 'headless', channel: 'hook', trusted: true, epoch: 1 });
      const defect = { kind: 'claim-wrong', where: 'plan.md:12', evidence: 'the file has no such export', fix: 'Correct the statement' };
      const claim = { n: 2, verdict: 'not-checked', evidence: 'no row from the critic', where: 'plan.md:14' };
      await put({ kind: 'worker', route: plan.id, worker: 'plan-critic', outcome: 'ran', ms: 0, artifact: null, summary: { defects: [defect], claims: [claim], unknownRows: 0, unknownNs: [] } });
      await t.start({ headless: true });
      assert.equal((await implementerNext(t)).position, 'complete');
      const saved = await readFile(path.join(t.fx.repo.root, REPORT_PATH), 'utf8');
      const lines = criticGaps(await t.kinds('worker').then((workers) => workers[0]));
      assert.equal(lines.length, 2);
      for (const line of lines) assert.ok(saved.includes(line), `${line}\n---\n${saved}`);
    });
  });

  it('a task run on a plan the plan skill accepted by a preset answer says so in report.md', async () => {
    await withTask(async (t) => {
      const put = async (fields: Record<string, unknown> & { kind: string }) => (await appendLedger(t.fx.runtime.fs, t.dir, t.fx.runtime.clock.now(), { session: SESSION_A, ...fields })).entry;
      const plan = await put({ kind: 'route', skill: 'plan', args: { text: 'x' }, captured: [], mode: 'headless', channel: 'hook', trusted: true, epoch: 1 });
      await put({ kind: 'acceptance', route: plan.id, gate: 'plan-accept', instance: null, answer: 'Accept', via: 'prompt', preanswer: 'a1b2c3d4-0', trusted: true });
      await t.start({ headless: true });
      assert.equal((await implementerNext(t)).position, 'complete');
      assert.match(await readFile(path.join(t.fx.repo.root, REPORT_PATH), 'utf8'), /plan-accept.*preset.*args/i);
    });
  });

  it('PostToolUse Agent hands main the step the implementer reached: the full-checks question, with no route next turn of its own', async () => {
    await withTask(async (t, send, file) => {
      await t.start();
      await implementerNext(t);
      await send(stopped(await file('text', CHANGED)));
      const asked = (await t.kinds('gate')).length;
      const out = (await send(returned())) as { hookSpecificOutput?: { hookEventName: string; additionalContext: string } };
      assert.equal((await t.kinds('gate')).length, asked, 'delivering the question again prints no second gate');
      assert.equal(out.hookSpecificOutput?.hookEventName, 'PostToolUse');
      assert.match(out.hookSpecificOutput!.additionalContext, /Run the full checks/);
      assert.match(out.hookSpecificOutput!.additionalContext, /\[ambicode gate checks-offer /);
    });
  });

  it('an implementer that returns with no check and no route next: the hook advances past change and main gets the next step, with no command to run', async () => {
    await withTask(async (t, send) => {
      await t.start();
      await t.edit();
      const prompt = `Implement the work described in ${path.join(t.dir, 'steps', 'work-change.md')}. The code is in the checkout.`;
      const out = (await send({ ...returned(), tool_input: { subagent_type: 'ambicode:implementer', prompt } })) as { hookSpecificOutput?: { additionalContext: string } };
      const text = out.hookSpecificOutput!.additionalContext;
      assert.match(text, /Run the full checks/);
      assert.doesNotMatch(text, /route next|Launch the `ambicode:implementer`/);
      assert.equal((await t.kinds('check')).filter((entry) => entry['phase'] === 'green').length, 0, 'the implementer recorded no green check');
      assert.ok((await t.kinds('step')).some((entry) => entry['step'] === 'change' && entry['status'] === 'completed'));
    });
  });

  it('a background implementer returns with no PostToolUse advance: its SubagentStop moves the route off change, and the later PostToolUse only delivers', async () => {
    await withTask(async (t, send, file) => {
      await t.start();
      await t.edit();
      const bg = `bg-${randomUUID()}`;
      const launched = { hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_input: { subagent_type: 'ambicode:implementer', prompt: `Implement ${path.join(t.dir, 'steps', 'work-change.md')}.` }, tool_response: { status: 'async_launched', agentId: bg } };
      assert.deepEqual(await send(launched), {});
      assert.ok(!(await t.kinds('step')).some((entry) => entry['step'] === 'change' && entry['status'] === 'completed'), 'a launch advances nothing');
      await send(stopped(await file('text', CHANGED, 'ls'), { agent_id: bg }));
      assert.equal((await t.kinds('step')).filter((entry) => entry['step'] === 'change' && entry['status'] === 'completed').length, 1, 'the stop advanced past change');
      await send(stopped(await file('text', CHANGED, 'ls'), { agent_id: bg }));
      assert.equal((await t.kinds('step')).filter((entry) => entry['step'] === 'change' && entry['status'] === 'completed').length, 1, 'a second stop advances nothing');
      const out = (await send({ ...launched, tool_response: { status: 'completed', agentId: bg, content: [] } })) as { hookSpecificOutput?: { additionalContext: string } };
      assert.match(out.hookSpecificOutput!.additionalContext, /Run the full checks/, 'the foreground return after the stop only delivers');
      assert.equal((await t.kinds('step')).filter((entry) => entry['step'] === 'change' && entry['status'] === 'completed').length, 1);
    });
  });

  it('one advance per launch: fix round 1 stops, round 2 is delivered, and round 1\'s late PostToolUse only delivers it, in either hook order', async () => {
    for (const order of ['stop first', 'post first'] as const) {
      const run = randomUUID();
      await withTask(async (t, send, file) => {
        await t.start();
        await t.edit();
        await t.check('green', null);
        assert.equal((await t.review([finding({ id: 'F1' })])).position, 'fix');
        const post = (agentId: string) => send({ ...returned(), tool_response: { status: 'completed', agentId }, tool_input: { subagent_type: 'ambicode:implementer', prompt: `Fix ${path.join(t.dir, 'steps', 'work-fix.md')}.` } }) as Promise<{ hookSpecificOutput?: { additionalContext: string } }>;
        const stop = async (agentId: string) => {
          const transcriptPath = await file('text', CHANGED, 'ls');
          await writeFile(transcriptPath, (await readFile(transcriptPath, 'utf8')).replace('work-change.md', 'work-fix.md'));
          return send(stopped(transcriptPath, { agent_id: agentId }));
        };
        const fixes = async () => (await t.kinds('step')).filter((entry) => entry['step'] === 'fix' && entry['status'] === 'completed').length;
        if (order === 'stop first') await stop(`r1-${run}`);
        else await post(`r1-${run}`);
        assert.equal(await fixes(), 1, order);
        assert.equal((await t.hook('review-again', 'run')).position, 'review-agent');
        assert.equal((await t.review([finding({ id: 'F2' })])).position, 'fix', 'round 2 is delivered');
        if (order === 'stop first') {
          assert.match((await post(`r1-${run}`)).hookSpecificOutput!.additionalContext, /step fix\b/, 'round 1\'s late PostToolUse delivers round 2');
        } else {
          await stop(`r1-${run}`);
        }
        assert.equal(await fixes(), 1, `${order}: round 1's second hook advanced nothing`);
        await stop(`r2-${run}`);
        assert.equal(await fixes(), 2, `${order}: round 2's own return advances it`);
      });
    }
  });

  it('a red scope-checks run after the implementer returned goes to fix, whose return runs the checks again', async () => {
    await withTask(async (t, send) => {
      t.runner.outFor = (command) => (command.startsWith('jest') ? { exitCode: 1, stdout: 'FAIL src/orders.spec.ts\n' } : null);
      await t.start({ headless: true });
      await t.edit();
      const run = randomUUID();
      const returnedOn = async (step: string) => ((await send({ ...returned(), tool_response: { status: 'completed', agentId: `a-${step}-${run}` }, tool_input: { subagent_type: 'ambicode:implementer', prompt: `Work on ${path.join(t.dir, 'steps', `work-${step}.md`)}.` } })) as { hookSpecificOutput?: { additionalContext: string } }).hookSpecificOutput!.additionalContext;
      assert.match(await returnedOn('change'), /step fix\b/);
      assert.match(await returnedOn('fix'), /ended: blocked/, 'the second red round is the user\'s gate; headless takes the report-the-gap default');
      assert.ok((await t.kinds('check')).filter((entry) => entry['exit'] === 1).length >= 2, 'scope-checks ran again after the fix');
    });
  });

  it('a step with produces left unmet (the test-writer\'s check{red}) is not advanced by the return: main keeps the command', async () => {
    await withTask(async (t, send) => {
      await t.start();
      const prompt = `Write the tests in ${path.join(t.dir, 'steps', 'work-tests.md')}.`;
      const out = (await send({ ...returned(), tool_input: { subagent_type: 'ambicode:test-writer', prompt } })) as { hookSpecificOutput?: { additionalContext: string } };
      assert.match(out.hookSpecificOutput!.additionalContext, /route next --task ord-7/);
    }, { redPhase: true });
  });

  it('headless: main gets the pointer line once the route ended, and Stop lets it through with no block and no result note', async () => {
    await withTask(async (t, send, file) => {
      await t.start({ headless: true });
      await t.append(DECLINED);
      assert.equal((await implementerNext(t)).position, 'complete');
      await send(stopped(await file('handback', CHANGED)));
      const prompt = `Implement the work described in ${path.join(t.dir, 'steps', 'work-change.md')}. The code is in the checkout.`;
      const out = (await send({ ...returned(), tool_input: { subagent_type: 'ambicode:implementer', prompt } })) as { hookSpecificOutput?: { additionalContext: string } };
      assert.match(out.hookSpecificOutput!.additionalContext, new RegExp(`Task report: ${REPORT_PATH.replaceAll('.', '\\.')}`));
      const stop = await send({ hook_event_name: 'Stop', last_assistant_message: `Task report: ${REPORT_PATH}` });
      assert.deepEqual(stop, {}, 'the pointer is not asked for the gap lines: the report file already has them');
      assert.deepEqual((await t.kinds('exit')).map((entry) => entry['reason']), ['done']);
      assert.deepEqual((await t.kinds('limit')).filter((entry) => entry['which'] === 'stop-block'), []);
      assert.deepEqual(await notes(t, 'result'), [], 'the pointer does not replace the report');
    });
  });

  it('main\'s fallback route next, after an implementer that returned and a route that already advanced, gets the pointer instruction', async () => {
    await withTask(async (t) => {
      await t.start({ headless: true });
      await t.append(DECLINED);
      await t.edit();
      await t.held('green');
      const end = await t.next({ cause: 'route-next' });
      assert.equal(end.position, 'complete');
      assert.match(end.text, /the main session replies with this one line, nothing before or after it: Task report: \.ambicode\/tasks\/ord-7\/report\.md/);
    });
  });

  it('through main: the review ran, route next from main ends the route, and the report holds the round the implementer saved and the review line', async () => {
    await withTask(async (t, send, file) => {
      await t.start();
      await implementerNext(t);
      await send(stopped(await file('text', CHANGED)));
      await t.hook('checks-offer', 'skip — verification incomplete');
      const end = await t.review([]);
      assert.equal(end.position, 'complete');
      assert.match(end.text, new RegExp(`Task report: ${REPORT_PATH.replaceAll('.', '\\.')}`));
      assert.match(end.text, /the main session replies with this one line, nothing before or after it/, 'main\'s own route next keeps the pointer instruction');
      const report = await readFile(path.join(t.fx.repo.root, REPORT_PATH), 'utf8');
      assert.match(report, /^# Task report\n\*\*Done\*\*\n- src\/orders\.ts:2 seed the reduce/);
      assert.match(report, /\nReview\n- no findings/);
    });
  });

  it('a fix loop: both rounds reach the report, each from the note its implementer\'s stop saved', async () => {
    await withTask(async (t, send, file) => {
      await t.start();
      await implementerNext(t);
      await send(stopped(await file('text', CHANGED)));
      await t.hook('checks-offer', 'skip — verification incomplete');
      assert.equal((await t.review([finding({ id: 'F1' })])).position, 'fix');
      await t.edit();
      await t.held('green');
      const again = await t.next();
      assert.equal(again.position, 'report-step');
      const second = 'Changed:\n- src/orders.ts:3 guard the null list found in review.\nChecks: app/unit: passed\nGaps: none\n### Cross Boundary\n- src/report.ts:9 — read the guard.';
      await send(stopped(await file('text', second), { agent_id: 'a2' }));
      assert.equal((await notes(t, 'changed')).length, 2);
      assert.equal((await t.hook('review-again', 'skip')).position, 'complete');
      const report = await readFile(path.join(t.fx.repo.root, REPORT_PATH), 'utf8');
      assert.match(report, /\n- src\/orders\.ts:2 seed the reduce[^\n]*\n- src\/orders\.ts:3 guard the null list/);
      assert.match(report, /\n### Cross Boundary\n- src\/report\.ts:9 — read the guard\.\nChecks\n/);
    });
  });
});

describe('task route texts agree with the implementer role and the hooks', { concurrency: 4 }, () => {
  it('AM-2/1: the implementer runs no check and no route next; the route runs the checks on the changed files', async () => {
    assert.doesNotMatch(await text('agents', 'implementer.md'), /Run the `check` command|Run `route next`|Checks: <key>/);
    for (const name of ['change-work.md', 'fix-work.md']) {
      const work = await text('routes', 'task', name);
      assert.match(work, /Run no check and no `route next`: the route (re-)?runs the checks on the changed files/, name);
      assert.doesNotMatch(work, /--phase green|Last call/, name);
    }
  });

  it('AM-2/2: change.md and fix.md state the normal case and the hook exception that the hook text acts on', async () => {
    for (const name of ['change.md', 'fix.md']) {
      assert.match(await text('routes', 'task', name), /When it returns, run nothing: the hook advances the route/, name);
    }
    await withTask(async (t, send) => {
      await t.start();
      await t.edit();
      const prompt = `Implement the work described in ${path.join(t.dir, 'steps', 'work-change.md')}. The code is in the checkout.`;
      const out = (await send({ ...returned(), tool_input: { subagent_type: 'ambicode:implementer', prompt } })) as { hookSpecificOutput?: { additionalContext: string } };
      assert.match(out.hookSpecificOutput!.additionalContext, /Run the full checks/, 'the return advanced the route past change');
      assert.doesNotMatch(out.hookSpecificOutput!.additionalContext, /yourself/);
    });
  });

  it('AM-2/3: SKILL.md leaves the report to the route; main answers with the line it gives', async () => {
    const skill = (await text('skills', 'task', 'SKILL.md')).replace(/\s+/g, ' ');
    assert.doesNotMatch(skill, /carry them to the report/);
    assert.match(skill, /implementer subagent writes the code; the route runs the checks on the changed files, formats, reviews, keeps the record and builds the report from it/);
    assert.match(skill, /When the route ends, reply with the one `Task report:` line it gives/);
  });

  it('AM-2/4: the closing text and the role file say the route builds the report', async () => {
    await withTask(async (t, send, file) => {
      await t.start({ headless: true });
      await t.append(DECLINED);
      const end = await implementerNext(t);
      assert.match(end.text, /The report is saved at \.ambicode\/tasks\/ord-7\/report\.md/);
      assert.match(end.text, /The implementer ends with its final block as its instructions say; the main session replies with this one line, nothing before or after it: Task report: \.ambicode\/tasks\/ord-7\/report\.md/, 'one text for both callers: the implementer keeps its Changed block, main gets the pointer');
      await send(stopped(await file('handback', CHANGED)));
      assert.match(await readFile(path.join(t.fx.repo.root, REPORT_PATH), 'utf8'), /^# Task report\n\*\*Done\*\*\n- src\/orders\.ts:2 seed the reduce so an empty list totals 0\.\n/, 'the report carries the implementer\'s line for the file');
    });
    const role = await text('agents', 'implementer.md');
    assert.match(role, /Your final message is exactly this block; the route saves it as this round's record and builds the task report from it and the ledger/);
    assert.doesNotMatch(role, /write\` step|Report saved/);
  });
});
