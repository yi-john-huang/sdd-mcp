<!-- sdd-context schema=2 phase=implementation source=0734d85178a90114ad90d0d13d57f643b251b00cabf734cb0a2e34e84d633a62 payload=78e38fa2b42b10cf9a6affe35f2c1868b7727512111ea34d3cdcf8c31a42570b -->
# SDD Context: faster-review-rounds

## Workflow State
- Effective phase: implementation
- Phase status: approved
- Requirements: approved
- Design: approved
- Tasks: approved
- Test-case review: not required
- Acceptance criteria: FR-1.1-5, FR-2.1-5, FR-3.1-10, FR-4.1-7, FR-5.1-8, FR-6.1-6, FR-7.1-9, FR-8.1-8, FR-9.1-10, FR-10.1-2, FR-11.1-5, NFR-1.1-6, NFR-2.1-5, NFR-3.1-3, NFR-4.1-5
- Regression command: ["npm","run","test:e2e"]

## Implementation Progress
- Revision: 93
- Completed: 23/23
- Active: 0
- Blocked: 0
- 1.1: completed (verified)
- 1.2: completed (verified)
- 1.3: completed (verified)
- 1.4: completed (verified)
- 2.1: completed (verified)
- 2.2: completed (verified)
- 3.1: completed (verified)
- 3.2: completed (verified)
- 3.3: completed (verified)
- 3.4: completed (verified)
- 3.5: completed (verified)
- 3.6: completed (verified)
- 4.1: completed (verified)
- 4.2: completed (verified)
- 4.3: completed (verified)
- 4.4: completed (verified)
- 4.5: completed (verified)
- 5.1: completed (verified)
- 5.2: completed (verified)
- 5.3: completed (verified)

## Next Action
Every task is complete. Settle the gate that sdd-status names.

## Source References
- requirements.md
- design.md
- tasks.md

## Payload Estimate
- Payload estimated tokens: 02043

