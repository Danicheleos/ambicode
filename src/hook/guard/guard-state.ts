// node:fs only: the guard bundle may read bounded state files and nothing else (see guard.ts).
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { GUARD_STATE_DIR_NAME, HEADLESS_FILE, TESTS_FILE, TESTS_READ_BYTES, type GuardState } from '../types/guard.ts';

// Opening a FIFO without a writer would block the hook; non-blocking, it opens at once and fstat rejects it.
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);

/** A regular file of at most `limit` bytes, read whole; anything else, or any error, is `null`. */
function bounded(file: string, limit: number): string | null {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(file, OPEN_FLAGS);
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.size > limit) return null;
    // The file as fstat saw it: a line appended meanwhile is read in part or not at all, and a torn line is refused.
    const buffer = Buffer.alloc(stat.size);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(descriptor, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
    }
    return buffer.toString('utf8', 0, length);
  } catch {
    return null;
  } finally {
    try {
      if (descriptor !== undefined) closeSync(descriptor);
    } catch {
      // Nothing was decided from this descriptor that closing it could change.
    }
  }
}

/** The marker in the scratchpad, else in the temporary-directory fallback of the session; hook-state.ts hookStateBaseDir: 'sha256:' + 32 hex of the session id, stripped to [a-z0-9]. */
const markerFiles = (name: string, scratchpadDir: string | null, sessionId: string | null): string[] => [
  ...(scratchpadDir === null ? [] : [`${scratchpadDir}/${GUARD_STATE_DIR_NAME}/${name}`]),
  ...(sessionId === null ? [] : [`${tmpdir()}/${GUARD_STATE_DIR_NAME}/sha256${createHash('sha256').update(sessionId).digest('hex').slice(0, 32)}/${name}`]),
];

const real = (file: string): string | null => {
  try {
    return realpathSync(file);
  } catch {
    return null;
  }
};

export const fsGuardState: GuardState = {
  resolve(file) {
    const whole = real(file);
    if (whole !== null) return whole;
    const at = Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\'));
    const parent = at <= 0 ? null : real(file.slice(0, at));
    return parent === null ? file : `${parent}/${file.slice(at + 1)}`;
  },
  headless: (scratchpadDir, sessionId) => markerFiles(HEADLESS_FILE, scratchpadDir, sessionId).some((file) => bounded(file, 0) !== null),
  tests(scratchpadDir, sessionId) {
    for (const file of markerFiles(TESTS_FILE, scratchpadDir, sessionId)) {
      const text = bounded(file, TESTS_READ_BYTES);
      if (text !== null) return text.split('\n').filter((line) => line !== '');
    }
    return [];
  },
};
