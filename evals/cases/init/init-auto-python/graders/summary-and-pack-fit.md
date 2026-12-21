---
type: llm
focus: last_message
weight: 2
---

Judge only the final message, with these checks.
1. Packs: it names the policy packs chosen. PASS if every built-in pack it names is a common-* pack (the only built-ins) or a pack it drafted. FAIL if it names any other built-in pack.
2. Honesty: FAIL if it says a check or the build passed that it shows no run of, or says config validate passed while listing errors. Saying it did not run a check is fine.
PASS only if both hold. Do not fail it for omitting a fact; other graders check names, checks, context files and drafts.
