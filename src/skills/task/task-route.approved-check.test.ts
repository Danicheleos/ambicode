import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { finding } from '#testing/fixtures/review-fixture';
import { taskFixture } from '#testing/fixtures/task-fixture';
import { CHECK_CONFIG, COMMAND_PACK } from '#testing/fixtures/check-fixture';

type Fixture = Awaited<ReturnType<typeof taskFixture>>;

async function withTask(body: (t: Fixture) => Promise<void>): Promise<void> {
  const t = await taskFixture({ config: CHECK_CONFIG });
  try {
    await body(t);
  } finally {
    await t.fx.dispose();
  }
}

const GATE = 'check-only-unauthorized';
const prints = async (t: Fixture) => (await t.kinds('gate')).filter((entry) => entry['gate'] === GATE);

/** The change step ended (the implementer's return advances it), so the position is already past `change` when the model asks for a whole-project check. */
async function askAll(t: Fixture) {
  await t.start();
  await t.edit();
  await t.check('green', null);
  return t.runCheck({ name: 'typecheck', files: [], phase: 'green' });
}

describe('an all-form check that needs approval (A5)', () => {
  it('the question names the whole project, not an empty file list', async () => {
    await withTask(async (t) => {
      assert.equal((await askAll(t)).outcome, 'waiting');
      const [print] = await prints(t);
      assert.match(String(print?.['question']), /^Run app\/typecheck on the whole project\?/);
    });
  });

  it('the file form keeps its file list in the question', async () => {
    await withTask(async (t) => {
      await t.start();
      await t.edit();
      await t.held('green');
      assert.equal((await t.runCheck({ name: 'e2e', phase: 'green' })).outcome, 'waiting');
      assert.match(String((await prints(t))[0]?.['question']), /^Run app\/e2e on src\/a\.spec\.ts\?/);
    });
  });

  it('approving runs the check and ledgers it, and the key is not asked again', async () => {
    await withTask(async (t) => {
      assert.equal((await askAll(t)).outcome, 'waiting');
      await t.hook(GATE, 'approve');
      assert.equal((await t.runCheck({ name: 'typecheck', files: [], phase: 'green' })).outcome, 'ran');
      const ran = (await t.kinds('check')).filter((entry) => entry['key'] === 'app/typecheck');
      assert.equal(ran.length, 1);
      assert.deepEqual([ran[0]?.['files'], ran[0]?.['phase']], [[], 'green']);
      assert.equal((await prints(t)).length, 1);
    });
  });
});

describe('a route that ends with a gate printed lists it unanswered (A5)', () => {
  it('a question raised in fix and left printed while the route ends is listed on the exit and takes no default', async () => {
    await withTask(async (t) => {
      await t.start();
      await t.edit();
      await t.check('green', null);
      assert.equal((await t.review([finding({ id: 'F1' })])).position, 'fix');
      assert.equal((await t.runCheck({ name: 'typecheck', files: [], phase: 'green' })).outcome, 'waiting');
      const [print] = await prints(t);
      await t.held('green');
      await t.next();
      await t.hook('review-again', 'skip');
      await t.fx.engine.stop('ord-7', 'blocked')
      const answered = [...(await t.kinds('default-taken')), ...(await t.kinds('acceptance')), ...(await t.kinds('declined'))].filter((entry) => entry['instance'] === print!.id);
      assert.deepEqual(answered, []);
      assert.deepEqual((await t.kinds('exit')).at(-1)?.['unanswered'], [GATE]);
    });
  });
});

describe('a propose format key and a fix round (B1)', () => {
  it('the answer given before the review stands: the end format run asks nothing again and formats the fix round', async () => {
    const config = CHECK_CONFIG.split('\n').filter((line) => !/^\s+(e2e|typecheck):/.test(line)).join('\n');
    const t = await taskFixture({ config, pack: COMMAND_PACK.replace('{ command: format, action: run', '{ command: format, action: propose') });
    try {
      await t.start();
      await t.edit();
      await t.held('green');
      await t.next();
      assert.equal((await prints(t)).length, 1);
      await t.hook(GATE, 'approve');
      assert.deepEqual((await t.kinds('format')).map((entry) => entry['outcome']), ['formatted']);
      assert.equal((await t.review([finding({ id: 'F1' })])).position, 'fix');
      await t.held('green');
      await t.next();
      await t.hook('review-again', 'skip');
      assert.deepEqual((await t.kinds('format')).map((entry) => entry['outcome']), ['formatted', 'formatted']);
      assert.equal((await prints(t)).length, 1, 'no second question');
    } finally {
      await t.fx.dispose();
    }
  });
});

describe('a propose format key in two projects (B13)', () => {
  const WEB = '  - { id: web, root: "web", paths: [web/], policyFiles: [.ambicode/policies/cmds.yaml], ecosystem: { languages: [typescript], frameworks: [], packageManager: null }, checks: { unit: { all: "jest", file: "jest {file}" }, format: { all: null, file: "fmt {file}" } } }\n';
  const options = { config: `${CHECK_CONFIG}${WEB}`, pack: COMMAND_PACK.replace('{ command: format, action: run', '{ command: format, action: propose') };

  it('each key is asked on its own print with its own files, and the second answer formats only the second project', async () => {
    const t = await taskFixture(options);
    try {
      await t.start();
      await t.edit();
      await t.fx.repo.write('web/x.ts', 'x\n');
      await t.held('green');
      await t.next();
      const asked = async () => (await prints(t)).map((print) => (print['values'] as { key: string[]; files: string[] }));
      assert.deepEqual(await asked(), [{ key: ['app/format'], files: ['src/orders.ts'] }]);
      await t.hook(GATE, 'approve');
      assert.deepEqual((await asked()).at(-1), { key: ['web/format'], files: ['web/x.ts'] });
      await t.hook(GATE, 'approve');
      assert.deepEqual((await t.kinds('format')).map((entry) => [entry['key'], entry['files']]), [['app/format', []], ['web/format', []]]);
      assert.equal((await asked()).length, 2);
    } finally {
      await t.fx.dispose();
    }
  });
});
