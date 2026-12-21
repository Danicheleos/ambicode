import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { gapsOf } from '#modules/evidence/report/report';
import { CHECK_CONFIG, CHECK_TASK } from '#testing/fixtures/check-fixture';
import { reviewRouteFixture } from '#testing/fixtures/review-route-fixture';
import { taskFixture } from '#testing/fixtures/task-fixture';

const ANSWER = '```json\n{"findings":[],"coverageNotes":["read only the diff"]}\n```';
const FINDING = { risk: 'high', confidence: 'high', category: 'correctness', location: { oldPath: 'src/orders.ts', newPath: 'src/orders.ts', side: 'new', line: 2 }, problem: 'seeds nothing', impact: 'i', confidenceReason: 'c', suggestedComment: 'seed the reduce' };

const checksOf = (checks: string): string => CHECK_CONFIG.replace(/checks:[\s\S]*$/, `checks:\n${checks}`);
const REVIEW_CONFIG = checksOf('      unit: { all: null, file: "true {file}" }\n      typecheck: { all: "tsc --noEmit", file: null }\n      format: { all: null, file: "fmt {file}" }\n');

/** What the reviewer's Write tool leaves: its answer in the review folder, which the route reads at `route next`. */
const answer = (folder: string, text: string) => writeFile(path.join(folder, 'answer.json'), text);

/** The readback delivers the record as a pointer to its payload file: the text is read from the file the step names. */
const recordOf = async (text: string): Promise<string> => {
  const file = /^## review\.record\nRead (.+) \(\d+ bytes\) with your first reads\.$/m.exec(text)?.[1];
  assert.ok(file !== undefined, `the readback names the record file: ${text.slice(0, 300)}`);
  return readFile(file, 'utf8');
};

