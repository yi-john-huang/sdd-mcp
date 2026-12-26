---
name: sdd-steering
description: Create or update concise project steering from verified repository facts.
disable-model-invocation: true
---

# Project Steering

## Workflow

1. Inspect manifests, source layout, build/test configuration, existing documentation, and current `.spec/steering/`.
2. Distinguish verified facts from assumptions. Do not invent commands, versions, architecture, users, or conventions.
3. Create or update:
   - `product.md`: purpose, users, capabilities, boundaries;
   - `tech.md`: languages, versions, dependencies, architecture, verified commands;
   - `structure.md`: directory roles, naming, module boundaries, test locations.
4. Preserve user-authored guidance and unrelated sections. In update mode, merge precise changes rather than replacing the whole steering tree.
5. Keep guidance project-specific, actionable, non-secret, and concise. Preserve mandatory security guidance; never copy credentials, private environment values, or generated output.
6. Validate every documented path and command against the repository; report uncertain facts as unresolved rather than guessing.

## Specialist Delegation

Route: `planner`, only when a native advisor is required: exactly one compact handoff (`specialistDepth: 1`, ≤2,048 estimated tokens each way), no nesting, retry, or generic child. If unavailable, record one fallback and continue in the parent.

## Output

Return affected steering paths, source evidence used, validation performed, preserved user content, and unresolved blockers. Execution report: mode (inline|project-agent; asked|reused|not offered), agents and parallelism, configured model/effort (never unobserved values), fallbacks.

## Optional Reference

Read [REFERENCE.md](REFERENCE.md) only for handoff contents, document templates or the extended validation checklist.
