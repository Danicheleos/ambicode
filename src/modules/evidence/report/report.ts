import { newestReviews } from '#modules/review/answer/captured';
import { mrRequirements } from '#modules/requirements/capture/has-requirement';
import { didNotStart, outputPointer, proves } from '#modules/checks/run/check-command';
import type { LedgerEntry } from '#types/modules/evidence';

const squash = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** The gaps a message does not state, compared on words only so markup and punctuation around a generated line do not count. */
export const unstated = (gaps: readonly string[], message: string): string[] => {
  const stated = squash(message);
  return gaps.filter((gap) => !stated.includes(squash(gap)));
};

/** The gaps an implementer's final message states: each `Gaps:` line (and the bullets under a bare one), `none` meaning no gap. */
export function gapLinesOf(message: string): string[] {
  const lines = message.split('\n');
  const gaps: string[] = [];
  lines.forEach((line, at) => {
    const head = /^\s*Gaps:[ \t]*(.*)$/i.exec(line);
    if (head === null) return;
    const inline = head[1]!.trim();
    if (/^none\.?$/i.test(inline)) return;
    if (inline !== '') gaps.push(inline);
    for (const next of lines.slice(at + 1)) {
      const bullet = /^\s*[-*]\s+(.+)$/.exec(next);
      if (bullet === null && next.trim() === '') continue;
      if (bullet === null) break;
      gaps.push(bullet[1]!.trim());
    }
  });
  return gaps;
}

