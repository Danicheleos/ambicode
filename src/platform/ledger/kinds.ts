import { z } from 'zod';
import { KINDS, type ArtifactRef } from '#types/modules/evidence';
import { PlanCriticSummary } from '#types/modules/plan';
export type Kind = (typeof KINDS)[number];

/** The entry's 1-based position in its ledger, as a decimal string. */
const ID = /^[1-9]\d*$/;

const text = z.string();
const count = z.number().int().nonnegative();
/** A field v6 names without a type: it must be present, its value is not read here. */
const present = z.custom<unknown>((value) => value !== undefined);
const optionalList = z.array(z.unknown()).optional();

const ArtifactRefSchema = z.object({ kind: text, value: text, id: text, path: text, contentHash: text }) satisfies z.ZodType<ArtifactRef>;

const base = { id: z.string().regex(ID), at: text, route: text.optional(), session: text.optional() };
const entry = <K extends Kind, S extends z.ZodRawShape>(kind: K, shape: S) => z.looseObject({ ...base, kind: z.literal(kind), ...shape });

const answer = {
  gate: text, instance: text.nullable(), answer: text, via: z.enum(['hook', 'flag', 'prompt', 'headless', 'never-asked', 'unanswered']),
  object: ArtifactRefSchema.optional(), reason: text.optional(), unbound: z.literal(true).optional(),
};
// An unbound answer belongs to no route; every other one names the route whose consent it is.
const routed = (value: { route?: string | undefined; unbound?: true | undefined }, context: z.RefinementCtx) => {
  if (value.unbound !== true && value.route === undefined) context.addIssue({ code: 'custom', path: ['route'], message: 'required unless unbound' });
};

