# Fix the findings
Launch the `ambicode:implementer` subagent on {work} in the foreground (`run_in_background: false`; the route waits for it): `Fix what is described in {work}. The code is in the checkout.`
When it returns, run nothing: the hook advances the route, and the next step arrives with the checks' result.
