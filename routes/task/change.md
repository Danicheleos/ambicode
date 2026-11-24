# Implement the change
Launch the `ambicode:implementer` subagent on {work} in the foreground (`run_in_background: false`; the route waits for it): `Implement the work described in {work}. The code is in the checkout.`
When it returns, run nothing: the hook advances the route, and the next step arrives with the checks' result. The code is the implementer's and the checks are the route's, so the record shows one author for each.
