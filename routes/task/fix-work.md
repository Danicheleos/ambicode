# Work brief: fix the findings listed below

| Item below | Do |
|---|---|
| A finding inside the brief that holds in the code | fix it |
| A finding that does not hold when you read the code | leave it; under Gaps: `not reproduced: <why>` |
| A finding outside the brief that your change breaks or blocks | fix it; under `### Cross Boundary` with its cause |
| A finding outside the brief your change does not touch | leave it; under Gaps — the user decides |
| An entry under `## Failing checks` | read the output file it names (head, tail or all) and fix the code it points at; the route re-runs the checks, so do not run them yourself |

- Run no check and no `route next`: the route re-runs the checks on the changed files after you return.

<request>
{request}
</request>