const schemas = [
  entry('route', {
    skill: text, args: z.union([text, z.looseObject({})]), mode: z.enum(['interactive', 'headless']), channel: z.enum(['hook', 'cli']), trusted: z.boolean(),
    session: text, scratchpad: text.optional(), epoch: z.number().int().min(1),
  }).refine((value) => value.trusted === (value.channel !== 'cli'), { path: ['trusted'], message: 'must equal channel !== cli' }),
  entry('step', {
    route: text, step: text, actor: z.enum(['code', 'model', 'human']), status: z.enum(['delivered', 'completed', 'skipped', 'failed', 'repeated']), cause: text,
    channel: text.optional(), bytes: count.optional(), file: text.optional(),
    revise: z.union([text, z.looseObject({})]).optional(), exit: text.optional(), recorded: z.boolean().optional(),
  }),
  entry('gate', {
    route: text, gate: text, class: z.enum(['declared', 'raised', 'decision']), question: text, print: z.number().int().min(1),
    raisedBy: text.optional(), object: ArtifactRefSchema.optional(),
  }),
  entry('acceptance', answer).superRefine(routed),
  entry('declined', answer).superRefine(routed),
  entry('default-taken', answer).superRefine(routed),
  entry('preanswer', { route: text, gate: text, option: text, via: z.literal('prompt'), trusted: z.boolean() }),
  entry('revise', { route: text, from: text, via: z.enum(['gate', 'code', 'model']), cycle: count, reason: text }),
  entry('limit', { route: text, which: text, count, step: text.optional() }),
  entry('exit', { route: text, reason: text, detail: present.optional(), complete: z.boolean().optional(), unverified: count.optional() }),
  entry('requirement', {
    key: text, via: text, rawHash: text, bytes: count, relation: present, derivedFrom: text.nullable().optional(),
  }),
  entry('envelope', {
    sources: z.array(z.unknown()), builtFrom: z.enum(['captures', 'args']), asked: z.array(text), missingAsked: z.array(text), hash: text,
  }),
  entry('map', {
    layers: z.array(z.object({ name: text, ms: z.number(), hits: count })),
    terms: z.object({ pass1: z.array(text), pass2: z.array(text) }), candidates: count, limitations: z.array(text), bytes: count, collisions: z.array(text).optional(),
  }),
  entry('search', { command: z.enum(['refs']), names: z.array(text), hits: count, bytes: count }),
  entry('policy', {
    stage: z.enum(['before-work', 'drafts', 'apply']), packs: optionalList, rules: count.optional(), omitted: count.optional(), bytes: count.optional(), activity: text.optional(), ids: optionalList,
    path: text.optional(), contentHash: text.optional(), drafts: optionalList, errors: count.optional(),
  }).superRefine((value, context) => {
    const required = { drafts: ['path', 'contentHash', 'drafts', 'errors'], apply: ['packs'] }[value.stage as string] ?? ['packs', 'rules', 'bytes'];
    for (const field of required) if ((value as Record<string, unknown>)[field] === undefined) context.addIssue({ code: 'custom', path: [field], message: `required for stage ${value.stage}` });
  }),
  entry('baseline', { head: text.nullable(), dirty: z.array(z.object({ path: text, hash: text.nullable() })), runnable: count.optional(), tests: count.optional(), tree: text.optional() }),
  entry('check', {
    key: text, files: z.array(text), exit: z.number().int(), phase: z.enum(['red', 'green']),
    output: text, bytes: count, ms: z.number(), mutations: z.unknown().optional(), lastLine: text.optional(),
  }),
  entry('format', {
    key: text, files: z.array(text), exit: z.number().int().nullable(), outcome: z.enum(['formatted', 'unconfigured', 'failed', 'refused']),
    output: text.optional(), bytes: count.optional(), detail: text.optional(),
  }),
  entry('review', {
    reviewId: text, status: text.optional(), statusReason: text.nullable().optional(), reviewerRan: z.boolean().optional(), stage: z.enum(['pending', 'recorded']).optional(),
    findings: count.optional(), omissions: z.unknown().optional(), preexisting: z.array(text).optional(), baseline: text.nullable().optional(),
  }),
  entry('worker', {
    worker: text, outcome: z.enum(['ran', 'inline', 'skipped']), ms: z.number(), artifact: text.nullable(), costUsd: z.number().optional(), reason: text.optional(),
    summary: z.union([
      z.object({ failed: z.boolean(), anchorsBad: count, anchors: z.array(text).optional(), unbacked: count.optional() }),
      PlanCriticSummary,
      z.object({ claims: count, unbacked: count, uncitedMap: count.nullable().optional() }),
      z.object({ testsRemoved: z.array(z.object({ path: text, count })), filesChanged: count.optional(), touched: z.array(text).optional(), filesUnknown: text.optional() }),
      z.object({ reason: text, filesChanged: count.optional(), touched: z.array(text).optional(), filesUnknown: text.optional(), iterations: count.optional() }),
    ]).optional(),
  }),
  entry('init', { what: text, outcome: text }),
  entry('note', {
    note: z.enum(['investigation', 'plan', 'notes', 'result', 'changed', 'report']), path: text, contentHash: text,
    iteration: z.number().int().min(1).optional(), gaps: z.array(text).optional(), agent: text.optional(),
  }),
] as const;

export type TypedEntry = z.infer<(typeof schemas)[number]>;

const byKind = new Map<string, (typeof schemas)[number]>(schemas.map((schema) => [schema.shape.kind.value, schema]));

export function parseEntry(raw: unknown):
  | { ok: true; entry: TypedEntry }
  | { ok: false; unknownKind: true }
  | { ok: false; unknownKind: false; reason: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, unknownKind: false, reason: 'not a JSON object' };
  const { id, kind } = raw as { id?: unknown; kind?: unknown };
  if (typeof id !== 'string' || typeof kind !== 'string') return { ok: false, unknownKind: false, reason: 'no string id and kind' };
  const schema = byKind.get(kind);
  if (schema === undefined) return { ok: false, unknownKind: true };
  const parsed = schema.safeParse(raw);
  if (parsed.success) return { ok: true, entry: parsed.data as TypedEntry };
  const issue = parsed.error.issues[0];
  return { ok: false, unknownKind: false, reason: `${kind} ${id}: ${issue?.path.join('.') || 'entry'}: ${issue?.message ?? 'invalid'}` };
}