## Selected Context
- # Requirements: Faster review rounds and an e2e check at task completion
- ## Introduction
- This feature changes three parts of the gated workflow of version 7.2.1.
- **Part A: Fallback reviewer.** The user names one fallback reviewer one time in the user config. The workflow replaces an unavailable reviewer with it in the same round, with no question to the human. Each reviewer run gets a time limit.
- **Part B: Fix-only later rounds.** Each reviewer reads the complete subject one time. After that, it checks the fixes and the changed parts. A late finding blocks only when it passes the late-finding rule. Every other late finding goes to a follow-up list for the human.
- **Part C: E2E check at task completion.** A task that owns e2e cases completes only when its e2e test files exist and passed.
- ### Problem and evidence
- These values come from the reviews of the feature `review-rounds-e2e-acceptance` on 2026-12-28 and 2026-12-29.
- | Observation | Value |
- |---|---|
- | Total review time | about 503 minutes |
- | Time blocked because a reviewer had no quota | about 268 minutes |
- | Blocking findings of one reviewer in design rounds 1 to 5 | 12, 10, 12, 8, 5 (no consensus) |
- | First-round reviews that returned exactly the limit of 12 blocking findings | 5 of 6 |
- | Longest completed reviewer run (upper bound) | about 16 minutes for a spec, about 26 minutes for code |
- | A reviewer run with no quota that gave no error | about 25 minutes until a person stopped it |
- | Owner tasks with a completion command that did not run their e2e file | 5 of 7 checked tasks |
- ### Terms
- The terms and the cycle states of `review-rounds-e2e-acceptance` apply. These terms are new or more exact.
- | Term | Meaning |
- | Unavailable reviewer | An active reviewer that cannot give a valid verdict for the round. FR-3, criterion 1 lists the reasons. |
- | Reviewer line | A reviewer together with the reviewers that it replaced, directly or through an earlier replacement. |
- | Fallback reviewer | The one reviewer that the user config names as the replacement for an unavailable reviewer. |
- | Usable fallback | A fallback reviewer with a known model identifier that differs from each author identifier of the cycle and from the identifier of each active reviewer that stays in the round, and that the cycle did not use before. |
- | Full review | A review of the complete subject. A reviewer line owes a full review until one of its valid verdicts has `complete: true`. It also owes a full review for a round in which the runtime cannot compare the subject with the subject of its last valid verdict. |
- | Fix review | A review of a reviewer line that does not owe a full review. |
- | Changed part | A section (spec) or a path (code) that the runtime proves as changed since the last valid verdict of the reviewer line. |
- | Late finding | A new blocking finding of a fix review that is not in scope as FR-6 defines. |
- | Same place | The same section for a spec. The same path, with lines at most 20 apart, for code. |
- | Unusual event | A failure, a crash, a race, or a user error that the finding needs and that normal use does not produce. An action that an attacker can select is not an unusual event. |
- | Follow-up | A late finding that does not block (FR-7). |
- | Owner task | The task that an e2e case of the acceptance regression map names in `Owner task`. |
- | Covering run | A passing run that FR-9 accepts for a mapped test file. |
- ### Users
- Engineers who run the SDD phase Skills on a supported host. The fallback reviewer needs an active T3 Code or Orca route. The time limit, Part B, and Part C apply on every host.
- The human approver, who keeps every approval and every final decision.
- ### Out of Scope
- A round limit other than 5, and a change to the human approval question.
- More than one fallback reviewer for one orchestrator, and a fallback on a host with no active T3 Code or Orca route. That host has only one reviewer agent.
- A wait for the reset of a quota, and a check of the remaining quota before a run.
- A change of the configured model or effort of a reviewer.
- A proof that a reproduction is true or that a count of unusual events is correct. The runtime checks the form. The author can dispute the finding, and the human can decide.
- New rules for features that are not gated.
- ### Assumptions and Dependencies
- T3 Code and Orca can start a read-only run on another provider, and T3 Code can cancel a run.
- The MCP runtime cannot start or stop a reviewer run. The parent session does this and reports the result.
- The human confirmed `evidence.regressionCommand` (a rule of version 7.2.1). FR-9 trusts this command and no other command.
- The owner approved the source of the late-finding rule on 2026-12-28 for code reviews in another project. This feature adapts it to spec reviews.
- ### Success Measures
- With a usable fallback, one unavailable reviewer in a cycle causes zero questions to the human.
- Zero late findings that fail the late-finding rule start another round.
- Zero owner tasks with the check of FR-9 complete without a covering run for each mapped test file, except a case that the human deferred (FR-9, criterion 9).
- ### Open Questions for Design
- How each host wakes the parent session at the deadline of a run. T3 Code tells an agent not to poll a delegated run.
- The form of the call that reports one unavailable reviewer before the other runs end.
- The form of the call that records a covering run and of the call that defers an e2e case.
- The clock input that lets an e2e test pass a deadline without a real wait.
- ## Functional Requirements
- ### FR-1: Fallback reviewer in the user config
- **Objective:** Let the user approve one replacement in advance, so that the workflow never selects a model by itself.
- **EARS Specification:** WHERE `model-roles.yaml` has a `reviewRounds.fallback` entry for the active orchestrator, `setup-global` SHALL validate the entry and SHALL render it into each Skill that runs review rounds.
- **Acceptance Criteria:**
- `reviewRounds.fallback` has an optional `t3Code` entry and an optional `orca` entry, and one of them is necessary. Each entry has the fields and the validation rules of a `codeReview.escalation` entry of the same orchestrator.
- An invalid entry makes `setup-global` and `setup-global --check-model-roles` exit with a code other than 0. The message names the field and does not contain its value.
- A fallback name that is equal to the name of an `approvalConsensus` reviewer of the same orchestrator is invalid.
- ### FR-2: Fallback of a cycle
- ### FR-3: Replacement in the same round
- G4 --> G6