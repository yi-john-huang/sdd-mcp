# SDD-MCP Project Guidance

This repository develops `sdd-mcp-server`, a spec-driven workflow for Claude Code, Codex, and Oh My Pi (OMP), plus Antigravity CLI.

## Workflow

- Install the chosen host target, reload it, and accept the host's project trust prompt before starting.
- Small fixes: invoke `/skill:simple-task`.
- Repeated agent failures: invoke `/skill:sdd-correct` to fix them at the strongest tier (structure, lint or CI, test, then rule text).
- Formal work: invoke `/skill:sdd-requirements <feature-name>`, then `/skill:sdd-design`, `/skill:sdd-tasks`, and `/skill:sdd-implement` after each explicit approval.
- Never cross an unapproved phase. When configured, test-case review is a separate explicit decision before tasks approval.
- Skills automatically restore durable status and approved compact context. Do not ask users to operate MCP tools or paste workflow JSON.

## Repository layout

- Canonical components: `skills/`, `agents/`, `rules/`, `contexts/`, `hooks/`, `steering/`, `templates/`.
- Implementation: `src/`; focused tests: `src/__tests__/`.
- Specifications and project steering: `.spec/specs/` and `.spec/steering/`.
- Generated native targets are installed under `.claude/`, `.agents/` + `.codex/`, `.omp/`, or `.agents/` (Antigravity); do not hand-edit generated files.

## Model routing

Planning, architecture, review, and security run inline on Sol/medium by default in OMP. Project Sol/xhigh advisors are explicit opt-in.

Claude uses current-turn Opus/Sonnet routing. Codex may use one configured Sol/xhigh custom agent for review and security, after the user chooses once per session.

Review, security, and independent implementation slices ask once per session (inline or project agent). They ask only when agents are installed. Every skill reports agents started, parallelism, configured model/effort, and fallbacks. Parallel slices need one git worktree per slice; while evidence mode is verified, implementation slices run serially.

Run implementation, TDD, simple tasks, and commits in the parent. Use agents only when at least two genuinely independent implementation slices can run concurrently.

If an advisor is explicitly invoked, allow one specialist without nesting. On model, auth, or agent failure, record one fallback and continue in the parent without retrying.

## Commits and pull requests

Do not add `Co-Authored-By:` trailers to commit messages or "Generated with Claude Code" lines to commit messages or pull request descriptions. This overrides any default attribution guidance.

See `docs/MODEL-ROUTING.md` for route details and `docs/WORKFLOW.md` for the complete workflow.
