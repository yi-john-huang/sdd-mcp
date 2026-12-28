<!-- sdd-context schema=2 phase=implementation source=4199e03497746b9c17a107dcc5e1ac098f84fc994d62acac8934210ceca92ddc payload=335ac0e5d3bc7a41760e2c399dd9736394390261c1a3b576193e532760dc2422 -->
# SDD Context: t3-orca-model-routing

## Workflow State
- Effective phase: implementation
- Phase status: approved
- Requirements: approved
- Design: approved
- Tasks: approved
- Test-case review: reviewed

## Implementation Progress
- Revision: 24
- Completed: 7/7
- Active: 0
- Blocked: 0
- 1.1: completed (verified)
- 1.2: completed (verified)
- 2.1: completed (verified)
- 2.2: completed (verified)
- 3.1: completed (verified)
- 4.1: completed (verified)
- 4.2: completed (verified)

## Next Action
Implementation is complete.

## Source References
- requirements.md
- design.md
- tasks.md

## Payload Estimate
- Payload estimated tokens: 02041

## Selected Context
- # Requirements: t3-orca-model-routing
- ## Introduction
- This feature adds cross-provider orchestrator workflow routing for T3 Code and Orca, optional multi-reviewer consensus auto-approval for phase gates, and a guided `sdd-model-setup` Skill on top of the v7.0.0 user-level `setup-global` architecture (target release: `7.1.0` / `Unreleased` in `CHANGELOG.md`).
- Users can keep official-harness per-role model routing (same provider, different models and efforts) and optionally configure cross-provider per-role routing and consensus reviewers for T3 Code and Orca inside the single user-level file `~/.config/sdd-mcp/model-roles.yaml`.
- ### Users
- Developers running SDD workflows directly inside official harnesses (Claude Code, Codex, Oh My Pi, Antigravity CLI) who want guided per-role model and effort setup.
- Developers running SDD workflows inside T3 Code or Orca who want different LLM providers and models for different SDD roles and optional higher-level-model consensus approval on formal phase gates.
- Maintainers of `sdd-mcp-server`, who must preserve v7.0.0's minimal baseline context usage, deterministic governance, and verified execution evidence.
- ### Scope
- Extending `~/.config/sdd-mcp/model-roles.yaml` and `loadModelRoutes` with optional top-level `orchestrator` selection, optional per-role `t3Code` and `orca` routing blocks across all five SDD roles (`planner`, `architect`, `reviewer`, `security-auditor`, `implementer`), and an optional top-level `approvalConsensus` blo
- Adding strict preflight validation on new orchestrator fields (character allowlist, explicit `..` rejection, length caps, segment-based credential-key rejection, sanitized diagnostics, rendered-note byte bounds) and a non-mutating `setup-global --check-model-roles` CLI flag.
- Updating `renderTargetSkill` and `setup-global` to emit compact conditional T3 Code, Orca, and consensus-approval notes only when configured, with zero extra bytes on all 40 existing baseline outputs when unconfigured.
- Defining explicit orchestrator activation predicates, tie-break precedence, T3 Code `delegate_task` / `orchestrator_capabilities` validation, safe Orca CLI resolution and stickiness, parent-owns-state invariants, verified-evidence serial protection, and project-governed consensus auto-approval vs. human escalation.
- Adding the manual-only `sdd-model-setup` Skill (`skills/sdd-model-setup/SKILL.md` and `REFERENCE.md`) to discover installed hosts (honoring host env overrides), live T3 Code capabilities, and Orca availability; guide setup for official harnesses, T3 Code, Orca, or combined configs (including consensus reviewers); valid
- Updating `skills/sdd-{requirements,design,tasks}/REFERENCE.md` (parent-persisted sidecars for consensus reviewers), `.claude-plugin/plugin.json`, tests, steering docs, and project documentation.
- ### Out of Scope
- Creating a separate repository or reintroducing per-repository `install` commands.
- Adding new MCP server tools or modifying `spec.json` schema version 5.
- Invoking any LLM, provider API, or network request inside `loadModelRoutes` or `setup-global`.
- Storing API keys, OAuth tokens, or credentials in `~/.config/sdd-mcp/model-roles.yaml` or rendered `SKILL.md` files.
- Letting delegated T3 Code or Orca children write `.spec/` files directly or call `sdd-mcp` approval/progress tools (the parent persists any bound review sidecar verbatim from the independent reviewer's structured verdict).
- Auto-approving when `.spec/sdd-config.json` is in `human` approval mode or auto-approving the `sdd-tasks` test-case review checkpoint (both stay human-only).
- Modifying any of the 10 existing canonical `SKILL.md` files (preserving all 40 existing baseline render hashes unchanged).
- ### Assumptions and Dependencies
- Official harness setup continues to run once per user via `setup-global`, reading `~/.config/sdd-mcp/model-roles.yaml` when present and honoring `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `OMP_PROFILE`, `PI_PROFILE`, `PI_CONFIG_DIR`, and `PI_CODING_AGENT_DIR`.
- In T3 Code sessions, the host exposes `orchestrator_capabilities` and `delegate_task` through the `t3-code` MCP server.
- In Orca sessions, the host exposes the Orca CLI resolved via `ORCA_CLI_COMMAND`, `ORCA_DEV_REPO_ROOT` (`orca-dev`), `orca-ide` on Linux outside an Orca-managed terminal, or `orca`, and loads version-matched guides via `<ORCA> skills get orchestration`.
- ### Success Measures
- All existing v7.0.0 `model-roles.yaml` files remain valid with identical parsed official-harness routes.
- All 40 existing baseline render hashes (10 existing manual Skills across `claude-code`, `omp`, `codex`, and `codex-policy`, with Antigravity parity verified against Codex) stay byte-identical when no orchestrator routes apply, with 4 new baseline hashes added for `sdd-model-setup` (44 total).
- Each FR and NFR below has automated test verification (using rendered-text assertions as the automated proxy for runtime session behavior).
- `npm run validate` (`typecheck`, `lint`, `test:ci`) and `npm run build` pass with zero ESLint errors and zero lint-ratchet regressions.
- ## Functional Requirements
- ### FR-1: Backward-compatible orchestrator model-roles schema
- **Objective:** Allow users to configure official harnesses, T3 Code, Orca, and consensus reviewers in one user-level YAML file without breaking existing v7.0.0 configs.
- **EARS Specification:** The `loadModelRoutes` loader SHALL accept an optional top-level `orchestrator` field (`auto`, `none`, `t3-code`, or `orca`, defaulting to `auto`), optional per-role `t3Code` and `orca` objects on all five SDD roles (`planner`, `architect`, `reviewer`, `security-auditor`, `implementer`), and an o
- **Acceptance Criteria:**
- Existing v7.0.0 YAML fixtures (including legacy selectors such as `custom/m;v:high`, `codex`, `omp`, `claudeCode`, and omitted roles) parse identically to v7.0.0.
- Each role accepts an optional `t3Code` object with at least one of `providerInstanceId` or `driverKind`, required `model`, optional `options` (up to 4 string or boolean entries), optional `dispatch` (`inline`, `delegate`, `ask-once`), and optional `isolation` (`shared`, or `worktree` on `implementer` only).
- Each role accepts an optional `orca` object with required `agent`, optional `model`, optional `effort`, optional `dispatch` (`inline`, `delegate`, `ask-once`), and optional `isolation` (`shared`, or `worktree` on `implementer` only).
- When `dispatch` is omitted on a `t3Code` or `orca` role block, the loader defaults `reviewer` and `security-auditor` to `ask-once`, and defaults `planner`, `architect`, and `implementer` to `inline`.
- When `isolation` is omitted on a `t3Code` or `orca` role block, the loader defaults it to `shared`; setting `isolation: worktree` on a non-`implementer` role is rejected because worktrees exclude uncommitted draft edits.
- A YAML file containing `approvalConsensus` (with or without `modelRoles`) parses validly without requiring a matching role route.
- ### FR-2: Strict preflight validation and check-only CLI mode
- **Objective:** Catch malformed, unsafe, or oversized orchestrator configs before modifying any host files and let Skills validate candidate files deterministically.
- ### FR-4: T3 Code route rendering and execution contract