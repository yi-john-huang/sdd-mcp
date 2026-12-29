# Requirements: Bounded review rounds and e2e acceptance regression tests

## Introduction

This feature revises the SDD workflow in three linked parts.

- **Part A: Spec review rounds.** Independent reviewers review each requirements, design, and tasks revision. The author and the reviewers must reach consensus within 5 rounds. After round 5, the human makes the final decision.
- **Part B: Code review rounds.** One time for each feature, an independent reviewer reviews the complete feature change. The author fixes critical and important findings within 5 rounds. After round 5, the human decides, and the human can ask a third model for advice.
- **Part C: E2E acceptance regression tests.** Per-task TDD stays. In addition, each acceptance criterion maps to an e2e regression test or to a written not-applicable reason. The server runs the regression command before the feature can complete. A CI pipeline can run the same command.

### Users

- Engineers who run the SDD phase Skills on Claude Code, Codex, OMP, Antigravity, T3 Code, or Orca.
- Maintainers who set the project policy in `.spec/sdd-config.json` and the model routes in `~/.config/sdd-mcp/model-roles.yaml`.
- The human approver, who keeps the final decision.

### Terms

| Term | Meaning |
|---|---|
| Author | The parent agent session that writes a phase artifact or the feature code. |
| Reviewer | A read-only agent run, separate from the author session, that reviews the author's work. |
| Model identifier | The model name after normalization: the text after the last `/`, without a trailing `:<effort>` part, in lower case. `openai-codex/gpt-6.3-astra:max` becomes `gpt-6.3-astra`. |
| Independent reviewer | A reviewer with a known model identifier that differs from each author model identifier of the cycle (FR-1). |
| Subject | The exact thing under review: a phase revision with its artifact SHA-256, or a feature change with its change identity. |
| Change identity | A deterministic value for the content of the project files (FR-8). |
| Cycle | The review rounds for one phase, or for the code review of one feature. |
| Active reviewers | The independent reviewers that take part in a cycle. Only a human choice in FR-6 changes this set after round 1. |
| Round | One dispatch of reviewers on one subject. FR-7 defines which active reviewers run. |
| Blocking finding | Spec review: a finding with the class `blocking`. Code review: a finding with the severity `critical` or `important`. |
| Open finding | A blocking finding with no `resolved` or `withdrawn` answer from its reviewer and with no human decision. |
| Required fix | A finding with the human decision `must-change` or `must-fix`, or a change that the human directed in a code review (FR-10), for which the author has not stored a fix in a new subject. |
| Closing decision | A human decision that needs no fix: `overruled` for a spec finding, and `accept-risk` or `false-positive` for a code finding. |
| Suggestion | A spec review finding that does not block. |
| Consensus | The state that FR-4 defines. |
| Acceptance criterion ID | `<requirement ID>.<item number>`, for example `FR-3.2`. |
| E2E regression test | A test that drives the system through a public entry point (CLI command, network API, UI, MCP tool, or exported library API) and asserts the observable result of one or more acceptance criteria. |
| Gated feature | A feature that a runtime version with this feature initialized. Parts A, B, and C apply only to a gated feature. |

### Cycle states

| State | Meaning | Next step |
|---|---|---|
| `not-started` | No round is stored. | Round 1, or the human reviews when no reviewer loop applies. |
| `in-review` | Consensus is not reached, a round remains, and no human choice is pending. The last round is complete, or it is `incomplete` and the choice (a), (b), or (c) of FR-6 is stored. | The author responds, and then the next round starts. |
| `awaiting-choice` | The last round is `incomplete`, because a reviewer was unavailable, and the human has not selected a choice. | The human selects a choice (FR-6). No round starts before that. |
| `consensus` | FR-4 is satisfied for the current subject. | Approval question, delegated approval, or a satisfied code review gate. |
| `escalated` | The human must decide: no round remains, or the human stopped the rounds. Open findings can exist, but they are not necessary for this state. | The human decides (FR-6 for a spec phase, FR-10 for a code review). |
| `human-decided` | The human decision is stored. | No reviewer round starts, unless the human explicitly starts a new cycle. |

### Scope

1. The reviewer independence rule and reviewer selection for all supported hosts.
2. Spec review rounds for requirements, design, and tasks, with a durable round record, a 5-round limit, and human escalation.
3. A code review gate that runs one time for each feature, with the same round rules, a human decision after round 5, and an optional third-model advisory review.
4. Acceptance criterion IDs, an acceptance regression map in the tasks artifact, a project regression command, and a regression gate before completion.
5. An advisory CI report.
6. Updates to Skills, agents, reference files, rendered host files, and docs.

### Out of Scope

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

### Assumptions and Dependencies

