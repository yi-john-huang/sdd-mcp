# Design: t3-orca-model-routing

## Requirements Traceability

| Requirement | Design Decisions | Primary Artifacts | Verification |
|---|---|---|---|
| FR-1 | D-1, D-2 | `src/cli/model-role-config.ts`, `src/cli/install-target.ts` | `src/__tests__/unit/cli/model-role-config.test.ts` |
| FR-2 | D-2, D-3 | `src/cli/model-role-config.ts`, `src/cli/setup-global.ts`, `src/cli/sdd-mcp-cli.ts` | `model-role-config.test.ts`, `setup-global.test.ts`, `compiled-cli.e2e.test.ts` |
| FR-3 | D-4 | `src/cli/tool-support/target-installer.ts`, `src/cli/tool-support/orchestrator-notes.ts`, `src/cli/setup-global.ts` | `target-skill-renderer.test.ts`, `workflow-skill-render-baseline.json`, `omp-skill-routing.test.ts`, `target-agent-renderer.test.ts` |
| FR-4 | D-4, D-5 | `src/cli/tool-support/orchestrator-notes.ts`, `src/cli/tool-support/target-installer.ts`, `skills/sdd-model-setup/REFERENCE.md` | `target-skill-renderer.test.ts` |
| FR-5 | D-4, D-5 | `src/cli/tool-support/orchestrator-notes.ts`, `src/cli/tool-support/target-installer.ts`, `skills/sdd-model-setup/REFERENCE.md` | `target-skill-renderer.test.ts` |
| FR-6 | D-4, D-5 | `src/cli/tool-support/orchestrator-notes.ts`, `src/cli/tool-support/target-installer.ts`, `skills/sdd-model-setup/REFERENCE.md` | `target-skill-renderer.test.ts`, `canonical-assets.test.ts` |
| FR-7 | D-6 | `skills/sdd-model-setup/SKILL.md`, `skills/sdd-model-setup/REFERENCE.md`, `.claude-plugin/plugin.json` | `canonical-assets.test.ts`, `setup-global.test.ts` |
| FR-8 | D-3, D-6 | `skills/sdd-model-setup/SKILL.md`, `src/cli/setup-global.ts` | `canonical-assets.test.ts`, `setup-global.test.ts` |
| FR-9 | D-7 | `docs/*.md`, `ARCHITECTURE.md`, `README.md`, `AGENTS.md`, `DEPLOYMENT.md`, `.spec/steering/*.md`, `skills/sdd-{requirements,design,tasks}/REFERENCE.md`, `CHANGELOG.md` | `documentation-consistency.test.ts` |
| FR-10 | D-1, D-2, D-4, D-5, D-6 | `src/cli/model-role-config.ts`, `src/cli/tool-support/orchestrator-notes.ts`, `src/cli/tool-support/target-installer.ts`, `skills/sdd-model-setup/SKILL.md`, `skills/sdd-model-setup/REFERENCE.md`, `skills/sdd-{requirements,design,tasks}/REFERENCE.md` | `model-role-config.test.ts`, `target-skill-renderer.test.ts`, `canonical-assets.test.ts` |
| NFR-1 | D-2, D-4, D-6 | `src/cli/model-role-config.ts`, `src/cli/tool-support/orchestrator-notes.ts`, `skills/sdd-model-setup/SKILL.md` | `model-role-config.test.ts`, `target-skill-renderer.test.ts`, `canonical-assets.test.ts` |
| NFR-2 | D-2, D-3 | `src/cli/model-role-config.ts`, `src/cli/setup-global.ts` | `model-role-config.test.ts`, `setup-global.test.ts` |
| NFR-3 | D-3, D-7 | Full repository build, lint ratchet, unit/e2e suites | `npm run validate`, `npm run build`, isolated compiled CLI test |

*Additive user-requested extension tracked under `FR-10 AC1` / `FR-7 AC3` (added after requirements r3 approval by explicit user request):* `approvalConsensus.enabled` (`z.boolean()`, optional, default `true`) lets T3 Code and Orca users toggle multi-spec-review on or off without deleting their saved reviewer list.

## Architecture and Data Flow

The design preserves v7.0.0's layered, single-source-of-truth boundary: user-level configuration lives in `~/.config/sdd-mcp/model-roles.yaml`, strict validation runs in `src/cli/model-role-config.ts` using the exact note builders in `src/cli/tool-support/orchestrator-notes.ts`, `setup-global` renders Skills and agents into user-level host directories, and `.spec/` stays project-local and owned exclusively by the parent session.

```mermaid
flowchart TB
    Setup["/sdd-model-setup Skill"] -->|"1. discover hosts, T3 capabilities, Orca CLI"| Cand["Private temp candidate (0600)"]
    Cand -->|"2. setup-global --check-model-roles --model-roles <cand>"| Loader["loadModelConfig() (silent YAML + AST key check + Zod + preflight caps)"]
    Loader -->|"3. exit 0 + user confirms"| Backup["Backup ~/.config/sdd-mcp/model-roles.yaml.bak (0600) + move validated candidate into place"]
    Backup -->|"4. setup-global"| Global["GlobalSetupCLI.run()"]

    Global --> Static["Official Harness Output (frontmatter, TOML, OMP extension, agents)"]
    Global --> Render["writeSkills -> copySkills -> copySkillTree -> renderTargetSkill"]

    Render -->|"orchestrator=none OR no active route/consensus"| Zero["0 added bytes (40 existing hashes unchanged)"]
    Render -->|"t3Code / orca / enabled approvalConsensus"| Notes["Compact conditional notes + ../sdd-model-setup/REFERENCE.md"]

    Notes --> Parent["Parent Session (sole .spec/ writer & sdd-mcp caller)"]
    Parent -->|"T3 active"| T3["delegate_task (specialistDepth: 1)"]
    Parent -->|"Orca active"| Orca["<ORCA> skills get orchestration (specialistDepth: 1)"]
    Parent -->|"delegated-reviewer + unanimous JSON verdicts"| Approve["Write all review/<name>-<phase>-r<rev>.json + sdd-approve (first reviewer)"]
```

### Data ownership and lifecycle

