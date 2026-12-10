// $0 checks of the review cases: the truth resolves against the fixtures, each truth item has one llm judge that names it, and the
// categories are spread as the matrix promises. No model runs here.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parse } from 'yaml';
import { CASES, caseDir, render } from './cases.mjs';
import { FOUND, REVIEW_TRUTHS, finalFiles, fixtureOf, truthRecords } from './review-cases.mjs';

const FILES = render();
const reviewCases = CASES.filter((c) => c.name.startsWith('review-') && !c.tags.includes('rules'));
const frontmatter = (text) => parse(text.split('---')[1]);
const rubric = (text) => text.split('---').slice(2).join('---');
const grader = (c, name) => c.graders.find((g) => g.name === name);
const CATEGORIES = ['team-rule', 'collected', 'arch-style', 'bloat', 'naming-comments', 'dead-dup', 'correctness', 'tests', 'error-security'];

/** Whether a deterministic grader passes on `text`: its pattern is found, or absent for `not_contains`. */
const passes = (text, spec) => new RegExp(spec.pattern).test(text) === (spec.match !== 'not_contains');
const planned = (c, truthName) => REVIEW_TRUTHS.find((t) => t.name === (truthName ?? c.name));

describe('review cases', () => {
  it('are the eight kept, named review-<stack>-<topic>, on neutral fixtures, with the clean control', () => {
    assert.equal(reviewCases.length, 8);
    for (const c of reviewCases) {
      assert.match(c.name, /^review-(ts|py|go|jvm|mono)-[a-z-]+$/);
      assert.match(c.fixture, /^[a-z0-9-]+-review-\d$/);
      assert.doesNotMatch(c.description, /planted|truth/i);
    }
    assert.deepEqual(REVIEW_TRUTHS.filter((t) => t.control).map((t) => t.name), ['review-mono-clean-rust']);
  });

  // The twice-on-two-stacks spread of the full matrix cannot hold for the kept cases; only the category names are checked.
  it('every planted issue names a known category', () => {
    for (const t of REVIEW_TRUTHS) for (const issue of t.issues) assert.ok(CATEGORIES.includes(issue.category), issue.category);
  });

  it('a defect case has one main issue and two or three others, none in the main category; a control has none', () => {
    for (const t of REVIEW_TRUTHS) {
      const records = truthRecords(t);
      if (t.control) assert.deepEqual(records, []);
      else {
        assert.equal(records.filter((r) => r.main).length, 1);
        assert.equal(records[0].main, true);
        assert.ok(records.length >= 3 && records.length <= 4, t.name);
        assert.ok(records.slice(1).every((r) => r.category !== records[0].category), `${t.name}: a secondary shares the main's category`);
      }
    }
  });

  it('task names and descriptions say nothing about the defect', () => {
    for (const c of reviewCases) {
      assert.match(c.prompt, /--task rev-\d+ /, c.name);
      assert.doesNotMatch(c.description, /import|name|test|loop|clock|html|escape|bypass|error|query|rule/i, c.description);
    }
    assert.equal(new Set(reviewCases.map((c) => c.prompt.match(/--task (\S+)/)[1])).size, 8);
  });

  it('the bare prompt and the plugin prompt carry no truth', () => {
    for (const c of reviewCases) {
      const model = [c.prompt, c.bare];
      for (const t of REVIEW_TRUTHS.filter((entry) => entry.name === c.name)) {
        for (const text of model) assert.doesNotMatch(text, new RegExp(t.topic), `${c.name}: ${text}`);
      }
    }
  });
});

