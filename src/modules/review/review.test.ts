import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { parseArgs } from '#util/args';
import { initConfig } from '#testing/fixtures/init-config';
import { runReview, REVIEW_OPTIONS } from '#cli/commands/review/review';
import { pinReview } from './bundle/bundle.ts';
import { createRuntime } from '#composition/root';
import { parseHunks } from '#platform/git/diff';
import { nodeFileSystem } from '#platform/ports/filesystem';
import { TempRepo } from '#testing/fixtures/temp-repo';
import { isAmbicodeError } from '#util/errors';
import { validateFindings } from './findings/validate.ts';
import { renderReport } from './findings/report.ts';
import { policyStage } from '#modules/policy/stage';
import { openWorkspace } from '#modules/config/workspace';
import { readLedger } from '#platform/ledger/ledger';
import type { Runtime } from '#types/composition';
import type { DiffFile } from '#types/platform/git';

const JIRA = 'https://example.atlassian.net/browse/ORD-17';
const CONFLUENCE = 'https://example.atlassian.net/wiki/spaces/ENG/pages/42/Orders';

interface Fixture {
  repo: TempRepo;
  runtime: Runtime;
  dispose(): Promise<void>;
}

async function fixture(options: { source?: string } = {}): Promise<Fixture> {
  const repo = await TempRepo.create();
  await repo.write('package.json', '{"name":"app","version":"1.0.0"}\n');
  await repo.write('src/orders.ts', 'export function total(amounts: number[]) {\n  return amounts.length;\n}\n');
  await repo.commitAll('initial');

  const setup = await createRuntime({ cwd: repo.root });
  await initConfig(setup);

  await repo.write(
    'src/orders.ts',
    options.source ??
      'export function total(amounts: number[]) {\n  return amounts.reduce((a, b) => a + b, 0);\n}\n',
  );

  const runtime = await createRuntime({ cwd: repo.root });
  return {
    repo,
    runtime,
    dispose: async () => {
      await repo.dispose();
    },
  };
}

async function writeEvidence(repo: TempRepo, document: unknown): Promise<string> {
  await repo.write('evidence.json', `${JSON.stringify(document, null, 2)}\n`);
  return path.join(repo.root, 'evidence.json');
}

function retrieved(url: string, id: string, content: string) {
  return {
    id,
    url,
    title: `Requirement ${id}`,
    retrievedAt: '2026-09-20T09:00:00.000Z',
    sourceVersion: '3',
    content,
    citations: [],
    status: 'retrieved' as const,
    failureReason: null,
    retrievedVia: 'mcp__atlassian__getJiraIssue',
  };
}

async function review(runtime: Runtime, argv: string[]) {
  return await runReview(runtime, parseArgs('review', argv, REVIEW_OPTIONS));
}

/** A review pinned under a task, as the route's pin step does: the task ledger and its recorded checks are in play. */
async function pinnedIn(runtime: Runtime, task: string) {
  // A task folder exists only once a route started it; the lock no longer creates one.
  await nodeFileSystem.mkdirp(path.join(runtime.cwd, '.ambicode', 'tasks', task));
  const { bundle } = await pinReview(runtime, { assemble: { target: { kind: 'working' }, task, requirements: [], excludePaths: [], onlyPaths: [], withTests: false }, omissions: [], ledger: {} });
  return bundle;
}

function failure(run: () => Promise<unknown>): Promise<{ code: string; details: string[] }> {
  return run().then(
    () => assert.fail('expected the review to be refused'),
    (error: unknown) => {
      assert.ok(isAmbicodeError(error), `expected an AmbicodeError, got ${String(error)}`);
      return { code: error.code, details: error.details };
    },
  );
}