1. **User-level model-roles file (`~/.config/sdd-mcp/model-roles.yaml`):** Owned by the user. Read by `setup-global` when `--model-roles` is omitted. Updated by `sdd-model-setup` only by validating a private `0600` candidate file first, obtaining explicit user confirmation, backing up any existing live file to `~/.config/sdd-mcp/model-roles.yaml.bak` (`0600`, overwritten on each run), and moving the exact validated candidate file into place.
2. **Rendered host Skills (`~/.claude/skills/`, `~/.agents/skills/`, `~/.omp/agent/skills/`, `~/.gemini/config/skills/`):** Managed by `PreservingWriter` inside `setup-global`. When no orchestrator or enabled consensus route applies to a Skill, rendered output is byte-identical to v7.0.0.
3. **Shared runtime protocol (`skills/sdd-model-setup/REFERENCE.md`):** Installed beside the other Skills so compact conditional notes require reading `../sdd-model-setup/REFERENCE.md` when active without duplicating protocol prose across rendered Skills.
4. **Project workflow authority (`.spec/specs/<feature>/spec.json`, `.spec/sdd-config.json`):** Owned exclusively by the parent session and `WorkflowEngineService`. `spec.json` stays on schema version 5, and `sdd-mcp` keeps its exact 12 defined tools (11 default).

### Alternatives rejected

- **Reading `~/.config/sdd-mcp/model-roles.yaml` dynamically on every Skill run:** Rejected because it wastes a tool call and context tokens per turn and cannot enforce preflight schema/byte checks at install time.
- **Adding `--target t3-code` / `--target orca` install targets:** Rejected because T3 Code and Orca host existing harnesses; keeping orchestrators orthogonal lets one user install work both standalone and inside T3 Code or Orca.
- **Inlining full orchestrator/consensus protocol prose into every rendered Skill:** Rejected because full inline templates exceed 830–990 B even before reviewer lists; moving detailed protocol prose into `../sdd-model-setup/REFERENCE.md` keeps every fixed template strictly `<= 560` B.

## Components and Interfaces

### D-1: Backward-compatible data model with multi-spec-review toggle
**Covers:** FR-1, FR-10
**Decision:** Extend `src/cli/model-role-config.ts` with additive types while preserving `ModelRoutes` and `loadModelRoutes(file)` for existing callers:
- `OrchestratorMode = 'auto' | 'none' | 't3-code' | 'orca'` (default `'auto'`).
- `DispatchMode = 'inline' | 'delegate' | 'ask-once'` (Skill policy, not a `delegate_task` argument; defaults: `'ask-once'` for `reviewer` and `security-auditor`, `'inline'` for `planner`, `architect`, and `implementer`).
- `IsolationMode = 'shared' | 'worktree'` (default `'shared'`; `'worktree'` permitted only on `implementer`).
- `T3CodeRoleRoute`: `{ providerInstanceId?: string; driverKind?: string; model: string; options?: Record<string, string | boolean>; dispatch: DispatchMode; isolation: IsolationMode }` (at least one of `providerInstanceId` or `driverKind` required).
- `OrcaRoleRoute`: `{ agent: string; model?: string; effort?: string; dispatch: DispatchMode; isolation: IsolationMode }`.
- `T3CodeConsensusReviewer`: `{ name: string; providerInstanceId?: string; driverKind?: string; model: string; options?: Record<string, string | boolean> }` (at least one of `providerInstanceId` or `driverKind` required; no `dispatch` or `isolation`).
- `OrcaConsensusReviewer`: `{ name: string; agent: string; model?: string; effort?: string }` (no `dispatch` or `isolation`).
- `ApprovalConsensusPhase = 'requirements' | 'design' | 'tasks'`.
- `ApprovalConsensusConfig`: `{ enabled: boolean; phases: readonly ApprovalConsensusPhase[]; t3Code?: readonly T3CodeConsensusReviewer[]; orca?: readonly OrcaConsensusReviewer[] }`.
  - `enabled` is validated with strict `z.boolean()` (no coercion) and defaults to `true`.
  - `phases` is optional, defaults to `['requirements', 'design', 'tasks']` when omitted, and rejects empty arrays, duplicate phases, or unknown phase names.
  - At least one of `t3Code` or `orca` must be present and non-empty (1–4 entries each), **even when `enabled: false`**, so dormant configs cannot silently rot.
- `OrchestratorConfig`: `{ orchestrator: OrchestratorMode; approvalConsensus?: ApprovalConsensusConfig }` (no `warnings` field inside render config).
- `LoadedModelConfig`: `{ routes: ModelRoutes; orchestratorConfig: OrchestratorConfig; warnings: readonly string[] }`.
- Extend `ModelRoutes[AgentRole]` with optional `t3Code?: T3CodeRoleRoute` and `orca?: OrcaRoleRoute`. Export `loadModelConfig(file: string): LoadedModelConfig` and keep `loadModelRoutes(file: string): ModelRoutes` returning `loadModelConfig(file).routes`. Allow top-level `modelRoles` to be omitted when `approvalConsensus` or `orchestrator` is present so consensus-only files work without role routes.
**Failure behavior:** Empty top-level YAML objects (missing all of `modelRoles`, `approvalConsensus`, and `orchestrator`), unknown keys, non-boolean `enabled`, empty/invalid `phases`, or missing required fields throw `CliUsageError` before any caller mutates state.
**Verification:** `src/__tests__/unit/cli/model-role-config.test.ts` tests v7 fixtures (`custom/m;v:high`, `!local custom/m;v:high`, `<<: *defaults`, string-scalar aliases), all 5 roles with `t3Code`/`orca`, default `dispatch`/`isolation`, omitted `phases` defaulting to all 3 phases, empty/invalid `phases` rejection, missing `providerInstanceId`/`driverKind` on T3 consensus reviewers, consensus-only files, and all validation rules under both `enabled: true` and `enabled: false`.

