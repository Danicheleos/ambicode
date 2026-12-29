# Version compatibility

What AMBICODE was built and observed against. Each row says how a capability was established:
**observed** means it was exercised in this environment, **unverified** means the
code is written against documented behaviour that nobody has run here yet.

An unverified row is not a defect, but it is also not evidence. Treat a failure
against one as a report worth filing rather than a surprise.

## Host

| Component | Version | How established |
|---|---|---|
| Claude Code | 2.1.272 | observed (`claude --version`) |
| Node.js | 24.15.0 | observed (`node --version`) — 24 is the minimum; the sources use native type stripping and `node:test`, so no transpiler runs |
| git | 2.55.0 | observed (`git --version`) |
| Python | 3.13.1 | observed (`python3 --version`) |

Git is invoked with `LC_ALL=C` and `LANG=C`. Git is translated, and AMBICODE
matches its own diagnostics against English text; the pinned locale keeps that
true on a localised machine.

## Implementer

The task route's `change` and `fix` steps run in the plugin subagent
`agents/implementer.md` (tools `Read, Grep, Glob, Edit, Write`). It reads
the work file the step wrote (in parts when it is over 32 KiB: it reads every part, in order) and edits the checkout; the route's `scope-checks` step runs the checks after it returns. It has no Bash and runs no command; unlike the reviewer it can edit the
checkout, so the guard and the user's permissions apply to its Edit and Write calls as to the main session. While it
runs, `check` records without advancing the route (held while the route chain's
latest step entry is the step's launch and no unanswered gate has been printed
since), so no step or gate text reaches it: it cannot ask the user. The
PostToolUse hook on its return advances the route past `change` or `fix`, which
produce nothing, and delivers the next step; a background launch is advanced by
the SubagentStop hook instead, and the next step is delivered with the next
prompt.

## Test-writer

The task route's `tests` step (run only when the task follows a plan and a
runnable check key is marked `tests: true`; otherwise the implementer writes the tests)
launches the plugin subagent `agents/test-writer.md` (tools `Read, Grep, Glob,
Edit, Write, Bash`; model and effort from `skills.task`) before `change`. It gets the request, the
plan's brief, map and rules, writes the failing tests the plan names and records them with `check --phase
red`: a red run is proven by a non-zero exit, so a test that passes before the
change is a gap, and so is a command the shell could not start (exit 127, 126
or 9009). It ends with `route next`; the implementer does not (the hook advances for it), and the hooks
treat their start and stop the same way. While the route is live, the guard denies
the implementer's Write, Edit, MultiEdit and NotebookEdit tools on the files
recorded red (the route leaves their absolute paths in the `tests` marker of the
hook state, beside the headless one; the guard also compares the target's
realpath). A write through Bash is not covered.

## Plan critic

The plan route's `critic` step runs the plugin subagent `agents/plan-critic.md`
(tools `Read, Grep, Glob, Write`; model and effort from `skills.plan`) on a fresh context after `plan-check`
and before the `plan-accept` gate, once per plan route (the first draft; a restarted plan route runs it again). `plan-check` lists the plan's statements that something is the only one, does not exist,
is unused, has no other caller, has no gap, is not filtered, excluded or hidden, or is deleted, removed or dropped (also deleting, removing, dropping, "is deleted from `X`", "`X` is dropped") by name (a backticked or dotted name with a path, a capital or an underscore in it; `x`, `config.yaml` and `console.log` are not), with the search that backs each (or `none`); the list is the `## script:plan-check` section of the
critic's work file, which also names the checkout root (`root:`). `plan-check` itself runs one `git grep` from the root per claim
(tracked and untracked files; identifiers: CamelCase, snake_case, path-like or dotted file-name tokens; at most 20 hit lines, with the total); the `plan-claims` worker summary counts the map candidates `plan.md` never mentions (`uncitedMap`, null when the map is missing or unreadable). The critic judges those hits, searches
itself when a claim has no identifier or more hits than shown, and
answers one `claims` row per listed claim: `holds`, `wrong` or `not-checked`. Like the reviewer it has no Bash and its one
`Write` is its answer file, `critic-answer.json` in the task's `steps/` folder: the guard
refuses any other file call from this agent. `route next` reads the answer
(`plan.critic`) and records a `plan-critic` worker entry. Every defect, and a missing
or invalid answer, is a Not verified line, as is each `not-checked` claim, a listed claim with no row (the first row of a number wins) and
a malformed row (it costs only itself); the report of a task run on that plan lists them too; a row naming no listed claim is ignored and noted as one line; an interactive session also prints them with the
accept question. A `wrong` claim becomes a `claim-wrong` defect at the claim's `plan.md:L`. A route
sends the first draft back to `draft` once when the critic lists a defect of any kind (`plan-critic-defects`), headless or not (a requirement with no iteration and no `already met` is uncovered unless the plan cites the code that contradicts it; an open decision does not cover it). The critic runs on the first draft only (`when: unrevised`): a draft revised after the send-back or by a human Revise goes through `plan-check` straight to the `plan-accept` gate with no second critic launch, and the first round's lines are printed and listed prefixed `revision not re-checked` (a round with nothing to list gives the one line `plan critic: revision not re-checked`).

