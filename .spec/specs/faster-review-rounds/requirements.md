# Requirements: Faster review rounds and an e2e check at task completion

## Introduction

This feature changes three parts of the gated workflow of version 7.2.1.

- **Part A: Fallback reviewer.** The user names one fallback reviewer one time in the user config. The workflow replaces an unavailable reviewer with it in the same round, with no question to the human. Each reviewer run gets a time limit.
- **Part B: Fix-only later rounds.** Each reviewer reads the complete subject one time. After that, it checks the fixes and the changed parts. A late finding blocks only when it passes the late-finding rule. Every other late finding goes to a follow-up list for the human.
- **Part C: E2E check at task completion.** A task that owns e2e cases completes only when its e2e test files exist and passed.

### Problem and evidence

These values come from the reviews of the feature `review-rounds-e2e-acceptance` on 2026-12-28 and 2026-12-29.

| Observation | Value |
|---|---|
| Total review time | about 503 minutes |
| Time blocked because a reviewer had no quota | about 268 minutes |
| Blocking findings of one reviewer in design rounds 1 to 5 | 12, 10, 12, 8, 5 (no consensus) |
| First-round reviews that returned exactly the limit of 12 blocking findings | 5 of 6 |
| Longest completed reviewer run (upper bound) | about 16 minutes for a spec, about 26 minutes for code |
| A reviewer run with no quota that gave no error | about 25 minutes until a person stopped it |
| Owner tasks with a completion command that did not run their e2e file | 5 of 7 checked tasks |

### Terms

The terms and the cycle states of `review-rounds-e2e-acceptance` apply. These terms are new or more exact.

| Term | Meaning |
|---|---|
| Unavailable reviewer | An active reviewer that cannot give a valid verdict for the round. FR-3, criterion 1 lists the reasons. |
| Reviewer line | A reviewer together with the reviewers that it replaced, directly or through an earlier replacement. |
| Fallback reviewer | The one reviewer that the user config names as the replacement for an unavailable reviewer. |
| Usable fallback | A fallback reviewer with a known model identifier that differs from each author identifier of the cycle and from the identifier of each active reviewer that stays in the round, and that the cycle did not use before. |
| Full review | A review of the complete subject. A reviewer line owes a full review until one of its valid verdicts has `complete: true`. It also owes a full review for a round in which the runtime cannot compare the subject with the subject of its last valid verdict. |
| Fix review | A review of a reviewer line that does not owe a full review. |
| Changed part | A section (spec) or a path (code) that the runtime proves as changed since the last valid verdict of the reviewer line. |
| Late finding | A new blocking finding of a fix review that is not in scope as FR-6 defines. |
| Same place | The same section for a spec. The same path, with lines at most 20 apart, for code. |
| Unusual event | A failure, a crash, a race, or a user error that the finding needs and that normal use does not produce. An action that an attacker can select is not an unusual event. |
| Follow-up | A late finding that does not block (FR-7). |
| Owner task | The task that an e2e case of the acceptance regression map names in `Owner task`. |
| Covering run | A passing run that FR-9 accepts for a mapped test file. |

### Users

- Engineers who run the SDD phase Skills on a supported host. The fallback reviewer needs an active T3 Code or Orca route. The time limit, Part B, and Part C apply on every host.
- The human approver, who keeps every approval and every final decision.

### Out of Scope

- A round limit other than 5, and a change to the human approval question.
- More than one fallback reviewer for one orchestrator, and a fallback on a host with no active T3 Code or Orca route. That host has only one reviewer agent.
- A wait for the reset of a quota, and a check of the remaining quota before a run.
- A change of the configured model or effort of a reviewer.
- A proof that a reproduction is true or that a count of unusual events is correct. The runtime checks the form. The author can dispute the finding, and the human can decide.
- New rules for features that are not gated.

### Assumptions and Dependencies

- T3 Code and Orca can start a read-only run on another provider, and T3 Code can cancel a run.
- The MCP runtime cannot start or stop a reviewer run. The parent session does this and reports the result.
- The human confirmed `evidence.regressionCommand` (a rule of version 7.2.1). FR-9 trusts this command and no other command.
- The owner approved the source of the late-finding rule on 2026-12-28 for code reviews in another project. This feature adapts it to spec reviews.

