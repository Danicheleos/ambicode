import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
// @ts-expect-error untyped fixture modules
import { fixtureByName } from '../../../fixtures/definitions.mjs';
// @ts-expect-error untyped fixture modules
import { materialize } from '../../../fixtures/materialize.mjs';
import { createRuntime } from '#composition/root';
import { AmbicodeError } from '#util/errors';
import { combineDiff, addressableLines } from '#platform/git/diff';
import { ReviewResult } from '#types/modules/review';
import { nodeFileSystem } from '#platform/ports/filesystem';
import { appendLedger, readLedger } from '#platform/ledger/ledger';
import { pinReview } from '#modules/review/bundle/bundle';
import { pendingReview } from '#modules/review/answer/captured';
import { recordReviewerAnswer, renderRecord } from './record-answer.ts';
import type { Runtime } from '#types/composition';
import type { LedgerEntry } from '#types/modules/evidence';

const TASK = 'src-regression';
const pin = async (runtime: Runtime) => {
  const { bundle } = await pinReview(runtime, { assemble: { target: { kind: 'working' }, task: TASK, requirements: [], excludePaths: [], onlyPaths: [], withTests: false }, omissions: [], ledger: {} });
  return bundle;
};
const scratches: string[] = [];
afterEach(async () => {
  for (const scratch of scratches.splice(0)) await rm(scratch, { recursive: true, force: true });
});

/** A task-scoped review pinned in process on the ts-source-regression fixture, leaving it pending; `record` hands the reviewer's answer text to the recording the route's review.record step does. */
async function pending() {
  const scratch = await mkdtemp(path.join(tmpdir(), 'ambicode-record-'));
  scratches.push(scratch);
  const root = path.join(scratch, 'repo');
  await materialize(fixtureByName('ts-source-regression'), root, { ambicodeInit: true });
  const runtime = await createRuntime({ cwd: root });
  await mkdir(path.join(root, '.ambicode', 'tasks', TASK), { recursive: true });
  const reviewed = await pin(runtime);
  const file = reviewed.result.changedFiles.find((entry) => entry.exclusionReason === null)!;
  const diff = combineDiff([{ oldPath: file.oldPath, newPath: file.newPath, changeKind: file.changeKind, oldMode: '', newMode: '' }], await readFile(path.join(reviewed.reviewDirectory, 'changed.diff'), 'utf8'))[0]!;
  const lines = [...addressableLines(diff, 'new')];
  const line = lines[0]!;
  const location = (at: number) => ({ oldPath: file.oldPath, newPath: file.newPath, side: 'new', line: at });
  const finding = (at: number) => ({ risk: 'high', confidence: 'high', category: 'correctness', location: location(at), problem: 'drops the last element', impact: 'i', confidenceReason: 'c', suggestedComment: 'check the slice end' });
  const taskDirectory = path.join(root, '.ambicode', 'tasks', TASK);
  const record = async (answer: string | null, policy?: LedgerEntry) => {
    const entry = pendingReview(await readLedger(nodeFileSystem, taskDirectory), null)!;
    return recordReviewerAnswer(runtime, { pending: entry, ...(policy === undefined ? {} : { policy }), answer, append: async (fields) => (await appendLedger(nodeFileSystem, taskDirectory, new Date(), fields)).entry });
  };
  const ledger = () => readLedger(nodeFileSystem, path.join(root, '.ambicode', 'tasks', TASK));
  return { root, reviewed, line, lines, finding, record, ledger };
}

