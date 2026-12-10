import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openWorkspace } from '#modules/config/workspace';
import { readLedger } from '#platform/ledger/ledger';
import { nodeFileSystem } from '#platform/ports/filesystem';
import { routeFixture } from '#testing/fixtures/route-fixture';
import { HEADLESS_FILE, TESTS_FILE } from '#harness/session/active-route';
import { HOOK_STATE_DIR_NAME } from '#types/platform/claude';
import type { Handler, StartInput } from '#types/harness';

const A = 'aaaaaaaa-1111-4111-8111-111111111111';
const HEAD = (skill: string) => `skill: ${skill}\nversion: 3\nsteps:\n`;

export const INVESTIGATE = `${HEAD('inv')}  - id: template
    actor: code
    when: args.hasRequirement
    run: [t.template]
  - id: fetch
    actor: model
    when: args.hasRequirement
    instruction: "Fetch the requirement.\\nThen run route next."
  - id: ground
    actor: code
    run: [t.ground]
    produces: [envelope, map, "policy{before-work}"]
    repeat: 2
  - id: scope
    actor: human
    when: map.empty
    gate:
      question: "Nothing matched. Where should I look?"
      options: ["search anyway"]
      default: "search anyway"
      onAnswer: { "*": "revise ground --term $answer" }
  - id: read
    actor: model
    payload: [t.ground]
    instruction: "Read the code.\\nKeep two hypotheses."
  - id: report-step
    actor: code
    run: [t.report]
    produces: ["policy{before-work}"]
  - id: write
    actor: model
    instruction: "Write the note."
    produces: ["note{investigation}"]
`;

export interface Counts { template: number; ground: number; report: number; terms: string[][] }

export function investigateHandlers(state: { candidates: number; payload?: string }, counts: Counts): Record<string, Handler> {
  return {
    't.template': async () => {
      counts.template += 1;
      return { state: 'ok', payload: 'template text' };
    },
    't.ground': async ({ ledger, revise }) => {
      counts.ground += 1;
      if (revise?.args['term'] !== undefined) counts.terms.push([...revise.args['term']]);
      const candidates = revise?.args['term'] === undefined ? state.candidates : 2;
      await ledger.append({ kind: 'envelope', sources: [], builtFrom: 'args', asked: [], missingAsked: [], hash: 'h' });
      await ledger.append({ kind: 'map', candidates, layers: [{ name: 'shortlist', ms: 1, hits: candidates }], terms: { pass1: [], pass2: [] }, limitations: [], index: 'none', bytes: 10 });
      await ledger.append({ kind: 'policy', stage: 'before-work', packs: [], rules: 0, omitted: 0, bytes: 10 });
      return { state: 'ok', payload: state.payload ?? 'map text' };
    },
    't.report': async ({ ledger }) => {
      counts.report += 1;
      await ledger.append({ kind: 'policy', stage: 'before-work', packs: [], rules: 0, omitted: 0, bytes: 10 });
      return { state: 'ok', payload: null };
    },
  };
}

const newCounts = (): Counts => ({ template: 0, ground: 0, report: 0, terms: [] });

async function inv(options: { candidates?: number; payload?: string; config?: string | null; extraRoutes?: Record<string, string>; handlers?: Record<string, Handler> } = {}) {
  const counts = newCounts();
  const state = { candidates: options.candidates ?? 3, ...(options.payload === undefined ? {} : { payload: options.payload }) };
  const fx = await routeFixture({
    routes: { inv: INVESTIGATE, ...(options.extraRoutes ?? {}) },
    handlers: { ...investigateHandlers(state, counts), ...(options.handlers ?? {}) },
    ...(options.config === undefined ? {} : { config: options.config }),
  });
  const start = (input: Partial<StartInput> = {}) =>
    fx.engine.start({ skill: 'inv', text: 'how does the cart work', requirements: [], task: 'cart', cwd: fx.repo.root, session: A, channel: 'hook', scratchpadDir: fx.scratchpad, ...input });
  const next = (input: Partial<Parameters<typeof fx.engine.advance>[0]> = {}) =>
    fx.engine.advance({ task: 'cart', cause: 'route-next', scratchpadDir: fx.scratchpad, ...input });
  return { fx, counts, state, start, next };
}