## Reviewer isolation

The reviewer is a plugin subagent, `agents/reviewer.md`, with the tool list
`Read, Grep, Glob, Write`. `Write` is there for its answer file; the guard
refuses any other file tool call from this agent (`agent_type`, taken from
Claude Code's hook input) and it has no Bash. It has no MCP tool and
no way to post. AMBICODE spawns no `claude` process, passes no flags and builds no
environment for it.

The subagent runs inside the user's own session, so the boundary is the
tool allowlist in the agent file and nothing stronger: the session's hooks,
settings and managed policy still apply to it. It reads the checkout and the
brief its request names. It cannot post, but it can `Read`
any file the session can. That is a property of Claude Code's tool permissions,
not something AMBICODE enforces.

The answer is not trusted. The subagent writes its JSON block to `answer.json` in its review folder;
`route next` reads it and validates every finding against the pinned
change (path, line, excerpt, cited rules) and records a failed review when the
block is missing or invalid. Fixtures for answer shapes are in
`fixtures/reviewer-envelopes/`.

## Check runners

Affected tests come from the configured `mapping`; no runner is asked to list them. Lint is file-scoped.

## Review input limits

`skills.review.maxContextBytes` bounds what the review's own input weighs: the patch
plus the requirement content, in encoded UTF-8 bytes, checked before the
reviewer is invoked (`enforceReviewInputLimits` in
`src/modules/review/snapshot/change.ts`). The reviewer reads the code from the
checkout, so no copy of it counts. `ReviewInputs` records `patchBytes`,
`requirementBytes` and `contextBytes`, and a refusal prints the patch and
requirement components.

- The change is never truncated to fit. If the patch alone exceeds the limit the
  review is refused (`input-too-large`) and names the measurement and the five
  largest changed files.
- A requirement is never trimmed either.
- Unchanged lockfiles are not part of the patch, so they cost nothing. A
  lockfile the change *touches* is still reviewed (`src/util/path-classes.ts`).
- `--exclude <glob>` and `skills.review.excludePaths` narrow the patch deliberately; the
  report states the gap.

## GitLab merge requests

A merge request reaches a review through the `glab` CLI
(`src/platform/gitlab/glab.ts`): the route's `mr-fetch` step runs
`glab mr diff --raw` and `glab api projects/<project>/merge_requests/<iid>`
and writes `mr-diff.patch` and `mr-diff.json` at the task directory's root.
Publication happens only on the review page, which posts each selected finding
with `glab api -X POST .../discussions`. The fetch fails with `mr-fetch-failed`
and glab's stderr; a failed post is shown on the page.

Not verified here: a live merge request end to end. The tests fake the process
runner; the `glab` argument shapes come from `glab api --help`.

## Skills

The plugin ships six skills, invoked as `/ambicode:init`, `/ambicode:rules`,
`/ambicode:review`, `/ambicode:investigate`, `/ambicode:plan` and
`/ambicode:task`. Per the plugin reference, a skill's directory name is only a
fallback — and an unstable one for a cached plugin — so each `SKILL.md` sets
`name` explicitly. Claude Code namespaces them under the plugin name, which is
why the directories are `skills/init`, `skills/rules`, `skills/review`,
`skills/investigate`, `skills/plan` and `skills/task` rather than repeating
"ambicode" in each half of the invocation.

`/ambicode:rules` (R3) is a setup-time skill: it is invoked when AMBICODE is
adopted and when the team's rules change, never on a task, plan, investigation
or review path.

Re-confirmed on 2.1.272 through the **packaged** candidate rather than
`--plugin-dir`, with no model call, via `npm run smoke:install-local` (doc 04
P2.2 correction A, re-verified this session against the rewritten,
failure-safe `tools/install-local.mjs` of doc 04 P2.3 correction A):
`claude plugin details ambicode@ambicode-team`, against the plugin installed
from the durable local marketplace into an isolated `CLAUDE_CONFIG_DIR`,
reports `Skills (5)  init, investigate, plan, review, task`. The two-skill
observation above is from doc 03 P1.7's acceptance record under
`docs/acceptance/`, before `investigate` (P2.1), `plan` (P2.2) and `task`
(P2.3) existed; the P2.3 acceptance record under `docs/acceptance/` has the
current transcript.

## Hooks

The plugin ships one hook manifest, `hooks/hooks.json`, registering eight
events with seventeen handler entries: `PostToolUse` (matchers `mcp__.*`, `WebFetch`,
`AskUserQuestion`, `Agent|Task` and `Glob`), `PreToolUse` (`Agent|Task` to
`ambicode hook`, which sets the `model` and `effort` of an `ambicode:*` subagent
launch from `.ambicode/config.yaml` (the scout, from `templates/config.yaml` when
the config does not load) through `updatedInput` and never answers a
permission decision; the rest routed to
`${CLAUDE_PLUGIN_ROOT}/scripts/guard.mjs`: `Bash` with the `if` rows `git *`,
`glab mr*`, `*.ambicode/*` and `*ambicode.mjs*`, then `Write|Edit|MultiEdit|NotebookEdit`),
`SessionStart` (matcher `startup|resume|clear|fork`), `UserPromptSubmit`,
`SubagentStop`, `Stop`, `PostCompact` and `SessionEnd`. Every entry except the guard's runs in
exec form through command `node` with arguments
`${CLAUDE_PLUGIN_ROOT}/scripts/ambicode.mjs`, `hook`. This avoids shell parsing
and works when the plugin path contains spaces or the host has no POSIX shell.
The `Skill` and `Edit|Write` `PostToolUse` entries are no longer registered, and the
edit-reminder code is removed. The count `claude plugin details
ambicode@ambicode-team` reports for these events is not recorded here; the
release checklist records it per release.

`ambicode hook` reads a hook invocation's JSON payload from stdin (fields
confirmed against 2.1.272: `session_id`, `agent_id` (present only for a
subagent invocation, absent for the main agent), `cwd`, `scratchpad_dir`,
`hook_event_name`, `tool_name`, `tool_input.file_path`). It replies with
`{"hookSpecificOutput": {"hookEventName": "<event>", "additionalContext":
"…"}}` — the documented contract for surfacing text back into the
conversation from a hook, never a permission decision or a blocking exit
code. The operating contract and the active route step are delivered once per
context, with a route launch or re-injection only: one `delivered/<kind>` marker
per session holds the last value delivered, and `SessionStart` and `PostCompact`
clear them so both arrive again after a compaction or a fresh session.

