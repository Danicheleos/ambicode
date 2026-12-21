import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ReviewResult } from '#types/modules/review';
import { finding, reviewResult } from '#testing/fixtures/review-fixture';
import { renderReport } from './report.ts';
import { applyStatus } from './status.ts';

function render(checks: ReviewResult['checks']): string {
  return renderReport({ result: { ...reviewResult(), checks }, resultPath: '/work/app/.ambicode/reviews/r-0001/result.json' });
}

const after = (text: string, ...parts: string[]): void => {
  const at = parts.map((part) => text.indexOf(part));
  assert.ok(at.every((index) => index >= 0), JSON.stringify(parts.filter((_, i) => at[i]! < 0)));
  assert.deepEqual(at, [...at].sort((a, b) => a - b), `order: ${parts.join(' < ')}`);
};

describe('the verification section lists recorded checks', () => {
  it('prints key, exit and files of a recorded check, never a phase', () => {
    const text = render(reviewResult().checks);
    assert.match(text, /web\/lint: exit 1/);
    assert.doesNotMatch(text, /green/);
    assert.ok(text.includes('src/orders.ts'));
  });

  it('a check whose command did not start (exit 127) reads "did not start (exit 127)", not FAILED; a real failure still reads FAILED', () => {
    const text = render([{ key: 'app/unit', phase: 'green', exit: 127, files: [] }, { key: 'app/lint', phase: 'green', exit: 2, files: [] }]);
    const line = (key: string) => text.split('\n').find((row) => row.includes(key))!;
    assert.match(line('app/unit'), /did not start \(exit 127\)/);
    assert.doesNotMatch(line('app/unit'), /FAILED/);
    assert.match(line('app/lint'), /FAILED/);
  });

  it('a failed check prints its last line after FAILED; a check without one prints none', () => {
    const text = render([{ key: 'app/unit', phase: 'green', exit: 1, files: [], lastLine: "Error: Cannot find module 'vitest'" }, { key: 'app/lint', phase: 'green', exit: 2, files: [] }]);
    const line = (key: string) => text.split('\n').find((row) => row.includes(key))!;
    assert.match(line('app/unit'), /exit 1  FAILED  last line: Error: Cannot find module 'vitest'$/);
    assert.doesNotMatch(line('app/lint'), /last line/);
  });

  it('says no check was recorded when there is none', () => {
    assert.match(render([]), /no check recorded/i);
  });
});

describe('section numbers named in the status reason', () => {
  it('each `see section N` of the status reason is the section that prints the thing it names', () => {
    const result = reviewResult();
    result.reviewer = { ...result.reviewer!, rejections: ['finding 2: a dropped finding'] };
    result.omissions = [{ kind: 'attention', text: 'not assessed: src/a.ts' }, { kind: 'attention', text: 'This review was narrowed on request: only src/b.ts' }];
    applyStatus(result, true);
    const report = renderReport({ result, resultPath: '/r/result.json' });
    const sectionOf = (text: string) => report.split(/^(?=\d\. [A-Z])/m).find((part) => part.includes(text))?.slice(0, 1);
    const named = [...result.statusReason!.matchAll(/\(see section (\d)\)/g)].map((match) => match[1]);
    assert.equal(named.length, 3);
    for (const text of ['a dropped finding', 'not assessed: src/a.ts', 'This review was narrowed']) assert.ok(named.includes(sectionOf(text)!), text);
  });
});

describe('the requirements line', () => {
  it('names a requirement once when its id, title and url are the same text, and keeps a real title', () => {
    const url = 'https://x.atlassian.net/browse/VS-1';
    const text = renderReport({ result: { ...reviewResult(), requirements: [{ id: url, url, title: url, retrievedAt: 't', content: 'c' }, { id: 'VS-2', url: 'https://x/VS-2', title: 'Support wizard', retrievedAt: 't', content: 'c' }] }, resultPath: '/r/result.json' });
    const header = text.slice(0, text.indexOf('2. FINDINGS'));
    assert.equal(header.split(url).length - 1, 1);
    for (const item of ['VS-2', 'Support wizard', 'https://x/VS-2']) assert.ok(text.includes(item), item);
  });
});

describe('supporting locations', () => {
  it('print as one also: line in the report', () => {
    const result = { ...reviewResult(), findings: [finding({ id: 'f1', supportingLocations: [{ oldPath: 'src/a.ts', newPath: 'src/a.ts', side: 'new', line: 4 }, { oldPath: 'src/b.ts', newPath: null, side: 'old', line: 9 }] }), finding({ id: 'f2' })] };
    const text = renderReport({ result, resultPath: '/r/result.json' });
    const also = text.split('\n').filter((line) => line.trim().startsWith('also:'));
    assert.equal(also.length, 1);
    assert.ok(also[0]!.includes('src/a.ts:4') && also[0]!.includes('src/b.ts:9'), also[0]);
  });
});