### D-2: Strict preflight validation, acronym-safe credential blocking, allowlisted sanitized diagnostics, and injectable byte checks
**Covers:** FR-1, FR-2, FR-10, NFR-1, NFR-2
**Decision:** Keep legacy `selectorSchema` and `claudeCode` Zod schemas completely unchanged, and apply strict validation exclusively to new orchestrator and consensus fields in `src/cli/model-role-config.ts`:
- `ORCH_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/` plus explicit `!value.includes('..')` (for `providerInstanceId`, `driverKind`, `model`, `agent`).
- `ORCA_EFFORT_REGEX = /^[a-z0-9_-]{1,16}$/` (rendered only as `effort=<value>` in Skill text, never passed as a bare positional CLI flag).
- `OPTION_KEY_REGEX = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/` plus acronym-aware `isCredentialOptionKey(key)`:
  - Normalize camelCase and acronym boundaries via `key.replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').replace(/([a-z0-9])([A-Z])/g, '$1_$2')`, split on `[_-]+`, lowercase every segment, and reject if any segment or the full lowercased key is in `{'key', 'token', 'secret', 'password', 'passwd', 'credential', 'credentials', 'auth', 'pat', 'cookie', 'bearer'}` OR if the full lowercased key matches `/(?:apikey|apitoken|authtoken|accesstoken|refreshtoken|clientsecret|privatekey|secretkey)$/`.
  - Rejects `apiKey`, `APIKey`, `apikey`, `APISecret`, `AWSCredentials`, `auth_token`, `bearerToken`, and conservatively rejects `tokenBudget`/`authMode` (accepted trade-off), while allowing `compatMode`, `reasoningEffort`, and `thought_level`.
- `OPTION_VAL_REGEX = /^[A-Za-z0-9._-]{1,32}$/` plus `!value.includes('..')` (or strict `z.boolean()`), max 4 entries per `options` map.
- `REVIEWER_NAME_REGEX = /^[a-z0-9][a-z0-9._-]{0,39}$/` plus `!value.includes('..')` and `value !== 'jev'`, unique within each reviewer array (`t3Code` and `orca`).
- Reject `isolation: 'worktree'` on non-`implementer` roles.
- **Silent YAML parsing, merge/alias-aware AST key check, and allowlisted diagnostics:**
  - Keep prefixes `Invalid model roles YAML:` and `Invalid model roles file:`.
  - Parse with `parseDocument(source, { uniqueKeys: true, logLevel: 'silent' })` so `yaml` never writes warnings to stderr. Do **not** reject `document.warnings` wholesale, preserving backward compatibility with parseable legacy v7 YAML files that carry custom tags (such as `!local custom/m;v:high`).
  - Before calling `document.toJS()`, recursively walk `YAMLMap` AST nodes (do **not** pass `merge: true` to `parseDocument`, so YAML 1.2 `<<` stays a plain string key rejected by strict Zod as in v7.0.0) and check every mapping key while tracking a per-map `seenKeys = new Set<string>()`:
    - Resolve `pair.key` (if `isAlias(pair.key)`, resolve via `pair.key.resolve(document)`).
    - If the resolved node is a `Scalar` with `typeof node.value === 'symbol' && node.value.description === '<<'` (active `%YAML 1.1` or `!!merge` key), allow it without adding to `seenKeys`.
    - If the resolved node is a `Scalar` with `typeof node.value === 'string'`, check `seenKeys`: if already present, reject with `Invalid model roles YAML: DUPLICATE_KEY` (catching aliased duplicates such as `&k model: first` + `*k : second` that `uniqueKeys: true` misses); otherwise add to `seenKeys`.
    - Reject any other key (collection, boolean, numeric, null, or non-string/unresolved alias) with `Invalid model roles YAML: NON_STRING_KEY` (preventing collection-key stderr leaks and preventing boolean/numeric keys from collapsing and bypassing the 4-option limit).
  - Format `document.errors` solely as `Invalid model roles YAML: ${err.code ?? 'PARSE_ERROR'}${line ? ` at line ${line}` : ''}` and wrap `document.toJS()` in `try/catch` returning `Invalid model roles YAML: CONVERSION_ERROR` — never echoing raw YAML lines or values.
  - Format Zod issues **by `issue.code` (never `issue.message`)**, with static reason tokens passed through `issue.params.reason` on custom refinements (`TRAVERSAL`, `RESERVED_NAME`, `CREDENTIAL_KEY`, `WORKTREE_DISALLOWED`, `MISSING_PROVIDER`, `DUPLICATE_REVIEWER`, `DUPLICATE_PHASE`, `EMPTY_CONFIG`) so `sdd-model-setup` can diagnose and fix errors without guessing.
  - Define an explicit diagnostic key allowlist `ALLOWED_DIAGNOSTIC_KEYS`: the known schema keys (`orchestrator`, `modelRoles`, `approvalConsensus`, `planner`, `architect`, `reviewer`, `security-auditor`, `implementer`, `codex`, `omp`, `claudeCode`, `model`, `effort`, `t3Code`, `orca`, `providerInstanceId`, `driverKind`, `options`, `dispatch`, `isolation`, `agent`, `enabled`, `phases`, `name`) plus explicitly supported migration labels (`tdd-guide`). `formatDiagnosticKey(segment: string | number)` echoes `segment` ONLY if `typeof segment === 'number'` (never echoing digits-only string keys) or belongs to `ALLOWED_DIAGNOSTIC_KEYS`; every other dynamic or unknown key (including `sk-SECRET123`, `DUMMY_PRIVATE_VALUE`, or arbitrary option keys) redacts to `<key>`. Never echo rejected values.
- **Exact per-skill / per-phase preflight byte validation with injectable caps (no truncation):**
  - Export `assertOrchestratorNoteBytes(routes: ModelRoutes, orchestratorConfig: OrchestratorConfig, caps = { role: MAX_ROLE_NOTE_BYTES, consensus: MAX_CONSENSUS_NOTE_BYTES }): void` and invoke it inside `loadModelConfig`:
    - For every `[skillName, role]` in `SKILL_AGENT_ROUTES`, check `renderT3RoleNote(role, t3Route, skillName)` and `renderOrcaRoleNote(orcaRoute, hasT3Sibling, skillName)` against `caps.role` (default `1_280` B). Note that `1,280` B is defense in depth (the schema-valid T3 maximum is `1,121` B and Orca maximum is `724` B); injectable `caps.role` makes the per-skill regression test deterministic.
    - For every `phase` in `approvalConsensus.phases`, check `renderConsensusNote('T3 Code', phase, t3Code, false)` and `renderConsensusNote('Orca', phase, orca, hasT3Consensus)` against `caps.consensus` (default `1_600` B, even when `enabled: false`). Two maximum-length T3 consensus reviewers (`1,725` B) trigger this rejection directly from YAML without truncation.
  - Reject any violation with `CliUsageError` naming the exact offending note (`modelRoles.<role>.t3Code (<skillName>)`, `modelRoles.<role>.orca (<skillName>)`, `approvalConsensus.t3Code (<phase>)`, or `approvalConsensus.orca (<phase>)`).