describe('recording the reviewer answer', () => {
  it('a pending review has stage pending and names its brief path', async () => {
    const t = await pending();
    const entry = (await t.ledger()).findLast((candidate) => candidate.kind === 'review')!;
    assert.deepEqual([entry['stage'], entry['reviewerRan']], ['pending', false]);
    const result = ReviewResult.parse(JSON.parse(await readFile(t.reviewed.resultPath, 'utf8')));
    assert.match(result.brief!, /brief\.md$/);
  });

  it('valid findings, fenced, are recorded: stage recorded, the count, findings.json and the four-part report', async () => {
    const t = await pending();
    const out = await t.record(`Here is my review.\n\`\`\`json\n${JSON.stringify({ findings: [t.finding(t.line)], coverageNotes: ['did not run the tests'] })}\n\`\`\`\n`);
    assert.equal(out.result.findings.length, 1);
    assert.equal(out.result.findings[0]!.evidence === '', false, 'the excerpt comes from the checkout');
    assert.equal(out.result.reviewer?.status, 'ok');
    assert.notEqual(out.result.status, 'error');
    const entry = (await t.ledger()).findLast((candidate) => candidate.kind === 'review')!;
    assert.deepEqual([entry['stage'], entry['reviewerRan'], entry['findings']], ['recorded', true, 1]);
    assert.equal(JSON.parse(await readFile(path.join(path.dirname(out.resultPath), 'findings.json'), 'utf8')).length, 1);
    const text = renderRecord(out);
    for (const heading of ['1. WHAT WAS REVIEWED', '2. FINDINGS', '3. CHECKS AND VERIFICATION EVIDENCE', '4. OMISSIONS, UNCERTAINTY AND UNAVAILABLE COVERAGE']) assert.ok(text.includes(heading), heading);
    assert.match(text, /did not run the tests/);
    const finding = out.result.findings[0]!;
    assert.ok(text.includes(finding.problem), 'the problem is kept');
    assert.ok(text.includes(`:${t.line} (`), 'the path:line is kept');
    assert.ok(!text.includes(finding.suggestedComment), 'the suggested comment stays in the report file');
    assert.doesNotMatch(text, /^ +\| /m, 'the code excerpt stays in the report file');
    assert.ok(text.includes(`: ${pathToFileURL(out.reportPath).href}`), 'the full report is named by its file URL, as the no-finding line of the route prints it');
    const full = await readFile(out.reportPath, 'utf8');
    assert.ok(full.includes(finding.suggestedComment) && full.includes('| '), 'the report file keeps the comment and the excerpt');
  });

  it('the excerpt is read from the checkout at record time, not from a mirror', async () => {
    const t = await pending();
    const target = path.join(t.root, t.reviewed.result.changedFiles.find((entry) => entry.exclusionReason === null)!.newPath!);
    const lines = (await readFile(target, 'utf8')).split('\n');
    lines[t.line - 1] = 'const markerFromTheCheckout = 1;';
    await writeFile(target, lines.join('\n'));
    const out = await t.record(`\`\`\`json\n${JSON.stringify({ findings: [t.finding(t.line)], coverageNotes: [] })}\n\`\`\``);
    assert.match(out.result.findings[0]!.evidence, /markerFromTheCheckout/);
  });

  it('a merge request takes its excerpt from its own checkout, not the working tree', async () => {
    const t = await pending();
    const name = t.reviewed.result.changedFiles.find((entry) => entry.exclusionReason === null)!.newPath!;
    const head = path.join(path.dirname(t.root), 'mr-head');
    await mkdir(path.dirname(path.join(head, name)), { recursive: true });
    const lines = (await readFile(path.join(t.root, name), 'utf8')).split('\n');
    lines[t.line - 1] = 'const markerFromTheMergeRequestHead = 1;';
    await writeFile(path.join(head, name), lines.join('\n'));
    const result = JSON.parse(await readFile(t.reviewed.resultPath, 'utf8'));
    await writeFile(t.reviewed.resultPath, JSON.stringify({ ...result, target: { ...result.target, kind: 'merge-request', repositoryRoot: head } }));
    const out = await t.record(`\`\`\`json\n${JSON.stringify({ findings: [t.finding(t.line)], coverageNotes: [] })}\n\`\`\``);
    assert.match(out.result.findings[0]!.evidence, /markerFromTheMergeRequestHead/);
  });

  it('an assessment is recorded in result.json and shown by the report; without one the report has no Assessment section', async () => {
    const t = await pending();
    const out = await t.record(JSON.stringify({ findings: [], coverageNotes: [], assessment: 'Sound change; one gap in the empty case.' }));
    assert.equal(out.result.reviewer?.status, 'ok');
    assert.equal(ReviewResult.parse(JSON.parse(await readFile(out.resultPath, 'utf8'))).assessment, 'Sound change; one gap in the empty case.');
    assert.match(await readFile(out.reportPath, 'utf8'), /\nAssessment\n   Sound change; one gap in the empty case\.\n/);
    assert.match(renderRecord(out), /Assessment/);
    const plain = await (await pending()).record(JSON.stringify({ findings: [], coverageNotes: [] }));
    assert.equal(plain.result.assessment, null);
    assert.doesNotMatch(await readFile(plain.reportPath, 'utf8'), /Assessment/);
  });

  it('a finding with a category outside the eight is dropped and named in the report; the other finding is kept and the review is partial', async () => {
    const t = await pending();
    const out = await t.record(JSON.stringify({ findings: [{ ...t.finding(t.line), category: 'readability' }, t.finding(t.line)], coverageNotes: [] }));
    assert.deepEqual([out.result.reviewer?.status, out.result.status, out.result.findings.map((finding) => finding.category)], ['ok', 'partial', ['correctness']]);
    assert.match(out.result.reviewer?.rejections[0] ?? '', /finding 1 .*category "readability" is not one of/);
    assert.match(await readFile(out.reportPath, 'utf8'), /needs attention[\s\S]*category "readability"/);
  });

  it('a malformed finding (extra key, off-list confidence) is dropped alone with a note naming the field; the answer is not voided', async () => {
    const t = await pending();
    const out = await t.record(JSON.stringify({ findings: [{ ...t.finding(t.line), severity: 'high' }, { ...t.finding(t.line), confidence: 'certain' }, t.finding(t.line)], coverageNotes: [] }));
    assert.deepEqual([out.result.reviewer?.status, out.result.status, out.result.findings.length], ['ok', 'partial', 1]);
    assert.match(out.result.reviewer?.rejections[0] ?? '', /finding 1: severity/);
    assert.match(out.result.reviewer?.rejections[1] ?? '', /finding 2: confidence/);
    assert.match(await readFile(out.reportPath, 'utf8'), /needs attention[\s\S]*finding 1: severity/);
  });

  it('files rows are stored on the result and printed after the header; a changed file with no row is one not-assessed omission, a row for another path is dropped with a note', async () => {
    const t = await pending();
    const changed = t.reviewed.result.changedFiles.filter((entry) => entry.exclusionReason === null).map((entry) => entry.newPath ?? entry.oldPath!);
    const [first, ...rest] = changed;
    const out = await t.record(JSON.stringify({ findings: [], files: [{ path: first, compared: ['src/helper.ts', 'src/other.ts'], note: 'callers read' }, { path: 'not/in/the/change.ts' }], coverageNotes: [] }));
    assert.equal(out.result.reviewer?.status, 'ok');
    assert.deepEqual(ReviewResult.parse(JSON.parse(await readFile(out.resultPath, 'utf8'))).files, [{ path: first, compared: ['src/helper.ts', 'src/other.ts'], note: 'callers read' }]);
    const report = await readFile(out.reportPath, 'utf8');
    assert.ok(report.includes(`${first}: compared src/helper.ts, src/other.ts (the reviewer's account) — callers read`));
    assert.ok(report.indexOf(first!) < report.indexOf('2. FINDINGS'), 'after the header, before the findings');
    assert.deepEqual(out.result.omissions.filter((omission) => omission.text.startsWith('not assessed: ')), rest.map((path) => ({ kind: 'attention', text: `not assessed: ${path}` })));
    assert.match(out.result.reviewer?.rejections.join('\n') ?? '', /files row 2: "not\/in\/the\/change\.ts" is not a changed file of this review; the row was dropped/);
  });

  it('a whole-file finding (line: null) is recorded at the first addressable line with scope file', async () => {
    const t = await pending();
    const out = await t.record(JSON.stringify({ findings: [{ ...t.finding(t.line), location: { ...t.finding(t.line).location, line: null } }], coverageNotes: [] }));
    assert.equal(out.result.reviewer?.status, 'ok');
    assert.deepEqual([out.result.findings[0]?.location.line, out.result.findings[0]?.scope], [Math.min(...t.lines), 'file']);
    assert.match(await readFile(out.reportPath, 'utf8'), /whole file \(new\)/);
  });

  it('a result recorded before this change, with a free-text category and no scope or assessment, still parses', () => {
    const old = { risk: 'high', confidence: 'high', category: 'arch-style', location: { oldPath: 'a.ts', newPath: 'a.ts', side: 'new', line: 1 }, evidence: '', problem: 'p', impact: 'i', confidenceReason: 'c', suggestedComment: 's' };
    const parsed = ReviewResult.shape.findings.safeParse([{ id: 'f1', ...old }]);
    assert.ok(parsed.success, JSON.stringify(parsed.error?.issues));
    assert.deepEqual([parsed.data[0]?.category, parsed.data[0]?.scope], ['arch-style', 'line']);
  });

  it('a result recorded before the files section, without it, still parses with none', async () => {
    const t = await pending();
    const { files: _files, ...old } = JSON.parse(await readFile(t.reviewed.resultPath, 'utf8'));
    assert.deepEqual(ReviewResult.parse(old).files, []);
  });

  it('bare JSON is accepted as well as a fenced block', async () => {
    const t = await pending();
    const out = await t.record(JSON.stringify({ findings: [], coverageNotes: [] }));
    assert.deepEqual([out.result.findings.length, out.result.reviewer?.status], [0, 'ok']);
  });

  it('an invented rule id is dropped: the finding is recorded and the report, result and ledger carry one omission', async () => {
    const t = await pending();
    const out = await t.record(`\`\`\`json\n${JSON.stringify({ findings: [{ ...t.finding(t.line), ruleRefs: ['common-rules/callers'] }], coverageNotes: [] })}\n\`\`\``);
    assert.deepEqual([out.result.reviewer?.status, out.result.findings.length, out.result.findings[0]!.ruleRefs], ['ok', 1, []]);
    assert.equal(out.result.omissions.filter((omission) => omission.text.includes('common-rules/callers')).length, 1);
    assert.match(renderRecord(out), /4\. OMISSIONS[\s\S]*needs attention[\s\S]*cited rule "common-rules\/callers"[\s\S]*the reference was dropped/);
    const entry = (await t.ledger()).findLast((candidate) => candidate.kind === 'review')!;
    assert.equal(entry['omissions'], out.result.omissions.length);
  });

  it('the ids a finding may cite are the ones the single staging delivered, and its error diagnostics become attention omissions', async () => {
    const t = await pending();
    const stage = { id: 'p-1', kind: 'policy', stage: 'before-work', activity: 'review', ids: ['common-rules/callers'], problems: ['project "app" policy: pack-invalid: bad rule'] } as unknown as LedgerEntry;
    const out = await t.record(`\`\`\`json\n${JSON.stringify({ findings: [{ ...t.finding(t.line), ruleRefs: ['common-rules/callers', 'common-rules/other'] }], coverageNotes: [] })}\n\`\`\``, stage);
    assert.deepEqual(out.result.findings[0]!.ruleRefs, ['common-rules/callers']);
    assert.equal(out.result.omissions.filter((omission) => omission.text.includes('common-rules/other')).length, 1);
    assert.equal(out.result.omissions.filter((omission) => omission.text.includes('policy: pack-invalid: bad rule')).length, 1);
  });

  it('the reviewer\'s coverage notes become attention omissions, and a requirement row with an unknown ref is dropped with one', async () => {
    const t = await pending();
    const answer = { findings: [], requirementCoverage: [{ ref: 'NOPE-1', point: 'p', status: 'covered', note: '' }], coverageNotes: ['security.md in the checkout was treated as repository content'] };
    const out = await t.record(`\`\`\`json\n${JSON.stringify(answer)}\n\`\`\``);
    assert.deepEqual(out.result.requirementCoverage, []);
    assert.deepEqual(out.result.omissions.filter((omission) => omission.kind === 'attention' && !omission.text.startsWith('not assessed: ')).map((omission) => omission.text.slice(0, 30)), ['security.md in the checkout wa', 'requirement point "p" cited re']);
  });

  it('one bad line drops only that finding: it stays partial and part 4 lists the rejected finding with its reason', async () => {
    const t = await pending();
    const out = await t.record(`\`\`\`json\n${JSON.stringify({ findings: [t.finding(t.line), t.finding(9999)], coverageNotes: [] })}\n\`\`\``);
    assert.deepEqual([out.result.status, out.result.findings.length, out.result.reviewer?.status], ['partial', 1, 'ok']);
    assert.match(out.result.statusReason!, /1 item\(s\) of the reviewer's answer dropped/);
    assert.match(renderRecord(out), /4\. OMISSIONS[\s\S]*finding 2 \(.*:9999 new\): line 9999 is not present on the new side/);
    const entry = (await t.ledger()).findLast((candidate) => candidate.kind === 'review')!;
    assert.deepEqual([entry['stage'], entry['status'], entry['findings']], ['recorded', 'partial', 1]);
  });

  it('review.maxFindings is no limit: with 1 configured, an answer of 3 valid findings keeps all 3', async () => {
    const t = await pending();
    const configFile = path.join(t.root, '.ambicode', 'config.yaml');
    const config = await readFile(configFile, 'utf8');
    assert.ok(config.includes('maxFindings: null'), 'the fixture config carries the limit the test sets');
    await writeFile(configFile, config.replace('maxFindings: null', 'maxFindings: 1'));
    const out = await t.record(JSON.stringify({ findings: [t.finding(t.line), t.finding(t.line), t.finding(t.line)], coverageNotes: [] }));
    assert.deepEqual([out.result.reviewer?.status, out.result.findings.length], ['ok', 3]);
  });

  it('an answer whose every finding is at a bad line is a failed review: status error, no findings, the rejection printed', async () => {
    const t = await pending();
    const out = await t.record(`\`\`\`json\n${JSON.stringify({ findings: [t.finding(9998), t.finding(9999)], coverageNotes: [] })}\n\`\`\``);
    assert.deepEqual([out.result.status, out.result.findings.length, out.result.reviewer?.status], ['error', 0, 'failed']);
    assert.match(renderRecord(out), /No finding list was produced[\s\S]*line 9998[\s\S]*line 9999/);
  });

  it('a dropped finding is kept whole in rejected-findings.json (index, reason, the row as given), when others survive and when all are dropped; Part 4 names the file', async () => {
    const t = await pending();
    const bad = { ...t.finding(9999), problem: 'the problem text of the dropped finding', impact: 'its impact', suggestedComment: 'its comment' };
    const some = await t.record(JSON.stringify({ findings: [t.finding(t.line), bad], coverageNotes: [] }));
    const kept = JSON.parse(await readFile(path.join(path.dirname(some.resultPath), 'rejected-findings.json'), 'utf8'));
    assert.deepEqual(kept.map((entry: { index: number }) => entry.index), [2]);
    assert.match(kept[0].reason, /line 9999 is not present/);
    assert.deepEqual(kept[0].row, bad);
    assert.match(await readFile(some.reportPath, 'utf8'), /4\. OMISSIONS[\s\S]*rejected-findings\.json[\s\S]*manual check/);
    const none = await (await pending()).record(JSON.stringify({ findings: [bad], coverageNotes: [] }));
    assert.equal(none.result.status, 'error');
    const all = JSON.parse(await readFile(path.join(path.dirname(none.resultPath), 'rejected-findings.json'), 'utf8'));
    assert.deepEqual([all.length, all[0].row.problem], [1, 'the problem text of the dropped finding']);
    const clean = await (await pending()).record(JSON.stringify({ findings: [], coverageNotes: [] }));
    await assert.rejects(readFile(path.join(path.dirname(clean.resultPath), 'rejected-findings.json'), 'utf8'), { code: 'ENOENT' }, 'no file when nothing was dropped');
  });

  it('a result.json that is not JSON is review-unreadable, as one of the wrong shape is', async () => {
    for (const body of ['{"reviewId": "x",', '{"ok": true}']) {
      const t = await pending();
      await writeFile(t.reviewed.resultPath, body);
      await assert.rejects(t.record(JSON.stringify({ findings: [], coverageNotes: [] })), (error: Error & { code?: string }) => error instanceof AmbicodeError && error.code === 'review-unreadable');
    }
  });

  it('a result.json that is missing is review-unreadable too', async () => {
    const t = await pending();
    await rm(t.reviewed.resultPath);
    await assert.rejects(t.record(JSON.stringify({ findings: [], coverageNotes: [] })), (error: Error & { code?: string }) => error instanceof AmbicodeError && error.code === 'review-unreadable');
  });

  it('an answer that is not JSON is a failed review, not a clean one', async () => {
    const t = await pending();
    const out = await t.record('I looked and it seems fine.');
    assert.deepEqual([out.result.status, out.result.findings.length], ['error', 0]);
    assert.match(out.result.reviewer!.rejections[0]!, /not JSON/);
  });

  it('a malformed requirement row and a second row for one file are dropped alone: the answer is recorded, partial, and Part 4 lists each', async () => {
    const t = await pending();
    const file = t.reviewed.result.changedFiles.find((entry) => entry.exclusionReason === null)!.newPath!;
    const out = await t.record(JSON.stringify({ findings: [t.finding(t.line)], files: [{ path: file }, { path: file }], requirementCoverage: [{ ref: 'X', point: 'p', status: 'bogus' }] }));
    assert.deepEqual([out.result.reviewer?.status, out.result.findings.length, out.result.status], ['ok', 1, 'partial']);
    const part4 = renderRecord(out).split('4. OMISSIONS')[1]!;
    assert.match(part4, /requirement row 1: status/);
    assert.match(part4, /files row 2: .* already has a row/);
  });

  it('an answer of the wrong shape records every schema issue in the reason, not the first three', async () => {
    const t = await pending();
    const out = await t.record(JSON.stringify({ findings: 'none', files: 'none', coverageNotes: 'none', requirementCoverage: 'none', stray: 1 }));
    assert.equal(out.result.status, 'error');
    const reason = out.result.reviewer!.rejections[0]!;
    for (const field of ['findings', 'files', 'coverageNotes', 'requirementCoverage', 'stray']) assert.match(reason, new RegExp(field), `${field} is named`);
  });

  it('an answer whose every finding row is malformed is a failed review naming each row and its fields', async () => {
    const t = await pending();
    const out = await t.record(JSON.stringify({ findings: [{}, {}, {}, {}, {}] }));
    assert.deepEqual([out.result.status, out.result.findings.length, out.result.reviewer?.status], ['error', 0, 'failed']);
    for (const at of [1, 2, 3, 4, 5]) assert.match(out.result.reviewer!.rejections.join('\n'), new RegExp(`finding ${at}: .*risk`), `the issue of finding ${at} is named`);
  });

  it('no answer, or a blank one, is a failed review with its reason and no rejected output kept', async () => {
    for (const none of [null, '  \n']) {
      const t = await pending();
      const out = await t.record(none);
      assert.deepEqual([out.result.status, out.result.findings.length, out.result.reviewer?.status, out.result.reviewer?.rejectedOutputRef], ['error', 0, 'failed', null]);
      assert.match(out.result.reviewer!.rejections[0]!, /wrote no answer\.json/);
      assert.match(renderRecord(out), /No finding list was produced[\s\S]*wrote no answer\.json/);
    }
  });

  it('a review with no check recorded is partial, and says so in part 3', async () => {
    const t = await pending();
    const out = await t.record(JSON.stringify({ findings: [], coverageNotes: [] }));
    assert.equal(out.result.status, 'partial');
    assert.match(renderRecord(out), /No check recorded/);
  });
});
