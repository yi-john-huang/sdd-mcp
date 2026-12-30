# SDD-MCP Workflow

SDD-MCP uses one durable workflow. It renders that workflow for Claude Code, Codex, Oh My Pi (OMP), and Antigravity CLI. Users run manual-only workflow Skills. The registered MCP runtime stays behind the Skill boundary.

For a short task-by-task overview of each Skill and common Skill combinations, see the [Quick Guide](QUICK-GUIDE.md).

## Start in the host

1. Run `npx -y sdd-mcp-server@latest setup-global` once per local user or OMP profile. From a POSIX source checkout, run `./bootstrap.sh` instead. You can select one host with `--target claude-code`, `--target codex`, `--target omp`, or `--target antigravity`. No repository needs its own install. In a repository with files from a 3.x to 6.x install, run `clean-repo` (see [Setup and migration flow](#setup-and-migration-flow)).
2. Reload or restart the host, and accept its trust prompt. Claude organization or project `ask` or `deny` rules can still take precedence.
3. Invoke the native Skill:

| Path | Claude Code | Codex | OMP | Antigravity |
|---|---|---|---|---|
| Small change | `/simple-task` | `$simple-task` | `/skill:simple-task` | `/simple-task` |
| Formal SDD | `/sdd-requirements <feature>` | `$sdd-requirements <feature>` | `/skill:sdd-requirements <feature>` | `/sdd-requirements <feature>` |

Continue Formal SDD with the same host prefix for `sdd-design`, `sdd-tasks`, and `sdd-implement`. Do not call backend tools. Do not paste workflow JSON. Each Skill restores durable state and approved compact context.

Setup writes these user-level files:

| Host | Runtime file | Skills | Agents |
|---|---|---|---|
| Claude Code | `~/.claude.json` | `~/.claude/skills/` | `~/.claude/agents/` |
| Codex | `~/.codex/config.toml` | `~/.agents/skills/` | `~/.codex/agents/` |
| OMP | `~/.omp/agent/mcp.json` | `~/.omp/agent/skills/` | `~/.omp/agent/agents/` |
| Antigravity | `~/.gemini/config/mcp_config.json` | `~/.gemini/config/skills/` | `~/.gemini/config/agents/` |

- `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, and the OMP profile settings can move these paths. OMP needs one setup per named profile.
- Setup leaves Claude permissions unchanged. It writes no repository file and no root guidance.
- Its scope is the local machine or profile. It is not Claude cloud or Cowork Skill distribution.

Verify with one of these commands:

- Claude Code: `claude mcp get sdd-mcp`
- Codex: `codex mcp get sdd-mcp`
- OMP: `/mcp test sdd-mcp`
- Antigravity: `agy mcp list`. This command shows the entry. It does not connect.

Run the command from a directory that is not this package checkout and has no project `sdd-mcp` entry. Two conditions make the check fail:

- **An old project entry wins.** Entries in `.mcp.json`, `.codex/config.toml`, `.omp/mcp.json`, and `.agents/mcp_config.json` hide the user-level entry. Run `clean-repo` in that repository.
- **The host runs in this checkout.** The pinned `npx` command exits with `sh: sdd-mcp-server: command not found`. This lasts until `node_modules/.bin/sdd-mcp-server` executes `node ./sdd-entry.js`.

Skill-name precedence is a separate host rule. See the [installation guide](INSTALL-GUIDE.md#set-up) for exact overrides, OMP fallback, ownership, and safe reruns.

The runtime resolves project operations from a nonempty `CLAUDE_PROJECT_DIR`. Otherwise it uses its working directory. Specifications and approvals stay in that project's `.spec`. User-level setup does not create workflow state in the user configuration directory.

## Formal phase flow

```mermaid
flowchart LR
    User --> Skill
    Skill --> MCP
    MCP --> Spec[".spec/specs/<feature>"]
```

The Skill-governed journey is:

1. Requirements resolves the feature. It initializes a named missing feature. It presents clarification questions when needed. Otherwise it resumes or selects incomplete work without relying on process memory.
2. Requirements creates the canonical artifact and submits it internally. Deterministic validation must pass before the Skill asks the human to approve.
3. Design and tasks each load the latest approved compact context. Each creates and submits its artifact and presents validation. Each then asks a separate explicit approval question.
4. Tasks asks once whether test-case review is required. When test-case review is enabled, the human confirms the presented cases. That confirmation is one human gate. Tasks approval is another.
5. Implementation resumes persisted task state. It internally records observed RED, GREEN, blocking, affected artifacts, and final verification.

Only an unambiguous affirmative response inside the active phase Skill can approve that exact revision. Host permission is not approval. If you invoke a later Skill early, it presents the persisted blocker. It makes no file change.

Requirement metadata accepts inline values. It also accepts values on lines below their labels. For example, a numbered list may follow `**Acceptance Criteria:**` on the label line or on later lines. The runtime accepts this documented shape starting in 5.0.1, and the `sdd-requirements` Skill describes both forms. See the [Requirements Reference](../skills/sdd-requirements/REFERENCE.md) for the complete document shape.

A design may add an optional `## Interface Spike` section when two interface shapes are both plausible. The spike is throwaway code under `.spec/specs/<feature>/spike/` that production code never imports. The section names the question, the path, and the decision it settled. Validation ignores the extra heading, and approval still needs the explicit human answer.

## Delegated reviewer approval

By default only the human answers the approval question. A project can let a named reviewer, such as a headless `agy` review, answer instead:

```json
{ "approval": { "mode": "delegated-reviewer", "reviewers": ["agy"] } }
```

| Setting | Meaning |
|---|---|
| `approval.mode` | `human` (default) or `delegated-reviewer`. An unknown value falls back to `human`. There is no environment override, so delegation is always a committed project decision. |
| `approval.reviewers` | Reviewer names that may approve. Default `["agy"]`. Each name matches `^[a-z0-9][a-z0-9._-]{0,39}$`. |

- The reviewer writes `.spec/specs/<feature>/review/<reviewer>-<phase>-r<revision>.json` with `reviewer`, `phase`, `revision`, `artifact_sha256`, and `verdict` (`approve` or `reject`).
- `sdd-approve` then takes `approvedBy` and `reviewSidecar` together. A `reject` verdict never approves. The runtime refuses the call (`PhaseNotApproved`) in each of these cases:
  - The mode is `human`.
  - The reviewer is not listed.
  - The path is not the canonical one.
  - Any field differs from the current revision and artifact hash.
- `spec.json` records `approved_by` and `review_sidecar` on that phase. A human approval records neither, as before.
- The test-case checkpoint stays human. A delegated reviewer cannot record it.
- Limit: the runtime checks the binding, not who wrote the file. Keep the reviewer in a separate process from the authoring agent.
- **T3 Code / Orca multi-agent consensus (`approvalConsensus`):** When configured in `~/.config/sdd-mcp/model-roles.yaml` with `approvalConsensus.enabled: true` and toggled on, phase Skills can dispatch 1–4 independent reviewers in parallel. The parent persists every reviewer's strict 6-key JSON sidecar verbatim and calls `sdd-approve` with the first configured reviewer only when the parent and every reviewer unanimously approve AND `.spec/sdd-config.json` explicitly sets `approval.mode: "delegated-reviewer"` and explicitly lists every reviewer name in `approval.reviewers`. Otherwise consensus is advisory only and asks the human. Configure routes and the consensus toggle via `/sdd-model-setup` or validate with `setup-global --check-model-roles`. See [Model Routing](MODEL-ROUTING.md#toggleable-multi-agent-spec-consensus-approvalconsensus).

## Review rounds and gates

A new feature is **gated**. The runtime marks it with `review_gates` in `spec.json`, and the rules of this section apply. A feature that an earlier version started has no marker and keeps the rules of version 7.1.0.

```mermaid
flowchart LR
    P["Submit a phase"] --> R["Review rounds<br/>(at most 5)"]
    R -->|consensus| H{{"Human approval"}}
    R -->|no consensus| D{{"The human decides"}}
    H --> T["Tasks with TDD"]
    D --> T
    T --> G["Regression gate"]
    G --> C["Code review gate"]
    C --> F["Feature complete"]
```

### Review rounds

- Each review runs in review rounds: requirements, design, tasks, and at the end the complete code change. A reviewer has another model than the author. The author session never reviews its own work.
- All reviewers of a round start in parallel and read-only. A reviewer approves the exact revision or content, or it reports findings. The author fixes or disputes each blocking finding with a reason, and then the next round starts.
- **Consensus** needs an approval of every active reviewer for the current content and zero open findings. A suggestion never blocks.
- A cycle has at most 5 rounds, and no setting changes this limit. After round 5 without a consensus, the human makes the final decision.
- When a reviewer is not available, the fallback reviewer replaces it in the same round. Without a usable fallback, the workflow waits: the human keeps, replaces, or drops the reviewer, or decides.
- With no independent reviewer, or with the loop off, the human reviews and answers the approval question as before.
- After a consensus, a delegated approval also needs an explicit `approval.reviewers` list with every active reviewer. Otherwise it fails with `ReviewConsensusMissing`.

The records are in `.spec/specs/<feature>/review/rounds/`. `spec.json` holds a short index with the hash of each file.

The next three sections apply to each review cycle that this version starts. A cycle that version 7.2.1 started keeps its earlier rules.

### Full and fix reviews

- The first review of a reviewer is a **full review**. The reviewer reads the complete subject and reports every blocking finding now: at most 30 blocking findings and 12 others. It states with `complete` whether it read everything. A review that is not complete is no approval, and the next review is full again.
- Each later review is a **fix review**. The reviewer checks its open findings and the changed parts only: at most 12 blocking findings and 12 others. When the runtime cannot compare the change, the review is full.
- In a fix review, a new blocking finding blocks in three cases: it is in a changed part, a changed part causes it (`caused_by`), or it is reproduced with at most one unusual event. An unusual event is a failure, a crash, a race, or a user error that normal use does not produce.
- Every other new blocking finding is a **follow-up**. It blocks no round. It blocks later only when another reviewer finds the same defect and confirms it (`confirms`).

### Fallback reviewer and time limit

- `reviewRounds.fallback` in `model-roles.yaml` names one reviewer. It replaces an unavailable reviewer one time in a cycle, in the same round and with no question. It continues the review of that reviewer. See [Model routing](MODEL-ROUTING.md#fallback-reviewer-and-time-limits).
- Each reviewer run has a deadline: 30 minutes for a phase and 45 minutes for code, or the configured limit. A run with no answer at its deadline counts as unavailable (`time-limit`). A report before the deadline fails with `ReviewDeadlineNotReached`.
- The runtime cannot start, watch, or stop a run, so the parent session checks the deadlines. This table shows how each route does this:

| Route | Behavior | Call |
|---|---|---|
| T3 Code, `delegate_task` | Next event | No wake. The host tells an agent not to poll or time a delegated run. `task_cancel` stops a run. |
| Orca worker | Next event | No wake. The coordinator ends its turn and runs no watch script. Report `time-limit` and leave the worker, unless the Orca rules permit a stop. |
| Claude Code, reviewer agent | Wakes at the deadline | One background `Bash` command that ends at the deadline. Its limit is 120 minutes for each command. `TaskStop` stops the agent. |
| Codex, reviewer agent | Wakes at the deadline | `wait_agent` with the remaining time as its time limit. Its limit is 1 hour for each call. |
| OMP, reviewer agent | Wakes at the deadline | One background `bash` job that ends at the deadline, then `wait`. The limit of a job is 1 hour. `write proc://<id>/kill` stops an agent. |
| Antigravity CLI, reviewer agent | Wakes at the deadline | `schedule` with `DurationSeconds` starts a one-shot timer. `manage_task` stops a task. |

On a route with no wake, a reviewer that hangs can stop the round until your next message. The session tells you the earliest deadline as a clock time.

### Follow-up list

You decide about each follow-up. The Skill shows it with its reviewer, place, statement, and reason, and it marks two follow-ups of different reviewers at the same place as a possible match.

- **Accept** it, or **direct a change** (the action `follow-up` of `sdd-review-round`). A directed follow-up is a required fix, and the reviewers check it in a further round.
- Your approval of a phase accepts each follow-up of the phase that is still open. A delegated approval needs your decision first.
- A code review consensus completes the feature only after you decided about each follow-up.

### Acceptance regression map

The tasks artifact of a gated feature maps every acceptance criterion to an e2e case, or to a reason why no test applies. The identifier `FR-1.2` is item 2 of the acceptance criteria of `FR-1`. A criterion that is not mapped blocks the tasks phase. The tasks Skill shows every e2e case and the count of criteria that are not applicable. See the [Tasks Reference](../skills/sdd-tasks/REFERENCE.md) for the format.

The result of a tasks submission also has a CI report in `ciReport`. It says whether a CI configuration contains the regression command: `found` with the path, `not-found`, or `no-ci-config`. It is advice and never blocks. The workflow changes a CI file only in an approved task.

### E2E check of an owner task

The owner task of an e2e case completes only with a passing e2e run of its test file. The check applies when the tasks were approved with this version, also for a task with no TDD.

- A run counts when it is the regression command alone, or this command with an optional `--` and one or more mapped test files of the task. An added path does not always make a run smaller, because this depends on the test runner.
- The completion run counts itself when the project has no `evidence.verifyCommand`. In every other case, the action `record-e2e` of `sdd-spec-impl` stores a run first.
- A later change of the test file, of the project, or of the command makes a run out of date. The completion then fails with `E2ERunMissing`, and with `E2ETestMissing` when a file does not exist.
- When a case needs work of a later task, the human can defer it (`defer-e2e`) with a reason. The regression gate after the last task still needs its test.

### Regression command and regression gate

| Setting in `.spec/sdd-config.json` | Meaning |
|---|---|
| `evidence.regressionCommand` | The argv that runs the e2e regression tests of the project. The tasks approval needs it when the map has an e2e case (`RegressionCommandMissing`). The tasks Skill proposes a command and writes it only after your clear yes. |
| `evidence.regressionTimeoutMs` | Time limit in milliseconds. The default is 600000. The limits are 5000 and 600000. |
| `evidence.regressionCommandChanges`, `evidence.regressionCommandChangeId` | The count and the ID of the last change of the command. The runtime writes them. Do not edit them. |

After the last task, the server runs the command. The regression gate passes when the command exits with 0, every mapped test file exists, and the command changed no file. Otherwise the result is `RegressionGateFailed` with what the server saw. After 3 failed runs in sequence, `RegressionGateBlocked` stops the runs until a human answers. A later change of a file or of the command makes the pass out of date.

### Code review gate

The code review gate reviews the complete change since the implementation started. A `critical` or `important` finding blocks, and a `minor` finding never blocks. A fix of a behavioral finding needs a failing and a passing run of the same test, and the server runs both. The passing run must be for the current content.

After an escalation, the human decides each finding: `must-fix`, `accept-risk`, or `false-positive`. The human can first ask a third model one time for advice, when `codeReview.escalation` names one. With no git repository, the change has no identity (`ChangeIdentityUnavailable`), so the human reviews and confirms.

The feature completes only when both gates are valid for the same content. `sdd-status` names the next gate. A call to finish with an open gate fails with `GateNotSatisfied`. A completed feature stays complete, also after a later edit.

The compact context and `context/gates.md` show the complete list of criteria and the regression command.

### Limits

- The runtime checks the binding and the order of records. It does not check the identity of the party that produced a verdict, a model name, or a human answer.
- The runtime also cannot prove these statements: that a reviewer had no quota, that a reproduction is true, that a `caused_by` value is the real cause, that a `confirms` value names the same defect, that a named fallback comes from the user config, that the human gave an answer, or that the regression command runs each mapped test.
- The credential check finds known forms only. Pass a secret through `evidence.passEnv` and never in the command.
- An edit and its undo between two looks at the project are not visible.
- The runtime sees the content that `git add -A` would store. An ignored file, an uncommitted edit in a submodule, and a file with the git mark `assume-unchanged` or `skip-worktree` are not a part of it.
- With a file or folder name that is not UTF-8 in the project, the change has no identity, so the human reviews and confirms.
- For a downgrade to 7.1.0, remove `codeReview` from `model-roles.yaml` and run `setup-global` again. No migration command exists in either direction.
- A 7.1.0 runtime rejects a gated feature between the last task and its completion. If it records the last task itself, the new runtime shows that the feature was completed without gates and names the open gate.
- Version 7.2.1 stops with an error on a feature with a review cycle or a tasks approval of this version, and it changes nothing in the feature. Remove `reviewRounds` from `model-roles.yaml` before a downgrade.

## Durable authority and continuation

`.spec/specs/<feature>/spec.json` is the sole workflow authority. Phase Markdown is human-readable governed input. `context/handoff.md` is a bounded, rebuildable cache. Skills load approved context by default. A Skill loads a failed or unapproved draft only when asked, in full mode, for revision. That draft never leaks into later approved context.

Durable status decides the next action across sessions. The next action can be to submit or revise a phase, request approval or review, or begin implementation. It can also be to continue or select a task, report an artifact-drift blocker, or complete. Approved artifact drift blocks the workflow. The runtime does not silently overwrite the reviewed bytes. Implementation completion comes only from persisted task states and, for a gated feature, from its gates. It never comes from chat output or task checkboxes.

## Responsibility boundary

| Layer | Owns |
|---|---|
| User | Goals, clarification, explicit test-review and phase-approval decisions |
| Skill | Method, artifact composition, concise validation presentation, human gates, and host-native invocation |
| MCP runtime | Feature identity, canonical writes, deterministic structure/traceability gates, revisions/hashes, approvals/checkpoints, task progress, recovery, and handoff |
| `.spec` | Durable workflow record and readable artifacts |

Target renderers add only native invocation and model metadata. They do not duplicate this choreography.

## Output clarity skill

`output-clarity-ladder` is the only model-invocable skill. The model applies it to explanation, summary, and teaching replies. The user does not type a command. It has no agent route, so it always runs in the current reply.

- **Writing (default):** about 80% of the way to ASD-STE100. Write one idea per sentence. Name the actor. Use one word for one thing. Keep every number and condition.
- **Ladder:** writing, then a diagram, then a self-contained HTML page, then an explainer video. The model moves up only when the next format makes the same facts easier to understand. A requested artifact, such as an email or code, keeps its form.
- **Languages:** `SKILL.md` holds the English rules. `references/` holds Japanese (`ja`) and Traditional Chinese (`zh-TW`) guidance. Any other language uses the English rules. The reply uses the user's language.
- **Limits:** there is no approved-word check. The output is not ASD-STE100 conformant. The skill never asks the user to paste a secret into chat.

MCP runtime blockers and errors follow the same writing rules. Each message has at most 2 sentences. Each sentence has at most 25 words. When the user can act, the message gives a next action. Error codes do not change.

## Rendering flow

```mermaid
flowchart LR
    Source[Canonical skills and agents] --> Resolver[Resolve primary target]
    Roles[model-roles.yaml] --> Resolver
    Resolver --> Claude["~/.claude/skills and agents"]
    Resolver --> Codex["~/.agents/skills and ~/.codex/agents"]
    Resolver --> OMP["~/.omp/agent skills, agents, and extension"]
    Resolver --> AGY["~/.gemini/config skills and agents"]
```

Setup renders the same 12 Skills and 5 agents for each host. A target renderer adds only native metadata, for example the model fields. Mandatory checks stay in the invoked Skill and in the MCP state machine. The package installs no rules, contexts, or hooks.

## Model execution during a skill

### Claude Code

The invoked skill applies its resolved model and effort in the current turn. The defaults are `claude-opus-5-5`/high for high-level work and `claude-sonnet-5-5`/medium for implementation and TDD. The installed `~/.claude/agents` subagents receive the same per-role metadata. The skill does not spawn a specialist only to change models.

### Codex

- Implementation and TDD run inline on the parent.
- Generated agent definitions default to `gpt-6-luna`/medium. They do not switch that parent.
- Review and security skills may use one generated custom agent (default `gpt-6-sol`/xhigh). The user must choose it once per session first. The child cannot nest.
- When delegation is unavailable, the skill records a single fallback and continues inline.
- The repository cannot force a model switch when the host does not honor the request.

### T3 Code and Orca

When `~/.config/sdd-mcp/model-roles.yaml` defines `t3Code`, `orca`, or enabled `approvalConsensus` entries, `setup-global` appends compact conditional orchestrator notes to mapped Skills. In `orchestrator: auto` mode, T3 Code wins over Orca when both are active and configured, and standalone terminals ignore inactive notes to stay on the official harness. While effective evidence mode is `verified`, `sdd-implement` remains strictly serial in the parent. See [Model Routing](MODEL-ROUTING.md#t3-code-and-orca-cross-provider-routing).

### Oh My Pi

OMP runs invoked SDD skills inline.

- The installed `sdd-skill-routing.js` extension switches the parent to the role's configured model and thinking level for that skill turn. The extension then restores the prior route.
- The defaults are `openai-codex/gpt-6-sol`/xhigh and `openai-codex/gpt-6-luna`/medium.
- Automatic high-effort children are intentionally disabled, because real A/B runs increased median cost.
- A user may explicitly opt into one generated OMP advisor. That child has no spawn capability, no nesting path, and no retry path.
- Implementation, TDD, and simple tasks also stay inline. They change only when at least two independent slices are truly dispatched concurrently.

Save role overrides in `~/.config/sdd-mcp/model-roles.yaml`, or pass `--model-roles <file>` to `setup-global`. Setup validates the YAML before it touches any host. Generic host agents stay unchanged. OMP requires extension discovery. If the model is unavailable, the invocation aborts instead of falling back. See [MODEL-ROUTING.md](MODEL-ROUTING.md#configure-installed-model-routes) for the five role keys, selector syntax, and the Claude/Codex/OMP execution boundaries.

### Antigravity CLI

Skills run inline on the model that the user selected in Antigravity. The generated agents use `model: inherit`. The review and security agents get only the `read_file` tool. `--model-roles` does not change Antigravity.

## Setup and migration flow

```mermaid
sequenceDiagram
    participant User
    participant Setup as setup-global
    participant Home as User-level host directories
    participant Clean as clean-repo
    participant Repo as Old repository
    User->>Setup: optional --target and --model-roles
    Setup->>Home: Install or upgrade owned files, keep and report your changes
    User->>Clean: dry run (default)
    Clean-->>User: Planned changes, no writes
    User->>Clean: --apply
    Clean->>Repo: Remove unchanged installer files and the sdd-mcp entries
    Clean-->>User: Preserved files for your review
```

- **New user or new project:** run `setup-global` once. Do nothing in the repository.
- **Repository from 3.x to 6.x:** run `setup-global`, then preview and apply `clean-repo` in that repository. It never changes `.spec/`.

See [INSTALL-GUIDE.md](INSTALL-GUIDE.md#upgrade-from-3x-to-6x) for the exact rules and for repositories from 3.x.

## Verified execution evidence

The server runs each task's test command itself and records what it observed. The agent never types an exit code. This closes the gap where a RED, GREEN, or COMPLETE record could carry an exit code that no command produced.

### How a task record works

- A RED, GREEN, or COMPLETE record carries the test command as `run.argv`: the program first, then its arguments. The `sdd-implement` Skill supplies it; the user does not operate the tool.
- The server runs the command in the project root with no shell, with a timeout, and with a bounded output capture. It records the observed exit code, a SHA-256 of the output, the duration, and an 8 KB excerpt of the last output. Secrets are redacted from the excerpt before it is saved.
- RED needs a non-zero exit code. GREEN and COMPLETE need zero. When the observed code does not fit the action, the result is `TaskTransitionInvalid`, the error details carry the observation, and `spec.json` is unchanged.
- The server classifies the RED excerpt as `setup`, `assertion`, or `ambiguous`. Named patterns cover JavaScript and TypeScript, Python, Go, Rust, JVM, and .NET output. The server reads only the output, not the command.
  - Setup wins when both kinds match. One exception exists: an assertion failure outranks an error name that the test may expect. Examples are `SyntaxError`, `ENOENT`, `ReferenceError`, and `ImportError`.
  - After a `setup` or `ambiguous` RED, the agent can fix the test and record RED again. The new observation replaces the old one.
  - An `assertion` RED is final.
  - In verified mode, GREEN is rejected with `RedSetupFailure` while the latest RED is `setup`. Self-reported mode skips this check.
- The JEV `red` check runs after RED is recorded and judges the persisted excerpt, not a summary the agent wrote. It needs no `evidence` input in that case. When a task is in progress with neither an engine RED nor `evidence`, the check returns `InvalidParams` and names the fix.
- One evidence command runs per feature at a time. A second task action for the same feature waits up to 2 s for the evidence-run lock. It then reports `RevisionConflict` or `LockTimeout`. It never starts a second command.
- The command runs outside the feature lock. Status, JEV checks, and the handoff stay readable while it runs. The transition is checked before the run and again before the result is saved.
- A host must wait for the tool result at least as long as the longest command. The Codex registration sets `tool_timeout_sec = 660`; Codex otherwise stops waiting after 60 s.

### Settings

| Setting | Meaning |
|---|---|
| `SDD_EVIDENCE_MODE` | `verified` (default) or `self-reported`. In `self-reported` mode the 5.5.0 evidence object is accepted and saved with `source: "caller"`. |
| `SDD_EVIDENCE_TIMEOUT_MS` | Timeout for one command in milliseconds. The default is 120000. The limits are 5000 and 600000. |
| `.spec/sdd-config.json` | Optional project settings: `{"evidence":{"mode":"verified","timeoutMs":120000,"allowedCommands":["npm","npx"],"passEnv":["MY_TEST_TOKEN"],"verifyCommand":["npm","test"],"regressionCommand":["npm","run","test:e2e"]}}`. |
| `evidence.verifyCommand` | Optional argv that the server runs at COMPLETE in verified mode. COMPLETE may then omit `run`; a different `run` is rejected with `VerifyCommandMismatch`. The value must pass the allowlist and the inline-code rule, or it is ignored with one warning. There is no environment override. `sdd-status` and the handoff show it. |

The environment variable wins over the project setting. An unrecognized value falls back to the default, and the tool result carries one warning. `sdd-status` reports the resolved `evidenceMode`.

### Allowed programs and environment

**Program.** The program in `run.argv[0]` must be a bare name or a path in a runner directory. The runner directories are `node_modules/.bin`, `.venv/bin`, `venv/bin`, `.venv/Scripts`, and `venv/Scripts`. The path must resolve inside the project. The server rejects any other path with `InvalidParams`.

**Allowlist.** The program name must be on the allowlist. The server first removes the directory from the name. On Windows only, the server also removes a `.cmd`, `.exe`, or `.bat` suffix.

- The default list is `node`, `npm`, `npx`, `pnpm`, `yarn`, `bun`, `jest`, `vitest`, `tsc`, `pytest`, `python`, `python3`, `go`, `cargo`, `make`, `mvn`, `gradle`, and `dotnet`.
- `evidence.allowedCommands` replaces the default list.
- The default list has no shell such as `sh` or `bash`. A shell never interprets `argv`.

**Windows.** One exception exists on Windows. A program that resolves to a `.cmd` or `.bat` file (`npm`, `npx`, `yarn`, `pnpm`) cannot start without `cmd.exe`. The server runs it through `cmd.exe /d /s /c` under its original name. The server quotes every argument and escapes every `cmd` metacharacter.

**Line breaks.** The server rejects an argument that contains a line break on every platform. A line break would end the `cmd.exe` command line.

**Inline code.** The server rejects inline code with `EvidenceCommandInlineEval`, because a typed exit code could hide in it. The rule covers these forms:

- `node`/`bun` with `-e`, `--eval`, `-p`, or `--print`.
- `--import`, `--loader`, or `--experimental-loader` with a `data:` URL.
- `bun eval` and `bun exec`.
- `python`/`python3` with `-c`.
- Shell flags such as `npx -c` or `-yc`, and `pnpm exec --shell-mode`.
- `npx`, `npm exec`/`x`, `pnpm exec`/`dlx`, `yarn exec`, `yarn node`, or `bun x` that runs one of those interpreters with such a flag.

Put the code in a script file and run the file instead.

**Environment.** The test process receives the server environment, with these changes:

- The server always removes `SDD_JEV_API_KEY`.
- The server removes any variable whose name ends a word with `KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, or `CREDENTIAL(S)`. Joined forms such as `OPENAI_APIKEY` are included.
- The server removes any variable whose name holds `PAT` as a word.
- Names listed in `evidence.passEnv` pass through. `SDD_JEV_API_KEY` is the exception.
- The server sets `CI=1` when `CI` is unset.

### Errors

| Code | Meaning | What to do |
|---|---|---|
| `SelfReportedEvidenceRejected` | Verified mode is on and the record carried an evidence object but no `run`. | Pass the command as `run.argv`, or set `SDD_EVIDENCE_MODE=self-reported`. |
| `EvidenceCommandNotAllowed` | The program is not on the allowlist. | Use an allowed test runner or add the program to `evidence.allowedCommands`. |
| `EvidenceRunTimedOut` | The command did not finish within the timeout. Nothing was saved. | Narrow the test selection or raise `SDD_EVIDENCE_TIMEOUT_MS`. |
| `EvidenceRunnerUnavailable` | The server has no evidence runner wired in. | Report the installation problem; this does not happen with the packaged server. |
| `EvidenceCommandInlineEval` | The command runs inline code (`-e`, `--eval`, `-p`, `--print`, or `-c`). | Put the code in a script file and run the file. |
| `RedSetupFailure` | GREEN was recorded while the latest RED is classified `setup`. | Fix the test setup so the test fails on an assertion, then record RED again. |
| `EvidenceContinuityViolation` | GREEN ran a different command than RED (`argv-mismatch`), or the working tree did not change since RED (`unchanged-tree`). | Run the RED command again for GREEN, after changing files. |
| `ObservedArtifactMismatch` | A completion artifact did not change since the task started. The details list up to 20 paths. | Remove the listed paths, or make the change first. |
| `E2ETestMissing` | A mapped test file of the owner task does not exist. The details list each path. | Write the file, or ask the human to defer its cases. |
| `E2ERunMissing` | A mapped test file has no passing run for the current content. The details list each path and the regression command. | Record a run with `record-e2e`, then complete the task. |
| `VerifyCommandMismatch` | COMPLETE carried a `run` that differs from `evidence.verifyCommand`. | Omit `run`, or pass the configured command. |

### Evidence binding

When the project is a git repository, the server binds evidence to the working tree. A binding is a SHA-256 over these inputs:

- The `HEAD` tree.
- Every dirty or untracked path, with its content hash and git file mode. So a mode-only change such as `chmod +x` counts.

The binding leaves out `.spec/specs/` and `.spec/reviews/`, so workflow writes do not count as changes. Observation has these limits:

- Observation has a 10 s deadline and at most 2,000 dirty paths. Beyond that the binding is `unavailable`.
- Each git call is also limited to 3 s and 4 MiB of output. So a repository with roughly 40,000 or more tracked files can report `unavailable` with reason `git-failed`.
- The task then follows the 6.0.0 rules, with no tree checks.

The server uses the binding in four checks:

- **Start:** `start` stores the tree as `start_tree` on the task.
- **Continuity:** GREEN must run the same `argv` as RED, and the tree must differ from the RED tree. Otherwise the result is `EvidenceContinuityViolation`.
- **Artifact cross-check:** each completion artifact must be a path that changed since `start_tree`, or a directory that contains one. A path under `.spec/specs/` only needs to exist. Otherwise the result is `ObservedArtifactMismatch`, and the verify command does not run.
- **Drift:** `sdd-status` for one feature compares the live tree with the latest verified completion. It reports `verificationDrift` with the task number and up to 50 changed paths, or `verificationBinding: "unavailable"` when the tree cannot be compared. It never writes `spec.json`. The feature list view skips this check. `sdd-commit` shows drift and labels the commit content unverified.

Every check skips when a binding is `unavailable` or the project is not a git repository, so the 6.0.0 behavior applies there. `sdd-status` reports `binding: "bound"` or `"unbound"` per task.

### Parallel slices

Parallel slices need one git worktree per slice, because a binding covers one working tree. While evidence mode is `verified`, `sdd-implement` does not offer parallel SDD-agent mode, so slices run serially. The implementer agent works only in its assigned worktree and returns a blocker when none is assigned.

### Compatibility and rollback

- Evidence entries in `spec.json` stay on schema version 5. New fields (`source`, `argv`, `output_sha256`, `duration_ms`, `output_excerpt`, `truncated`, `redactions`, `red_classification`) are added only to engine-observed entries. An entry without `source` is read as `caller`.
- `sdd-status` reports the source of each recorded entry per task. The handoff marks each completed task `(verified)` when every entry was engine-observed, and `(self-reported)` otherwise. Features without evidence render as before.
- The binding fields (`start_tree` on a task and `working_tree` on an evidence entry) are optional, so specs written before them still load.
- To roll back, set `SDD_EVIDENCE_MODE=self-reported`. Specs written in verified mode stay readable.

## Corrections

When an agent repeats a failure, invoke `sdd-correct` (`/sdd-correct`, `$sdd-correct`, or `/skill:sdd-correct`). It logs the symptom in `.spec/corrections.md` and fixes it at the strongest feasible tier: structure (types, data shape, or an engine gate), then lint, type, or CI, then a test, and only then rule or Skill text. Rule or Skill text needs a second occurrence, or an irreversible or security-relevant failure, and explicit approval. The Skill also proposes deleting lines that the fix makes obsolete. The log is never loaded into feature context.

### Skill changes

A structural Skill edit changes a Skill's method, gates, stop rules, or output contract. Before one merges, run the blind-test kit in `evals/skills/` against the base branch and the change, and paste the result table into the pull request. A lower pass rate on any checklist item needs a reason or a fix. Wording-only edits do not need the kit. See `evals/skills/README.md` for the run steps and the blinding procedure.

## Optional JEV advisory

JEV is an optional, advisory check. It calls the TypeSafe Jev decision API to judge meaning that the structural gates cannot judge. It is off by default. When it is off, the workflow behaves as before and JEV creates no files.

JEV never changes approval, validation, the next action, or `spec.json`. A person still makes every decision. A result is advice only.

### Turn it on

| Setting | Meaning |
|---|---|
| `SDD_JEV_ENABLED` | `1`, `true`, `yes`, or `on` enables JEV. Any other value disables it. |
| `SDD_JEV_API_KEY` | Your API key. JEV reads the key only from this environment variable. |
| `SDD_JEV_ALLOW_CODE` | Same values as above. Required before JEV sends any code excerpt. |
| `SDD_JEV_TIMEOUT_MS` | Request timeout in milliseconds. The default is 5000. The limits are 1000 and 15000. |
| `.spec/sdd-config.json` | Optional project setting: `{"jev":{"enabled":true}}`. It never holds a key. |

The environment variable wins over the project setting. The project setting applies only when `SDD_JEV_ENABLED` is unset, empty, or whitespace-only. JEV needs both the switch and a key. It never writes the key to a sidecar, a log, an error message, or a tool response.

JEV sends each request to one fixed HTTPS endpoint. It makes one attempt, follows no redirect, and never retries.

### Checks

| Check | When it runs | Data sent |
|---|---|---|
| `requirements` | After validation passes, before approval | Requirement text and the feature goal |
| `design` | After validation passes, before approval | Design decisions and the requirements they cover |
| `testcases` | After tasks validation, before the test-case or approval question | Task text and the planned test cases |
| `red` | After the RED record | Test command, the engine's output excerpt (or the caller summary in `self-reported` mode), test name, and acceptance criteria |
| `security`, `principles` | After a review or audit returns | Existing findings and bounded code excerpts |
| `commit` | Before a commit | Nothing. It only reads a saved sidecar. |

A local classifier checks RED evidence first. It sends no request for a clear setup error or a clear assertion failure.

### Code and privacy

JEV sends code only for the `security` and `principles` checks, and only with `SDD_JEV_ALLOW_CODE`. It sends at most 15 lines before and after each cited line. The total is at most 8 KB (8,192 bytes) per request. A finding that does not fit is sent without code.

JEV redacts secret patterns from every request before it sends them. It never sends `.env*` files, keys and certificates, lockfiles, or generated output. A symlink that points to such a file is also excluded. Spec text is limited to 32 KB per request.

### Reviewing committed branch changes

By default, the `security` and `principles` checks judge the uncommitted working tree. For a PR or branch review, the Skill passes an optional `baseRef`: a Git ref such as `origin/develop`, or a commit SHA.

- The change set is everything that differs between the merge base of `baseRef` and `HEAD`, and the working tree. It includes committed, staged, unstaged, and untracked changes. With a clean working tree, it is exactly the commits in `merge-base..HEAD`.
- Code excerpts come from the working tree, with the same limits as before: 15 lines before and after each cited line, and 8 KB per request.
- `baseRef` is checked before any Git command runs. It must be 1 to 256 characters. It must not start with `-`, and it must not contain whitespace or control characters. JEV then resolves it with `git rev-parse --verify --quiet --end-of-options <baseRef>^{commit}`. The `--end-of-options` flag needs Git 2.30 or later. JEV runs only read-only Git commands.
- The result is `skipped` with the reason `invalid-base-ref` in each of these cases:
  - `baseRef` is malformed.
  - `baseRef` does not name a commit.
  - `baseRef` shares no history with `HEAD`.
  - `baseRef` is sent with another check.
- For an `invalid-base-ref` result, JEV sends no request and writes no file. For a malformed value, JEV also runs no Git command.
- Without `baseRef`, nothing changes: JEV judges the working tree only, and writes the same sidecar as before.

A committed-range sidecar is named `jev-review-<kind>-range-<hash>.json`. It is bound to the question-set version, the finding or unit hash, the diff hash, the merge-base commit, and the `HEAD` commit. If any of these changes, JEV ignores the old sidecar. Like other code-review sidecars, it should be git-ignored.

### Score scale

JEV score questions use a zero-based scale. The answer is an integer from 0 to the index of the last level, and `0` is the first level listed. Any other value, including a value equal to the number of levels, makes the whole response `invalid-response`.

### Results and sidecars

Every Skill shows at most one line: `JEV: <n> flagged (<ids>)`, `JEV: no flags`, or `JEV: unavailable (<reason>)`. The reasons are `disabled`, `no-key`, `network`, `timeout`, `http-<status>`, `invalid-response`, and `code-disabled`. A failure never blocks the workflow.

JEV saves results as sidecar files in `.spec/specs/<feature>/review/`. Without a feature, it uses `.spec/reviews/`. Each sidecar is bound to the artifact revision and SHA-256. When the artifact changes, JEV ignores the old sidecar.

- Spec-phase sidecars (`jev-requirements-r<n>.json`, `jev-design-r<n>.json`, `jev-testcases-r<n>.json`, `jev-red-<task>-<hash>.json`) hold answers and hashes for spec text you already commit. They are not git-ignored.
- Code-review sidecars (`jev-review-security-<hash>.json`, `jev-review-principles-<hash>.json`, and the committed-range names `jev-review-<kind>-range-<hash>.json`) belong in `.gitignore`. A 6.x project install already added the entries, and `clean-repo` keeps them. `setup-global` changes no repository file, so in a new repository add `.spec/reviews/` and `.spec/specs/*/review/jev-review-*` yourself.
- A sidecar holds hashes. It never holds the key, the request, or the excerpt text.
- JEV writes no sidecar when it is disabled or has no key.

The `sdd-commit` Skill reads a matching code-review sidecar. It shows one warning line for a confirmed high or critical security finding. It never calls JEV. It matches staged diffs only: it ignores committed-range sidecars and sidecars from an older question-set version.

## Integrator/runtime reference: exact inventory

This section is for protocol integrators and runtime maintainers. The sole packaged runtime defines 14 tools (13 are registered by default; `sdd-jev-check` is registered only when JEV is enabled). End users invoke phase Skills instead:

`sdd-init`, `sdd-requirements`, `sdd-design`, `sdd-tasks`, `sdd-implement`, `sdd-status`, `sdd-approve`, `sdd-review-test-cases`, `sdd-context-load`, `sdd-steering`, `sdd-spec-impl`, `sdd-review-round`, `sdd-gate`, and `sdd-jev-check`.

The offline `context-report` command is not an MCP tool.

These names are a transport contract. They are not the user workflow.

## Measurement and verified outcomes

```bash
npx sdd-mcp-server context-report --before ./before --after ./after
```

Repository `estimatedTokens` uses `ceil(characters / 4)`. Do not read it as actual tokenizer usage. The report shows these separately: static installed bytes, invoked or dynamic payload, provider usage and cost, and unknown host payload.

Fresh 7.0.0 host-visible static reductions from v3.5.1 are **82.15% Codex**, **97.08% OMP**, and **99.07% Claude Code**. The `tools/list` payload is 4,506 bytes with JEV off and 6,164 bytes with JEV on. It was 11,801 bytes in 6.2.0. These are byte counts, not provider cost claims.