- **Non-fatal warnings:**
  - Warn if `orchestrator === 't3-code'` (or `'orca'`) with zero configured role routes and no enabled consensus entries for that orchestrator.
  - Warn if any consensus reviewer uses the default headless name `agy` (reminding the user it collides with headless `agy` sidecars and default `approval.reviewers`).
**Failure behavior:** Any schema, non-string key, traversal, acronym/credential-key, duplicate-key, reserved `jev`, or per-skill/per-phase byte-cap failure throws sanitized `CliUsageError` with zero stderr leaks, zero subprocess spawns, zero network requests, and zero filesystem writes.
**Verification:** `model-role-config.test.ts` tests `APIKey`, `apikey`, `APISecret`, `AWSCredentials`, `auth_token`, `compatMode`, legacy `!local` tag preservation, `%YAML 1.1` / `!!merge` `<<: *defaults` merge keys (while YAML 1.2 `<<` stays rejected), string-scalar alias preservation, aliased duplicate key rejection (`&k model: first` + `*k : second`), collection-key rejection with captured stderr asserted empty (`DUMMY_PRIVATE_VALUE` absent), boolean/numeric key rejection, secret-like enum value (`sk-SECRET123`) and secret-like unknown keys (`sk-SECRET123`, `DUMMY_PRIVATE_VALUE`) absent from error text (redacted to `<key>`), `tdd-guide` preserved, static `issue.params.reason` tokens surfaced, duplicate-key sanitization, `assertOrchestratorNoteBytes` with `caps.role = 1_080` passing `planner` (`1,037` B) and failing `sdd-implement` (`1,121` B), YAML-reachable 2×max T3 consensus rejection (`1,725` B > `1,600` B), and `agy`/mismatch warnings.

### D-3: Non-mutating `--check-model-roles` mode and clean plumbing in `setup-global`
**Covers:** FR-2, FR-8, NFR-2, NFR-3
**Decision:** Update `GlobalSetupCLI` in `src/cli/setup-global.ts` and CLI help in `src/cli/sdd-mcp-cli.ts`:
- Replace `parseArgs`'s `index += 2` loop with a token scanner handling `--target <target>`, `--model-roles <file>`, and boolean `--check-model-roles`. Keep `startsWith('--')` value rejection, reject duplicate or unknown flags, and **omit** `checkModelRoles` from the returned options object when absent (preserving `toEqual` tests in `setup-global.test.ts:34–40`).
- Make `GlobalSetupCLI.run(options)` throw `CliUsageError` if `options.checkModelRoles === true` so programmatic callers cannot accidentally install when requesting a check.
- Add `GlobalSetupCLI.checkModelRoles(options: GlobalSetupOptions): ModelRolesCheckResult`:
  - Uses existing `expandHome`, `resolveRootPath`, and `fs.lstatSync(..., { throwIfNoEntry: false })` resolution.
  - When `--model-roles` is omitted and `~/.config/sdd-mcp/model-roles.yaml` is absent, returns `{ valid: true, source: 'defaults', orchestrator: 'auto', configuredRoles: [], consensusEnabled: false, warnings: [] }`.
  - Otherwise calls `loadModelConfig(resolvedPath)` and returns the validation summary and `warnings`.
  - Invokes zero host resolvers, zero `runOmpConfigPath` subprocesses, zero locks, and zero filesystem writes (even when combined with `--target <host>`).
- **Single-print warnings without breaking `run()`'s return type:** Keep `GlobalSetupCLI.run(options): Promise<GlobalTargetReport[]>` unchanged for existing callers and tests. Expose `resolveModelConfig(modelRolesPath?: string): LoadedModelConfig` **and** add optional `onWarning?: (warning: string) => void` in `GlobalSetupDependencies` (defaulting to no-op, supplied by `mainGlobalSetup` to `console.log('Notice: ...')` once before target reports). `run()` calls `resolveModelConfig()` once before touching any host, emits each warning once via `onWarning`, and passes `orchestratorConfig` through:
  - `PackagedAssets` (`{ modelRoutes, orchestratorConfig, skills, agents }`) → `writeSkills(session, locations, assets)` → `session.copySkills(sourceManager, configuredPath, routes, orchestratorConfig?)` → `copySkillTree(skillName, source, destination, relative, routes, orchestratorConfig?)` → `renderTargetSkill(target, skillName, source, routes?, orchestratorConfig?)`, keeping `orchestratorConfig` optional on every function so existing callers remain backward-compatible.
**Failure behavior:** Missing explicit `--model-roles`, broken symlink at default path, invalid `--target`, or invalid YAML prints sanitized `CliUsageError`, exits 1, and modifies no files.
**Verification:** `setup-global.test.ts` tests `parseArgs`, `run()` refusing `checkModelRoles: true`, `checkModelRoles()` (0 `runOmpConfigPath` calls, 0 writes, absent default, valid/invalid explicit file, combined `--target`), single-print `onWarning` behavior without breaking `GlobalTargetReport[]`, and propagation into installed host Skills. `compiled-cli.e2e.test.ts` runs compiled `dist/cli/sdd-mcp-cli.js setup-global --check-model-roles` and `setup-global`.