A probe on 2026-10-05 (Claude Code 2.1.289, interactive dialog,
`plan/migration-v6-reports/step-03/probe-p2-p48.md`) observed that a
single-select `AskUserQuestion` answer reaches `PostToolUse` as
`tool_response.answers[<question text>]` (also `tool_input.answers`), and that
`additionalContext` returned for it reaches the model in the same turn;
`ambicode hook` relies on both. Not shown: free-text and "Chat about this"
answers, multi-question or multi-select calls, resume between ask and answer,
subagent askers, and any other Claude Code version.

A probe on 2026-10-06 (Claude Code 2.1.289, one `claude -p`, P17) blocked `Stop` once with both
`reason` and `hookSpecificOutput.additionalContext`: the output validated, the reason reached the
model as a "Stop hook feedback" user message, and `additionalContext` as a system reminder. `Stop`
keeps its reason, which carries a step text only as the hook's one link line to the step file; the list does not also go to `additionalContext`,
which would only repeat it. Record: `plan/migration-v6-reports/step-07/probe-p17.md`.

The reviewer send-back answers `{"decision":"block","reason":...}` on `SubagentStop`, once per launch. That event's
block is not yet probed live: the output shape is the one `Stop` is probed with, and nothing here has seen a real subagent continue on it.

Which of them may *carry* the contract is not a free choice. Claude Code's
hook-output schema has a `hookSpecificOutput` variant for only some events,
and `PostCompact` is not among them (verified against 2.1.278: the accepted
names are `PreToolUse`, `UserPromptSubmit`, `UserPromptExpansion`,
`SessionStart`, `Setup`, `PreModelSwitch`, `PostModelSwitch`,
`SubagentStart`, `PostToolUse`, `PostToolBatch`, `PostToolUseFailure`,
`Stop`, `SubagentStop`, `PermissionDenied`, `Notification`,
`PermissionRequest`, `CwdChanged`, `FileChanged`, `MessageDisplay`,
`Elicitation`, `ElicitationResult`, `WorktreeCreate`). Returning one from
`PostCompact` is a hard validation failure the user sees on every compaction,
not a silent no-op. So `PostCompact` and `SessionStart` reset and return `{}`, and `UserPromptSubmit` delivers when the current epoch
has not had it yet — which is what puts the contract back after a compaction.
The same hook starts a route when the prompt is `/ambicode:<skill> …`
(`src/hook/events/prompt-launch.ts`): the route's first step is returned as
context, and for `investigate`, `plan` and `task` the steps that run
`search.map` carry the search map. The map is therefore delivered by
`UserPromptSubmit`: the step text with the whole map is written to
`steps/step-<step>.md` and the hook returns one line that names the file
(`compose` in `src/harness/engine/execute.ts`). No agent builds it.
A review launch is the exception: it stops before its slow code steps,
`mr-fetch` and `brief` (`defer: true` in `routes/review/review.yaml`; the hook
is cancelled at 30 s). The message tells the model to run
`route next --task <slug>`, which runs them, and the review's map reaches the
reviewer inside the brief, not in a hook message.
The marker dedup means it is sent once per epoch, not once per prompt, but the
hook process itself does start on every user message (~190ms on the reference
machine). That cost buys the post-compaction redelivery; dropping the
`UserPromptSubmit` registration removes both, leaving only the contract the skills print
as the manual fallback. `ADDITIONAL_CONTEXT_EVENTS` in `src/types/hook.ts`
holds the accepted names so the type system refuses the mistake. `SessionEnd` cleans the session state on the
session's route in the ledger and removes the hook's own dedup-marker directory. All of this is
covered by `src/hook/events/run-hook.test.ts` (unit level, fake ports) and
`tools/hook-artifact.test.mjs` (built-artifact level: real bundled
`scripts/ambicode.mjs hook` invoked with piped stdin, no `claude` process
involved).

