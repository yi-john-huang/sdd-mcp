<!-- sdd-context schema=2 phase=implementation source=29e686db0650dea8939994d0d4c004a9dcf3c4e496bf68eaf25a6ec1dd58a16c payload=36a5649bcd59039cc5268d2b3cffa02fe50a5e4db25f631a701708998f639a22 -->
# SDD Context: review-rounds-e2e-acceptance

## Workflow State
- Effective phase: implementation
- Phase status: approved
- Requirements: approved
- Design: approved
- Tasks: approved
- Test-case review: reviewed

## Implementation Progress
- Revision: 85
- Completed: 22/40
- Active: 0
- Blocked: 0
- 1.1: completed (verified)
- 1.2: completed (verified)
- 1.3: completed (verified)
- 1.4: completed (verified)
- 1.5: completed (verified)
- 2.1: completed (verified)
- 2.2: completed (verified)
- 2.3: completed (verified)
- 2.4: completed (verified)
- 2.5: completed (verified)
- 2.6: completed (verified)
- 3.1: completed (verified)
- 3.2: completed (verified)
- 3.3: completed (verified)
- 3.4: completed (verified)
- 3.5: completed (verified)
- 4.1: completed (verified)
- 4.2: completed (verified)
- 4.3: completed (verified)
- 4.4: completed (verified)

## Next Action
Select a ready task: 5.1, 5.5, 8.1.

## Source References
- requirements.md
- design.md
- tasks.md

## Payload Estimate
- Payload estimated tokens: 02043

## Selected Context
- # Requirements: Bounded review rounds and e2e acceptance regression tests
- ## Introduction
- This feature revises the SDD workflow in three linked parts.
- **Part A: Spec review rounds.** Independent reviewers review each requirements, design, and tasks revision. The author and the reviewers must reach consensus within 5 rounds. After round 5, the human makes the final decision.
- **Part B: Code review rounds.** One time for each feature, an independent reviewer reviews the complete feature change. The author fixes critical and important findings within 5 rounds. After round 5, the human decides, and the human can ask a third model for advice.
- **Part C: E2E acceptance regression tests.** Per-task TDD stays. In addition, each acceptance criterion maps to an e2e regression test or to a written not-applicable reason. The server runs the regression command before the feature can complete. A CI pipeline can run the same command.
- ### Users
- Engineers who run the SDD phase Skills on Claude Code, Codex, OMP, Antigravity, T3 Code, or Orca.
- Maintainers who set the project policy in `.spec/sdd-config.json` and the model routes in `~/.config/sdd-mcp/model-roles.yaml`.
- The human approver, who keeps the final decision.
- ### Terms
- | Term | Meaning |
- |---|---|
- | Author | The parent agent session that writes a phase artifact or the feature code. |
- | Reviewer | A read-only agent run, separate from the author session, that reviews the author's work. |
- | Model identifier | The model name after normalization: the text after the last `/`, without a trailing `:<effort>` part, in lower case. `openai-codex/gpt-6.3-astra:max` becomes `gpt-6.3-astra`. |
- | Independent reviewer | A reviewer with a known model identifier that differs from each author model identifier of the cycle (FR-1). |
- | Subject | The exact thing under review: a phase revision with its artifact SHA-256, or a feature change with its change identity. |
- | Change identity | A deterministic value for the content of the project files (FR-8). |
- | Cycle | The review rounds for one phase, or for the code review of one feature. |
- | Active reviewers | The independent reviewers that take part in a cycle. Only a human choice in FR-6 changes this set after round 1. |
- | Round | One dispatch of reviewers on one subject. FR-7 defines which active reviewers run. |
- | Blocking finding | Spec review: a finding with the class `blocking`. Code review: a finding with the severity `critical` or `important`. |
- | Open finding | A blocking finding with no `resolved` or `withdrawn` answer from its reviewer and with no human decision. |
- | Required fix | A finding with the human decision `must-change` or `must-fix`, or a change that the human directed in a code review (FR-10), for which the author has not stored a fix in a new subject. |
- | Closing decision | A human decision that needs no fix: `overruled` for a spec finding, and `accept-risk` or `false-positive` for a code finding. |
- | Suggestion | A spec review finding that does not block. |
- | Consensus | The state that FR-4 defines. |
- | Acceptance criterion ID | `<requirement ID>.<item number>`, for example `FR-3.2`. |
- | E2E regression test | A test that drives the system through a public entry point (CLI command, network API, UI, MCP tool, or exported library API) and asserts the observable result of one or more acceptance criteria. |
- | Gated feature | A feature that a runtime version with this feature initialized. Parts A, B, and C apply only to a gated feature. |
- ### Cycle states
- | State | Meaning | Next step |
- |---|---|---|
- | `not-started` | No round is stored. | Round 1, or the human reviews when no reviewer loop applies. |
- | `in-review` | Consensus is not reached, a round remains, and no human choice is pending. The last round is complete, or it is `incomplete` and the choice (a), (b), or (c) of FR-6 is stored. | The author responds, and then the next round starts. |
- | `awaiting-choice` | The last round is `incomplete`, because a reviewer was unavailable, and the human has not selected a choice. | The human selects a choice (FR-6). No round starts before that. |
- | `consensus` | FR-4 is satisfied for the current subject. | Approval question, delegated approval, or a satisfied code review gate. |
- | `escalated` | The human must decide: no round remains, or the human stopped the rounds. Open findings can exist, but they are not necessary for this state. | The human decides (FR-6 for a spec phase, FR-10 for a code review). |
- | `human-decided` | The human decision is stored. | No reviewer round starts, unless the human explicitly starts a new cycle. |
- ### Scope
- The reviewer independence rule and reviewer selection for all supported hosts.
- Spec review rounds for requirements, design, and tasks, with a durable round record, a 5-round limit, and human escalation.
- A code review gate that runs one time for each feature, with the same round rules, a human decision after round 5, and an optional third-model advisory review.
- Acceptance criterion IDs, an acceptance regression map in the tasks artifact, a project regression command, and a regression gate before completion.
- An advisory CI report.
- Updates to Skills, agents, reference files, rendered host files, and docs.
- ### Out of Scope
- Removal of the human approval question. Auto-approval still needs the committed `delegated-reviewer` project policy.
- A round limit other than 5, and a setting that changes the limit.
- A third model that changes a finding state or decides without the human.
- A code review loop after each task.
- A review gate for `simple-task` work. A change to the single-pass `sdd-review` run.
- Automatic edits of CI configuration files outside an approved task.
- A regression command that runs longer than 600 s inside the runtime. A longer suite runs in CI, and the project gives the gate a shorter command.
- Proof of who produced a verdict. The runtime checks the binding of a verdict to a subject, not the identity of its writer. This limit exists today.
- New rules for features that exist before the upgrade. They keep the behavior of version 7.1.0, including its single consensus review.
- Revision of a phase after its approval. The runtime rejects it today, and this feature does not change that.
- ### Assumptions and Dependencies
- `approvalConsensus` and the delegated-reviewer sidecar rules of version 7.1.0 stay in force. Part A builds on them for T3 Code and Orca.
- Verified execution evidence (server-run commands, allowlist, redaction, timeouts) stays in force. The regression gate and the review fixes build on it.
- A host waits at most about 660 s for one tool result (the Codex registration value). The 600 s limit of the regression command follows from this.
- Codex and Antigravity read the same Skill files, so their rendered Skill files stay byte-identical.
- ## Summary
- {
- }]