- `approvalConsensus` and the delegated-reviewer sidecar rules of version 7.1.0 stay in force. Part A builds on them for T3 Code and Orca.
- Verified execution evidence (server-run commands, allowlist, redaction, timeouts) stays in force. The regression gate and the review fixes build on it.
- A host waits at most about 660 s for one tool result (the Codex registration value). The 600 s limit of the regression command follows from this.
- Codex and Antigravity read the same Skill files, so their rendered Skill files stay byte-identical.
- On Claude Code and OMP, the host runs `sdd-review` on the model of the `reviewer` role. The author of a fix is therefore the `sdd-implement` session, and the code review rounds run from that Skill.
- The present limits on Skill size stay in force (NFR-2).
- The requester decided on 2026-12-28: one feature for the three parts; only blocking findings start a new round; the code review gate runs one time for each feature; a different model on any host counts as another model.
- The requester did not select "no regression" as a success measure. This document keeps backward compatibility as a constraint (NFR-1), because the package is published and has existing users.

### Success Measures

1. **Loops always end.** 100% of cycles end at consensus or at a human decision no later than round 5. The round number is the same before and after a session restart. Automated tests prove both.
2. **Fewer manual rounds.** When consensus occurs within 5 rounds and each reviewer is available, the workflow asks the human zero questions about reviewer findings in that phase. Only the approval question remains.
3. **Full criterion coverage.** 100% of the acceptance criteria of a gated feature map to an e2e regression test or to a not-applicable reason. A gated feature cannot complete while its regression command fails.

### Open Questions for Design

- Where the runtime stores round records (inside `spec.json` or in files next to it).
- How each host reports the author's session model.
- How the runtime computes the change identity and stores the starting point of the feature change.
- How the runtime records evidence for a review fix without a change to completed task records.
- Where the user config names the escalation reviewer (the third model).
- The exact format of the acceptance regression map in the tasks artifact.

## Functional Requirements

### FR-1: Independent reviewer selection
**Objective:** Make sure that a model different from the author's model does each review, and that an agent never reviews its own work.
**EARS Specification:** WHEN a spec review or a code review of a gated feature starts, the workflow SHALL select only independent reviewers, and IF no independent reviewer is available THEN the workflow SHALL give the review to the human with one notice line and SHALL NOT review its own work.
**Acceptance Criteria:**
1. When a T3 Code or Orca route is active and configured, the spec review candidates are the `approvalConsensus` reviewers of that orchestrator for the phase, and the code review candidate is the `reviewer` role route of that orchestrator.
2. When no orchestrator route applies, the only candidate is the installed `reviewer` SDD agent of the host.
3. The workflow compares normalized model identifiers. The author's identifier is the model that the host or the orchestrator reports for the author session.
4. When nothing reports the author's model, the workflow uses the model configured for the running phase Skill or for `sdd-implement` on Claude Code and OMP, because these hosts enforce it. On every other host, the workflow asks the human one time for each session to name the author's model. With no answer, no reviewer is independent.
5. Each round record stores the author's identifier. A reviewer must differ from every author identifier stored in the cycle. An active reviewer that is no longer independent counts as unavailable (FR-6).
6. A candidate with an unknown model, for example an Orca route with no `model`, is not independent. On Antigravity with no active orchestrator route, the reviewer agent inherits the session model and is not independent.
7. A candidate that is not independent is not dispatched. The execution report lists it as `not independent` with its name and model.
8. A review that the author session runs inline is not an independent review and satisfies no gate.
9. With zero independent reviewers, the Skill output contains exactly one notice line that states the reason, and no reviewer run starts.
10. `setup-global` and `setup-global --check-model-roles` print one warning for each of these pairs with equal model identifiers. For each of Claude Code, Codex, and OMP: `planner`, `architect`, and `implementer` against `reviewer`. For each of T3 Code and Orca: `planner` and `architect` against each `approvalConsensus` reviewer, and `implementer` against `reviewer`. A pair gives a warning only when the user config sets one or both models. The exit code stays 0.

### FR-2: Spec review round
**Objective:** Review each submitted phase revision with independent reviewers before the approval question.
**EARS Specification:** WHEN a requirements, design, or tasks revision of a gated feature passes validation, the spec review loop is on, and the cycle state is `not-started` or `in-review`, the workflow SHALL dispatch the reviewers of the round in parallel and read-only on the exact phase, revision, and artifact SHA-256, and SHALL accept only a verdict that names that exact subject.
**Acceptance Criteria:**
1. On T3 Code and Orca, the loop is on for a phase when `approvalConsensus.enabled` is true, `phases` contains the phase, and one or more candidates are independent.
2. On the official harness with an independent reviewer agent, the workflow asks one question one time for each session: may independent reviewer agents run? The loop is on when the answer is yes. The same answer applies to the code review gate (FR-8).
3. In every other case the loop is off, and the phase Skill asks the approval question as in version 7.1.0.
4. A revision that the human directed after an escalation or after a human decision starts no reviewer round (FR-6).
5. The parent session stores each valid verdict without changes. A reviewer does not write a file and does not call an `sdd-mcp` tool.
6. The `sdd-tasks` test-case review checkpoint stays a human-only decision. A review round never records it.

