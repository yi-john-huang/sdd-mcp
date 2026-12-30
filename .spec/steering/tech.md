# Technology Overview

## Stack

### Language and Runtime
- **Primary language:** TypeScript 5.x
- **Runtime:** Node.js >= 18
- **Module system:** ESM (`"type": "module"`)
- **Build target:** ES2022
- **Package manager:** npm with `package-lock.json`

### Core Frameworks and Protocols
- **Model Context Protocol SDK:** One compiled stdio server with an exact 14-tool integrator contract: 14 tools are defined, and 13 are registered by default. The advisory `sdd-jev-check` is registered only when JEV is enabled. The server has only the `tools` and `logging` capabilities.
- **Inversify:** Dependency injection container for clean architecture wiring.
- **AJV and Zod:** Runtime validation for schemas and structured input.
- **Jest and ts-jest:** Unit testing for TypeScript ESM modules.

### Key Dependencies
| Package | Purpose |
|---------|---------|
| `@modelcontextprotocol/sdk` | MCP server integration and protocol types |
| `inversify` + `reflect-metadata` | Dependency injection for application and infrastructure services |
| `ajv` + `ajv-formats` | JSON schema validation |
| `zod` | Structured schema definitions and validation |
| `yaml` | Model role configuration |
| `jsonc-parser` | Comment-preserving edits of JSON host configuration |
| `smol-toml` | Validation of the Codex TOML configuration |
| `uuid` | Session and correlation IDs |
| `write-file-atomic` | Serialized cross-platform replacement for durable specs, handoffs, and ownership manifests |

The package has 11 runtime dependencies. Do not add one when an existing port, service, or Node.js API is enough.

## Architecture

### Pattern
The codebase follows a clean architecture / hexagonal style:

```text
src/index.ts, src/cli, src/adapters
  -> presentation and command/tool adapters

src/application/services
  -> workflow orchestration and use cases

src/domain
  -> ports, shared types, project context

src/infrastructure
  -> MCP server and tool registry, DI, and filesystem, validation, process, git, HTTPS, and logging adapters
```

Domain ports live in `src/domain/ports.ts` and are implemented in infrastructure adapters. Application services depend on ports and domain types; `src/infrastructure/di/container.ts` binds concrete implementations with Inversify.

### Main Runtime Paths
- `src/index.ts` is the single compiled MCP server source and exports callable create/start functions.
- Root `sdd-entry.js` and `mcp-server.js` are thin compatibility launchers for the compiled runtime.
- `src/infrastructure/mcp/` owns the exact shared tool definitions, server lifecycle, and capability negotiation.
- `src/adapters/cli/SDDToolAdapter.ts` binds the validated server workspace to disk-authoritative application services.
- `src/cli/setup-global.ts` installs the runtime entry, 12 Skills (including `sdd-model-setup`), and 5 agents into the user-level directories of Claude Code, Codex, OMP, and Antigravity, and provides `--check-model-roles` validation with zero host writes or subprocesses.
- `src/cli/clean-repo.ts` removes the files of 3.x to 6.x repository installs. It is a dry run by default and never touches `.spec/`.
- `src/cli/install-target.ts` owns the four host targets, role/model routes, and Skill-to-role mapping. `src/cli/model-role-config.ts` validates `--model-roles` and `~/.config/sdd-mcp/model-roles.yaml` (including T3 Code / Orca routes and toggleable `approvalConsensus`), and `src/cli/tool-support/orchestrator-notes.ts` renders bounded conditional orchestrator and consensus notes.
- `src/cli/tool-support/` contains the Skill, agent, and runtime entry renderers; `src/cli/utils/` contains managed ownership and manifest parsing.
- `src/application/services/ContextCompactionService.ts` handles phase-aware bounded context, SHA-256 fingerprints, ETags, and canonical handoff repair.
- `src/application/services/WorkflowEngineService.ts` treats `.spec/specs/*/spec.json` as workflow authority across server restarts.
- `src/application/services/EvidenceRunner.ts`, `EvidenceCommandPolicy.ts`, and `EvidenceSettings.ts` provide verified execution evidence: the server runs allowlisted `run.argv` commands (never a shell or inline `-e` code) and records the observed exit code, output hash, and excerpt. An optional `evidence.verifyCommand` fixes the completion command.
- `RegressionGate.ts` runs `evidence.regressionCommand` (`npm run test:e2e` in this repository) for the regression gate, and `ReviewRoundService.ts` runs the review rounds for each phase and for the code review gate. `model-roles.yaml` can name a third model in `codeReview.escalation`.
- `src/application/services/WorkingTreeFingerprint.ts` and `ObservedArtifactCheck.ts` bind evidence to a content fingerprint of the git working tree. The engine rejects GREEN on an unchanged tree or a different command, rejects completion artifacts that did not change, and status reports drift after the latest verification.
- `src/application/services/RedEvidenceClassifier.ts` classifies RED output as `setup` or `assertion` for JavaScript, Python, Go, Rust, JVM, and .NET; GREEN is blocked while the latest RED is `setup`.
- `src/application/services/Jev*.ts` implement JEV, an advisory second-opinion check (`sdd-jev-check`) that never blocks a workflow transition.