describe('U16 requirement modes end to end', () => {
  it('reviews without a requirement URL and labels the result a quality review', async () => {
    const context = await fixture();
    try {
            const output = await review(context.runtime, []);

      assert.equal(output.result.requirementMode, 'quality-review');
      assert.deepEqual(output.result.requirements, []);
      assert.ok(
        output.reviewDirectory.includes(path.join('.ambicode', 'reviews')),
        output.reviewDirectory,
      );
      assert.match(
        output.result.omissions.map((omission) => omission.text).join('\n'),
        /No requirement was supplied, so this is a quality review/,
      );
    } finally {
      await context.dispose();
    }
  });

  it('carries several requirements into the result', async () => {
    const context = await fixture();
    try {
      const evidence = await writeEvidence(context.repo, {
        mcpServer: null,
        sources: [
          retrieved(JIRA, 'ORD-17', 'Totals sum the amounts.'),
          retrieved(CONFLUENCE, 'ENG-orders', 'Totals are computed once, at the edge.'),
        ],
        conflicts: [],
      });
      // The review route's start creates the task folder; this calls the command directly.
      await nodeFileSystem.mkdirp(path.join(context.repo.root, '.ambicode', 'tasks', 'ORD-17'));
      const output = await review(
        context.runtime,
        ['--requirement', JIRA, '--requirement', CONFLUENCE, '--evidence', evidence],
      );

      assert.equal(output.result.requirementMode, 'requirement-based');
      assert.ok(
        output.reviewDirectory.includes(path.join('.ambicode', 'tasks', 'ORD-17', 'reviews', '1')),
        output.reviewDirectory,
      );
      
      assert.deepEqual(
        output.result.requirements.map((source) => source.id),
        ['ORD-17', 'ENG-orders'],
      );
    } finally {
      await context.dispose();
    }
  });

  it('blocks the review when a supplied requirement was not retrieved', async () => {
    const context = await fixture();
    try {
      const evidence = await writeEvidence(context.repo, {
        mcpServer: null,
        sources: [{ ...retrieved(JIRA, 'ORD-17', ''), status: 'forbidden', failureReason: 'no read access' }],
        conflicts: [],
      });
      
      const error = await failure(() =>
        review(context.runtime, ['--requirement', JIRA, '--evidence', evidence]),
      );
      assert.equal(error.code, 'requirements-not-retrieved');
      assert.equal(await nodeFileSystem.exists(path.join(context.repo.root, '.ambicode', 'reviews')), false);
    } finally {
      await context.dispose();
    }
  });

});

