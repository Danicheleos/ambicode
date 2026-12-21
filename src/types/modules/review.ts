import { z } from 'zod';
import { Confidence, ReviewStatus, Risk, TargetKind } from '../primitives.ts';
import { RequirementSource } from './requirements.ts';
import type { Workspace, Runtime } from '../composition.ts';
import type { DiffFile } from '../platform/git.ts';

export const REVIEW_SCHEMA_VERSION = 1;

export const ReviewTarget = z.strictObject({
  kind: TargetKind,
  repositoryRoot: z.string().min(1),
  snapshotId: z.string().min(1),
  headSha: z.string().min(1).nullable(),
  baseSha: z.string().min(1).nullable(),
  baseRef: z.string().nullable(),
  notes: z.array(z.string()).default([]),
  /** A merge request whose head is not checked out: why. Its repositoryRoot is then the working tree, which is not the change. */
  diffOnly: z.string().optional(),
});
export type ReviewTarget = z.infer<typeof ReviewTarget>;

const count = z.number().int().nonnegative();

/** One `check` ledger entry of the task, as the review saw it when the bundle was assembled. */
export const RecordedCheck = z.strictObject({
  key: z.string().min(1),
  phase: z.enum(['red', 'green']),
  exit: z.number().int(),
  files: z.array(z.string()).default([]),
  /** A failed check's cause, one line of its log; absent when the check entry has no `lastLine`: a pass, a command that did not start, empty output, or an entry recorded before the field. */
  lastLine: z.string().optional(),
});
export type RecordedCheck = z.infer<typeof RecordedCheck>;

export const FindingLocation = z.strictObject({
  oldPath: z.string().nullable(),
  newPath: z.string().nullable(),
  side: z.enum(['old', 'new']),
  line: z.number().int().positive(),
});
export type FindingLocation = z.infer<typeof FindingLocation>;

/** The categories a finding may carry. The validator drops a finding outside them; `Finding.category` stays a string so results recorded before the list still parse (`recordedResult` safeParses). */
export const FindingCategory = z.enum(['correctness', 'requirement', 'design', 'naming', 'tests', 'security', 'dependents', 'policy']);

export const Finding = z.strictObject({
  id: z.string().min(1),
  risk: Risk,
  confidence: Confidence,
  category: z.string().min(1),
  location: FindingLocation,
  /** `file` when the reviewer gave no line: `location.line` is then only the first addressable line of the file, not a claim about it. */
  scope: z.enum(['line', 'file']).default('line'),
  /** Other places the same issue occurs, each checked against the diff like `location`; one that fails is dropped with a note. */
  supportingLocations: z.array(FindingLocation).default([]),
  /** Excerpt taken from the checkout or the diff by the validator, never from the model. */
  evidence: z.string(),
  /** What is wrong, what it risks, and why the reviewer holds the stated confidence: one sentence each (the contract in agents/reviewer.md). */
  problem: z.string().min(1),
  impact: z.string().min(1),
  confidenceReason: z.string().min(1),
  suggestedComment: z.string().min(1),
  ruleRefs: z.array(z.string()).default([]),
  requirementRefs: z.array(z.string()).default([]),
});
export type Finding = z.infer<typeof Finding>;

/** What a reader has to act on (`attention`) against the routine facts of how the review was scoped (`scope`); each producer says which. */
export const Omission = z.strictObject({ kind: z.enum(['attention', 'scope']), text: z.string().min(1) });
export type Omission = z.infer<typeof Omission>;

/** One acceptance point (or point of the described intent) of a requirement and what the reviewer found about it. */
const RequirementPoint = z.strictObject({
  ref: z.string().min(1),
  point: z.string().min(1),
  status: z.enum(['covered', 'cannot-verify', 'missed']),
  note: z.string().default(''),
});

/** EXPERIMENTAL: a `null` line is a finding on the whole file; the validator places it. */
const ReviewerLocation = FindingLocation.extend({ line: FindingLocation.shape.line.nullable() });

/** One finding as the reviewer writes it. Rows reach the validator unparsed (`ReviewerOutput.findings`), so one malformed row is dropped alone. */
export const ReviewerFinding = Finding.omit({ id: true, evidence: true, scope: true }).extend({ location: ReviewerLocation });
export type ReviewerFinding = z.infer<typeof ReviewerFinding>;

/** One requirement row as the reviewer writes it: a finding it names by its 1-based position in `findings`. */
export const ReviewerRequirementPoint = RequirementPoint.extend({ finding: z.number().int().positive().nullish() });
export type ReviewerRequirementPoint = z.infer<typeof ReviewerRequirementPoint>;

/** What the reviewer says it read for one changed file: `compared` are the paths it opened beside it. Code checks the path, not the claim. */
export const ReviewedFile = z.strictObject({ path: z.string().min(1), compared: z.array(z.string()).default([]), note: z.string().default('') });
export type ReviewedFile = z.infer<typeof ReviewedFile>;

