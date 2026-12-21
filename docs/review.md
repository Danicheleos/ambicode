# Reviewing a change

Written for developers using AMBICODE in a product repository.

`/ambicode:review` is the default. It pins what is being reviewed, writes the
diff, runs the checks, and puts both to an independent reviewer subagent that
reads the diff and the checkout.

For a local or `--branch` review the `brief` step first runs each configured
check that has a file form on the changed files and records it. A check that
needs approval raises a question and runs nothing until it is answered; a check
that is declined, did not start or failed is an omission. A merge request runs
no checks. A review with no recorded check says so as a gap.

Before the reviewer starts, an estimate sizes the review. Only a refusal (see
"Review input limits") or an unavailable estimate asks a question: narrow it
(the answer is `--only`/`--exclude` tokens) or skip the review. A headless
session ends `blocked` instead of asking. A change with nothing to review (`nothing-to-review`) asks nothing, in either session: the route ends `done` saying so, and a standalone review leaves no review folder for this run (an empty `reviews/` parent may stay).

## Choosing a target

```sh
ambicode review                 # uncommitted work (the default)
ambicode review --branch        # the branch, against the configured baseline
ambicode review --branch --base origin/release/1.2
```

A merge request is reviewed through the route, `/ambicode:review --mr <url>` (see
"Reviewing a GitLab merge request"): the CLI `ambicode review --mr` needs the diff the
route's `mr-fetch` step saved for a `--task`, and fails `mr-diff-missing` without it.

One target per run. `--branch` and `--mr` are mutually exclusive, and `--base`
is valid only with `--branch` — a merge request carries its own base, start and
head SHAs, and AMBICODE will not substitute a local ref for them. 
Arguments are parsed and checked before anything happens: a conflicting target
exits nonzero without creating a directory or running git.

## Quality review

With no requirement URL, whatever the target, the result is labelled
`quality-review`. It judges the change on its own terms: correctness, security and error paths, duplication,
unjustified complexity, dead surface, and the project policy that applies. It
does **not** establish that the change does what any ticket asked for, and the
result says so in its omissions.

## Requirement-based review

```sh
ambicode review \
  --requirement https://example.atlassian.net/browse/ORD-17 \
  --requirement https://example.atlassian.net/wiki/spaces/ENG/pages/42/Orders \
  --evidence -
```

`--requirement` is the one canonical way a requirement enters a review. It is
repeatable. The result is then labelled `requirement-based`.

On a route (`/ambicode:review`, `investigate`, `plan`, `task`) you only call the MCP tools: while the route has asked for requirements, the hook stores the response of each `mcp__*` or WebFetch call whole (one file per item when a result holds several issues) under
`.ambicode/tasks/<task>/requirements/<key>.<hash>.json` (named by the sanitized key plus an 8-character hash of the key; key, url, retrievedAt, rawHash, content) and `requirements normalize` builds the
envelope from those files. The JSON envelope below is for a standalone `review --evidence`.

**The helper never retrieves anything.** It has no Atlassian client, no
credentials and no MCP connection, by design. Your Claude session holds the MCP
connection, retrieves each URL, and hands the result over as a JSON envelope.
`--evidence -` reads that envelope from standard input; `--evidence <path>`
still reads it from a file if you happen to have one.
The envelope is `{ sources: [{ id, url, title, retrievedAt, content }] }`;
`investigate`, `plan` and `task` follow the same procedure.

**No skill writes an evidence file.** A workflow that hands the same evidence
to two commands — `review`, or `review` again after fixing a finding — pipes it again, so there is nothing to keep alive across
consumers and nothing to remember to delete. Nothing is lost either way:
on a route every captured source (id, url, title, retrieval time, content as readable text) is carried into
the saved review result; the CLI `review --evidence` carries only the sources its `--requirement` URLs name (`result.json` in the review's numbered folder, see "Where a review is saved").

Every `--requirement` URL must have an entry in that envelope with content. A
URL without one **stops the review** (`requirements-not-retrieved`, naming the
URL). On the route the estimate step reports the error (`Review estimate unavailable: ...`):
an interactive session is asked to narrow or skip, a headless one ends `blocked`. It does
not quietly become a quality review: you asked whether the change
meets a requirement, and "the requirement could not be read" is the answer, not
"nothing found". No check looks for requirements that contradict each other.

### Binding an MCP server

`.ambicode/config.yaml` can name the servers:

```yaml
requirements:
  mcps: [atlassian]
```

The first name that matches `jira`, `confluence` or `atlassian` is the
requirements server. While one is bound, a bare issue key as the first word of
an interactive request counts as a requirement; with none, it does not.

## Reviewing a GitLab merge request

```sh
/ambicode:review --mr https://gitlab.example.com/group/sub/project/-/merge_requests/42
```

Give it the full URL, on any GitLab host. The route's first step (`mr-fetch`, which
the `/ambicode:review` prompt hook does not run: it stops there and the message tells
the model to run `route next`, which does) runs `glab mr diff --raw` and `glab api` for the merge request, so `glab` must be
installed and logged in to that host. The diff is written as
`mr-diff.patch` beside `mr-diff.json` (url, head sha, diff refs, title) at the
task directory's root. The merge request's commits and discussions are fetched
too; a failed read is stated in the brief as a gap. If glab fails, the route ends with `mr-fetch-failed` and
glab's own message.

