import { openWorkspace } from '#modules/config/workspace';
import { resolvePolicyFor } from '#modules/policy/resolve-for';
import type { ProjectConfig } from '#types/modules/config';
import type { ResolvedRule, StagePayload } from '#types/modules/policy';
import type { Activity } from '#types/primitives';
import type { Runtime } from '#types/composition';

const AUTHORITY_ORDER = ['team', 'observed', 'inherited'] as const;

/** The review's rules carry the evidence bar of the check: what the reviewer must be able to point at before it reports the rule (an `Assessed from the changed …` line before any change exists would mislead plan and task). */
const renderRule = (rule: ResolvedRule, activity: Activity): string => `${rule.qualifiedId}: ${rule.instruction}${activity === 'review' ? `\nEvidence: ${rule.check.explanation}` : ''}`;

/** One `Rules (<authority>):` header per authority present, in precedence order; a header is flagged so it never counts as a rule. */
function renderRuleGroups(rules: readonly ResolvedRule[], activity: Activity): { text: string; header: boolean; rule?: ResolvedRule }[] {
  return AUTHORITY_ORDER.flatMap((authority) => {
    const group = rules.filter((rule) => rule.authority === authority);
    return group.length === 0 ? [] : [{ text: `Rules (${authority}):`, header: true }, ...group.map((rule) => ({ text: renderRule(rule, activity), header: false, rule }))];
  });
}

/** The projection of `resolvePolicy` one stage of a route delivers: the rules the activity carries (03-P1 … 03-P3). */
export async function policyStage(input: {
  runtime: Runtime;
  project: ProjectConfig;
  activity: Activity;
  /** The task route without a plan also delivers the plan rules: no plan stage applied the design rules before the work. */
  alsoActivity?: Activity;
  paths: readonly string[];
  stage: 'before-work';
}): Promise<StagePayload> {
  const workspace = await openWorkspace(input.runtime);
  const policy = await resolvePolicyFor({ workspace, project: input.project, activity: input.activity, ...(input.alsoActivity === undefined ? {} : { alsoActivity: input.alsoActivity }), paths: input.paths });
  const carried = policy.rules;
  const lines = renderRuleGroups(carried, input.activity);
  const text = lines.map((line) => line.text).join('\n');
  const bytes = Buffer.byteLength(text);
  return { stage: input.stage, text, bytes, entry: { stage: input.stage, packs: policy.packs.map((pack) => pack.reference), rules: carried.length, bytes, activity: input.activity, problems: policy.diagnostics.filter((diagnostic) => diagnostic.severity === 'error').map((diagnostic) => `project "${input.project.id}" policy: ${diagnostic.code}: ${diagnostic.message}`), ids: lines.flatMap((line) => (line.rule === undefined ? [] : [line.rule.qualifiedId])) } };
}