### Success Measures

1. With a usable fallback, one unavailable reviewer in a cycle causes zero questions to the human.
2. Zero late findings that fail the late-finding rule start another round.
3. Zero owner tasks with the check of FR-9 complete without a covering run for each mapped test file, except a case that the human deferred (FR-9, criterion 9).

### Open Questions for Design

- How each host wakes the parent session at the deadline of a run. T3 Code tells an agent not to poll a delegated run.
- The form of the call that reports one unavailable reviewer before the other runs end.
- The form of the call that records a covering run and of the call that defers an e2e case.
- The clock input that lets an e2e test pass a deadline without a real wait.

## Functional Requirements

### FR-1: Fallback reviewer in the user config
**Objective:** Let the user approve one replacement in advance, so that the workflow never selects a model by itself.
**EARS Specification:** WHERE `model-roles.yaml` has a `reviewRounds.fallback` entry for the active orchestrator, `setup-global` SHALL validate the entry and SHALL render it into each Skill that runs review rounds.
**Acceptance Criteria:**
1. `reviewRounds.fallback` has an optional `t3Code` entry and an optional `orca` entry, and one of them is necessary. Each entry has the fields and the validation rules of a `codeReview.escalation` entry of the same orchestrator.
2. An invalid entry makes `setup-global` and `setup-global --check-model-roles` exit with a code other than 0. The message names the field and does not contain its value.
3. A fallback name that is equal to the name of an `approvalConsensus` reviewer of the same orchestrator is invalid.
4. The two commands print one warning for each `planner`, `architect`, `implementer`, or `reviewer` route and each `approvalConsensus` reviewer of the same orchestrator with the model identifier of the fallback. The warning states that the fallback cannot run while this model is an author or stays an active reviewer. The exit code stays 0.
5. The rendered `sdd-requirements`, `sdd-design`, `sdd-tasks`, and `sdd-implement` Skills contain the fallback entry. With no entry, their rendered text contains no fallback note.

### FR-2: Fallback of a cycle
**Objective:** Bind the fallback at the start of a cycle, so that a later step cannot select another model.
**EARS Specification:** WHEN round 1 of a cycle opens with a fallback reviewer, the runtime SHALL store the name, the provider, and the model of the fallback in the cycle, and SHALL permit an automatic replacement only by this stored fallback.
**Acceptance Criteria:**
1. An `open` call for a later round that names a fallback is rejected with `InvalidParams`, and the stored state does not change.
2. A fallback that is not usable at round 1 does not stop the round. The result and the execution report show it as `not usable` with the reason.
3. The runtime checks again that the fallback is usable at the time of the replacement.
4. When no configured reviewer is independent and the fallback is usable, the fallback is the only reviewer of round 1. The cycle then has no further fallback.
5. In every other case, the fallback does not run before a reviewer is unavailable.

### FR-3: Replacement in the same round
**Objective:** Continue a round without a human choice when one reviewer cannot give a verdict.
**EARS Specification:** WHEN an active reviewer is unavailable for a round and the cycle has a usable fallback, the workflow SHALL run the fallback in its place in the same round and on the same subject, and SHALL ask the human no question about this reviewer.
**Acceptance Criteria:**
1. These reasons make a dispatched reviewer unavailable: the provider refuses or stops the run (for example no quota or no sign-in), the run fails or is cancelled, the time limit of FR-4, a malformed or missing verdict, and a verdict for another subject. An active reviewer that is no longer independent when a round opens is also unavailable, and the round does not dispatch it.
2. The round number and the subject stay the same. Each valid verdict that the round already has stays valid. The rule applies in each round, also in round 5.
3. The runtime accepts the report of an unavailable reviewer while other runs of the round are active, and returns the finished handoff of the fallback in the same result. The workflow starts the fallback without waiting for the other runs. For a reviewer that is no longer independent, the result of `open` contains the handoff of the fallback.
4. The fallback becomes the owner of each open finding of the reviewer that it replaces, and its verdict answers each of them.
5. The replacement is permanent for the cycle. The replaced reviewer does not run again in the cycle. A new cycle starts again with the configured reviewers.
6. A cycle uses its fallback at most one time. When the fallback itself is unavailable, or when a second reviewer is unavailable, the round ends as `incomplete` after its other runs end. The state is then `awaiting-choice`, and the human has the choices of version 7.2.1.
7. When the first run of the fallback fails, the replacement stays in the record, and the fallback is the unavailable reviewer of the human choice. As in version 7.2.1, a reviewer that the human names needs a name that is new in the cycle, so the replaced reviewer cannot return.
8. The workflow never starts an unavailable reviewer again by itself. This also applies to a malformed verdict, so a malformed verdict uses the fallback of the cycle.
9. The round record stores the replaced reviewer, the fallback, the reason, the round, and a timestamp. The approval summary and the execution report show each replacement.
10. A delegated approval still needs each active reviewer in the explicit `approval.reviewers` list. When the fallback is active and not in this list, the runtime rejects the delegated approval and the Skill asks the human.

