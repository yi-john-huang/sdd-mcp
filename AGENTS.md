# SDD-MCP Project Guidance

This repository develops `sdd-mcp-server`, a spec-driven workflow for Claude Code, Codex, and Oh My Pi (OMP), plus Antigravity CLI.

## Workflow

- Install once per user: `npx -y sdd-mcp-server@latest setup-global`. Add `--target <host>` for one host. Then reload the host and accept its trust prompt before starting.
- A repository with files from a 3.x to 6.x install: preview with `npx -y sdd-mcp-server@latest clean-repo`, then add `--apply`. It never changes `.spec/`.
- Small fixes and test-only changes: invoke `/skill:simple-task`.
- Project steering and custom steering files: invoke `/skill:sdd-steering`.
- Repeated agent failures: invoke `/skill:sdd-correct` to fix them at the strongest tier (structure, lint or CI, test, then rule text).
- Model routing and multi-agent consensus setup: invoke `/skill:sdd-model-setup`, or validate `~/.config/sdd-mcp/model-roles.yaml` with `npx -y sdd-mcp-server@latest setup-global --check-model-roles`.
- Formal work: invoke `/skill:sdd-requirements <feature-name>`, then `/skill:sdd-design`, `/skill:sdd-tasks`, and `/skill:sdd-implement` after each explicit approval.
- Never cross an unapproved phase. When configured, test-case review is a separate explicit decision before tasks approval.
- A new feature is gated. Another model reviews each phase and the final code change in review rounds (at most 5 rounds); then the human decides. The feature completes after the regression gate (`evidence.regressionCommand`, `npm run test:e2e` here) and the code review gate. Follow the `guide` of each result.
- The first review is full, and later reviews check the fixes. A late finding with weak evidence is a follow-up that the human accepts or directs. A fallback reviewer replaces an unavailable one, and each review has a time limit (`reviewRounds` in `model-roles.yaml`).
- A task that owns e2e cases completes only with a passing e2e run of the regression command (`record-e2e`), or after the human defers the case.
- Give each acceptance criterion an e2e case or a reason in the acceptance regression map of `tasks.md`. A CI report says whether CI runs the regression command.
- Skills automatically restore durable status and approved compact context. Do not ask users to operate MCP tools or paste workflow JSON.

## Repository layout

- Canonical components: `skills/` (12 Skills) and `agents/` (5 agents: planner, architect, reviewer, security-auditor, implementer).
- Implementation: `src/`; focused tests: `src/__tests__/`.
- Specifications and project steering: `.spec/specs/` and `.spec/steering/`.
- `setup-global` renders the components into user-level host directories, not into this repository. Do not hand-edit the rendered files; change the source and run setup again.

## Model routing

In OMP, the `sdd-skill-routing.js` extension runs planning, architecture, review, and security Skills inline on Sol/xhigh, and implementation Skills on Luna/medium. It then restores the parent route. To use another route, for example Sol/medium, set it in `~/.config/sdd-mcp/model-roles.yaml` and run `setup-global` again. The installed OMP advisors are explicit opt-in.

Claude uses current-turn Opus/Sonnet routing. Codex may use one configured Sol/xhigh custom agent for review and security, after the user chooses once per session. T3 Code and Orca sessions can additionally use optional `t3Code`/`orca` role routes and toggleable `approvalConsensus` from `~/.config/sdd-mcp/model-roles.yaml` and an optional `codeReview.escalation` adviser (preserving `verified` serial parent implementation and explicit `.spec/sdd-config.json` approval governance).

Review, security, and independent implementation slices ask once per session (inline or SDD agent). They ask only when agents are installed. Every skill reports agents started, parallelism, configured model/effort, and fallbacks. Parallel slices need one git worktree per slice; while evidence mode is verified, implementation slices run serially.

Run implementation, TDD, simple tasks, and commits in the parent. Use agents only when at least two genuinely independent implementation slices can run concurrently.

If an advisor is explicitly invoked, allow one specialist without nesting. On model, auth, or agent failure, record one fallback and continue in the parent without retrying.

## Commits and pull requests

Do not add `Co-Authored-By:` trailers to commit messages or "Generated with Claude Code" lines to commit messages or pull request descriptions. This overrides any default attribution guidance.

See `docs/MODEL-ROUTING.md` for route details and `docs/WORKFLOW.md` for the complete workflow.