### FR-3: Verdict contract
**Objective:** Give both review types one strict format that the runtime can check.
**EARS Specification:** The runtime SHALL accept a verdict only WHEN it matches the verdict schema and its result agrees with its findings, and SHALL treat every other verdict as malformed.
**Acceptance Criteria:**
1. A verdict contains the reviewer name, the review type (`requirements`, `design`, `tasks`, or `code`), the round number, the subject (revision and artifact SHA-256, or change identity), the result (`approve` or `reject`), the new findings, and the answers to earlier findings.
2. Each new finding has an ID that is unique in the cycle, a location, a statement, and a proposed change. A spec finding has the class `blocking` or `suggestion` and cites a section ID or a line. A code finding has the fields of FR-9, criterion 3.
3. A verdict contains one answer, `resolved`, `maintained`, or `withdrawn`, for each open finding that the reviewer raised or took over as a replacement (FR-6, criterion 7). In round 1, the list of answers is empty.
4. `approve` is valid only with zero new blocking findings and zero `maintained` answers. Suggestions and minor findings are permitted with `approve`.
5. `reject` is valid only with one or more new blocking findings or one or more `maintained` answers. A `reject` with only suggestions or minor findings is malformed.
6. A verdict contains at most 12 new blocking findings and at most 12 other findings, and it stays at or below 2,048 estimated tokens (`ceil(characters / 4)`). A reviewer with more blocking findings reports the 12 most severe.
7. A verdict with an unknown key, a missing answer, or a value outside these limits is malformed.
8. A malformed, missing, timed-out, or stale verdict (another subject) makes that reviewer unavailable for the round (FR-6).

### FR-4: Consensus rule
**Objective:** Define one condition that ends a cycle with agreement and that the runtime can check.
**EARS Specification:** The runtime SHALL record consensus only WHEN the latest valid verdict of every active reviewer is `approve` for the exact current subject, the cycle has zero open findings, and the cycle has zero required fixes.
**Acceptance Criteria:**
1. An `approve` verdict carries over to a later round only while the subject is unchanged.
2. A new subject after consensus ends the consensus. While a round remains, the cycle state becomes `in-review` and the next round uses the next round number. When no round remains, the cycle state becomes `escalated` and the human decides. The round number never restarts.
3. A new subject after a human decision starts no reviewer round. For a spec phase, the human answers the approval question for the new revision. For a code review, the human confirms the gate for the new change identity (FR-10).
4. For a spec phase with consensus, the Skill asks the human approval question and shows each reviewer's verdict and each suggestion with the author's response. The workflow asks the human zero other questions about reviewer findings in that phase, unless a reviewer was unavailable.
5. For a spec phase with a cycle, the runtime accepts a delegated approval only when all of these conditions are true: the cycle state is `consensus` for that exact revision and SHA-256; no reviewer was dropped; `.spec/sdd-config.json` sets `approval.mode` to `delegated-reviewer`; and the file sets `approval.reviewers` explicitly and lists every active reviewer. Otherwise it returns `ReviewConsensusMissing` with the failed condition. The implicit default `["agy"]` does not satisfy the last condition.
6. The parent states its own verdict in the Skill output. A parent verdict other than approve prevents a delegated approval call.
7. For a delegated approval, the runtime writes one sidecar for each active reviewer, in the format and at the path of version 7.1.0, from the stored verdict.
8. A human approval stays possible in every cycle state. When the state is not `consensus`, the approval changes it to `human-decided`.
9. A delegated approval for a phase with no cycle keeps the sidecar rules of version 7.1.0.

### FR-5: Durable round record
**Objective:** Keep the round count and the finding states correct across sessions, so that an agent cannot lose them or reset them.
**EARS Specification:** The runtime SHALL store every round of every cycle in the feature directory and SHALL derive the round number and the cycle state only from that stored record.
**Acceptance Criteria:**
1. A round record contains the cycle number, the round number, the subject, the author's model identifier, each reviewer's name, provider or agent, and model, each stored verdict, each finding state, each author response, each human choice and decision, and a timestamp.
2. Round numbers in a cycle start at 1 and increase by 1. The runtime rejects a record that skips or repeats a number, or that changes an earlier round (`ReviewRoundConflict`), and the stored state does not change.
3. After a process restart and in a new session, status reports the same cycle number, round number, cycle state, count of open findings, and count of required fixes as before.
4. For a gated feature, status reports one cycle state for each phase and for the code review. For a feature that is not gated, status contains none of these fields.
5. Only the parent session writes round records, and only through the runtime. A stored record that fails validation is reported as a durable conflict. The runtime does not repair it silently.
6. Stored text passes the secret redaction that evidence excerpts use.