### FR-4: Time limit for a reviewer run
**Objective:** End a reviewer run that hangs, for example a run with no quota that gives no error.
**EARS Specification:** IF a reviewer run has no final message at its deadline THEN the workflow SHALL stop the run where the host permits it and SHALL report the reviewer as unavailable with the reason `time-limit`.
**Acceptance Criteria:**
1. The default limit is 30 minutes for a spec review and 45 minutes for a code review. `reviewRounds.timeLimitMinutes.spec` and `reviewRounds.timeLimitMinutes.code` change it. Each value is an integer from 10 to 180. Another value is a config error as in FR-1, criterion 2.
2. The result of `open`, and the result that returns the handoff of a fallback, contain the deadline of each new run. The round record stores the start time and the deadline.
3. The runtime rejects the reason `time-limit` before the stored deadline with `ReviewDeadlineNotReached`, and the stored state does not change.
4. A valid verdict that arrives after the deadline is accepted while the reviewer is not recorded as unavailable.
5. A verdict of a reviewer that is already replaced is rejected, and the stored state does not change.
6. A run that fails before the deadline is reported immediately. The workflow does not wait for the deadline.
7. On a host that cannot wake the parent session at the deadline, the workflow checks the deadline at its next event. `docs/WORKFLOW.md` states for each host which of the two behaviors applies.

### FR-5: Full review
**Objective:** Get all blocking findings at the start, because later reviews are limited to the fixes.
**EARS Specification:** WHILE a reviewer line owes a full review, the handoff SHALL ask for a review of the complete subject, and the runtime SHALL accept a verdict only WHEN it states with the field `complete` whether the review is complete.
**Acceptance Criteria:**
1. The verdict of a full review has at most 30 blocking findings, 12 other findings, and 24,576 characters. The verdict of a fix review keeps the limits of version 7.2.1: 12, 12, and 8,192. A verdict above its limits is malformed and is not truncated.
2. `complete` is `true` when the reviewer read the complete subject and left out no blocking finding. In every other case it is `false`.
3. After a verdict with `complete: false`, the reviewer line owes a full review in the next round, also when the subject did not change. The late-finding rule does not apply to that review.
4. An `approve` verdict of a full review with `complete: false` is valid but is no approval. The runtime counts it as a `reject`, and the summary shows `review not complete`. No consensus is therefore possible before each active reviewer line gave a verdict with `complete: true`.
5. When round 5 is complete and a reviewer line still owes a full review because of `complete: false`, the state is `escalated`, and the escalation shows `review not complete` for this reviewer. When round 5 is `incomplete`, the state `awaiting-choice` of FR-3, criterion 6 comes first, and this rule applies after the human choice.
6. The verdict of a full review without `complete` is malformed. In a fix review, the field is not necessary and has no effect.
7. Each handoff states the limits that apply to its verdict and whether it asks for a full review or a fix review.
8. When the runtime cannot compare a changed subject with the earlier one, the handoff asks each dispatched reviewer for a full review, also a reviewer with no open finding.

