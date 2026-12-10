import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { reviewResult } from '#testing/fixtures/review-fixture';
import { applyStatus } from './status.ts';

const withChecks = (exits: number[]) => ({ ...reviewResult(), omissions: [], checks: exits.map((exit, at) => ({ key: `app/check${at}`, phase: 'green' as const, exit, files: [] })) });

describe('applyStatus: a changed file the reviewer did not assess', () => {
  it('is a gap: a review with every check green and one unassessed file is partial, and complete without it', () => {
    const assessed = withChecks([0]);
    applyStatus(assessed, true);
    assert.equal(assessed.status, 'complete');
    const unassessed = { ...withChecks([0]), omissions: [{ kind: 'attention' as const, text: 'not assessed: src/b.ts' }] };
    applyStatus(unassessed, true);
    assert.equal(unassessed.status, 'partial');
    assert.match(String(unassessed.statusReason), /1 changed file\(s\) the reviewer did not assess/);
  });
});

describe('applyStatus: the latest green run of each check', () => {
  it('a failing check is a failure; a command the shell could not start says it did not start and is no failure', () => {
    const failed = withChecks([1]);
    applyStatus(failed, true);
    assert.match(String(failed.statusReason), /1 check\(s\) failed \(non-zero exit on the latest run\)/);
    const unstarted = withChecks([127]);
    applyStatus(unstarted, true);
    assert.equal(unstarted.status, 'partial');
    assert.match(String(unstarted.statusReason), /1 check\(s\) did not start \(the shell could not run the command\)/);
    assert.doesNotMatch(String(unstarted.statusReason), /failed/);
  });
});
