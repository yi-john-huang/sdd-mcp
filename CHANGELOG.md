# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [7.3.1] - 2026-12-30

### Fixed
- **Status without a feature name:** `sdd-status` failed for the complete project when it could not read one feature, for example a legacy feature whose `tasks.md` has no tasks (`LegacyTaskConflict`). It now lists every readable feature, and it names each other feature with its error in `unreadable`.

## [7.3.0] - 2026-12-30

Review rounds end earlier and do not wait for a reviewer that is not available. The new rules apply to each review cycle, and to each tasks approval, that this version starts. A review cycle or a tasks approval of version 7.2.1 keeps its rules.

### Added
- **Fallback reviewer:** `reviewRounds.fallback` in `model-roles.yaml` names one reviewer that replaces an unavailable reviewer one time in a cycle, in the same round and with no question.
- **Time limit:** Each reviewer run has a deadline of 30 minutes for a phase and 45 minutes for code. `reviewRounds.timeLimitMinutes` changes the two limits. A report before the deadline fails with `ReviewDeadlineNotReached`.
- **Full and fix reviews:** The first review of a reviewer reads everything and can report 30 blocking findings. Later reviews check the open findings and the changed parts only.
- **Follow-up list:** A late finding that is not in a changed part and is not reproduced does not block. The human accepts it or directs a change with the action `follow-up` of `sdd-review-round`. A code review needs a decision for each follow-up before the feature completes.
- **E2E check of an owner task:** A task that owns an e2e case completes only with a passing run of the regression command for its test file. The new actions `record-e2e` and `defer-e2e` of `sdd-spec-impl` store a run and defer a case.

### Changed
- `sdd-review-round` accepts the entries of a round in more than one `record` call. An entry of an unavailable reviewer needs a `reason`.
- `stop` in an open round keeps the verdicts that the round already has. A decision or an approval in such a round needs `stop` first.

### Downgrade
- Version 7.2.1 stops with an error on a feature with version 2 of the gate state, and it changes nothing in the feature. A feature gets this version with its first new review cycle or tasks approval.
- Remove `reviewRounds` from `model-roles.yaml` and run `setup-global` again before you go back to 7.2.1.

## [7.2.1] - 2026-12-29

### Fixed
- **Codex setup after a Codex config change:** Codex can write its own tables, for example from `codex mcp add`, before the end marker of the SDD block in `config.toml`. `setup-global` then stopped with a `modified-entry` conflict and did not update the Codex Skills and agents. It now moves those tables after the block, unchanged, and continues. It still refuses a changed SDD entry.
- **Two processes on one feature:** A workflow call could fail with `ENOENT` when another process released the workflow lock during the path check. The check now treats a file that disappears as an absent file, so the call waits for the lock and gives the correct result, for example `RevisionConflict`.

## [7.2.0] - 2026-12-29

Target release: `7.2.0`.

A feature that this version starts is gated: the rules below apply to it. A feature that an earlier version started keeps the rules of 7.1.0. The schema version of `spec.json` stays 5.

### Added
- **Review rounds:** Another model reviews the requirements, the design, the tasks, and the final code change. The new tool `sdd-review-round` stores each round. A cycle has at most 5 rounds. Without a consensus, the human decides.
- **Regression gate:** The new tool `sdd-gate` checks and sets `evidence.regressionCommand`, and it runs the command after the last task. `evidence.regressionTimeoutMs` sets the time limit.
- **Code review gate:** A gated feature completes only when its complete change has a review consensus or a human confirmation, and the regression tests pass for the same content. A fix of a behavioral finding needs a failing run and then a passing run of one test, and the passing run must be for the current content.
- **Each criterion has a test:** The tasks of a gated feature need an acceptance regression map. It gives each acceptance criterion an e2e case or a reason. A CI report says whether a CI configuration contains the regression command.
- **Final check:** Directly before the completion, the runtime looks again at the files, the regression command, the mapped test files, and the review records. With a difference, the feature stays open.
- **Third-model advice:** `codeReview.escalation` in `model-roles.yaml` names an optional third model for an escalated code review.
- **Same-model warnings:** `setup-global` and `--check-model-roles` warn when an author role and its reviewer use the same model.

### Changed
- The runtime defines 14 tools and registers 13 by default.
- `setup-global` and `--check-model-roles` reject a value of `model-roles.yaml` that has the shape of a known token, and do not show it.
- The CI workflow of this repository runs the unit tests and then the e2e regression tests.

### Downgrade
- Remove `codeReview` from `model-roles.yaml` and run `setup-global` again before you go back to 7.1.0. A 7.1.0 runtime rejects a gated feature between the last task and its completion.

## [7.1.0] - 2026-12-28

Target release: `7.1.0`.

### Added
- **T3 Code and Orca cross-provider model routing:** `~/.config/sdd-mcp/model-roles.yaml` now accepts optional top-level `orchestrator` (`auto` | `t3-code` | `orca` | `none`) and per-role `t3Code` and `orca` route blocks (`planner`, `architect`, `reviewer`, `security-auditor`, `implementer`). When no orchestrator or consensus routes apply, rendered Skills gain zero extra bytes and all 40 existing v7.0.0 baseline hashes stay identical.
- **Toggleable multi-agent spec consensus (`approvalConsensus`):** Configure `approvalConsensus.enabled` (`true` | `false`), `phases` (`requirements`, `design`, `tasks`), and 1–4 `t3Code` and/or `orca` reviewers. Disabling consensus suppresses consensus-note rendering while keeping saved reviewers validated and preserved. Auto-approval requires unanimous parent + reviewer approval AND explicit `.spec/sdd-config.json` `approval.mode: "delegated-reviewer"` with every reviewer listed in `approval.reviewers`; otherwise consensus is advisory only and escalates to the human. Test-case review stays strictly human-only.
- **Guided `sdd-model-setup` Skill (`skills/sdd-model-setup/`):** Ships as the 12th Skill (manual-only, `<= 2,500` B `SKILL.md` plus colocated `REFERENCE.md`) to discover hosts and live T3 Code / Orca catalogs, apply presets or custom routes, toggle `approvalConsensus`, validate a private `0600` temp candidate before confirming/backing up (`0600` `.bak`), and run `setup-global`.
- **Check-only CLI validation (`setup-global --check-model-roles`):** Validates the effective model roles configuration (default or `--model-roles <file>`) with zero subprocesses, zero network calls, and zero host writes.

### Changed
- **Hardened YAML model-role parsing:** `loadModelConfig` parses with `logLevel: 'silent'`, rejects non-string mapping keys, aliased duplicate keys (`&k model` + `*k`), alias-to-merge keys, credential-bearing option keys, reserved reviewer name `jev`, and oversized rendered orchestrator/consensus notes at preflight without truncation, while preserving legacy v7.0.0 selectors, `!local` tags, and `%YAML 1.1` / `!!merge` keys. Validation diagnostics format by Zod issue code and redact arbitrary dynamic keys and values to prevent secret leaks.

## [7.0.0] - 2026-12-27

This release makes the package smaller and installs it once per user. The spec stays on schema version 5, and `.spec/` needs no migration.

### Breaking changes
- **Setup is user-level only.** `setup-global` installs the runtime entry, 11 Skills, and 5 agents for Claude Code, Codex, OMP, and Antigravity. The commands `install`, `install-skills`, `migrate-kiro`, and `migrate-steering` are gone. Each one exits with status 1 and prints the replacement steps. The `sdd-install-skills` binary is gone too.
- The package no longer ships `rules/`, `contexts/`, `hooks/`, `templates/`, or the root `steering/` directory, and it writes no `CLAUDE.md` or `AGENTS.md`.
- **The `tdd-guide` agent and role are retired.** A saved `model-roles.yaml`, or any `--model-roles` file, that still contains `tdd-guide` now makes `setup-global` fail with a usage error before it touches any host. Delete that entry. The `implementer` role covers TDD work.
- The MCP contract goes from 17 to 12 defined tools. `sdd-quality-check`, `sdd-template-render`, `sdd-validate-design`, `sdd-validate-gap`, and `sdd-steering-custom` are gone.
- `sdd-jev-check` is registered only when JEV is enabled, so 11 tools are registered by default.
- The Skills `sdd-steering-custom` and `sdd-test-gen` are gone. `sdd-steering` covers custom steering files, and `simple-task` covers test-only work.
- The server no longer answers `prompts/list` or `resources/list`. It advertises only the `tools` and `logging` capabilities.

### Migration from 3.x to 6.x
1. Delete any `tdd-guide` entry from your model roles file.
2. Run `npx sdd-mcp-server setup-global`. Add `--model-roles <file>`, or save the file as `~/.config/sdd-mcp/model-roles.yaml`.
3. In each old repository, run `npx sdd-mcp-server clean-repo`. The default is a dry run that changes nothing.
4. Review the report. Then run `npx sdd-mcp-server clean-repo --apply`.
5. Reload the host.

`clean-repo` never touches `.spec/`. It keeps the files that you changed. A repository from 3.x has no install manifest, so its generated Skills, rules, and agents need a manual delete. See `docs/INSTALL-GUIDE.md`.

### Added
- `clean-repo` removes what older repository installs left behind: unchanged managed files, the `sdd-mcp` runtime entries, the `mcp__sdd-mcp__*` permission, the install directories in the `.gitignore` block, and the old `.agent/` symlinks. Other MCP servers and your own settings stay. A second run changes nothing.
- `setup-global` installs the agents and accepts `--model-roles <file>`. It reads `~/.config/sdd-mcp/model-roles.yaml` when that file exists.

