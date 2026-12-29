---
name: sdd-review
description: Review a focused change for correctness, regressions, security, and maintainability.
disable-model-invocation: true
---

# Code Review

When status names `code-review` as the next action, tell the user to continue with `sdd-implement`.

## Required Review

1. Establish the exact diff or artifact scope. Read related requirements, design, tests, and local conventions.
2. Verify behavior and error paths from code and focused test evidence; do not infer correctness from style.
3. Review data flow, state transitions, concurrency, resource ownership, compatibility, and boundary conditions.
4. Check authorization, validation, injection, secret handling, sensitive logging, and dependency risk where applicable.
5. Remove false positives and preference-only remarks. Cite each finding with a path and line, triggering scenario, impact, and concrete remediation. Cite a reproducible command or test for each behavioral finding, or label it unconfirmed.
6. Then, if `sdd-jev-check` is available, the parent (never an agent) runs the JEV `security` and `principles` checks on the finding records and changed units. Show each line, note severity disagreements, and report only violated principles with their location. For a PR or branch review, pass its base (`origin/<base-branch>` or a commit SHA) as `baseRef` to judge committed changes; omit `baseRef` for uncommitted changes. Without JEV, keep the model's severity.
7. Rank findings: **critical** (security/data loss), **important** (incorrect behavior/regression), then **minor** (maintainability with real cost).
8. State verification evidence and residual risk. If no findings remain, say so.

Do not edit code unless asked. Never claim a test or security check ran when it did not.

## Specialist Delegation

Route: `reviewer`. Default is inline. Only when SDD agents are installed, ask once per session, in the user's language, "inline or SDD agent for this run?" and reuse the answer.
Agent mode: exactly one compact handoff (`specialistDepth: 1`, ≤2,048 estimated tokens each way), no nesting, retry, or generic child. If unavailable, record one fallback and continue in the parent.

## Output

Return findings first, ordered by severity, then assumptions, verification evidence, and unresolved blockers. Do not echo the reviewed artifact. Execution report: mode (inline|sdd-agent; asked|reused|not offered), agents and parallelism, configured model/effort (never unobserved values), fallbacks.

## Optional Reference

Read [REFERENCE.md](REFERENCE.md) only for handoff contents, language-specific review prompts, severity examples, or the extended checklist.
