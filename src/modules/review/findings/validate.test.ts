import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseHunks } from '#platform/git/diff';
import { FindingCategory, ReviewerOutput, ReviewerRequirementPoint } from '#types/modules/review';
import { validateFindings, type ValidateOptions } from './validate.ts';
import type { DiffFile } from '#types/platform/git';

const section = ['@@ -1,2 +1,3 @@', ' export const a = 1;', '-export const b = 1;', '+export const b = 2;', '+export const c = 3;'].join('\n');
const file: DiffFile = { oldPath: 'src/a.ts', newPath: 'src/a.ts', changeKind: 'modified', binary: false, addedLines: 2, removedLines: 1, hunks: parseHunks(section), patchSection: section };
const at = (line: number, path = 'src/a.ts') => ({ oldPath: path, newPath: path, side: 'new' as const, line });
const candidate = (location: { oldPath: string; newPath: string; side: 'old' | 'new'; line: number | null } = at(2), extra: { ruleRefs?: string[]; requirementRefs?: string[]; supportingLocations?: ReturnType<typeof at>[] } = {}) => ({
  risk: 'high' as const, confidence: 'high' as const, category: 'correctness' as const, location, problem: 'x', impact: 'i', confidenceReason: 'c', suggestedComment: `y${location.line}`, ruleRefs: [], requirementRefs: [], supportingLocations: [] as ReturnType<typeof at>[], ...extra,
});
const run = (findings: unknown[], overrides: Partial<ValidateOptions> = {}) => validateFindings({
  output: { findings, files: [{ path: 'src/a.ts' }], requirementCoverage: [], coverageNotes: [] },
  files: [file],
  snapshotText: new Map([['src/a.ts', 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n']]),
  excluded: ['src/b.test.ts'], knownRuleIds: new Set(['r/known']), knownRequirementIds: new Set(['REQ-1']), ...overrides,
});

describe('validateFindings', () => {
  it('numbers valid findings f1, f2 and takes the evidence from the checkout text', () => {
    const result = run([candidate(at(2)), candidate(at(3))]);
    assert.ok(result.kind === 'ok');
    assert.deepEqual(result.findings.map((finding) => finding.id), ['f1', 'f2']);
    assert.match(result.findings[0]?.evidence ?? '', /2: export const b = 2; <---/);
  });

  it('a bad location drops only that finding and lists it; the rest is kept', () => {
    const result = run([candidate(at(2)), candidate(at(99)), candidate(at(3))]);
    assert.ok(result.kind === 'ok');
    assert.deepEqual(result.findings.map((finding) => finding.id), ['f1', 'f2']);
    assert.equal(result.rejected.length, 1);
    assert.match(result.rejected[0] ?? '', /finding 2 \(src\/a\.ts:99 new\): line 99 is not present/);
  });

  it('supporting locations are checked like the main one: a valid one is kept once, an invalid one or a repeat of the main one is dropped, and the drop is noted', () => {
    const result = run([candidate(at(2), { supportingLocations: [at(3), at(3), at(2), at(99)] })]);
    assert.ok(result.kind === 'ok');
    assert.deepEqual(result.findings[0]?.supportingLocations, [at(3)]);
    assert.equal(result.dropped.length, 1);
    assert.match(result.dropped[0] ?? '', /finding 1 \(src\/a\.ts:2 new\) also named src\/a\.ts:99 new: line 99 is not present.*dropped/);
  });

  it('an answer whose findings are all at bad locations is invalid, not clean', () => {
    const result = run([candidate(at(98)), candidate(at(99))]);
    assert.equal(result.kind, 'invalid');
    if (result.kind !== 'invalid') return;
    assert.equal(result.rejections.length, 2);
  });

  it('an unknown requirement ref is dropped with a note and the finding is kept', () => {
    const result = run([candidate(at(2), { requirementRefs: ['REQ-9'] })]);
    assert.ok(result.kind === 'ok');
    assert.equal(result.findings.length, 1);
    assert.deepEqual(result.findings[0]?.requirementRefs, []);
    assert.match(result.dropped.join('\n'), /cited requirement "REQ-9".*dropped/);
  });

  it('a requirement ref that is the key at the tail of a known id resolves to that id', () => {
    const result = run([candidate(at(2), { requirementRefs: ['ABC-101', 'https://x.example/browse/ABC-101'] })], { knownRequirementIds: new Set(['https://x.example/browse/ABC-101']) });
    assert.ok(result.kind === 'ok');
    assert.deepEqual(result.findings[0]?.requirementRefs, ['https://x.example/browse/ABC-101']);
    assert.equal(result.dropped.length, 0);
  });

  it('requirement rows resolve their ref like requirementRefs and link a kept finding by its position; an unknown ref drops the row with a note', () => {
    const id = 'https://x.example/browse/VS-1';
    const output = {
      findings: [candidate(at(99)), candidate(at(2))],
      files: [],
      requirementCoverage: [
        { ref: 'VS-1', point: 'sums', status: 'missed' as const, note: 'n', finding: 2 },
        { ref: id, point: 'rounds', status: 'covered' as const, note: '' },
        { ref: 'VS-1', point: 'drops', status: 'missed' as const, note: '', finding: 1 },
        { ref: 'NOPE-9', point: 'ghost', status: 'covered' as const, note: '' },
      ],
      coverageNotes: [],
    };
    const result = validateFindings({ output, files: [file], excluded: [], snapshotText: new Map(), knownRuleIds: new Set(), knownRequirementIds: new Set([id]) });
    assert.ok(result.kind === 'ok');
    assert.deepEqual(result.coverage.map((point) => [point.ref, point.point, point.finding]), [[id, 'sums', 'f1'], [id, 'rounds', null], [id, 'drops', null]]);
    assert.match(result.dropped.join('\n'), /requirement point "ghost" cited requirement "NOPE-9"/);
  });

  it('a malformed requirement row is dropped alone with a note; the answer parses and the other rows stand', () => {
    const rows = [{ ref: 'REQ-1', point: 'p', status: 'covered', note: '' }, { ref: 'REQ-1', point: 'q', status: 'done' }, { ref: 'REQ-1', status: 'covered' }, { ref: 'REQ-1', point: 'r', status: 'missed', finding: 1, extra: true }, 'nope'];
    assert.ok(ReviewerOutput.safeParse({ requirementCoverage: rows }).success, 'a bad row does not void the answer');
    const result = run([candidate(at(2))], { output: { findings: [candidate(at(2))], files: [{ path: 'src/a.ts' }], requirementCoverage: rows, coverageNotes: [] } });
    assert.ok(result.kind === 'ok');
    assert.deepEqual(result.coverage.map((point) => point.point), ['p']);
    assert.equal(result.rejected.length, 4);
    assert.match(result.rejected.join('\n'), /requirement row 2: status/);
    assert.match(result.rejected.join('\n'), /requirement row 3: point/);
    assert.match(result.rejected.join('\n'), /requirement row 4: extra/);
    assert.match(result.rejected.join('\n'), /requirement row 5/);
  });

  it('an unknown rule is dropped, the finding is kept, one omission is recorded', () => {
    const result = run([candidate(at(2), { ruleRefs: ['r/known', 'r/unknown'] })]);
    assert.ok(result.kind === 'ok');
    assert.equal(result.findings.length, 1);
    assert.deepEqual(result.findings[0]?.ruleRefs, ['r/known']);
    assert.equal(result.dropped.length, 1);
    assert.match(result.dropped[0] ?? '', /finding 1 \(src\/a\.ts:2 new\) cited rule "r\/unknown".*the reference was dropped/);
  });

  it('a finding citing only unknown rules is kept with no rule refs (C3: common-rules/callers)', () => {
    const result = run([candidate(at(2), { ruleRefs: ['common-design/scope', 'common-rules/callers'] })], { knownRuleIds: new Set(['common-design/scope']) });
    assert.ok(result.kind === 'ok');
    assert.deepEqual(result.findings[0]?.ruleRefs, ['common-design/scope']);
    assert.equal(result.dropped.length, 1);
  });

  it('a new-side path missing from the checkout text falls back to the diff line', () => {
    const result = run([candidate(at(2))], { snapshotText: new Map() });
    assert.ok(result.kind === 'ok');
    assert.match(result.findings[0]?.evidence ?? '', /export const b = 2;/);
  });

  it('keeps a complete answer whose covered rows carry "finding": null, as the reviewer wrote them by a real run', () => {
    // Trimmed from that review's rejected-output.txt: 5 rows, `finding: null` on every row that is not a finding.
    const answer = {
      findings: [{
        risk: 'high', confidence: 'medium', category: 'correctness',
        location: { oldPath: null, newPath: 'main/features/orders-kit/tax/services/tax-input-type/tax-input-type.ts', side: 'new', line: 6 },
        supportingLocations: [], problem: 'isTaxOverridden only checks overrides.tax.', impact: 'A legacy-overridden assessment shows AI.', confidenceReason: 'The diff shows only the new tax field being read.',
        suggestedComment: 'Please also treat legacy originals as overridden.', ruleRefs: [], requirementRefs: ['ABC-103'],
      }],
      requirementCoverage: [
        { ref: 'ABC-102', point: 'Summary and tax headings with tooltips in wizard', status: 'covered', note: 'Headings and help buttons added behind the flag.', finding: null },
        { ref: 'ABC-103', point: 'Legacy taxRate originals count as overridden', status: 'missed', note: 'Only tax is read.', finding: 1 },
        { ref: 'ABC-103', point: 'BFF returns the new field', status: 'cannot-verify', note: 'No BFF code in the diff.', finding: null },
      ],
      coverageNotes: [],
    };
    const parsed = ReviewerOutput.safeParse(answer);
    assert.ok(parsed.success, JSON.stringify(parsed.error?.issues));
    assert.deepEqual(parsed.data.requirementCoverage.map((row) => ReviewerRequirementPoint.parse(row).finding ?? null), [null, 1, null]);
  });
});

describe('the category', () => {
  const offList = (category: string) => ({ ...candidate(at(2)), category: category as 'correctness' });

  it('is one of eight: each is kept, an off-list one drops only its finding with a note naming it', () => {
    assert.deepEqual(FindingCategory.options, ['correctness', 'requirement', 'design', 'naming', 'tests', 'security', 'dependents', 'policy']);
    for (const category of FindingCategory.options) assert.ok(ReviewerOutput.safeParse({ findings: [offList(category)] }).success, category);
    assert.ok(ReviewerOutput.safeParse({ findings: [offList('arch-style')] }).success, 'the answer still parses');
    const result = run([offList('readability'), candidate(at(3))]);
    assert.ok(result.kind === 'ok');
    assert.deepEqual(result.findings.map((finding) => [finding.id, finding.category]), [['f1', 'correctness']]);
    assert.match(result.rejected[0] ?? '', /finding 1 \(src\/a\.ts:2 new\): category "readability" is not one of correctness, requirement/);
  });

  it('an answer whose every finding has an off-list category is invalid, not clean', () => {
    assert.equal(run([offList('style')]).kind, 'invalid');
  });
});

describe('a file-level finding (line: null)', () => {
  const deleted: DiffFile = { oldPath: 'src/gone.ts', newPath: null, changeKind: 'deleted', binary: false, addedLines: 0, removedLines: 1, hunks: parseHunks('@@ -1,1 +0,0 @@\n-export const g = 1;'), patchSection: '@@ -1,1 +0,0 @@\n-export const g = 1;' };

  it('is accepted by the reviewer shape and resolves to the first addressable line of the side, with scope file and evidence from that line', () => {
    assert.ok(ReviewerOutput.safeParse({ findings: [candidate({ ...at(1), line: null })] }).success);
    const result = run([candidate({ ...at(1), line: null }), candidate(at(2))]);
    assert.ok(result.kind === 'ok');
    assert.deepEqual(result.findings.map((finding) => [finding.location.line, finding.scope]), [[1, 'file'], [2, 'line']]);
    assert.match(result.findings[0]?.evidence ?? '', /1: export const a = 1; <---/);
  });

  it('on the old side takes the smallest old line', () => {
    const result = run([candidate({ ...at(1), side: 'old', line: null })]);
    assert.ok(result.kind === 'ok');
    assert.deepEqual([result.findings[0]?.location.line, result.findings[0]?.scope], [1, 'file']);
  });

  it('is rejected like a bad location where the side has no addressable line: a deleted file on the new side', () => {
    const result = run([candidate({ oldPath: 'src/gone.ts', newPath: 'src/gone.ts', side: 'new', line: null })], { files: [deleted] });
    assert.equal(result.kind, 'invalid');
    if (result.kind === 'invalid') assert.match(result.rejections[0] ?? '', /finding 1 \(src\/gone\.ts whole file new\)/);
  });

  it('is rejected when the new side of a file the review holds has no addressable line', () => {
    const onlyRemoved: DiffFile = { ...deleted, oldPath: 'src/a.ts', newPath: 'src/a.ts', changeKind: 'modified' };
    const result = run([candidate({ ...at(1), line: null })], { files: [onlyRemoved] });
    assert.equal(result.kind, 'invalid');
    if (result.kind === 'invalid') assert.match(result.rejections[0] ?? '', /no line on the new side/);
  });
});

describe('a malformed finding row', () => {
  const { confidence: _confidence, ...withoutConfidence } = candidate(at(2));
  const cases: [string, unknown, RegExp][] = [
    ['an extra key', { ...candidate(at(2)), severity: 'high' }, /finding 1: severity/],
    ['an off-list confidence', { ...candidate(at(2)), confidence: 'certain' }, /finding 1: confidence/],
    ['an off-list risk', { ...candidate(at(2)), risk: 'blocker' }, /finding 1: risk/],
    ['a missing field', withoutConfidence, /finding 1: confidence/],
    ['not an object', 'a finding', /finding 1:/],
  ];

  for (const [name, row, note] of cases) {
    it(`${name} drops only that finding, with a note naming the field; the answer stands`, () => {
      const result = run([row, candidate(at(3))]);
      assert.ok(result.kind === 'ok');
      assert.deepEqual(result.findings.map((finding) => [finding.id, finding.location.line]), [['f1', 3]]);
      assert.equal(result.rejected.length, 1);
      assert.match(result.rejected[0] ?? '', note);
    });
  }

  it('an answer whose every finding is malformed is invalid, not clean', () => {
    const result = run([{ ...candidate(at(2)), severity: 'high' }, { ...candidate(at(3)), risk: 'blocker' }]);
    assert.equal(result.kind, 'invalid');
    if (result.kind === 'invalid') assert.equal(result.rejections.length, 2);
  });

  it('a requirement row that names a malformed finding by position links to nothing', () => {
    const output = { findings: [{ ...candidate(at(2)), risk: 'blocker' }, candidate(at(3))], files: [{ path: 'src/a.ts' }], requirementCoverage: [{ ref: 'REQ-1', point: 'p', status: 'missed' as const, note: '', finding: 1 }, { ref: 'REQ-1', point: 'q', status: 'missed' as const, note: '', finding: 2 }], coverageNotes: [] };
    const result = validateFindings({ output, files: [file], excluded: [], snapshotText: new Map(), knownRuleIds: new Set(), knownRequirementIds: new Set(['REQ-1']) });
    assert.ok(result.kind === 'ok');
    assert.deepEqual(result.coverage.map((point) => point.finding), [null, 'f1']);
  });
});

describe('the files rows', () => {
  const other: DiffFile = { ...file, oldPath: 'src/b.ts', newPath: 'src/b.ts' };
  const two = (rows: unknown[]) => run([candidate(at(2))], { files: [file, other], output: { findings: [candidate(at(2))], files: rows, requirementCoverage: [], coverageNotes: [] } });

  it('keeps a row for each changed file with its defaults filled in; nothing is left unassessed', () => {
    const result = two([{ path: 'src/a.ts', compared: ['src/c.ts'], note: 'read the callers' }, { path: 'src/b.ts' }]);
    assert.ok(result.kind === 'ok');
    assert.deepEqual(result.files, [{ path: 'src/a.ts', compared: ['src/c.ts'], note: 'read the callers' }, { path: 'src/b.ts', compared: [], note: '' }]);
    assert.deepEqual(result.unassessed, []);
  });

  it('names each changed file with no row as not assessed', () => {
    const result = two([{ path: 'src/a.ts' }]);
    assert.ok(result.kind === 'ok');
    assert.deepEqual(result.unassessed, ['not assessed: src/b.ts']);
  });

  it('an answer with no files section leaves every changed file not assessed', () => {
    const result = run([candidate(at(2))], { output: { findings: [candidate(at(2))], files: [], requirementCoverage: [], coverageNotes: [] } });
    assert.ok(result.kind === 'ok');
    assert.deepEqual(result.unassessed, ['not assessed: src/a.ts']);
  });

  it('drops a row that does not parse, or names a file outside the change, with a note; the other rows are kept', () => {
    const result = two([{ path: 'src/a.ts' }, { path: 'src/b.ts', compared: 'src/c.ts' }, { path: 'src/elsewhere.ts' }, { path: 'src/b.ts', extra: 1 }]);
    assert.ok(result.kind === 'ok');
    assert.deepEqual(result.files.map((row) => row.path), ['src/a.ts']);
    assert.equal(result.rejected.length, 3);
    assert.match(result.rejected.join('\n'), /files row 2: compared/);
    assert.match(result.rejected.join('\n'), /files row 3: "src\/elsewhere\.ts" is not a changed file of this review; the row was dropped/);
    assert.deepEqual(result.unassessed, ['not assessed: src/b.ts']);
  });

  it('keeps the first row for a path and drops the second with a note', () => {
    const result = two([{ path: 'src/a.ts', note: 'first' }, { path: 'src/b.ts' }, { path: 'src/a.ts', note: 'second' }]);
    assert.ok(result.kind === 'ok');
    assert.deepEqual(result.files.map((row) => [row.path, row.note]), [['src/a.ts', 'first'], ['src/b.ts', '']]);
    assert.match(result.rejected.join('\n'), /files row 3: "src\/a\.ts" already has a row/);
  });

  it('says a row naming a file the review left out is not under review, and keeps the old text for a path that is in no list', () => {
    const result = two([{ path: 'src/a.ts' }, { path: 'src/b.test.ts' }, { path: 'src/elsewhere.ts' }]);
    assert.ok(result.kind === 'ok');
    assert.match(result.rejected.join('\n'), /files row 2: "src\/b\.test\.ts" is not under review \(test file \/ excluded\)/);
    assert.match(result.rejected.join('\n'), /files row 3: "src\/elsewhere\.ts" is not a changed file of this review; the row was dropped/);
  });

  it('a dropped row is not a dropped finding: an answer with kept findings stays ok and one with none is not invalid', () => {
    const result = run([], { output: { findings: [], files: [{ path: 'nowhere.ts' }], requirementCoverage: [], coverageNotes: [] } });
    assert.ok(result.kind === 'ok');
  });

  it('a reviewer shape that parses carries files rows as written, the default is none', () => {
    assert.deepEqual(ReviewerOutput.parse({}).files, []);
    assert.ok(ReviewerOutput.safeParse({ findings: [], files: [{ path: 'a.ts', compared: [], note: '' }] }).success);
  });
});
