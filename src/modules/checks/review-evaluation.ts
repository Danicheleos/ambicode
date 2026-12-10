import { Risk } from '#types/primitives';
import type { Finding, ReviewResult } from '#types/modules/review';
import type { ReviewEntry } from '#types/modules/checks';

/** `notFixed`: the findings below the threshold, which the report lists for the author and the fix step never sees. */
type ReviewEvaluation = { next: 'revise-fix'; findings: string[]; notFixed: string[] } | { next: 'proceed'; notFixed: string[] };

/** The default threshold: critical, high and medium go to fix, low stays with the author. */
const DEFAULT_FIX_THRESHOLD: Risk = 'medium';

const findingLine = (finding: Finding): string => {
  const flat = (text: string): string => text.replace(/\s+/g, ' ');
  return `${finding.id} ${placeOf(finding)} — ${flat(finding.problem)} | suggested: ${flat(finding.suggestedComment)}`;
};

const placeOf = (finding: Finding): string => `${finding.location.newPath ?? finding.location.oldPath ?? '(no path)'}${finding.scope === 'file' ? ' whole file' : `:${finding.location.line}`}`;

/** Every finding at or above `threshold` goes back to `fix` (none reaching it proceeds); fix.md fixes a finding outside the brief that the change breaks or blocks (listed under `### Cross Boundary`) and leaves one it does not touch under Gaps, so no gate asks about them. */
export function evaluateReview(review: ReviewEntry, result: ReviewResult | null, threshold: Risk = DEFAULT_FIX_THRESHOLD): ReviewEvaluation {
  if (review['reviewerRan'] === false || result === null || result.findings.length === 0) return { next: 'proceed', notFixed: [] };
  const reaches = (finding: Finding): boolean => Risk.options.indexOf(finding.risk) <= Risk.options.indexOf(threshold);
  const notFixed = result.findings.filter((finding) => !reaches(finding)).map((finding) => `${finding.id} ${placeOf(finding)} — ${finding.problem.replace(/\s+/g, ' ')}`);
  const fix = result.findings.filter(reaches);
  return fix.length === 0 ? { next: 'proceed', notFixed } : { next: 'revise-fix', findings: fix.map(findingLine), notFixed };
}
