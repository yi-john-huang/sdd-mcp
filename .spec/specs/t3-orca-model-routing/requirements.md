# Requirements: t3-orca-model-routing

## Introduction

This feature adds cross-provider orchestrator workflow routing for T3 Code and Orca, optional multi-reviewer consensus auto-approval for phase gates, and a guided `sdd-model-setup` Skill on top of the v7.0.0 user-level `setup-global` architecture (target release: `7.1.0` / `Unreleased` in `CHANGELOG.md`).

Users can keep official-harness per-role model routing (same provider, different models and efforts) and optionally configure cross-provider per-role routing and consensus reviewers for T3 Code and Orca inside the single user-level file `~/.config/sdd-mcp/model-roles.yaml`.

### Users

- Developers running SDD workflows directly inside official harnesses (Claude Code, Codex, Oh My Pi, Antigravity CLI) who want guided per-role model and effort setup.
- Developers running SDD workflows inside T3 Code or Orca who want different LLM providers and models for different SDD roles and optional higher-level-model consensus approval on formal phase gates.
- Maintainers of `sdd-mcp-server`, who must preserve v7.0.0's minimal baseline context usage, deterministic governance, and verified execution evidence.

### Scope

- Extending `~/.config/sdd-mcp/model-roles.yaml` and `loadModelRoutes` with optional top-level `orchestrator` selection, optional per-role `t3Code` and `orca` routing blocks across all five SDD roles (`planner`, `architect`, `reviewer`, `security-auditor`, `implementer`), and an optional top-level `approvalConsensus` block for T3 Code and Orca phase approvals.
- Adding strict preflight validation on new orchestrator fields (character allowlist, explicit `..` rejection, length caps, segment-based credential-key rejection, sanitized diagnostics, rendered-note byte bounds) and a non-mutating `setup-global --check-model-roles` CLI flag.
- Updating `renderTargetSkill` and `setup-global` to emit compact conditional T3 Code, Orca, and consensus-approval notes only when configured, with zero extra bytes on all 40 existing baseline outputs when unconfigured.
- Defining explicit orchestrator activation predicates, tie-break precedence, T3 Code `delegate_task` / `orchestrator_capabilities` validation, safe Orca CLI resolution and stickiness, parent-owns-state invariants, verified-evidence serial protection, and project-governed consensus auto-approval vs. human escalation.
- Adding the manual-only `sdd-model-setup` Skill (`skills/sdd-model-setup/SKILL.md` and `REFERENCE.md`) to discover installed hosts (honoring host env overrides), live T3 Code capabilities, and Orca availability; guide setup for official harnesses, T3 Code, Orca, or combined configs (including consensus reviewers); validate a private temporary candidate before backing up and replacing `~/.config/sdd-mcp/model-roles.yaml`; and apply via `setup-global`.
- Updating `skills/sdd-{requirements,design,tasks}/REFERENCE.md` (parent-persisted sidecars for consensus reviewers), `.claude-plugin/plugin.json`, tests, steering docs, and project documentation.

### Out of Scope