### Workflow Responsibility Boundary
- Canonical `skills/sdd-{requirements,design,tasks,implement}/` owns method, artifact composition, concise validation presentation, and explicit human gates.
- `WorkflowEngineService` and MCP adapters own durable feature identity, schema-v5 revisions/hashes, deterministic validation, approval/checkpoint governance, implementation progress, recovery, and handoff publication.
- `.spec/specs/<feature>/spec.json` is authoritative; Markdown artifacts are governed readable content and `context/handoff.md` is rebuildable.
- Target renderers add only native invocation/model metadata. The rendered user-level host files are outputs, not workflow sources.

## Development Environment

### Setup
```bash
npm install
npm run build
npm start
```

### Common Commands
| Command | Purpose |
|---------|---------|
| `npm run build` | Compile TypeScript into `dist/` |
| `npm run start` | Run the compiled server |
| `npm run typecheck` | Run `tsc --noEmit` |
| `npm run lint` | Run the lint ratchet: ESLint over `src/**/*.ts`, failing on any error or on any warning count above `scripts/lint-baseline.json` |
| `npm run lint:baseline` | Lower the lint baseline after warnings are fixed; it never raises a count |
| `npm run test` | Run Jest |
| `npm run test:unit` | Run unit tests only; quote the ignore pattern in zsh if invoking manually |
| `npm run test:e2e` | Run the e2e regression tests against the packed runtime |
| `npm run test:coverage` | Generate coverage reports |
| `npm run validate` | Typecheck, lint, and coverage CI test |

### Packaging
- Published package name: `sdd-mcp-server`
- Current version: `7.3.1`
- Binary: `sdd-mcp-server` -> `sdd-entry.js`. It starts the server, or runs `setup-global`, `clean-repo`, or `context-report`.
- Published component directories: `skills` (12 Skills) and `agents` (5 agents).

### Docker
The Docker build is multi-stage:
- `node:18-alpine` builder
- production dependencies stage
- `gcr.io/distroless/nodejs18-debian11` runtime

The production image is intended to run with a minimal attack surface and no shell.

## Quality Standards
- Strict TypeScript: `tsconfig.json` sets `strict`, `noImplicitReturns`, and `noEmitOnError`, and `npm run typecheck` must pass.
- The lint ratchet blocks new warnings per file and rule; CI runs build, typecheck, lint, the unit tests, and the e2e regression tests on Linux and macOS.
- Use focused Jest unit tests for workflow, setup, cleanup, context, validation, and service behavior.
- Maintain the configured global coverage threshold of 80% for branches, functions, lines, and statements in coverage runs.
- Use existing port/service abstractions before adding new infrastructure dependencies.
- Keep generated or installed local agent components out of source control unless they are source assets under root `skills/` or `agents/`.