const shown = (value: unknown): string => String(value ?? '');
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`;
// Route step ids are not words a reader knows; an id outside this table is left unnamed rather than leaked.
const STEP_WORDS: Record<string, string> = { tests: 'the tests', change: 'the change', fix: 'the fix', format: 'formatting', 'scope-checks': 'the end checks' };
const during = (step: unknown): string => (typeof step === 'string' && STEP_WORDS[step] !== undefined ? ` during ${STEP_WORDS[step]}` : '');
const omissionsOf = (entry: LedgerEntry): number => (typeof entry.omissions === 'number' ? entry.omissions : list(entry.omissions).length);

/** How a recorded review ended, from its status: a failed one has no result, a partial one has omissions. */
export const reviewState = (entry: LedgerEntry): { failed: boolean; partial: boolean } => ({
  failed: entry.status === 'error',
  partial: typeof entry.status === 'string' && entry.status !== 'complete' && entry.status !== 'error',
});

function limitGap(entry: LedgerEntry): string {
  const where = during(entry.step);
  const phase = String(entry.which).replace(/-unproven$/, '');
  if (entry.which === 'read-bytes') return `Read ${shown(entry.bytes)} bytes during the route, past the ${shown(entry.cap)} byte budget`;
  if (entry.which === 'tests-marker') return `The tests marker is ${shown(entry.count)} bytes, past the ${shown(entry.cap)} the guard reads: edits to the recorded tests are not denied`;
  if (entry.which === 'note-not-saved') return `The final message was not saved as the result note: ${shown(entry.message)}`;
  if (entry.which === 'hook-error') return `The ${shown(entry.event)} hook failed: ${shown(entry.message)}`;
  if (entry.which === 'check') {
    if (typeof entry.key !== 'string') return `Checks kept failing${where}: stopped after ${entry.count} attempts`;
    const files = list(entry.files).map(String);
    return `${entry.key} not run${where}: ${shown(entry.count)} ${shown(entry.phase)} checks had already run in the step (${files.length === 0 ? 'whole project' : files.join(', ')})`;
  }
  if (entry.which === 'repeat') return `A step was repeated ${entry.count} times and stopped there`;
  if (entry.which === 'missing-produces') return `The required result was not produced${where} after ${entry.count} tries`;
  if (phase !== entry.which) {
    const key = typeof entry.key === 'string' ? entry.key : null;
    if (key === null) return `A passing check was not proven${where}`;
    if (entry.cause === 'not-run') return `${key} could not run${where}`;
    if (entry.cause === 'skipped') return `${key} not run${where}: it covers the whole project and ${shown(entry.detail)}`;
    if (entry.cause === 'zero-exit') return `${key} passed${where}: the new tests do not fail before the change`;
    return `${key} failed${where} and no later run passed on these files`;
  }
  return `Stopped${where}: ${shown(entry.which).replace(/-/g, ' ')} (${entry.count})`;
}

type CriticDefect = { kind: string; where: string; evidence: string };
const criticLine = (defect: CriticDefect): string => `plan critic: ${defect.kind} ${defect.where}: ${defect.evidence}`;

/** Said of a critic's lines when the draft was revised after them (its send-back or a human Revise): the critic runs on the first draft only, so the revision was never read. */
const CRITIC_NOT_RECHECKED = 'revision not re-checked';

/** The first `revise` to draft of the worker's route after its entry in chain order, the sign that the revised draft was not re-checked. */
export const criticRevise = (entries: readonly LedgerEntry[], worker: LedgerEntry | undefined): LedgerEntry | undefined =>
  worker === undefined ? undefined : entries.slice(entries.indexOf(worker) + 1).find((entry) => entry.kind === 'revise' && entry['from'] === 'draft' && entry['route'] === worker['route']);

export const criticNotRechecked = (entries: readonly LedgerEntry[], worker: LedgerEntry | undefined): boolean => criticRevise(entries, worker) !== undefined;

/** The Not verified lines of a plan-critic worker entry: one per defect and per claim it did not check, or the one saying it gave no valid answer; `notRechecked` prefixes them with `CRITIC_NOT_RECHECKED`, and a critic with nothing to list gets that one line alone. */
export function criticGaps(worker: LedgerEntry | undefined, notRechecked = false): string[] {
  const mark = (line: string): string => (notRechecked ? `${CRITIC_NOT_RECHECKED}: ${line}` : line);
  const summary = worker?.summary as { defects?: CriticDefect[]; claims?: { n: number; verdict: string; evidence: string; where?: string }[]; unknownNs?: string[]; reason?: string; iterations?: number } | undefined;
  if (worker === undefined || summary === undefined) return [];
  const noIteration = summary.iterations === 0 ? ['no iteration in the plan'] : [];
  if (summary.defects === undefined) return [mark(`plan critic: no valid answer: ${shown(summary.reason)}`), ...noIteration];
  const unchecked = (summary.claims ?? []).filter((claim) => claim.verdict === 'not-checked');
  const lines = [...summary.defects.map(criticLine), ...unchecked.map((claim) => `plan critic: claim not checked ${claim.where ?? `#${claim.n}`}: ${claim.evidence}`), ...[...new Set(summary.unknownNs ?? [])].map((n) => `plan critic: critic row #${shown(n)} names no listed claim`)];
  return [...noIteration, ...(notRechecked && lines.length === 0 ? [`plan critic: ${CRITIC_NOT_RECHECKED}`] : lines.map(mark))];
}

/**
 * The limit entries that still stand; stop-block is the Stop hook's own bookkeeping, not something left unverified.
 * A failed run on [service, test] then a pass on [service, repository, test] is no gap; a pass on other files or another key is.
 * A failed run on no files is the whole project: only a later pass on no files proves it.
 */
function standingLimits(entries: readonly LedgerEntry[], current: (entry: LedgerEntry) => boolean): LedgerEntry[] {
  const proven = (limit: LedgerEntry): boolean => {
    const phase = limit.which === 'check' ? String(limit.phase) : String(limit.which).replace(/-unproven$/, '');
    if (phase === String(limit.which) || typeof limit.key !== 'string') return false;
    const failed = list(limit.files);
    for (const later of entries.slice(entries.indexOf(limit) + 1)) {
      if (later.kind !== 'check' || !current(later) || later.phase !== phase || later.key !== limit.key || !proves(phase, Number(later.exit))) continue;
      const covered = list(later.files);
      if (covered.length === 0 || (failed.length > 0 && failed.every((file) => covered.includes(file)))) return true;
    }
    return false;
  };
  return entries.filter((limit) => limit.kind === 'limit' && current(limit) && limit.which !== 'stop-block' && !proven(limit));
}

