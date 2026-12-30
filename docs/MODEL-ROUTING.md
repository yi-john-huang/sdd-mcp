# SDD-MCP Agent Model Routing

This guide describes the execution routes for Claude Code, Codex, Oh My Pi (OMP), T3 Code, and Orca. It also describes the boundary between native enforcement and guidance, plus toggleable multi-agent spec consensus.

## Short version

| Work class | Claude Code | Codex | OMP |
|---|---|---|---|
| Requirements, design, review, security | current turn on configured skill model/effort (default Claude Opus 5.5/high) | inline; review/security may use one configured custom agent after a once-per-session choice; parent unchanged | current invoked skill turn on configured model/thinking via the installed extension |
| Implementation, TDD, simple task | current turn on configured skill model/effort (default Claude Sonnet 5.5/medium) | inline on host-selected parent | current invoked skill turn on configured model/thinking via the installed extension |
| Explicit advisor | generated subagent has configured role model/effort | generated custom agent has configured role model/effort | one opt-in OMP agent child with configured model/thinking |
| Commit | local/current turn | local/current turn | local/current turn |

OMP does **not** automatically delegate high-level work. When a user invokes an SDD skill, the installed `sdd-skill-routing.js` extension selects the configured route in the parent session. At agent end, it restores the prior model and thinking. Explicit advisor delegation stays opt-in.

Antigravity CLI has no native SDD model route: Skills run inline on the host-selected model and generated agents use `model: inherit`. When you run inside **T3 Code** or **Orca**, configured `t3Code` and `orca` routes render conditional orchestrator notes on every target (including Antigravity), so you can route roles across providers.

## Guided setup and check-only validation

Run `/sdd-model-setup` (`$sdd-model-setup` in Codex, `/skill:sdd-model-setup` in OMP) to discover installed hosts, inspect live T3 Code / Orca catalogs, choose a preset or custom per-role routes, toggle `approvalConsensus`, validate a private temporary candidate, confirm, back up `~/.config/sdd-mcp/model-roles.yaml.bak`, and run `setup-global`.

To validate a configuration file without spawning host tools or touching any files, run:

```bash
npx -y sdd-mcp-server@latest setup-global --check-model-roles
npx -y sdd-mcp-server@latest setup-global --check-model-roles --model-roles ./models.yaml
```

## Role routing

`ROLE_MODEL_ROUTES` owns the defaults. A model roles file overrides selected roles when `setup-global` runs:

| Role | Typical skills | Claude Code model / effort | Codex metadata | OMP skill / agent route |
|---|---|---|---|---|
| planner | requirements, tasks, steering | `claude-opus-5-5` / `high` | `gpt-6-sol` / `xhigh` | `openai-codex/gpt-6-sol` / `xhigh` |
| architect | design | `claude-opus-5-5` / `high` | `gpt-6-sol` / `xhigh` | `openai-codex/gpt-6-sol` / `xhigh` |
| reviewer | review | `claude-opus-5-5` / `high` | `gpt-6-sol` / `xhigh` | `openai-codex/gpt-6-sol` / `xhigh` |
| security-auditor | security check | `claude-opus-5-5` / `high` | `gpt-6-sol` / `xhigh` | `openai-codex/gpt-6-sol` / `xhigh` |
| implementer | implementation, simple task | `claude-sonnet-5-5` / `medium` | `gpt-6-luna` / `medium` | `openai-codex/gpt-6-luna` / `medium` |

The OMP xhigh values apply to invoked skills through the routing extension. They also apply to opt-in advisor definitions. `/sdd-commit`, `$sdd-commit`, and `/skill:sdd-commit` stay local. Commit work depends on the complete change and verification context of the current turn.

## Configure installed model routes

Create `~/.config/sdd-mcp/model-roles.yaml` with `modelRoles` entries keyed by **SDD agent role**. `setup-global` reads that file on every run. To use another file, pass `--model-roles <file>`:

```yaml
modelRoles:
  planner: openai-codex/gpt-6-sol:high
  architect: openai-codex/gpt-6-sol:high
  reviewer: openai-codex/gpt-6-sol:xhigh
  security-auditor: openai-codex/gpt-6-sol:xhigh
  implementer: openai-codex/gpt-6-luna:max
```