describe('U17 location validation', () => {
  const section = [
    'diff --git a/src/orders.ts b/src/orders.ts',
    'index 1111111..2222222 100644',
    '--- a/src/orders.ts',
    '+++ b/src/orders.ts',
    '@@ -1,3 +1,3 @@',
    ' export function total(amounts: number[]) {',
    '-  return amounts.length;',
    '+  return amounts.reduce((a, b) => a + b, 0);',
    ' }',
  ].join('\n');

  const file: DiffFile = {
    oldPath: 'src/orders.ts',
    newPath: 'src/orders.ts',
    changeKind: 'modified',
    binary: false,
    addedLines: 1,
    removedLines: 1,
    hunks: parseHunks(section),
    patchSection: section,
  };

  function candidate(location: { oldPath: string | null; newPath: string | null; side: 'old' | 'new'; line: number }) {
    return {
      risk: 'high' as const,
      confidence: 'high' as const,
      category: 'correctness' as const,
      location,
      problem: 'x', impact: 'i', confidenceReason: 'c',
      suggestedComment: 'y',
      ruleRefs: [] as string[],
      requirementRefs: [] as string[],
      supportingLocations: [] as { oldPath: string; newPath: string; side: 'new'; line: number }[],
    };
  }

  function run(findings: ReturnType<typeof candidate>[], overrides: Partial<Parameters<typeof validateFindings>[0]> = {}) {
    return validateFindings({
      output: { findings, files: [], requirementCoverage: [], coverageNotes: [] },
      files: [file],
      excluded: [],
      snapshotText: new Map([
        ['src/orders.ts', 'export function total(amounts: number[]) {\n  return amounts.reduce((a, b) => a + b, 0);\n}\n'],
      ]),
      knownRuleIds: new Set(['common-design/reuse-before-reimplementing']),
      knownRequirementIds: new Set(['ORD-17']),
      ...overrides,
    });
  }

  function expectOk(result: ReturnType<typeof validateFindings>) {
    assert.equal(result.kind, 'ok', `expected a valid result, got ${JSON.stringify(result)}`);
    return result.kind === 'ok' ? result.findings : [];
  }

  function expectInvalid(result: ReturnType<typeof validateFindings>) {
    assert.equal(result.kind, 'invalid', 'expected the reviewer result to be invalid');
    return result.kind === 'invalid' ? result : { reason: '', rejections: [] as string[] };
  }

  it('makes a path that is not in the reviewed change an invalid reviewer result', () => {
    const result = expectInvalid(
      run([candidate({ oldPath: 'src/invented.ts', newPath: 'src/invented.ts', side: 'new', line: 2 })]),
    );
    assert.match(result.rejections.join('\n'), /is not a changed file of this review/);
    assert.match(result.reason, /could not be verified against the pinned change/);
  });

  it('rejects a side the location does not name a path for', () => {
    const result = expectInvalid(
      run([candidate({ oldPath: null, newPath: 'src/orders.ts', side: 'old', line: 2 })]),
    );
    assert.match(result.rejections.join('\n'), /no oldPath was given/);
  });

  it('quotes two lines either side of the location and marks the commented line', () => {
    const longer = `${Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join('\n')}\n`;
    const findings = expectOk(
      run([candidate({ oldPath: 'src/orders.ts', newPath: 'src/orders.ts', side: 'new', line: 2 })], {
        snapshotText: new Map([['src/orders.ts', longer]]),
      }),
    );
    // Line 2 has only one line above it, so the window is clipped at the top.
    assert.equal(findings[0]?.evidence, ['1: line 1', '2: line 2 <---', '3: line 3', '4: line 4'].join('\n'));

    const section = [
      'diff --git a/src/orders.ts b/src/orders.ts',
      '--- a/src/orders.ts',
      '+++ b/src/orders.ts',
      '@@ -10 +10 @@',
      '-old line 10',
      '+line 10',
    ].join('\n');
    const middle: DiffFile = { ...file, hunks: parseHunks(section), patchSection: section };
    const centred = expectOk(
      run([candidate({ oldPath: 'src/orders.ts', newPath: 'src/orders.ts', side: 'new', line: 10 })], {
        files: [middle],
        snapshotText: new Map([['src/orders.ts', longer]]),
      }),
    );
    assert.equal(
      centred[0]?.evidence,
      ['8: line 8', '9: line 9', '10: line 10 <---', '11: line 11', '12: line 12'].join('\n'),
    );

    // A CRLF checkout keeps the marker on its line, and the final newline adds no empty line.
    const tail = expectOk(
      run([candidate({ oldPath: 'src/orders.ts', newPath: 'src/orders.ts', side: 'new', line: 2 })], {
        snapshotText: new Map([['src/orders.ts', 'a\r\nb\r\nc\r\n']]),
      }),
    );
    assert.equal(tail[0]?.evidence, ['1: a', '2: b <---', '3: c'].join('\n'));
  });

  it('accepts an old-side location and quotes the removed line from the diff', () => {
    const findings = expectOk(
      run([candidate({ oldPath: 'src/orders.ts', newPath: 'src/orders.ts', side: 'old', line: 2 })]),
    );
    assert.equal(findings.length, 1);
    assert.match(findings[0]?.evidence ?? '', /amounts\.length/);
  });

  it('takes the paths from the bundle rather than from the model', () => {
    const findings = expectOk(
      run([candidate({ oldPath: null, newPath: 'src/orders.ts', side: 'new', line: 2 })]),
    );
    assert.equal(findings[0]?.location.oldPath, 'src/orders.ts');
  });

  it('keeps references the review does know', () => {
    const findings = expectOk(
      run([
        {
          ...candidate({ oldPath: 'src/orders.ts', newPath: 'src/orders.ts', side: 'new', line: 2 }),
          ruleRefs: ['common-design/reuse-before-reimplementing'],
          requirementRefs: ['ORD-17'],
        },
      ]),
    );
    assert.deepEqual(findings[0]?.ruleRefs, ['common-design/reuse-before-reimplementing']);
    assert.deepEqual(findings[0]?.requirementRefs, ['ORD-17']);
  });

});

