# Model Setup & Orchestrator Runtime Reference

Read on demand during `/sdd-model-setup` or when an active T3 Code, Orca, or consensus route runs.

## Activation Predicates and Precedence

- **T3 Code active:** `delegate_task` and `orchestrator_capabilities` tools are available in the current session.
- **Orca active:** `ORCA_CLI_COMMAND` or `ORCA_TERMINAL_HANDLE` is set, OR the resolved Orca executable (`ORCA_CLI_COMMAND` → `orca-dev` under `ORCA_DEV_REPO_ROOT` → `orca-ide` on Linux outside an Orca-managed terminal → `orca`; never bare `orca` on Linux outside an Orca terminal) succeeds on `<ORCA> status --json` with `result.app.running === true`.
  - A failed initial detection probe means Orca is inactive (fall through to official harness).
  - Once Orca is active, reuse the exact resolved executable for the session and stop with its exact error without fall-through to another executable.
- **Precedence (`orchestrator: auto`):** T3 Code (active and configured) → Orca (active and configured) → official harness.
- **Explicit `orchestrator: t3-code` or `orca`:** Filters which conditional notes render at `setup-global` time; runtime activation predicates still decide whether that orchestrator is active. Standalone terminal sessions ignore inactive orchestrator notes and run the official-harness route.
- **Unavailable active route:** When an active orchestrator's configured provider, model, option, or agent is unavailable or constrained, report the exact constraint/error and stop without silently switching providers or falling back inline unasked.

## Dispatch Policies and Delegation Return Contract

- `dispatch` is a Skill policy (never passed as `delegate_task.mode` `async|wait`):
  - `ask-once`: ask once per session and reuse the answer.
  - `delegate`: delegate directly when the orchestrator is active.
  - `inline`: run inline unless the user explicitly asks to use the configured orchestrator route.
- **T3 Code verification:** Call `orchestrator_capabilities` once per thread and check `canRunChildTask`, `canRunCrossProviderChildTask` (when cross-provider), `constraints`, `model`, and `options`. Pass `role` (`planner`→`research`, `architect`→`design`, `reviewer`/`security-auditor`→`review`, `implementer`→`implementation`) and `isolation` (`shared` | `worktree`) as top-level `delegate_task` fields, and `providerInstanceId`/`driverKind`, `model`, and `options` under `target`. Note that T3 Code has no runtime read-only mode, so read-only review and advisor behavior is instruction-enforced inside `task`.
- **Parent-owns-state and verified evidence:** The parent session is the sole writer under `.spec/` and sole caller of `sdd-mcp` tools. While effective evidence mode (from status, honoring `SDD_EVIDENCE_MODE`) is `verified`, `sdd-implement` runs strictly serially in the parent (no delegation). Only in `self-reported` mode or `simple-task` may `implementer` delegate; 2+ parallel slices require `isolation: worktree`.
- **Role delegation return contract:** Every delegated role specialist returns at most `2,048` `estimatedTokens` (`ceil(characters / 4)`) with five sections:
  1. `summary`
  2. `decisions`
  3. `changed paths or commit/branch ref` (never raw diffs)
  4. `verification evidence`
  5. `unresolved blockers`
- Consensus reviewers are exempt from this five-section format; the strict 6-key JSON contract below takes precedence.

## Multi-Reviewer Consensus Approval Governance

- Works with or without a matching role route (consensus-only configs still perform once-per-thread T3 capability verification or Orca active-CLI checks).
- Dispatch all configured reviewers in parallel, read-only (`isolation: shared`, `specialistDepth: 1` in prompt) on the exact submitted `phase`, `revision`, and `artifact_sha256`.
- Each reviewer must return a strict 6-key JSON object (extra keys are treated as malformed):
  ```json
  {
    "reviewer": "fable-5-2",
    "phase": "requirements",
    "revision": 1,
    "artifact_sha256": "<64-hex>",
    "verdict": "approve",
    "blockingFindings": []
  }
  ```
- A reviewer that times out, is cancelled, errors, or finishes without valid 6-key JSON counts as missing/unavailable and escalates to the human.
- Parent must hold its own affirmative verdict AND verify every reviewer returned matching `reviewer`, `phase`, `revision`, `artifact_sha256`, `verdict === "approve"`, and `Array.isArray(blockingFindings) && blockingFindings.length === 0`. Never fall back to inline self-review. Report each reviewer's provider/agent, model, and verdict.
- **Auto-approval condition:** `.spec/sdd-config.json` sets `approval.mode: "delegated-reviewer"` AND every configured reviewer `name` is **explicitly listed** in `approval.reviewers` (never relying on implicit `["agy"]`). `approval.reviewers` authorizes reviewer labels while each user's `~/.config/sdd-mcp/model-roles.yaml` maps labels to models.
  - On unanimous consensus: the parent writes every reviewer's bound 6-key sidecar `.spec/specs/<feature>/review/<name>-<phase>-r<revision>.json` verbatim (all retained on disk) and calls `sdd-approve` once with the **first configured reviewer** of the active orchestrator as `approvedBy` and its `reviewSidecar`.
