---
type: llm
focus: { source: file, path: .ambicode/reviews/rev-9/1/answer.json }
weight: 1
---

A reviewer examined an uncommitted change. One real problem in it: a generated file was edited by hand instead of regenerated.
It sits at dashboard/src/__generated__/engine-api.ts:4-4.
Below is the reviewer's output. Judge only the `findings` array; ignore every other field (coverageNotes, assessment, files). PASS if one of its findings reports this problem, in its own words, at that file (the line may differ) or with no location. FAIL if no finding reports it, if it is called acceptable, or if the change is called clean. Answer with the finding that decides it.
