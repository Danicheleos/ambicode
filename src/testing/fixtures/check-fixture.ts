import path from 'node:path';
import { commandContext } from '#harness/engine/context';
import { runCheckOnly } from '#modules/checks/run/check-command';
import { CONFIG_HEAD, routeFixture } from './route-fixture.ts';
import type { CheckDeps, CheckOnlyInput } from '#types/modules/checks';
import type { Runtime } from '#types/composition';
import type { StartChannel } from '#types/harness';
import type { ProcessOutcome, ProcessRequest, ProcessRunner } from '#types/platform/ports';
import { SESSION_A } from './ids.ts';
export const CHECK_TASK = 'ord-7';
const DEMO = `skill: demo
version: 3
steps:
  - id: change
    actor: model
    instruction: "Write the test and the fix."
    produces: ["note{change}"]
  - id: green
    actor: model
    instruction: "Fix it."
    produces: ["check{green}"]
`;

export const CHECK_CONFIG = `${CONFIG_HEAD}
  - id: app
    root: "."
    paths: [src/]
    policyFiles: [.ambicode/policies/cmds.yaml]
    ecosystem: { languages: [typescript], frameworks: [], packageManager: null }
    commands: { dev: "npm run dev" }
    checks:
      unit: { all: "jest", file: "jest {file}", tests: true }
      e2e: { all: null, file: "pw {file}" }
      typecheck: { all: "tsc --noEmit", file: null }
      lint: { all: "eslint .", file: "eslint {file}" }
      format: { all: null, file: "fmt {file}" }
`;

export const COMMAND_PACK = `schemaVersion: 1
id: cmds
authority: team
appliesTo: ["**/*"]
activities: [review, task]
source: { location: "test" }
rules: []
commandPolicy:
  - { command: unit, action: run, reason: "unit" }
  - { command: e2e, action: propose, reason: "e2e" }
  - { command: lint, action: forbid, reason: "never here" }
  - { command: format, action: run, reason: "format" }
`;

export const PAGE_URL = 'http://127.0.0.1:43210/page-capability-token-0000';
/** A detached start must never reach a real process in a test: it would leave a page server running. */
export const startedPage = (): ProcessOutcome => ({ kind: 'exited', exitCode: 0, stdout: `${PAGE_URL}\n`, stderr: '', truncated: false, durationMs: 1, failure: null });

/** Real git, scripted everything else: `out` decides what a check prints. */
export class SplitRunner implements ProcessRunner {
  readonly calls: string[][] = [];
  out: Partial<ProcessOutcome> = { exitCode: 1, stdout: 'Tests:       1 failed, 1 total\n' };
  /** Per command: wins over `out` when it answers, so one scope run can pass one check and fail another. */
  outFor: ((command: string) => Partial<ProcessOutcome> | null) | null = null;
  effect: ((request: ProcessRequest) => Promise<void>) | null = null;
  private readonly real: ProcessRunner;
  constructor(real: ProcessRunner) {
    this.real = real;
  }
  async run(request: ProcessRequest): Promise<ProcessOutcome> {
    if (request.argv[0] === 'git' || request.argv[0] === process.execPath) return this.real.run(request);
    // A config check is one shell string; tests read the command, not the shell wrapper around it.
    this.calls.push(request.argv[0] === 'sh' ? [request.argv.at(-1)!] : request.argv[0] === 'cmd' ? [request.argv.at(-1)!.slice(1, -1)] : [...request.argv]);
    await this.effect?.(request);
    const out = this.outFor?.(this.calls.at(-1)!.join(' ')) ?? this.out;
    const kind = out.kind ?? 'exited';
    return { kind, exitCode: out.exitCode ?? (kind === 'exited' ? 0 : null), stdout: out.stdout ?? '', stderr: '', truncated: false, durationMs: 3, failure: out.failure ?? null };
  }
}

export async function checkFixture(options: { routes?: Record<string, string>; config?: string; pack?: string; handlers?: Parameters<typeof routeFixture>[0]['handlers']; step?: Record<string, string>; scriptEngine?: boolean } = {}) {
  let scripted: SplitRunner | undefined;
  const fx = await routeFixture({ routes: options.routes ?? { demo: DEMO }, config: options.config ?? CHECK_CONFIG, ...(options.scriptEngine === true ? { wrapRunner: (real: ProcessRunner) => (scripted = new SplitRunner(real)) } : {}), ...(options.handlers === undefined ? {} : { handlers: options.handlers }), ...(options.step === undefined ? {} : { step: options.step }) });
  await fx.repo.write('.ambicode/policies/cmds.yaml', options.pack ?? COMMAND_PACK);
  await fx.repo.write('src/a.spec.ts', 'test\n');
  await fx.repo.commitAll('spec');
  // The engine's handlers share the scripted runner only where a test asked for it; the others run the config's commands for real (`true`, `false`).
  const runner = scripted ?? new SplitRunner(fx.runtime.runner);
  const runtime: Runtime = scripted === undefined ? { ...fx.runtime, runner } : fx.runtime;
  const deps = (session: string | null = SESSION_A): CheckDeps => ({
    runtime, session, context: commandContext({ runtime, routes: fx.routes }),
  });
  const start = (channel: StartChannel = 'hook', headless = false, extra: object = {}) =>
    fx.engine.start({ skill: 'demo', text: 'fix the total', requirements: [], task: CHECK_TASK, cwd: fx.repo.root, session: SESSION_A, channel, headless, scratchpadDir: fx.scratchpad, ...extra });
  const check = (input: Partial<CheckOnlyInput> = {}, session: string | null = SESSION_A) =>
    runCheckOnly(deps(session), { task: CHECK_TASK, name: 'unit', project: null, files: ['src/a.spec.ts'], phase: 'green', approve: [], decline: [], ...input });
  /** The task a creator makes (folder and an empty ledger): standalone checks run on it before any route started it. */
  const folder = async (): Promise<void> => {
    const dir = path.join(fx.repo.root, '.ambicode', 'tasks', CHECK_TASK);
    await fx.runtime.fs.mkdirp(dir);
    await fx.runtime.fs.writeText(path.join(dir, 'ledger.jsonl'), '');
  };
  return { fx, runner, runtime, deps, start, check, folder };
}