- Creating a separate repository or reintroducing per-repository `install` commands.
- Adding new MCP server tools or modifying `spec.json` schema version 5.
- Invoking any LLM, provider API, or network request inside `loadModelRoutes` or `setup-global`.
- Storing API keys, OAuth tokens, or credentials in `~/.config/sdd-mcp/model-roles.yaml` or rendered `SKILL.md` files.
- Letting delegated T3 Code or Orca children write `.spec/` files directly or call `sdd-mcp` approval/progress tools (the parent persists any bound review sidecar verbatim from the independent reviewer's structured verdict).
- Auto-approving when `.spec/sdd-config.json` is in `human` approval mode or auto-approving the `sdd-tasks` test-case review checkpoint (both stay human-only).
- Modifying any of the 10 existing canonical `SKILL.md` files (preserving all 40 existing baseline render hashes unchanged).

### Assumptions and Dependencies

- Official harness setup continues to run once per user via `setup-global`, reading `~/.config/sdd-mcp/model-roles.yaml` when present and honoring `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `OMP_PROFILE`, `PI_PROFILE`, `PI_CONFIG_DIR`, and `PI_CODING_AGENT_DIR`.
- In T3 Code sessions, the host exposes `orchestrator_capabilities` and `delegate_task` through the `t3-code` MCP server.
- In Orca sessions, the host exposes the Orca CLI resolved via `ORCA_CLI_COMMAND`, `ORCA_DEV_REPO_ROOT` (`orca-dev`), `orca-ide` on Linux outside an Orca-managed terminal, or `orca`, and loads version-matched guides via `<ORCA> skills get orchestration`.

### Success Measures

- All existing v7.0.0 `model-roles.yaml` files remain valid with identical parsed official-harness routes.
- All 40 existing baseline render hashes (10 existing manual Skills across `claude-code`, `omp`, `codex`, and `codex-policy`, with Antigravity parity verified against Codex) stay byte-identical when no orchestrator routes apply, with 4 new baseline hashes added for `sdd-model-setup` (44 total).
- Each FR and NFR below has automated test verification (using rendered-text assertions as the automated proxy for runtime session behavior).
- `npm run validate` (`typecheck`, `lint`, `test:ci`) and `npm run build` pass with zero ESLint errors and zero lint-ratchet regressions.

## Functional Requirements

### FR-1: Backward-compatible orchestrator model-roles schema
**Objective:** Allow users to configure official harnesses, T3 Code, Orca, and consensus reviewers in one user-level YAML file without breaking existing v7.0.0 configs.
**EARS Specification:** The `loadModelRoutes` loader SHALL accept an optional top-level `orchestrator` field (`auto`, `none`, `t3-code`, or `orca`, defaulting to `auto`), optional per-role `t3Code` and `orca` objects on all five SDD roles (`planner`, `architect`, `reviewer`, `security-auditor`, `implementer`), and an optional top-level `approvalConsensus` object (with optional `modelRoles` so consensus-only configs are valid), while preserving existing v7.0.0 parsing rules unchanged for legacy scalar, `codex`, `omp`, and `claudeCode` entries.
**Acceptance Criteria:**
1. Existing v7.0.0 YAML fixtures (including legacy selectors such as `custom/m;v:high`, `codex`, `omp`, `claudeCode`, and omitted roles) parse identically to v7.0.0.
2. Each role accepts an optional `t3Code` object with at least one of `providerInstanceId` or `driverKind`, required `model`, optional `options` (up to 4 string or boolean entries), optional `dispatch` (`inline`, `delegate`, `ask-once`), and optional `isolation` (`shared`, or `worktree` on `implementer` only).
3. Each role accepts an optional `orca` object with required `agent`, optional `model`, optional `effort`, optional `dispatch` (`inline`, `delegate`, `ask-once`), and optional `isolation` (`shared`, or `worktree` on `implementer` only).
4. When `dispatch` is omitted on a `t3Code` or `orca` role block, the loader defaults `reviewer` and `security-auditor` to `ask-once`, and defaults `planner`, `architect`, and `implementer` to `inline`.
5. When `isolation` is omitted on a `t3Code` or `orca` role block, the loader defaults it to `shared`; setting `isolation: worktree` on a non-`implementer` role is rejected because worktrees exclude uncommitted draft edits.
6. A YAML file containing `approvalConsensus` (with or without `modelRoles`) parses validly without requiring a matching role route.

### FR-2: Strict preflight validation and check-only CLI mode
**Objective:** Catch malformed, unsafe, or oversized orchestrator configs before modifying any host files and let Skills validate candidate files deterministically.
**EARS Specification:** IF a model-roles YAML file contains duplicate keys, unknown top-level or role keys, unknown roles, invalid `orchestrator`/`dispatch`/`isolation` values, invalid or oversized orchestrator identifiers, `..` traversal segments, reserved reviewer name `jev`, credential-bearing option keys, non-primitive or oversized `t3Code.options`, or any rendered orchestrator or consensus note exceeding its byte cap, THEN `loadModelRoutes` SHALL reject the file with a sanitized `CliUsageError` before any host file is touched; AND WHEN `setup-global` is invoked with `--check-model-roles`, the CLI SHALL validate the resolved model-roles configuration without spawning subprocesses or writing host files.
**Acceptance Criteria:**
1. New orchestrator identifiers (`providerInstanceId`, `driverKind`, `model`, `agent`) match `^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$` AND fail an explicit check if they contain `..` (rejecting traversal, whitespace, control chars, quotes, backticks, and shell metacharacters `; | & $`); `orca.effort` matches `^[a-z0-9_-]{1,16}$`; `t3Code.options` allows at most 4 entries with keys matching `^[A-Za-z][A-Za-z0-9_-]{0,31}$` and string values matching `^[A-Za-z0-9._-]{1,32}$` (with no `..`) or boolean; consensus reviewer `name` matches `^[a-z0-9][a-z0-9._-]{0,39}$`, rejects `..`, and rejects the reserved name `jev`.
2. Credential-bearing option keys are rejected using case-insensitive whole-key or segment matching (splitting on `_`, `-`, and camelCase boundaries) against `key`, `token`, `secret`, `password`, `passwd`, `credential`, `credentials`, `auth`, `pat`, `cookie`, and `bearer`, so keys like `apiKey` or `auth_token` fail while harmless keys like `compatMode` pass.
3. Unit tests verify rejection of duplicate keys (with sanitized error messages that do not echo raw source values), unknown roles (including retired `tdd-guide`), unknown keys, missing required fields (`providerInstanceId`/`driverKind` or `model` on `t3Code`; `agent` on `orca`), `isolation: worktree` on non-`implementer` roles, and oversized routes exceeding NFR-1 byte caps (rejected without truncation).
4. `setup-global --check-model-roles` handles all three cases cleanly: (a) absent default `~/.config/sdd-mcp/model-roles.yaml` exits 0 reporting built-in defaults; (b) explicit `--model-roles <file>` or present default validates and exits 0 on valid input or non-zero on invalid input; (c) combined with `--target <host>`, validates `--target` and still performs zero writes and zero subprocess calls (skipping `omp config path`).
5. Setting `orchestrator: t3-code` (or `orca`) when no role or consensus entry configures that orchestrator succeeds with a clear warning notice rather than failing.
6. Invalid `--model-roles` during normal `setup-global` fails before locking or modifying any target host directory.

### FR-3: Zero-overhead rendering for official-harness-only installs
**Objective:** Keep v7.0.0 baseline context size unchanged for users who do not configure T3 Code or Orca.
**EARS Specification:** WHILE no active `t3Code`, `orca`, or `approvalConsensus` route applies to a Skill (because none is configured for it or top-level `orchestrator` is `none`), `renderTargetSkill` SHALL preserve all 40 existing baseline render outputs byte-identical to v7.0.0, and `setup-global` SHALL preserve generated agents, `sdd-skill-routing.js`, and Codex `openai.yaml` byte-identical to v7.0.0.
**Acceptance Criteria:**
1. All 10 existing canonical `SKILL.md` files stay byte-unchanged; all 40 existing hashes in `workflow-skill-render-baseline.json` (10 Skills across `claude-code`, `omp`, `codex`, and `codex-policy`, with Antigravity parity verified against Codex) stay unchanged, and 4 new baseline entries are added for `sdd-model-setup` (44 total).
2. When `orchestrator: none` is set in a YAML file that also defines `t3Code`, `orca`, or `approvalConsensus` blocks, `renderTargetSkill` emits no orchestrator or consensus notes.
3. Skills without a mapped role (`sdd-commit`, `sdd-correct`, `sdd-model-setup`, `output-clarity-ladder`) never receive orchestrator role notes, and non-phase skills never receive consensus-approval notes.
4. Generated agents, OMP `sdd-skill-routing.js`, and Codex `openai.yaml` remain byte-identical to v7.0.0 when only orchestrator or consensus fields change.

### FR-4: T3 Code route rendering and execution contract
**Objective:** Enable deterministic, cross-provider SDD role delegation inside T3 Code without runtime YAML lookup overhead.
**EARS Specification:** WHEN a Skill's mapped role has a configured `t3Code` route and `orchestrator` is `auto` or `t3-code`, `renderTargetSkill` SHALL append a compact conditional T3 Code execution note (pointing to `../sdd-model-setup/REFERENCE.md` for full protocol) that maps the SDD role to top-level `delegate_task` `role` and `isolation`, passes `providerInstanceId`/`driverKind`, `model`, and `options` under `target`, places `specialistDepth: 1` and the `<= 2,048` estimated-token return contract in the `task` prompt text, requires verifying `canRunChildTask`, `canRunCrossProviderChildTask`, `constraints`, `model`, and `options` once per thread via `orchestrator_capabilities`, and forbids silently switching providers or falling back unasked on unavailability.
**Acceptance Criteria:**
1. SDD roles map to top-level `delegate_task.role` values: `planner` -> `research`, `architect` -> `design`, `reviewer` -> `review`, `security-auditor` -> `review`, `implementer` -> `implementation`; `isolation` is a top-level `delegate_task` field, while `providerInstanceId`/`driverKind`, `model`, and `options` sit under `target`.
2. `dispatch: ask-once` instructs asking once per session before delegating; `dispatch: delegate` instructs delegating directly when T3 Code is active; `dispatch: inline` instructs running inline unless the user explicitly asks to use the configured T3 route.
3. Rendered text instructs putting `specialistDepth: 1` and the compact return contract (`<= 2,048` estimated tokens: summary, decisions, changed paths or commit ref, evidence, blockers) in the `task` prompt, never silently switching providers/models on error, reporting mode `t3-delegate`, provider/model/options, isolation, and any fallback in the execution report, and citing `../sdd-model-setup/REFERENCE.md`.
4. Rendered `codex` and `antigravity` `SKILL.md` outputs remain byte-identical to each other for any valid `ModelRoutes`.

### FR-5: Orca route rendering and execution contract
**Objective:** Enable cross-provider SDD role delegation inside Orca using Orca's own version-matched orchestration guide with safe executable resolution.
**EARS Specification:** WHEN a Skill's mapped role has a configured `orca` route and `orchestrator` is `auto` or `orca`, `renderTargetSkill` SHALL append a compact conditional Orca execution note (pointing to `../sdd-model-setup/REFERENCE.md` for full protocol) naming the configured `agent`, optional `model`, optional `effort`, `dispatch`, and `isolation`, instructing the parent to resolve the Orca executable once per session (`ORCA_CLI_COMMAND`, else `orca-dev` under `ORCA_DEV_REPO_ROOT`, else `orca-ide` on Linux outside an Orca terminal, else `orca`, never bare `orca` on Linux outside an Orca terminal), reuse that executable and stop with its exact error without falling through once Orca is active, load `<ORCA> skills get orchestration`, and dispatch one worker with `specialistDepth: 1`, compact return summary (`<= 2,048` estimated tokens), and no silent fallback.
**Acceptance Criteria:**
1. Rendered Orca notes include only the fields configured (`agent`, optional `model`, optional `effort`, `dispatch`, `isolation`) and never hardcode unverified Orca CLI subcommand flags.
2. Rendered text states the exact executable resolution order, forbids bare `orca` on Linux outside an Orca-managed terminal, requires reusing the resolved executable and stopping without fall-through on active errors (while a failed initial detection probe means Orca is not active), requires loading `<ORCA> skills get orchestration`, and requires reporting mode `orca-worker`, agent/model/effort, isolation, and any fallback.
3. When `orchestrator: t3-code` is set, Orca notes are omitted; when `orchestrator: orca` is set, T3 Code notes are omitted; when `orchestrator: auto` is set and both are configured, both conditional notes appear with explicit T3-first precedence.

### FR-6: Detection predicates, precedence, parent-owns-state, and verified-evidence safety
**Objective:** Make standalone and orchestrated execution unambiguous while preserving durable `.spec/` ownership, existing canonical Skill hashes, and verified RED->GREEN evidence.
**EARS Specification:** WHILE a workflow Skill runs, it SHALL apply explicit orchestrator activation predicates and precedence (`orchestrator: auto` selects T3 Code when `delegate_task` and `orchestrator_capabilities` are available and configured, else Orca when `ORCA_CLI_COMMAND` or `ORCA_TERMINAL_HANDLE` is set or `<ORCA> status --json` succeeds and Orca is configured, else the official-harness route), SHALL keep the parent as the sole writer under `.spec/` and sole caller of `sdd-mcp` tools, SHALL enforce strictly serial parent execution for `sdd-implement` whenever the effective evidence mode reported by status is `verified` (via the rendered `implementer` orchestrator note, without editing canonical `skills/sdd-implement/SKILL.md`), and SHALL allow delegated `implementer` slices only when effective evidence mode is `self-reported` or inside `simple-task` (requiring `worktree` isolation for 2+ parallel slices).
**Acceptance Criteria:**
1. Rendered Skill notes explicitly state that an active orchestrator route overrides the base inline/native-agent instruction for that Skill, while sessions with no active orchestrator ignore conditional orchestrator notes and run the official-harness route unchanged (verified by rendered-text unit tests).
2. Rendered Skill notes state that delegated specialists return a compact summary plus changed paths or a commit/branch reference (`<= 2,048` estimated tokens, never raw diffs) to the parent, and never write `.spec/` or call `sdd-mcp` directly.
3. Canonical `skills/sdd-implement/SKILL.md` stays byte-unchanged; rendered `implementer` orchestrator notes explicitly require serial parent execution whenever effective evidence mode is `verified` (honoring `SDD_EVIDENCE_MODE` overrides via status), allowing delegated `implementer` slices only in `self-reported` mode or `simple-task` and requiring `worktree` isolation when 2+ parallel slices run concurrently.
4. When an active orchestrator's configured model, provider, or agent is unavailable or constrained, the Skill reports the error and stops without silently switching providers or falling back inline unasked.

### FR-7: Guided `sdd-model-setup` Skill for discovery and configuration
**Objective:** Let users configure same-provider official-harness models, cross-provider T3 Code or Orca models, and user-designated consensus reviewers through one guided Skill.
**EARS Specification:** The package SHALL ship a manual-only canonical Skill at `skills/sdd-model-setup/SKILL.md` with an on-demand `skills/sdd-model-setup/REFERENCE.md`, registered in `.claude-plugin/plugin.json` and installed by `setup-global` for all four targets, that discovers existing config, installed hosts (honoring host env overrides), live T3 Code capabilities, and Orca availability, and guides configuration for official harnesses, T3 Code, Orca, or combined setups including optional consensus reviewers.
**Acceptance Criteria:**
1. `skills/sdd-model-setup/SKILL.md` sets `disable-model-invocation: true`, starts its `description` with an allowed canonical verb (`Define`) within 140 bytes, links to `REFERENCE.md`, and is listed in `.claude-plugin/plugin.json` and `canonical-assets.test.ts`.
2. Discovery inspects `~/.config/sdd-mcp/model-roles.yaml`, installed hosts honoring `CLAUDE_CONFIG_DIR`, `CODEX_HOME` (with Codex skills in `~/.agents/skills`), OMP discovery/fallback paths, and `~/.gemini/config`, live T3 Code `orchestrator_capabilities` (enabled providers, models, and provider-specific option IDs), and Orca availability using safe executable resolution.
3. Setup guides choosing scope (official harness, T3 Code, Orca, or combined) and offers three defined presets (`Balanced`: higher-reasoning model for advisor roles and faster model for `implementer`; `Cross-Provider Review`: distinct provider for `reviewer`/`security-auditor` and optional `approvalConsensus` vs. `implementer`; `Max Quality`: top-tier model across all 5 roles) plus custom per-role picks and optional `approvalConsensus` setup (including explaining the matching `.spec/sdd-config.json` `approval.mode: "delegated-reviewer"` and `approval.reviewers` project opt-in required for auto-approval).
4. For official harnesses, the Skill guides same-provider model and effort choices for Claude Code, Codex, and OMP, explicitly notes Antigravity CLI's native `model: inherit` limit, and recommends T3 Code or Orca for per-role routing on Antigravity.
5. `REFERENCE.md` holds the shared T3 Code / Orca / consensus runtime protocol, complete YAML examples (official-only, T3 Code, Orca, combined with `approvalConsensus`), and marks provider option tables (`effort`, `reasoningEffort`, `thought_level`) as illustrative examples while naming the live catalog as the source of truth.

### FR-8: Safe candidate validation, confirmation, persistence, and apply in `sdd-model-setup`
**Objective:** Prevent invalid candidates from clobbering a user's working `~/.config/sdd-mcp/model-roles.yaml` or touching host files without confirmation.
**EARS Specification:** WHEN the user finishes selecting routes in `sdd-model-setup`, the Skill SHALL preserve untouched existing YAML sections, write the proposed YAML to a private temporary candidate file (mode `0600`, removed after use), validate it via `setup-global --check-model-roles --model-roles <candidate>`, show the 5-role (and consensus) summary table and validated YAML for explicit user confirmation, back up any existing `~/.config/sdd-mcp/model-roles.yaml` to `~/.config/sdd-mcp/model-roles.yaml.bak` before replacing it, and apply via `setup-global` (all targets or the chosen `--target`) while reporting updated paths and host reload reminders.
**Acceptance Criteria:**
1. The Skill writes the candidate to a private temporary file (`0600`) and validates it with `setup-global --check-model-roles --model-roles <candidate>` before replacing `~/.config/sdd-mcp/model-roles.yaml`; if validation fails, the live file is untouched, the Skill reports the sanitized error, corrects the candidate, re-validates, and re-confirms with the user before writing, removing the temp file afterward.
2. The Skill preserves existing keys/hosts in `~/.config/sdd-mcp/model-roles.yaml` that the user did not change and copies an existing live file to `~/.config/sdd-mcp/model-roles.yaml.bak` before overwriting.
3. The Skill runs `setup-global` only after explicit user confirmation and validation exit 0, and reports installed/unchanged host paths, preserved conflicts, and host reload reminders (such as restarting OMP for its updated `sdd-skill-routing.js`).
4. The Skill never reads, prints, or stores API keys, tokens, or secrets in `~/.config/sdd-mcp/model-roles.yaml`.

### FR-9: Documentation and consistency alignment
**Objective:** Keep all documentation, steering files, manifest entries, and automated consistency checks aligned with 12 Skills, `--check-model-roles`, T3/Orca routing, and consensus approval.
**EARS Specification:** Project documentation and steering files SHALL document the extended `~/.config/sdd-mcp/model-roles.yaml` schema (`orchestrator`, `t3Code`, `orca`, `approvalConsensus`), `setup-global --check-model-roles`, T3 Code and Orca orchestration routes, consensus approval governance, and the `sdd-model-setup` Skill across `docs/MODEL-ROUTING.md`, `docs/WORKFLOW.md`, `docs/INSTALL-GUIDE.md`, `docs/QUICK-GUIDE.md`, `ARCHITECTURE.md`, `README.md`, `AGENTS.md`, `DEPLOYMENT.md`, `.spec/steering/product.md`, `.spec/steering/tech.md`, `.spec/steering/structure.md`, `skills/sdd-{requirements,design,tasks}/REFERENCE.md`, and `CHANGELOG.md`, while preserving historical v7.0.0 counts in `docs/OPTIMIZATION-v7.md`.
**Acceptance Criteria:**
1. `docs/MODEL-ROUTING.md` documents the full `orchestrator`, `t3Code`, `orca`, and `approvalConsensus` schema, T3 role mapping, Orca safe CLI resolution, precedence rules, consensus governance, and `sdd-model-setup`.
2. All count-checked documents (`README.md`, `AGENTS.md`, `DEPLOYMENT.md`, `ARCHITECTURE.md`, `docs/WORKFLOW.md`, `docs/INSTALL-GUIDE.md`, `docs/QUICK-GUIDE.md`, `.spec/steering/product.md`, `.spec/steering/tech.md`, `.spec/steering/structure.md`) reflect 12 Skills (11 manual-only plus `output-clarity-ladder`) and `setup-global --check-model-roles`; `docs/OPTIMIZATION-v7.md` keeps "11 Skills" as historical v7.0.0 data.
3. `skills/sdd-requirements/REFERENCE.md`, `skills/sdd-design/REFERENCE.md`, and `skills/sdd-tasks/REFERENCE.md` align with parent-persisted bound sidecars for consensus reviewers.
4. `CHANGELOG.md` adds an `Unreleased` entry (for target `7.1.0`) summarizing the new features, and `src/__tests__/unit/cli/documentation-consistency.test.ts` is updated and passes.

### FR-10: Project-governed multi-reviewer consensus approval for T3 Code and Orca phase gates
**Objective:** Let T3 Code and Orca phase workflows auto-approve a validated spec revision when the parent and user-designated higher-level reviewer model(s) reach unanimous consensus under a committed project delegated-reviewer policy, while escalating every disagreement or non-delegated project to the human.
**EARS Specification:** WHEN `approvalConsensus` is configured for the active orchestrator (`t3Code` or `orca`) and covers the active phase (`requirements`, `design`, or `tasks`), `renderTargetSkill` SHALL append a compact conditional consensus-gate note to that phase Skill instructing the parent to verify reviewer availability via FR-4/FR-5 checks, dispatch all configured reviewers in parallel (`specialistDepth: 1`, read-only, `isolation: shared`) on the exact submitted revision and artifact SHA-256, validate every returned JSON verdict (`reviewer`, `phase`, `revision`, `artifact_sha256`, `verdict`, `blockingFindings`), auto-approve ONLY when parent and every configured reviewer return unanimous `approve` with zero blocking findings AND `.spec/sdd-config.json` sets `approval.mode: "delegated-reviewer"` with every configured reviewer `name` listed in `approval.reviewers` (persisting each bound sidecar verbatim and submitting the first configured reviewer/sidecar pair to `sdd-approve`), and otherwise present all verdicts and ask the human.
**Acceptance Criteria:**
1. `approvalConsensus` accepts optional `phases` (nonempty subset of `requirements`, `design`, `tasks`, default all three) and optional `t3Code` (1–4 entries) / `orca` (1–4 entries) reviewer arrays, requiring at least one non-empty reviewer array: each `t3Code` entry has `name`, at least one of `providerInstanceId`/`driverKind`, `model`, and optional `options` (no `dispatch`/`isolation`); each `orca` entry has `name`, `agent`, optional `model`, and optional `effort` (no `dispatch`/`isolation`); `name` is unique within each array, matches `^[a-z0-9][a-z0-9._-]{0,39}$` with no `..`, and rejects reserved name `jev`.
2. The user designates which higher-level models appear in `approvalConsensus` (the loader does not rank models); execution reports list each reviewer's configured provider/agent and model.
3. Rendered phase Skills (`sdd-requirements`, `sdd-design`, `sdd-tasks`) include the conditional consensus-gate note only when `approvalConsensus` covers that phase and its orchestrator is enabled by `orchestrator`; consensus-only configs render without requiring a role route.
4. Rendered consensus instructions require parallel read-only dispatch of all configured reviewers, require verifying every returned JSON verdict's `reviewer`, `phase`, `revision`, `artifact_sha256`, `verdict`, and `blockingFindings`, forbid inline self-review fallback, require escalating every `reject`, missing/malformed/stale verdict, reviewer error, or disagreement to the human, and keep the `sdd-tasks` test-case review checkpoint human-only.
5. When `.spec/sdd-config.json` enables `approval.mode: "delegated-reviewer"` and lists every configured reviewer `name` in `approval.reviewers`, unanimous approval causes the parent to write every reviewer's bound sidecar `.spec/specs/<feature>/review/<name>-<phase>-r<revision>.json` verbatim and call `sdd-approve` once with the first configured reviewer of the active orchestrator as `approvedBy` and its `reviewSidecar` (retaining all sidecars on disk; server binds that submitted pair while Skill instructions enforce unanimity across all reviewers).
6. When `.spec/sdd-config.json` has `approval.mode: "human"` (or omits any configured reviewer `name` from `approval.reviewers`), consensus results are advisory only: the parent never calls `sdd-approve` automatically and asks the human approval question with all verdicts shown.

## Non-Functional Requirements

### NFR-1: Context and asset size bounds
**Objective:** Preserve v7.0.0's minimal token footprint across Skills and rendered host files with enforceable, prototype-measured limits.
**EARS Specification:** The `skills/sdd-model-setup/SKILL.md` file SHALL stay at or below 2,500 UTF-8 bytes, every manual Skill file SHALL stay at or below 4,000 UTF-8 bytes with `description` at or below 140 bytes, total manual `SKILL.md` bytes SHALL stay at or below 32,000 bytes, each rendered orchestrator role note added to one `SKILL.md` SHALL stay at or below 1,280 UTF-8 bytes (fixed template text at or below 560 bytes; prototype-measured worst-case max-length T3 Code `implementer` note is 1,067 bytes and Orca `implementer` note is 703 bytes), each rendered consensus note added to one phase `SKILL.md` SHALL stay at or below 1,600 UTF-8 bytes (fixed template text at or below 560 bytes; prototype-measured 2-reviewer T3 Code note is 804 bytes), both bounds SHALL be enforced at preflight validation time without truncation, and `estimatedTokens` SHALL be defined as `ceil(characters / 4)`.
**Acceptance Criteria:**
1. `canonical-assets.test.ts` asserts `sdd-model-setup/SKILL.md <= 2,500` bytes, per-skill `<= 4,000` bytes, per-description `<= 140` bytes, and total manual skill bytes `<= 32,000` bytes (current 29,350 + `<= 2,500` fits within 32,000).
2. `loadModelRoutes` enforces the `<= 1,280`-byte role-note bound and `<= 1,600`-byte consensus-note bound at validation time and rejects oversized configurations with `CliUsageError` without truncation.
3. `target-skill-renderer.test.ts` verifies both byte bounds on maximum-length valid configurations and 0 added bytes on all 40 existing baseline outputs when unconfigured.

### NFR-2: Input validation, subprocess isolation, and secret hygiene
**Objective:** Prevent injection, traversal, unintended command execution, and secret disclosure through model-role configuration or diagnostics.
**EARS Specification:** The `loadModelRoutes` loader and `setup-global --check-model-roles` mode SHALL reject unsafe characters, `..` traversal segments, reserved reviewer name `jev`, and segment-matched credential-bearing keys in new orchestrator fields, SHALL sanitize YAML parse/validation diagnostics so raw source values are not echoed, SHALL execute zero child processes and zero network requests, and SHALL never write credentials or environment secrets into config or rendered Skill files.
**Acceptance Criteria:**
1. Unit tests verify rejection of control characters, newlines, backticks, `..`, reserved `jev`, and shell metacharacters (`;`, `|`, `&`, `$`) in `t3Code`, `orca`, and `approvalConsensus` fields, plus rejection of credential-bearing option keys (`apiKey`, `auth_token`, `secret`, `password`, etc.) while allowing `compatMode`.
2. A unit test with duplicate keys and a secret-like dummy value verifies that `loadModelRoutes` throws `CliUsageError` whose message does not contain the dummy secret value.
3. Unit tests verify that `loadModelRoutes` and `setup-global --check-model-roles` invoke zero `runOmpConfigPath` or process spawns and perform zero filesystem writes.

### NFR-3: Automated verification gates
**Objective:** Guarantee zero regressions across type safety, lint rules, unit tests, and compiled CLI execution.
**EARS Specification:** Before completion, the change set SHALL pass `npm run validate` (`tsc --noEmit`, `lint` ratchet, and `jest --coverage --ci --runInBand`), `npm run build`, and isolated end-to-end tests of compiled `setup-global --check-model-roles` and `setup-global` with official-harness, T3 Code, Orca, and consensus YAML configs.
**Acceptance Criteria:**
1. `npm run validate` exits 0 with 0 ESLint errors and no increase over the ESLint warning baseline.
2. `npm run build` exits 0 and compiled CLI tests verify `setup-global --check-model-roles` and `setup-global` end-to-end in isolated temporary home directories.
