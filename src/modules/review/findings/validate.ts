import { FindingCategory, ReviewedFile, ReviewerFinding, ReviewerRequirementPoint, type Finding, type FindingLocation, type ReviewResult, type ReviewerOutput } from '#types/modules/review';
import { addressableLines, lineAt } from '#platform/git/diff';
import type { DiffFile } from '#types/platform/git';

/**
 * Reviewer output is checked against the pinned diff; nothing is repaired or re-asked. Findings that are all dropped void the result; a malformed finding, files row or requirement row, a finding at an invalid location or with an
 * off-list category, or an unknown rule id, is dropped alone and reported.
 */

export interface ValidateOptions {
  output: ReviewerOutput;
  /** The files that entered the review: the only valid finding locations. */
  files: readonly DiffFile[];
  /** Paths of the changed files left out of the review (test files, exclusions): a files row naming one is told so. */
  excluded: readonly string[];
  /** Checkout text of the files a `new`-side finding names, read by the caller; a path absent here falls back to the diff line. */
  snapshotText: ReadonlyMap<string, string>;
  knownRuleIds: ReadonlySet<string>;
  knownRequirementIds: ReadonlySet<string>;
}

type ValidatedFindings =
  /** `dropped` names each unknown rule reference removed from a kept finding; the caller records them as omissions. */
  | { kind: 'ok'; findings: Finding[]; coverage: ReviewResult['requirementCoverage']; dropped: string[]; rejected: string[]; rejectedFindings: RejectedFinding[]; files: ReviewedFile[]; unassessed: string[] }
  /** `rejections` are persisted, because a refusal is evidence about the review. */
  | { kind: 'invalid'; reason: string; rejections: string[]; rejectedFindings: RejectedFinding[] };

/** A finding the validator dropped, kept whole for a manual check: the 1-based place in the answer, why, and the reviewer's row as given. */
interface RejectedFinding { index: number; reason: string; row: unknown }

export function validateFindings(options: ValidateOptions): ValidatedFindings {
  const rejectedFindings: RejectedFinding[] = [];
  const findings: Finding[] = [];
  const dropped: string[] = [];
  const rejected: string[] = [];

  // A requirement id is often a URL (https://x.atlassian.net/browse/ABC-101) and a reviewer cites its key: the key at the tail of a known id names it.
  const requirementId = (ref: string): string | undefined => (options.knownRequirementIds.has(ref) ? ref : [...options.knownRequirementIds].find((id) => ref !== '' && id.endsWith(`/${ref}`)));
  const idOfCandidate = new Map<number, string>();
  for (const [index, row] of options.output.findings.entries()) {
    const parsed = ReviewerFinding.safeParse(row);
    if (!parsed.success) {
      rejected.push(`finding ${index + 1}: ${issueText(parsed.error.issues)}; the finding was dropped.`);
      rejectedFindings.push({ index: index + 1, reason: issueText(parsed.error.issues), row });
      continue;
    }
    const candidate = parsed.data;
    const label = `finding ${index + 1} (${describe(candidate.location)})`;

    if (!FindingCategory.safeParse(candidate.category).success) {
      const reason = `category "${candidate.category}" is not one of ${FindingCategory.options.join(', ')}.`;
      rejected.push(`${label}: ${reason}`);
      rejectedFindings.push({ index: index + 1, reason, row });
      continue;
    }

    const located = resolveLocation(candidate.location, options.files);
    if (typeof located === 'string') {
      rejected.push(`${label}: ${located}`);
      rejectedFindings.push({ index: index + 1, reason: located, row });
      continue;
    }

    // Excerpt taken from the checkout and the diff, never from text the model supplied.
    const evidence = snippetFor(located, options.snapshotText);

    const supportingLocations: FindingLocation[] = [];
    for (const extra of candidate.supportingLocations) {
      const found = resolveLocation(extra, options.files);
      if (typeof found === 'string') dropped.push(`${label} also named ${describe(extra)}: ${found} The location was dropped`);
      else if (!sameSpot(found.location, located.location) && !supportingLocations.some((kept) => sameSpot(kept, found.location))) supportingLocations.push(found.location);
    }

    const ruleRefs: string[] = [];
    for (const ref of candidate.ruleRefs) {
      if (options.knownRuleIds.has(ref)) ruleRefs.push(ref);
      else dropped.push(`${label} cited rule "${ref}", which is not in this review's resolved policy; the reference was dropped`);
    }
    const requirementRefs: string[] = [];
    for (const ref of candidate.requirementRefs) {
      const known = requirementId(ref);
      if (known === undefined) dropped.push(`${label} cited requirement "${ref}", which is not in this review's requirements; the reference was dropped`);
      else if (!requirementRefs.includes(known)) requirementRefs.push(known);
    }

    idOfCandidate.set(index + 1, `f${findings.length + 1}`);
    findings.push({
      id: `f${findings.length + 1}`,
      risk: candidate.risk,
      confidence: candidate.confidence,
      category: candidate.category,
      scope: located.scope,
      location: located.location,
      supportingLocations,
      evidence,
      problem: candidate.problem,
      impact: candidate.impact,
      confidenceReason: candidate.confidenceReason,
      suggestedComment: candidate.suggestedComment,
      ruleRefs,
      requirementRefs,
    });
  }

  if (findings.length === 0 && options.output.findings.length > 0) {
    return {
      kind: 'invalid',
      reason:
        'The reviewer returned output that could not be verified against the pinned change, so this review produced no validated findings. It is not a review that found nothing.',
      rejections: rejected,
      rejectedFindings,
    };
  }

  const coverage: ReviewResult['requirementCoverage'] = [];
  for (const [index, row] of options.output.requirementCoverage.entries()) {
    const parsedPoint = ReviewerRequirementPoint.safeParse(row);
    if (!parsedPoint.success) { rejected.push(`requirement row ${index + 1}: ${issueText(parsedPoint.error.issues)}; the row was dropped.`); continue; }
    const point = parsedPoint.data;
    const ref = requirementId(point.ref);
    if (ref === undefined) { dropped.push(`requirement point "${point.point}" cited requirement "${point.ref}", which is not in this review's requirements; the point was dropped`); continue; }
    coverage.push({ ref, point: point.point, status: point.status, note: point.note, finding: point.finding == null ? null : idOfCandidate.get(point.finding) ?? null });
  }

  // The rows are the reviewer's account; code only checks the path, so a changed file with no row is named as not assessed.
  const files: ReviewedFile[] = [];
  for (const [index, row] of options.output.files.entries()) {
    const parsed = ReviewedFile.safeParse(row);
    if (!parsed.success) { rejected.push(`files row ${index + 1}: ${issueText(parsed.error.issues)}; the row was dropped.`); continue; }
    const changed = options.files.find((candidate) => candidate.newPath === parsed.data.path || candidate.oldPath === parsed.data.path);
    if (changed === undefined) { rejected.push(`files row ${index + 1}: "${parsed.data.path}" is ${options.excluded.includes(parsed.data.path) ? 'not under review (test file / excluded)' : 'not a changed file of this review'}; the row was dropped.`); continue; }
    if (files.some((kept) => kept.path === pathOf(changed))) { rejected.push(`files row ${index + 1}: "${parsed.data.path}" already has a row; the row was dropped.`); continue; }
    files.push({ ...parsed.data, path: pathOf(changed) });
  }
  const unassessed = options.files.filter((changed) => !files.some((row) => row.path === pathOf(changed))).map((changed) => `not assessed: ${pathOf(changed)}`);

  return { kind: 'ok', findings, coverage, dropped, rejected, rejectedFindings, files, unassessed };
}

