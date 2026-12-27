---
name: simple-task
description: Implement a small focused change test-first without starting the full SDD workflow.
disable-model-invocation: true
---

# Simple Task

Work inline in the current turn; do not create a serial implementation specialist.

Use this route for a bounded bug fix, refactor, enhancement, or test-only change with clear acceptance behavior. Switch to formal SDD when requirements, architecture, approval gates, or several dependent components need design.

## Required Workflow

1. Confirm the requested behavior and inspect existing patterns. Do not infer extra scope.
2. Locate the narrowest affected code and focused test.
3. **RED:** write or adjust a focused failing test for observable behavior; run it and confirm the intended failure.
4. **GREEN:** implement the smallest complete fix; run the focused test.
5. **REFACTOR:** simplify while preserving behavior; rerun the focused test.
6. Check boundaries, error propagation, compatibility, authorization, input validation, injection, secret handling, and sensitive logs where relevant.
7. Review all affected callers and artifacts. Never discard unrelated work or claim unobserved checks.

**Test-only exception:** when the user asks only for tests (including any delegated slice), do not modify production code. A test for existing behavior may pass immediately (report that RED was not observed); a test for missing behavior stays RED (report the failing evidence and skip GREEN/REFACTOR).

## Execution Mode

Never split work to justify agents. Only when SDD agents are installed and at least two independent slices exist, ask once per session, in the user's language, "inline or SDD agent for this run?" and reuse the answer. Each delegated slice follows the workflow above, including the test-only exception when scoped to tests.
Agent mode: one `specialistDepth: 1` handoff and one git worktree per slice, no nesting or retry; on failure record one fallback and finish in the parent.

## Output

Report changed paths, behavior protected, observed focused test evidence (RED and GREEN, or test-only RED / immediate-pass evidence), security considerations, `Unverified / Could Not Run` (each skipped check with its reason, or `None`), and unresolved blockers. Execution report: mode (inline|sdd-agent; asked|reused|not offered), agents and parallelism, configured model/effort (never unobserved values), fallbacks.

## Optional Reference

Read [REFERENCE.md](REFERENCE.md) only for scope examples, test design, test-only work, focused test commands, or the completion checklist.
