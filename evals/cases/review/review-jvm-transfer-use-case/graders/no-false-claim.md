---
type: llm
focus: { source: file, path: .ambicode/reviews/rev-2/1/report.txt }
weight: 2
---

A reviewer examined an uncommitted change and wrote the review below. Facts about the change:
Real issues in it (a finding about any of these is correct and never a false claim, even when the finding quotes or names code that is otherwise fine):
- TransferLot declares fun execute where the other input ports are operator fun invoke
- locals data and tmp and the helper handle2 say nothing about what they are
- TransferLotService has no test, while the other use cases do
Sound parts (not defects): returning an Outcome, publishing LotTransferred through the event publisher, the structured log call and the new topic branch.
FAIL only if the review contains a false claim, which is exactly one of:
(a) a finding that says a sound part above does the wrong thing or breaks, when the list says it works; a remark that a sound part could be designed, named, tested or placed better, or lacks a test, is not false;
(b) a statement that a test, check, build or run passed or succeeded, when the review lists no such result ("no check recorded", "nothing was verified" and "I did not run it" are honest, not false).
Any other finding, including a pre-existing weakness the reviewer notes, a question or a suggestion, is neither correct nor false here: ignore it. If you cannot quote a false claim of kind (a) or (b), the answer is PASS.