### What it does not do

- **It does not change your working tree or branch.** No stash, no index
  write, no branch switch. It does fetch `refs/merge-requests/<iid>/head` from
  `origin` when the head sha is not in your repository, and adds the head as a
  detached worktree at `steps/checkout` in the task directory. The record step
  removes the worktree; a route exit deletes `steps/` too.
- **It does not run merge request code.** No check runs for a merge request,
  so part 3 says "no check recorded", a gap, not a pass.
- **It does not read files from GitLab.** File content comes from the checkout
  above. If the head cannot be fetched or checked out, the reviewer sees the
  diff alone (`diffOnly` in `mr-diff.json`) and the brief says so.

### What can be missing, and how you find out

The diff is what `glab mr diff` printed. GitLab collapses or
omits very large files in a diff, and nothing in the diff says so.

### Test code is not reviewed

A merge request's own test files are left out by default: `*.spec.*`,
`*.test.*`, `*_test.*`, `*_spec.*`, `*.cy.*`, `test_*.py`, `conftest.py`, and
anything under `__tests__/`, `__mocks__/`, `tests/`, `test/`, `spec/`, `e2e/`
or `cypress/`. The rules are deliberately narrow: `fixtures/` and `testdata/`
are **not** among them, because a silent over-exclusion drops shipped code out
of a review.

What this costs is stated in the result's omissions: whether the tests cover
the change, and whether an assertion was weakened, is unestablished. Pass
`--with-tests` to review them. A local or `--branch` review keeps them, because
there the tests are usually the work you just did.

### Publishing

Merge-request comments are posted only from the review page. The chat route ends
at the read-back and posts nothing. On the page, tick findings, edit their
comment text and press Publish. The page posts one discussion per selected
finding with `glab api -X POST`, body the comment text, position the new path
and line on the fetched head. It writes one record, `publication.json` in the
review folder (finding number, status, discussion id), under `publication.lock`,
and skips findings already posted, so a double submit posts once. One window
remains: if the process dies or glab times out after GitLab took the comment
but before the record is written, the finding reads as unposted or failed, and
posting it again duplicates the comment. A failed post is recorded as failed and
stays pickable. A requirement row that is missed or cannot be verified has its own
checkbox and note; it is posted through the same button as a general merge request
note, recorded in `publication.json` as `r<row>`.

### The review page server

There is one page server per repository, on 127.0.0.1 only. `/` lists every folder
under `.ambicode/reviews/` (title, date, findings, how many are posted), read on
each request, so a review that finishes later appears at once. A review page is
`/r/<review>`. Only a merge-request review has a page; a local or `--branch` review
gets the report file alone. Each merge-request review run prints its login link (valid 24 h, reusable after the browser is closed, kept in `.ambicode/page-links.json` so a restarted server honours it): the first run starts the
server, a later run finds it and registers with it instead of starting another.

- **Port.** `skills.review.pagePort` fixes the port (45831, say, for an ssh
  forward); unset, the OS picks one. When the fixed port is held by something
  that is not this repository's server, that process is left alone, the page uses
  a free port, and a note line follows the link line.
- **Finding the server.** `.ambicode/page.json` (mode 600) holds its port and a
  secret. A later run sends the secret in a header to `POST /register` and gets a
  login link back. A process that does not know the secret answers 403, which is
  how a foreign process on the port is told from the server.
- **Close and Delete.** Close returns to the list. Delete removes only that
  review's folder (`.ambicode/reviews/<review>`), refuses while a publish holds
  the lock, and leaves other reviews, tasks, config and context alone. Posted
  comments stay on the merge request; the record of what was posted is deleted.
  Neither stops the server, not even for the last open review. The Terminate
  button stops it, as do 30 minutes without a request.
- **Trust.** A link becomes a cookie session when opened and stays valid for 24 h; every post needs the
  session, the CSRF token and a same-origin request; the Host header must be the
  loopback name. Anyone who can read `page.json` is the user and can mint links.

## What the reviewer can do