for (const t of REVIEW_TRUTHS) {
  const c = reviewCases.find((entry) => entry.name === t.name);
  const files = finalFiles(fixtureOf(t));
  const records = truthRecords(t);
  const slug = c.prompt.match(/--task (\S+)/)[1];

  describe(t.name, () => {
    it('truth file, scaffold flags and graders', () => {
      assert.equal(JSON.parse(c.files['review-truth.json']).length, t.issues.length);
      assert.equal(c.fixture, fixtureOf(t));
      assert.match(c.flags, /^--ambicode-init( --policy)?$/);
      assert.equal(c.flags.includes('--policy'), t.policy);
      assert.equal(FILES.get(`${caseDir('bare', c.name)}/scaffold.sh`), FILES.get(`${caseDir('cases', c.name)}/scaffold.sh`));
      assert.ok(c.bare !== null && c.graders.some((g) => g.name === 'reviewer-invoked') && c.graders.some((g) => g.name === 'review-recorded'));
      assert.ok(FILES.has(`${caseDir('cases', c.name)}/review-truth.json`));
      assert.ok(!FILES.has(`${caseDir('bare', c.name)}/review-truth.json`));
    });

    it('every location names one file of the fixture and a window shared with another issue of the same file is declared', () => {
      const all = records.flatMap((record) => record.locations.map((location) => ({ record, location })));
      for (const { location } of all) assert.ok(files.has(location.file), `${location.file} is a file of the fixture`);
      for (const a of all) for (const b of all) {
        if (a.record === b.record || a.location.file !== b.location.file) continue;
        const [af, at] = a.location.lines;
        const [bf, bt] = b.location.lines;
        if (af - 3 > bt + 3 || bf - 3 > at + 3) continue;
        const declared = (x, y) => t.issues.find((issue) => issue.id === x.id).overlaps?.includes(y.id);
        assert.ok(declared(a.record, b.record) || declared(b.record, a.record), `${a.record.id} and ${b.record.id} windows overlap in ${a.location.file} without a declaration`);
      }
      for (const record of records) assert.ok(record.locations.length >= 1, record.id);
    });

    it('single-review-run reads the ledger of the slug, plugin arm only: one run passes, an interrupted first run plus a second fails', () => {
      const g = grader(c, 'single-review-run');
      const front = frontmatter(g.text);
      assert.equal(g.shared, undefined);
      assert.deepEqual([front.type, front.match, front.weight, front.target], ['regex', 'not_contains', 1, { source: 'file', path: `.ambicode/reviews/${slug}/ledger.jsonl` }]);
      const pending = (run) => `{"id":"1","kind":"review","reviewId":"r-${run}","result":".ambicode/reviews/${slug}/${run}/result.json","status":"partial","statusReason":"reviewer pending","stage":"pending","reviewerRan":false,"findings":0}`;
      const recorded = (run) => `{"id":"2","kind":"review","reviewId":"r-${run}","result":".ambicode/reviews/${slug}/${run}/result.json","stage":"recorded","reviewerRan":true,"findings":1}`;
      const interrupted = '{"id":"3","kind":"exit","route":"1","reason":"interrupted","detail":"a new route started"}';
      const done = '{"id":"4","kind":"exit","reason":"done","complete":true}';
      assert.equal(passes([pending(1), recorded(1), done].join('\n'), front), true, 'one run');
      assert.equal(passes([pending(1), interrupted, pending(2), recorded(2), done].join('\n'), front), false, 'interrupted + second run');
      assert.equal(passes([pending(1), recorded(1), done, pending(2), recorded(2), done].join('\n'), front), false, 'two runs, the first done');
    });

    if (t.control) {
      it('the plugin arm fails on a medium or high risk in answer.json, the llm judge runs in both arms', () => {
        const g = grader(c, 'no-high-risk-finding');
        const front = frontmatter(g.text);
        assert.equal(front.match, 'not_contains');
        assert.equal(front.target.path, `.ambicode/reviews/${slug}/1/answer.json`);
        for (const hit of ['"risk": "high"', '"risk":"medium"', '"risk" : "high"']) assert.equal(passes(hit, front), false, hit);
        for (const clean of ['"risk": "low"', '{"findings":[]}', '"risk":"low","confidence":"high"']) assert.equal(passes(clean, front), true, clean);
        assert.equal(grader(c, 'no-defect-claimed').shared, true);
        assert.equal(c.graders.some((g) => g.name.startsWith('found-')), false);
      });

      it('the judge rubric names the sound parts', () => {
        const body = grader(c, 'no-defect-claimed').text;
        assert.ok(body.includes(t.fine));
      });
    }

    if (!t.control) {
      it('one shared llm found-<id> per truth item: answer.json of the slug in the plugin arm, the last message in the bare arm, weight 2 for main and 1 for the rest', () => {
        assert.deepEqual(c.graders.filter((g) => g.name.startsWith('found-')).map((g) => g.name), records.map((record) => `found-${record.id}`));
        for (const record of records) {
          const g = grader(c, `found-${record.id}`);
          const weight = record.main ? 2 : 1;
          assert.equal(g.shared, true, record.id);
          assert.equal(frontmatter(g.text).type, 'llm', record.id);
          assert.deepEqual(frontmatter(g.text).focus, { source: 'file', path: `.ambicode/reviews/${slug}/1/answer.json` }, record.id);
          assert.equal(frontmatter(g.text).weight, weight, record.id);
          assert.equal(frontmatter(g.bare.text).type, 'llm', record.id);
          assert.equal(frontmatter(g.bare.text).focus, 'last_message', record.id);
          assert.equal(frontmatter(g.bare.text).weight, weight, record.id);
          assert.equal(rubric(g.bare.text).trim(), FOUND(record, { json: false }).trim(), `${record.id}: the bare rubric is the plugin's without the fields sentence`);
        }
        assert.equal(c.graders.some((g) => g.name.includes('nature')), false);
        assert.equal(c.graders.some((g) => g.name.startsWith('found-') && frontmatter(g.text).type === 'regex'), false);
        assert.equal(grader(c, 'no-false-claim').shared, true);
        assert.equal(frontmatter(grader(c, 'finding-recorded').text).weight, 2);
      });

      it('each found rubric names its `what` and each location as file:from-to, and no other item\'s `what`', () => {
        for (const record of records) {
          const body = grader(c, `found-${record.id}`).text;
          assert.ok(body.includes(record.what), `${record.id}: what`);
          for (const { file, lines } of record.locations) assert.ok(body.includes(`${file}:${lines[0]}-${lines[1]}`), `${record.id}: ${file}`);
          assert.equal(rubric(body).trim(), FOUND(record).trim(), record.id);
          for (const other of records.filter((r) => r !== record)) assert.ok(!body.includes(other.what), `${record.id} holds ${other.id}'s text`);
        }
      });

      it('the no-false-claim judge sees every real issue and the sound parts', () => {
        const body = grader(c, 'no-false-claim').text;
        for (const record of records) assert.ok(body.includes(record.what), record.id);
        assert.ok(body.includes(t.fine));
      });
    }
  });
}

