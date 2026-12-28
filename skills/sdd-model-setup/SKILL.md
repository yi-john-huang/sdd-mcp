---
name: sdd-model-setup
description: Define per-role LLM models and multi-agent spec consensus for official harnesses, T3 Code, and Orca.
disable-model-invocation: true
---

# SDD Model Setup

Configure `~/.config/sdd-mcp/model-roles.yaml` for official harnesses, T3 Code, and Orca. Never read, print, or store secrets.

## 1. Discover Environment

1. Read `~/.config/sdd-mcp/model-roles.yaml` if present, or note defaults.
2. Check hosts honoring `CLAUDE_CONFIG_DIR`, `CODEX_HOME` (Skills in `~/.agents/skills`), OMP (`omp config path`/`~/.omp/agent`), and `~/.gemini/config`.
3. In T3 Code, call `orchestrator_capabilities` for live providers, models, and option IDs.
4. For Orca, use safe CLI resolution (`ORCA_CLI_COMMAND` -> `orca-dev` -> `orca-ide` -> `orca`; never bare `orca` on Linux outside Orca).

## 2. Guide Configuration

1. Ask scope: official harness, T3 Code, Orca, or combined.
2. Offer presets (**Balanced**, **Cross-Provider Review**, **Max Quality**) or custom picks for `planner`, `architect`, `reviewer`, `security-auditor`, and `implementer`.
3. Configure Claude Code, Codex, and OMP models/efforts. Antigravity uses `model: inherit`; recommend T3 Code or Orca for per-role routing.
4. Offer the multi-spec-review toggle (`approvalConsensus.enabled`), phases, and 1-4 reviewers (`t3Code`/`orca`), keeping saved reviewers when off. Auto-approval also requires `.spec/sdd-config.json` with `approval.mode: "delegated-reviewer"` and explicit `approval.reviewers`.

## 3. Validate, Confirm, and Save

1. Preserve untouched keys in `~/.config/sdd-mcp/model-roles.yaml`.
2. Write the candidate to a `0600` temp file (remove temp file on cancel/exit without editing live config) and run `npx -y sdd-mcp-server@latest setup-global --check-model-roles --model-roles <candidate>`.
3. On error, leave live config untouched, fix, re-validate, and re-confirm.
4. Show the summary table and validated YAML; wait for explicit confirmation.
5. Back up existing config to `~/.config/sdd-mcp/model-roles.yaml.bak` (`0600`) and move the exact validated candidate to `~/.config/sdd-mcp/model-roles.yaml`.

## 4. Apply

Run `npx -y sdd-mcp-server@latest setup-global` (or `--target <host>`), report updated paths and conflicts, and remind the user to reload hosts.

Read [REFERENCE.md](REFERENCE.md) for the T3/Orca/consensus protocol, presets, YAML examples, and illustrative provider options.
