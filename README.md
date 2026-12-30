# MCP SDD Server

[![npm version](https://badge.fury.io/js/sdd-mcp-server.svg)](https://www.npmjs.com/package/sdd-mcp-server)
[![MCP Compatible](https://img.shields.io/badge/MCP-Compatible-blue.svg)](https://modelcontextprotocol.io)

A Model Context Protocol server and user-level installer for governed Spec-Driven Development (SDD) in Claude Code, Codex, Oh My Pi (OMP), and Antigravity CLI.

> **v7.3.0** — Review rounds end earlier. A fallback reviewer replaces a reviewer that is not available, and each review has a time limit. The first review reads everything, and later reviews check the fixes only. A task that owns an e2e case completes only with a passing e2e run, or after you defer the case. See [Review rounds and gates](docs/WORKFLOW.md#review-rounds-and-gates). Does a repository still hold files from a 3.x to 6.x install? See [Upgrade from 3.x to 6.x](#upgrade-from-3x-to-6x).

## Why sdd-mcp?

Skills own the requirements, design, task-planning, and TDD method. Skills also own the user conversation. The MCP runtime stays behind the Skill boundary. The runtime owns feature identity, canonical artifact writes, deterministic validation, revision-bound approvals, optional test review, implementation progress, and restart-safe context.

```text
User -> Skill -> MCP -> .spec
```

The runtime does not trust what an agent reports. It checks the work itself:

- It runs each RED, GREEN, and completion command itself.
- It blocks GREEN after a RED that failed on setup.
- It requires GREEN to rerun the RED command on a changed tree.
- It checks completion artifacts against git.
- It reports changes made after the last verification.
- It completes a new feature only after a regression gate and a code review gate.

A configured `evidence.verifyCommand` fixes the completion command. When an agent repeats a mistake, `sdd-correct` turns it into a gate, a check, or a test before it adds rule text.

## Is sdd-mcp the right fit?

No workflow tool is best for every team. Each one makes a different trade-off between control, speed, and reach. Pick the option that matches your situation.

### Which option fits

Answer these questions in order. Each path ends at one option.

```mermaid
flowchart TD
    A[New piece of work] --> B{Small, clear change?}
    B -->|Yes| S[sdd-mcp simple-task<br/>or any light tool]
    B -->|No| C{Host is Claude Code, Codex,<br/>OMP, or Antigravity CLI?}
    C -->|No| D{Want the agent to apply<br/>a method automatically?}
    D -->|Yes| SP[Superpowers]
    D -->|No| OS[OpenSpec]
    C -->|Yes| E{Does a missed approval<br/>cost more than extra steps?}
    E -->|Yes| SDD[sdd-mcp formal workflow]
    E -->|No| F{Want free iteration on<br/>any artifact at any time?}
    F -->|Yes| OS
    F -->|No| SP
```

On the sdd-mcp path, you also get these properties:

- The runtime binds each approval to an exact revision and artifact hash.
- A later phase Skill stops when the earlier phase is not approved.
- Durable state in `.spec/specs/<feature>/spec.json` lets any session or person resume the same feature.
- Validation checks that EARS requirements, design decisions, and tasks trace to each other.

sdd-mcp does not support other hosts, for example Cursor or GitHub Copilot. Superpowers and OpenSpec support many more hosts.

### Comparison with Superpowers and OpenSpec

This table uses each project's own README as of October 2026. Check the linked projects for current details.

| | sdd-mcp | [Superpowers](https://github.com/obra/superpowers) | [OpenSpec](https://github.com/Fission-AI/OpenSpec) |
|---|---|---|---|
| Core idea | Governed phases with a state runtime | A development method built from composable skills | Lightweight specs organized as changes |
| Hosts | Claude Code, Codex, OMP, Antigravity CLI | 18+ coding agents | 30+ AI tools |
| How it starts | You invoke a phase Skill | Skills activate automatically before a task | You run slash commands such as `/opsx:propose` |
| Phase gates | Enforced by the MCP runtime | Approval asked in the conversation | None by design ("no rigid phase gates") |
| Approval record | Revision and hash in `spec.json` | Not described as a stored record | No approval record in the core workflow |
| Artifacts | `requirements.md`, `design.md`, `tasks.md` per feature | Design document and implementation plan | `proposal.md`, delta specs, `design.md`, `tasks.md` per change, then archive |
| Implementation method | Test-first tasks with recorded RED and GREEN evidence | TDD, git worktrees, subagent per task with review | `/opsx:apply` works through tasks |
| Extra moving parts | MCP server plus user-level Skills and agents | Plugin or skill install | CLI plus generated commands |
| License | MIT | MIT | MIT |

### Trade-offs

| Choice | What you gain | What you pay |
|---|---|---|
| sdd-mcp | Enforced gates, an auditable approval record, and resumable state | More ceremony, an MCP runtime to install, and only four hosts |
| Superpowers | A strong default method that the agent applies without commands, on many hosts | Gates live in the conversation, so nothing outside the agent enforces them |
| OpenSpec | Low ceremony, free iteration, change history through archive, and many hosts | Alignment depends on team discipline, because no tool blocks a skipped step |

A short rule: choose sdd-mcp when a missed approval costs more than the extra steps. Choose a lighter tool when speed of iteration matters more than proof of approval.

## Setup

Install the runtime, Skills, and agents once per local user or profile. Run the command from any directory:

```bash
npx -y sdd-mcp-server@latest setup-global

# Optional: set up only one host (claude-code, codex, omp, or antigravity)
npx -y sdd-mcp-server@latest setup-global --target codex

# Equivalent POSIX wrapper from a source checkout
./bootstrap.sh
```

Then reload the host and accept its normal trust and permission prompts. No repository needs its own install.

Setup needs Node.js 18 or newer and npm (`npx`). It needs neither `sudo` nor a global npm install. The wrapper also accepts a version or a file spec, for example `SDD_MCP_PACKAGE=file:/absolute/package.tgz ./bootstrap.sh`.

| Host | Runtime configuration | Skills | Agents |
|---|---|---|---|
| Claude Code | `~/.claude.json` | `~/.claude/skills/` | `~/.claude/agents/` |
| Codex | `~/.codex/config.toml` | `~/.agents/skills/` | `~/.codex/agents/` |
| OMP | `~/.omp/agent/mcp.json` | `~/.omp/agent/skills/` | `~/.omp/agent/agents/` |
| Antigravity CLI | `~/.gemini/config/mcp_config.json` | `~/.gemini/config/skills/` | `~/.gemini/config/agents/` |

- `CLAUDE_CONFIG_DIR` and `CODEX_HOME` move the Claude Code and Codex paths. `CODEX_HOME` does not move `~/.agents/skills/`.
- OMP uses the directory that `omp config path` prints. Each named profile needs its own setup.
- OMP also gets `extensions/sdd-skill-routing.js`, which selects the model for each invoked Skill.

Setup installs 12 Skills and 5 agents (`planner`, `architect`, `reviewer`, `security-auditor`, `implementer`) for each host. It changes no permission file, writes nothing into a repository, and creates no `CLAUDE.md` or `AGENTS.md`. The Skills and agents belong to the local machine. Claude cloud and Cowork sessions do not read them.

Run setup again to upgrade. It updates the files that it owns, keeps the files that you changed, and reports those as conflicts.

### Check the connection

Run the check from a directory that is not this source checkout:

- Claude Code: `claude mcp get sdd-mcp`
- Codex: `codex mcp get sdd-mcp`
- OMP: `/mcp test sdd-mcp`
- Antigravity: `agy mcp list` (shows the entry; it does not connect)

Two local conditions make the check fail even after a successful setup:

- **An old project entry wins.** A `sdd-mcp` entry in `.mcp.json`, `.codex/config.toml`, `.omp/mcp.json`, or `.agents/mcp_config.json` hides the user-level runtime. Run `clean-repo` in that repository.
- **The host runs inside this source checkout.** npm resolves `sdd-mcp-server` to the local tree and exits with `sh: sdd-mcp-server: command not found`. See [the fix in the installation guide](docs/INSTALL-GUIDE.md#check-the-connection).

### Configure models and efforts

Setup reads `~/.config/sdd-mcp/model-roles.yaml` when that file exists. To use another file, pass `--model-roles <file>`:

```yaml
modelRoles:
  planner:
    claudeCode: { model: claude-opus-5-5, effort: high }
    codex: openai-codex/gpt-6-sol:high
    omp: openai-codex/gpt-6-sol:high
  implementer:
    claudeCode: { model: claude-sonnet-5-5, effort: medium }
    codex: openai-codex/gpt-6-luna:max
    omp: openai-codex/gpt-6-luna:max
```

```bash
npx -y sdd-mcp-server@latest setup-global                             # uses the default file
npx -y sdd-mcp-server@latest setup-global --model-roles ./models.yaml # uses this file
npx -y sdd-mcp-server@latest setup-global --check-model-roles         # validate without touching hosts
```

The five roles are `planner`, `architect`, `reviewer`, `security-auditor`, and `implementer`. A role that you omit keeps the package default. An unknown role stops setup before it touches any host.

You can also configure cross-provider **T3 Code** and **Orca** routes plus toggleable multi-agent spec consensus (`approvalConsensus`) in `~/.config/sdd-mcp/model-roles.yaml`, or run `/sdd-model-setup` for guided setup.

Setup does not check that a model is available. Native Antigravity agents keep `model: inherit`, while T3 Code and Orca routes work across all hosts. See [Model Routing](docs/MODEL-ROUTING.md) for the selector syntax, orchestrator routing, `approvalConsensus`, and host limits.

## Upgrade from 3.x to 6.x

Earlier releases wrote Skills, rules, agents, and a runtime entry into each repository. Version 7 does not use those files.

1. Install the user-level setup: `npx -y sdd-mcp-server@latest setup-global`. Add `--model-roles <file>` if you used custom models.
2. In each old repository, preview the cleanup. The default is a dry run that changes nothing:

   ```bash
   npx -y sdd-mcp-server@latest clean-repo
   ```

3. Review the report. Then make the changes: `npx -y sdd-mcp-server@latest clean-repo --apply`.
4. Reload the host.

`clean-repo` deletes only the files that an install wrote and that nobody changed. It keeps your changed files, other MCP servers, and your own settings. It never changes `.spec/`. See the [migration guide](docs/INSTALL-GUIDE.md#upgrade-from-3x-to-6x) for what it checks and for 3.x repositories.

## Manual workflow invocation

New to the Skills? The [Quick Guide](docs/QUICK-GUIDE.md) shows when to use each Skill and how to combine them.

SDD workflow skills are explicit commands and do not activate implicitly from ordinary prose. The one exception is `output-clarity-ladder`, which the model applies on its own (see the last row).

| Path | Claude Code | Codex | Oh My Pi |
|---|---|---|---|
| Small task | `/simple-task` | `$simple-task` | `/skill:simple-task` |
| Formal SDD | `/sdd-requirements` → `/sdd-design` → `/sdd-tasks` → `/sdd-implement` | `$sdd-requirements` → `$sdd-design` → `$sdd-tasks` → `$sdd-implement` | `/skill:sdd-requirements` → `/skill:sdd-design` → `/skill:sdd-tasks` → `/skill:sdd-implement` |
| Fix a repeated agent failure | `/sdd-correct` | `$sdd-correct` | `/skill:sdd-correct` |
| Configure per-role models & consensus | `/sdd-model-setup` | `$sdd-model-setup` | `/skill:sdd-model-setup` |
| Clearer replies (automatic) | `/output-clarity-ladder` | `$output-clarity-ladder` | `/skill:output-clarity-ladder` |

`output-clarity-ladder` makes explanation, summary, and teaching replies easier to check. It writes about 80% of the way to ASD-STE100 and uses a diagram, HTML page, or video only when that format is easier to understand. It ships English rules plus Japanese (`ja`) and Traditional Chinese (`zh-TW`) guidance. It does not check an approved-word list, and it does not make output ASD-STE100 conformant.

### Review rounds and gates

For each new feature, another model reviews the requirements, the design, the tasks, and the final code change:

- **Review rounds:** the author fixes or disputes each blocking finding. A review has at most 5 rounds. Without a consensus, the human makes the final decision.
- **Shorter rounds:** the first review reads everything, and later reviews check the fixes only. A late finding with weak evidence becomes one of the follow-ups, and you accept it or direct a change.
- **No waiting:** a fallback reviewer replaces a reviewer that is not available, and each review has a time limit (`reviewRounds` in `model-roles.yaml`).
- **Acceptance regression map:** each acceptance criterion has an e2e test or a reason. The task that owns the test completes only with a passing e2e run. The server runs `evidence.regressionCommand` in the regression gate, and a CI report says whether your CI configuration contains the command.
- **Code review gate:** the feature completes only when the complete change is reviewed and the regression tests pass for the same content. `codeReview.escalation` can name a third model for advice.

See [Review rounds and gates](docs/WORKFLOW.md#review-rounds-and-gates).

Approvals and optional test-case review are explicit questions inside the relevant Skill flow. Status, context, validation, persistence, and progress recording happen internally.

## Execution mode

Every Skill runs inline by default. Some Skills ask once per session, inline or SDD agent:

- `sdd-review` and `sdd-security-check` ask when the SDD agents are installed. `setup-global` installs them.
- `simple-task` asks only when at least two independent slices exist. `sdd-implement` also needs self-reported evidence mode, so it does not ask in the default verified mode.
- Planning Skills (requirements, design, tasks, steering), `sdd-commit`, and `sdd-correct` never ask.

Every executing Skill reports the mode, agents started, parallelism, configured model/effort, and fallbacks. To verify on each host, see [Model Routing](docs/MODEL-ROUTING.md#execution-mode-and-reporting). SDD agents are subagents, not the Claude Code `/advisor` tool.

## Integrator/runtime reference: canonical inventory

Every packaged entrypoint defines the same 14 tools (13 are registered by default; `sdd-jev-check` is registered only when JEV is enabled):

1. `sdd-init`
2. `sdd-requirements`
3. `sdd-design`
4. `sdd-tasks`
5. `sdd-implement`
6. `sdd-status`
7. `sdd-approve`
8. `sdd-review-test-cases`
9. `sdd-context-load`
10. `sdd-steering`
11. `sdd-spec-impl`
12. `sdd-review-round`
13. `sdd-gate`
14. `sdd-jev-check`

`sdd-jev-check` is opt-in and advisory. It is off by default and never changes workflow state. For a PR or branch review, its code checks accept an optional `baseRef` to judge committed changes. See [Optional JEV advisory](docs/WORKFLOW.md#optional-jev-advisory).

Task evidence is verified by default. `sdd-spec-impl` takes the test command as `run.argv`. The server runs the command and records the observed exit code, so an agent cannot type a passing result.

- The server runs the command without a shell. The program must be on an allowlist. Secret-like environment variables do not reach the command.
- The server rejects an argument that contains a NUL byte, a carriage return, or a line feed.
- On Windows, `npm`, `npx`, `yarn`, and `pnpm` are `.cmd` files. The server runs them through `cmd.exe` and escapes every argument.
- One command can run for up to 600 s. The Codex registration sets `tool_timeout_sec = 660`, so Codex waits for the result. Other hosts must also wait at least as long as the evidence timeout.
- Status and JEV checks stay available while a command runs.

Set `SDD_EVIDENCE_MODE=self-reported` for the 5.5.0 behavior. See [Verified execution evidence](docs/WORKFLOW.md#verified-execution-evidence).

Feature-scoped tools use `featureName`; payloads bind phase mutations and approvals to exact revisions and artifact hashes. This inventory is for MCP integrators and runtime maintainers—not end-user workflow instructions. Hosts discover the installed Skills.

## Integrator/runtime reference: compact continuation

The runtime's context API defaults to bounded approved context and supports exact-response ETags. Phase Skills manage fingerprints and draft opt-in internally. Integrators that call the protocol directly must follow three rules:

1. Preserve the returned fingerprint for `ifNoneMatch`.
2. Request unapproved source only explicitly in full mode.
3. Treat `.spec/specs/<feature>/spec.json` as workflow authority.

The default bounds in `estimatedTokens` are:

| Mode | Default bound |
|---|---|
| Compact | 2,048 |
| Standard | 4,096 |
| Full | 16,384 |

Full mode never silently truncates raw documents.

## Context and usage measurement

Run the packaged offline reporter:

```bash
npx sdd-mcp-server context-report
npx sdd-mcp-server context-report --before ./baseline-sessions --after ./after-sessions
npx sdd-mcp-server context-report --json
```

The deterministic repository estimate is `ceil(characters / 4)` and is always labeled `estimatedTokens`; it is not an actual GPT or Claude tokenizer count. Reports keep repository static payload, invoked/dynamic payload, provider-reported usage, and unobservable host payload separate. Provider input, output, cache, reasoning-normalization, and monetary cost are only compared when the adapters and billing data are comparable.

A fresh 7.0.0 `setup-global` gives these host-visible static bytes:

| Host | v3.5.1 | 6.2.0 full install | 7.0.0 | Reduction from v3.5.1 |
|---|---:|---:|---:|---:|
| Codex | 8,017 | 3,382 | 1,431 | **82.15%** |
| OMP | 8,017 | 2,497 | 234 | **97.08%** |
| Claude Code | 25,197 | 2,308 | 234 | **99.07%** |

These are repository byte counts, not provider token or cost claims. Installed bytes cannot predict hidden host prompts, caching, reasoning, or orchestration cost.

### How v7.0.0 shrinks context

v7.0.0 cuts payload on every turn and on startup. It keeps strict server validation and verified execution evidence.

```mermaid
flowchart LR
    A["Compact JSON results"] --> Out["Smaller tool replies"]
    B["Slim tools/list schemas"] --> Wire["11,801 B to 4,506 B (JEV off)"]
    C["Opt-in sdd-jev-check"] --> Wire
    D["On-demand REFERENCE.md"] --> Skill["36,721 B to 31,558 B SKILL.md"]
    E["setup-global + clean-repo"] --> Static["82% to 99% lower static bytes"]
```

- `MCPServer` sends compact JSON for object results instead of pretty-printed JSON.
- `tools/list` sends slim schemas. The server still checks every call against the strict schemas.
- `sdd-jev-check` loads only when JEV is enabled. It adds 1,658 B when enabled.
- Optional guidance lives in `REFERENCE.md`, so `SKILL.md` stays short.
- `setup-global` installs once per user without writing files into repositories; `clean-repo --apply` removes files left by older repository installs.

See [docs/OPTIMIZATION-v7.md](docs/OPTIMIZATION-v7.md) for the full breakdown, all five stages, and measurement limits.

## Routing summary

Claude executes a skill in the current turn with its configured model and effort. The defaults are Claude Opus 5.5/high for high-level work and Claude Sonnet 5.5/medium for implementation/TDD. The installed Claude subagents have matching metadata.

Codex runs inline by default. It may use one configured GPT-6 Sol/xhigh custom agent for review and security, after the user chooses it once per session. Its agent metadata does not change the parent turn.

OMP executes invoked SDD skills inline. The installed `sdd-skill-routing.js` extension switches the parent to the configured model/thinking level for the turn, then restores it afterward. The defaults are GPT-6 Sol/xhigh for high-level work and GPT-6 Luna/medium for implementation/TDD. The OMP agents remain explicit opt-in only. They allow one child, and they cannot nest or retry.

Implementation, TDD, and simple tasks remain inline unless genuinely independent parallel slices justify delegation.

See [docs/MODEL-ROUTING.md](docs/MODEL-ROUTING.md) for enforcement and fallback boundaries.

## Project guidance sources

- **Method for each phase**: `skills/<name>/SKILL.md`
- **TDD, SOLID, and mandatory security checks**: `skills/sdd-implement/REFERENCE.md`
- **Security audit**: `skills/sdd-security-check/REFERENCE.md`
- **Workflow**: [docs/WORKFLOW.md](docs/WORKFLOW.md)
- **Architecture**: [ARCHITECTURE.md](ARCHITECTURE.md)
- **v7.0.0 optimization breakdown**: [docs/OPTIMIZATION-v7.md](docs/OPTIMIZATION-v7.md)

## Development

```bash
git clone https://github.com/yi-john-huang/sdd-mcp.git
cd sdd-mcp
npm install
npm run build
npm test
```

CI runs `npm run build`, `npm run typecheck` (strict TypeScript), `npm run lint` (a lint ratchet that fails on any new warning), and `npm test` on the maintainer's self-hosted runners: one macOS host and one Lima Linux VM. A workflow run from an outside contributor needs maintainer approval.

Releases are automated. A merge from `develop` to `master` bumps the version, tags it, and publishes it to npm. See [docs/RELEASING.md](docs/RELEASING.md).

MIT licensed. See [CHANGELOG.md](CHANGELOG.md) for release history.
