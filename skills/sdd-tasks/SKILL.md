---
name: sdd-tasks
description: Generate an approved-design task plan with test-first slices and measurable completion.
disable-model-invocation: true
---

# SDD Tasks

MCP calls are internal: never ask the user to call a backend tool, and show revisions, hashes, fingerprints, or backend JSON only in explicit debug output.
When a result has a `guide`, read and follow its section.

## Resolve and Restore

1. Internally resolve status. With no feature name, resume the sole incomplete feature or ask the user to select when several exist.
2. Design and requirements must be approved. If durable status says otherwise, present the persisted blocker and make no file change.
3. Load the latest approved compact context before method work. Load an unapproved tasks draft only with full mode and explicit unapproved inclusion.
4. The saved test-case-review choice is authoritative. Ask once only when status has no choice; reuse it on every revision.
5. If status reports an observed artifact identity (orphan or manual edit), read that exact file and incorporate or replace its content before acknowledging its hash.

If host permission blocks the runtime, report a reload/trust or policy blocker; never substitute manual backend steps.

## Method and Artifact Contract

1. Map every requirement and design decision to small, ordered implementation and verification slices.
2. Use unique `### N.M ...` task sections with same-line labels `**Covers:**`, `**Dependencies:**`, `**TDD:**`, `**Affected artifacts:**`, `**Acceptance criteria:**`, and `**Verification:**`.
3. `Covers`, dependencies, and affected artifacts are comma-separated; an empty set is exactly `none`. Dependencies name existing task IDs and must be acyclic.
4. `TDD` is exactly `required` or `not-applicable — <reason>`. Behavioral work uses RED → GREEN → REFACTOR and covers boundaries, errors, transitions, security, migration, and integration.
5. Mark concurrency only for independent slices.

Internally submit the complete Markdown with the exact revision and artifact identity last observed and the persisted review choice; submission is the canonical write. Present the saved path and validation result. A failed validation is a durable draft: load it, revise it, and do not request approval.

## Human Gates

Before the test-case or approval question, if `sdd-jev-check` is available, internally run the JEV `testcases` check; when it asks for a case list, send one, flagged tasks first, and show its line. It never records the checkpoint.

If test-case review is required, present the concrete behavior, boundary, and error cases. Only explicit confirmation records the internal checkpoint for the exact tasks revision and artifact. This is separate from approval.

After validation and any required review, ask **“Approve these implementation tasks?”** Only an unambiguous affirmative answer here or a delegated verdict ([REFERENCE.md](REFERENCE.md)) permits internal approval of the exact reviewed artifact. Never self-approve. Reread status after each checkpoint and approval.

## Specialist Delegation

Route: `planner`, only when a native advisor is required: exactly one compact handoff (`specialistDepth: 1`, ≤2,048 estimated tokens each way), no nesting, retry, or generic child. If unavailable, record one fallback and continue in the parent.

## Output

Return the saved path, traceability, checkpoint choice, validation evidence, the current human decision, and durable blockers. Execution report: mode (inline|sdd-agent; asked|reused|not offered), agents and parallelism, configured model/effort (never unobserved values), fallbacks.

## Optional Reference

Read [REFERENCE.md](REFERENCE.md) only for handoff contents, the task template, sizing, dependency diagrams, checklist, or case-list format.