## Plugin validation

`claude plugin validate <path> --strict --json` on 2.1.272 returns (observed
this session against the packaged `dist/ambicode-0.3.1` candidate):

```json
{ "success": true, "strict": true,
  "target": "<absolute path>/.claude-plugin/plugin.json",
  "manifest": { "file": "<absolute path>/.claude-plugin/plugin.json",
                "type": "plugin", "errors": [], "warnings": [], "notes": [] },
  "contents": [] }
```

`npm run verify` runs this (non-`--json`, for a readable pass/fail) against
the source tree, and this session additionally ran it directly against the
**packaged** candidate directory (`dist/ambicode-0.3.1`), confirming the
zipped, allowlist-filtered artifact — not only the source checkout — passes
strict validation on its own. `claude plugin list --json` returns an array
of `{ id, version, scope, enabled, installPath, installedAt, lastUpdated,
projectPath?, mcpServers }`; `verifyPostcondition` in `tools/install-local.mjs`
(doc 04 P2.4 correction D) reads exactly this shape rather than a native
command's exit code to decide whether an install actually took effect.

## Packaging and marketplace

Established this session, against Claude Code 2.1.272's own documented
schema (fetched fresh; not recalled from an earlier version):

| Component | Version | How established |
|---|---|---|
| `fflate` | 0.8.3 | pure-JavaScript deterministic ZIP generation in `tools/package-candidate.mjs`; replaces the unavailable-on-Windows OS `zip` dependency |
| Marketplace source types | `local path`, `github`, `url`, `git-subdir`, `npm`, `archive` (sha256-pinned), `command` | current schema, fetched from `code.claude.com/docs/en/plugin-marketplaces` this session |
| `CLAUDE_CONFIG_DIR` | isolates settings, session history and plugin state | observed directly: a fresh directory received its own `.claude.json` and an empty marketplace list, independent of the real `~/.claude` |
| `claude plugin install/enable/disable/uninstall/update/list/details/validate` | all exercised | observed, against a local candidate marketplace, in an isolated config directory; see `docs/installation.md` |