### FR-6: Fix review
**Objective:** Keep a later round on the fixes, so that it is short and the cycle converges.
**EARS Specification:** WHEN a reviewer runs for a fix review, the handoff SHALL limit the review to the open findings of the reviewer and the changed parts, and the runtime SHALL classify each new blocking finding as in scope or late.
**Acceptance Criteria:**
1. The runtime uses the first of these rules that applies. (a) The location of the finding is in a changed part: in scope. (b) The field `caused_by` names a changed part: in scope. (c) Every other new blocking finding is late.
2. A `caused_by` value that does not name a changed part is ignored. It does not make the verdict malformed.
3. The summary marks each finding that is in scope only because of `caused_by`.
4. A replacement continues the reviewer line, so it gives a fix review when the line does not owe a full review. This rule applies to the fallback and to a reviewer that the human names.
5. The handoff names the changed parts and the open findings, and states the late-finding rule. It tells a reviewer that already read the subject not to read it completely again. It permits a replacement to read the complete subject for context.
6. The field `late_reason` of version 7.2.1 has no effect in a cycle with these rules.

### FR-7: Late-finding rule
**Objective:** Let a late finding block only when the evidence is strong.
**EARS Specification:** The runtime SHALL let a late finding block only WHEN it is reproduced with at most one unusual event or WHEN another reviewer line confirms it, and SHALL store every other late finding as a follow-up.
**Acceptance Criteria:**
1. A late code finding is reproduced when it has a non-blank `reproduction`, is not `unconfirmed`, and has `unusual_events` with the value 0 or 1.
2. A late spec finding is reproduced when it has `unusual_events` with the value 0 or 1, and one or both of these fields are valid. (a) `scenario` has the three non-blank texts `start`, `action`, and `wrong_result` of at most 500 characters each. (b) `conflicts_with` names an existing section other than the section of the finding: `<section ID>` for the subject, or `<phase>:<section ID>` for the approved artifact of an earlier phase.
3. Another reviewer line confirms a follow-up only when its later verdict names the ID of the follow-up in the field `confirms`. The same place alone never confirms a finding.
4. When two reviewer lines report late findings at the same place in the same round and both become follow-ups, the runtime marks them as a `possible match`. The summary shows the mark to the human. When another round starts, the handoff of each of the two lines names the follow-up of the other line and asks for a decision about the same defect.
5. The round record that a handoff cites contains each follow-up of the other reviewer lines that the human did not accept. The handoff tells the reviewer to use `confirms` only for the same defect. A verdict with one or more `confirms` values is a `reject`. A value that is not one of these follow-ups makes the verdict malformed.
6. A confirmed follow-up becomes an open finding. Its owner is the active reviewer of the line that raised it. When this line has no active reviewer, the owner is the reviewer that confirmed it. The record keeps the original reviewer.
7. A missing or invalid evidence field does not count as evidence, does not make the verdict malformed, and does not prevent a confirmation. The finding is still reproduced when its other fields satisfy criterion 1 or criterion 2. For example, a valid `conflicts_with` is sufficient with a missing `scenario`.
8. The runtime applies this rule one time for each round, after the last verdict of the round. The result does not depend on the order in which the verdicts arrive.
9. When a `reject` verdict of a fix review has zero `maintained` answers and zero `confirms` values, and each of its new blocking findings becomes a follow-up, the runtime counts it as an approval of the subject. The stored verdict text does not change, and the summary shows `reject, follow-ups only`.

### FR-8: Follow-up list
**Objective:** Make sure that a finding that does not block is never lost and that the human sees it before the phase or the feature ends.
**EARS Specification:** The runtime SHALL keep each follow-up in the durable round record, and WHILE a spec phase or the code review has a follow-up of any of its cycles that the human did not accept, the runtime SHALL NOT let a delegated approval or a code review consensus end the phase or the feature.
**Acceptance Criteria:**
1. A follow-up has an ID of the cycle, the reviewer, the class or severity, the location, the statement, the round, and the reason: `not-reproduced` or `unusual-events`.
2. A follow-up needs no author response, starts no round, and does not prevent consensus.
3. The action `summary` returns every follow-up of all cycles of the phase or of the code review. Status reports the count of follow-ups and the count of accepted follow-ups.
4. In a spec phase with one or more follow-ups that are not accepted, the runtime rejects a delegated approval. The Skill shows each follow-up before the approval question. The human approval of the phase accepts them.
5. In a code review with one or more follow-ups that are not accepted, consensus does not satisfy the code review gate. The Skill shows each follow-up and asks one question. The human accepts them, or names each one that must be fixed. The runtime stores the answer. An accepted follow-up stays accepted after a change of the content.
6. After an escalation of a code review, the Skill shows each follow-up that is not accepted before the human confirms the gate. The confirmation accepts them.
7. The human can also direct the change of a follow-up in a spec phase. In both review types, a directed follow-up is a required fix, and the rules of version 7.2.1 for a new subject after consensus apply.
8. A follow-up stays in the record after the approval, after a new cycle, and after a restart.