const stepRows = (entries: { kind: string; [k: string]: unknown }[]): string[] =>
  entries.filter((entry) => entry.kind === 'step').map((entry) => `${entry['step']}:${entry['status']}`);

describe('engine: entry points and the one algorithm', () => {
  it('03-E1/03-E4: start runs the reachable code and delivers the first model step; route next completes it and continues', async () => {
    const { fx, counts, start, next } = await inv();
    try {
      const first = await start();
      assert.equal(first.task, 'cart');
      assert.equal(first.position, 'read');
      assert.equal(counts.ground, 1);
      assert.equal(counts.template, 0);
      assert.match(first.text, /^\[ambicode\] inv · task cart · step read \(5\/7\)\nNow: Read the code\.\nThen: .*route next --task cart/);
      assert.match(first.text, /## t\.ground\nmap text/);
      assert.deepEqual(stepRows(await fx.ledger('cart')), ['template:skipped', 'fetch:skipped', 'ground:completed', 'scope:skipped', 'read:delivered']);
      const second = await next();
      assert.equal(second.position, 'write');
      assert.equal(counts.report, 1);
      assert.equal(counts.ground, 1);
      assert.deepEqual(stepRows(await fx.ledger('cart')).slice(5), ['read:completed', 'report-step:completed', 'write:delivered']);
    } finally {
      await fx.dispose();
    }
  });

  it('03-E1/03-E3: a command tail at a model step completes it exactly as route next does; delivery alone completes nothing', async () => {
    const { fx, start, next } = await inv();
    try {
      await start();
      assert.equal((await fx.kinds('cart', 'step')).some((entry) => entry['step'] === 'read' && entry['status'] === 'completed'), false);
      await next({ cause: 'requirements normalize' });
      const completed = (await fx.kinds('cart', 'step')).filter((entry) => entry['step'] === 'read' && entry['status'] === 'completed');
      assert.equal(completed.length, 1);
      assert.equal(completed[0]!['cause'], 'requirements normalize');
    } finally {
      await fx.dispose();
    }
  });

  it('03-E2: a start interrupts the live route on the same task and begins a new one', async () => {
    const { fx, counts, start } = await inv();
    try {
      const first = await start();
      const again = await start();
      assert.equal(again.position, first.position);
      assert.notEqual(again.routeId, first.routeId);
      assert.equal(counts.ground, 2);
      const exits = await fx.kinds('cart', 'exit');
      assert.deepEqual(exits.map((entry) => [entry['route'], entry['reason']]), [[first.routeId, 'interrupted']]);
    } finally {
      await fx.dispose();
    }
  });

  it('03-E1: a start whose delivery was lost begins a fresh route; the lost one is interrupted', async () => {
    const { fx, start } = await inv();
    try {
      const first = await start();
      const file = path.join(fx.repo.root, '.ambicode', 'tasks', 'cart', 'ledger.jsonl');
      const lines = (await readFile(file, 'utf8')).trim().split('\n');
      assert.equal(JSON.parse(lines.at(-1)!).status, 'delivered');
      await writeFile(file, `${lines.slice(0, -1).join('\n')}\n`);
      const restarted = await start();
      assert.equal(restarted.position, 'read');
      assert.notEqual(restarted.routeId, first.routeId);
      assert.equal((await fx.kinds('cart', 'exit')).at(-1)?.['reason'], 'interrupted');
    } finally {
      await fx.dispose();
    }
  });

  it('03-E2b: a start on another task interrupts the session route on the first task', async () => {
    const { fx, start } = await inv();
    try {
      const first = await start({ task: 'one' });
      await start({ task: 'two' });
      assert.deepEqual((await fx.kinds('one', 'exit')).map((entry) => [entry['route'], entry['reason']]), [[first.routeId, 'interrupted']]);
      assert.equal((await fx.kinds('two', 'exit')).length, 0);
    } finally {
      await fx.dispose();
    }
  });

  it('W3: a close of another task\'s route that fails (not busy) becomes a note naming the task and the error; the new route stays and the start answers', async () => {
    const { fx, start } = await inv();
    try {
      await start({ task: 'one' });
      const real = fx.runtime.fs;
      // The second task's lock and writes are untouched: only removing the first task's steps directory fails, as a read-only directory would.
      fx.runtime.fs = { ...real, remove: (target) => (target.includes(`${path.sep}one${path.sep}steps`) ? Promise.reject(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })) : real.remove(target)) };
      const two = await start({ task: 'two' });
      assert.equal(two.position, 'read');
      assert.match(two.text, /task one[^\n]*EACCES: permission denied/);
      assert.equal((await fx.kinds('two', 'route')).length, 1);
    } finally {
      await fx.dispose();
    }
  });

  /** The fixture repository moved to `<outer>/app`: a session that started one directory above it. */
  async function above() {
    // Ground opens the workspace from the runtime it is handed, as the task route's ground does (handlers.ts runnableByProject).
    const ground = investigateHandlers({ candidates: 3 }, newCounts())['t.ground']!;
    const { fx, start } = await inv({ handlers: { 't.ground': async (input) => { await openWorkspace(input.runtime); return ground(input); } } });
    const outer = await mkdtemp(path.join(tmpdir(), 'ambicode-above-'));
    await fx.repo.write('plan.md', '---\nstatus: accepted\n---\n\n# Plan\n\n## Iteration 1\nCount the cart.\n');
    await rename(fx.repo.root, path.join(outer, 'app'));
    const heads = async () => (await readLedger(nodeFileSystem, path.join(await realpath(outer), 'app', '.ambicode', 'tasks', 'cart'))).filter((entry) => entry.kind === 'route');
    return { fx, outer, start: (input: Partial<StartInput>) => start({ cwd: outer, channel: 'cli', ...input }), heads, done: async () => { await fx.dispose(); await rm(outer, { recursive: true, force: true }); } };
  }

  it('W2: a start from the directory above the configured repository opens that repository and writes its ledger there', async () => {
    const { start, heads, done } = await above();
    try {
      assert.equal((await start({})).position, 'read');
      assert.equal((await heads()).length, 1);
    } finally {
      await done();
    }
  });

  it('W2: a relative --plan from the directory above resolves against that directory and is recorded repository-relative; one that names nothing says so', async () => {
    const { start, heads, done } = await above();
    try {
      const first = await start({ plan: 'app/plan.md' });
      assert.equal(((await heads())[0]!['args'] as { plan: string | null }).plan, 'plan.md');
      assert.doesNotMatch(first.text, /--plan/);
      const second = await start({ plan: 'app/missing.md' });
      assert.match(second.text, /--plan app\/missing\.md names no plan/);
    } finally {
      await done();
    }
  });

  it('R2: a CLI start whose cwd was moved into the task\'s repository reads a relative --plan from the directory the shell ran in', async () => {
    const { fx, outer, start, heads, done } = await above();
    try {
      fx.runtime.invokedFrom = outer;
      const moved = await start({ cwd: path.join(await realpath(outer), 'app'), plan: 'app/plan.md' });
      assert.doesNotMatch(moved.text, /names no plan/);
      assert.equal(((await heads())[0]!['args'] as { plan: string | null }).plan, 'plan.md');
    } finally {
      await done();
    }
  });

  it('R3: a --plan that cannot be read says so, not "missing or empty"', async () => {
    const { outer, start, done } = await above();
    try {
      await mkdir(path.join(outer, 'app', 'docs'));
      const unreadable = await start({ plan: 'app/docs' });
      assert.match(unreadable.text, /--plan app\/docs cannot be read: EISDIR/);
      assert.doesNotMatch(unreadable.text, /missing or empty/);
    } finally {
      await done();
    }
  });
});

