import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { finding, reviewResult } from '#testing/fixtures/review-fixture';
import { evaluateReview } from './review-evaluation.ts';
import type { ReviewEntry } from '#types/modules/checks';

const reviewEntry = (fields: Record<string, unknown> = {}) => ({ id: 'rv', at: '2026-01-01T00:00:00Z', kind: 'review', route: 'route-1', reviewerRan: true, ...fields }) as ReviewEntry;
const at = (path: string, id: string) => finding({ id, location: { oldPath: path, newPath: path, side: 'new', line: 1 } });
const result = (...paths: string[]) => reviewResult({ kind: 'working', findings: paths.map((p, i) => at(p, `f${i + 1}`)) });

describe('evaluateReview (07-V)', () => {
  it('07-V1: any finding revises fix, in or out of the touched files', () => {
    const out = evaluateReview(reviewEntry(), result('src/a.ts', 'src/other.ts'));
    assert.equal(out.next, 'revise-fix');
    assert.ok(out.next === 'revise-fix' && out.findings.length === 2);
    assert.match(out.next === 'revise-fix' ? out.findings[1]! : '', /^f2 src\/other\.ts:1 — /);
  });

  it('a file-level finding is named "whole file", not by its line number', () => {
    const out = evaluateReview(reviewEntry(), reviewResult({ kind: 'working', findings: [finding({ id: 'f1', scope: 'file', location: { oldPath: 'src/a.ts', newPath: 'src/a.ts', side: 'new', line: 1 } })] }));
    assert.match(out.next === 'revise-fix' ? out.findings[0]! : '', /^f1 src\/a\.ts whole file — /);
  });

  it('07-V2: no finding, no result, or a reviewer that did not run proceeds', () => {
    assert.deepEqual(evaluateReview(reviewEntry(), result()), { next: 'proceed', notFixed: [] });
    assert.deepEqual(evaluateReview(reviewEntry(), null), { next: 'proceed', notFixed: [] });
    assert.deepEqual(evaluateReview(reviewEntry({ reviewerRan: false }), result('src/a.ts')), { next: 'proceed', notFixed: [] });
  });

  it('only findings at or above the threshold (default medium) go to fix; the others come back as notFixed with id, place and problem; none reaching it proceeds', () => {
    const risky = reviewResult({ kind: 'working', findings: [finding({ id: 'lo', risk: 'low', problem: 'rename it' }), finding({ id: 'hi', risk: 'high' }), finding({ id: 'me', risk: 'medium' }), finding({ id: 'cr', risk: 'critical', scope: 'file' })] });
    const out = evaluateReview(reviewEntry(), risky);
    assert.ok(out.next === 'revise-fix');
    assert.deepEqual(out.findings.map((line) => line.split(' ')[0]), ['hi', 'me', 'cr']);
    assert.deepEqual(out.notFixed, ['lo src/orders.ts:2 — rename it']);
    const high = evaluateReview(reviewEntry(), risky, 'high');
    assert.ok(high.next === 'revise-fix' && high.findings.length === 2 && high.notFixed.length === 2);
    const lows = reviewResult({ kind: 'working', findings: [finding({ id: 'lo', risk: 'low' })] });
    assert.equal(evaluateReview(reviewEntry(), lows).next, 'proceed');
    assert.equal(evaluateReview(reviewEntry(), lows, 'low').next, 'revise-fix');
  });

  it('07-V3: a finding line is one line, with the whole problem', () => {
    const long = finding({ id: 'f1', problem: `first\n${'x'.repeat(400)}` });
    const out = evaluateReview(reviewEntry(), reviewResult({ kind: 'working', findings: [long] }));
    assert.ok(out.next === 'revise-fix' && !out.findings[0]!.includes('\n'));
    assert.ok(out.next === 'revise-fix' && out.findings[0]!.includes(` — first ${'x'.repeat(400)} | suggested: `));
  });

  it('07-V5: a long suggested comment reaches the fix step whole', () => {
    const long = finding({ id: 'f1', suggestedComment: 'y'.repeat(900) });
    const out = evaluateReview(reviewEntry(), reviewResult({ kind: 'working', findings: [long] }));
    assert.ok(out.next === 'revise-fix' && out.findings[0]!.split(' | suggested: ')[1] === 'y'.repeat(900));
  });

  it('07-V4: the fix step also gets the suggested comment, on the same single line', () => {
    const one = finding({ id: 'f1', suggestedComment: 'Seed the reduce\nwith zero.' });
    const out = evaluateReview(reviewEntry(), reviewResult({ kind: 'working', findings: [one] }));
    assert.ok(out.next === 'revise-fix' && !out.findings[0]!.includes('\n'));
    assert.match(out.next === 'revise-fix' ? out.findings[0]! : '', / \| suggested: Seed the reduce with zero\.$/);
  });
});