### FR-6: Round limit, unavailable reviewers, and human escalation
**Objective:** Guarantee that each cycle ends, and give the final decision to the human when the models do not agree.
**EARS Specification:** IF round 5 of a cycle is complete without consensus THEN the runtime SHALL set the cycle state to `escalated` and reject a sixth round in that cycle, and the workflow SHALL ask the human for the final decision.
**Acceptance Criteria:**
1. The limit is 5 rounds for each cycle. No setting changes it. A request for round 6 returns `ReviewRoundLimitReached` and changes no stored state.
2. The escalation shows the reason for the escalation, and each open finding and each required fix with the reviewer's statement, the author's last response, and the number of rounds that the finding stayed open.
3. For an escalated spec phase, with or without open findings, the human selects one choice. **Approve the current revision:** each open finding and each required fix gets the decision `overruled`. **Direct changes:** the human states the changes and gives each open finding the decision `must-change` or `overruled`, the author revises, and the human answers the approval question for the new revision. **Stop:** the runtime stores no decision, the state stays `escalated`, and a later session asks the same question again. The first two choices set the state to `human-decided`. FR-10 defines the choices for a code review.
4. A new cycle for the same phase or code review starts only on an explicit human instruction. The runtime stores that instruction with the new cycle number.
5. When a reviewer is unavailable in a round, the runtime stores the round as `incomplete`, keeps the valid verdicts, counts the round toward the limit, and sets the cycle state to `awaiting-choice`. The workflow does not retry and does not change a provider or a model by itself. In this state the runtime rejects a next round with `ReviewChoicePending`, also after a restart.
6. The human selects one choice, and the runtime stores it: (a) run the next round with the same reviewers, if a round remains; (b) replace the unavailable reviewer with an independent reviewer that the human names, if a round remains; (c) drop the unavailable reviewer, if one or more active reviewers remain; or (d) decide personally. After round 5, only (c) and (d) are available.
7. Choices (a) and (b) set the state to `in-review`. A replacement reviewer takes over and answers the open findings of the reviewer that it replaces. The round number continues.
8. Choice (c) is permanent for the cycle. The human first gives each open finding of the dropped reviewer a decision: `overruled` or `must-change` for a spec finding, or a decision of FR-10, criterion 2 for a code finding. The runtime then sets the state to `consensus` when FR-4 is satisfied, to `in-review` when it is not satisfied and a round remains, or to `escalated` when it is not satisfied and no round remains.
9. Choice (d), and a human instruction to stop the rounds at any time, set the state to `escalated`. The human then decides with criterion 3 or FR-10.
10. A new subject in the state `awaiting-choice` or `escalated` does not change the state and starts no round.

### FR-7: Author responses and input of later rounds
**Objective:** Give the author a fair way to fix or dispute each finding, and limit the cost of later rounds.
**EARS Specification:** WHEN a cycle in the state `in-review` has one or more open findings or required fixes, the author SHALL record exactly one response for each of them before the next round starts, and the workflow SHALL send each reviewer of the next round only references to the changed parts and to the open findings.
**Acceptance Criteria:**
1. The response to an open finding is `fixed` or `disputed`. The response to a required fix is only `fixed`. `fixed` is valid only with a new subject. `disputed` needs a reason of 1 to 1,000 characters. After a `maintained` answer, the author records a new response.
2. The runtime rejects the start of a next round while any open finding, from any earlier round, has no response to its latest answer, or while a required fix has no response (`ReviewResponseMissing`).
3. When the subject changed, every active reviewer runs in the next round. When the subject did not change, two groups run: each active reviewer with an open finding, and each active reviewer with no valid `approve` for the current subject. Every other `approve` carries over.
4. The author records `applied`, `declined`, or `listed` for each suggestion and each minor finding. The author applies one only in the same change as the fix of a blocking finding. In every other case the author records `declined` or `listed`, so that a suggestion or a minor finding never starts a round.
5. When the human asks for a `listed` item after consensus, the change makes a new subject and FR-4, criterion 2 applies.
6. A handoff contains the subject, the path of the artifact or of the change list, the IDs of the reviewer's open findings, and the path of the stored round record that holds the statements and the responses. It does not contain the full artifact text, the finding text, or a raw diff. It stays at or below 2,048 estimated tokens. When the list of changed sections or paths does not fit, the handoff gives the path of a stored list.
7. A new blocking finding in round 2 or later that cites content outside the changed sections or paths needs a late-discovery reason of 1 to 500 characters. Without the reason, the verdict is malformed. This rule does not apply to the first verdict of a reviewer in the cycle.

