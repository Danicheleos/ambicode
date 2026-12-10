import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { taskFixture } from '#testing/fixtures/task-fixture';
import { gapsOf } from '#modules/evidence/report/report';
import { CHECK_CONFIG } from '#testing/fixtures/check-fixture';

type Fixture = Awaited<ReturnType<typeof taskFixture>>;

/** A recorded review whose result file holds `body` (null: no file at all), the route having reached the review. */
async function reviewed(t: Fixture, body: string | null): Promise<void> {
  await t.start({ text: 'fix `total` for an empty list iteration 1' });
  await t.edit();
  assert.equal((await t.check('green', null)).position, 'review-agent');
  // The recorded entry answers the pin's pending one by its id, as review.record writes it; the pin wrote the file at `result`.
  const pending = (await t.kinds('review')).findLast((entry) => entry['stage'] === 'pending')!;
  if (body === null) await rm(path.join(t.fx.repo.root, String(pending['result'])));
  else await t.fx.repo.write(String(pending['result']), body);
  const entry = await t.append({ kind: 'review', reviewId: pending['reviewId'], result: pending['result'], status: 'complete', stage: 'recorded', reviewerRan: true, findings: 0 });
  await t.next({ cause: 'route-next', produced: [entry.id] });
}

describe('task review.evaluate: a result file that cannot be read is a failed review', () => {
  for (const [label, body, cause] of [
    ['malformed JSON', '{"reviewId": "x",', /JSON/],
    ['a JSON that is not a review result', '{"ok": true}', /not a review result/],
    ['a result file that is not there', null, /ENOENT/],
  ] as const) {
    it(`${label}: the route ends done, the review is failed with its cause, and the report lists the gap`, async () => {
      const t = await taskFixture();
      try {
        await reviewed(t, body);
        const [exit] = await t.kinds('exit');
        assert.equal(exit?.['reason'], 'done');
        const failed = (await t.kinds('review')).at(-1)!;
        assert.equal(failed['status'], 'error');
        assert.equal(failed['reviewId'], (await t.kinds('review')).find((entry) => entry['stage'] === 'pending')!['reviewId']);
        assert.match(String(failed['statusReason']), cause);
        assert.match(gapsOf(await t.ledger()).join('\n'), /The independent review failed/);
      } finally {
        await t.fx.dispose();
      }
    });
  }
});

describe('task review pin: a change over the review input limit', () => {
  it('skips the review with a Not verified gap naming the reason; the route goes on to its report and ends done', async () => {
    const config = CHECK_CONFIG.split('\n').filter((line) => !/^\s+e2e:/.test(line)).join('\n').replace('maxChangedLines: 2000', 'maxChangedLines: 1');
    const t = await taskFixture({ config });
    try {
      await t.start({ text: 'fix `total` for an empty list iteration 1' });
      await t.edit();
      await t.check('green', null);
      assert.deepEqual((await t.kinds('exit')).map((exit) => exit['reason']), ['done']);
      assert.deepEqual(await t.kinds('review'), [], 'no review was pinned or recorded');
      assert.match(gapsOf(await t.ledger()).join('\n'), /larger than the configured input limits[^\n]*changed lines: 2, limit 1 \(skills\.review\.maxChangedLines\)/);
    } finally {
      await t.fx.dispose();
    }
  });
});