const pathOf = (file: DiffFile): string => file.newPath ?? file.oldPath ?? '';

/** Each schema issue as `field: message`; an unknown key is named by the key. */
const issueText = (issues: readonly { path: readonly PropertyKey[]; message: string; keys?: readonly string[] }[]): string =>
  issues.map((issue) => `${[...issue.path.map(String), ...(issue.keys ?? [])].join('.') || '(row)'}: ${issue.message}`).join('; ');

interface Located {
  file: DiffFile;
  scope: Finding['scope'];
  location: FindingLocation;
}

/**
 * Paths are taken from the bundle, not from the model, so a plausible-looking
 * near miss cannot become a comment position.
 */
function resolveLocation(
  location: ReviewerFinding['location'],
  files: readonly DiffFile[],
): Located | string {
  const named = location.side === 'new' ? location.newPath : location.oldPath;
  if (named === null || named.trim() === '') {
    return `no ${location.side}Path was given for a finding on the ${location.side} side.`;
  }

  const file = files.find((candidate) =>
    location.side === 'new' ? candidate.newPath === named : candidate.oldPath === named,
  );
  if (file === undefined) {
    return `"${named}" is not a changed file of this review; a finding must sit on a changed file.`;
  }
  const addressable = addressableLines(file, location.side);
  // A whole-file finding (no line) sits on the smallest addressable line of that side.
  const line = location.line ?? Math.min(...addressable);
  if (location.line === null && addressable.size === 0) {
    return `"${named}" has no line on the ${location.side} side in the reviewed change, so a whole-file location could not be placed.`;
  }
  if (!addressable.has(line)) {
    return `line ${line} is not present on the ${location.side} side of "${named}" in the reviewed change.`;
  }

  return {
    file,
    scope: location.line === null ? 'file' : 'line',
    location: {
      oldPath: file.oldPath,
      newPath: file.newPath,
      side: location.side,
      line,
    },
  };
}

const SNIPPET_RADIUS = 2;
const COMMENT_MARKER = ' <---';

/** Up to five lines around the location from the checkout, or the one line from the diff. */
function snippetFor(located: Located, snapshotText: ReadonlyMap<string, string>): string {
  const { file, location } = located;

  if (location.side === 'new' && file.newPath !== null) {
    const text = snapshotText.get(file.newPath);
    if (text !== undefined) {
      // A CR left before the marker renders as a line break inside <pre>.
      const lines = text.split(/\r?\n/);
      if (lines.at(-1) === '') lines.pop();
      const from = Math.max(0, location.line - 1 - SNIPPET_RADIUS);
      const to = Math.min(lines.length, location.line + SNIPPET_RADIUS);
      return lines
        .slice(from, to)
        .map((value, offset) => {
          const number = from + offset + 1;
          return `${number}: ${value}${number === location.line ? COMMENT_MARKER : ''}`;
        })
        .join('\n');
    }
  }

  // Deleted content, or a merge request, has no checkout text; the diff still holds the exact line.
  const line = lineAt(file, location.side, location.line);
  return line === null ? '' : `${location.line}: ${line.text}${COMMENT_MARKER}`;
}

const sameSpot = (a: FindingLocation, b: FindingLocation): boolean => a.side === b.side && a.line === b.line && a.oldPath === b.oldPath && a.newPath === b.newPath;

function describe(location: ReviewerFinding['location']): string {
  const named = location.side === 'new' ? location.newPath : location.oldPath;
  return `${named ?? '(no path)'}${location.line === null ? ' whole file' : `:${location.line}`} ${location.side}`;
}
