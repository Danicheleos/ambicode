// Sets every configured check of every project in an AMBICODE config to null, `format` too (npx and uv fail in the eval sandbox, measured), so no
// check is runnable and the task route waits for none (src/skills/task/handlers.ts: "a repository may have none, and then no step waits for a check").
// Used by eval scaffolds that must not build, test or lint. `--keep <key>[,<key>]` leaves those check keys (test, lint, ...) as configured.
// Usage: config-checks-off.mjs [--keep <key>[,<key>]] <.ambicode/config.yaml>
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parse, stringify } from 'yaml';

/** The config text with each project's checks nulled, except the keys in `keep`, and nothing else changed in meaning. */
export function checksOff(text, keep = []) {
  const config = parse(text);
  // A key no project has would null every check without a word: refuse it, naming what is configured.
  const configured = [...new Set((config.projects ?? []).flatMap((project) => Object.keys(project.checks ?? {})))];
  const unknown = keep.filter((key) => !configured.includes(key));
  if (unknown.length > 0) throw new Error(`--keep ${unknown.join(',')}: no project has that check; configured: ${configured.join(', ') || 'none'}`);
  for (const project of config.projects ?? []) for (const key of Object.keys(project.checks ?? {})) if (!keep.includes(key)) project.checks[key] = null;
  return stringify(config, { lineWidth: 0 });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--keep');
  const keep = at < 0 ? [] : (args.splice(at, 2)[1] ?? '').split(',');
  const file = args[0];
  if (!file || (at >= 0 && !keep[0])) { console.error('usage: config-checks-off.mjs [--keep <key>[,<key>]] <config.yaml>'); process.exit(2); }
  try {
    writeFileSync(file, checksOff(readFileSync(file, 'utf8'), keep));
  } catch (error) {
    console.error(`config-checks-off: ${error.message}`);
    process.exit(2);
  }
}