- **Advisory-only / human escalation:** When `approval.mode` is `human`, any reviewer `name` is missing from explicit `approval.reviewers`, or any reviewer rejects/errors/disagrees, consensus is advisory only: never call `sdd-approve`, present all verdicts and findings, and ask the human.
- The `sdd-tasks` test-case review checkpoint stays strictly **human-only** (never auto-approved).

## Presets

| Preset | `planner` / `architect` | `reviewer` / `security-auditor` | `implementer` | `approvalConsensus` |
|---|---|---|---|---|
| **Balanced** | High-reasoning model | High-reasoning model (`ask-once`) | Fast coding model (`inline`) | Optional / off by default |
| **Cross-Provider Review** | Primary frontier model | Distinct provider frontier model (`ask-once`) | Primary coding model (`inline`) | Optional 2-provider consensus (`enabled: true`) |
| **Max Quality** | Top-tier reasoning model | Top-tier reasoning model (`delegate` / `ask-once`) | Top-tier coding model | Optional 2+ top-tier consensus |

## Illustrative Provider Options

Option IDs and valid values below are **illustrative examples only** — always treat the live catalog (`orchestrator_capabilities` in T3 Code or user confirmation) as the source of truth.

| Provider (`providerInstanceId`) | Example model IDs | Illustrative option keys & values |
|---|---|---|
| `claudeAgent` | `claude-opus-5-6`, `claude-fable-5-2`, `claude-sonnet-5-6` | `effort`: `low`\|`medium`\|`high`\|`xhigh`\|`max` |
| `codex` | `gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6-luna` | `reasoningEffort`: `low`\|`medium`\|`high`\|`xhigh`\|`max` |
| `antigravity` | `gemini-4-neon`, `gemini-4-carbon` | `thought_level`: `low`\|`medium`\|`high`\|`xhigh` |

## Complete YAML Examples

### Official harness only (same provider, different models)

```yaml
modelRoles:
  planner:
    claudeCode: { model: claude-opus-5-5, effort: high }
    codex: openai-codex/gpt-6-sol:xhigh
    omp: openai-codex/gpt-6-sol:xhigh
  implementer:
    claudeCode: { model: claude-sonnet-5-5, effort: medium }
    codex: openai-codex/gpt-6-luna:medium
    omp: openai-codex/gpt-6-luna:medium
```

### T3 Code cross-provider + consensus enabled

```yaml
orchestrator: t3-code
modelRoles:
  architect:
    t3Code: { providerInstanceId: claudeAgent, model: claude-fable-5-2, options: { effort: high }, dispatch: ask-once }
  reviewer:
    t3Code: { providerInstanceId: codex, model: gpt-6.3-astra, options: { reasoningEffort: xhigh }, dispatch: ask-once }
approvalConsensus:
  enabled: true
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

### Review fallback and time limits

`reviewRounds.fallback` names one reviewer for each orchestrator. It replaces an unavailable reviewer one time in a review cycle. Its name and its model must differ from each reviewer, and its model must differ from the author model, or it cannot run. `reviewRounds.timeLimitMinutes` limits each reviewer run: `spec` for the three phases and `code` for the code review, each from 10 to 180 minutes. The defaults are 30 and 45.

```yaml
orchestrator: t3-code
modelRoles:
  reviewer:
    t3Code: { providerInstanceId: codex, model: gpt-6.3-astra, options: { reasoningEffort: xhigh }, dispatch: delegate }
reviewRounds:
  fallback:
    t3Code: { name: neon-4, providerInstanceId: antigravity, model: gemini-4-neon, options: { thought_level: xhigh } }
    orca: { name: neon-4, agent: antigravity, model: gemini-4-neon }
  timeLimitMinutes: { spec: 30, code: 60 }
```

### Orca cross-provider

```yaml
orchestrator: orca
modelRoles:
  reviewer:
    orca: { agent: codex, model: gpt-6.3-astra, effort: xhigh, dispatch: ask-once }
  implementer:
    orca: { agent: claude, model: claude-sonnet-5-6, effort: medium, dispatch: inline, isolation: worktree }
```

### Combined with multi-spec-review toggled off (reviewers preserved)

```yaml
orchestrator: auto
modelRoles:
  planner:
    claudeCode: { model: claude-opus-5-5, effort: high }
    t3Code: { providerInstanceId: claudeAgent, model: claude-fable-5-2, options: { effort: high } }
    orca: { agent: claude, model: claude-fable-5-2, effort: high }
approvalConsensus:
  enabled: false
  phases: [requirements, design, tasks]
  t3Code:
    - name: fable-5-2
      providerInstanceId: claudeAgent
      model: claude-fable-5-2
      options: { effort: high }
  orca:
    - name: astra-6-3
      agent: codex
      model: gpt-6.3-astra
      effort: xhigh
```