describe('review route: route next records the reviewer answer file', { concurrency: 4 }, () => {
  it('the work file names the answer file and carries neither a cd line nor the request', async () => {
    const t = await reviewRouteFixture({ config: REVIEW_CONFIG });
    try {
      await t.start({ text: 'request-7f3a' });
      assert.equal((await t.hook('estimate', 'run')).position, 'review-agent');
      const work = await readFile(path.join(t.dir, 'steps', 'work-review-agent.md'), 'utf8');
      assert.match(work, /answer: .*[\\/]1[\\/]answer\.json/);
      assert.doesNotMatch(work, /Run commands from|cd '|review record|request-7f3a/);
    } finally {
      await t.fx.dispose();
    }
  });

  it('route next records the answer and points the readback at the report file, under review.record', async () => {
    const t = await reviewRouteFixture({ config: REVIEW_CONFIG });
    try {
      await t.start();
      await answer(t.bundle, ANSWER);
      const next = await t.next();
      assert.equal(next.position, 'readback');
      const record = await recordOf(next.text);
      assert.doesNotMatch(next.text, /WHAT WAS REVIEWED|read only the diff/, 'the record text is not inlined');
      assert.match(record, /^1\. WHAT WAS REVIEWED[\s\S]*4\. OMISSIONS/);
      assert.match(record, /read only the diff/);
      assert.ok(record.includes(`The full report: ${pathToFileURL(path.join(await realpath(t.bundle), 'report.txt')).href}`), 'the readback is given the report as a file URL though no finding was recorded');
      assert.deepEqual((await t.kinds('review')).map((entry) => entry['stage']), ['pending', 'recorded']);
      assert.equal((await t.kinds('review')).at(-1)?.['status'], 'partial');
    } finally {
      await t.fx.dispose();
    }
  });

  it('a review with no recorded check never reads as a pass: the brief says no check, the result is partial with that gap, the report says passed nowhere', async () => {
    const t = await reviewRouteFixture({ config: checksOf('      unit: { all: null, file: null }\n      typecheck: { all: null, file: null }\n') });
    try {
      await t.start();
      assert.deepEqual(await t.kinds('check'), []);
      const brief = await readFile(path.join(t.bundle, 'brief.md'), 'utf8');
      assert.match(/## Check results\n([\s\S]*?)(?=\n## |$)/.exec(brief)?.[1] ?? '', /No check recorded for this task: nothing was verified by execution/);
      await answer(t.bundle, ANSWER);
      await t.next();
      const recorded = (await t.kinds('review')).at(-1)!;
      assert.equal(recorded['status'], 'partial');
      assert.match(String(recorded['statusReason']), /no check recorded, so nothing was verified by execution/);
      assert.doesNotMatch(await readFile(path.join(t.bundle, 'report.txt'), 'utf8'), /passed/i);
    } finally {
      await t.fx.dispose();
    }
  });

  it('a large report is whole in the record file, part 4 included, and the message stays small', async () => {
    const t = await reviewRouteFixture({ config: REVIEW_CONFIG });
    try {
      await t.start();
      await answer(t.bundle, JSON.stringify({ findings: [], coverageNotes: Array.from({ length: 200 }, (_, at) => `note ${at}: ${'x'.repeat(80)}`) }));
      const next = await t.next();
      assert.ok(next.bytes < 4_000, `${next.bytes}`);
      assert.match(await recordOf(next.text), /4\. OMISSIONS[\s\S]*note 199/);
    } finally {
      await t.fx.dispose();
    }
  });

  it('no answer file is a failed review, not a clean one: recorded error, the reason printed, a gap on the report', async () => {
    const t = await reviewRouteFixture({ config: REVIEW_CONFIG });
    try {
      await t.start();
      const next = await t.next();
      assert.equal(next.position, 'readback');
      assert.match(await recordOf(next.text), /No finding list was produced[\s\S]*the reviewer wrote no answer\.json/);
      assert.deepEqual([(await t.kinds('review')).at(-1)?.['stage'], (await t.kinds('review')).at(-1)?.['status']], ['recorded', 'error']);
      assert.match(gapsOf(await t.ledger()).join('\n'), /The independent review failed/);
    } finally {
      await t.fx.dispose();
    }
  });

  it('an answer file that is not JSON is a failed review and its text is kept beside the result', async () => {
    const t = await reviewRouteFixture({ config: REVIEW_CONFIG });
    try {
      await t.start();
      await answer(t.bundle, 'looks fine to me');
      assert.match(await recordOf((await t.next()).text), /not JSON/);
      assert.equal((await t.kinds('review')).at(-1)?.['status'], 'error');
      assert.equal(await readFile(path.join(t.bundle, 'rejected-output.txt'), 'utf8'), 'looks fine to me\n');
    } finally {
      await t.fx.dispose();
    }
  });
});

describe('task route: route next records the reviewer answer file', { concurrency: 4 }, () => {
  async function toReviewer(t: Awaited<ReturnType<typeof taskFixture>>) {
    await t.start();
    await t.edit();
    return t.check('green', { ran: 1, failed: 0 });
  }
  const bundle = (t: Awaited<ReturnType<typeof taskFixture>>) => path.join(t.dir, 'reviews', '1');

  it('a clean answer file is recorded and route next ends the route', async () => {
    const t = await taskFixture();
    try {
      assert.equal((await toReviewer(t)).position, 'review-agent');
      await answer(bundle(t), ANSWER);
      assert.equal((await t.next()).position, 'complete');
      assert.deepEqual((await t.kinds('review')).map((entry) => entry['stage']), ['pending', 'recorded']);
      assert.equal((await t.kinds('revise')).length, 0);
    } finally {
      await t.fx.dispose();
    }
  });

  it('a recorded finding sends route next to fix', async () => {
    const t = await taskFixture();
    try {
      await toReviewer(t);
      await answer(bundle(t), `\`\`\`json\n${JSON.stringify({ findings: [FINDING], coverageNotes: [] })}\n\`\`\``);
      assert.equal((await t.next()).position, 'fix');
    } finally {
      await t.fx.dispose();
    }
  });

  it('no answer file is a failed review and a gap on the report, never a clean one', async () => {
    const t = await taskFixture();
    try {
      await toReviewer(t);
      const ended = await t.next();
      assert.equal(ended.position, 'complete', 'a failed review ends the route: no write step');
      assert.equal((await t.kinds('exit')).at(-1)?.['reason'], 'done');
      assert.equal((await t.kinds('review')).at(-1)?.['status'], 'error');
      assert.match(gapsOf(await t.ledger()).join('\n'), /The independent review failed/);
    } finally {
      await t.fx.dispose();
    }
  });
});