### D-4: Zero-overhead rendering with exact literal note templates, concatenation order, and measured byte bounds
**Covers:** FR-3, FR-4, FR-5, FR-6, FR-10, NFR-1
**Decision:** Implement pure note builders in `src/cli/tool-support/orchestrator-notes.ts` and call `renderOrchestratorNotes` from `renderTargetSkill` in `src/cli/tool-support/target-installer.ts`:
- Public constants & builder signatures:
  - `MAX_FIXED_TEMPLATE_BYTES = 560`, `MAX_ROLE_NOTE_BYTES = 1_280`, `MAX_CONSENSUS_NOTE_BYTES = 1_600` (`estimatedTokens = ceil(characters / 4)`).
  - `T3_ROLE_MAP: Readonly<Record<AgentRole, string>> = { planner: 'research', architect: 'design', reviewer: 'review', 'security-auditor': 'review', implementer: 'implementation' }`.
  - `PHASE_SKILLS: Readonly<Record<string, ApprovalConsensusPhase>> = { 'sdd-requirements': 'requirements', 'sdd-design': 'design', 'sdd-tasks': 'tasks' }`.
  - `DISPATCH_POLICY: Readonly<Record<DispatchMode, string>> = { 'ask-once': 'ask once/session', delegate: 'delegate directly', inline: 'inline unless asked' }`.
  - `renderT3RoleNote(role: AgentRole, route: T3CodeRoleRoute, skillName: string): string`
  - `renderOrcaRoleNote(route: OrcaRoleRoute, hasT3Sibling: boolean, skillName: string): string`
  - `renderConsensusNote(orchestratorLabel: 'T3 Code' | 'Orca', phase: ApprovalConsensusPhase, reviewers: readonly (T3CodeConsensusReviewer | OrcaConsensusReviewer)[], hasT3Sibling: boolean): string`
  - `renderOrchestratorNotes(skillName: string, role: AgentRole | undefined, routes: ModelRoutes, orchestratorConfig?: OrchestratorConfig): string` (when `orchestratorConfig` is omitted, defaults to `{ orchestrator: 'auto' }`, emitting `''` if `routes[role]` has no `t3Code`/`orca`).
- **Exact concatenation order and separators in `renderTargetSkill`:**
  - `renderOrchestratorNotes` collects applicable notes in deterministic order: `[t3RoleNote, orcaRoleNote, t3ConsensusNote, orcaConsensusNote]` (omitting absent entries). If empty, returns `''`. Otherwise returns `\n${notes.join('\n')}\n` (or `${notes.join('\n')}\n` when appended directly after a non-empty `execution` that already ends with `\n`, so `body.trim() + execution + orchestratorBlock + '\n'` yields exactly one blank line before the execution/orchestrator footer and one `\n` between notes, and zero trailing extra blank lines when empty).
- **Zero-overhead guarantee:** When `orchestrator === 'none'`, or when neither an active `t3Code`/`orca` role route nor an enabled matching `approvalConsensus` entry applies to `skillName`, `renderOrchestratorNotes` returns `''`. All 10 existing canonical manual `SKILL.md` files (and `output-clarity-ladder/SKILL.md`), all 40 existing baseline hashes (`claude-code`, `omp`, `codex`, `codex-policy`), generated agents, OMP `sdd-skill-routing.js`, and Codex `openai.yaml` stay byte-identical to v7.0.0.
- **Exact literal templates (with `implSuffix`, `autoNote`, `tasksNote`, and optional field labels counted inside fixed template text):**
  1. **T3 Code role note** (`implSuffix` = `"; verified evidence(status): parent serial; self-reported 2+ slices=worktree"` on `sdd-implement`, `"; 2+ slices=worktree"` on `simple-task`, `""` otherwise):
     ```text
     T3 Code (active overrides local; else ignore): policy=<dispatchText>; verify orchestrator_capabilities(canRunChildTask/canRunCrossProviderChildTask/constraints/model/options) once/thread; delegate_task(role=<t3Role>,isolation=<isolation>,target=<targetJson>); task: specialistDepth: 1, <=2,048 est. tokens(summary/decisions/paths|ref/evidence/blockers), no raw diffs/.spec/sdd-mcp; report t3-delegate/target/isolation/fallbacks; stop on error, no silent fallback<implSuffix>. Read ../sdd-model-setup/REFERENCE.md when active.
     ```
  2. **Orca role note** (`autoNote` = `"; T3 wins"` ONLY when `hasT3Sibling` is true, i.e., `orchestrator === 'auto'` AND the same role also defines `t3Code`; `implSuffix` = `"; verified(status): parent serial; self-reported 2+ slices=worktree"` on `sdd-implement`, `"; 2+ slices=worktree"` on `simple-task`, `""` otherwise):
     ```text
     Orca (overrides local<autoNote>; probe fail=ignore): CLI ORCA_CLI_COMMAND->orca-dev(ORCA_DEV_REPO_ROOT)->orca-ide(non-Orca Linux; no bare orca)->orca, reuse/stop on active error; run "<ORCA> skills get orchestration"; policy=<dispatchText>; 1 worker(agent=<agent>[,model=<model>][,effort=<effort>],isolation=<isolation>); specialistDepth: 1, <=2,048 tokens(summary/decisions/paths|ref/evidence/blockers), no raw diffs/.spec/sdd-mcp; report orca-worker/route/fallbacks, no silent fallback<implSuffix>. Read ../sdd-model-setup/REFERENCE.md when active.
     ```
  3. **Consensus note** (`autoNote` = `"; T3 wins"` ONLY when `orchestratorLabel === 'Orca'` AND `hasT3Sibling` is true, i.e., `orchestrator === 'auto'` AND `approvalConsensus.t3Code` is non-empty; `tasksNote` = `"; test-case review human-only"` when `phase === 'tasks'`; `<phase>` is substituted in **both** places including `review/<name>-<phase>-r<rev>.json`, while `<name>` and `<rev>` stay literal placeholders):
     ```text
     Consensus (<orch> active<autoNote>; else ignore): verify availability, dispatch all parallel read-only(isolation=shared, specialistDepth: 1) on <phase> rev+sha256: <reviewersJson>. Check JSON(reviewer/phase/revision/artifact_sha256/verdict:"approve"/blockingFindings:[]); no inline self-review; report each provider+model. Unanimous parent+reviewers+delegated-reviewer(explicit approval.reviewers)->parent writes review/<name>-<phase>-r<rev>.json verbatim & calls sdd-approve(first); else ask human<tasksNote>. Read ../sdd-model-setup/REFERENCE.md when active.
     ```
- **Prototype-measured byte table (every fixed template strictly `<= 560` B, including suffixes and optional labels):**

| Variant | Fixed template bytes (cap `560`) | Typical / worst-case measured total | Cap |
|---|---:|---:|---:|
| T3 role (`sdd-design` / `sdd-review`) | 468 B | 587 B typical / 1,037 B max (`planner`) | 1,280 B |
| T3 role (`simple-task`) | 488 B | 1,065 B max | 1,280 B |
| T3 role (`sdd-implement`) | 544 B | 1,121 B max | 1,280 B |
| Orca role (`sdd-design` / `sdd-review`, no opt) | 462 B | 531 B typical | 1,280 B |
| Orca role (`sdd-implement`, `hasT3Sibling=true`, opt labels) | 553 B | 724 B max | 1,280 B |
| Consensus (`requirements` / `design`) | 504 B | 996 B (4 typical T3) | 1,600 B |
| Consensus (`tasks`, `Orca`, `hasT3Sibling=true`) | 542 B (556 B incl. `Orca` + `tasks`) | 1,477 B (4 max Orca); 1,725 B (2 max T3 -> rejected) | 1,600 B |

