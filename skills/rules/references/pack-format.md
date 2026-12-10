# Pack fields, one by one

The field-by-field reference for `.ambicode/policies/<id>.yaml`. The worked example is
`${CLAUDE_PLUGIN_ROOT}/policies/common/common-design.yaml`.

- **`id`** — kebab-case and unique across every pack the project enables. A
  collision with a built-in is an error unless you mean to replace it wholesale
  with `replaces: builtin/<id>`.
- **`authority`** — `team`, `observed` or `inherited`, following the source. The
  brief groups rules by it, but the reviewer treats every rule in the brief as
  the project's standard whatever its label, and meets the rule's `Evidence:` bar
  when one is printed. Label by provenance. **When in doubt, `observed` — and say so.**
- **`source`** — required on the pack (not only on rules): `location`, one line saying where the pack's
  rules come from, e.g. `CONTRIBUTING.md`.
- **`appliesTo`** — globs for the project or language scope, from the real file layout. Never an
  element: one concern per pack is how a rule gets a narrower scope.
- **`activities`** — which of `review`, `task`, `plan`, `investigate` the rule
  is content for. How code should be written (naming, style, error text) is
  `task` and `review`. A boundary, layering, ownership or reuse rule decides where a change
  goes, so it carries `plan` too: `[plan, task, review]`.
- **Per-rule `activities`** — optional on a rule; it narrows the pack's value
  for that rule (a rule cannot list an activity its pack does not carry), and
  an absent one means the pack's.
- **`description`** — optional, one line on what the pack covers; init lists it
  beside each built-in id so the model can choose packs. A project pack is
  enabled by `policyFiles`.
- **`category`** — `code-style`, `architecture`, `correctness`, `security`, or
  `workflow`.
- **`check.kind`** — `reviewer` when a model must judge it, `command` when one
  of the project's **already declared** commands proves it (an undeclared
  command id makes a hand-written pack an error), `none` when nothing verifies it. All
  three need an `explanation`; `command` also needs `command: <id>` beside `kind`
  (`pack-invalid: ...check.command` when it is missing).

## Which keys go where

Pack level: `schemaVersion: 1`, `id`, `authority`, `appliesTo`, `activities`, `source`, `rules`
(optional `description`, `replaces`). Rule level: only `id`, `category`, `instruction`, `check`,
`source` and optional `activities`. A key on the wrong level is an error that skips the pack.

Double-quote every `quote` and `instruction` value: a source line with `: ` in it breaks unquoted YAML.

```yaml
schemaVersion: 1
id: service-conventions
authority: team
description: Conventions from CONTRIBUTING.md.
appliesTo: ["src/**/*.ext"]
activities: [review, task]
source:
  location: CONTRIBUTING.md
rules:
  - id: name-the-operation
    category: code-style
    instruction: "Error messages name the operation that failed and its input id."
    source:
      quote: "Errors: an error message names the operation that failed"
      location: CONTRIBUTING.md
    check:
      kind: reviewer
      explanation: Look for error messages that omit the operation or the id.
```

## Provenance on every drafted rule

A rule in `.ambicode/policies/drafts/` carries a `source` block:

- **`source.quote`** — a passage copied verbatim from the source. Whitespace and line breaks are collapsed before comparing;
  case is not. A quote that is not found makes the rule `pack-quote-missing` and
  it is not migrated.
- **`source.location`** — the file path (a trailing `:line` is ignored) or the
  page URL. A URL's quote is not checked: the rule is flagged
  `pack-quote-unchecked` and the user sees that at the table.

## No overlap

`policy check --drafts` rejects a draft rule whose `id` or whose instruction
(case, spacing and final punctuation ignored) equals a rule already in force,
whether from a built-in pack or a live project pack. A draft that means to
supersede a whole built-in uses `replaces: builtin/<id>` instead.