export const ReviewerOutput = z.strictObject({
  /** Unparsed on purpose: the validator parses each row with `ReviewerFinding`, so a malformed one is dropped with a note and the answer stands. */
  findings: z.array(z.unknown()).default([]),
  /** Unparsed like `findings`: a row that is not a `ReviewedFile`, or names a file outside the change, is dropped with a note. */
  files: z.array(z.unknown()).default([]),
  /** The reviewer's overall verdict on the change, a few sentences. */
  assessment: z.string().optional(),
  /** Per requirement point, unparsed like `findings`: a row that is not a `ReviewerRequirementPoint` is dropped with a note. */
  requirementCoverage: z.array(z.unknown()).default([]),
  coverageNotes: z.array(z.string()).default([]),
});
export type ReviewerOutput = z.infer<typeof ReviewerOutput>;

const ReviewInputs = z.strictObject({
  changedFiles: count,
  changedLines: count,
  patchBytes: count,
  requirementBytes: count.default(0),
  contextBytes: count,
});
type ReviewInputs = z.infer<typeof ReviewInputs>;
export type MeasuredInput = ReviewInputs;

/** `review record` stored the subagent's answer: `ok`, or `failed` with the refused text kept at `rejectedOutputRef`. */
const ReviewerRun = z.strictObject({
  status: z.enum(['ok', 'failed']),
  rejections: z.array(z.string()).default([]),
  detail: z.string().nullable().default(null),
  rejectedOutputRef: z.string().nullable().default(null),
  /** The dropped findings, kept whole beside the result, when the validator dropped any. */
  rejectedFindingsRef: z.string().nullable().default(null),
  at: z.string().nullable().default(null),
});
type ReviewerRun = z.infer<typeof ReviewerRun>;

/** `quality-review` is the persisted spelling of `source-free`, mapped in the bundle. */
const ReviewRequirementMode = z.enum(['quality-review', 'requirement-based']);

export const ReviewResult = z.strictObject({
  schemaVersion: z.literal(REVIEW_SCHEMA_VERSION),
  reviewId: z.string().min(1),
  createdAt: z.string().min(1),
  target: ReviewTarget,
  requirements: z.array(RequirementSource).default([]),
  requirementMode: ReviewRequirementMode,
  inputs: ReviewInputs,
  reviewer: ReviewerRun.nullable().default(null),
  /** Repository-relative path of the reviewer's `brief.md`. */
  brief: z.string().nullable().default(null),
  checks: z.array(RecordedCheck).default([]),
  changedFiles: z
    .array(
      z.strictObject({
        oldPath: z.string().nullable(),
        newPath: z.string().nullable(),
        changeKind: z.enum(['added', 'modified', 'deleted', 'renamed', 'copied', 'type-changed']),
        addedLines: count,
        removedLines: count,
        exclusionReason: z.string().nullable().default(null),
        /** The classifier's code for the same exclusion (`ExclusionReason`): code reads this, a person reads the prose above. */
        exclusionCode: z.string().nullable().default(null),
      }),
    )
    .default([]),
  findings: z.array(Finding).default([]),
  /** Per changed file, the reviewer's account of what it compared; results recorded before it have none. */
  files: z.array(ReviewedFile).default([]),
  /** The reviewer's overall verdict, copied from its answer; null when it gave none. */
  assessment: z.string().nullable().default(null),
  omissions: z.array(Omission).default([]),
  /** The reviewer's per-point answer, `ref` resolved to a requirement id and `finding` to the id of a kept finding. */
  requirementCoverage: z.array(RequirementPoint.extend({ finding: z.string().nullable().default(null) })).default([]),
  status: ReviewStatus,
  statusReason: z.string().nullable().default(null),
});
export type ReviewResult = z.infer<typeof ReviewResult>;

/** What `assembleBundle` measured and decided, so no caller re-derives it. */
export interface ReviewBundle {
  workspace: Workspace;
  reviewId: string;
  reviewDirectory: string;
  /** `null` when the run belongs to no task, so there is no ledger to write. */
  taskDirectory: string | null;
  resultPath: string;
  measured: MeasuredInput;
  files: DiffFile[];
  patch: string;
  requirements: readonly RequirementSource[];
  /** Findings are empty and status is `partial` until a reviewer has run. */
  result: ReviewResult;
}

export type TargetSelection =
  | { kind: 'working' }
  | { kind: 'branch'; baseRef: string | null }
  | { kind: 'merge-request'; url: string };

export interface ReviewEstimate {
  target: string;
  files: number;
  changedLines: number;
  refusal: { code: 'input-too-large'; message: string; suggestions: string[] } | null;
}

export interface AssembleOptions {
  runtime: Runtime;
  target: TargetSelection;
  /** Already validated: the review never resolves requirement URLs itself. */
  requirements: readonly RequirementSource[];
  task: string | null;
  excludePaths?: readonly string[];
  onlyPaths?: readonly string[];
  withTests?: boolean;
  /** Dirty before the task began and untouched since: named in an omission; the diff from `baseTree` already leaves them out. */
  preexisting?: readonly string[];
  /** The iteration's baseline tree: the working target is measured from it instead of HEAD. */
  baseTree?: string | null;
  /** Stop after measuring the input: nothing is written. */
  dryRun?: boolean;
}