- Explicit `orchestrator: t3-code` or `orca` filters which notes render; runtime activation predicates still determine whether the orchestrator is active in the session. Active orchestrator notes explicitly override the native execution/fallback line appended by `target-installer.ts:148`.
- Rendered `codex` and `antigravity` outputs stay byte-identical to each other under any valid `ModelRoutes` + `OrchestratorConfig`.
**Failure behavior:** Never truncates; oversized configs are rejected in `loadModelConfig`. `approvalConsensus.enabled: false` emits zero consensus bytes.
**Verification:** `target-skill-renderer.test.ts` asserts all 40 existing hashes unchanged + 4 new `sdd-model-setup` hashes (44 total), tests the `<= 560` B fixed-template bound across every variant (including `sdd-implement`, `simple-task`, `hasT3Sibling`, optional Orca labels, and `tasks`), computes and asserts `<= 1,280` B and `<= 1,600` B totals, verifies exact concatenation order/separators, verifies `; T3 wins` appears ONLY when a T3 sibling exists under `auto`, verifies Codex/Antigravity parity, verifies `enabled: false` adds 0 bytes, and verifies `orchestrator` filtering.

### D-5: Shared runtime protocol, delegation return contract, and multi-reviewer consensus governance
**Covers:** FR-4, FR-5, FR-6, FR-10
**Decision:** Centralize full runtime details in `skills/sdd-model-setup/REFERENCE.md` (loaded when active via `../sdd-model-setup/REFERENCE.md`) and align `skills/sdd-{requirements,design,tasks}/REFERENCE.md` under `## Delegated Reviewer`:
- **Activation predicates & precedence:**
  - T3 Code active: `delegate_task` and `orchestrator_capabilities` tools are available.
  - Orca active: `ORCA_CLI_COMMAND` or `ORCA_TERMINAL_HANDLE` is set, OR the resolved Orca CLI (`ORCA_CLI_COMMAND` → `orca-dev` under `ORCA_DEV_REPO_ROOT` → `orca-ide` on Linux outside an Orca terminal → `orca`; never bare `orca` on Linux outside an Orca terminal) succeeds on `<ORCA> status --json` with `result.app.running === true` (based on the installed `orca-cli`/`orchestration` skill guide; live binary verification happens when Orca is installed). A failed initial detection probe means Orca is not active (fall through to official harness); once Orca is active, reuse the exact resolved executable and stop with its error without fall-through.
  - Precedence under `auto`: T3 Code (active & configured) → Orca (active & configured) → official harness. Explicit `t3-code`/`orca` only filters rendered notes; runtime predicates still apply so standalone sessions fall through to official-harness behavior, while an active orchestrator whose configured provider/model/agent is unavailable or constrained stops and asks the user without silent fallback.
- **Dispatch policy semantics:** Explicitly document all three Skill policies (`ask-once`: ask once per session and reuse; `delegate`: delegate directly when orchestrator is active; `inline`: run inline unless the user explicitly requests the configured orchestrator route) and clarify `dispatch` is never passed as `delegate_task.mode` (`async|wait`). State that T3 Code has no runtime read-only mode, so read-only review/consensus is instruction-enforced in `task`.
- **Delegation return contract (for role delegations; consensus reviewers use the strict 6-key JSON contract below instead):** Every delegated T3 Code or Orca role specialist returns at most `2,048` `estimatedTokens` (`ceil(characters / 4)`) containing five sections: `summary`, `decisions`, `changed paths or commit/branch ref` (never raw diffs), `verification evidence`, and `unresolved blockers`. Children never write `.spec/` files and never invoke `sdd-mcp` tools.
- **Multi-reviewer consensus governance (exempt from the five-section return format; strict 6-key JSON contract takes precedence):**
  - Works with or without a corresponding role route (consensus-only configs still perform once-per-thread T3 `orchestrator_capabilities` verification or Orca active-CLI check before dispatching).
  - Each reviewer returns a strict 6-key JSON object (extra keys treated as malformed): `{ "reviewer": "<name>", "phase": "<phase>", "revision": <n>, "artifact_sha256": "<64-hex>", "verdict": "approve" | "reject", "blockingFindings": [] }`.
  - A reviewer delegate that times out, is cancelled, errors, or finishes without valid 6-key JSON counts as missing/unavailable and triggers human escalation.
  - Parent must hold its own affirmative verdict AND verify every configured reviewer returned exact matching `reviewer`, `phase`, `revision`, `artifact_sha256`, `verdict === "approve"`, and `Array.isArray(blockingFindings) && blockingFindings.length === 0`.
  - Parent checks `.spec/sdd-config.json` `approval.mode === "delegated-reviewer"` AND requires every configured consensus reviewer `name` to be **explicitly listed** in `approval.reviewers` (never relying on the implicit default `["agy"]` when `approval.reviewers` is omitted). Document that `approval.reviewers` authorizes reviewer labels while each user's `~/.config/sdd-mcp/model-roles.yaml` maps labels to models.
  - On unanimous approval under `delegated-reviewer`: parent persists every reviewer's bound 6-key sidecar `.spec/specs/<feature>/review/<name>-<phase>-r<revision>.json` verbatim (all retained on disk) and calls `sdd-approve` once with the **first** configured reviewer of the active orchestrator as `approvedBy` and its `reviewSidecar` (noting that `WorkflowEngineService` binds that submitted pair while the Skill enforces unanimity across all reviewers).
  - Report each reviewer's configured provider/agent, model, and verdict. Keep `sdd-tasks` test-case review human-only.
  - Update `skills/sdd-{requirements,design,tasks}/REFERENCE.md` so `## Delegated Reviewer` states that under T3 Code / Orca consensus review, the parent writes each independent reviewer's bound sidecar verbatim from its returned JSON verdict without altering it and never falls back to inline self-review.