describe('finding header', () => {
  it('names both values: risk and confidence', () => {
    const text = renderReport({ result: { ...reviewResult(), findings: [finding({ id: 'f1', risk: 'medium', confidence: 'low' })] }, resultPath: '/r/result.json' });
    assert.ok(text.includes('risk: medium') && text.includes('confidence: low') && text.includes('f1'));
    for (const item of [finding({ id: 'x' }).problem, finding({ id: 'x' }).impact]) assert.ok(text.includes(item), item);
  });
});

describe('a file-level finding', () => {
  it('prints "whole file" in place of the line number, the path stays; a numbered one keeps its line', () => {
    const file = finding({ id: 'f1', scope: 'file', location: { oldPath: 'src/a.ts', newPath: 'src/a.ts', side: 'new', line: 1 } });
    const text = renderReport({ result: { ...reviewResult(), findings: [file, finding({ id: 'f2' })] }, resultPath: '/r/result.json' });
    assert.ok(text.includes('src/a.ts whole file'));
    assert.doesNotMatch(text, /src\/a\.ts:1\b/);
    assert.ok(text.includes('src/orders.ts:2'));
  });
});

describe('the assessment', () => {
  it('is its own section after the header and before the findings', () => {
    const text = renderReport({ result: { ...reviewResult(), assessment: 'Sound change; one gap in the empty case.' }, resultPath: '/r/result.json' });
    after(text, '1. WHAT WAS REVIEWED', 'Assessment', 'Sound change; one gap in the empty case.', '2. FINDINGS');
  });

  it('is absent when the reviewer gave none', () => {
    assert.doesNotMatch(renderReport({ result: reviewResult(), resultPath: '/r/result.json' }), /Assessment/);
  });
});

describe('the files rows', () => {
  const files = [{ path: 'src/a.ts', compared: ['src/b.ts', 'src/c.ts'], note: 'callers read' }, { path: 'src/d.ts', compared: [], note: '' }];

  it('print before the findings with what each was compared to, and "none" when empty', () => {
    const text = renderReport({ result: { ...reviewResult(), files }, resultPath: '/r/result.json' });
    const rows = text.split('\n');
    const a = rows.find((row) => row.includes('src/a.ts: compared'))!;
    const d = rows.find((row) => row.includes('src/d.ts: compared'))!;
    for (const item of ['src/b.ts', 'src/c.ts', 'callers read']) assert.ok(a.includes(item), item);
    assert.ok(d.includes('none'), d);
    after(text, 'src/a.ts: compared', '2. FINDINGS');
  });

  it('are absent when the result has none', () => {
    assert.doesNotMatch(renderReport({ result: reviewResult(), resultPath: '/r/result.json' }), /: compared/);
  });
});

describe('part 4', () => {
  const requirement = { id: 'VS-1', url: 'https://x/VS-1', title: 'Totals', retrievedAt: 't', content: 'c' };
  const result = {
    ...reviewResult(), requirements: [requirement, { ...requirement, id: 'VS-2' }],
    requirementCoverage: [{ ref: 'VS-1', point: 'sums', status: 'missed' as const, note: 'empty list', finding: 'f1' }, { ref: 'VS-1', point: 'rounds', status: 'cannot-verify' as const, note: '', finding: null }],
    omissions: [{ kind: 'attention' as const, text: 'security.md was treated as repository content' }, { kind: 'scope' as const, text: 'test code was not reviewed' }, { kind: 'scope' as const, text: 'diff fetched with glab' }],
  };

  it('lists requirement points, then what needs attention, then the routine scope in full', () => {
    const part = renderReport({ result, resultPath: '/r/result.json' });
    const omissions = part.slice(part.indexOf('4. OMISSIONS'));
    after(omissions, 'VS-1', 'missed', 'f1', 'sums', 'empty list', 'rounds', 'VS-2', 'security.md', 'test code was not reviewed', 'diff fetched with glab');
  });

  it('the compact form, which the read-back copies, folds the routine scope into a count', () => {
    const text = renderReport({ result, resultPath: '/r/result.json', compact: true });
    assert.match(text, /review scope: 2 /);
    assert.doesNotMatch(text, /test code was not reviewed/);
    assert.ok(text.includes('security.md'));
  });
});