### FR-9: E2E check at task completion
**Objective:** Make sure that each e2e regression test exists and passes when its owner task completes, not only after the last task.
**EARS Specification:** WHEN the completion of an owner task is recorded, the runtime SHALL accept it only if each mapped test file of the task exists and has a covering run, except for a deferred case, and in verified evidence mode the server SHALL execute each covering run.
**Acceptance Criteria:**
1. A run is a covering run when its exit code is 0 and its argv has one of two forms. (a) The argv is equal to `evidence.regressionCommand`: the run covers each mapped test file of the task. (b) The argv is `evidence.regressionCommand`, then an optional `--`, then one or more paths of mapped test files of the task, and nothing else: the run covers the named files. Form (b) permits only a path that starts with a letter, a digit, `.`, or `_`. For another path, for example `--help`, only form (a) applies.
2. No other command covers a file. For example, `node --version <mapped test file>` exits with 0 and covers no file.
3. The completion run itself can be a covering run. More than one run can cover the files together.
4. A run covers only a file that exists when the run starts. The runtime stores the SHA-256 of each covered file at the start of the run, and the file must have the same SHA-256 at the completion. A covering run that is not the completion run also needs the same content of the working tree at the completion. When the tree cannot be compared, the run must instead be later than the start of the task and, when the task has a GREEN record, later than this record.
5. A missing file gives `E2ETestMissing` with each path. A link to a place outside the project counts as missing. A file with no covering run gives `E2ERunMissing` with each path and the regression command. In both cases the task state does not change.
6. A configured `evidence.verifyCommand` stays the only completion command. The covering run is then a separate record.
7. A covering run uses the time limit `evidence.regressionTimeoutMs`.
8. In self-reported mode, the runtime accepts caller evidence with the exit code 0 as a covering run when its command text is equal to an argv of criterion 1 that is joined with single spaces. It stores the evidence with `source: "caller"`. Criterion 4 applies at the time of the record.
9. When a mapped case cannot pass in its owner task, the human can defer the case with a reason of 1 to 500 characters. The runtime stores the decision, and only the regression gate then checks the case. A mapped test file needs a covering run only when one or more cases of the task in this file are not deferred. Status and the execution report show each deferred case. The workflow defers a case only after a clear human answer in the current turn.
10. The check applies to an owner task with `TDD: required` and with `TDD: not-applicable`. A task with no e2e case completes as in version 7.2.1. The regression gate after the last task does not change.

### FR-10: Owner task of an e2e case
**Objective:** Plan each e2e case in a task where it can pass, so that FR-9 never blocks a correct plan.
**EARS Specification:** WHEN the tasks Skill writes the acceptance regression map, it SHALL assign each e2e case to the first task after which the case can pass.
**Acceptance Criteria:**
1. The `sdd-tasks` reference states this rule and states that the owner task completes only with a passing e2e run.
2. The reviewer handoff of the type `tasks` asks the reviewer to report each case that needs work of a task that is not the owner task and not a dependency of it.

### FR-11: Skills, setup, reports, and documentation
**Objective:** Make the new rules available on every host with no manual backend step.
**EARS Specification:** The canonical Skills, the review rules, and the docs SHALL describe the fallback, the time limit, the late-finding rule, the follow-up list, and the e2e check, and `setup-global` SHALL render them for every supported host.
**Acceptance Criteria:**
1. `review-rounds.md` tells the parent when to start the fallback, how to report a time limit, and how to show the follow-ups. It no longer sends an unavailable reviewer to the human when a usable fallback exists.
2. `sdd-model-setup` offers the fallback reviewer and the two time limits, and its reference has one YAML example with them.
3. `sdd-implement` tells the parent to record the covering run before or with the completion of an owner task.
4. Each execution report lists each replacement with its reason, the count of follow-ups, the covering run of each completed owner task, and each deferred case.
5. `docs/WORKFLOW.md`, `docs/MODEL-ROUTING.md`, `docs/QUICK-GUIDE.md`, `README.md`, and `AGENTS.md` describe the new behavior, and the documentation consistency tests pass.

