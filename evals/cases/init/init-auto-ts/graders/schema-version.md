---
type: regex
pattern: 'schemaVersion:\s*6'
match: contains
target: { source: file, path: .ambicode/config.yaml }
weight: 1
---
