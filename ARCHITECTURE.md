# MCP SDD Server Architecture

**Version**: 7.3.1
**Last Updated**: 2026-12-30

## Overview

SDD-MCP combines one packaged MCP runtime with user-level Skills and agents for Claude Code, Codex, Oh My Pi (OMP), and Antigravity CLI. Durable workflow state lives under `.spec/specs/<featureName>/`. The rendered Skills are not the authority.

```mermaid
graph TB
    Claude[Claude Code] --> Runtime[Canonical 14-tool MCP runtime]
    Codex[Codex] --> Runtime
    OMP[Oh My Pi] --> Runtime
    AGY[Antigravity CLI] --> Runtime
    Runtime --> Services[Application services]
    Services --> Spec[spec.json and approved documents]
    Services --> Handoff[context/handoff.md]
    Setup[setup-global] --> Claude
    Setup --> Codex
    Setup --> OMP
    Setup --> AGY
    Clean[clean-repo] --> Old[Files from 3.x to 6.x repository installs]
```

The package separates four concerns:

1. **MCP tools** perform stateful operations and validation.
2. **Skills** carry short, manual-only workflow instructions.
3. **Application services** enforce the rules for approval, checkpoint, path, and context.
4. **Target renderers** turn canonical assets and role routes into host-native files.

## Layered architecture

- **Presentation** (`src/index.ts`, `src/infrastructure/mcp/`, `src/adapters/cli/`): validates public schemas, adds the workspace root, and formats MCP responses.
- **Application** (`src/application/services/`): coordinates workflow transitions, requirements clarification, context selection, codebase analysis, steering, verified evidence, and JEV checks.
- **Domain** (`src/domain/`): shared types, ports, and the project context.
- **Infrastructure** (`src/infrastructure/`): MCP transport and tool registry, dependency injection, and the filesystem, validation, process, git, HTTPS, and logging adapters.
- **Setup and cleanup** (`src/cli/`): `setup-global`, `clean-repo`, model role configuration, target rendering, managed ownership, and backups. `src/skills/` and `src/agents/` read the packaged sources.

The package has 11 runtime dependencies: `@modelcontextprotocol/sdk`, `ajv`, `ajv-formats`, `inversify`, `jsonc-parser`, `reflect-metadata`, `smol-toml`, `uuid`, `write-file-atomic`, `yaml`, and `zod`. The server advertises only the `tools` and `logging` capabilities.

Verified execution evidence runs through one seam:

- **Port and adapter:** the domain `ProcessPort` (`src/domain/ports.ts`) is implemented by `NodeProcessAdapter` (`src/infrastructure/adapters/`). The adapter spawns a program with no shell, a timeout, and a bounded capture.
- **`EvidenceSettings`:** resolves mode, timeout, allowlist, and pass-through names from the environment and `ProjectConfig`. `ProjectConfig` is the shared `.spec/sdd-config.json` reader.
- **`EvidenceRunner`:** validates `argv`, applies the allowlist, scrubs the child environment, hashes and redacts the output, and classifies a RED.
- **`WorkflowEngineService`:** holds a per-feature evidence-run lock for the whole task action, so one feature runs one command at a time.
- **`windowsSpawnPlan`** (`src/infrastructure/adapters/`): on Windows, resolves the program through `PATH` and `PATHEXT`. It runs a `.cmd` or `.bat` file through `cmd.exe` with escaped arguments.
- **Wiring:** `src/infrastructure/di/evidence-bindings.ts` wires these so tests can load them without the full container.

The application layer owns `EvidenceSettings`, `EvidenceRunner`, and `WorkflowEngineService`. `WorkflowEngineService` runs a task action in this order:

1. It checks the transition under the feature lock.
2. It releases the feature lock and runs the command.
3. It takes the feature lock again and checks the transition against the current revision.
4. It records the observation.

Status and JEV reads use only the feature lock, so they do not wait for the command.

Both `sdd-entry.js` and the documented `mcp-server.js` launcher call the compiled TypeScript runtime. Neither launcher keeps a second handler implementation.

## Canonical MCP surface

