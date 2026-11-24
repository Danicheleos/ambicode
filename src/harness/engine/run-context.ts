import path from 'node:path';
import { refOf } from '#modules/evidence/ledger-chain';
import { renderSummary } from '#modules/evidence/report/summary';
import { taskReportOf } from '#modules/evidence/report/report';
import { saveNote, shown } from '#modules/evidence/notes';
import { contentHash } from '#util/hash';
import { buildChain, currentOf, foldRoute, matches, reportOf, windowOf } from './fold.ts';
import { instantiateGate, openPrints } from '../gates/gates.ts';
import type { GateDef } from '../definition/routes.ts';
import type { ArtifactRef, LedgerEntry, LockedLedger, TaskDir } from '#types/modules/evidence';
import type { Runtime } from '#types/composition';
import type { RouteDef, RouteRegistry, RouteView, StepDef } from '#types/harness';
import type { Chain, Run } from '../types/engine.ts';

export const chainOf = (run: Run): Chain => buildChain(run.entries, run.head);

/** The run's ledger tracks what it writes: the shared entry list and the run's written ids. */
export const append = (run: Run, entry: { kind: string; [field: string]: unknown }): Promise<LedgerEntry> => run.ledger.append(entry);

/** The one place summary.md is rendered; every writer of the ledger that changes what it shows calls it last. */
export async function writeSummary(runtime: Runtime, routes: RouteRegistry, dir: TaskDir, ledger: LockedLedger): Promise<void> {
  const read = await ledger.read();
  if (read.state !== 'ok') return;
  const summary = await renderSummary(dir.slug, read.entries, (file) => runtime.fs.readText(path.join(dir.repositoryRoot, file)).catch(() => null), currentOf(routes, read.entries));
  await runtime.fs.writeText(path.join(dir.root, 'summary.md'), summary);
}

/**
 * The task report, saved as report.md and its `report` note from the ledger and the Changed notes: the route's finish writes it, and a stop of an
 * implementer after the exit writes it again with that round (the renderer is the same, so an unchanged report is not saved twice). Returns its path,
 * or the reason when the ledger could not be read, so the caller can say the report is missing.
 */
export async function writeTaskReport(runtime: Runtime, routes: RouteRegistry, dir: TaskDir, ledger: LockedLedger, def: RouteDef, head: LedgerEntry): Promise<string | { unreadable: string } | null> {
  const read = await ledger.read();
  if (read.state !== 'ok') return read.state === 'unreadable' ? { unreadable: read.reason } : null;
  const checks = def.steps.some((step) => step.produces.some((produced) => produced.kind === 'check'));
  const body = await taskReportOf(reportOf(read.entries, buildChain(read.entries, head), def), { checks }, (file) => runtime.fs.readText(path.join(dir.repositoryRoot, file)).catch(() => null));
  const latest = read.entries.findLast((entry) => entry.kind === 'note' && entry['note'] === 'report' && entry['route'] === head.id);
  const saved = latest !== undefined && latest['contentHash'] === contentHash(`${body.trimEnd()}\n`) ? null : await saveNote({ runtime, session: String(head['session']), context: null, ledger }, { task: dir.slug, kind: 'report', body, route: head.id });
  await writeSummary(runtime, routes, dir, ledger);
  return shown(dir, String((saved?.entry ?? latest)?.['path']));
}

/**
 * Every route exit is written here: the exit entry, then the route's scratch files are removed and the task summary is rewritten.
 * A route that ends with a question open lists it on its exit as unanswered and records no default: nothing was asked
 * or done, and a default may be an acting option. The gates left unanswered are returned, and the reason when the ledger could not be read, which left no report or summary written.
 */
export async function closeRoute(runtime: Runtime, routes: RouteRegistry, dir: TaskDir, ledger: LockedLedger, exit: { route: string; reason: string; detail?: string; [field: string]: unknown }): Promise<{ unanswered: string[]; unreadable: string | null }> {
  const unanswered = await openPrints(ledger, exit.route);
  await ledger.append({ kind: 'exit', ...exit, ...(unanswered.length === 0 ? {} : { unanswered }) });
  await runtime.fs.remove(dir.steps);
  // Every end of a task route leaves its report, not only the finish step's: an interrupt or a stop has the most to say.
  const read = await ledger.read();
  const head = read.state === 'ok' ? read.entries.find((entry) => entry.kind === 'route' && entry.id === exit.route) : undefined;
  const def = head === undefined ? null : routes.route(String(head['skill']));
  if (head !== undefined && def?.skill === 'task') await writeTaskReport(runtime, routes, dir, ledger, def, head);
  else await writeSummary(runtime, routes, dir, ledger);
  return { unanswered, unreadable: read.state === 'unreadable' ? read.reason : null };
}

export function routeView(task: string, chain: Chain, position: string): RouteView {
  const head = chain.head;
  return {
    task,
    routeId: head.id,
    chainIds: [...chain.ids],
    skill: String(head['skill']),
    session: String(head['session']),
    mode: head['mode'] === 'headless' ? 'headless' : 'interactive',
    channel: head['channel'] as RouteView['channel'],
    trusted: head['trusted'] === true,
    position,
  };
}

export const viewFor = (run: Run, position: string): RouteView => routeView(run.task, chainOf(run), position);

/** A route's own gate, or a registry gate instantiated from the values its print recorded. */
export function gateFor(run: Run, gateId: string, print?: LedgerEntry | null): GateDef | null {
  const declared = run.def.steps.find((step) => step.gate?.id === gateId)?.gate;
  if (declared !== undefined && declared !== null) return declared;
  const registry = run.routes.gate(gateId);
  if (registry === null) return null;
  const values = (print?.['values'] ?? {}) as Record<string, string[]>;
  return instantiateGate(registry, { skill: String(run.head['skill']), values }, gateId);
}

export const latestPrint = (entries: readonly LedgerEntry[], gateId: string): LedgerEntry | null =>
  entries.findLast((entry) => entry.kind === 'gate' && entry['gate'] === gateId) ?? null;

/** The object a gate asks about: the latest matching entry in the window of the step that produces it (03-G10). */
export function objectOf(run: Run, step: StepDef): ArtifactRef | null {
  const object = step.gate?.object;
  if (object === null || object === undefined) return null;
  const producer = run.def.steps.slice(0, step.index).find((earlier) => earlier.produces.some((produced) => produced.kind === object.kind && (object.value === null || produced.value === object.value)));
  if (producer === undefined) return null;
  const fold = foldRoute(run.def, chainOf(run));
  const entry = windowOf(fold, producer).findLast((candidate) => matches(candidate, object));
  return entry === undefined ? null : refOf(entry, object.kind, object.value);
}