describe('engine: templates, scope revises and re-entry (S9)', () => {
  it('S9/03-F12: the template completes once; a scope revise does not rerun it; a scope revise re-enters ground only', async () => {
    const { fx, counts, state, start, next } = await inv({ candidates: 0 });
    try {
      const requirement = 'https://example.invalid/browse/ORD-17';
      const first = await start({ requirements: [requirement], task: 'ORD-17' });
      assert.equal(first.position, 'fetch');
      assert.equal(counts.template, 1);
      assert.equal(counts.ground, 0);

      const gate = await next({ task: 'ORD-17' });
      assert.equal(gate.position, 'scope');
      assert.match(gate.text, /Nothing matched\. Where should I look\?\n.*search anyway.*default if nobody answers/s);
      assert.match(gate.text, /\[ambicode gate scope \d+\]/);
      assert.equal(counts.ground, 1);
      await next({ task: 'ORD-17' });
      assert.equal(counts.template, 1);
      assert.equal(counts.ground, 1);

      state.candidates = 0;
      const after = await next({ task: 'ORD-17', answers: [{ gate: 'scope', option: 'src/cart' }] });
      assert.equal(after.position, 'read');
      assert.equal(counts.template, 1);
      assert.equal(counts.ground, 2);
      assert.deepEqual(counts.terms, [['src/cart']]);
      const entries = await fx.ledger('ORD-17');
      assert.equal(entries.filter((entry) => entry.kind === 'step' && entry['step'] === 'template' && entry['status'] === 'completed').length, 1);
      const revise = entries.find((entry) => entry.kind === 'revise')!;
      assert.deepEqual([revise['from'], revise['via'], revise['args']], ['ground', 'model', { term: ['src/cart'] }]);
    } finally {
      await fx.dispose();
    }
  });

});