**Failure behavior:** Missing, timed-out, malformed (including extra keys), stale, non-empty `blockingFindings`, `reject`, parent disagreement, unlisted reviewer name, or `approval.mode !== "delegated-reviewer"` skips `sdd-approve`, reports all verdicts and findings, and asks the human.
**Verification:** `canonical-assets.test.ts` and `target-skill-renderer.test.ts` assert all protocol and return-contract clauses in `skills/sdd-model-setup/REFERENCE.md`, phase `REFERENCE.md` files, and rendered notes.

### D-6: Guided `sdd-model-setup` Skill and canonical catalog registration
**Covers:** FR-7, FR-8, FR-10, NFR-1
**Decision:** Author `skills/sdd-model-setup/SKILL.md` (`<= 2,500` UTF-8 bytes) and `skills/sdd-model-setup/REFERENCE.md`, and register `sdd-model-setup` in `.claude-plugin/plugin.json`:
- Frontmatter: `name: sdd-model-setup`, `description: Define per-role LLM models and multi-agent spec consensus for official harnesses, T3 Code, and Orca.` (100 B, starts with allowed verb `Define`), `disable-model-invocation: true`.
- **Size split (`SKILL.md <= 2,500` B vs. `REFERENCE.md`):**
  - `SKILL.md` holds only the concise 4-step procedure, safety rules, and `[REFERENCE.md](REFERENCE.md)` link:
    1. **Discover:** read `~/.config/sdd-mcp/model-roles.yaml`; inspect installed hosts honoring `CLAUDE_CONFIG_DIR`, `CODEX_HOME` (Codex Skills in `~/.agents/skills`), OMP discovery/fallback (`OMP_PROFILE`, `PI_PROFILE`, `PI_CONFIG_DIR`, `PI_CODING_AGENT_DIR`), and `~/.gemini/config`; call `orchestrator_capabilities` in T3 Code; check Orca availability via safe CLI order.
    2. **Guide:** choose scope (official harness, T3 Code, Orca, or combined), offer presets (`Balanced`, `Cross-Provider Review`, `Max Quality`) or custom per-role picks across all 5 roles, note Antigravity CLI's native `model: inherit` limit (recommending T3 Code or Orca), and provide an explicit **multi-spec-review toggle** (`approvalConsensus.enabled: true | false`) with phases, reviewers, and `.spec/sdd-config.json` `delegated-reviewer` opt-in note.
    3. **Validate & confirm:** preserve untouched existing YAML keys; write candidate to a private temp file (`0600` in a private temp dir, always removed on exit); run `npx -y sdd-mcp-server@latest setup-global --check-model-roles --model-roles <candidate>`; on error, report sanitized error, fix, re-validate, and re-confirm; display the 5-role + consensus summary table and validated YAML and require explicit user confirmation; back up existing `~/.config/sdd-mcp/model-roles.yaml` to `~/.config/sdd-mcp/model-roles.yaml.bak` (`0600`, overwritten each run); move the **exact validated candidate file** into `~/.config/sdd-mcp/model-roles.yaml` without re-serializing.
    4. **Apply & report:** run `npx -y sdd-mcp-server@latest setup-global` (all hosts or chosen `--target <host>`), report updated/unchanged paths, preserved conflicts, and host reload reminders (OMP restart, Claude/Codex/Antigravity reload). Never read, print, or store secrets.
  - `REFERENCE.md` holds the full T3/Orca/consensus runtime protocol and return contract (D-5), complete YAML examples (official-only, T3 Code, Orca, combined with `approvalConsensus` enabled/disabled), preset role-mapping tables, and illustrative provider option tables (`effort`, `reasoningEffort`, `thought_level`) explicitly marked as examples with the live catalog as source of truth.
- Update `src/__tests__/unit/cli/canonical-assets.test.ts`: add `sdd-model-setup` to `skillNames` (11 manual + `output-clarity-ladder` = 12 Skills), add `requiredCoreChecks['sdd-model-setup']`, assert `sdd-model-setup/SKILL.md <= 2,500` B, and raise the manual Skill total cap from `29_500` B to `32_000` B (29,350 + `<= 2,500` = `<= 31,850` B).
**Failure behavior:** Validation failure or cancelled confirmation leaves `~/.config/sdd-mcp/model-roles.yaml` and all host files untouched and removes the private temp file.
**Verification:** `canonical-assets.test.ts`, `target-skill-renderer.test.ts` (44 baseline hashes), and `setup-global.test.ts` verify size caps, `[REFERENCE.md](REFERENCE.md)` link, preset/example/protocol clauses, and global install across all 4 targets.

### D-7: Documentation, steering, and verification gates
**Covers:** FR-9, NFR-3
**Decision:** Update documentation and steering consistently without introducing any retired v6 commands or paths:
- `docs/MODEL-ROUTING.md`: document `orchestrator`, `t3Code`, `orca`, `approvalConsensus` (`enabled` toggle, label-to-model trust model, explicit `approval.reviewers`, `agy` warning), T3 role mapping, Orca safe CLI resolution, activation precedence, and `sdd-model-setup`.
- `docs/WORKFLOW.md`, `docs/INSTALL-GUIDE.md`, `docs/QUICK-GUIDE.md`, `ARCHITECTURE.md`, `README.md`, `AGENTS.md`, `DEPLOYMENT.md`, `.spec/steering/product.md`, `.spec/steering/tech.md`, `.spec/steering/structure.md`: update count to `12 Skills`, document `sdd-model-setup`, `--check-model-roles`, T3 Code / Orca routing, and consensus approval.
- Keep `docs/OPTIMIZATION-v7.md` historical v7.0.0 metrics (`11 Skills`) unchanged.
- Add an `Unreleased` (target `7.1.0`) entry in `CHANGELOG.md`.
- Update `src/__tests__/unit/cli/documentation-consistency.test.ts` to assert `[12, 5, 11]` (12 Skills, 5 agents, 11 runtime dependencies) and assert coverage of `--check-model-roles`, `sdd-model-setup`, `approvalConsensus`, and T3 Code / Orca guidance.
**Failure behavior:** Any drift between packaged Skills, `.claude-plugin/plugin.json`, docs, steering, or baseline hashes fails automated tests in CI.
**Verification:** `npm run build` and `npm run validate` (`tsc --noEmit`, lint ratchet with 0 errors and `<= 99` warnings, `jest --coverage --ci --runInBand`), plus isolated compiled CLI tests.