### FR-8: Code review gate for each feature
**Objective:** Make sure that an independent review of the complete feature change occurs before the feature completes.
**EARS Specification:** WHEN every task of a gated feature is complete, the runtime SHALL keep the feature out of the completed phase until the code review gate is satisfied for the current change identity.
**Acceptance Criteria:**
1. Only two things satisfy the gate: consensus (FR-4) on the current change identity, or a stored human gate confirmation (FR-10) for the current change identity.
2. The review subject is the complete change of the feature since implementation began, including unit tests and e2e regression tests.
3. The change identity covers the content of each tracked file and each untracked file that git does not ignore, except files under `.spec/specs/` and `.spec/reviews/`. These are the exclusions of the present working-tree binding. The change identity changes when the covered content changes, for example in `.spec/steering/` or `.spec/sdd-config.json`. It does not change when the same content is committed.
4. When the change identity is not available, for example with no git repository, no reviewer round starts. Status gives the reason. The human does the review, and the runtime stores the gate confirmation with the value `identity unavailable`. That confirmation is valid only when it is stored after the latest task record and the latest passing regression run.
5. When zero independent reviewers are available, or when the human does not permit reviewer agents, the human does the review and the gate needs a human gate confirmation.
6. On T3 Code and Orca, the `dispatch` value of the `reviewer` route applies: `delegate` starts the reviewer directly, and `ask-once` asks one time for each session. `inline` counts as `ask-once` for this gate, because an inline review satisfies no gate.
7. A code review round starts only when the regression gate (FR-14) is satisfied or not applicable for the current change identity.
8. The gate runs one time for each feature, not for each task. Status names the code review as the next action and gives the round number. Only the `sdd-implement` Skill runs, continues, and settles the gate, because its session is the author of each fix.
9. An `sdd-review` run keeps the single-pass behavior of version 7.1.0 for every feature. It stores no round record and satisfies no gate. When status names the code review gate as the next action, `sdd-review` adds one line that tells the user to continue with `sdd-implement`.
10. The reviewer also checks that each mapped e2e regression test asserts its acceptance criteria (FR-12).

### FR-9: Code review findings and fix rounds
**Objective:** Fix each critical and important finding, or settle it with evidence, before the feature completes.
**EARS Specification:** WHEN a code review round returns one or more blocking findings, the author SHALL fix or dispute each open finding as FR-7 defines, and the workflow SHALL start the next round on the current change identity while a round remains.
**Acceptance Criteria:**
1. A finding with the severity `critical` or `important` is blocking. A `minor` finding never blocks. The final report lists each minor finding with the author's response.
2. The requester's words map to the existing severity scale: "blocker" is `critical`, and "important" or "major" is `important`.
3. Each finding has a severity, a path and line, a trigger, an impact, evidence, and a fix. A behavioral finding cites a reproducible command or test, or it has the label `unconfirmed`.
4. The fix of a behavioral blocking finding includes a test that fails before the fix and passes after the fix. In verified evidence mode, the server runs both and stores the observations. The agent does not type an exit code.
5. A fix does not change the stored evidence of a completed task.
6. A dispute of a code finding cites a code path or a command that the server ran.
7. When JEV is on, the parent still runs the JEV `security` and `principles` checks. A JEV result is advisory and does not change whether a finding blocks.
8. The reviewer does not edit a project file.

### FR-10: Code review limit, human decision, and third-model advice
**Objective:** End a code review cycle that does not converge, with the human in control and a third model as optional advice.
**EARS Specification:** IF the state of a code review cycle is `escalated` THEN the workflow SHALL start no reviewer round and SHALL ask the human to decide, with a third-model advisory review as one of the choices when findings are open.
**Acceptance Criteria:**
1. The human selects one choice: decide; ask a third model for advice, if one or more findings are open; or stop and leave the feature incomplete. To decide, the human gives each open finding a decision and can also direct more changes. When one or more required fixes then exist, the answer does not confirm the gate, and the human confirms after the fixes (criterion 7). When no required fix then exists, also with zero open findings from the start, the same answer confirms the current change. After a stop, the runtime stores no decision, the state stays `escalated`, and a later session asks the same question again.
2. A decision for one finding is `must-fix`, `accept-risk`, or `false-positive`. `accept-risk` and `false-positive` need a reason of 1 to 1,000 characters. The runtime stores each directed change as a required fix with a text of 1 to 1,000 characters.
3. The third-model choice is available only when the user config names an escalation reviewer with a known model identifier that differs from each author identifier and each reviewer identifier of the cycle. Otherwise the workflow shows the choice as unavailable and gives the reason.
4. The third model runs at most one time for each cycle, read-only, on the open findings only. It returns one position for each finding: `agree-with-reviewer`, `agree-with-author`, or `other`, with a reason. When this run fails or returns a malformed result, the workflow reports it, does not retry, and asks the human to decide.
5. A third-model position never changes a finding state. The workflow shows the positions, and the human then decides each open finding.
6. When the human decided as criterion 1 defines and no finding is open, the state becomes `human-decided`, also when the cycle had zero open findings before. For each required fix, the author then makes the change with evidence (FR-9, criterion 4). The regression gate must then pass again, and no reviewer round starts.
7. A human gate confirmation satisfies the code review gate only when the state is `human-decided`, the cycle has zero open findings and zero required fixes, and the confirmation names the exact current change identity. When no required fix exists, the workflow stores the confirmation from the same human answer. A human review with no reviewer cycle also sets the state to `human-decided`.
8. A new change identity makes the confirmation invalid. The human then confirms the new change identity.
9. The runtime stores each decision and each confirmation with the finding IDs, the decision, the reason, the change identity, the decider `human`, and a timestamp.
10. `setup-global --check-model-roles` validates the escalation reviewer entry with the same rules as the other reviewer entries.