For a host-specific selection, use a mapping, not a scalar:

```yaml
modelRoles:
  planner:
    codex: openai-codex/gpt-6-sol:high
    omp: xai-oauth/grok-4.7:xhigh
    claudeCode:
      model: claude-opus-5-5
      effort: high
```

| Item | Rule |
|---|---|
| Scalar selector | Sets both the Codex route and the OMP route. Claude Code keeps its defaults unless `claudeCode` is set. |
| `claudeCode` | A model name (`claudeCode: claude-sonnet-5-5`), or a mapping with `model` and/or `effort`. |
| Claude Code effort values | `low`, `medium`, `high`, `xhigh`, and `max` |
| Codex and OMP selector effort values | `minimal`, `low`, `medium`, `high`, `xhigh`, and `max` |
| Codex agent TOML | Receives the model name after the provider prefix, and `model_reasoning_effort`. |
| OMP agents and the skill-routing extension | Receive the full provider/model and `thinkingLevel`. |
| Unspecified roles and hosts | Keep the defaults in the [Role routing](#role-routing) table. |

Setup does not validate host or model support. If a model is available on only one host, use a host mapping, not a scalar. An example is `xai-oauth/grok-4.7:xhigh` on OMP.

Valid roles: `planner`, `architect`, `reviewer`, `security-auditor`, `implementer`.

These inputs fail before setup touches any host:

- Duplicate YAML keys
- Unknown roles. This includes a role that an earlier release accepted and version 7 removed; delete that entry
- Malformed selectors
- Unsupported Claude efforts

Setup handles the file as follows:

- An explicit `--model-roles <file>` wins over the default file. Setup does not merge the two files.
- `~` expands to home. A relative path resolves from the current directory.
- Setup reads the file. It does not copy or modify it.
- A rerun updates package-owned, unmodified files. It keeps your edits and reports them as conflicts.
- A rerun without the file, when you passed it explicitly before, restores the package defaults. Use the default location to avoid this.

The example OMP host roles `default`, `smol`, `slow`, `plan`, `task`, and `advisor` configure the **host**, not SDD agents. This option controls generated SDD skills and agents only. Codex's per-role selectors apply to generated custom agents, not to the inline parent. Claude Code's skill model and effort apply for the invoked turn. Its subagent frontmatter applies when that agent is delegated. OMP's interactive parent route changes only while an SDD skill is invoked and its extension is enabled. Generic subagents still require OMP host configuration.

## T3 Code and Orca cross-provider routing

In `~/.config/sdd-mcp/model-roles.yaml`, set the optional top-level `orchestrator` selector (`auto` default, `t3-code`, `orca`, or `none`) and optional `t3Code` / `orca` blocks under any of the five `modelRoles` entries (`planner`, `architect`, `reviewer`, `security-auditor`, `implementer`). When no orchestrator or consensus routes apply (or `orchestrator: none`), `setup-global` adds zero extra bytes to rendered Skills.

```yaml
orchestrator: auto
modelRoles:
  architect:
    t3Code:
      providerInstanceId: claudeAgent
      model: claude-fable-5-2
      options: { effort: high }
      dispatch: ask-once
    orca:
      agent: claude
      model: claude-fable-5-2
      effort: high
      dispatch: ask-once
  reviewer:
    t3Code:
      providerInstanceId: codex
      model: gpt-6.3-astra
      options: { reasoningEffort: xhigh }
      dispatch: ask-once
    orca:
      agent: codex
      model: gpt-6.3-astra
      effort: xhigh
      dispatch: ask-once
  implementer:
    t3Code:
      providerInstanceId: codex
      model: gpt-6-luna
      isolation: worktree
      dispatch: inline
```

### T3 Code role mapping and contract

- **Role mapping:** `planner` -> `research`, `architect` -> `design`, `reviewer` / `security-auditor` -> `review`, `implementer` -> `implementation`.
- **Fields:** `providerInstanceId` and/or `driverKind` (at least one required), `model`, optional `options` (up to 4 string/boolean entries; credential-bearing keys like `apiKey` or `auth_token` are rejected), optional `dispatch` (`ask-once` default for `reviewer`/`security-auditor`; `inline` default for other roles; or `delegate`), and optional `isolation` (`shared` default; `worktree` is allowed only on `implementer`).
- **Runtime check:** Call `orchestrator_capabilities` once per thread and verify `canRunChildTask`, `canRunCrossProviderChildTask`, `constraints`, `model`, and `options`. Pass `role` and `isolation` at the top level of `delegate_task`, put `providerInstanceId`/`driverKind`, `model`, and `options` under `target`, and include `specialistDepth: 1` in `task`.

### Orca safe CLI resolution

- **Fields:** `agent`, optional `model`, optional `effort`, optional `dispatch`, and optional `isolation` (`worktree` only on `implementer`).
- **Safe CLI order:** `ORCA_CLI_COMMAND` -> `orca-dev` (when `ORCA_DEV_REPO_ROOT` is set) -> `orca-ide` on Linux outside an Orca-managed terminal -> `orca`. Never invoke bare `orca` on Linux outside an Orca terminal (it launches the GNOME Orca screen reader).
- **Detection vs active errors:** Orca is active when `ORCA_CLI_COMMAND` or `ORCA_TERMINAL_HANDLE` is set, or `<ORCA> status --json` succeeds with `result.app.running === true`. A failed initial detection probe treats Orca as inactive. Once active, reuse that exact executable and stop on error without fall-through.

### Activation precedence and verified evidence

- **`orchestrator: auto`:** T3 Code (active and configured) -> Orca (active and configured) -> official harness.
- **Explicit `orchestrator: t3-code` or `orca`:** Filters which notes render at `setup-global` time; standalone terminal sessions still ignore inactive notes and run the official harness.
- **Verified evidence:** While effective evidence mode is `verified`, `sdd-implement` runs strictly serially in the parent (no delegation). The parent remains the sole `.spec/` writer and `sdd-mcp` caller.

## Toggleable multi-agent spec consensus (`approvalConsensus`)

Users can toggle multi-agent spec review on or off for phase gates (`requirements`, `design`, `tasks`) in T3 Code and Orca while preserving saved reviewer lists:

```yaml
approvalConsensus:
  enabled: true # set false to disable rendering while keeping reviewers saved and validated
  phases: [requirements, design, tasks]
  t3Code:
    - name: fable-5-2
      providerInstanceId: claudeAgent
      model: claude-fable-5-2
      options: { effort: high }
    - name: astra-6-3
      providerInstanceId: codex
      model: gpt-6.3-astra
      options: { reasoningEffort: xhigh }
```

- **Toggle behavior:** `enabled: false` emits zero consensus bytes on rendered Skills while continuing to validate reviewer schemas and byte budgets. `modelRoles` may be omitted in a consensus-only file.
- **Reviewer names:** 1–4 unique reviewers per orchestrator matching `^[a-z0-9][a-z0-9._-]{0,39}$`. The name `jev` is reserved to prevent JEV sidecar collisions; naming a reviewer `agy` emits a loader warning because `.spec/sdd-config.json` defaults `approval.reviewers` to `["agy"]` when omitted.
- **Governance and trust model:** Auto-approval runs only when the parent AND all configured reviewers unanimously approve the exact `phase`, `revision`, and `artifact_sha256` with strict 6-key JSON (`blockingFindings: []`), AND `.spec/sdd-config.json` explicitly sets `approval.mode: "delegated-reviewer"` and explicitly lists every reviewer `name` in `approval.reviewers`. Note that `approval.reviewers` authorizes reviewer **labels** while each user's `~/.config/sdd-mcp/model-roles.yaml` maps those labels to models.
- **Persistence and escalation:** On unanimous consensus, the parent writes every reviewer's bound sidecar `.spec/specs/<feature>/review/<name>-<phase>-r<revision>.json` verbatim and calls `sdd-approve` once with the first configured reviewer. When `approval.mode` is `human`, any reviewer is missing from explicit `approval.reviewers`, or any reviewer rejects/errors/disagrees, consensus is advisory only and escalates to the human. The `sdd-tasks` test-case review checkpoint remains strictly human-only.
- **Gated features:** For a new feature, the same reviewers run in review rounds with at most 5 rounds, and the server stores each verdict and writes the sidecars. After round 5, the human decides. See [Review rounds and gates](WORKFLOW.md#review-rounds-and-gates).

## Code review gate and `codeReview.escalation`

After the regression gate of a gated feature passes, `sdd-implement` runs the code review gate. On T3 Code and Orca, the `reviewer` route is the reviewer. Its `dispatch` value applies: `delegate` starts it directly, and `ask-once` and `inline` ask one time for each session, because an inline review satisfies no gate. Without an orchestrator, the installed `reviewer` agent is the only candidate.

An optional third model can give advice on an escalated code review. Name it in `model-roles.yaml`:

```yaml
codeReview:
  escalation:
    t3Code: { name: sol-9, providerInstanceId: grok, model: grok-5-sol }
    orca: { name: sol-9, agent: grok, model: grok-5-sol }
```

- Each entry has the form of an `approvalConsensus` reviewer. A file with only this section is valid.
- The third model must differ from each author and each reviewer of the cycle. It runs one time and changes no finding; the human decides.
- `setup-global` and `--check-model-roles` print one warning when an author role and its reviewer use the same model, because that reviewer is not independent. The exit code stays 0.
- The regression gate needs `evidence.regressionCommand` in `.spec/sdd-config.json`, and the CI report of the acceptance regression map says whether CI runs that command. These settings belong to the project and not to this file.
- Version 7.1.0 rejects the `codeReview` section. Remove it before a downgrade, and run `setup-global` again.

## Fallback reviewer and time limits

`reviewRounds` in `model-roles.yaml` makes review rounds continue when a reviewer has no quota, fails, or hangs:

```yaml
reviewRounds:
  fallback:
    t3Code: { name: neon-4, providerInstanceId: antigravity, model: gemini-4-neon, options: { thought_level: xhigh } }
    orca: { name: neon-4, agent: antigravity, model: gemini-4-neon }
  timeLimitMinutes: { spec: 30, code: 60 }
```

- `reviewRounds.fallback` has one reviewer for T3 Code, for Orca, or for both, in the form of an `approvalConsensus` reviewer. It replaces an unavailable reviewer one time in a cycle. It can also be the only reviewer when no configured reviewer is independent.
- The name of the fallback must differ from each `approvalConsensus` reviewer of the same orchestrator. Its model must differ from the author and from each other active reviewer, or the runtime reports it as `not usable` and the human decides as before.
- `reviewRounds.timeLimitMinutes` has `spec` for the three phases and `code` for the code review. Each value is an integer from 10 to 180. The defaults are 30 and 45.
- `setup-global` and `--check-model-roles` print a warning when the fallback has the model of a route or of a reviewer. The exit code stays 0.
- For a delegated approval, add the name of the fallback to `approval.reviewers` in `.spec/sdd-config.json`.
- Version 7.2.1 rejects the `reviewRounds` section. Remove it before a downgrade, and run `setup-global` again.

## Generated native metadata

### Claude Code

Skills under `~/.claude/skills/` receive routed native `model` and `effort` overrides. Claude Code applies those overrides to the current invoked skill turn. So the skill says “execute in this turn” and does not create a redundant specialist. The matching `~/.claude/agents/*.md` definitions receive the same model and effort for explicit delegation.

| Requirement | Minimum Claude Code version |
|---|---|
| Manual-invocation and path-scoped loading guarantees (since sdd-mcp 4.0.0) | 2.1.198 |
| Opus 5.5 default | 2.1.280 |
| Sonnet 5.5 default, and so both pinned defaults | **2.1.284** |

Older versions cannot run both default routes. Update Claude Code, or override the models in the model roles file. See [Claude Code model requirements](https://code.claude.com/docs/en/model-config#available-models).

### Codex

Codex skills live under `~/.agents/skills/` and include `agents/openai.yaml`. Workflow skills disable implicit invocation. `output-clarity-ladder` is the only skill that allows it, and it has no model route. Review and security skills can use one custom agent from `~/.codex/agents/*.toml`. The user must choose it first:

```toml
model = "gpt-6-sol"
model_reasoning_effort = "xhigh"
sandbox_mode = "read-only"
```

This selection is instruction-driven host orchestration. It is limited to one child and carries `specialistDepth: 1`. Nested same-phase delegation is prohibited. Implementation and TDD stay in the host-selected parent. They change only when genuinely independent slices are dispatched concurrently. Their generated agent definitions still receive configured role metadata when installed.

### Oh My Pi

OMP skills live under `~/.omp/agent/skills/`. Native advisor definitions live under `~/.omp/agent/agents/*.md`:

```yaml
model: openai-codex/gpt-6-sol
thinkingLevel: xhigh
tools: [read, grep, glob]
```

Advisor tools omit `task`, and definitions omit `spawns`. So an advisor cannot recursively delegate. The parent invokes an advisor only after the user explicitly opts in. One missing definition, unavailable model, authentication failure, or spawn failure produces one recorded fallback. Work then continues inline. There is never a retry or a generic child.

OMP does not implement `model` or `thinkingLevel` in `SKILL.md` frontmatter. Setup writes `~/.omp/agent/extensions/sdd-skill-routing.js` with the resolved routes. The extension works in three steps:

1. Its `before_agent_start` handler recognizes host-generated `/skill:<name>` invocation prompts.
2. The handler selects the authenticated model and thinking level.
3. Its `agent_end` handler restores the parent's settings.

If the requested model is absent or has no credentials, the handler notifies and aborts. It does not silently run on another model.

Routing has these conditions:

- OMP extension discovery must be enabled.
- The session must use the OMP profile that you set up.
- `--no-extensions` disables routing.

Setup writes the canonical selector. It does not resolve an authenticated provider, so it does not prove that a model is available. `omp models find gpt-6-sol` is an optional diagnostic after setup. Use the host's catalog identifier, not `chatgpt-6-sol` or `chatgpt-6-lun`.

## What happens when a skill runs

1. The user manually invokes the host-native command: `/<name>` in Claude Code, `$<name>` in Codex, `/skill:<name>` in OMP, or `/<name>` in Antigravity.
2. The skill determines its execution class from the central route policy.
3. Claude runs in the current turn with its installed skill model and effort overrides.
4. Codex runs inline by default. Review and security checks may use one custom agent with the generated role's model and reasoning effort. The user must choose it once per session first. This does not switch the Codex parent.
5. OMP switches the parent for the invoked skill through the installed extension. An SDD advisor runs only if the user explicitly opts in.
6. The parent integrates a compact result. The result contains decisions, affected artifacts, verification evidence, and unresolved blockers.
7. If an allowed advisor fails to start, the skill records that once. Work then continues inline.
8. The skill reports the execution mode, agents started, parallelism, configured model/effort, and any fallback.

The repository cannot force a model switch when Codex or an unavailable OMP route cannot honor generated metadata. The host enforces Claude skill model/effort and OMP extension model/thinking selection when loaded. Codex child selection and fallback stay instruction-driven. Static configuration cannot inspect the active parent model. It cannot prove that a child executed.

## Execution mode and reporting

SDD "advisors" are the subagents that `setup-global` installs in the user-level agent directory of each host. They are separate from the Claude Code `/advisor` tool. That tool pairs the main model with a stronger server-side model.

| Skill | Asks inline vs. SDD agent? |
|---|---|
| `sdd-review`, `sdd-security-check` | Once per session, only if SDD agents are installed |
| `sdd-implement`, `simple-task` | Once per session, only if SDD agents are installed and at least two independent slices exist; never split work to justify agents. `sdd-implement` does not offer parallel agents in verified evidence mode |
| requirements, design, tasks, steering | Never; inline |
| `sdd-commit`, `sdd-correct` | Never; local |

The skill reuses the answer for the rest of the conversation. It does not persist the answer in `spec.json`. A new session asks again. Without installed agents, the skill asks nothing and work stays inline.

Each executing skill ends with an execution report. The report lists these items:

- Mode: inline or sdd-agent, and asked, reused, or not offered
- Agents started, and whether they ran in parallel
- Configured model/effort per agent
- Any fallback to the parent

Model/effort in the report are configured values unless the host exposes them. A skill cannot observe the effective effort.

To verify independently:

- **Claude Code** (v2.1.242 or later):
  - Run `/tasks` to see running subagents with their model. When the agent or skill sets `effort`, it also shows the effort level. Press Enter on a row to open its transcript.
  - Subagent transcripts are stored at `~/.claude/projects/{project}/{sessionId}/subagents/agent-{agentId}.jsonl`. Claude Code removes them after `cleanupPeriodDays` (30 days by default).
  - The main session transcript records the parent's per-message `model`. `/usage` shows per-model usage.
  - To keep a record, add `SubagentStart`/`SubagentStop` hooks in `settings.json`.
  - As of v2.1.198, `/agents` no longer lists live subagents. Inspect `~/.claude/agents/` directly.
- **Codex and OMP**: rely on the skill's execution report and the host's own session tooling. This repository does not document a host command that proves a child ran. Static configuration cannot inspect the active parent model.

## Parallel implementation rule

Implementation, TDD, and simple tasks do not create a serial child only to repeat parent work. Delegation is justified only when three conditions hold. At least two independent slices can run concurrently. They are dispatched in one batch. The parent continues a separate slice. A lone child followed by an idle wait is prohibited.

Parallel slices need one git worktree per slice, because the engine binds evidence to one working tree. The implementer agent works only in its assigned worktree and returns a blocker when none is assigned. While evidence mode is `verified`, `sdd-implement` does not offer parallel SDD-agent mode, so implementation slices run serially in the parent. `sdd-correct` and `sdd-commit` always run inline and never offer agents.

## Cost and context implications

Delegation can use more **total tokens** and cost more than inline work. It creates a separate request, child reasoning/output, a handoff, and result integration. Compact handoffs reduce duplicated context. They do not remove that cost. This is why OMP high-level work changed to an inline default.

The packaged reporter separates:

- exact repository static bytes;
- repository dynamic/invoked payload;
- provider-reported input, output, cache, reasoning-normalization, and cost;
- unobservable host payload.

`estimatedTokens` is `ceil(characters / 4)` for deterministic budgets. It is not a provider tokenizer count. The reporter compares positive provider cost only for the same provider/model/billing mode. Otherwise, it requires an adapter-verified non-double-counting token normalization.

Fresh 7.0.0 user-level static reductions from v3.5.1 are **82.15% Codex**, **97.08% OMP**, and **99.07% Claude Code**. They count host-visible bytes. The last provider cost comparison is from 4.0.0; see the [changelog](../CHANGELOG.md). No provider cost comparison exists for 7.0.0.

Static bytes and provider cost are different metrics. Do not market static reductions as provider token or cost savings.

## Setup and rerun behavior

```bash
npx -y sdd-mcp-server@latest setup-global
npx -y sdd-mcp-server@latest setup-global --target codex --model-roles ./models.yaml
```

Setup installs the agents for every host, and the skill-routing extension for OMP. So explicit advisors are available, but they do not become automatic. The ownership stores track the generated files. Untouched files update automatically. Modified files stay user-owned. Restart OMP after setup changes the extension. See [Rerun and upgrade](INSTALL-GUIDE.md#rerun-and-upgrade).

## Source of truth

`ROLE_MODEL_ROUTES` and `SKILL_AGENT_ROUTES` define default model metadata and skill-role mapping. `loadModelConfig` / `loadModelRoutes` validate and apply the optional YAML overrides, orchestrator routes, and `approvalConsensus` settings, enforcing preflight note byte caps without truncation. `renderOrchestratorNotes` renders conditional T3 Code, Orca, and consensus notes. Target renderers translate resolved policy into native syntax. They may not invent a second route.