/**
 * What the ledger says was not verified, one plain line each, from the ledger alone. `current` drops entries a later
 * revise superseded. A delivery or an exit code is no test result, so only recorded gaps are listed.
 */
export function gapsOf(entries: readonly LedgerEntry[], current: (entry: LedgerEntry) => boolean = () => true): string[] {
  const of = (...kinds: string[]): LedgerEntry[] => entries.filter((entry) => kinds.includes(entry.kind) && current(entry));
  const gaps: string[] = [];
  const standing = standingLimits(entries, current);

  // A failure the run's own limit line stands for is told there, with the pointer; a failing run with no such line (a ledger without its limit) is told here.
  const runs = new Map<string, LedgerEntry>();
  for (const entry of entries.filter((item) => item.kind === 'check')) runs.set(`${String(entry.key)} ${String(entry.phase)}`, entry);
  const ownedBy = (last: LedgerEntry): boolean => entries.slice(entries.indexOf(last) + 1).some((limit) => limit.which === `${String(last.phase)}-unproven` && limit.key === last.key && standing.includes(limit));
  for (const last of runs.values()) if (!proves(String(last.phase), Number(last.exit)) && current(last) && !ownedBy(last)) gaps.push(`${String(last.key)}: last run: ${outputPointer(last)}`);

  // A pending entry and its recorded one share an id; the pending one would report a reviewer that never ran after it had.
  for (const entry of newestReviews(entries).values()) {
    if (!current(entry)) continue;
    const ran = entry.reviewerRan !== false;
    const omitted = omissionsOf(entry);
    const state = reviewState(entry);
    if (ran && state.failed) gaps.push('The independent review failed: the reviewer\'s answer could not be verified, so its result is not counted');
    else if (!ran) gaps.push('The independent review did not run');
    else if (state.partial) gaps.push(`The independent review was partial${omitted > 0 ? `: ${plural(omitted, 'omission')}` : ''}`);
  }

  // The review runs once: a fix delivered after the newest review that ran is never reviewed.
  const reviewedAt = entries.findLastIndex((entry) => entry.kind === 'review' && entry.reviewerRan !== false && current(entry));
  if (reviewedAt !== -1 && entries.findLastIndex((entry) => entry.kind === 'step' && entry.step === 'fix' && entry.status === 'delivered' && current(entry)) > reviewedAt) gaps.push('fix not re-reviewed');

  for (const entry of of('acceptance', 'declined', 'default-taken')) {
    // A declined check question names its key and files, read from the print.
    const asked = entry.gate === 'check-only-unauthorized' ? (entries.find((print) => print.id === entry.instance)?.['values'] as { key?: unknown; files?: unknown } | undefined) : undefined;
    const key = list(asked?.key).length > 0 ? list(asked?.key) : entry.gate === 'check-only-unauthorized' && entry.key !== undefined ? [entry.key] : [];
    // A flag decline with no print knows its key but not its files.
    const named = key.length === 0 ? '' : ` for ${key.map(String).join(', ')}${asked === undefined ? '' : ` on ${list(asked.files).length === 0 ? 'the whole project' : list(asked.files).map(String).join(', ')}`}`;
    const first = gaps.length;
    // An interactive decline is recorded as the hook's acceptance, with no declined entry beside it.
    if (entry.kind === 'declined' || (entry.kind === 'acceptance' && entry.gate === 'check-only-unauthorized' && entry.answer === 'decline')) gaps.push(`${shown(entry.gate)}: declined "${shown(entry.answer)}"${entry.reason === undefined ? '' : ` (${shown(entry.reason)})`}${named}`);
    if (entry.kind === 'default-taken') gaps.push(`${shown(entry.gate)}: default taken, "${shown(entry.answer)}" (${shown(entry.via)})${named}`);
    if (entry.gate === 'plan-unaccepted' && entry.answer === 'run on the draft' && entry.kind !== 'declined') gaps.push('plan run without being accepted');
    // A preset answer (`--answer`) is an acceptance via prompt carrying its preanswer id; no human answered at the print. One line per answer: a line the answer already has says it was preset.
    if (entry.kind === 'acceptance' && entry.via === 'prompt' && entry.preanswer !== undefined) {
      if (gaps.length === first) gaps.push(`${shown(entry.gate)}: answered "${shown(entry.answer)}" by a preset answer from the start args, not by a human at the question`);
      else for (let at = first; at < gaps.length; at += 1) gaps[at] += ' (preset answer from the start args)';
    }
  }
  // Not `current`: the critic runs once, so a revise to draft (its send-back or the human's) always follows it and would hide the one worker there is.
  const critic = entries.findLast((entry) => entry.kind === 'worker' && entry.worker === 'plan-critic');
  gaps.push(...criticGaps(critic, criticNotRechecked(entries, critic)));
  // The newest check stands: a re-run of the verdict after a revise replaces the one before it.
  const removal = (of('worker').findLast((worker) => worker.worker === 'test-removal')?.summary ?? {}) as { testsRemoved?: { path: string; count: number }[]; reason?: string; filesChanged?: number; filesUnknown?: string };
  // The fold's plan.tests: a plan was followed and the baseline counted no test key, so the tests step was skipped. A baseline with no `tests` count (an older ledger) claims nothing.
  if (typeof of('step').findLast((step) => step.step === 'start' && step.status === 'completed')?.planPath === 'string' && of('baseline').at(-1)?.tests === 0) gaps.push('the tests step was skipped: no test key can run (none is marked `tests: true`, or the policy refuses it)');
  if (removal.filesChanged === 0) gaps.push('no file changed');
  if (removal.filesUnknown !== undefined) gaps.push(`files changed: unknown (${removal.filesUnknown})`);
  if (removal.reason !== undefined) gaps.push(`test cases removed: not checked (${removal.reason.split('\n')[0]})`);
  for (const removed of removal.testsRemoved ?? []) gaps.push(`test cases removed and not re-added: ${removed.path} (${removed.count})`);
  // Each round's Gaps lines ride on its saved Changed note, so the last round's reach the report though the model that wrote them is gone.
  for (const entry of of('note').filter((note) => note['note'] === 'changed')) gaps.push(...list(entry['gaps']).map(String));
  // The newest format entry of a key stands: a later run after a fix round replaces the one before it.
  const formats = new Map<string, LedgerEntry>();
  for (const entry of of('format')) formats.set(String(entry.key), entry);
  for (const entry of formats.values()) if (entry.outcome !== 'formatted' && entry.outcome !== 'unconfigured') gaps.push(entry.outcome === 'failed'
    // A formatter that exits non-zero may already have written files: only the run is known to have failed, not the files' state.
    ? `format run of ${shown(entry.key)} failed${typeof entry.output === 'string' ? `: ${typeof entry.detail === 'string' ? `${entry.detail}; ${String(entry.bytes)} bytes of output in ${entry.output}` : outputPointer(entry)}; files may have been written` : typeof entry.detail === 'string' ? `: ${entry.detail}` : ''}`
    : `not formatted: ${shown(entry.key)} (${shown(entry.outcome)})${typeof entry.output === 'string' ? `: ${outputPointer(entry)}` : typeof entry.detail === 'string' ? `: ${entry.detail}` : ''}`);

  for (const entry of standing) {
    // The run an unproven-phase limit stands for, so its one line carries the pointer to the output.
    const run = String(entry.which).endsWith('-unproven') ? entries.slice(0, entries.indexOf(entry)).findLast((earlier) => earlier.kind === 'check' && earlier.key === entry.key && `${String(earlier.phase)}-unproven` === entry.which) : undefined;
    gaps.push(`${limitGap(entry)}${run === undefined ? '' : ` (last run: ${outputPointer(run)})`}`);
  }
  for (const entry of of('step').filter((step) => step.step === 'mr-fetch' && typeof step.commitsError === 'string')) gaps.push(`merge request commits not fetched: ${String(entry.commitsError)}`);
  for (const entry of of('step').filter((step) => step.step === 'mr-fetch' && typeof step.discussionsError === 'string')) gaps.push(`existing merge request discussions not fetched: ${String(entry.discussionsError)}`);
  for (const entry of of('step').filter((step) => step.recorded === true)) gaps.push(`${shown(entry.step)}: ${String(entry.message ?? '')}`);
  for (const entry of of('policy').filter((policy) => policy.stage === 'drafts' && Number(policy.errors) > 0)) gaps.push(`rules drafts: ${entry.errors} check errors`);
  const mrNamed = new Set(mrRequirements(entries));
  for (const entry of of('envelope')) for (const missing of list(entry.missingAsked)) gaps.push(mrNamed.has(String(missing)) ? `requirement ${shown(missing)} named by the MR was not fetched: no Jira or Confluence result was captured for it` : `Requirement not captured: ${shown(missing)}`);
  for (const entry of of('route')) if ((entry.args as { noReview?: boolean } | undefined)?.noReview === true) gaps.push('review skipped (--no-review)');
  // A headless task starts no reviewer (the `review.unasked` predicate in fold.ts); `--no-review` already has its own line.
  else if (entry.skill === 'task' && entry.mode === 'headless') gaps.push('The independent review was not run: the run was headless');
  for (const entry of of('route')) if (entry.mode === 'headless' && entry.channel === 'cli') gaps.push(`Route ${entry.id}: headless set by an untrusted start (channel cli)`);
  // A route that stopped short is a gap in itself; done, iterations-complete and interrupted (superseded by a new start) are not.
  for (const entry of of('exit').filter((exit) => !['done', 'iterations-complete', 'interrupted'].includes(String(exit.reason)))) gaps.push(`The route ended ${shown(entry.reason)}${typeof entry.detail === 'string' && entry.detail !== '' ? `: ${shown(entry.detail)}` : ''}`);
  for (const entry of of('exit')) for (const gate of list(entry.unanswered)) gaps.push(`${shown(gate)}: unanswered when the route ended (${shown(entry.reason)})`);
  return [...new Set(gaps)];
}