/** The review's one rule staging, which carries the pack errors the record step turns into omissions. */
const stageReview = async (runtime: Runtime) => policyStage({ runtime, project: (await openWorkspace(runtime)).config.projects[0]!, activity: 'review', paths: ['src/orders.ts'], stage: 'before-work' });

describe('B8 an applicable policy diagnostic reaches the review as a staged problem, not a silent drop', () => {
  it('surfaces an unreadable applicable review prompt as a staged problem and keeps the reviewer running', async () => {
    const context = await fixture();
    try {
      await context.repo.write(
        '.ambicode/policies/broken-review.yaml',
        [
          'schemaVersion: 1',
          'id: broken-review',
          'authority: team',
          'appliesTo: ["**/*"]',
          'activities: [review]',
          'source: { location: "test" }',
          'unknownKey: true',
        ].join('\n') + '\n',
      );
      const configPath = path.join(context.repo.root, '.ambicode', 'config.yaml');
      const config = await nodeFileSystem.readText(configPath);
      assert.doesNotMatch(config, /policyFiles/);
      await nodeFileSystem.writeText(
        configPath,
        config.replace(/^(\s+packs: .*)$/m, '$1\n    policyFiles: [".ambicode/policies/broken-review.yaml"]'),
      );

      const staged = await stageReview(context.runtime);
      assert.ok(
        staged.entry.problems.some((entry) => entry.includes('pack-invalid')),
        `expected a problem naming the invalid pack; got: ${JSON.stringify(staged.entry.problems)}`,
      );
    } finally {
      await context.dispose();
    }
  });

  it('surfaces an error from any loaded pack as a staged problem, applicable to the review or not (diagnostics carry no pack activity to filter by)', async () => {
    const context = await fixture();
    try {
      await context.repo.write(
        '.ambicode/policies/broken-plan-only.yaml',
        [
          'schemaVersion: 1',
          'id: broken-plan-only',
          'authority: team',
          'appliesTo: ["**/*"]',
          'activities: [plan]',
          'source: { location: "test" }',
          'unknownKey: true',
        ].join('\n') + '\n',
      );
      const configPath = path.join(context.repo.root, '.ambicode', 'config.yaml');
      const config = await nodeFileSystem.readText(configPath);
      await nodeFileSystem.writeText(
        configPath,
        config.replace(/^(\s+packs: .*)$/m, '$1\n    policyFiles: [".ambicode/policies/broken-plan-only.yaml"]'),
      );

      const staged = await stageReview(context.runtime);
      assert.ok(staged.entry.problems.some((entry) => entry.includes('pack-invalid')), JSON.stringify(staged.entry.problems));
    } finally {
      await context.dispose();
    }
  });
});