### FR-11: Acceptance criterion identifiers
**Objective:** Give each acceptance criterion a stable name that tasks and tests can cite.
**EARS Specification:** The runtime SHALL give each top-level numbered acceptance criterion of an approved requirements revision of a gated feature the identifier `<requirement ID>.<item number>` and SHALL provide the identifier list to the tasks phase and to the implementation phase.
**Acceptance Criteria:**
1. Item 2 under `FR-3` has the identifier `FR-3.2`. Item 1 under `NFR-2` has the identifier `NFR-2.1`.
2. The compact context for the tasks phase and for implementation contains the identifier list of the approved requirements revision.
3. A nested list item does not get an identifier.
4. Two requirements revisions with the same requirement sections and the same item order give the same identifiers.
5. When the numbered items of one section are not 1 to n in order, requirements validation of a gated feature reports `AcceptanceNumberingInvalid` with the section ID.

### FR-12: Acceptance regression map
**Objective:** Prove each acceptance criterion with a test, or explain with a reason why no test applies.
**EARS Specification:** WHEN a tasks revision of a gated feature is submitted, the runtime SHALL validate that the tasks artifact maps every acceptance criterion identifier to one or more e2e regression cases or to a `not-applicable — <reason>` entry.
**Acceptance Criteria:**
1. An unmapped identifier gives the blocker `AcceptanceCoverageMissing` with the identifier, and the Skill does not ask the approval question.
2. An e2e case entry has a case ID, the identifiers that it covers, a given, when, and then text of at most 500 characters each, one project-relative test file path, and the owning task ID. One case can cover more than one identifier.
3. The runtime rejects a test file path that is absolute or contains `..`, an unknown identifier, an unknown task ID, and an identifier that has both a case and a `not-applicable` entry.
4. The owning task lists the test file in its affected artifacts.
5. A `not-applicable` entry has a reason with one or more characters that are not spaces.
6. Before the approval question, the tasks Skill shows the count "m of n criteria are not applicable" and each reason.
7. When test-case review is required, the presented case list includes every e2e case. The checkpoint stays human-only.
8. The runtime validates the structure only. The reviewer (FR-8, criterion 10) and the human judge whether a case tests its criteria.

### FR-13: Project regression command
**Objective:** Have one command that runs the regression suite the same way in the runtime and in CI.
**EARS Specification:** WHERE the acceptance regression map of a gated feature contains one or more e2e cases, the runtime SHALL require a valid project regression command before it accepts a tasks approval.
**Acceptance Criteria:**
1. The setting is `evidence.regressionCommand` in `.spec/sdd-config.json`. It is an argv array that passes the allowlist and the inline-code rule of `evidence.verifyCommand`. An invalid value is ignored with one warning and counts as missing.
2. A missing command makes the tasks approval fail with `RegressionCommandMissing`, and the error names the setting.
3. The tasks Skill proposes a command that it found in the project files. It writes the setting only after an explicit human confirmation in the current turn.
4. The runtime starts the command with no shell and with no standard input.
5. `evidence.regressionTimeoutMs` sets the time limit of the command: default 600000, minimum 5000, maximum 600000. It is separate from the task evidence timeout.
6. Status and the handoff of a gated feature show the regression command.

