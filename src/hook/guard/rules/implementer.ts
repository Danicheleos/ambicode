// Imports nothing: this file is bundled into the guard (see guard-core.ts). `agent` is Claude Code's `agent_type`: a plugin agent is namespaced, a local copy is not.
const IMPLEMENTER = /^(?:ambicode:)?implementer$/;

/** The refusal for a file tool call of the implementer on a test the tests step recorded red; `undefined` for any other agent or path. `target` and what `resolved` returns (the target through its symlinks) are normalized; `recorded` and `resolved` are read only for the implementer. */
export function recordedTestRefusal(agentType: string, target: string, recorded: () => readonly string[], resolved: () => string): string | undefined {
  if (!IMPLEMENTER.test(agentType)) return undefined;
  const files = recorded();
  if (!files.includes(target) && !files.includes(resolved())) return undefined;
  return `AMBICODE: \`${target}\` is a test the tests step recorded red; the implementer makes it pass without editing it. A test that looks wrong goes under Gaps.`;
}