describe('engine: a session\'s guard markers go with the route that set them', () => {
  const B = 'bbbbbbbb-2222-4222-8222-222222222222';
  const markers = (scratchpad: string) => ({ headless: path.join(scratchpad, HOOK_STATE_DIR_NAME, HEADLESS_FILE), tests: path.join(scratchpad, HOOK_STATE_DIR_NAME, TESTS_FILE) });
  const present = (file: string): Promise<boolean> => readFile(file, 'utf8').then(() => true, () => false);
  /** What the tests step leaves for the guard; the investigate route here has no red check, so the file stands for one. */
  const markTested = async (scratchpad: string): Promise<void> => writeFile(markers(scratchpad).tests, '/repo/src/a.spec.ts\n');

  it('I3 route stop from the CLI, which has no scratchpad, clears the markers in the scratchpad the hook-started route recorded', async () => {
    const { fx, start } = await inv();
    try {
      const own = markers(fx.scratchpad);
      await start({ headless: true });
      await markTested(fx.scratchpad);
      assert.deepEqual([await present(own.headless), await present(own.tests)], [true, true]);
      await fx.engine.stop('cart', 'blocked', 'stopped from the CLI');
      assert.deepEqual([await present(own.headless), await present(own.tests)], [false, false]);
    } finally {
      await fx.dispose();
    }
  });

  it('I4 a start that closes another session\'s route clears that session\'s markers, and keeps its own', async () => {
    const { fx, start } = await inv();
    const scratchB = await fx.runtime.fs.temporaryDirectory('ambicode-scratch-');
    try {
      const a = markers(fx.scratchpad);
      await start({ headless: true });
      await markTested(fx.scratchpad);
      await start({ session: B, scratchpadDir: scratchB, headless: true });
      assert.deepEqual((await fx.kinds('cart', 'exit')).map((entry) => entry['reason']), ['interrupted']);
      assert.deepEqual([await present(a.headless), await present(a.tests)], [false, false], 'session A has no live route: nothing of it may stay denied');
      assert.equal(await present(markers(scratchB).headless), true, 'the starting route\'s own marker survives');
    } finally {
      await fx.runtime.fs.remove(scratchB);
      await fx.dispose();
    }
  });

  it('I4 a start that closes the same session\'s earlier route, on its task or on another, keeps the new route\'s headless marker', async () => {
    const { fx, start } = await inv();
    try {
      const own = markers(fx.scratchpad);
      await start({ headless: true });
      await start({ headless: true });
      assert.equal(await present(own.headless), true, 'restart on the same task');
      await start({ task: 'other', headless: true });
      assert.deepEqual((await fx.kinds('cart', 'exit')).map((entry) => entry['reason']), ['interrupted', 'interrupted']);
      assert.equal(await present(own.headless), true, 'the other task\'s start closed the cart route through closedOthers');
    } finally {
      await fx.dispose();
    }
  });

  it('R1 a start of another session that closes one of a session\'s two live routes leaves that session\'s markers: the other route still stands', async () => {
    const { fx, start } = await inv();
    const scratchB = await fx.runtime.fs.temporaryDirectory('ambicode-scratch-');
    try {
      const a = markers(fx.scratchpad);
      // Parallel subagents share the session id and start through the CLI, so neither ends the other.
      await start({ headless: true });
      await start({ task: 'other', headless: true, channel: 'cli' });
      await markTested(fx.scratchpad);
      await start({ session: B, scratchpadDir: scratchB });
      assert.deepEqual((await fx.kinds('cart', 'exit')).map((entry) => entry['reason']), ['interrupted']);
      assert.deepEqual((await fx.kinds('other', 'exit')).map((entry) => entry['reason']), []);
      assert.deepEqual([await present(a.headless), await present(a.tests)], [true, true]);
    } finally {
      await fx.runtime.fs.remove(scratchB);
      await fx.dispose();
    }
  });

  it('M2 stopping a session\'s headless route while it keeps an interactive live one turns the headless marker off, the tests marker stays', async () => {
    const { fx, start } = await inv();
    try {
      const a = markers(fx.scratchpad);
      await start({ task: 'other', channel: 'cli' });
      await start({ headless: true, channel: 'cli' });
      await markTested(fx.scratchpad);
      assert.equal(await present(a.headless), true);
      await fx.engine.stop('cart', 'blocked', 'the headless one');
      assert.deepEqual([await present(a.headless), await present(a.tests)], [false, true]);
    } finally {
      await fx.dispose();
    }
  });

  it('R7 route stop of one of a session\'s two live routes leaves its markers; stopping the last one clears them', async () => {
    const { fx, start } = await inv();
    try {
      const a = markers(fx.scratchpad);
      await start({ headless: true });
      await start({ task: 'other', headless: true, channel: 'cli' });
      await markTested(fx.scratchpad);
      await fx.engine.stop('cart', 'blocked', 'first of two');
      assert.deepEqual([await present(a.headless), await present(a.tests)], [true, true]);
      await fx.engine.stop('other', 'blocked', 'the last');
      assert.deepEqual([await present(a.headless), await present(a.tests)], [false, false]);
    } finally {
      await fx.dispose();
    }
  });
});