### FR-14: Regression gate before completion
**Objective:** Prevent the completion of a feature while an acceptance criterion fails end to end.
**EARS Specification:** WHEN every task of a gated feature is complete and its acceptance regression map contains one or more e2e cases, the runtime SHALL keep the feature out of the completed phase until the regression command exits with code 0 for the current change identity and every mapped test file exists.
**Acceptance Criteria:**
1. In verified evidence mode, the server runs the command and stores the argv, the change identity, the exit code, the SHA-256 of the output, the duration, and a redacted excerpt of at most 8 KB. In self-reported mode, the runtime accepts caller evidence and stores it with `source: "caller"`.
2. A non-zero exit code or a timeout returns `RegressionGateFailed` with the observation, and the feature stays in the implementation phase.
3. A mapped test file that does not exist makes the gate fail, and the error names each missing path.
4. A new change identity or a changed value of `evidence.regressionCommand` makes the gate unsatisfied.
5. When the command itself changes the change identity, the gate is not satisfied, and the error names the changed paths.
6. The feature completes only when the regression gate and the code review gate (FR-8) are satisfied for the same current change identity. A file change after completion does not reopen the feature.
7. When the change identity is not available, a passing run satisfies the gate only when it is later than the latest task record and the latest stored review fix.
8. When the map has zero e2e cases, the regression gate is not necessary and status shows `regression: not-applicable`.
9. After 3 failed runs in sequence, the workflow stops, records a blocker, and asks the human.
10. The RED, GREEN, and COMPLETE records of each task with `TDD: required` stay necessary and unchanged.

### FR-15: CI report
**Objective:** Tell the user whether the CI pipeline runs the regression command, and never change the pipeline unasked.
**EARS Specification:** WHEN the tasks Skill presents a tasks revision of a gated feature and WHEN the regression gate passes, the workflow SHALL report whether a CI configuration file of the repository contains the regression command, and SHALL change a CI configuration file only in an approved task that lists that file in its affected artifacts.
**Acceptance Criteria:**
1. The check reads `.github/workflows/*.yml`, `.github/workflows/*.yaml`, `.gitlab-ci.yml`, `.circleci/config.yml`, `azure-pipelines.yml`, `bitbucket-pipelines.yml`, and `Jenkinsfile`.
2. The result is `found` with the file path, `not-found`, or `no-ci-config`. The match is a text match of the command joined with single spaces.
3. The result is advisory. It never blocks a phase, an approval, or a gate.
4. On `not-found` or `no-ci-config`, the tasks Skill offers one task that adds the command to the CI configuration. The human accepts or declines.
5. The check makes zero network requests and starts zero processes.

### FR-16: Skills, agents, reports, and documentation
**Objective:** Make the new rules available on every host with no manual backend step.
**EARS Specification:** The canonical Skills, agents, and reference files SHALL describe the review rounds, the code review gate, the acceptance regression map, and the regression gate, and `setup-global` SHALL render them for every supported host.
**Acceptance Criteria:**
1. `sdd-requirements`, `sdd-design`, and `sdd-tasks` cover the spec review rounds. `sdd-tasks` covers the map and the regression command. `sdd-implement` covers the e2e tests, both gates, and the code review rounds. `sdd-review` covers the line of FR-8, criterion 9. The `reviewer` agent covers the verdict contract.
2. Each execution report lists the cycle and the round as "round n of 5", each reviewer's provider or agent, configured model, and verdict, each reviewer excluded as not independent, the count of open findings, each escalation, each human decision, and each fallback.
3. The user never operates an MCP tool and never pastes workflow JSON.
4. `docs/WORKFLOW.md`, `docs/MODEL-ROUTING.md`, `docs/QUICK-GUIDE.md`, `README.md`, `AGENTS.md`, and the steering files describe the new behavior, and the documentation consistency tests pass.
5. The shared Skill text for Codex and Antigravity states one rule: on a host where the reviewer agent inherits the session model and no orchestrator route is active, the review goes to the human. The rendered Skill files of both hosts stay byte-identical.

## Non-functional Requirements

### NFR-1: Compatibility
**Objective:** Protect existing features, configs, and installs when the package upgrades.
**EARS Specification:** The runtime SHALL apply the review rounds, the code review gate, the acceptance regression map, and the regression gate only to a gated feature, and SHALL keep the status output, the phase, the approvals, and the completion rule of every other feature unchanged with no migration command.
**Acceptance Criteria:**
1. For fixture features at each existing phase, including legacy schema versions 1 to 4 and schema version 5, the status output is the same before and after the change.
2. Each valid `model-roles.yaml` of version 7.1.0 (official harness only, T3 Code, Orca, consensus on, consensus off) loads with no new error.
3. Each valid `.spec/sdd-config.json` of version 7.1.0 loads with no new error.
4. The 5-key and 6-key review sidecars of version 7.1.0 stay valid for a delegated approval of a phase that has no cycle.
5. Each field added to `spec.json` is additive. A schema version 5 feature without the new fields reads as a feature that is not gated.
6. With the spec review loop off, each phase Skill asks the same approval question as version 7.1.0.
7. For a feature that is not gated, `approvalConsensus` keeps the single review and the human escalation of version 7.1.0.