`scripts/ambicode.mjs` is gitignored and therefore absent from an ordinary
git tag of this repository. `tools/package-candidate.mjs` always rebuilds it and
ships it in the local candidate. The ZIP is a reproducibility artifact; local
installation uses the candidate directory. See `docs/installation.md`.

The installer defaults to `$CLAUDE_CONFIG_DIR` when set, otherwise the
platform home's `.claude` directory. A custom `--config-dir` is explicit and
isolated; ordinary `claude plugin list` cannot see it unless invoked with the
same `CLAUDE_CONFIG_DIR`. CLI execution uses Execa's cross-platform binary
resolution, state replacement is atomic, and normalized native failures count
as rollback failures. These paths are unit- and macOS-smoke-tested; a real
Windows-host lifecycle remains a release acceptance item.

One qualification on "Execa's cross-platform binary resolution", established
by measurement in R1: on Windows, when Execa cannot resolve a command to a
`.exe`/`.com` it does not report a failure — it hands the command line to
`cmd.exe /d /s /c`, which starts successfully, writes "is not recognized as an
internal or external command" to stderr and exits **1**. A command that is not
installed is therefore indistinguishable, from Execa's result alone, from a
linter that ran and found problems. Because `ProcessOutcome.kind` is what D06
uses to turn a missing command into a notice and a skipped result rather than
a reported failure, `NodeProcessRunner` resolves the executable itself before
spawning on Windows (`windowsCommandExists`). Unix is unaffected: there the OS
resolves the command and Execa surfaces the real `ENOENT`/`EACCES`.

## Code search

`ambicode map` ranks candidate files for a request from path shape and
`git grep` contents, and lists exported names declared in the top files.
`ambicode refs` lists the lines using each whole word, and with
`--declarations` where each is declared. Both start no process other than `git`
through the existing adapter and store nothing between calls, so they add no
compatibility surface of their own. AMBICODE bundles no language server and
builds no index.

None of this reads a language. Files come from `git ls-files`, contents from
`git grep -i -F`, and paths from globs, so a repository in any language is
ranked by the same rules under whatever directory layout it uses.

## Reused platform capabilities

Recorded per plan/11. No new runtime dependency was added for these.