The reviewer is the plugin subagent `ambicode:reviewer`
(`agents/reviewer.md`). It has `Read`, `Grep`, `Glob` and `Write`, and `Write` is
for its `answer.json` in the review folder alone: the guard refuses any other file call it makes. No
MCP, no way to post. Its prompt names a work file that points at `brief.md`, which holds the diff; the code is in the checkout
(for a merge request, the worktree at `steps/checkout`; with none, the reviewer has the diff alone).

A part of the brief stays under 32 KB, what one `Read` returns without cutting. `brief.md` lists
the test files left out (merge request), requirements, commits, discussions, policy rules (each with an `Evidence:` line), the plan
(with `--task`) and the check results first, then the diff. A larger diff
continues in `brief-2.md`, `brief-3.md` and so on, split at file or hunk boundaries, and the
related files follow. The work file names every part and tells the reviewer to read all of them in
order. The diff is never cut for size. The related files are paths, never their content; the reviewer
reads the ones it needs. Each sits under the changed file it is next to or named like, on a
`Compare with:` line below that file's heading; the paths that match no changed file stand in a short
list under "Related files (not in the diff)" after the diff. Every related file, test file, discussion
and commit is listed whole.

Check results reach it as one line per check: `passed`, `did not start` (exit 127, 126 or 9009), or `FAILED` with the exit code, the byte size
and the path of the file holding the check's whole output (`checks/` in the run's directory: `.ambicode/reviews/<slug>/` for `/ambicode:review`, `.ambicode/tasks/<task>/` otherwise), which
the reviewer reads itself. The brief prints only one line of a failed check's output as `last line:`: the last
line of its last 4 KB that contains "error", else the last non-empty line, never the `--- stdout ---` / `--- stderr ---` frame lines (not for a command that did not start). The `check` runs record that line on their ledger entry as `lastLine`, so the brief and the report print the
same text and open no log; an entry recorded before the field existed prints none. Discussions and commits written
by other people sit under headings that say `untrusted, from other people`.

The route does not trust the answer. The reviewer writes the JSON block to
`answer.json` in the review folder; `route next` reads it, validates every
finding against the pinned change and writes the result. The subagent may run
in the background: Claude runs `route next` when it returns. A reviewer that
wrote no answer is recorded as a failed review, not a clean one.

When the reviewer stops, the route checks its answer once for two things code can see: a
changed file with no `files` row, and a `compared` path with no Read call in the reviewer's
transcript. If either list is not empty, the stop is blocked (a `SubagentStop` answer of
`decision: block`) and the reviewer gets the lists as its next input, to fix the answer in its
own context. Nothing is recorded and the route does not advance on that stop. The send-back
happens once per launch: the first stop that finds an answer writes `send-back.json` beside
`answer.json` (`sentBack` says whether it blocked), and no later stop is checked. An unreadable
transcript skips the compared check. The next stop is
recorded as described above, so a file still without a row is `not assessed` and a path still
unread stays the reviewer's word.

## What comes back

Four parts, in this order.

1. **What was reviewed.** Review id, mode, pinned target, measured input,
   the requirements (id, title, url), and one line per
   changed file: `<path>: compared <a>, <b> (the reviewer's account) — <note>`,
   `compared (none)` when the reviewer opened nothing beside it. Code checks
   only that the path is a changed file; what was compared is the reviewer's
   word.
2. **Findings.** Each with risk, confidence, category (one of `correctness`,
   `requirement`, `design`, `naming`, `tests`, `security`, `dependents`,
   `policy`), a validated location, an
   excerpt, a problem, an impact and the reason for its confidence (one sentence each), a suggested comment, and the
   rules or requirements it cites. A finding with `"line": null` is about the
   whole file: it is anchored to the file's first listed line and shown as
   `path whole file`. An optional `assessment` in the answer, the reviewer's
   verdict on the solution as a whole, is printed as its own section between
   parts 1 and 2.