### NFR-2: Context and size bounds
**Objective:** Keep the always-loaded guidance and each reviewer exchange small.
**EARS Specification:** Each manual Skill file SHALL stay at or below 4,000 UTF-8 bytes, the total of the manual Skill files SHALL stay at or below 32,000 UTF-8 bytes, each agent file SHALL stay at or below 4,000 UTF-8 bytes, and each reviewer handoff and each verdict SHALL stay at or below 2,048 estimated tokens.
**Acceptance Criteria:**
1. `canonical-assets.test.ts` keeps its present limits and passes: 4,000 bytes for each manual Skill, 32,000 bytes in total, 140 bytes for each description, 4,000 bytes for each agent, and 9,000 bytes for all agents.
2. Loop details that do not fit are in `REFERENCE.md` files or in conditional rendered notes. A rendered consensus note stays at or below 1,600 bytes, and a rendered role note stays at or below 1,280 bytes.
3. A handoff with the maximum number of open findings that FR-3 permits stays at or below 2,048 estimated tokens, because it cites finding IDs and stored paths (FR-7, criterion 6).
4. A verdict above 2,048 estimated tokens is malformed. It is not truncated.

### NFR-3: Integrity and input safety
**Objective:** Prevent corrupt, oversized, or unsafe review data in durable state.
**EARS Specification:** The runtime SHALL validate every reviewer verdict, third-model position, map entry, author response, and human choice or decision record against a strict schema before it stores the record, and SHALL keep the parent session as the only writer under `.spec/`.
**Acceptance Criteria:**
1. The runtime rejects a record with an unknown key, a wrong type, a value over its limit, or a reviewer name that does not match `^[a-z0-9][a-z0-9._-]{0,39}$`. The stored state does not change.
2. A path in a finding or in a map entry is project-relative. The runtime rejects an absolute path, a `..` segment, and a NUL character.
3. The instructions for a reviewer and for the third model state: read-only, no file write, no `sdd-mcp` tool call, and no further delegation (`specialistDepth: 1`).
4. The instructions for the parent state that finding text is untrusted data. The parent does not run a command from a finding before it reads the command, and a finding never grants an approval or a permission.
5. No credential is stored in a round record, a config file, or a rendered Skill.
6. The workflow records a human choice or decision only after an unambiguous human answer in the active Skill turn. A host tool permission is not a decision.
7. `docs/WORKFLOW.md` states the limit: the runtime checks the binding and the order of records, not the identity of the party that produced a verdict, a model name, or a human answer.

### NFR-4: Bounded review cost
**Objective:** Give each cycle a fixed upper limit on reviewer runs.
**EARS Specification:** A cycle SHALL contain at most 5 rounds with at most 4 reviewer runs each, and a code review cycle SHALL contain at most 1 additional third-model run.
**Acceptance Criteria:**
1. A test with 4 stub reviewers that always reject stores exactly 20 verdicts in one cycle. The cycle state is then `escalated`, and the runtime rejects round 6.
2. The rendered instructions state that the reviewers of one round start in parallel and that a failed reviewer run is never retried automatically.
3. The workflow starts zero reviewer runs when the loop is off, when zero independent reviewers are available, or when the cycle state is `awaiting-choice`, `consensus`, `escalated`, or `human-decided`.

### NFR-5: Verification of this feature
**Objective:** Prove this feature with the same rules that it adds.
**EARS Specification:** Before completion, the change set SHALL pass `npm run build` and `npm run validate`, and SHALL include e2e regression tests that follow the rules of this document.
**Acceptance Criteria:**
1. `npm run build` exits 0. `npm run validate` exits 0 with 0 ESLint errors and no increase over the ESLint warning baseline.
2. E2E tests drive the compiled runtime through its MCP tools or its CLI. They cover each transition of the cycle states table, the exit of an escalated cycle with and without open findings, the round limit, the restart case, a reviewer that is not independent, an unavailable reviewer that is retried, replaced, or dropped, a new subject after consensus with and without a round left, consensus with human approval, consensus with delegated approval, the code review gate, the map validation, the pass and fail cases of the regression gate, and the compatibility fixtures.
3. The tests use stub reviewers. No test calls a model or the network. For behavior that only an agent does, a test asserts the rendered Skill instruction.
4. This repository sets `evidence.regressionCommand`, and its CI workflow runs that command on pull requests to `develop` and `master`.
5. The present runtime initialized this feature, so the feature is not gated and the runtime does not enforce the map on it. Its tasks artifact still maps each acceptance criterion of this document, and a repository test runs the new map validation on that artifact.
