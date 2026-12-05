# Architecture decision records

One short file per decision that a reviewer could reasonably question. Format: [0000-template.md](0000-template.md) (based on Michael Nygard's ADR format).

## When to write one
- Stack and storage choice
- Any spec ambiguity resolved by an assumption that changes behavior (status codes, ID format, validation rules)
- Concurrency approach (transactions, locks, constraints)
- Auth approach
- Any design change forced by a mid-event change request
- Never for trivial choices (naming, folder layout)

## Rules
- Number in order: 0001, 0002, ...
- Never edit an accepted ADR's decision. Write a new one and mark the old one "Superseded by ADR-XXXX".
- Keep each under one page.

## Index
| ADR | Title | Status | Requirements |
|---|---|---|---|
