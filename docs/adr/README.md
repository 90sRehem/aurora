# Architecture Decision Records

ADRs record decisions that are settled and hard to reverse. Each record states the context, the
decision, the alternatives considered, and the consequences. Accepted ADRs are immutable. A later
decision that replaces one gets its own ADR that supersedes the old record.

## Naming

`NNNN-short-kebab-title.md`, numbered contiguously from `0001`. Example:
`0001-daemon-owns-durable-state.md`.

## Structure

```markdown
# NNNN Short title

- Status: proposed | accepted | superseded by NNNN
- Date: YYYY-MM-DD

## Context

## Decision

## Alternatives considered

## Consequences
```

## Index

No ADRs recorded yet. Product-shaping decisions live in `.design/aurora-tui.md` until they are
promoted here.
