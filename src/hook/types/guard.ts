export interface GuardInput {
  hook_event_name?: string;
  session_id?: unknown;
  cwd?: unknown;
  scratchpad_dir?: unknown;
  tool_name?: string;
  /** Present for a subagent's tool call: the agent's name, e.g. `ambicode:reviewer`. */
  agent_type?: unknown;
  tool_input?: { command?: unknown; file_path?: unknown; notebook_path?: unknown; [field: string]: unknown };
}

/** Bounded reads of session state. */
export interface GuardState {
  /** The marker in the scratchpad, else in the temporary-directory fallback the hook state uses when the host gives no scratchpad. */
  headless(scratchpadDir: string | null, sessionId: string | null): boolean;
  /** The absolute paths of the tests the route recorded red, from the `tests` marker beside the headless one. */
  tests(scratchpadDir: string | null, sessionId: string | null): readonly string[];
  /** The file with symlinks resolved, as the route's realpath'd repository root spells it; a file that does not exist yet resolves through its directory, and one with neither is returned as given. */
  resolve(file: string): string;
}

// Equal to markers.ts HOOK_STATE_DIR_NAME (tested); importing it would bundle node:path and node:crypto.
export const GUARD_STATE_DIR_NAME = 'ambicode-hook-state';

// Equal to active-route.ts HEADLESS_FILE: the guard cannot find the repository to scan for the session's route, so a live headless route leaves this marker.
export const HEADLESS_FILE = 'headless';

// Equal to active-route.ts TESTS_FILE: the absolute paths of the tests the tests step recorded red, one per line.
export const TESTS_FILE = 'tests';

// Equal to active-route.ts TESTS_READ_BYTES: a tests marker longer than this is ignored by the guard, and the route records that as a limit.
export const TESTS_READ_BYTES = 65536;
