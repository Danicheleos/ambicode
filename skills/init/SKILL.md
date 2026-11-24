---
name: init
description: "Set up AMBICODE in this repository: .ambicode/ folder, config.yaml, policy packs, and candidate rules. Run once per project."
argument-hint: "[--auto]"
disable-model-invocation: true
allowed-tools: Bash(node *skills/init/scripts/*) Bash(node *ambicode.mjs config *) Bash(node *ambicode.mjs context index*) Bash(node *ambicode.mjs policy check*) Bash(node *ambicode.mjs route start rules*) Read Write(//**/.ambicode/config.yaml) Write(//**/.ambicode/policies/drafts/**) Glob Grep Agent AskUserQuestion WebSearch
---
`--auto` in `$ARGUMENTS` alone decides: with it never ask, skip WebSearch and the rules route (drafts are still written); without it ask and start the rules route even if a notice calls it non-interactive. Run commands plain, never alias a command to a shell variable (a chain repeats the full path); never poll.

1. `node "${CLAUDE_PLUGIN_ROOT}/skills/init/scripts/scaffold.mjs" --task init`. Exit 2: stop, tell user. `configExisted`: ask: refresh or abort.
2. Read root `*.md` and the depth-2 layout in one turn. Find the stack and defining files; derive `ecosystem`, `commands`.
3. Launch `ambicode:scout` in background with scaffold's `scout` `model`, `effort`. Prompt it for its report. Same turn, in parallel: read `references/rules.md` and `skills/rules/references/pack-format.md`, run `node "${CLAUDE_PLUGIN_ROOT}/scripts/ambicode.mjs" config packs --list`.
4. Find the stack's config/rule files; derive its checks from them, defining files win; fill `checks.<name>.{all,file,tests}` (`{file}` placeholder), else null; `tests: true` only on the key running tests by file; `format.file` rewrites the file (write mode, not its check). Hold; end turn.
5. On its report, parallel Writes in one turn: `.ambicode/config.yaml` (template shape): `paths`, `include`, `exclude`, `skills.review.excludePaths` = `reviewExclude`, per project `packs` from findings and `--list`, ids exactly as it prints them; and step 6's drafts.
6. Always draft the scout's `conventions` candidates per `references/rules.md`, also with `--auto`. Else one WebSearch (core stack), one AskUserQuestion (the user's own).
7. One Bash call, full paths, `;`-joined: `config packs --task init`, `config validate --task init`, `context index --task init`, `policy check --drafts`. Corrective Write only for problems/warnings. Unless `--auto`: `node "${CLAUDE_PLUGIN_ROOT}/scripts/ambicode.mjs" route start rules --task init`.
8. Summary: projects, packs, checks found/missing, drafts, questions. Errors: `references/outcomes.md`.