## Non-functional Requirements

### NFR-1: Compatibility
**Objective:** Protect features, configs, and installs that exist before the upgrade.
**EARS Specification:** The runtime SHALL keep the behavior of version 7.2.1 for every feature that is not gated, for every cycle whose round 1 an earlier version opened, and for the tasks of every feature whose tasks approval an earlier version stored.
**Acceptance Criteria:**
1. Each valid `model-roles.yaml` and `.spec/sdd-config.json` of version 7.2.1 loads with no new error and no new warning.
2. A config with no `reviewRounds.fallback` disables only the automatic replacement: an unavailable reviewer sets the state `awaiting-choice` with the choices of version 7.2.1. The default time limits, FR-5 to FR-8, and FR-9 still apply to the cycles and the features of criteria 3 and 4.
3. FR-2 to FR-8 apply to each cycle whose round 1 opens with the new version. A cycle that an earlier version opened keeps all rules of version 7.2.1 until it ends, for example its verdict limits and `late_reason`.
4. FR-9 applies to each feature whose tasks approval the new version stores. Every other gated feature keeps the completion rule of version 7.2.1 and loads with no migration step.
5. For a feature that is not gated, the status output, the approvals, and the completion of tasks are the same before and after the change.
6. Version 7.2.1 stops with an error on a feature that contains the new state. It does not change or remove the new state. The release notes state this.

### NFR-2: Integrity and limits
**Objective:** Keep the durable state correct and the reviewer cost bounded.
**EARS Specification:** The runtime SHALL validate each new field against a strict schema before it stores the field, and a cycle SHALL contain at most 5 rounds, at most 4 active reviewers, and at most 1 additional fallback run.
**Acceptance Criteria:**
1. A record with an unknown key, a wrong type, or a value above its limit is rejected, except the fields that FR-6, criterion 2 and FR-7, criterion 7 name. The stored state does not change.
2. Each new text field passes the secret redaction of the round record. A credential in the name, the provider, or the model of a fallback is rejected.
3. A test with 4 stub reviewers that always reject, where one of them is unavailable one time, and one fallback stores exactly 21 reviewer runs in 5 rounds.
4. After a process restart during an open round, status shows the same round, deadlines, replacements, and follow-ups as before.
5. `docs/WORKFLOW.md` states the limit of the checks. The runtime cannot prove that a reviewer had no quota, that a reproduction is true, that a `caused_by` value is the real cause, that a `confirms` value names the same defect, that a named fallback comes from the user config, or that the regression command runs each mapped test. An added path in a covering run does not always make the run smaller, because this depends on the test runner.

### NFR-3: Size of the guidance
**Objective:** Keep the loaded guidance small.
**EARS Specification:** The Skills, the agents, the rendered notes, and the reviewer handoffs SHALL stay in the size limits of version 7.2.1.
**Acceptance Criteria:**
1. `canonical-assets.test.ts` passes with its present limits.
2. Each rendered fallback note is at or below 1,280 bytes, and `setup-global` rejects a config that makes a longer note.
3. A handoff with 150 open findings, the maximum of one reviewer line in 5 rounds, stays at or below 8,192 characters.

### NFR-4: Verification of this feature
**Objective:** Prove the new behavior with the rules of the project.
**EARS Specification:** Before completion, the change set SHALL pass `npm run build`, `npm run validate`, and `npm run test:e2e`.
**Acceptance Criteria:**
1. The three commands exit with the code 0, and the count of ESLint warnings does not increase.
2. The e2e tests drive the compiled runtime through its MCP tools or its CLI. They use stub reviewers and call no model and no network service. No test waits for a real deadline.
3. One e2e test repeats the recorded case: a reviewer has no quota in round 4, the fallback gives its verdict in round 4, and the cycle never enters `awaiting-choice`.
4. E2E tests for FR-9 include a successful command that only names the file, a mapped path that looks like an option, a test file that is created or changed after a passing run, an unavailable tree with a fixed verify command and `TDD: not-applicable`, and a deferred case.
5. One e2e test for FR-5 changes the subject with no available comparison and shows that a reviewer with no open finding gets the handoff of a full review.