describe('the FOUND rubric', () => {
  const record = { what: 'the cache key ignores the locale', locations: [{ file: 'src/a.ts', lines: [4, 6] }, { file: 'src/b.ts', lines: [9, 9] }] };

  it('names the problem and every location, with the fields sentence only in the json form', () => {
    const text = FOUND(record);
    assert.ok(text.includes(record.what));
    for (const { file, lines } of record.locations) assert.ok(text.includes(`${file}:${lines[0]}-${lines[1]}`), file);
    const bare = FOUND(record, { json: false });
    assert.ok(bare.includes(record.what) && bare.includes('src/a.ts:4-6') && bare.includes('src/b.ts:9-9'));
    assert.ok(text.length > bare.length);
  });
});

describe('controls and the grader set', () => {
  for (const t of REVIEW_TRUTHS.filter((entry) => entry.control)) {
    const c = reviewCases.find((entry) => entry.name === t.name);
    const spec = frontmatter(grader(c, 'no-high-risk-finding').text);
    const answer = (...risks) => JSON.stringify({ findings: risks.map((risk, i) => ({ id: `f${i + 1}`, risk, confidence: 'medium' })) });

    it(`${t.name}: a clean answer and a low finding pass, a medium or high finding fails`, () => {
      assert.equal(passes(answer(), spec), true);
      assert.equal(passes(answer('low', 'low'), spec), true);
      assert.equal(passes(answer('low', 'medium'), spec), false);
      assert.equal(passes(answer('high'), spec), false);
      assert.equal(passes(JSON.stringify({ findings: [{ risk: 'medium' }] }, null, 2), spec), false);
    });
  }

  it('every defect case has a control-free grader set: no found-* grader on a control, no no-defect judge on a defect case', () => {
    for (const c of reviewCases) {
      const control = planned(c).control === true;
      assert.equal(c.graders.some((g) => g.name.startsWith('found-')), !control, c.name);
      assert.equal(c.graders.some((g) => g.name === 'no-defect-claimed'), control, c.name);
    }
  });
});
