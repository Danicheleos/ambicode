import { didNotStart } from '#modules/checks/run/check-command';
import { SECTION_NUMBERS } from './report.ts';
import type { ReviewResult } from '#types/modules/review';

/**
 * Two rules. A reviewer that produced no validated answer is an `error`; otherwise any gap makes the result `partial`.
 * A missing check is a gap, not a pass: the model chose not to run one, or forgot, and either way nothing was verified by execution.
 */
export function applyStatus(result: ReviewResult, reviewerOk: boolean): void {
  if (!reviewerOk) {
    result.status = 'error';
    result.statusReason =
      result.reviewer?.detail ?? 'The independent reviewer did not produce a validated result, so no finding list was produced. This is not a clean review.';
    return;
  }

  const policyGaps = result.omissions.filter((omission) => /^project ".*" policy: /.test(omission.text)).length;
  const narrowed = result.omissions.some((omission) => omission.text.startsWith('This review was narrowed on request'));
  // validateFindings names each changed file with no files row `not assessed: <path>`.
  const unassessed = result.omissions.filter((omission) => omission.text.startsWith('not assessed: ')).length;
  // The newest green run per check decides: an earlier failure the model then fixed is not a gap.
  const latestGreen = new Map(result.checks.filter((check) => check.phase === 'green').map((check) => [check.key, check]));
  const unstarted = [...latestGreen.values()].filter((check) => didNotStart(check.exit));
  const failing = [...latestGreen.values()].filter((check) => check.exit !== 0 && !didNotStart(check.exit));
  const gaps = [
    ...(policyGaps > 0 ? [`${policyGaps} applicable policy diagnostic(s) could not be resolved`] : []),
    ...(narrowed ? [`--only left part of the change unexamined (see section ${SECTION_NUMBERS.omissions})`] : []),
    ...(unassessed > 0 ? [`${unassessed} changed file(s) the reviewer did not assess (see section ${SECTION_NUMBERS.omissions})`] : []),
    ...(result.checks.length === 0 ? ['no check recorded, so nothing was verified by execution'] : []),
    ...((result.reviewer?.rejections.length ?? 0) > 0 ? [`${result.reviewer!.rejections.length} item(s) of the reviewer's answer dropped as malformed or unverifiable (see section ${SECTION_NUMBERS.omissions})`] : []),
    ...(failing.length > 0 ? [`${failing.length} check(s) failed (non-zero exit on the latest run)`] : []),
    ...(unstarted.length > 0 ? [`${unstarted.length} check(s) did not start (the shell could not run the command), so nothing was verified`] : []),
  ];
  result.status = gaps.length === 0 ? 'complete' : 'partial';
  result.statusReason = gaps.length === 0 ? null : `The review ran, with gaps: ${gaps.join('; ')}.`;
}
