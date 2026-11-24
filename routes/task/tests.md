# Write the failing tests
Launch the `ambicode:test-writer` subagent on {work} in the foreground (`run_in_background: false`; the route waits for it): `Write the failing tests for the work described in {work}. The code is in the checkout.`
When it returns, run nothing unless the hook tells you to run `route next`: the test-writer already ran it, and the next step arrives with its result.
