---
name: sdd-design
description: Design an approved SDD feature with traceable components, interfaces, risks, and tests.
disable-model-invocation: true
---

# SDD Design

MCP calls are internal: never ask the user to call a backend tool, and show revisions, hashes, fingerprints, or backend JSON only in explicit debug output.
When a result has a `guide`, read and follow its section.

## Resolve and Restore

1. Internally resolve status. If no feature name is supplied, resume the sole incomplete feature or ask the user to select when several exist.
2. Requirements must be approved. If durable status says otherwise, present the persisted blocker and make no file change.
3. Load the latest approved compact context before method work. Load an unapproved design draft only with full mode and explicit unapproved inclusion.
4. If status reports an observed artifact identity (orphan or manual edit), read that exact file and incorporate or replace its content before acknowledging its hash.

If host permission blocks the runtime, report a reload/trust or policy blocker; never substitute manual backend steps.

## Method and Artifact Contract

1. Map every FR/NFR and constraint to a design decision.
2. Define data ownership and flow before components. Choose the simplest fitting architecture and explain trade-offs.
3. Include exact headings `## Requirements Traceability`, `## Architecture and Data Flow`, `## Components and Interfaces`, `## Failure Handling`, and `## Verification`.
4. Give each decision a unique `### D-N: ...` section with same-line labels `**Covers:**`, `**Decision:**`, `**Failure behavior:**`, and `**Verification:**`. `Covers` is a comma-separated list of known requirement IDs.
5. Specify responsibilities, interfaces, invariants, persistence/migration, compatibility, authorization, input boundaries, concurrency, failure behavior, and rollback where relevant.
6. For an unresolved architectural fork, optionally add `## Interface Spike` naming throwaway code under `.spec/specs/<feature>/spike/` and the decision it settled; production code never imports it.

Internally submit the complete Markdown with the exact revision and artifact identity last observed; submission is the canonical write. Present the saved path and validation result. A failed validation is a durable draft: load it, revise it, and do not request approval.

## Human Gate

When validation passes, if `sdd-jev-check` is available, internally run the JEV `design` check and show its line; it never affects approval. Then ask one explicit question: **“Approve this design?”** Only an unambiguous affirmative answer here or a delegated verdict ([REFERENCE.md](REFERENCE.md)) permits internal approval of the exact reviewed revision and artifact. Never self-approve. Reread status after approval and report the persisted outcome.

## Specialist Delegation

Route: `architect`, only when a native advisor is required: exactly one compact handoff (`specialistDepth: 1`, ≤2,048 estimated tokens each way), no nesting, retry, or generic child. If unavailable, record one fallback and continue in the parent.

## Output

Return the canonical saved path, traceable decisions, concise validation evidence, the approval question or persisted approval, and durable blockers. Execution report: mode (inline|sdd-agent; asked|reused|not offered), agents and parallelism, configured model/effort (never unobserved values), fallbacks.

## Optional Reference

Read [REFERENCE.md](REFERENCE.md) only for handoff contents, the exact design shape, component template, checklist, pattern comparison, or interface spike.
