---
name: sdd-steering-custom
description: Define scoped custom steering for a verified project convention or domain.
disable-model-invocation: true
---

# Custom Steering

## Required Workflow

1. Define the missing guidance, its audience, and why standard steering is insufficient.
2. Accept `fileName` only as a basename ending in `.md`; reject separators, absolute paths, traversal, control characters, and non-Markdown names.
3. Choose the narrowest inclusion mode:
   - always for genuinely universal project facts;
   - conditional with explicit file globs;
   - manual for rare or specialized guidance.
4. Write purpose, scope, actionable rules, exceptions, and verification steps. Use examples only when they prevent ambiguity.
5. Preserve user-authored content during updates. Never overwrite unrelated steering or weaken mandatory security guidance.
6. Validate conditional globs against intended and unintended paths. Keep secrets and private environment values out of steering.

## Specialist Delegation

Route: `planner`, only when a native advisor is required: exactly one compact handoff (`specialistDepth: 1`, ≤2,048 estimated tokens each way), no nesting, retry, or generic child. If unavailable, record one fallback and continue in the parent.

## Output

Return the contained path, inclusion mode/globs, evidence used, validation results, preserved user content, and blockers. Execution report: mode (inline|project-agent; asked|reused|not offered), agents and parallelism, configured model/effort (never unobserved values), fallbacks.

## Optional Reference

Read [REFERENCE.md](REFERENCE.md) only for handoff contents, templates, glob examples, or sample domain steering.
