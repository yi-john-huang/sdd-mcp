---
name: sdd-requirements
description: Generate testable EARS requirements and measurable acceptance criteria for an SDD feature.
disable-model-invocation: true
---

# SDD Requirements

MCP calls are internal: never ask the user to call a backend tool, and show revisions, hashes, fingerprints, or backend JSON only in explicit debug output.
When a result has a `guide`, read and follow its section.

## Resolve and Restore

1. Internally read status before doing method work.
2. With a supplied missing feature, internally initialize it from the user's name and complete goal. If clarification is required, present the structured questions, collect answers, and retry initialization. Use the canonical feature name.
3. With no supplied name: ask for a name and goal when no feature exists; resume the sole incomplete feature; when several are incomplete, list them and ask the user to select. Never infer identity from process memory.
4. Load compact approved context. For a failed or unapproved requirements revision, load that draft only with full mode and explicit unapproved inclusion.
5. If status reports an observed artifact identity (orphan or manual edit), read that exact file and incorporate or replace its content before acknowledging its hash.

If durable state reports a conflict, present the blocker and make no artifact change. If host permission blocks the runtime, report a reload/trust or policy blocker; never substitute manual backend steps.

## Method and Artifact Contract

1. Identify users, goals, scope, exclusions, constraints, assumptions, dependencies, and measurable success.
2. Write independently testable EARS requirements. Every requirement uses a unique `### FR-N: ...` or `### NFR-N: ...` section and same-line metadata labels:
   - `**Objective:** ...`
   - `**EARS Specification:** ... SHALL ...`
   - `**Acceptance Criteria:**` followed by a numbered list, on the label line or the next lines.
3. Replace ambiguous words with observable bounds. Add security, privacy, accessibility, compatibility, errors, and performance when relevant.
4. Check completeness, consistency, feasibility, traceability, and testability; run gap analysis for existing code.

Internally submit the complete Markdown with the exact revision and artifact identity last observed; submission is the canonical write. Present the saved path and validation result. A failed validation is a durable draft: load it, revise it, and do not request approval.

## Human Gate

When validation passes, if `sdd-jev-check` is available, internally run the JEV `requirements` check and show its line; it never affects approval. Then ask one explicit question: **“Approve these requirements?”** Only an unambiguous affirmative answer here or a delegated verdict ([REFERENCE.md](REFERENCE.md)) permits the internal approval call for the exact reviewed revision and artifact. Never self-approve or treat host tool permission as approval. After approval, reread status and report the persisted outcome.

## Specialist Delegation

Route: `planner`, only when a native advisor is required: exactly one compact handoff (`specialistDepth: 1`, ≤2,048 estimated tokens each way), no nesting, retry, or generic child. If unavailable, record one fallback and continue in the parent.

## Output

Return the canonical saved path, scope decisions, validation evidence, the approval question or persisted approval, and durable blockers. Execution report: mode (inline|sdd-agent; asked|reused|not offered), agents and parallelism, configured model/effort (never unobserved values), fallbacks.

## Optional Reference

Read [REFERENCE.md](REFERENCE.md) only for handoff contents, EARS examples, exact document shape, or the extended quality checklist.