### Changed
- MCP object results are compact JSON. `tools/list` publishes slim schemas. The server still checks every call against the strict schemas.
- The Skill entrypoints are shorter. Optional detail moved into the `REFERENCE.md` files.
- Setup backs up and removes unchanged copies of retired Skills that an earlier `setup-global` installed.
- The installer renderer version is now 6. The install manifest schema version stays 2.
- The `Dockerfile` and `docker-compose.yml` no longer create, copy, or mount `plugins`, `templates`, or `data` directories. `Dockerfile` runs as `:nonroot` (`USER 65532:65532`), and `docker-compose.yml` runs only the stdio server.
- `tsconfig.json` now excludes `src/__tests__/**/*`, so compiled test helpers no longer ship inside `dist/` or the npm package.
- `isDirectExecution()` in `src/index.ts` compares resolved real paths, and the `dev` script now runs `tsx src/index.ts` (without `watch`, which interfered with stdio). Run `npm run --silent dev` for clean stdio JSON-RPC (plain `npm run dev` prints npm's banner to stdout).
- `.gitignore` drops stale per-repository install comments and lists local host override directories directly.
- All guides now describe the user-level setup, the `clean-repo` migration, and the stdio-only server. `DEPLOYMENT.md` no longer describes HTTP endpoints, databases, or settings that the server does not have.
- Added [docs/OPTIMIZATION-v7.md](docs/OPTIMIZATION-v7.md) with Mermaid diagrams and exact before-and-after measurements.

### Removed
- The plugin subsystem, the i18n subsystem and locale files with their four dependencies, the prompt and resource handlers, dead `DomainService.ts`, and services that nothing called.
- The duplicate root generators `atomicWrite.js`, `documentGenerator.js`, and `specGenerator.js`.
- The quality-check and template services, with Handlebars, the four AST parser dependencies (`@babel/parser`, `@typescript-eslint/typescript-estree`, `acorn`, and `esprima`), and `@babel/types`.

### Fixed
- `docs/WORKFLOW.md` now states that the default allowlist has no shell. A project list in `evidence.allowedCommands` replaces the default list.
- `docs/WORKFLOW.md` now states that `SDD_JEV_API_KEY` is always removed from the child environment, even when listed in `evidence.passEnv`.

### Performance
Measured against the last 6.2.0 commit:

| Metric | 6.2.0 | 7.0.0 |
|---|---:|---:|
| `tools/list`, JEV off | 11,801 B | 4,506 B |
| `tools/list`, JEV on | 11,801 B | 6,164 B |
| All `SKILL.md` files | 36,721 B | 31,558 B |
| Runtime dependencies | 21 | 11 |
| ESLint warnings in the baseline | 316 | 99 |
| Host-visible static bytes, Codex | 3,382 B | 1,431 B |
| Host-visible static bytes, OMP | 2,497 B | 234 B |
| Host-visible static bytes, Claude Code | 2,308 B | 234 B |

The 6.2.0 host-visible bytes are from a full project install, and the 7.0.0 bytes are from `setup-global`. The reductions from the v3.5.1 baseline are 82.15% for Codex, 97.08% for OMP, and 99.07% for Claude Code. These are byte counts, not provider token or cost claims. See [docs/OPTIMIZATION-v7.md](docs/OPTIMIZATION-v7.md) for the full breakdown and diagrams.

## [6.2.0] - 2026-12-26

### Added
- Antigravity CLI (`agy`) as a native target: `install --target antigravity` writes `.agents/` Skills, rules, agents, contexts, guidance, and `mcp_config.json`; `setup-global --target antigravity` writes `~/.gemini/config/`. `setup-global` without `--target` and `--all-tools` now include it. The MCP entry sets `timeoutSeconds: 660`. Codex and Antigravity share `.agents/skills` without conflicts.
- Delegated reviewer approval (opt-in): `.spec/sdd-config.json` `approval.mode` `human` (default) or `delegated-reviewer`, with `approval.reviewers` (default `["agy"]`). `sdd-approve` accepts `approvedBy` and `reviewSidecar` together; the runtime checks that `review/<reviewer>-<phase>-r<revision>.json` holds an `approve` verdict for the exact revision and artifact SHA-256, and records `approved_by` and `review_sidecar` in `spec.json`. Human approvals are unchanged. The test-case checkpoint stays human.
- `docs/QUICK-GUIDE.md`: when to use each Skill, with examples and common Skill combinations. README and WORKFLOW link to it.

### Changed
- `--all-tools` no longer creates legacy `.agent/` symlinks. `--antigravity` still creates them and is deprecated; use `--target antigravity`.

### Fixed
- `install --target omp --all` no longer fails with a hooks error. `--all` skips hooks for hosts without hook support; an explicit `--hooks` still fails.

## [6.1.0] - 2026-11-24

### Added
- GREEN is rejected with `RedSetupFailure` while the latest RED is classified `setup`.
- Evidence is bound to a content fingerprint of the git working tree: `start` stores `start_tree`, and each evidence entry stores `working_tree`. `sdd-status` reports `binding` per task.
- GREEN must run the same `argv` as RED on a changed tree, or it is rejected with `EvidenceContinuityViolation` (`argv-mismatch` or `unchanged-tree`).
- Completion artifacts must be paths that changed since the task started, or their parent directories; others are rejected with `ObservedArtifactMismatch`, listing up to 20 paths, before the verify command runs.
- `sdd-status` for one feature reports `verificationDrift` (task number and up to 50 changed paths) after the latest verified completion, or `verificationBinding: "unavailable"`. It never writes `spec.json`. `sdd-commit` shows drift and labels the commit content unverified.
- `.spec/sdd-config.json` `evidence.verifyCommand` fixes the completion command. COMPLETE may omit `run`; a different `run` is rejected with `VerifyCommandMismatch`. Status and the handoff show the command.
- Inline code in an evidence command (`node -e`, `--eval`, `-p`, `--print`, `python -c`, and the same through `npx` or `npm exec`) is rejected with `EvidenceCommandInlineEval`.
- The RED classifier names setup and assertion patterns for Python, Go, Rust, JVM, and .NET, proven by a fixture corpus.
- The `sdd-correct` Skill fixes a repeated agent failure at the strongest tier (structure, lint or CI, test, then rule text), logs it in `.spec/corrections.md`, and needs explicit approval for any rule text. The log is never loaded into context.
- A Skill blind-test kit in `evals/skills/` (not packaged) for structural Skill changes.
- `sdd-design` offers an optional `## Interface Spike` section for throwaway code under the spec folder.
- CI runs build, strict typecheck, the lint ratchet, and tests on Linux and macOS. `npm run lint:baseline` lowers the warning baseline.

### Changed
- TypeScript runs in `strict` mode with `noImplicitReturns` and `noEmitOnError`.
- `npm run lint` is a lint ratchet: any ESLint error, or any warning count above `scripts/lint-baseline.json` per file and rule, fails.
- The JEV `red` check no longer requires `evidence` when the engine recorded RED. An in-progress task with neither now returns `InvalidParams` instead of a silent skip.
- `sdd-implement` requires one git worktree per parallel slice and does not offer parallel agents in verified mode. It stops for confirmation before deploy or publish, data deletion, force-push, external messages, or credential changes, and records a blocker after 3 failed GREEN attempts. Reports add `Unverified / Could Not Run` and a decision log. `sdd-review` cites a reproducible command for each behavioral finding or labels it unconfirmed.
- `sdd-requirements` accepts acceptance criteria on the label line or the next lines, matching the validator.
- The always-on rules shrink from 10,759 to 3,814 bytes, keeping only what tools do not enforce.

### Removed
- The `validate-sdd-workflow` and `check-test-coverage` hooks, which described a bypass flag and a strictness variable that no tool reads. Reinstalling removes unmodified copies and reports edited ones as `obsolete-modified`.

### Compatibility
- The spec stays on schema version 5. All new `spec.json` fields are optional, and every new check skips when the project is not a git repository or a binding is unavailable.
- The MCP contract stays at 17 tools. Schemas only relax: `complete` may omit `run` when a verify command is configured, and the JEV `red` check may omit `evidence`.
- Rollback: set `SDD_EVIDENCE_MODE=self-reported` to return to caller evidence, or remove `evidence.verifyCommand`. Specs written with bindings stay readable by 6.0.0, which ignores the extra fields.

## [6.0.0] - 2026-11-22

### Added
- Verified execution evidence. `sdd-spec-impl` accepts `run.argv` for `record-red`, `record-green`, and `complete`. The server runs the command in the project root with no shell, a timeout (default 120 s), and a 1 MiB output cap, then records the observed exit code, a SHA-256 of the output, the duration, and a redacted 8 KB excerpt on the task. A RED that exits 0, or a GREEN or completion that exits non-zero, is rejected with the observation in the error details and no write.
- A command allowlist (`node`, `npm`, `npx`, `pnpm`, `yarn`, `bun`, `jest`, `vitest`, `tsc`, `pytest`, `python`, `python3`, `go`, `cargo`, `make`, `mvn`, `gradle`, `dotnet`, or `.spec/sdd-config.json` `evidence.allowedCommands`), a scrubbed child environment (no `SDD_JEV_API_KEY` and no `KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `CREDENTIAL(S)`, or `PAT` names, including joined forms such as `OPENAI_APIKEY`, unless listed in `evidence.passEnv`), and the settings `SDD_EVIDENCE_MODE`, `SDD_EVIDENCE_TIMEOUT_MS`, and `evidence.{mode,timeoutMs}`.
- `sdd-status` reports `evidenceMode` and, per task, whether each recorded entry came from the `engine` or the `caller`, plus the RED classification. The handoff marks completed tasks `(verified)` or `(self-reported)` once any evidence exists.
- New error codes `SelfReportedEvidenceRejected`, `EvidenceCommandNotAllowed`, `EvidenceRunTimedOut`, and `EvidenceRunnerUnavailable`.

### Changed
- Breaking default: evidence mode is `verified`. In this mode an evidence object without `run` is rejected with `SelfReportedEvidenceRejected`. Set `SDD_EVIDENCE_MODE=self-reported` (or `.spec/sdd-config.json` `{"evidence":{"mode":"self-reported"}}`) to keep the 5.5.0 behavior, where caller evidence is saved with `source: "caller"`. Existing `spec.json` files stay readable: the evidence entry is additive and an entry without `source` reads as `caller`; the schema version stays 5.
- `sdd-implement` now passes the test command as `run.argv` for RED, GREEN, and COMPLETE, reads the returned excerpt and classification, and runs the JEV `red` check after RED is recorded. A RED classified `setup` or `ambiguous` may be recorded again after the test is fixed; an `assertion` RED is final.
- The JEV `red` check judges the engine's persisted excerpt when one exists and binds its sidecar to the output hash; the caller summary is ignored in that case.
- The evidence command runs under a per-feature evidence-run lock instead of the feature lock, so `sdd-status`, JEV checks, and handoff reads no longer fail with `LockTimeout` while tests run. Task actions on one feature still run one command at a time.
- A run settles within 1 s after the program exits, even when a descendant that left the process group keeps stdout open. On timeout, group members that ignored SIGTERM are killed.
- On Windows, `npm`, `npx`, `yarn`, and `pnpm` resolve through `PATH` and `PATHEXT`; `.cmd` and `.bat` files run through `cmd.exe /d /s /c` under their original name with escaped arguments, because Node cannot spawn them without a shell. A relative program resolves against the project root. An `argv` element containing a carriage return or line feed is rejected with `InvalidParams` on every platform.
- The Codex registration sets `tool_timeout_sec = 660`, so Codex waits for the longest evidence command instead of abandoning it after its 60 s default.
- The MCP contract stays at 17 tools. `sdd-spec-impl` gains the optional `run` input; the 5.5.0 request shape remains valid.

## [5.5.0] - 2026-10-20

### Added
- Add opt-in, advisory JEV checks that call the TypeSafe Jev decision API. They judge requirements testability, design-to-requirement fidelity, planned test cases, RED validity, security finding triage, and coding-principle adherence. JEV is off by default. It needs `SDD_JEV_ENABLED` (or `.spec/sdd-config.json`) and `SDD_JEV_API_KEY`. Code excerpts need the separate `SDD_JEV_ALLOW_CODE`.
- Add the `sdd-jev-check` MCP tool, the 17th tool. It never changes `spec.json`, approval, validation, or the next action. Results are saved as sidecar files bound to the artifact revision and SHA-256.
- Add a local RED classifier. It flags setup failures such as `Cannot find module` and `TS2304` without any request.
- Redact secrets from every JEV request, bound excerpts to 15 lines around a finding and 8 KB per request, and never send `.env*` files, keys, lockfiles, or generated output.
- Add an optional `baseRef` input to the `security` and `principles` checks of `sdd-jev-check`. A PR or branch review can now judge already-committed changes: the change set is everything that differs between the merge base of `baseRef` and `HEAD`, and the working tree. `baseRef` is validated before any Git command runs and resolved with read-only Git (`--end-of-options`, Git 2.30 or later). A bad ref gives a `skipped` result with the reason `invalid-base-ref`. Without `baseRef`, behavior is unchanged.
- Committed-range results are saved as `jev-review-<kind>-range-<hash>.json`, bound to the merge-base commit, the `HEAD` commit, and the diff hash. `sdd-commit` still matches staged diffs only.

### Changed
- The tool contract grows from 16 to 17 tools. The 16 existing tools keep their inputs and outputs.
- Seven Skills (`sdd-requirements`, `sdd-design`, `sdd-tasks`, `sdd-implement`, `sdd-review`, `sdd-security-check`, `sdd-commit`) show at most one JEV line. `sdd-commit` only reads a saved sidecar.
- `sdd-security-check` and the `security-auditor` agent now forbid contact with the audited target or its systems. The agent still has no network access. Only the parent may make the opt-in JEV triage call.
- The installer git-ignores code-review sidecars (`.spec/reviews/` and `jev-review-*`).
- `.claude-plugin/plugin.json` now lists `sdd-review-test-cases` and `sdd-jev-check`.
- JEV score answers are zero-based only: an integer from 0 to the index of the last level. Any other value is `invalid-response`. Sidecars no longer record a score base. The question-set version is now 3, so JEV ignores sidecars saved by earlier versions.
- `sdd-review` and `sdd-security-check` pass the PR or branch base as `baseRef` when they run the JEV code checks.

### Fixed
- `sdd-status`, `sdd-context-load`, and other reads of a missing feature no longer create an empty `.spec/specs/<feature>/` folder. They report `Feature metadata not found` as before.
- `sdd-init` now accepts an empty feature folder left behind by earlier versions. It still rejects a folder that contains files with `Feature already exists`.

- `sdd-jev-check` no longer reports `unavailable (invalid-response)` against the real TypeSafe Jev API (model `jev-1.13.0`). The response validator now accepts the real answer shape: `type`, `confidence`, `legend`, `probabilities`, and unknown extra fields. A `type` that differs from the question type, a `legend` with a different number of levels, a `choice` outside the question labels, and a `noul` outside 0 to 1 are still `invalid-response`.
- A score level is now the highest-probability entry of `probabilities` (ties go to the lowest index) when that object is valid, and `round(score)` otherwise. The level must stay within 0 to the last level index. The raw fractional score is kept, and sidecars accept it. The question-set version stays 3 and the sidecar schema stays 1, because the questions and the stored fields do not change.

### Documentation
- Add the Optional JEV advisory section to `docs/WORKFLOW.md`. Update the tool count in the README and `ARCHITECTURE.md`.

## [5.4.0] - 2026-10-04

### Added
- Add the `output-clarity-ladder` skill. It applies to explanation, summary, and teaching replies. It writes about 80% of the way to ASD-STE100. It moves to a diagram, HTML page, or explainer video only when that format makes the same facts easier to understand.
- Ship Japanese (`references/ja.md`) and Traditional Chinese (`references/zh-TW.md`) guidance with the skill. Other languages use the English rules.

### Changed
- `output-clarity-ladder` is the only model-invocable skill. Claude Code and OMP render it without `disable-model-invocation`. Codex renders `allow_implicit_invocation: true`. All workflow skills stay manual-only.
- Root guidance and the `CLAUDE.md` and `AGENTS.md` templates name the skill in one sentence.
- Validation blockers and recoverable runtime errors state the fact, then the next action. Each message has at most 2 sentences and at most 25 words per sentence. Error codes, blocker references, and numeric limits do not change.

### Build
- Add GitHub Actions CI for pull requests and pushes to `develop`.
- Automate releases. A `develop` to `master` pull request commits the next version, chosen from Conventional Commits or a `release:*` label. The merge publishes to npm with trusted publishing and creates the tag and GitHub Release. See `docs/RELEASING.md`.

### Documentation
- Rewrite the README, `AGENTS.md`, `ARCHITECTURE.md`, `DEPLOYMENT.md`, and the guides in `docs/` to follow the skill's writing rules. Headings, commands, links, and numbers stay the same.

## [5.3.0] - 2026-10-02

### Changed
- Review, security-check, and multi-slice implementation skills ask once per session whether to run inline or use project agents (only when agents are installed); planning skills never ask and Codex planning skills no longer auto-delegate.
- Executing skills now report mode, agents started, parallelism, configured model/effort, and fallbacks; README and Model Routing document profile-to-agent availability and how to verify.
- Installed root guidance (`CLAUDE.md`/`AGENTS.md`) and the `sdd-commit` skill now forbid `Co-Authored-By:` trailers and "Generated with Claude Code" lines in commits and pull requests.

### Documentation
- Document profile-to-agent availability and host-specific verification: Claude Code `/tasks`, per-subagent transcripts, and `SubagentStart`/`SubagentStop` hooks; Codex and OMP rely on the execution report.
- Add the 5.2.0-to-5.3.0 upgrade path.

## [5.2.0] - 2026-09-29

### Changed
- Default role routes now pin Claude Code skills/agents to `claude-opus-5-5`/high for advisory work and `claude-sonnet-5-5`/medium for implementation/TDD; Codex and OMP use GPT-6 Sol/xhigh and GPT-6 Luna/medium respectively.

### Fixed
- Route invoked OMP SDD skills through a project extension that applies their configured model and thinking level for the turn and restores the prior session route afterward; Claude Code continues to use native skill model/effort frontmatter.

### Documentation
- Document Claude Code 2.1.284 as the minimum version for both pinned 5.5 skill defaults and the 5.1.1-to-5.2.0 installer upgrade path.

## [5.1.1] - 2026-09-28

### Documentation
- Document the source-checkout `npx` failure and local CLI workaround; published installs from other projects are unaffected.

## [5.1.0] - 2026-09-27

### Fixed
- Report the runtime lock path when personal setup cannot acquire its install lock, rather than attributing the failure to an untouched host configuration file.
- Recheck installer backup containment after creating its parent directory, refusing a symlinked path before copying managed content.

### Added
- One-time `setup-global` installation of personal MCP runtime registrations and rendered manual Skills for Claude Code, Codex, and OMP, with native environment/profile discovery, separate ownership stores, preserved conflicts, and serialized upgrades.
- Executable `bootstrap.sh` wrapper and native `npx` setup entrypoint; global setup leaves Claude permission settings and repositories untouched.
- Consistent project workspace selection through nonempty `CLAUDE_PROJECT_DIR`, with working-directory fallback for other runtime launches.
- `install --model-roles <file>` accepts validated YAML overrides for SDD agent models and effort levels in generated Codex and OMP agents and in Claude Code skills and subagents.

## [5.0.1] - 2026-09-18

### Fixed
- Accept requirement metadata values on lines following their labels, including the documented numbered list beneath `**Acceptance Criteria:**`. Valid multiline requirements no longer fail with `MissingMetadata` or `AcceptanceCriteriaMissing` ([#50](https://github.com/yi-john-huang/sdd-mcp/pull/50), thanks to @jakehsiaos).

### Documentation
- Clarified inline and multiline requirement metadata formatting and updated installation examples to 5.0.1.

## [5.0.0] - 2026-07-25

### Added
- Schema-v5 disk-authoritative workflow state with revision/hash-bound submissions, approvals, test-case checkpoints, deterministic phase validation, crash journals, and durable TDD task progress.
- Mandatory project-scoped MCP runtime registration for Claude Code, Codex, and OMP installs, committed with manifest-v2 ownership and preserve-first recovery.

### Changed
- Made the four phase Skills the public Formal SDD workflow: Skills own method and human gates while MCP owns canonical writes, validation, governance, context, and continuation.
- Updated compact context handoffs, native target renderers, onboarding, and runtime references for the Skill-governed 16-tool contract.

### Security
- Added owner-fenced cross-process locks, CAS mutation and recovery checks, approved-artifact drift blocking, symlink containment, bounded machine fields, and strict runtime-config ownership validation.

## [4.0.0] - 2026-07-19

### Added
- First-class Oh My Pi target with native `.omp/AGENTS.md`, `.omp/skills`, `.omp/agents`, `.omp/rules`, and `.omp/contexts` output; interactive installation now selects Claude Code, Codex, or OMP.
- Managed generated-file ownership in `.sdd-mcp/install-manifest.json`, automatic upgrades for unchanged assets, conflict preservation for modified assets, and reversible `--refresh-generated` backups under `.sdd-mcp/backups/`.
- Packaged offline `npx sdd-mcp-server context-report` command for static target-tree measurements and privacy-preserving OMP session usage aggregation.

### Changed
- Unified all packaged MCP entrypoints on the exact 16-tool TypeScript runtime. Feature-scoped tools now use `featureName`; exact-response `ifNoneMatch` fingerprints avoid returning unchanged context.
- Made all SDD skills manual-only with Claude `/<name>`, Codex `$<name>`, and OMP `/skill:<name>` invocation, compact entrypoints, on-demand references, and target-native rule scoping.
- Changed OMP high-level work to run inline on Sol/medium by default. Native `.omp/agents` Sol/xhigh advisors are explicit opt-in, limited to one child, and cannot nest or retry; Claude uses current-turn Opus/Sonnet overrides and Codex may request one Sol/xhigh custom advisor.
- Clarified that OMP Markdown hook assets are not executable native hooks; explicit OMP hook installation is rejected.

### Performance
- Fresh full-install repository static payload fell **74.37% for Codex**, **83.21% for OMP**, and **95.64% for Claude Code** relative to the v3.5.1 baseline.
- Comparable provider-reported three-run median cost improved **6.83%** for simple tasks, **11.79%** for medium implementation, **14.09%** for requirements, **9.12%** for design, **1.74%** for security, and **1.87%** for repeated context; all task-quality checks passed.
- Static byte-derived `estimatedTokens` and provider-reported usage/cost are reported as separate metrics; installed bytes are not presented as actual tokenizer counts.

## [3.5.1] - 2026-07-19

### Changed
- Codex implementation and TDD routing now uses `gpt-5.6-sol` with `medium` reasoning instead of the previous Luna/max route.

## [3.5.0] - 2026-07-13

### Added
- Interactive `codex` or `claude-code` target selection for full-profile installs, plus explicit `--target` support for automation.
- Native Codex skills, guidance, TOML agents, root instructions, and safe lifecycle hooks.
- Central role routing: Sol/xhigh for high-level Codex work and Luna/max for implementation and TDD; Terra remains supported without a default role.
- Specialist delegation guidance in phase skills with compact handoffs and explicit fallback behavior.

### Changed
- Installer writes are preserve-first and `.gitignore` receives an idempotent target-specific managed block.
- `--codex` is now a deprecated alias for `--target codex`.
- Architecture, workflow, migration, and agent guidance now describe both native target layouts.

### Fixed
- Track `sdd-entry.js` as executable so local `npx` binary preparation does not dirty the worktree.
- Codex hook installs now emit a CommonJS-safe `.mjs` runner and resolve commands from the repository root when invoked in a subdirectory.
- Target installers reject symlinked or out-of-root destinations and report optional integration, template, and invalid guidance-path failures structurally.

## [3.4.0] - 2026-06-22

### Added
- **Automatic context handoffs**: Phase approvals now generate compact handoff files under `.spec/specs/{feature}/context/`
  - `sdd-context-load` defaults to compact context for routine workflow continuation
  - Supports `compact`, `standard`, and `full` context loading modes
  - Reports estimated token reduction using deterministic source-vs-handoff estimates
- **Optional TDD test-case review checkpoint**:
  - `sdd-init` and `sdd-tasks` can enable `reviewTestCases`
  - New `sdd-review-test-cases` tool marks the checkpoint reviewed
  - Task approval and implementation readiness are blocked until review when the checkpoint is required

### Changed
- **Default install profile is lean**: `npx sdd-mcp-server install` now installs skills, steering, and hooks by default
  - Use `--profile full` or `--all` to install rules, contexts, and agents too
- **Context management guidance**: README, architecture docs, and project steering now document compact handoffs and generated install outputs
- **Generated install artifacts ignored**: `.claude/`, `.agents/`, and `.codex/` generated component outputs are excluded from new tracking

### Fixed
- **Context-load validation**: `sdd-context-load` now errors for missing features instead of creating synthetic handoff files for mistyped feature names
- **Version metadata**: package lock metadata is synchronized with the published package version and current bin layout

## [3.3.0] - 2026-02-07

### Added
- **Multi-Tool Install Support**: New CLI flags to generate support for additional AI tools alongside Claude Code
  - `--codex` — Generates `AGENTS.md` in project root for OpenAI Codex CLI with component summary tables and file path references
  - `--antigravity` — Creates `.agent/` directory with relative symlinks (`workflows/` → skills, `rules/` → rules) for Google Antigravity
  - `--all-tools` — Enables both Codex and Antigravity integrations
  - Flags are additive: Claude `.claude/` install always runs as the canonical source of truth
- **Shared `find-package-root` utility**: Extracted duplicated package root discovery logic into `src/cli/utils/find-package-root.ts`
  - `findPackageRoot()` — Walk up directory tree to find sdd-mcp-server package
  - `getDistCliDir()` — Resolve `dist/cli` with npx symlink support
  - `findTemplate()` — Locate template files within the package
- **New files**: `src/cli/tool-support/codex.ts`, `src/cli/tool-support/antigravity.ts`, `templates/codex-AGENTS.md`
- **26 new tests**: Full coverage for AGENTS.md generation, symlink creation, CLI flag parsing, custom paths, error handling

### Changed
- **Custom path support**: Both `--codex` and `--antigravity` respect `--path`, `--rules-path`, `--agents-path`, and `--steering-path` flags
  - AGENTS.md references effective install paths, not hardcoded defaults
  - Symlinks point to actual install targets, not assumed `.claude/` layout

### Usage
```bash
npx sdd-mcp-server install                       # Claude only (default)
npx sdd-mcp-server install --codex               # Claude + Codex CLI
npx sdd-mcp-server install --antigravity         # Claude + Antigravity
npx sdd-mcp-server install --all-tools           # Claude + all integrations
```

## [3.2.0] - 2026-02-01

### Added
- **CLAUDE.md generation**: `install` command now generates `CLAUDE.md` in project root with component overview

### Changed
- **Steering docs migrated**: Static steering documents moved to `.claude/` component structure

## [3.1.1] - 2026-01-28

### Fixed
- **npx symlink resolution**: Fixed path resolution when running via `npx`
  - `npx sdd-mcp-server install --all` now works correctly
  - Issue was `path.resolve` not following `.bin/` symlinks
  - Fix: Use `fs.realpathSync` to resolve symlinks before walking up directory tree

## [3.1.0] - 2026-01-25

### BREAKING CHANGES
- **Steering Consolidation**: Static steering documents merged into agents/rules/skills
  - `principles.md` → merged into `rules/coding-style.md`
  - `tdd-guideline.md` → merged into `agents/tdd-guide.md`
  - `linus-review.md` → merged into `agents/reviewer.md`
  - `owasp-top10-check.md` → merged into `agents/security-auditor.md`
  - `commit.md` → merged into `skills/sdd-commit/SKILL.md`
  - `AGENTS.md` → removed (meta-documentation)
- **Steering directory now only contains project-specific templates**:
  - `product.md` - Product description template
  - `tech.md` - Technology stack template
  - `structure.md` - Project structure template

### Added
- **`migrate-steering` CLI command**: Migrate existing projects to new consolidated structure
  - `npx sdd-mcp-server migrate-steering` - Migrate current directory
  - `npx sdd-mcp-server migrate-steering --dry-run` - Preview changes
  - `npx sdd-mcp-server migrate-steering --path ./my-project` - Migrate specific project
  - Automatically backs up existing steering to `.spec/steering.backup/`
  - Preserves project-specific templates (product.md, tech.md, structure.md)

### Changed
- **Enhanced `rules/coding-style.md`**: Now includes complete SOLID, DRY, KISS, YAGNI, SoC principles with code examples and anti-patterns
- **Enhanced `agents/reviewer.md`**: Now includes Linus-style 5-layer thinking framework, "Good Taste" philosophy, and backward compatibility rules
- **Enhanced `agents/tdd-guide.md`**: Now includes comprehensive TDD methodology, test pyramid guidance, coverage targets, and language-specific tooling
- **Enhanced `agents/security-auditor.md`**: Now includes detailed OWASP Top 10 checklist with code examples and remediation guidance
- **Enhanced `skills/sdd-commit/SKILL.md`**: Now self-contained with complete conventional commits format

### Removed
- **Static steering documents** (merged into components):
  - `steering/AGENTS.md`
  - `steering/commit.md`
  - `steering/linus-review.md`
  - `steering/owasp-top10-check.md`
  - `steering/principles.md`
  - `steering/tdd-guideline.md`

### Migration Guide
```bash
# 1. Update to v3.1
npm update sdd-mcp-server

# 2. Preview migration (recommended)
npx sdd-mcp-server migrate-steering --dry-run

# 3. Run migration
npx sdd-mcp-server migrate-steering

# 4. Update .claude/ components with latest versions
npx sdd-mcp-server install --all
```

The static steering content now lives in enhanced components:
- Design principles: `.claude/rules/coding-style.md`
- TDD methodology: `.claude/agents/tdd-guide.md`
- Review criteria: `.claude/agents/reviewer.md`
- Security checklist: `.claude/agents/security-auditor.md`
- Commit format: `.claude/skills/sdd-commit/SKILL.md`

## [3.0.3] - 2026-01-24

### Fixed
- **npm Package Missing Directories**: Added `rules/`, `contexts/`, `agents/`, `hooks/` to package.json `files` array
  - v3.0 component directories were not being published to npm
  - Caused `ENOENT: no such file or directory` errors when using `npx sdd-mcp-server install --all`
  - All 6 component types now correctly included in npm package

## [3.0.2] - 2026-01-24

### Fixed
- **npx Path Resolution**: Fixed `getDirname()` to resolve paths correctly when running via npx
  - Script location now found via `process.argv[1]` first (works with npx)
  - Falls back to `process.cwd()` for local development
  - Package root detection via `package.json` with `name: 'sdd-mcp-server'` check
  - Resolves steering directory not found errors in npx execution

## [3.0.1] - 2026-01-24

### Added
- **Workflow Documentation**: Created `docs/WORKFLOW.md` with 5 Mermaid sequence diagrams
  - Session start flow with hooks and steering
  - SDD workflow (feature development)
  - Code review flow
  - Pre-tool hook flow
  - Component installation sequence

### Fixed
- **HookLoader ESM Import**: Added missing `.js` extension to BaseManager import

### Changed
- **Code Simplification**: Ran code-simplifier agent on install-skills.ts (~50 lines reduced)
- **gitignore**: Added `.serena/` to AI tool configs section

## [3.0.0] - 2026-01-23

### BREAKING CHANGES
- **Plugin Architecture**: Transformed from basic MCP server to comprehensive Claude Code plugin system
- **6 Component Types**: Skills, Steering, Rules, Contexts, Agents, Hooks
- **Unified CLI**: `npx sdd-mcp-server install` with `--rules`, `--contexts`, `--agents`, `--hooks`, `--all` flags

### Added
- **4 New Managers**: RulesManager, ContextManager, AgentManager, HookLoader
  - All extend BaseManager for consistent discovery/install patterns
  - Full DI container integration
- **6 Rule Files**: coding-style, testing, security, git-workflow, error-handling, sdd-workflow
- **5 Context Files**: dev, review, planning, security-audit, research
- **6 Agent Files**: planner, architect, reviewer, implementer, security-auditor, tdd-guide
- **7 Hook Files**: validate-sdd-workflow, check-test-coverage, update-spec-status, log-tool-execution, load-project-context, save-session-summary, remind-uncommitted-changes
- **3 New Skills**: sdd-review (Linus-style code review), sdd-security-check (OWASP audit), sdd-test-gen (TDD)
- **Plugin Manifest**: `.claude-plugin/plugin.json` for Claude Code integration
- **58 New Tests**: Full TDD coverage for component managers

### Changed
- **Install CLI**: Unified command supports all component types
  - `--all` installs everything (skills, steering, rules, contexts, agents, hooks)
  - `--skills`, `--steering`, `--rules`, `--contexts`, `--agents`, `--hooks` for selective install
  - Default behavior unchanged (skills + steering)
- **Directory Structure**: New component directories at package root
  - `agents/*.md` - AI personas
  - `rules/*.md` - Always-active guidelines
  - `contexts/*.md` - Mode-specific prompts
  - `hooks/**/*.md` - Event-driven automation

### Technical
- **BaseManager Pattern**: Extracted common functionality from SkillManager
- **DI Container**: New TYPES symbols for each manager
- **199 Total Tests**: All passing with full coverage

### Inspired By
- everything-claude-code architecture patterns for comprehensive AI guidance

## [2.2.1] - 2026-01-15

### Fixed
- **CLI Command Fix**: Fixed `npx sdd-mcp` not working due to npm package name collision
  - Another npm package named `sdd-mcp` exists, causing `npx sdd-mcp` to run the wrong package
  - Now use `npx sdd-mcp-server` for all CLI commands
  - Created unified entry point (`sdd-entry.js`) that handles both CLI and MCP server mode

### Changed
- **Unified Entry Point**: `sdd-mcp-server` bin now handles CLI commands AND MCP server
  - `npx sdd-mcp-server install` - Install skills and steering
  - `npx sdd-mcp-server install --list` - List available content
  - `npx sdd-mcp-server migrate-kiro` - Migrate .kiro to .spec
  - `npx sdd-mcp-server --help` - Show help
  - `npx sdd-mcp-server` (no args) - Start MCP server
- **Removed bin entry**: Removed `sdd-mcp` bin entry to avoid confusion
- Updated all documentation to use `npx sdd-mcp-server` instead of `npx sdd-mcp`

## [2.1.0] - 2026-01-12

### BREAKING CHANGES
- **Directory Rename**: SDD specification directory renamed from `.kiro/` to `.spec/`
  - New projects will use `.spec/` automatically
  - Legacy `.kiro/` directories still supported for backwards compatibility

### Added
- **Migration CLI Tool**: `npx sdd-mcp-server migrate-kiro` to migrate existing projects
  - `--dry-run` flag to preview changes
  - `--force` flag to overwrite existing `.spec/` directory
  - `--path` flag to specify project directory
- **Unit Tests**: 6 new tests for migration tool

### Changed
- All source code updated to use `.spec/` with `.kiro/` fallback
- Documentation updated (README, ARCHITECTURE, AGENTS.md)
- Steering documents updated to reference `.spec/steering/`

### Migration Guide
```bash
# Preview what will be migrated
npx sdd-mcp-server migrate-kiro --dry-run

# Perform migration
npx sdd-mcp-server migrate-kiro
```

## [2.0.3] - 2026-01-12

### Added
- **CLI Subcommand Support**: `npx sdd-mcp-server install-skills` now works correctly
  - Created new `sdd-mcp-cli.ts` as the main CLI entry point
  - Supports `install-skills` subcommand with all existing options
  - Shows help with `npx sdd-mcp-server --help`

### Technical
- `sdd-mcp` binary now points to `dist/cli/sdd-mcp-cli.js` instead of `dist/index.js`
- MCP server is still accessible via `npx sdd-mcp-server`

## [2.0.2] - 2026-01-12

### Fixed
- **Skill Installation CLI**: Fixed `npx sdd-mcp-server install-skills --list` returning empty results
  - Added proper ESM support using `import.meta.url` for `__dirname` resolution
  - Fixed path resolution to check multiple paths and return the first existing one
  - Fixed ESM main module detection (was incorrectly checking for `require` which doesn't exist in ESM)

### Technical
- Updated `src/cli/install-skills.ts` with ESM-compatible path resolution
- Skills directory is now correctly found in all execution contexts (npx, global install, local)

## [2.0.1] - 2026-01-12

### Changed
- **Codebase Simplification**: Removed 7,131 lines of dead code and legacy tests
  - Cleaned up unused utility functions and helper methods
  - Removed legacy test files that were no longer relevant to current architecture
  - Streamlined codebase for better maintainability

### Technical
- **Code Reduction**: -7,131 lines removed
- **Improved Maintainability**: Cleaner codebase with only active, relevant code
- **No Breaking Changes**: All existing functionality preserved

## [2.0.0] - 2026-01-12

### BREAKING CHANGES
- **Hybrid Architecture**: Restructured as MCP Tools + Claude Code Agent Skills
  - MCP Tools: Action-oriented operations (init, status, approve, quality-check, validate, spec-impl)
  - Agent Skills: Template/guidance-heavy operations (requirements, design, tasks, steering, implement, commit)
- **Directory Rename**: `.kiro/` → `.spec/` for new projects (legacy `.kiro/` still supported)
- **Removed MCP Tools**: `sdd-requirements`, `sdd-design`, `sdd-tasks`, `sdd-steering`, `sdd-steering-custom`, `sdd-implement` → Now Agent Skills
- **Renamed Steering Document**: `security-check.md` → `owasp-top10-check.md`

### Added
- **New `/simple-task` Skill**: Quick implementation path for small features, bug fixes, and enhancements
  - References steering documents (TDD, principles, linus-review, OWASP) as needed
  - User-driven choice between simple task vs full SDD workflow
- **Agent Skills System**: 9 Claude Code skills with on-demand loading
  - `/simple-task`: Quick implementation with best practices
  - `/sdd-requirements`: EARS-formatted requirements generation
  - `/sdd-design`: Architecture design with Linus principles
  - `/sdd-tasks`: TDD task breakdown with test pyramid
  - `/sdd-implement`: Implementation guidelines (SOLID, security, TDD)
  - `/sdd-steering`: Project-specific steering documents
  - `/sdd-steering-custom`: Custom steering with inclusion modes
  - `/sdd-commit`: Commit/PR guidelines with conventional commits
- **Skill Installation CLI**: `npx sdd-mcp-server install-skills` to install skills to project
- **SkillManager**: New `src/skills/SkillManager.ts` for skill discovery and installation
- **New MCP Tool**: `sdd-list-skills` to list available Agent Skills
- **Two Development Paths**: Users choose between `/simple-task` (quick) or full SDD workflow (formal)

### Changed
- **Token Efficiency**: ~55% fewer tokens by loading skills on-demand instead of always-on steering
  - Old: ~3,800 tokens loaded for every operation
  - New: ~1,700 tokens loaded only when skill invoked
- **Language-Agnostic Skills**: All skills updated to be programming language agnostic
  - Removed hardcoded `package.json` references
  - Generic "project manifest" terminology with multi-language examples
  - Support for npm, pip, cargo, go mod, maven, etc.
- **Reference Documents Architecture**: Steering documents (TDD, principles, linus-review, OWASP) are now reference documents that skills can invoke, not always-loaded
- **AGENTS.md**: Completely rewritten for hybrid architecture with two development paths
- **ESLint Configuration**: Fixed and relaxed for gradual adoption (0 errors, warnings only)

### Fixed
- ESLint configuration error: `@typescript-eslint/recommended` → `plugin:@typescript-eslint/recommended`
- Added ignore patterns for test files in ESLint
- Relaxed strict TypeScript rules to warnings for pre-existing code

### Technical
- **New Files**:
  - `skills/simple-task/SKILL.md`
  - `skills/sdd-requirements/SKILL.md`
  - `skills/sdd-design/SKILL.md`
  - `skills/sdd-tasks/SKILL.md`
  - `skills/sdd-implement/SKILL.md`
  - `skills/sdd-steering/SKILL.md`
  - `skills/sdd-steering-custom/SKILL.md`
  - `skills/sdd-commit/SKILL.md`
  - `src/skills/SkillManager.ts`
  - `src/cli/install-skills.ts`
  - `src/__tests__/unit/skills/SkillManager.test.ts`
  - `src/__tests__/unit/cli/install-skills.test.ts`
- **Test Coverage**: 25 new tests for skills infrastructure (107 total tests passing)
- **Package Updates**: Added `skills/**/*` to published files, new `sdd-install-skills` binary

### Migration Guide
```bash
# 1. Update package
npm update sdd-mcp-server

# 2. Install skills to your project
npx sdd-mcp-server install-skills

# 3. (Optional) Rename directories for new projects
mv .kiro .spec

# 4. (Optional) Rename steering document
mv .spec/steering/security-check.md .spec/steering/owasp-top10-check.md

# 5. Use new workflow
# Simple features: /simple-task <description>
# Complex features: Full SDD workflow (sdd-init → /sdd-requirements → etc.)
```

## [1.8.1] - 2025-12-02

### Fixed
- Missing `zod` dependency causing load error on some systems.

## [1.8.0] - 2025-11-22

### Changed
- **MCP Tool Standardization**: Standardized all documentation and generated files to use MCP tool calls (e.g., `sdd-init`) instead of legacy slash commands (e.g., `/kiro:spec-init`)
  - Updated `AGENTS.md` generation logic in `staticSteering.ts`, `SDDToolAdapter.ts`, and `index.ts`
  - Updated `README.md` documentation and examples
  - Ensures consistent tool usage across all AI agents (Claude Code, Cursor, etc.)
- **AGENTS.md Generation**: Fixed `sdd-steering` to correctly generate `AGENTS.md` with the new MCP tool call format
  - Now includes correct paths and command references
  - Removes outdated references to `/kiro:` commands

## [1.7.0] - 2025-11-07

### Fixed
- **Module Loading Cross-Context Support**: Enhanced module loader to support both TypeScript and JavaScript execution contexts
  - Module loader now tries both `.ts` and `.js` extensions (also `.mjs`, `.cjs`) for maximum compatibility
  - Works correctly in dev mode (`npm run dev`, `tsx src/index.ts`) and production (`npm start`, `npx`)
  - Fixes issue where TypeScript sources couldn't be loaded when `dist/` didn't exist

### Added
- **Fallback Control**: New `SDD_ALLOW_TEMPLATE_FALLBACK` environment variable for controlling document generation behavior
  - Default: `false` - Commands fail fast with actionable error messages when modules cannot be loaded
  - Set to `true` - Allow fallback to generic templates (useful for development/debugging)
  - Provides clear guidance: "run `npm run build`" or "set SDD_ALLOW_TEMPLATE_FALLBACK=true"
  - Prevents silent generation of generic documents that don't reflect actual codebase
- **Shared Error Handler**: Centralized `handleLoaderFailure()` function for consistent error handling across all document generation commands
  - Used by `handleSteeringSimplified`, `handleRequirementsSimplified`, `handleDesignSimplified`, `handleTasksSimplified`
  - Provides detailed error messages with troubleshooting steps
  - Logs fallback decisions for debugging

### Changed
- **Error Handling Philosophy**: Changed from "silent fallback" to "fail fast with guidance"
  - Previously: Module load failures silently fell back to generic templates
  - Now: Module load failures throw descriptive errors by default (unless SDD_ALLOW_TEMPLATE_FALLBACK=true)
  - Ensures operators are aware when documents don't reflect actual codebase analysis

## [1.6.2] - 2025-11-05

### Fixed
- **Module Loading**: Unified module loading system for cross-context compatibility
  - Fixed `sdd-steering` generating generic templates when run via `npx -y sdd-mcp-server@latest`
  - Created `src/utils/moduleLoader.ts` with fallback path resolution for different execution contexts
  - Updated `handleSteeringSimplified()`, `handleRequirementsSimplified()`, `handleDesignSimplified()`, and `handleTasksSimplified()` to use dynamic module loader
  - Module loader tries multiple paths: `./utils/*.js` (dist), `../utils/*.js` (subdirectory), `./*.js` (root), `../*.js` (alternative root)
  - Now works correctly across all execution methods: npx, node dist/index.js, npm run dev, npm start
  - Debug logging shows which path succeeded for troubleshooting
  - Graceful fallback to template generation with clear error messages when modules cannot be loaded

### Added
- **Testing**: Comprehensive unit tests for moduleLoader (`src/__tests__/unit/utils/moduleLoader.test.ts`)
  - Tests for successful module loading
  - Tests for fallback path resolution
  - Tests for error handling and error message format
  - 100% test coverage for moduleLoader functionality

## [1.6.1] - 2025-10-30

### Changed
- **Documentation**: Updated README.md with v1.6.0 architecture refactoring information
  - Added v1.6.0 announcement highlighting 5 focused services
  - Updated version references from 1.4.5 to 1.6.0 in Quick Start examples
  - Emphasized scored semantic detection and improved maintainability

## [1.6.0] - 2025-10-30

### Changed
- **Architecture Refactoring**: Decomposed `RequirementsClarificationService` from "God Class" into focused, single-responsibility services following Domain-Driven Design principles
  - **SteeringContextLoader**: Pure I/O service for loading steering documents from filesystem
  - **DescriptionAnalyzer**: Pure analysis service using scored semantic detection (0-100 per category)
  - **QuestionGenerator**: Pure transformation service generating questions from analysis + configuration
  - **AnswerValidator**: Pure validation service with security checks
  - **DescriptionEnricher**: Pure synthesis service for 5W1H-structured descriptions
  - **RequirementsClarificationService**: Now acts as thin orchestrator delegating to specialized services
- **Improved Analysis**: Replaced brittle boolean regex matching with scored semantic detection
  - Each 5W1H category now scored 0-100 based on keyword density and coverage
  - Boolean presence derived from scores (threshold: 30%)
  - New score fields in `ClarificationAnalysis`: `whyScore`, `whoScore`, `whatScore`, `successScore`
  - Reduces false positives/negatives from simple pattern matching
- **Externalized Configuration**: Moved all question templates to `clarification-questions.ts`
  - Stable semantic IDs: `why_problem`, `why_value`, `who_users`, `what_mvp_features`, etc.
  - Each template includes: question, rationale, examples, required flag, condition function
  - Enables adding new questions without code changes
  - Better separation of business rules from service logic

### Added
- **New Domain Types**: 
  - `SteeringContext`: Moved to domain types for reusability across services
  - `DescriptionComponents`: Structured 5W1H components for enriched descriptions
- **Comprehensive Test Coverage**: 
  - 15 tests for DescriptionAnalyzer (scored semantic detection)
  - 8 tests for QuestionGenerator (template-based generation)
  - 11 tests for AnswerValidator (validation + security)
  - 10 tests for DescriptionEnricher (5W1H synthesis)
  - 13 tests for SteeringContextLoader (I/O with error handling)
  - 5 tests for RequirementsClarificationService (orchestration)
  - Total: 62 new unit tests, all passing

### Technical Improvements
- **Single Responsibility Principle**: Each service has one clear purpose with focused interface
- **Dependency Injection**: All new services registered in DI container with proper type bindings
- **Error Handling**: SteeringContextLoader differentiates file-level errors (debug) from system errors (warn)
- **Testability**: Pure functions enable fast, isolated unit tests without mocks
- **Maintainability**: Services average ~100 LOC vs previous ~500 LOC monolith
- **Type Safety**: All services fully typed with readonly interfaces for immutability

### Migration Notes
- **Breaking Change**: `RequirementsClarificationService` constructor signature changed
  - Old: `constructor(fileSystem: FileSystemPort, logger: LoggerPort)`
  - New: `constructor(logger, steeringLoader, analyzer, questionGenerator, answerValidator, enricher)`
  - **Impact**: Direct instantiation requires all 6 dependencies
  - **Mitigation**: Use DI container (`container.get(TYPES.RequirementsClarificationService)`) - no code changes needed
- **API Compatibility**: Public methods unchanged - `analyzeDescription()`, `validateAnswers()`, `synthesizeDescription()` work identically
- **Test Updates**: Tests now mock specialized services instead of filesystem - see updated test file for examples

## [1.5.1] - 2025-10-30

### Fixed
- **Enhanced Input Validation**: `validateAnswers` now checks for empty/too-short answers (< 10 chars) and potentially malicious content (XSS patterns)
  - Returns detailed `AnswerValidationResult` with `tooShort` and `containsInvalidContent` arrays
  - Prevents security issues from user-provided clarification answers
- **Improved Error Handling**: `loadSteeringContext` now properly handles failures and always returns valid defaults
  - Individual try-catch blocks for product.md and tech.md loading
  - Better error logging with debug-level messages for individual file failures
  - Guaranteed non-null return value
- **Code Quality Improvements**: Extracted magic numbers and duplicated patterns to constants
  - Created `clarification-constants.ts` with `QUALITY_SCORE_WEIGHTS`, `ANSWER_VALIDATION`, `PATTERN_DETECTION`, `AMBIGUOUS_TERMS`
  - Replaced inline regex patterns with pre-compiled constants for better performance
  - All scoring thresholds now configurable in one place
- **Stable Question IDs**: Replaced UUID-based IDs with semantic identifiers
  - Question IDs: `why_problem`, `why_value`, `who_users`, `what_mvp_features`, `what_out_of_scope`, `success_metrics`, `how_tech_constraints`, `ambiguity_1-3`
  - Predictable IDs improve testability and debugging
- **Jest Module Resolution**: Fixed `moduleNameMapper` pattern to properly resolve `.js` imports to TypeScript source files
  - Pattern now correctly handles all relative imports without catching node_modules

### Changed
- **Type Safety**: Moved `ClarificationAnswers` and `AnswerValidationResult` to domain types for better reusability
- **Test Coverage**: Updated tests to verify new validation fields (`tooShort`, `containsInvalidContent`)
- **Build Configuration**: All 16 tests passing with TypeScript compilation successful

### Technical
- **Maintainability**: Reduced code duplication across service, adapter, and MCP server
- **Security**: Added XSS pattern detection for user-provided answers
- **Performance**: Pre-compiled regex patterns reduce repeated compilation overhead
- **Configuration**: Centralized constants allow easy tuning of quality thresholds

## [1.5.0] - 2025-10-30

### Added
- **Interactive Requirements Clarification**: New `RequirementsClarificationService` that analyzes project descriptions and blocks vague requirements
  - Quality scoring (0-100) with blocking threshold at 70%
  - 5W1H analysis: WHY (30 pts), WHO (20 pts), WHAT (20 pts), Success Criteria (15 pts), plus length and clarity bonuses
  - Ambiguity detection for terms like "fast", "scalable", "user-friendly", "easy", "reliable", "secure", "modern"
  - Context-aware question generation using existing `.kiro/steering/` documents to avoid redundancy
  - Two-pass workflow: analyze → return questions → validate answers → synthesize enriched description
- **Enhanced sdd-init Tool**: Interactive clarification flow with blocking mechanism
  - First pass: Analyzes description quality, returns clarification questions if score < 70%
  - Second pass: Validates answers, synthesizes enriched description with structured 5W1H format
  - Enriched descriptions include: Original, Business Justification (Why), Target Users (Who), Core Features (What), Technical Approach (How), Success Criteria
  - New `clarificationAnswers` parameter for second-pass submission
- **Comprehensive Type System**: New domain types for clarification workflow
  - `ClarificationQuestion`, `QuestionCategory`, `ClarificationAnalysis`, `AmbiguousTerm`, `EnrichedProjectDescription`, `ClarificationResult`
  - Full TypeScript type safety with readonly interfaces
- **13 Unit Tests**: Complete test coverage for RequirementsClarificationService
  - Tests for quality scoring, ambiguity detection, question generation, answer validation, and description synthesis
  - All tests passing with 100% success rate

### Changed
- **sdd-init Behavior**: Now blocks progression on vague requirements (quality score < 70%)
  - Previously accepted any description; now enforces quality standards
  - Focuses on "WHY" (business justification) as highest-weighted criterion
  - Educational feedback with actionable examples and specific question categories
- **DI Container**: Registered `RequirementsClarificationService` in dependency injection system
  - Added `TYPES.RequirementsClarificationService` symbol
  - Integrated into SDDToolAdapter with proper injection

### Fixed
- **Vague Requirements Problem**: Prevents "garbage in, garbage out" by ensuring clear requirements from project start
- **Missing Business Context**: Forces articulation of WHY before proceeding with implementation
- **Ambiguous Language**: Detects and clarifies non-specific terms before they cause scope issues

### Technical
- **Architecture**: Follows Domain-Driven Design with service in application layer
- **Integration**: Works in both simplified (mcp-server.js) and TypeScript (SDDToolAdapter) implementations
- **Context Awareness**: Reads steering documents (product.md, tech.md) to avoid redundant questions
- **Blocking Workflow**: Synchronous MCP tool with multi-pass pattern for interactive clarification

## [1.4.5] - 2025-10-19

### Changed
- **Test Organization**: Reorganized test structure for better maintainability
  - Moved legacy tests to `src/__tests__/legacy/` directory
  - Created new `src/__tests__/unit/` structure for unit tests
  - Updated `jest.config.js` to focus on unit tests only
  - Added `tsconfig.jest.json` for better Jest-TypeScript integration

### Refactored
- **Static Steering Module**: Centralized static steering document creation logic
  - Created `src/application/services/staticSteering.ts` module (DRY principle)
  - Single source of truth for static steering documents (linus-review.md, commit.md, security-check.md, tdd-guideline.md, principles.md)
  - Updated MCP server handlers to use the centralized module
  - Improved code maintainability following SOLID principles

## [1.4.4] - 2025-10-10

### Added
- **Coding Principles Steering Document**: New `.kiro/steering/principles.md` with comprehensive SOLID, DRY, KISS, YAGNI, Separation of Concerns, and Modularity guidance
  - 641 lines of comprehensive principles with code examples
  - Multi-language examples (TypeScript, Python, Java, Go, Ruby, PHP, Rust, C#)
  - Code review checklist for principle enforcement
  - Anti-patterns and common pitfalls to avoid
- **TDD Task Generation**: Rewrote task generation to follow Test-Driven Development workflow
  - Phase 1: Test Setup (🔴 RED - Write Failing Tests First)
  - Phase 2: Implementation (🟢 GREEN - Make Tests Pass)
  - Phase 3: Refactoring (🔵 REFACTOR - Improve Code Quality)
  - Phase 4: Integration & Documentation
  - Framework-specific test tasks (MCP SDK, API endpoints, database operations)

### Changed
- **Task Document Format**: Implementation tasks now follow TDD methodology with clear phase separation
- **Steering Document Count**: Now generates 8 steering documents (added principles.md to the 7 existing)
- **Documentation Updates**: Enhanced README.md, CLAUDE.md, and AGENTS.md with principles and TDD workflow references

### Fixed
- Task generation order now enforces test-first development
- All documentation now consistently references 8 steering documents

## [1.4.3] - 2025-10-10

### Fixed
- **Document Generation**: Simplified mode (MCP) now properly uses comprehensive codebase analysis instead of falling back to templates
  - Enhanced error handling with detailed debug logging
  - Added `analysisUsed` flag to track successful comprehensive analysis
  - Improved user feedback showing "✅ Comprehensive codebase analysis" or "⚠️ Basic template"
- **Multi-Language Detection**: Comprehensive analysis now properly detects TypeScript, JavaScript, Java, Python, Go, Ruby, PHP, Rust, C#, Scala
- **Framework Detection**: Enhanced detection for 20+ frameworks (Spring Boot, Django, FastAPI, Rails, Laravel, Express, React, Vue, Angular, Next.js, etc.)
- **Build Tool & Test Framework Detection**: Better identification of Maven, Gradle, npm, pip, cargo, Jest, pytest, JUnit, Mocha, etc.
- **Architecture Pattern Recognition**: Improved detection of DDD, MVC, Microservices, Clean Architecture patterns

### Changed
- **Error Reporting**: Added comprehensive debug logging throughout document generation process
- **User Feedback**: Clear messaging about which analysis method was used (comprehensive vs fallback)
- **Documentation**: Updated README.md to highlight v1.4.3 comprehensive analysis improvements

## [1.4.2] - 2025-10-02

### Fixed
- `sdd-steering` CLI entry now always creates `.kiro/steering/tdd-guideline.md`, keeping TDD enforcement consistent with the TypeScript build output.

## [1.4.1] - 2025-09-30

### Added
- Always-generate static `security-check.md` (OWASP Top 10 aligned) during `sdd-steering`
  - Present in both MCP paths (simplified + legacy server)
  - Use during code generation and code review to avoid common vulnerabilities

## [1.3.5] - 2025-09-13

## [1.4.0] - 2025-09-27

### Added
- Analysis-backed generation for `sdd-requirements`, `sdd-design`, and `sdd-tasks` in MCP mode
- New generators: `src/utils/specGenerator.ts` and runtime `specGenerator.js`
- Smoke scripts: `scripts/smoke-mcp.js` (startup) and `scripts/mcp-tools-list.js` (tools/list probe)

### Changed
- `mcp-server.js` and MCP simplified handlers now use analysis-first with robust fallbacks
- Published files include `specGenerator.js`

### Fixed
- Steering vs specification doc generation parity in MCP clients; no more template-first behavior

### Added
- Multi-language steering support: Python (Django/FastAPI/Flask), Go (Gin/Echo), Ruby (Rails/Sinatra), PHP (Laravel/Symfony), Rust (Actix/Axum/Rocket), .NET/C#, Scala (SBT)
- Language-aware tech docs: Proper dev commands, environment versions (JDK/Go/Python/Ruby/PHP/Rust/.NET), framework naming
- Architecture sections for non-JS stacks with conventional layering and tooling
- Structure overview adapts to each ecosystem’s key files (pom.xml, pyproject, go.mod, Gemfile, composer.json, Cargo.toml, *.csproj, build.sbt)

### Changed
- Node/TS detection coexists with other ecosystems without bias; module system shown only for JS/TS projects

### Fixed
- TypeScript compile issues in document generator refactor

## [1.3.4] - 2025-09-13

### Changed
- Version resolution: both entrypoints now report version from `package.json`
- MCP simplified tools aligned with kiro behavior: status/approve/quality/implement parity
- Unified doc generation: single dynamic generator to avoid drift

### Added
- Ensure static exceptions only: `.kiro/steering/linus-review.md`, `.kiro/steering/commit.md`, and `AGENTS.md` created when missing

### Fixed
- MCP mode logging detection to prevent stdio interference

## [1.3.0] - 2025-09-11

### Added
- **Static Steering Documents**: Automatic creation of `linus-review.md` with complete Linus Torvalds code review principles
- **Commit Message Guidelines**: Automatic creation of `commit.md` with standardized commit message formatting
- **Universal AGENTS.md**: Cross-platform AI agent configuration file generated from CLAUDE.md template
- **Enhanced sdd-steering**: Now creates static documents (linus-review.md, commit.md) alongside codebase-analyzed content
- **Enhanced sdd-init**: Now generates AGENTS.md for universal AI agent compatibility

### Changed
- **Steering Document Generation**: Both sdd-init and sdd-steering now ensure AGENTS.md exists for cross-platform AI support
- **CLAUDE.md Documentation**: Updated to reflect new steering files (linus-review.md, commit.md) in active steering list
- **Template Adaptation**: AGENTS.md intelligently adapts from existing CLAUDE.md or creates generic template

### Fixed
- **Cross-Platform Compatibility**: AGENTS.md ensures SDD workflows work across different AI agents (Claude Code, Cursor, etc.)
- **Static Content Preservation**: Only creates static documents when missing to preserve existing customizations

## [1.2.0] - 2025-09-11

### Added
- **Empty Project Bootstrap**: SDD tools now work from empty directories without requiring package.json or existing files
- **Kiro Workflow Alignment**: Complete alignment with .claude/commands/kiro/ workflow patterns and phase validation
- **Feature Name Generation**: Automatic feature name extraction from project descriptions
- **Spec Context Management**: .kiro/specs/[feature]/ structure with spec.json phase tracking and approval workflow
- **EARS Requirements Generation**: Dynamic EARS-formatted acceptance criteria generated from project descriptions
- **Phase Validation System**: Enforced workflow progression (init → requirements → design → tasks)

### Changed
- **sdd-init**: Now takes project description instead of name/path, generates feature names automatically
- **sdd-requirements**: Uses feature name parameter, loads spec context, generates from project description
- **sdd-design**: Validates requirements phase, creates technical design with phase enforcement
- **sdd-tasks**: Validates design phase, generates kiro-style numbered implementation tasks
- **Tool Schemas**: Updated SDDToolAdapter schemas for consistency with kiro workflow

### Fixed
- **Package.json Dependency**: Eliminated requirement for existing project files
- **Static Content Generation**: Replaced with dynamic, context-aware content from project descriptions
- **Workflow Enforcement**: Added proper phase validation and spec.json tracking

## [1.1.22] - 2025-09-11

### Added
- **Context-Aware Content Generation**: All SDD tools now analyze real project structure instead of generating static templates
- **Project Analysis Engine**: 20+ helper methods for analyzing package.json, dependencies, and directory structure
- **EARS-Formatted Requirements**: Generate acceptance criteria based on actual npm scripts and project configuration
- **Architecture Detection**: Automatic technology stack identification and pattern recognition from codebase
- **Simplified MCP Tools**: Enhanced versions that work directly without requiring full SDD initialization

### Changed
- **TemplateService**: Enhanced with comprehensive project analysis capabilities for real-time content generation
- **SDDToolAdapter**: Added missing sdd-steering tools with project-specific analysis functionality
- **Requirements Generation**: Now extracts real functional requirements from package.json and project structure
- **Design Generation**: Architecture documentation based on actual dependencies and detected patterns
- **Task Generation**: Implementation breakdown derived from real technology stack and project organization

### Fixed
- **Static Template Content**: Replaced generic placeholders with dynamic project-specific content
- **Tool Integration**: Enhanced MCP tool compatibility for direct usage without complex setup

## [1.1.12] - 2025-09-10

### Fixed
- **Claude Code Health Check**: Fixed MCP server connection failures due to startup timeout issues
- **Startup Performance**: Optimized server startup time from ~500ms to ~60ms for faster health checks
- **Version Consistency**: Updated all version references across codebase to 1.1.12

### Added  
- **Local Development Wrapper**: Added `local-mcp-server.js` for ultra-fast local development
- **Enhanced Documentation**: Updated README with connection troubleshooting and v1.1.12 fixes
- **GitHub Release**: Automated release creation with comprehensive changelog

### Changed
- **MCP Protocol Compliance**: Added proper `InitializedNotificationSchema` handler
- **ES Module Compatibility**: Improved module loading and entry point detection
- **Health Check Optimization**: Reduced npx execution overhead for Claude Code compatibility

## [1.1.11] - 2025-09-10

### Fixed
- **MCP Protocol**: Enhanced MCP protocol compatibility with proper notification handling
- **Version Consistency**: Aligned version reporting across all server implementations

### Added
- **Initialized Notification**: Added proper handling for MCP `initialized` notification

## [1.1.10] - 2025-09-10

### Fixed
- **ES Module Entry Point**: Fixed `import.meta.url` detection for proper ES module execution  
- **Build Output**: Corrected TypeScript compilation output for ES module compatibility
- **ESLint Configuration**: Renamed `.eslintrc.js` to `.eslintrc.cjs` for ES module projects

## [1.1.9] - 2025-09-10

### Fixed
- **MCP Protocol Compatibility**: Created dedicated `mcp-server.js` binary for guaranteed MCP protocol compatibility
- **Build Errors**: Fixed 100+ TypeScript compilation errors preventing package builds
- **ES Module Issues**: Fixed "require is not defined in ES module scope" error when running via npx
- **Dependency Injection**: Resolved "No matching bindings found" errors in DI container
- **Type System**: Fixed type imports vs value imports for enums and interfaces
- **Console Output**: Properly silenced console output in MCP mode to prevent JSON-RPC interference

### Added
- **Dual-Mode Server**: Main server supports both standalone and MCP modes automatically
- **Simplified MCP Server**: Dedicated lightweight MCP implementation for better reliability
- **Enhanced Documentation**: Updated README with Claude Code integration instructions
- **Troubleshooting Guide**: Added common issues and solutions section

### Changed
- **Binary Configuration**: `sdd-mcp-server` command now uses dedicated MCP binary
- **Package Structure**: Added `mcp-server.js` to published files
- **Error Handling**: Improved error reporting and logging in both modes
- **Version Detection**: Enhanced MCP mode detection logic for various execution environments

## [1.1.7] - 2025-09-10

### Fixed
- **TypeScript Compilation**: Fixed type import/export issues
- **Dependency Injection**: Removed problematic optional constructor parameters
- **ES Module Support**: Fixed module resolution and execution

## [1.1.6] - 2025-09-10

### Fixed
- **Build System**: Resolved TypeScript compilation errors
- **Module Imports**: Fixed ES module import statements

## [1.1.2] - 2025-09-10

### Fixed
- **Initial Build Issues**: Resolved basic TypeScript compilation errors

## [1.1.0] - 2025-09-10

### Added
- **Initial MCP Server**: Basic Model Context Protocol server implementation
- **SDD Workflow**: 5-phase spec-driven development workflow
- **Plugin System**: Extensible architecture for custom workflows
- **Quality Analysis**: Linus-style code review system
- **Multi-language Support**: 10 languages with cultural adaptation
- **Template Engine**: Handlebars-based file generation

### Features
- **MCP Tools**: sdd-init, sdd-status, sdd-requirements, sdd-design, sdd-tasks, etc.
- **Project Management**: .kiro directory structure for SDD projects
- **Context Persistence**: Project memory and state management
- **Docker Support**: Secure distroless container images
- **Security Hardening**: Non-root user, read-only filesystem, dropped capabilities
