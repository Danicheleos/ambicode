import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { taskFixture } from '#testing/fixtures/task-fixture';
import { gapsOf } from '#modules/evidence/report/report';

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
    it(`${label}: the route ends blocked, the review is failed with its cause, and the report lists the gap`, async () => {
      const t = await taskFixture();
      try {
        await reviewed(t, body);
        const [exit] = await t.kinds('exit');
        assert.equal(exit?.['reason'], 'blocked');
        assert.match(String(exit?.['detail']), /independent review failed/);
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