## Failure Handling

| Failure scenario | Layer | Safe behavior |
|---|---|---|
| Duplicate YAML keys, parse errors, non-string mapping keys (collection/boolean/numeric/unresolved alias), or `toJS()` conversion exceptions | `loadModelConfig` | Parse with `logLevel: 'silent'`; allow `Symbol(<<)` merge keys (`%YAML 1.1`/`!!merge`) and string-scalar aliases; reject aliased duplicate keys (`DUPLICATE_KEY`) and other non-string AST keys before `toJS()`; throw sanitized `CliUsageError` (`code` + line only); 0 stderr leaks, 0 raw values echoed, 0 host writes. |
| Invalid identifier, `..`, reserved `jev`, acronym/segment credential option key, non-`implementer` `worktree`, invalid/empty `phases`, non-boolean `enabled`, or oversized note (`> 1,280` B role / `> 1,600` B consensus) | `loadModelConfig` | Format by `issue.code` + static `issue.params.reason` (never `issue.message`); echo ONLY allowlisted schema keys / `tdd-guide` / numeric (`typeof === 'number'`) array indices; redact all other dynamic keys to `<key>`; never echo values; never truncate. |
| `orchestrator: t3-code` or `orca` with zero matching entries, or consensus reviewer named `agy` | `loadModelConfig` | Succeed with non-fatal warning printed once via `onWarning` before target reports. |
| `--check-model-roles` with absent default `~/.config/sdd-mcp/model-roles.yaml` | `GlobalSetupCLI` | Exit 0 reporting built-in defaults; 0 subprocesses, 0 writes. |
| `--check-model-roles` passed to `GlobalSetupCLI.run()` programmatically | `GlobalSetupCLI` | Throw `CliUsageError`; refuse to install. |
| Active T3 Code provider/model/option unavailable or constrained | Rendered Skill / runtime | Report exact `orchestrator_capabilities` constraint and stop; ask user before fallback; never silently switch providers. |
| Orca detection probe fails vs. active Orca CLI error | Rendered Skill / runtime | Failed initial probe = Orca not active (fall through to official harness); active error = report exact error and stop without falling through to another executable. |
| Consensus reviewer rejects, times out, returns malformed/extra-key/stale JSON, non-empty `blockingFindings`, parent disagrees, reviewer not explicitly in `approval.reviewers`, or `approval.mode !== "delegated-reviewer"` | Rendered Skill / `WorkflowEngineService` | Never auto-approve; never fall back to inline self-review; show all verdicts/findings and ask the human. |
| `sdd-implement` runs while effective evidence mode is `verified` | Rendered Skill / `WorkflowEngineService` | Run strictly serially in parent; no T3 Code or Orca implementation delegation. |

## Verification

1. **Unit tests (TDD):**
   - `src/__tests__/unit/cli/model-role-config.test.ts`: v7 legacy compatibility (`custom/m;v:high`, `!local custom/m;v:high`, `%YAML 1.1` / `!!merge` `<<: *defaults` merge keys, string-scalar alias, aliased duplicate key rejection), all 5 roles with `t3Code`/`orca`, `approvalConsensus` (`enabled: true | false`, omitted/empty/invalid `phases`, missing T3 `providerInstanceId`/`driverKind`, consensus-only file, `jev` rejection, uniqueness), strict allowlists + `..` check, acronym/segment credential-key blocking (`APIKey`, `apikey`, `APISecret`, `AWSCredentials`, `auth_token` rejected; `compatMode` allowed), silent YAML + non-string AST key rejection with empty captured stderr (`DUMMY_PRIVATE_VALUE` absent), secret-like enum value (`sk-SECRET123`) and unknown dynamic keys (`sk-SECRET123`, `DUMMY_PRIVATE_VALUE`) absent from `CliUsageError` (redacted to `<key>`), `tdd-guide` preserved, static `issue.params.reason` tokens surfaced, duplicate-key sanitization, `assertOrchestratorNoteBytes` with `caps.role = 1_080` passing `planner` (`1,037` B) and failing `sdd-implement` (`1,121` B), YAML-reachable 2×max T3 consensus rejection (`1,725` B > `1,600` B), and `agy`/mismatch warnings.
   - `src/__tests__/unit/cli/target-skill-renderer.test.ts`: 40 existing hashes unchanged + 4 new `sdd-model-setup` hashes (44 total), `<= 560` B fixed-template assertion across every variant (incl. suffixes and optional Orca labels), computed `<= 1,280` B role and `<= 1,600` B consensus totals (`estimatedTokens = ceil(characters / 4)`), exact concatenation order/separators, `; T3 wins` emitted only when a T3 sibling exists under `auto`, Codex/Antigravity parity, `orchestrator` filtering, `approvalConsensus.enabled: false` zero-byte check, and `sdd-implement` verified-mode guard with canonical `skills/sdd-implement/SKILL.md` untouched.
   - `src/__tests__/unit/cli/setup-global.test.ts`: `parseArgs` (omitting `checkModelRoles` when absent), `run()` refusing `checkModelRoles: true`, `checkModelRoles()` (0 `runOmpConfigPath` calls, 0 writes, absent default, valid/invalid explicit file, combined `--target`), single-print `onWarning`, and full plumbing to installed Skills.
   - `src/__tests__/unit/cli/canonical-assets.test.ts` & `documentation-consistency.test.ts`: 12 Skills catalog, `sdd-model-setup/SKILL.md <= 2,500` B, total manual Skills `<= 32,000` B, `[REFERENCE.md](REFERENCE.md)` link, return-contract/YAML-examples/presets/protocol assertions, plugin manifest, phase `REFERENCE.md` consensus wording, and all doc/steering checks.
2. **Compiled CLI e2e verification:**
   - `src/__tests__/unit/cli/compiled-cli.e2e.test.ts`: run compiled `dist/cli/sdd-mcp-cli.js setup-global --check-model-roles` and `setup-global` in isolated temporary home directories with official-harness, T3 Code, Orca, and consensus YAML configs.
3. **Full validation gates:**
   - `npm run build`
   - `npm run validate` (`tsc --noEmit`, ESLint ratchet with 0 errors and `<= 99` warnings, and `jest --coverage --ci --runInBand`).
