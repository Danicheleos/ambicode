---
type: regex
pattern: '"kind":"review"[^\n]*"stage":"pending"[\s\S]*"kind":"review"[^\n]*"stage":"pending"|"reason":"interrupted","detail":"a new route started"'
match: not_contains
target: { source: file, path: .ambicode/reviews/rev-2/ledger.jsonl }
weight: 1
---