describe('a review with no reviewer yet', () => {
  it('writes the evidence bundle and reports the reviewer as pending, with no reviewer run', async () => {
    const context = await fixture();
    try {
      const output = await review(context.runtime, []);
      assert.equal(output.result.reviewer, null);
      assert.deepEqual(output.result.findings, []);
      assert.equal(output.result.status, 'partial');
      assert.equal(output.result.statusReason, 'reviewer pending: run the ambicode:reviewer subagent, then `review record`');
      assert.ok(await context.runtime.fs.exists(output.resultPath));
      assert.ok(await context.runtime.fs.exists(output.reportPath));
      const diff = await context.runtime.fs.readText(path.join(output.reviewDirectory, 'changed.diff'));
      assert.match(diff, /\+  return amounts\.reduce/);
      assert.match(await context.runtime.fs.readText(path.join(output.reviewDirectory, 'files.txt')), /src\/orders\.ts/);
      assert.equal(await context.runtime.fs.exists(path.join(output.reviewDirectory, 'files')), false, 'nothing is mirrored');
    } finally {
      await context.dispose();
    }
  });

  it('lists the task\'s recorded checks in result.checks and has none outside a task', async () => {
    const context = await fixture();
    try {
      const dir = path.join(context.repo.root, '.ambicode', 'tasks', 'ORD-17');
      await nodeFileSystem.mkdirp(dir);
      await nodeFileSystem.writeText(path.join(dir, 'ledger.jsonl'), `${JSON.stringify({ id: '1', at: '2026-09-20T09:00:00.000Z', kind: 'check', key: 'app/unit', phase: 'green', exit: 0, files: ['src/orders.test.ts'], output: '.ambicode/tasks/ORD-17/checks/app-unit_1.log', bytes: 0, ms: 5 })}\n`);
      const inTask = await pinnedIn(context.runtime, 'ORD-17');
      assert.deepEqual(inTask.result.checks, [{ key: 'app/unit', phase: 'green', exit: 0, files: ['src/orders.test.ts'] }]);
      assert.deepEqual((await review(context.runtime, [])).result.checks, []);
    } finally {
      await context.dispose();
    }
  });

  it('a failed check entry\'s last line reaches result.checks and the report; an entry without one prints none', async () => {
    const context = await fixture();
    try {
      const dir = path.join(context.repo.root, '.ambicode', 'tasks', 'ORD-18');
      await nodeFileSystem.mkdirp(dir);
      let id = 0;
      const entry = (name: string, exit: number, lastLine?: string) => JSON.stringify({ id: String(++id), at: '2026-09-20T09:00:00.000Z', kind: 'check', key: `app/${name}`, phase: 'green', exit, files: [], output: `.ambicode/tasks/ORD-18/checks/${name}_1.log`, bytes: 9, ms: 5, ...(lastLine === undefined ? {} : { lastLine }) });
      await nodeFileSystem.writeText(path.join(dir, 'ledger.jsonl'), `${[entry('node', 1, "Error: Cannot find module 'vitest'"), entry('old', 1), entry('pass', 0)].join('\n')}\n`);
      const { result } = await pinnedIn(context.runtime, 'ORD-18');
      assert.deepEqual(result.checks.map((check) => [check.key, check.lastLine]), [['app/node', "Error: Cannot find module 'vitest'"], ['app/old', undefined], ['app/pass', undefined]]);
      const report = renderReport({ result, resultPath: '/r/result.json' });
      assert.match(report, /^ +app\/node: exit 1 .*FAILED.*last line: Error: Cannot find module 'vitest'$/m);
      assert.doesNotMatch(report.split('\n').filter((row) => /app\/(old|pass)/.test(row)).join('\n'), /last line/);
    } finally {
      await context.dispose();
    }
  });

  it('refuses a merge-request target with mr-diff-missing until the diff is fetched', async () => {
    const context = await fixture();
    try {
      const refused = await failure(() => review(context.runtime, ['--mr', 'https://gitlab.example.com/g/p/-/merge_requests/1']));
      assert.equal(refused.code, 'mr-diff-missing');
    } finally {
      await context.dispose();
    }
  });
});

describe('a review inside a task leaves evidence in the task ledger', () => {
  it('records status and reviewerRan false, and writes none for a run with no task', async () => {
    const context = await fixture();
    try {
      const inTask = await pinnedIn(context.runtime, 'ORD-17');
      const ledger = await readLedger(nodeFileSystem, path.join(context.repo.root, '.ambicode', 'tasks', 'ORD-17'));
      assert.equal(ledger.length, 1);
      assert.equal(ledger[0]?.kind, 'review');
      assert.equal(ledger[0]?.reviewId, inTask.reviewId);
      assert.equal(ledger[0]?.status, inTask.result.status);
      assert.equal(ledger[0]?.reviewerRan, false);

      const loose = await review(context.runtime, []);
      assert.ok(!(await nodeFileSystem.exists(path.join(context.repo.root, '.ambicode', 'tasks', 'ledger.jsonl'))));
      assert.ok(!loose.reviewDirectory.includes(`${path.sep}task${path.sep}`));
    } finally {
      await context.dispose();
    }
  });
});
