# CLAUDE.md

Rules for every agent in this repository. The first section does the most work because it is checkable:
"be rigorous" changes nothing; "produce a number before you claim it" does.

## Measure, don't assert
- Before calling something slow, large, duplicated or broken, produce a number: parse the log, time it,
  count the bytes, diff the outputs. A guess is marked "I'd guess".
- Prefer evidence from the artifact that ships over the source or a tool's own report.

## Reproduce before you fix
- Turn a reported failure into a failing test or fixture, then fix until it passes. A fix with no
  reproduction is a hypothesis; say so when you skip it.

## Report faithfully
- Lead with the result, also when it is bad or your own change caused it. Never report a skipped step as
  done; show failing output.
- Before calling a failure pre-existing, run against unmodified code or confirm the file is untouched, and
  say which.
- Say what you deliberately did not do and why. When evidence kills a task, drop it and name the evidence.
- Do the whole job; if something is blocked, finish the rest and say what was left out. Scaling down is the
  user's call.
- When evidence contradicts an earlier claim, drop it in one sentence and move on.

## Before anything destructive
- Look at what you overwrite, revert or delete; keep unrelated things out of the blast radius; revert what
  existed only for the reverted thing; confirm the end state.

## Making changes
- Fix the cause: find the code that produces today's behaviour and edit it in place. No new function,
  branch, guard, option or file when an edit does it, even if a plan prescribes one; report the departure.
- Extend the seam that exists; a new option sits beside its counterpart on the same call path.
- A gate ships with its release; a question with one answer is a defect.
- Never make output look cleaner than reality: a declined check is a gap, a skipped step downgrades the
  status, an absent result is reported as absent.
- Checks, guards, caps and tests with no observed failure are removed with the tests that only pin them;
  name each removal.
- Tests describe the behaviour the requirement expects; a bug fix ships with the reproduction that failed
  before it.
- After a behaviour change, grep every text stating it (skills, routes, agents, prompts, hooks, docs,
  tests); update it in the same change or report the gap.
- Typecheck after structural edits; targeted tests per change; `npm run verify` before hand-off. A change
  is not working because the edit succeeded.

## Editing, code, writing
- Edit on an anchor that appears exactly once; prefer the structured edit tool; a script goes in a file.
- Comment only unobvious behaviour, at most 3 lines, with the evidence; a constant carries the provenance
  of its number. Match the surrounding density, naming and idiom.
- Lead with the answer; short declarative sentences; measurements in a code block; no closing summary.

## This repository
- `npm run verify` is the gate: build, typecheck, tests, plugin validation (shells out to `claude`).
  `node --test src/path/file.test.ts` runs one file; Node 24 runs `.ts` directly. `npm run test:unit`
  takes about 70s, `verify` longer: run both in the foreground with `timeout: 600000`; never poll a
  background run.
- `npm run build` validates the routes and bundles `src/cli/main.ts` into `scripts/ambicode.mjs` (plus
  `chunks/`) and `src/hook/guard/guard.ts` into `scripts/guard.mjs`. `scripts/` is generated and gitignored;
  `bin/` is tracked. Edit `src/`, never `scripts/`; rebuild before measuring.
- `node fixtures/materialize.mjs <name> <dir>` replays a fixture repository. `npm run package:candidate`
  builds what ships; measure against `dist/`.
- `npm run bump` raises the patch version and syncs `.claude-plugin/plugin.json`.
- `npm run evals` and `npm run evals:bare` cost money and run the bundle: build first. Live case sets under
  `evals/cases/`: task (suite-real, task-chain), investigate (suite-investigate), review, init, rules, plan.
  Never run `npm run evals:generate`: it rewrites and deletes case folders. `evals/README.md` explains the arms.
- CI runs `verify` on Linux, macOS and Windows `cmd`; the LF check runs on Windows only. Paths, separators
  and spawned processes must work on all three.

### Architecture
- `.claude-plugin/plugin.json` is the manifest. `hooks/hooks.json` sends every hook event to
  `scripts/ambicode.mjs hook`, except `PreToolUse` on Bash (git, `glab mr`, `ambicode.mjs`, `.ambicode/`
  paths) and on Write/Edit/MultiEdit/NotebookEdit, which goes to `scripts/guard.mjs`: built separately, no
  shared chunks, size capped by `src/architecture.test.ts`, rules in `src/hook/guard/rules/`.
- `skills/<name>/SKILL.md` are `/ambicode:<name>` (init, investigate, plan, review, rules, task). A route
  starts with `node "${CLAUDE_PLUGIN_ROOT}/scripts/ambicode.mjs" route start <skill>`.
  `routes/<skill>/<skill>.yaml` lists the steps; actors `code`, `model` (`routes/<skill>/<step>.md`) and
  `human` (gates, `routes/gates.yaml`); spec in `routes/README.md`; a bad route fails the build with
  `route-invalid`.
- Each step appends to the run's ledger (`.ambicode/tasks/<task>/` or `.ambicode/reviews/<run>/`); the
  position is folded from it (`src/harness/engine/fold.ts`); `plan.md`, `requirements/` and `steps/` are
  files it points to.
- `policies/<pack>/*.yaml` are rule packs by path glob and activity; `prompts/` the session contract;
  `agents/reviewer.md` the reviewer role.
- `src/` imports only downward, enforced by `src/architecture.test.ts`:
  `types, util < platform < modules < harness < skills < composition < hook < cli < testing`.
  `platform/` adapters (git, ledger, GitLab, transcripts, `ports/`); `modules/` domain (checks, config,
  context, evidence, policy, requirements, review, search); `harness/` the route engine;
  `composition/root.ts` `createRuntime()` wires the ports, tests inject fakes from `src/testing/fakes`.
  Imports use `#area/*` aliases with `.ts` extensions; `erasableSyntaxOnly`: no enums, namespaces or
  parameter properties.
- Docs in `docs/` (installation, review, policy authoring, release); design history in `archive/gym/planing/`.