The runtime defines 14 tools on every surface (13 are registered by default; `sdd-jev-check` is registered only when JEV is enabled). `tools/list` publishes slim schemas. The server checks every call against the strict schemas in `sddToolDefinitions.ts`, and both come from one definition. Object results are compact JSON, and text results stay raw text.

```mermaid
flowchart LR
    Host["MCP host"] -->|"tools/list"| Slim["Slim schemas (at most 7,200 B by default)"]
    Host -->|"tools/call"| Strict["Strict AJV validation"]
    Strict -->|Valid| Engine["Workflow engine"]
    Strict -->|Invalid| Err["InvalidParams (no write)"]
    Engine --> Reply["Compact JSON reply"]
    Reply --> Host
```

See [docs/OPTIMIZATION-v7.md](docs/OPTIMIZATION-v7.md) for the v7.0.0 optimization stages, before-and-after measurements, and limits.

| Workflow | Context, status, and approval | Project guidance and advisory |
|---|---|---|
| `sdd-init` | `sdd-status` | `sdd-steering` |
| `sdd-requirements` | `sdd-context-load` | `sdd-jev-check` |
| `sdd-design` | `sdd-approve` |  |
| `sdd-tasks` | `sdd-review-test-cases` |  |
| `sdd-implement` | `sdd-review-round` |  |
| `sdd-spec-impl` | `sdd-gate` |  |