/** The bullets of one implementer message, as written: the files under `Changed:` (or a test-writer's `Tests:`) and the `### Cross Boundary` lines. */
function roundLines(message: string): { changed: string[]; cross: string[] } {
  const found: { changed: string[]; cross: string[] } = { changed: [], cross: [] };
  let under: 'changed' | 'cross' | null = null;
  for (const line of message.split('\n')) {
    const bullet = /^\s*[-*]\s+(.+)$/.exec(line);
    if (bullet !== null) {
      if (under !== null) found[under].push(bullet[1]!.trim());
    } else if (/^\s*(Changed|Tests):/i.test(line)) under = 'changed';
    else if (/^\s*#{1,6}\s*Cross Boundary/i.test(line)) under = 'cross';
    else if (line.trim() !== '') under = null;
  }
  return found;
}

/** Whether the text stands in the line as a path of its own: not the tail or the head of a longer one. */
const namedIn = (line: string, text: string): boolean => {
  for (let at = line.indexOf(text); at !== -1; at = line.indexOf(text, at + 1)) {
    if (!/[\w./-]/.test(line.charAt(at - 1)) && !/^([\w/-]|\.[\w/-])/.test(line.slice(at + text.length))) return true;
  }
  return false;
};

/** Whether a bullet is about a path: it names the path, or its bare file name beside a touched sibling of the same directory ("a/x.json and y.json"). */
const namesPath = (written: string, file: string, touched: readonly string[]): boolean => {
  // A bullet may write `./src/a.ts` or `src\a.ts` for the touched `src/a.ts`.
  const line = written.replaceAll('\\', '/').replace(/(^|[^\w.])\.\//g, '$1');
  const dir = file.slice(0, file.lastIndexOf('/') + 1);
  // The bare name counts only as an item of a list with a path ("a/x.json and y.json", "y.json and a/x.json"); "calls y.json" only mentions it.
  const bare = file.slice(dir.length).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const item = '[\\w-]+[./][\\w./-]+';
  const joint = '\\s*(?:,|&|\\band|\\bor)\\s+';
  const listed = new RegExp(`${item}${joint}${bare}(?![\\w/-]|\\.[\\w/-])|(?<![\\w./-])${bare}${joint}${item}`).test(line);
  return namedIn(line, file) || (listed && touched.some((other) => other !== file && other.startsWith(dir) && !other.slice(dir.length).includes('/') && namedIn(line, other)));
};

/**
 * The task report, from the ledger and the Changed notes the implementers' stops saved: **Done** has one entry per path the verdict
 * recorded as touched, with the lines the implementer wrote for it (a path with none is listed bare), then the Cross Boundary lines as
 * written, then Checks, Review and Not verified. `read` returns a note's text from its repository path.
 */
export async function taskReportOf(scope: readonly [readonly LedgerEntry[], (entry: LedgerEntry) => boolean], options: { checks: boolean }, read: (file: string) => Promise<string | null>): Promise<string> {
  const [entries, current] = scope;
  const rounds = await Promise.all(entries.filter((entry) => entry.kind === 'note' && entry['note'] === 'changed' && current(entry)).map(async (entry) => roundLines(await read(String(entry['path'])) ?? '')));
  const written = [...new Set(rounds.flatMap((round) => round.changed))];
  const summary = entries.findLast((entry) => entry.kind === 'worker' && entry.worker === 'test-removal' && current(entry))?.summary as { touched?: unknown; filesChanged?: number; filesUnknown?: unknown } | undefined;
  const touched = Array.isArray(summary?.touched) ? summary.touched.map(String) : null;
  let done: string[];
  // `files changed: unknown` is a gap only when the verdict recorded a reason; with no verdict the line says so itself.
  const unknown = typeof summary?.filesUnknown === 'string' ? 'Files changed: unknown (see Not verified).' : 'Files changed: unknown (the route ended before the verdict).';
  if (touched === null) done = written.length === 0 ? [unknown] : written.map((line) => `- ${line}`);
  else if (touched.length === 0) done = ['No file changed.', ...written.map((line) => `- ${line}`)];
  else {
    const own = touched.flatMap((file) => { const lines = written.filter((line) => namesPath(line, file, touched)); return lines.length === 0 ? [`- ${file}`] : lines.map((line) => `- ${line}`); });
    done = [...new Set([...own, ...written.filter((line) => !touched.some((file) => namesPath(line, file, touched))).map((line) => `- ${line}`)])];
  }
  const cross = [...new Set(rounds.flatMap((round) => round.cross))];
  return ['# Task report', '**Done**', ...done, ...(cross.length === 0 ? [] : ['### Cross Boundary', ...cross.map((line) => `- ${line}`)]), factsOf(entries, current, options)].filter((part) => part !== '').join('\n');
}

/** Each key's last result by outcome, and a formatter that was never configured, said once. */
export function checkFacts(entries: readonly LedgerEntry[], current: (entry: LedgerEntry) => boolean = () => true): string[] {
  const runs = new Map<string, LedgerEntry>();
  for (const entry of entries.filter((item) => item.kind === 'check')) runs.set(`${String(entry.key)} ${entry.phase === 'red' ? 'red' : 'green'}`, entry);
  const standing = standingLimits(entries, current);
  // A pass on some files is no pass of a key whose failure on others still stands: the files it did not cover are named.
  const passed = (last: LedgerEntry): string => {
    const open = standing.filter((limit) => limit.key === last.key && String(limit.which === 'check' ? limit.phase : limit.which).startsWith('green'));
    const failed = open.flatMap((limit) => list(limit.files).map(String));
    const covered = list(last.files).map(String);
    const missed = open.some((limit) => list(limit.files).length === 0) ? 'the whole project' : failed.filter((file) => !covered.includes(file)).join(', ');
    return open.length === 0 || missed === '' ? 'passed' : `passed on ${covered.length === 0 ? 'the whole project' : covered.join(', ')}, not on ${missed}`;
  };
  const lines = [...runs.values()].map((last) => {
    const unstarted = didNotStart(Number(last.exit)) ? `did not start (exit ${last.exit})` : null;
    return last.phase === 'red'
      ? `${String(last.key)} red: ${last.exit === 0 ? 'passed before the change' : unstarted ?? `exit ${last.exit}`}`
      : `${String(last.key)}: ${last.exit === 0 ? passed(last) : unstarted ?? `failed exit ${last.exit}`}`;
  });
  if (entries.some((entry) => entry.kind === 'format' && entry.outcome === 'unconfigured')) lines.push('no formatter configured');
  return lines;
}

/** How the review ended: the first round's findings and what the ledger shows of the re-review (a fix delivered after the newest review reads as one not run); never a count of what was fixed. */
export function reviewFact(entries: readonly LedgerEntry[]): string | null {
  const recorded = [...newestReviews(entries).values()].filter((entry) => entry.stage === 'recorded' || entry.reviewerRan === true);
  const count = (n: number): string => `${n} finding${n === 1 ? '' : 's'}`;
  // A review skipped by `--no-review` is listed by gapsOf, and a Review line alone would restate it.
  if (recorded.length === 0) return null;
  const first = Number(recorded[0]!.findings ?? 0);
  const last = recorded.at(-1)!;
  const left = Number(last.findings ?? 0);
  const state = reviewState(last);
  const open = left === 0 ? 'no findings' : `${left} open`;
  const omitted = omissionsOf(last);
  // A failed review returned no result, so its 0 findings say nothing; a partial one is only as clean as what it covered.
  const partial = `partial: ${open}${omitted > 0 ? `, ${plural(omitted, 'omission')}` : ''}`;
  if (recorded.length === 1 && first === 0) return state.failed ? 'review failed' : state.partial ? `no findings, review partial${omitted > 0 ? `: ${plural(omitted, 'omission')}` : ''}` : 'no findings';
  const firstText = reviewState(recorded[0]!).failed ? 'review failed' : count(first);
  // Findings below the fix threshold are listed by factsOf as not fixed; with no fix round there is no re-review to call not run.
  // A fix sent by a red end check is not a review round: only a revise that carried findings opens one.
  const fixed = entries.some((entry) => entry.kind === 'revise' && (entry['args'] as Record<string, unknown> | undefined)?.['Findings'] !== undefined);
  if (recorded.length === 1 && !fixed) return `${firstText}, none sent to fix`;
  const outcome = recorded.length === 1 ? 'not run' : state.failed ? 'failed' : state.partial ? partial : left === 0 ? 'clean' : `${left} open`;
  return `${firstText}, re-review ${outcome}`;
}

/** The Checks, Review and Not verified sections the final message copies; a section with nothing to say is left out. */
export function factsOf(entries: readonly LedgerEntry[], current?: (entry: LedgerEntry) => boolean, options: { checks: boolean } = { checks: true }): string {
  const checks = checkFacts(entries, current);
  const review = reviewFact(entries);
  // gapsOf leaves an interrupt out (a later route supersedes it in summary.md); this route's own report is all that says it never finished.
  const cut = entries.findLast((entry) => entry.kind === 'exit' && entry.reason === 'interrupted');
  const gaps = [...gapsOf(entries, current), ...(cut === undefined ? [] : [`route ended without finish: interrupted${typeof cut.detail === 'string' ? ` (${cut.detail})` : ''}`])];
  const section = (title: string, lines: readonly string[]): string[] => (lines.length === 0 ? [] : [title, ...lines.map((line) => `- ${line}`)]);
  return [
    // The formatter line is a Checks line too, so an empty list is not "no check ran": count the runs.
    ...section('Checks', options.checks && !entries.some((entry) => entry.kind === 'check') ? ['no check ran', ...checks] : checks),
    // The review step recorded the findings below the fix threshold (fixThreshold, default medium): the author's, not the fix step's.
    ...section('Review', [...(review === null ? [] : [review]), ...list(entries.findLast((entry) => entry.kind === 'step' && Array.isArray(entry.notFixed))?.notFixed).map((line) => `not fixed, for the author: ${shown(line)}`)]),
    ...section('Not verified', gaps),
  ].join('\n');
}
