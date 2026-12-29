# Project Structure

## Directory Layout

```text
sdd-mcp/
├── src/
│   ├── index.ts                  # Single compiled MCP runtime and callable startup
│   ├── adapters/cli/             # Tool adapter surface for CLI/MCP calls
│   ├── application/services/     # Use cases and workflow orchestration
│   ├── domain/                   # Types, ports, and project context
│   ├── infrastructure/           # MCP server, tool registry, DI, and adapters
│   ├── cli/                      # setup-global, clean-repo, target policy, and renderers
│   ├── agents/                   # Reader for the packaged agents
│   ├── skills/                   # Reader for the packaged Skills
│   ├── shared/                   # Version constants and the component reader base
│   ├── utils/                    # Atomic write and filesystem lock
│   └── __tests__/unit/           # Jest unit tests grouped by domain area
├── skills/                       # Packaged Agent Skill source assets (12 Skills)
├── agents/                       # Packaged agent source assets (5 agents)
├── evals/skills/                 # Skill blind-test kit (not packaged)
├── scripts/                      # Context report, lint ratchet, and release helpers
├── .spec/steering/               # Project-specific steering documents
├── .spec/specs/                  # SDD feature specs for this repository
├── .claude-plugin/               # Claude plugin manifest
├── dist/                         # TypeScript build output
├── package.json                  # Package metadata, scripts, dependencies, binary
├── tsconfig.json                 # TypeScript compiler settings
├── jest.config.js                # Jest ESM TypeScript test config
├── Dockerfile                    # Multi-stage distroless production image
└── README.md                     # User-facing usage and release documentation
```

## Source Organization

### Domain Layer
- Keep shared types, ports, and the project context under `src/domain/`.
- Domain code should not import infrastructure implementations.
- Add new filesystem, validation, logging, process, git, or network boundaries as ports before wiring concrete adapters.

### Application Layer
- Put orchestration and use cases under `src/application/services/`.
- Services should coordinate domain objects and ports, not own transport-specific MCP formatting.
- Keep the rules of the review rounds and gates in their own modules (`ReviewCycle`, `GateCompletion`, `GateValidity`); `WorkflowEngineService` only calls them.
- Favor focused services such as `WorkflowEngineService`, `ContextCompactionService`, `SteeringDocumentService`, and `EvidenceRunner` over expanding entrypoint logic.

### Infrastructure Layer
- Put MCP runtime code under `src/infrastructure/mcp/`.
- Put concrete adapters under `src/infrastructure/adapters/`, tool schemas in `src/infrastructure/mcp/sddToolDefinitions.ts`, and DI bindings under `src/infrastructure/di/`.
- Register new services and adapters in `src/infrastructure/di/types.ts` and `src/infrastructure/di/container.ts`.

### CLI and Entry Points
- Keep the canonical MCP tool registry and runtime in `src/index.ts` plus `src/infrastructure/mcp/`.
- Keep root `sdd-entry.js` and `mcp-server.js` as thin compiled-runtime launchers.
- Use `src/cli/` for the `setup-global` (including `--check-model-roles`) and `clean-repo` commands. `sdd-mcp-cli.ts` dispatches them and `context-report`.
- Keep target policy in `install-target.ts`, model/orchestrator/`approvalConsensus` config validation in `model-role-config.ts`, renderers (including T3 Code / Orca `orchestrator-notes.ts`) and text edits in `tool-support/`, and safe managed filesystem operations in `cli/utils/`. Guided model setup lives in `skills/sdd-model-setup/`.
- Route feature handlers through the shared realpath-aware resolver and disk-authoritative workflow/context services.

### Workflow Ownership
- Skill source owns method, artifact composition, human-facing validation, and explicit approval/review questions.
- Application/runtime code owns identity, canonical artifact writes, revision/hash checks, deterministic gates, approvals/checkpoints, implementation progress, recovery, and handoff.
- `.spec/specs/<feature>/spec.json` is the sole durable workflow authority; phase Markdown is readable governed content and `context/handoff.md` is a rebuildable cache.

### Packaged Components
- Root `skills/` and `agents/` are the canonical package source assets.
- The four canonical phase Skill bodies own workflow choreography; move optional examples/checklists to their colocated `REFERENCE.md` files.
- Target renderers may add native invocation/model metadata but must not duplicate phase lifecycle logic.
- `setup-global` renders them into user-level host directories. Never hand-edit those outputs or treat them as source assets.
- When adding or renaming a component, update `.claude-plugin/plugin.json`, the setup tests, `docs/QUICK-GUIDE.md`, README, and all renderers as needed.

## Naming Conventions

### Files
| Type | Convention | Example |
|------|------------|---------|
| Services | PascalCase with `Service` suffix | `WorkflowEngineService.ts` |
| Adapters | PascalCase with `Adapter` suffix | `NodeFileSystemAdapter.ts` |
| Managers | PascalCase with `Manager` suffix | `SkillManager.ts` |
| Tests | Match subject plus `.test.ts` | `ContextCompactionService.test.ts` |
| CLI modules | Kebab-case for command files | `setup-global.ts` |
| Skill docs | `SKILL.md` inside skill directory | `skills/sdd-design/SKILL.md` |

### Code
| Element | Convention | Example |
|---------|------------|---------|
| Classes and types | PascalCase | `WorkflowEngineService`, `CleanRepoReport` |
| Interfaces and ports | PascalCase, usually no `I` prefix | `FileSystemPort`, `LoggerPort` |
| Functions and methods | camelCase | `loadModelRoutes` |
| Constants | UPPER_SNAKE_CASE or PascalCase object exports depending on local pattern | `TYPES`, `PACKAGE_VERSION` |
| Variables | camelCase | `featureName`, `specPath` |

## Module Conventions
- Use ESM imports and include `.js` extensions for local runtime imports in TypeScript source where the existing code does.
- Prefer named exports for services, types, and utilities.
- Keep type-only imports as `import type` when importing only TypeScript types.
- Preserve dependency direction: presentation/adapters -> application -> domain, with infrastructure implementing domain ports.
- Avoid adding new global state in entrypoints; prefer DI-managed services or small local helpers for compatibility paths.

## Testing Conventions
- Unit tests live under `src/__tests__/unit/` and are grouped by area, such as `cli`, `context`, `evidence`, `jev`, `runtime`, `workflow`, `skills`, and `utils`.
- Add focused tests near the behavior changed; broaden coverage when touching shared workflow contracts, setup, or cleanup behavior.
- Use the shell-safe unit command in zsh when needed:

```bash
npx jest '--testPathPattern=__tests__.*\.test\.ts$' '--testPathIgnorePattern=integration|e2e'
```

## Generated Files and Git Hygiene
- Do not commit `dist/`, coverage output, or locally installed agent artifacts.
- `.claude/`, `.agents/`, `.codex/`, and `.omp/` are git-ignored here. Setup does not write them in a repository.
- Do not revert unrelated changes in `.spec/`, generated local agent directories, or user-modified docs while implementing a focused change.

## Build Output
- `npm run build` emits compiled JavaScript, declarations, and source maps to `dist/`.
- Package publication includes compiled runtime files and the `skills/` and `agents/` directories listed in `package.json`.
- Runtime MCP usage should work through `npx -y sdd-mcp-server@latest` or the local `mcp-server.js` development entry.
