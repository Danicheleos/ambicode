import path from 'node:path';
import { normalizeRelative } from '#util/paths';
import type { ProjectConfig } from '#types/modules/config';
import type { CheckStatus } from '#types/primitives';
import type { Clock, ProcessRunner } from '#types/platform/ports';

interface RunOneOptions {
  runner: ProcessRunner;
  clock: Clock;
  repositoryRoot: string;
  project: ProjectConfig;
  /** The shell string from config, with `{file}` already substituted. */
  command: string;
  timeoutSeconds: number;
}

interface CheckRun {
  status: CheckStatus;
  exitCode: number | null;
  /** Standard output then standard error; empty unless the command started. */
  output: string;
  ms: number;
  /** Why the command did not run, or null. */
  detail: string | null;
}

/**
 * Config commands are shell strings (`&&`, quoting, `{file}` lists), so they go through the platform shell, not an argv.
 * On Windows the command is wrapped in the pair that `/s` strips, as Node's `shell: true` does; the runner then passes it verbatim.
 */
export const shellArgv = (command: string): string[] => (process.platform === 'win32' ? ['cmd', '/d', '/s', '/c', `"${command}"`] : ['sh', '-c', command]);

/** Single quotes on POSIX, double on `cmd`: a file name with a space or `$` stays one argument. */
export const shellQuote = (value: string): string => (process.platform === 'win32' ? `"${value.replaceAll('"', '""')}"` : `'${value.replaceAll("'", "'\\''")}'`);

/** The two lines that frame a run's output; stdout empty on a failure leaves the stderr marker as the file's last line. */
const STDOUT_MARK = '--- stdout ---';
const STDERR_MARK = '--- stderr ---';

/** The one line of a failed check's output the review shows, recorded with the check: the last of the final 4096 bytes that contains "error" (any case), else the last non-empty one, never a framing line or the fragment a window cut, cut to 160 characters; undefined when there is none. */
export const lastLineOf = (output: string): string | undefined => {
  const bytes = Buffer.from(output);
  const cut = bytes.length > 4096 && bytes[bytes.length - 4097] !== 0x0a;
  const lines = bytes.subarray(-4096).toString('utf8').split('\n').slice(cut ? 1 : 0).map((line) => line.trim()).filter((line) => line !== '' && line !== STDOUT_MARK && line !== STDERR_MARK);
  const last = lines.findLast((line) => /error/i.test(line)) ?? lines.at(-1);
  return last === undefined ? undefined : [...last].slice(0, 160).join('');
};

/** The one spawn of a check; its only caller, `runCheckOnly`, has had `authorizeKey` decide first. */
export async function runOne(options: RunOneOptions): Promise<CheckRun> {
  const started = options.clock.elapsed();
  const outcome = await options.runner.run({
    argv: shellArgv(options.command),
    cwd: path.join(options.repositoryRoot, normalizeRelative(options.project.root)),
    timeoutMs: options.timeoutSeconds * 1000,
    env: { kind: 'inherited' },
  });
  const ms = Math.round(options.clock.elapsed() - started);
  if (outcome.kind === 'spawn-failed') return { status: 'error', exitCode: null, output: '', ms, detail: `The check could not be started: ${outcome.failure ?? 'unknown failure'}.` };
  return {
    status: outcome.kind === 'timed-out' ? 'timed-out' : outcome.exitCode === 0 ? 'passed' : 'failed',
    exitCode: outcome.exitCode,
    output: `${STDOUT_MARK}\n${outcome.stdout}\n${STDERR_MARK}\n${outcome.stderr}\n`,
    ms,
    detail: null,
  };
}
