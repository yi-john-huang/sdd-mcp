# Product Overview

## Description
SDD MCP Server is a Skill-governed spec-driven workflow with a user-level setup for Claude Code, Codex, Oh My Pi (OMP), and Antigravity CLI. The current version is `7.0.0`.

The four Formal SDD phase Skills own method and presentation. A hidden MCP runtime owns durable identity, artifact writes, deterministic governance, approvals, checkpoints, implementation progress, recovery, and cross-session context in `.spec`.

## Vision
Make disciplined spec-driven development practical inside AI-assisted engineering tools while keeping context usage controlled. The workflow should preserve human approval checkpoints and TDD discipline without forcing every interaction to load all guidance documents.

## Target Users
- **Primary:** Engineers using AI coding agents who want a repeatable requirements -> design -> tasks -> implementation workflow.
- **Secondary:** Team leads and maintainers standardizing AI-assisted development conventions across repositories.
- **Tertiary:** MCP client authors who need a reference implementation for governed workflow tools and installable Skills and agents.

## Core Features
1. Phase Skills - Requirements owns initialization/resume; requirements, design, tasks, and implementation each provide their native method and human conversation.
2. Durable governance - The MCP runtime owns feature identity, canonical writes, revision/hash checks, deterministic structure and traceability validation, approval/checkpoint records, and task progress.
3. User-level setup - `setup-global` installs the runtime entry, 12 Skills (including `/sdd-model-setup`), and 5 agents once per user for each host, with preserve-first upgrades, `--check-model-roles` preflight validation, and optional official-harness, T3 Code, Orca, and toggleable `approvalConsensus` routes. `clean-repo` removes the files of 3.x to 6.x repository installs and never touches `.spec/`.
4. Human gates - Requirements, design, and tasks approval remain explicit decisions; optional test-case review is a distinct tasks checkpoint.
5. Review rounds and gates - Another model reviews each phase and the final code change of a new feature. A cycle has at most 5 rounds; then the human decides. The acceptance regression map gives each criterion an e2e test or a reason, and a CI report compares the regression command with the CI configuration. The regression gate and the code review gate decide the completion.
6. Context management - Restores approved bounded context and exact implementation progress across sessions; draft content requires explicit revision mode.
7. Quality and security guidance - Includes Linus-style review, OWASP-oriented checks, TDD guidance, and project-specific steering.
8. Legacy workflows - The runtime normalizes valid older specs under `.spec/` strictly, without a migration command.

## Key Value Propositions
- Users operate host-native phase Skills rather than backend tools or workflow JSON.
- Deterministic disk authority replaces implicit agent/process memory.
- Humans retain explicit phase and test-review decisions while Skills automate status, context, validation, persistence, and progress recording.
- Runtime registration and native invocation are installed together for all supported hosts.
- Readable `.spec` artifacts and restart-safe progress make the workflow auditable and resumable.

## Success Metrics
- Users can complete SDD phases with fewer full-context reloads and fewer repeated steering reads.
- Always-on guidance stays small: hosts load only Skill metadata until the user invokes a Skill.
- Each host gets only its native artifacts and applies the documented role/model policy.
- New workflow tools and skills are covered by focused unit tests and type checks.
- README, package version examples, and setup behavior stay aligned for published releases.
- Context handoff summaries produce meaningful reductions compared with loading all source spec documents.

## Product Principles
- Public journey: `setup-global` once per user -> reload/trust -> invoke the host-native phase Skill.
- Skill owns method and presentation; MCP owns identity, canonical writes, revision/hash governance, deterministic gates, approvals/checkpoints, task progress, and handoff.
- `.spec/specs/<feature>/spec.json` is the sole workflow authority; handoff is rebuildable cache.
- Governed Markdown is readable by humans but is changed through the Skill/MCP flow; approved drift blocks.
- Keep the user-level host files as setup output; never hand-edit them or duplicate choreography in them.
- Use compact approved context by default and explicit full draft context only for revision.