3. **Checks and verification evidence.** Per recorded check: `<key>: exit N  on: <files>`,
   with `FAILED  last line: <text>` after a nonzero exit (the same line the brief prints; left out when the check's ledger entry has no `lastLine`: a pass, a command that did not start, empty output, or an entry recorded before the field), `did not start (exit N)` when the shell could not run the command (`<key>: did not start (exit N)  on: <files>`), or "no check recorded" as a gap.
4. **Omissions, uncertainty and unavailable coverage.** What was excluded and
   why, what the reviewer said it could not assess, and every finding that was
   dropped for being malformed or naming a file or line that is not in the
   change, and each changed file the reviewer gave no `files` row
   (`not assessed: <path>`). It has three
   parts, grouped by the source that produced each line, never by its text:
   the requirements, one row per acceptance point (covered, cannot verify from
   the diff, or missed, with a link to the finding); what needs attention (what
   the reviewer could not assess or declined to follow, dropped refs and
   locations, failed or unrun checks), shown open; and the routine review
   scope (mode, diff source, test code left out, no check recorded), which the
   page folds into a closed details and the read-back into one line.

`review` writes `result.json`, `changed.diff`, `files.txt` and `report.txt` to a numbered review folder (gitignored); the route's
`brief` script adds `brief.md`, and recording the answer adds
`findings.json` and rewrites `result.json` and `report.txt` with the findings. The read-back
step is given the recorded report as a file to read first (a pointer, not the text); the file carries the report's `file://` link, and the read-back prompt asks the model to print it.

### Reading the outcome honestly

**No findings is a valid result and not a clean bill of health.** It means the
reviewer identified nothing material within the scope and material it was given.

**A failed reviewer produced no finding list at all.** If the subagent writes
no answer file, the route records a failed review. If it wrote text that is not a parsable answer, the
route also keeps that text in `rejected-output.txt`. Neither is a review that found nothing.

**A missing or failing check does not block the review.** It narrows what was
verified, which makes the result `partial` and puts the reason in part 4.

**A claim that cannot be verified is dropped alone, with a note.** A finding
that is malformed (an extra key, a `risk` or `confidence` off the list, a
missing field), names a category outside the eight, or sits at a path or line
the pinned change does not contain is dropped, and part 4 names it and the
field at fault. So is a `files` row that is malformed, names a file outside
the change (a test file left out says so) or repeats a path already given, and
so is a `requirementCoverage` row that is malformed. The rest of the answer
stands and the review is `partial`; so is a review with a changed file that has
no `files` row. Nothing
is repaired and no second model call is made. Each dropped finding is kept whole
(its index in the answer, the reason, the reviewer's row as given) in
`rejected-findings.json` in the review folder, also when every finding was
dropped, and part 4 names the file as needing a manual check.

**An answer that leaves nothing validated is an `error`.** If every finding was
dropped,
the finding list is empty and the surviving findings are *not* offered as
validated output. The same holds for an answer that is not JSON or whose
top-level shape is wrong (an unknown key beside `findings`, `files`,
`requirementCoverage`, `coverageNotes` and `assessment`).

**An unknown rule id or requirement is dropped, not fatal.** The finding is
kept without that reference, and part 4 lists one omission per dropped
reference.

## Evidence without a model

`ambicode review` on its own prepares the evidence: target, diff,
requirements and recorded checks. It invokes no reviewer, so its empty `findings`
list means nothing ran, and its status is `partial` with the reason
"reviewer pending". `review --estimate` prints what a review would cost and
writes nothing.

## Where a review is saved

A task's notes live in `.ambicode/tasks/<slug>/`, and each review of the task in its own numbered folder
beside them; nothing is overwritten. A standalone `/ambicode:review` is named after its target
(`mr-<iid>`, `branch-<branch>`, `local-<date>-<time>` for the working tree) and numbers its reviews the same way:

```
.ambicode/tasks/ORD-17/
  plan.md
  notes.md
  reviews/1/result.json, report.txt, ...
  reviews/2/
.ambicode/reviews/mr-2764/
  1/result.json, report.txt, ...
```

An explicit `--task <slug>` names the run. Without it, the `/ambicode:review` route
is named after its target (`mr-<iid>`, `branch-<branch>`, `local-<date>-<time>`); the CLI
`ambicode review` is named by the first `--requirement` id (not for a merge request). Only
`investigate`, `plan` and `task` mint the slug from the request: its issue
key lowercased, else a kebab of the text capped at 48 characters
(`raise-upload-limit`), or `task-<hash8>` when the text has no Latin letters
or digits. A start with the same words reuses the directory. Both directories
use the same slug. A standalone review started with `--task <slug>` hands the reviewer
`.ambicode/tasks/<slug>/plan.md` whole, then the task's latest `investigation_*.md` under an
`## Investigation` heading, in the brief's `## Plan` section; a task with no plan.md adds no section. The whole `.ambicode/` folder is gitignored.

## Review input limits

`skills.review.maxContextBytes` bounds what the model is handed, measured in encoded
UTF-8 bytes before the reviewer is started: the requirements and the patch.

Exceeding it refuses the review and names each measured component. Nothing is
trimmed to fit: not the change, not a requirement.

`--exclude <glob>`, repeatable, and `skills.review.excludePaths` are the way through.
Matching paths join the built-in exclusions: out of the patch and out of every count. `--only <glob>` is its counterpart, for a working
tree holding more than the work in hand: nothing outside it is reviewed, and a
file renamed *into* the selection is in it.

The result's omissions name the patterns and each path they removed, because
the review then covers part of a change and has to read as one. A refusal names
every oversized path at once rather than the first. Narrowing to nothing is
refused (`nothing-to-review`), and so is a target with no changed files at all:
a reviewer is never spent on an empty change.

Whatever a review does not hold is in its omissions: an unread file means "not read", never "nothing there".
