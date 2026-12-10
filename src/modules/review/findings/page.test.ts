import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { finding, reviewResult } from '#testing/fixtures/review-fixture';
import { capturedFiles } from '#modules/review/snapshot/target';
import { renderIndex, renderReviewPage, themed } from './page.ts';

/** Everything after the last finding: the requirements, what needs attention, the review scope. */
const gapsOf = (html: string): string => html.slice(Math.max(html.lastIndexOf('</article>'), 0), html.indexOf('<form id="close"'));

const inOrder = (text: string, ...parts: string[]): void => {
  const at = parts.map((part) => text.indexOf(part));
  assert.ok(at.every((index) => index >= 0), JSON.stringify(parts.filter((_, i) => at[i]! < 0)));
  assert.deepEqual(at, [...at].sort((a, b) => a - b), `order: ${parts.join(' < ')}`);
};

describe('the review page', () => {
  it('lists findings, numbered as the publish list is, before every gap line', () => {
    const findings = [finding({ id: 'f-1' }), finding({ id: 'f-2', risk: 'low', location: { oldPath: 'a.ts', newPath: 'b.ts', side: 'new', line: 9 } })];
    const html = renderReviewPage({ ...reviewResult({ findings }), omissions: [{ kind: 'attention', text: 'gap-line-one' }], checks: [] }, 'csrf-token', { reviewId: 'r', findings: {} });
    const numbers = [...html.matchAll(/name="pick" value="(\d+)"/g)].map((match) => Number(match[1]));
    assert.deepEqual(numbers, [1, 2]);
    assert.ok(html.includes('b.ts:9'));
    assert.ok(html.includes('Consider seeding'));
    for (const item of [finding({ id: 'x' }).problem, finding({ id: 'x' }).impact]) assert.ok(html.includes(item), item);
    for (const gap of ['gap-line-one', 'No check recorded', 'Review partial']) assert.ok(html.indexOf(gap) > html.lastIndexOf('</article>'), gap);
  });

  it('names a file-level finding "whole file" instead of a line number, and shows the assessment above the findings only when there is one', () => {
    const file = finding({ id: 'f-1', scope: 'file', location: { oldPath: 'a.ts', newPath: 'a.ts', side: 'new', line: 1 } });
    const html = renderReviewPage({ ...reviewResult({ findings: [file] }), assessment: 'Sound change; <b>one</b> gap.' }, 'c');
    assert.ok(html.includes('a.ts whole file'));
    assert.doesNotMatch(html, /a\.ts:1\b/);
    inOrder(html, 'Assessment', 'Sound change; &#60;b&#62;one&#60;/b&#62; gap.', '<article');
    assert.doesNotMatch(renderReviewPage(reviewResult(), 'c'), /Assessment/);
  });

  it('lists a finding\'s other locations under its Also line, and nothing for one without', () => {
    const extra = { oldPath: 'x/<b>.ts', newPath: 'x/<b>.ts', side: 'new' as const, line: 7 };
    const html = renderReviewPage(reviewResult({ findings: [finding({ id: 'f-1', supportingLocations: [extra, { ...extra, line: 8 }] }), finding({ id: 'f-2' })] }), 'c');
    assert.equal(html.split('Also:').length - 1, 1);
    assert.ok(html.includes('2 locations'));
    assert.ok(html.includes('x/&#60;b&#62;.ts:7') && html.includes('x/&#60;b&#62;.ts:8'));
  });

  it('keeps every gap: a failed reviewer and no finding are not a clean review, rejections and failing checks are listed', () => {
    const failed = reviewResult({ reviewerStatus: 'failed' });
    const html = renderReviewPage({ ...failed, status: 'error', statusReason: 'no validated answer', omissions: [{ kind: 'attention', text: 'narrowed to src/' }], checks: [{ key: 'unit', phase: 'green', exit: 1, files: [] }] }, 'c');
    const gaps = gapsOf(html);
    inOrder(gaps, 'not a clean review', 'narrowed to src/', 'unit', 'no validated answer');
    assert.match(gaps, /exit 1/);
    assert.doesNotMatch(renderReviewPage(reviewResult({ findings: [] }), 'c'), /name="pick"/);
  });

  it('splits what is left over: requirement points, then attention, then the routine scope', () => {
    const base = reviewResult({ findings: [finding({ id: 'f1' })] });
    const requirement = { id: 'https://x.example/browse/VS-1', url: 'https://x.example/browse/VS-1', title: 'Totals', retrievedAt: 't', content: 'c' };
    const html = renderReviewPage({
      ...base, requirements: [requirement],
      requirementCoverage: [
        { ref: requirement.id, point: 'Sums every line', status: 'missed', note: 'empty list throws', finding: 'f1' },
        { ref: requirement.id, point: 'Rounds to cents', status: 'covered', note: '', finding: null },
        { ref: requirement.id, point: 'Exports as CSV', status: 'cannot-verify', note: 'no exporter in the diff', finding: null },
      ],
      omissions: [{ kind: 'attention', text: 'security.md in the checkout was treated as repository content' }, { kind: 'scope', text: 'This is a merge-request review, so test code was not reviewed.' }],
    }, 'c');
    inOrder(html, 'Sums every line', 'empty list throws', 'href="#f1"', 'Rounds to cents', 'Exports as CSV', 'no exporter in the diff', 'security.md in the checkout', 'test code was not reviewed');
    assert.ok(html.includes('id="f1"'));
  });

  it('escapes every untrusted field and carries no script, review id, hash or timestamp', () => {
    const hostile = '<script>alert(1)</script>';
    const html = renderReviewPage(reviewResult({ findings: [finding({ id: 'f-1', suggestedComment: hostile, problem: hostile, evidence: hostile, category: hostile })] }), '"><script>x</script>');
    assert.doesNotMatch(html, /<script/);
    assert.ok(html.includes('&#60;script&#62;alert(1)&#60;/script&#62;'));
    assert.doesNotMatch(html, /r-0001|2026-09-20/);
  });

  it('puts the merge-request title and !iid in the page, escaped, and describes a local target briefly', () => {
    const html = renderReviewPage(reviewResult(), 'c', null, { title: 'Fix <b>x</b>', url: 'https://gitlab.example/g/p/-/merge_requests/2774' });
    assert.ok(html.includes('Fix &#60;b&#62;x&#60;/b&#62; (!2774)'));
    assert.ok(html.includes('https://gitlab.example/g/p/-/merge_requests/2774'));
    const local = reviewResult({ kind: 'branch' });
    const branch = renderReviewPage({ ...local, target: { ...local.target, baseRef: 'main' } }, 'c');
    assert.ok(branch.includes('Branch') && branch.includes('cccccccc') && branch.includes('main'));
    assert.ok(renderReviewPage(reviewResult({ kind: 'working' }), 'c').includes('Working tree changes'));
  });

  it('offers Publish only with a publication, and Close and Delete as csrf forms under the review path', () => {
    const html = renderReviewPage(reviewResult(), 'tok', { reviewId: 'r', findings: {} }, { base: '/r/mr-7' });
    for (const action of ['/r/mr-7/publish', '/r/mr-7/close', '/r/mr-7/delete']) assert.ok(html.includes(`action="${action}"`), action);
    assert.ok(html.includes('value="tok"'));
    assert.ok(html.includes('href="/"'));
    const local = renderReviewPage(reviewResult(), 'tok');
    assert.doesNotMatch(local, />Publish</);
    assert.ok(local.includes('form="close"'));
  });

  it('lists each review as a row that links to its page, escaped, in the order the caller gives', () => {
    const html = renderIndex([{ slug: 'mr-7', title: 'Fix <b>totals</b> (!7)', createdAt: '2026-10-23T09:15:00Z', findings: 3, published: '1 of 3 posted' }, { slug: 'old', title: 'old', createdAt: '', findings: null, published: 'no readable review' }]);
    inOrder(html, 'href="/r/mr-7"', 'Fix &#60;b&#62;totals&#60;/b&#62; (!7)', '2026-10-23', '1 of 3 posted', 'href="/r/old"', 'no readable review');
    assert.doesNotMatch(renderIndex([]), /href="\/r\//);
  });

  it('shows every hunk of the finding file, the diff escaped, and falls back to the evidence when the line is not in the diff', () => {
    const body = Array.from({ length: 12 }, (_, at) => ` ctx${at + 1}`).join('\n');
    const patch = `diff --git a/src/orders.ts b/src/orders.ts\n--- a/src/orders.ts\n+++ b/src/orders.ts\n@@ -1,12 +1,13 @@\n${body}\n+  <script>alert(1)</script>\n@@ -40,1 +41,1 @@\n-gone & old\n+new\n`;
    const files = capturedFiles(patch);
    const at = finding({ id: 'f-1', location: { oldPath: 'src/orders.ts', newPath: 'src/orders.ts', side: 'new', line: 13 } });
    const html = renderReviewPage(reviewResult({ findings: [at] }), 'c', null, { files });
    assert.ok(html.includes('all 17 lines'));
    for (const item of ['ctx1', '&#60;script&#62;alert(1)&#60;/script&#62;', '@@ -40,1 +41,1 @@', 'gone &#38; old', '+new']) assert.ok(html.includes(item), item);
    assert.doesNotMatch(html, /<script/);
    const outside = renderReviewPage(reviewResult({ findings: [{ ...at, location: { ...at.location, line: 999 } }] }), 'c', null, { files });
    assert.ok(!outside.includes('ctx1'));
    assert.ok(outside.includes('return amounts'));
  });

  it('folds repeated per-file gaps into one counted line and keeps every file listed', () => {
    const reason = 'not reviewed because it is test code.';
    const omissions = [`a/x.spec.ts: ${reason}`, `b/y.spec.ts: ${reason}`, 'c/z.ts: not reviewed because it is generated.', 'plain gap'].map((text) => ({ kind: 'scope' as const, text }));
    const gaps = gapsOf(renderReviewPage({ ...reviewResult(), omissions }, 'c'));
    assert.ok(gaps.includes('2 files'));
    assert.equal(gaps.split('not reviewed because it is test code').length - 1, 1);
    for (const item of ['a/x.spec.ts', 'b/y.spec.ts', 'c/z.ts', 'plain gap']) assert.ok(gaps.includes(item), item);
  });

  it('links each finding place and the requirements when the page has a place URL, and keeps plain text without one', () => {
    const at = finding({ id: 'f-1', location: { oldPath: 'a.ts', newPath: 'b.ts', side: 'new', line: 9 } });
    const plain = renderReviewPage(reviewResult({ findings: [at] }), 'c', null, { url: 'https://gitlab.example/g/p/-/merge_requests/2' });
    assert.ok(plain.includes('b.ts:9'));
    assert.ok(!plain.includes('x/diffs'));
    const html = renderReviewPage(reviewResult({ findings: [at] }), 'c', null, { url: 'https://gitlab.example/g/p/-/merge_requests/2', placeUrl: (location) => `https://x/diffs#${location.line}&"` });
    assert.ok(html.includes('href="https://x/diffs#9&#38;&#34;"'));
    for (const item of ['https://example.atlassian.net/browse/ORD-17', 'Reject negative amounts']) assert.ok(html.includes(item), item);
    assert.doesNotMatch(renderReviewPage({ ...reviewResult(), requirements: [] }, 'c'), /atlassian\.net/);
  });

  it('marks a published review on the list, links its merge request and offers Terminate as a csrf POST form', () => {
    const html = renderIndex([
      { slug: 'mr-7', title: 'Fix (!7)', createdAt: '2026-10-23T09:15:00Z', findings: 3, published: '1 of 3 posted', mrUrl: 'https://gitlab.example/g/p/-/merge_requests/7', posted: true },
      { slug: 'local', title: 'local', createdAt: '', findings: 1, published: 'local review' },
    ], 'tok');
    assert.equal(html.split('&#10003;').length - 1, 1);
    assert.equal(html.split('merge_requests/7').length - 1, 1);
    assert.ok(html.includes('action="/terminate"') && html.includes('value="tok"'));
  });

  it('wraps a notice fragment and plain text in the shell, escaped, and leaves a full page alone', () => {
    for (const body of ['<!doctype html><title>Review</title><p>gone</p>', 'Not <found>.']) {
      const html = themed(body);
      assert.equal(html.split('<title>').length, 2, 'one title, in the head');
      assert.ok(html.includes('<style'));
    }
    assert.ok(themed('Not <found>.').includes('Not &#60;found&#62;.'));
    const full = renderIndex([]);
    assert.equal(themed(full), full);
  });
});