describe('engine: a deferred code step is run by the model\'s route next, not by the hook launch', () => {
  const ROUTE = `${HEAD('two')}  - { id: quick, actor: code, run: [t.quick] }
  - { id: slow, actor: code, defer: true, run: [t.slow] }
  - { id: read, actor: model, instruction: "Read the code." }
`;
  async function two() {
    const ran: string[] = [];
    const fx = await routeFixture({
      routes: { two: ROUTE },
      handlers: { 't.quick': async () => { ran.push('quick'); return { state: 'ok', payload: null }; }, 't.slow': async () => { ran.push('slow'); return { state: 'ok', payload: 'slow text' }; } },
    });
    const start = (channel: 'hook' | 'cli') => fx.engine.start({ skill: 'two', text: 'x', requirements: [], task: 'cart', cwd: fx.repo.root, session: A, channel, scratchpadDir: fx.scratchpad });
    return { fx, ran, start };
  }

  it('a hook start stops before the deferred step and the message names route next with the task', async () => {
    const { fx, ran, start } = await two();
    try {
      const first = await start('hook');
      assert.deepEqual(ran, ['quick']);
      assert.equal(first.position, 'slow');
      const text = await readFile(first.file!, 'utf8');
      assert.match(text, /Then: .*ambicode\.mjs.* route next --task cart/);
      assert.deepEqual(stepRows(await fx.ledger('cart')), ['quick:completed']);
    } finally {
      await fx.dispose();
    }
  });

  it('route next on the cli channel then runs the deferred step in the same route and reaches the model step', async () => {
    const { fx, ran, start } = await two();
    try {
      await start('hook');
      const second = await fx.engine.advance({ task: 'cart', cause: 'route-next', scratchpadDir: fx.scratchpad });
      assert.deepEqual(ran, ['quick', 'slow']);
      assert.equal(second.position, 'read');
      assert.equal((await fx.kinds('cart', 'route')).length, 1);
    } finally {
      await fx.dispose();
    }
  });

  it('a cli start runs both code steps', async () => {
    const { fx, ran, start } = await two();
    try {
      assert.equal((await start('cli')).position, 'read');
      assert.deepEqual(ran, ['quick', 'slow']);
    } finally {
      await fx.dispose();
    }
  });
});