`sdd-jev-check` is opt-in and advisory. `JevAdvisoryService` reads a read-only snapshot from the workflow engine. It reaches JEV through an injected HTTPS port and `git` through an injected read-only port. It saves results as sidecar files bound to the artifact hash. It never writes `spec.json` and never affects approval. See [docs/WORKFLOW.md](docs/WORKFLOW.md#optional-jev-advisory).

Every operation on an existing feature uses `featureName`. The server supplies the validated project root internally. Public `projectId` locators no longer exist. `sdd-status` may omit `featureName` to list the specs it contains. The list names each spec that the runtime cannot read in `unreadable`, with its error. Native hosts discover the installed Skills.

One `SpecPathResolver` validates child names, checks canonical `realpath` containment, and rejects symlink escapes. The `spec.json` file on disk is the durable authority. Approval and test-case review therefore keep working after an MCP restart.

## Workflow engine

The ordered phases are requirements → design → tasks → implementation. `WorkflowEngineService` serializes transitions for each feature. It re-reads state after it acquires the feature lock.

Approval invariants include these rules:

- The requested document must exist.
- Prior phases must be approved.
- Tasks approval follows the optional test-case review checkpoint.
- The service commits `spec.json` atomically before it publishes the derived handoff.
- If the handoff fails after the commit, the service returns an approved transition with `pending-regeneration`. It never returns stale content.
- Repeated approval is idempotent. It repairs only a missing or stale cache.

### Evidence trust gates

`EvidenceRunner` runs a task's `run.argv` with no shell. `EvidenceCommandPolicy` rejects inline code (`node -e`, `python -c`, and the same through `npx` or `npm exec`) before the allowlist lets a command run. `EvidenceSettings` resolves the mode, timeout, allowlist, passed environment, and the optional `verifyCommand`. `RedEvidenceClassifier` labels RED output `setup`, `assertion`, or `ambiguous` with named patterns for six ecosystems.

`WorkingTreeFingerprint` observes the git tree through the optional `GitPort`: a SHA-256 over the `HEAD` tree plus dirty paths, without `.spec/specs/` and `.spec/reviews/`. `WorkflowEngineService` stores the tree at `start` and on each evidence entry. Under the evidence-run lock, it checks the transition before the run and again before the commit:

```text
recordTaskProgress
  -> withVerifyCommand (COMPLETE uses evidence.verifyCommand)
  -> observeTree, unmatchedArtifacts (ObservedArtifactCheck)
  -> assertTransition: RedSetupFailure, EvidenceContinuityViolation, ObservedArtifactMismatch, VerifyCommandMismatch
  -> run the command, then commit spec.json
```

Status computes drift outside the feature lock. `getFeatureStatus` finds the latest verified completion, observes the live tree, and, when they differ, lists up to 50 changed paths as `verificationDrift`. A missing binding yields `verificationBinding: "unavailable"`. Status makes at most one write for a gated feature: it saves an observed change of the content or of the regression command. In every other case status writes nothing. `listFeatureStatuses` skips drift and makes no observation. Every gate skips when a binding is unavailable.

### Review rounds and gates

A gated feature has the key `review_gates` in `spec.json`. `ReviewGateState` owns its strict schema. `WorkflowEngineService` gives each tool the locked state of the feature and only calls the modules below.

| Module | Owns |
|---|---|
| `ReviewCycle` | The states and transitions of a review cycle, as pure functions |
| `ReviewRoundService` | The tool `sdd-review-round` for the three phases and for code |
| `ReviewEventStore`, `ReviewVerdict`, `ReviewHandoff`, `ReviewerIndependence` | Immutable records, verdict checks, agent texts, and model comparison |
| `GateService`, `RegressionGate`, `FixEvidence` | The tool `sdd-gate`: the regression command, its run, and fix evidence |
| `ChangeIdentity`, `CodeReviewSubject` | The content under review, its epoch, and the list of changed files |
| `GateValidity`, `GateCompletion`, `GateStatus` | One validity rule, one completion rule, and the status that uses both |
| `AcceptanceCriteria`, `AcceptanceMap`, `CiReport` | Criterion identifiers, the map in the tasks artifact, and the CI report |

A record binds to the key `<content hash>#<epoch>`. The epoch grows with each observed change, so an old record never becomes valid again after an undo.

Rollback is an internal, disk-addressable service operation. It atomically resets the affected approvals and invalidates the rebuildable handoff cache. There is no public rollback tool.

## Phase-aware context

`ContextCompactionService` accepts an internal request that contains `projectRoot` and public options based on `featureName`. It derives the latest approved phase unless the caller requests a phase explicitly. Compact and standard context exclude draft and future artifacts. Full mode includes an explicitly requested draft only with `includeUnapproved: true`.

Default bounds are:

| Mode | Default bound | Behavior |
|---|---:|---|
| compact | 2,048 `estimatedTokens` | bounded state and selected approved context |
| standard | 4,096 `estimatedTokens` | broader approved context |
| full | 16,384 `estimatedTokens` | selected raw documents; never silently truncated |

`estimatedTokens` is the deterministic value `ceil(characters / 4)`. It is not a provider tokenizer count. A request below the mandatory envelope fails with a typed budget error. A full-mode overflow also fails. It does not truncate.

Two hashes have different roles:

- `sourceFingerprint` hashes the normalized workflow state, the names and bytes of the selected sources, and the handoff schema.
- `fingerprint` also hashes the mode, the budget, the inclusion options, and the selection algorithm. It acts as the exact-response ETag.

A request whose `ifNoneMatch` equals `fingerprint` returns `cacheStatus: not-modified` without `content`. The service saves only the canonical default compact payload, at `.spec/specs/<featureName>/context/handoff.md`. Standard, full, and custom-budget responses are deterministic results that the service builds on demand. There are no duplicate phase handoff files.

## User-level setup architecture

`setup-global` renders the canonical `skills/` (12 Skills) and `agents/` (5 agents) into user-level host directories. It loads the model roles and the packaged assets first, so bad input fails before it touches any host. `--check-model-roles` validates the effective `model-roles.yaml` (including T3 Code / Orca routes and `approvalConsensus`) without spawning host tools or touching any host files. It then processes each host on its own: runtime entry, Skills, agents.

| Target | Runtime entry | Skills | Agents |
|---|---|---|---|
| Claude Code | `~/.claude.json` | `~/.claude/skills` | `~/.claude/agents` (Markdown) |
| Codex | `~/.codex/config.toml` | `~/.agents/skills` | `~/.codex/agents` (TOML) |
| OMP | `~/.omp/agent/mcp.json` | `~/.omp/agent/skills` | `~/.omp/agent/agents` (Markdown) |
| Antigravity | `~/.gemini/config/mcp_config.json` | `~/.gemini/config/skills` | `~/.gemini/config/agents` (Markdown) |

OMP also gets `extensions/sdd-skill-routing.js`. `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, and the OMP discovery rules can move the roots. See [docs/INSTALL-GUIDE.md](docs/INSTALL-GUIDE.md#paths).

All SDD workflow Skills are manual-only and use progressive loading. The user invokes a Skill with `/<name>` in Claude Code and Antigravity, `$<name>` in Codex, and `/skill:<name>` in OMP. `output-clarity-ladder` is the only Skill that the model may invoke. The package ships no rules, contexts, hooks, or root guidance.

### Managed ownership

Each host root holds three ownership stores under `.sdd-mcp/`: `global-runtime`, `global-skills`, and `global-agents`. Each `install-manifest.json` has schema version 2 and records a SHA-256 for each file. Setup upgrades unchanged files. It leaves modified files untouched and reports them. It backs up an obsolete unchanged file before it removes it.

### Repository cleanup

`clean-repo` removes what the 3.x to 6.x repository installs left behind. `src/cli/clean-repo.ts` plans and executes. `src/cli/tool-support/repo-cleanup-edits.ts` holds the pure text edits for shared files.

- The default is a dry run. `--apply` takes the same lock as the old installer.
- A file is deletable only when the repository manifest records it, its path is a known install output, and its hash matches. The manifest cannot widen that list.
- In shared configuration files, it removes only the `sdd-mcp` entry, and only when that entry is unchanged.
- It rejects `.spec/`, `.git/`, symlinks, paths outside the project, and user-level setup directories.
- The manifest changes last. It keeps the records of the preserved files, so a second run gives the same result.

## Model routing boundary

`ROLE_MODEL_ROUTES` and `SKILL_AGENT_ROUTES` own the defaults. During `setup-global`, `loadModelConfig` / `loadModelRoutes` validate one optional YAML file: the `--model-roles <file>` argument, or `~/.config/sdd-mcp/model-roles.yaml` when it exists. It passes the resolved SDD role table and optional T3 Code / Orca orchestrator and `approvalConsensus` configuration to `renderOrchestratorNotes` and the skill/agent renderers. Users can configure and validate this file via `/sdd-model-setup` and `--check-model-roles`. Host-global settings and the persistent parent-session model do not change. Claude's skill override applies only for the invoked turn. See [docs/MODEL-ROUTING.md](docs/MODEL-ROUTING.md).

- Claude gets native skill `model`/`effort` overrides for the invoked turn. It also gets matching subagent frontmatter. The Skill does not start a redundant specialist.
- Codex gets generated custom agent TOML with per-role `model`/`model_reasoning_effort`. High-level skills may request one advisor. Instructions drive that selection, and it cannot change an inline parent.
- OMP does high-level work inline on the parent by default. The routing extension selects the model for the invoked Skill. The OMP advisors are explicit opt-in. They allow one child at most, with no spawn capability, no retry, and no nesting. Setup generates their model and thinking fields from the resolved role route.
- Antigravity runs skills inline on the host-selected model. Its generated agents use `model: inherit`, and `--model-roles` does not change them.
- Implementation, TDD, and simple tasks run inline. They run in parallel only when at least two truly independent slices exist.

This inline-default OMP policy follows A/B evidence from 4.0.0. Automatic high-effort child requests increased the median cost. Static route metadata cannot inspect the active parent model. It cannot guarantee a Codex spawn. Model availability and effort support depend on the host and provider. Setup does not check them.

## Measurement model

The packaged `npx sdd-mcp-server context-report` keeps these categories separate:

1. repository static payload;
2. repository dynamic/invoked payload;
3. provider-reported usage and cost;
4. unobservable host payload, reported as unknown.

Fresh 7.0.0 user-level static reductions versus v3.5.1 are **82.15% Codex**, **97.08% OMP**, and **99.07% Claude Code**. These are exact host-visible byte measurements. They are not provider token claims. Static reductions and observed costs stay in separate evidence classes.