| Capability | Component | Evidence |
|---|---|---|
| CLI arguments | Node 24 `util.parseArgs` | Strict mode, positionals, `multiple` for repeatable `--requirement`, and `--` handled by the platform. Parsed once in `main` before `createRuntime`, so a rejected argument reaches no process or file (U27). Combination rules (`--branch` versus `--mr`, `--base` only with `--branch`) are applied in `main` immediately after parsing and still before `createRuntime`. Only commands that declare `positionals` (`route`, `check`, `policy check`) accept an operand; every other command rejects one. |
| Temporary directories | `FileSystem.temporaryDirectory` | The adapter owns the host location; no domain module calls `tmpdir()`. |
| Process execution | `execa` behind `ProcessRunner` | See the dependency record below. |
| Binary content | `isbinaryfile` on bytes | See the dependency record below. |

## Runtime dependencies

The plugin has no runtime `dependencies` in `package.json`. `yaml` and `zod`
are dev dependencies that esbuild bundles into `scripts/ambicode.mjs` and
`scripts/guard.mjs`. Processes are spawned with `node:child_process` behind
`ProcessRunner`; binary content is classified in `src/platform/ports/binary.ts`
without a package.

### Build-only dependency

| Package | Pinned | License | Upstream | Used by | Why not Node alone |
|---|---|---|---|---|---|
| `fflate` | ^0.8.3 (0.8.3) | MIT | 101arrowz/fflate | `tools/package-candidate.mjs` | Node 24 has no ZIP writer. The previous `/usr/bin/zip` call made candidate construction fail on Windows. `zipSync` receives sorted paths, fixed timestamps and explicit modes, and `package:reproducible` compares two archive digests. It is not shipped in the plugin bundle. |

`maxOutputBytes` is one combined retained-byte ceiling across stdout and stderr.
Chunks are retained in arrival order, cut on a byte boundary, and decoded once
at the end: a multibyte character split across two chunks survives, and one
split by the ceiling is dropped rather than turned into U+FFFD. A request without `maxOutputBytes` keeps the whole output; git and glab set their own ceilings.

## Source files stay text

A literal control byte in a TypeScript source — a NUL above all — makes git
treat the file as binary, and `git diff` then stops showing it. `src/modules/review/findings/validate.ts` had one (a NUL used as a hash-seed separator) and now uses the
escaped source literal `'\0'`.

Two unit tests keep it that way: one scans every `src/**/*.ts` for control bytes
other than tab, newline and carriage return, and one asserts that `git diff
--numstat` reports real line counts for `src/modules/review/findings/validate.ts` rather than the
`-\t-` it prints for a binary path. The tree-wide scan exists because the defect
is invisible in an editor and easy to reintroduce anywhere.

Measured on the fixed file and on its predecessor:

```
$ git diff --numstat --no-index -- /dev/null src/modules/review/findings/validate.ts
210     0       /dev/null => src/modules/review/findings/validate.ts      # text

$ git show <previous>:src/modules/review/findings/validate.ts > old.ts
$ git diff --numstat --no-index -- /dev/null old.ts
-       -       /dev/null => old.ts                      # binary
```

**One transitional caveat.** Git calls a *pair* binary when either side is, so
while the previous revision is still the other side, `git diff` on this change
prints `Binary files … differ` for that path. Read it with `git diff --text`
once; every diff after this revision is ordinary text.

## Known defects

None recorded.

## Not available in this environment

| Capability | Consequence |
|---|---|
| A GitLab MCP server and a sandbox project | Merge-request capture and posting are covered by unit fixtures only. Prerequisite: a private test GitLab project with a merge request carrying added, renamed and deleted lines, and an authorized MCP server. |
| Jira / Confluence MCP | Live requirement retrieval cannot be verified here. The normalization, provenance, failure and contradiction behaviour is unit-tested against fake evidence; that is not a live-MCP test and is not reported as one. |
| Authorized model access | The native eval cases and the adjudication rubric exist under `evals/` and load. Runs of both arms are written to `evals/cases/results/`; the adjudication rubric has not been scored against them. |
| A live reviewer subagent | Recording an answer file is exercised against pasted answers (unit tests, fixtures), which proves validation, not model output quality. |

These are recorded as missing, not substituted with estimates.
