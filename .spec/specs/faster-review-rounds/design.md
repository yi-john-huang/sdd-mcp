# Design: Faster review rounds and an e2e check at task completion

## Summary

This design changes the gated workflow of version 7.2.1 in three parts. Each part applies only to state that the new version writes (D-1).

- **Part A (D-2 to D-6).** The user config names one fallback reviewer and two time limits. The `open` call of round 1 binds them to the cycle. `record` accepts the entries of a round in more than one call, so the runtime replaces one unavailable reviewer while the other runs continue.
- **Part B (D-7 to D-12).** Each reviewer line has a review mode for each round: `full` or `fix`. When a round closes, the runtime classifies each new blocking finding of a fix review. A late finding with weak evidence becomes a follow-up. The human accepts or directs each follow-up.
- **Part C (D-13 to D-15).** Two new task actions store a covering run and a deferred case. The completion of an owner task checks them.

Answers to the open questions of the requirements:

| Question | Answer | Decision |
|---|---|---|
| How does a host wake the parent session at a deadline? | A native reviewer agent of Claude Code, Codex, OMP, or Antigravity CLI: with a wait call or a timer of the host. T3 Code and Orca: no wake, so the parent checks the deadlines at its next event. | D-6 |
| Which call reports one unavailable reviewer early? | `record` with one entry. | D-5 |
| Which calls record a covering run and defer a case? | The actions `record-e2e` and `defer-e2e` of `sdd-spec-impl`. | D-13 |
| Which clock input does an e2e test use? | The environment variable `SDD_CLOCK_OFFSET_MS` of the server process. | D-2 |

The requirements review listed four suggestions for the design. D-7 settles a repeated full review. D-9 settles `confirms` together with `approve`. D-11 settles a directed follow-up. D-14 settles a test file with deferred cases.

## Requirements Traceability

| Requirement | Decisions |
|---|---|
| FR-1 Fallback reviewer in the user config | D-3 |
| FR-2 Fallback of a cycle | D-4, D-5, D-16 |
| FR-3 Replacement in the same round | D-5, D-6, D-12 |
| FR-4 Time limit for a reviewer run | D-2, D-4, D-5, D-6 |
| FR-5 Full review | D-7, D-8, D-9, D-10, D-12 |
| FR-6 Fix review | D-7, D-8, D-9, D-10 |
| FR-7 Late-finding rule | D-8, D-9, D-10 |
| FR-8 Follow-up list | D-1, D-5, D-11, D-12 |
| FR-9 E2E check at task completion | D-13, D-14 |
| FR-10 Owner task of an e2e case | D-10, D-15 |
| FR-11 Skills, setup, reports, and documentation | D-3, D-6, D-12, D-16 |
| NFR-1 Compatibility | D-1, D-3, D-17 |
| NFR-2 Integrity and limits | D-1, D-4, D-5, D-8, D-10, D-13, D-16 |
| NFR-3 Size of the guidance | D-3, D-10, D-16 |
| NFR-4 Verification of this feature | D-2, D-17 |

## Architecture and Data Flow

### Data ownership

| Data | Owner | Place |
|---|---|---|
| Fallback entry and time limits of the user | The user | `model-roles.yaml`. `setup-global` validates them and renders them into Skills. The MCP runtime never reads this file. |
| Fallback and time limit of a cycle, runs, deadlines | `ReviewCycle` | The cycle record in `review_gates` of `spec.json` |
| Verdict text, replacement, outcome of a round | `ReviewEventStore` | Immutable files in `review/rounds/` |
| Finding states and follow-ups | `ReviewCycle` | `findings` of the cycle record |
| Covering runs and deferred cases | `TaskE2ECheck` (new module) | `review_gates.task_e2e` |
| Time | `Clock` (new port) | Not stored. Each record keeps its own timestamp. |

The parent session starts and stops each reviewer run. The runtime stores what the parent reports and returns each handoff text.

### State added to `spec.json`

Every field below is optional for the reader and has a strict schema. `review_gates.version` becomes 2 in the write that stores the first of them (D-1).

| Place | Field | Content |
|---|---|---|
| `review_gates` | `task_e2e` | `runs`: for each task number, at most 100 run records (D-13). `deferred`: for each case ID, `task`, `reason`, and `at`. |
| cycle | `rules` | The literal 2 |
| cycle | `time_limit_minutes` | Integer from 10 to 180 |
| cycle | `fallback` | `name`, optional `provider`, optional `model`, and optional `used` with `round`, optional `replaced`, `reason`, and `at` |
| cycle, only while a round is open | `runs` | For each dispatched reviewer: `started_at` and `deadline` |
| cycle, only while a round is open | `recorded` | The reviewers with a valid verdict that the round holds |
| reviewer | `line`, `owes_full` | Integer from 1 to 4, and a boolean |
| finding | `state` | The new values `follow-up`, `accepted`, and `directed` |
| finding | `late`, `reason`, `via`, `match`, `confirmed_by`, `from` | See D-9 and D-11. `match` is a list of at most 36 cycle IDs. |
| event index | `kind` | The new values `replacement`, `outcome`, `findings`, `responses`, and `sections` |

A run record of `task_e2e` has `order`, `at`, `argv`, `source` (`engine` or `caller`), `files` (path to SHA-256), `tree` (a SHA-256 or `unavailable`), `task_state`, and the optional `completion`, `output_sha256`, and `duration_ms`.

### Flow of a round in a rules-2 cycle

1. `open` stores the input record. It returns one handoff with a deadline for each dispatched reviewer.
2. The parent starts each run.
3. The parent sends `record` with one or more entries. It can send it more than one time for a round.
4. An entry with a valid verdict is held. The reviewer owes no further entry.
5. An entry for an unavailable reviewer starts the replacement when the fallback is usable. The result then contains the handoff and the deadline of the fallback, and the fallback owes an entry. In every other case, the reviewer waits for the human choice.
6. The round closes in the `record` call after which no reviewer owes an entry.

### Close of a round

1. The runtime gives a cycle ID to each new finding and classifies it (D-9).
2. It applies each `confirms` value and each answer.
3. It computes the counted result of each verdict and the review mode facts of each reviewer line.
4. It writes one `outcome` record.
5. The state is `awaiting-choice` when a reviewer waits for the human choice. In every other case it is `consensus`, `in-review`, or `escalated`, with the rules of 7.2.1 and the added condition of D-7.

### Completion of an owner task

1. The runtime reads the cases of the task from the approved `tasks.md` and removes each deferred case.
2. It checks that each mapped test file of the other cases exists, and it takes the SHA-256 of each file.
3. It checks that each file has a covering run: a stored run, or the completion run itself when no verify command is configured (D-14).
4. It runs the completion command and observes the tree again.
5. Inside the feature lock, it repeats steps 1 to 3 with the result of the run and the new tree, and then stores the completion.

## Components and Interfaces

### D-1: Version 2 of the gate state and the rule markers
**Covers:** FR-8, NFR-1, NFR-2
**Decision:** `review_gates.version` is 1 or 2. A write sets 2 when its result contains a field of "State added to `spec.json`". The runtime never sets 1 again. Two markers select the new rules:

| Marker | Set by | Effect |
|---|---|---|
| `rules: 2` in a cycle record | The `start-cycle` call that makes the cycle, or the `open` call that starts its round 1 | D-4 to D-10 apply to this cycle. This design names it a rules-2 cycle. |
| `task_e2e` in `review_gates` | The write that stores the tasks approval of a gated feature | D-13 and D-14 apply to the tasks of this feature. |

1. A cycle with one or more rounds and no marker is a legacy cycle. It keeps each rule of 7.2.1: the verdict limits 12, 12, and 8,192, `late_reason`, one `record` call with one entry for each dispatched reviewer, the form of each record, and `awaiting-choice` for each unavailable reviewer.
2. A cycle with zero rounds that 7.2.1 made gets the marker with its round 1. A new cycle of the new version has the marker from the start.
3. The follow-up rules of D-11 and the output of D-12 do not depend on the marker of the current cycle. They apply to a review type as soon as one of its cycles has the marker. So the follow-ups of an earlier cycle stay visible and must be settled also while the current cycle has zero rounds.
4. `ReviewCycle`, `ReviewVerdict`, `ReviewHandoff`, and `ReviewRoundService` each read the cycle marker in one function. The legacy path is the code of 7.2.1 with no change.
5. A feature with no `task_e2e` keeps the completion rule of 7.2.1. No step migrates a feature.
6. A feature that is not gated has no `review_gates`, so no code of this design reads it.
7. The reader rejects version 1 with a new field, and version 2 with no new field.
8. Version 7.2.1 reads the key on each load of `spec.json` (`WorkflowEngineService.ts:1866`). Its guard in `ReviewGateState.ts` rejects a version other than 1 before it parses a field, with the text `review_gates version 2 is not supported. Use the runtime version that wrote this feature.` The load fails before a write, so 7.2.1 changes and removes nothing.
**Failure behavior:** A stored value with an unknown key, a wrong type, a value above its limit, or a field that does not agree with the version gives `StateInvariantViolation`, and the file does not change. A call that would write such a value is rejected with `InvalidParams` before a file is written.
**Verification:** Unit tests reject each new field with an unknown key, a wrong type, and a value above its limit. A test fixture holds a copy of the 7.2.1 reader: it rejects a state that the new runtime wrote with a marker, and it accepts a state that the new runtime wrote with no marker. E2E tests in `review-compat.e2e.test.ts` continue a cycle and a task list from a 7.2.1 fixture: the bytes of `review_gates` keep version 1, a verdict with 13 blocking findings is malformed, a late finding needs `late_reason`, one unavailable reviewer gives `awaiting-choice`, and an owner task completes with no covering run.

### D-2: Clock
**Covers:** FR-4, NFR-4
**Decision:** A new port `Clock` has one method, `now()`. `ReviewRoundService` uses it for the timestamp of each record, for `started_at`, for `deadline`, and for the deadline check of D-5. The bound clock is the system time plus an offset. The server reads the offset one time at its start from the environment variable `SDD_CLOCK_OFFSET_MS`: an integer from 0 to 86,400,000. No tool field changes the clock.

1. An e2e test starts the packed runtime with offset 0, opens a round, stops the session, and starts a new session with a larger offset. The state is durable, so the new session sees the same round after its deadline.
2. When the offset is not 0, each result of `sdd-review-round` has `clockOffsetMs`, so that a use outside a test is visible.
3. The offset gives a caller no new permission. A parent can report every other reason at every time, and the runtime can prove none of them (NFR-2, criterion 5). The deadline check prevents an early report by mistake.
**Failure behavior:** A value that is not an integer in the range is ignored. The server writes one warning line to stderr and uses the offset 0.
**Verification:** A unit test covers the range limits and an invalid value. The e2e tests of D-5 use the offset and wait for no real deadline.

### D-3: `reviewRounds` in the user config and the rendered notes
**Covers:** FR-1, FR-11, NFR-1, NFR-3
**Decision:** `model-roles.yaml` gets the optional top-level section `reviewRounds` with two optional keys. An empty section is a config error.

| Key | Form |
|---|---|
| `fallback.t3Code` | The schema of `codeReview.escalation.t3Code`: `name`, optional `providerInstanceId`, optional `driverKind`, `model`, optional `options` |
| `fallback.orca` | The schema of `codeReview.escalation.orca`: `name`, `agent`, optional `model`, optional `effort` |
| `timeLimitMinutes.spec`, `timeLimitMinutes.code` | Integer from 10 to 180. Each one is optional. |

1. `fallback` needs one or both entries. A fallback `name` that is equal to the `name` of an `approvalConsensus` reviewer of the same orchestrator is a config error at the field `reviewRounds.fallback.<orchestrator>.name`.
2. The messages use the present formatter, which names the field and never its value. The new keys go into its list of permitted key names.
3. Warnings: one line for each `planner`, `architect`, `implementer`, or `reviewer` route and each `approvalConsensus` reviewer of the same orchestrator whose model is equal to the model of the fallback after `normalizeModel`. The text states that the fallback cannot run while this model is an author or stays an active reviewer. The exit code stays 0.
4. A fallback note is rendered into `sdd-requirements`, `sdd-design`, `sdd-tasks`, and `sdd-implement` for each orchestrator that the `orchestrator` setting permits and that has an entry. It contains the entry as JSON and the rule "send it as `fallback` in the `open` call of round 1; start it only with a handoff that a result names for it; no retry". With no entry, no fallback note is rendered. With `orchestrator: none`, no fallback note is rendered.
5. A time limit note is rendered into the same four Skills on every host when its value is set: the `spec` value for the three phase Skills, and the `code` value for `sdd-implement`. With no value, nothing is rendered and the runtime uses its default (D-4).
6. Each note has the limit of 1,280 bytes of a role note. `setup-global` rejects a config that makes a longer note, with the field name and the two byte counts.
7. For the `open` call, the parent takes `provider` from `providerInstanceId`, or from `driverKind` when there is no `providerInstanceId`, or from `agent` for Orca. An Orca entry with no `model` is valid in the config, and D-4 reports it as `not usable`.
8. A config with no `reviewRounds` gives the same routes, notes, warnings, and exit code as in 7.2.1.
**Failure behavior:** An invalid section makes `setup-global` and `setup-global --check-model-roles` exit with a code other than 0, and no Skill is written.
**Verification:** Unit tests in `model-role-config` and `orchestrator-notes`: each invalid field with a secret-like value that is absent from the message; the name collision; each warning; the note of each of the four Skills for T3 Code, Orca, `auto`, and `none`; a note of 1,280 bytes and of 1,281 bytes; and a 7.2.1 config file with the same output as before. `review-guidance.e2e.test.ts` runs the compiled `setup-global` and reads the rendered Skills.

### D-4: Fallback and time limit of a cycle
**Covers:** FR-2, FR-4, NFR-2
**Decision:** The `open` call of `sdd-review-round` gets two optional fields: `fallback` with `name`, optional `provider`, and optional `model`, and `timeLimitMinutes` with an integer from 10 to 180. Only the `open` call of round 1 accepts them.

1. Round 1 stores `rules: 2`, `time_limit_minutes`, and `fallback`. With no `timeLimitMinutes`, the value is 30 for a spec type and 45 for the type `code`.
2. The fallback is usable for the replacement of the reviewer R when none of these problems applies. The runtime uses the first one as the reason:
   1. the cycle used its fallback before;
   2. its model is not known;
   3. its model is an author model of the cycle;
   4. its model is the model of an active reviewer other than R;
   5. its name is the name of a reviewer of the cycle.
3. Each comparison of models uses `normalizeModel`, as the independence rule of 7.2.1 does.
4. The result of round 1 has `fallback` with `name`, `state`, and `reason`. The state is `ready` when the fallback can replace one or more active reviewers. When it cannot replace each of them, `replaces` lists the reviewers that it can replace. In every other case the state is `not usable` with the reason. A fallback that is not usable never stops the round.
5. When no candidate of round 1 is independent and none of the problems 2, 3, and 5 applies, the fallback is the only reviewer of round 1, with line 1. The runtime stores `used` with the reason `no-independent-reviewer` and no `replaced`. In every other case with no independent candidate, the error is `NoIndependentReviewer` as in 7.2.1. D-16, item 2 makes sure that the parent sends `open` in this case.
6. In every other case, the fallback is not a reviewer and gets no handoff before a replacement (D-5).
7. A credential in `name`, `provider`, or `model` of the fallback is rejected with the check that `reviewers` has in 7.2.1.
8. A used fallback is a reviewer of the cycle. The 7.2.1 rule for the third model therefore excludes a third model with the same model.
**Failure behavior:** `fallback` or `timeLimitMinutes` in the `open` call of a later round, or in a legacy cycle, gives `InvalidParams`. A value outside the range gives `InvalidParams`. In each case the stored state does not change.
**Verification:** Unit tests of `ReviewCycle` cover each problem of item 2 at round 1 and at a replacement, the `replaces` list, and item 5. An e2e test sends `fallback` in round 2 and compares the bytes of `spec.json` before and after.

### D-5: Record in parts and replacement in the same round
**Covers:** FR-2, FR-3, FR-4, FR-8, NFR-2
**Decision:** In a rules-2 cycle, a `record` call has 1 or more entries. Each entry names a reviewer that owes an entry: a dispatched reviewer of the open round that has no held verdict and does not wait for the human choice. An entry is `{reviewer, verdict}` or `{reviewer, unavailable, reason}`. `unavailable` is a detail text. `reason` is necessary and is one of these values:

| `reason` | Meaning |
|---|---|
| `provider-refused` | The provider refused or stopped the run, for example no quota or no sign-in. |
| `run-failed` | The run failed or was cancelled. |
| `time-limit` | The run had no final message at its deadline. |
| `no-verdict` | The run ended with no final message, or the parent lost the run. |

The runtime sets two more reasons itself: `malformed` with the code of the failed check of D-8, which includes a verdict for another subject, and `not-independent`.

1. The runtime checks every entry of a call before it changes anything. One rejected entry rejects the call.
2. `open` stores `started_at` and `deadline` for each dispatched reviewer in `runs`. `started_at` is the time of the call, and `deadline` is `started_at` plus the time limit of the cycle. Each handoff of a result has its `deadline`.
3. An entry with the reason `time-limit` is accepted only when the clock is at or after the stored deadline of this reviewer.
4. A valid verdict is accepted at every time while its reviewer owes an entry, also after the deadline. The runtime stores it with its facts (D-8) in the `verdicts` record of the call and adds the reviewer to `recorded`. The verdict changes no finding before the close of the round.
5. An unavailable reviewer R is replaced when the fallback is usable for R at this moment (D-4). The replacement does these steps in one write:
   1. R gets the status `replaced` and loses its approval.
   2. The fallback becomes an active reviewer with `line`, `owes_full`, and `last_verdict_round` of R.
   3. The fallback becomes the owner of each open finding of R.
   4. `fallback.used` stores the round, R, the reason, and the time.
   5. The fallback takes the place of R in the dispatched reviewers and gets its own `started_at` and `deadline`.
   6. A `replacement` record stores R, the fallback, the reason, the code and detail, the round, the timestamp, and the entry of the fallback in the form of an input reviewer entry. This entry has the review mode of R for this round, and it names the same records of open findings, follow-ups of other lines, responses, and changed parts (D-10).
   7. The result has `replacement` and one handoff for the fallback. The handoff cites the `replacement` record as its round record.
6. An unavailable reviewer with no usable fallback waits for the human choice. The result names it in `waiting` and gives the reason of D-4. The round stays open while another reviewer owes an entry.
7. `open` uses the same replacement for an active reviewer that lost its independence. It takes the lost reviewers in the order of the cycle. The first one with a usable fallback is replaced with the reason `not-independent`, and the result of `open` contains the handoff of the fallback. Each other lost reviewer waits for the human choice, as in 7.2.1.
8. The round number and the subject never change in a replacement. A held verdict stays valid. The rule is the same in each round, also in round 5.
9. The round closes when no reviewer owes an entry ("Close of a round"). With one or more waiting reviewers, the round is `incomplete` and the state is `awaiting-choice`. The choices are those of 7.2.1. A reviewer that the human names needs a name that is new in the cycle, so a replaced reviewer and a used fallback cannot return. It takes `line`, `owes_full`, and `last_verdict_round` of the reviewer that it replaces.
10. A fallback that is unavailable in its first run is a waiting reviewer. The replacement stays in the record.
11. The runtime starts no run and accepts no second entry for a reviewer in one round. The parent rule "never retry" of 7.2.1 stays.
12. A human action during an open round loses no held verdict, and it accepts no finding that the human did not see with its ID. `stop` closes the round with the held verdicts in the same write, with the steps of "Close of a round". A reviewer with no verdict then gives nothing, and the state becomes `escalated`. `decide` and the human approval of a spec phase are rejected with `ReviewRoundConflict` in an open round with one or more held verdicts. The text tells the parent to send `stop`, to show the new summary, and to ask the human again. In an open round with no held verdict, both work as in 7.2.1.
13. A new cycle starts with the reviewers and the fallback of its own round 1.
14. A delegated approval keeps the 7.2.1 condition that each active reviewer is in the explicit `approval.reviewers` list. An active fallback that is not in the list gives `ReviewConsensusMissing` with the condition `approval.reviewers`.
15. The count of reviewer runs of a cycle is the count of input reviewer entries with the dispatch `sent` plus the count of `replacement` records that a `record` call wrote. With 4 reviewers that always reject, 5 rounds, and one replacement, this is 4 × 5 + 1 = 21.
**Failure behavior:** `ReviewDeadlineNotReached` for `time-limit` before the deadline, with the reviewer and the deadline in the details. `InvalidParams` for an entry of a reviewer that owes none (for example a replaced reviewer), for a repeated reviewer, for an entry with no `reason`, and for `reason` in a legacy cycle. `ReviewRoundConflict` when no round is open, and for the two cases of item 12. In each case the stored state does not change. A malformed verdict is no error of the call: it makes its reviewer unavailable.
**Verification:** Unit tests of `ReviewCycle` with a table of entry sequences: each order of two verdicts and one report gives the same state after the close. E2E tests in `review-fallback.e2e.test.ts`: the recorded case (no quota in round 4, the fallback gives its verdict in round 4, the state is never `awaiting-choice`); a report while another run is active returns the handoff; `time-limit` before and after the deadline with the clock offset; a verdict after the deadline; a verdict of a replaced reviewer; a malformed verdict that uses the fallback; a second unavailable reviewer; a fallback that fails; a lost reviewer at `open`; a replacement in round 5; a restart in an open round with the same `runs`, `recorded`, and `fallback` in status; and the run count 21. One more e2e test holds a fix verdict with a late finding while another reviewer runs: `sdd-approve` and `decide` are rejected with no change, `stop` makes the finding a follow-up with an ID, the summary lists it, and the next approval accepts it.

### D-6: Deadline check by the parent session
**Covers:** FR-3, FR-4, FR-11
**Decision:** The runtime cannot start, watch, or stop a run. `review-rounds.md` therefore gives the parent these rules for a rules-2 cycle:

1. Start the fallback at once and alone when a result has a handoff for it. Do not wait for the other runs.
2. Report a run that failed, or that the provider refused, at once with one `record` entry.
3. Use the wake call of the host and route when the table below has one. Set it to the time that remains to the earliest deadline. When the host permits only a shorter time, set it again until the deadline.
4. At each event of the session while a round is open, compare the time with each deadline. An event is a wake at the deadline, the end of a run, a human message, or the resume of the session.
5. For each run with no final message after its deadline: stop the run when the host permits it, then report `time-limit`. On `ReviewDeadlineNotReached`, wait for the next event.
6. On a route with no wake call, state the earliest deadline as a clock time before the turn ends. Tell the human that a message after this time lets the workflow replace a reviewer that hangs. Do not start a timer, a sleep, a watcher, or a schedule, because the rules of these routes forbid it.

`docs/WORKFLOW.md` and `review-rounds.md` get this table. The route decides the row, not the host program: a Claude Code session that starts a reviewer through T3 Code uses the row of T3 Code.

| Route | Behavior | Call |
|---|---|---|
| T3 Code, `delegate_task` | Next event | No wake. The mode `async` has no time limit, the mode `wait` ends after at most 45 seconds, and the host tells an agent not to poll or time a delegated run. `task_cancel` stops a run. |
| Orca worker | Next event | No wake. The orchestration rules tell the coordinator to end its turn and to run no watch script. They also state that a timeout alone does not permit a recovery, so the parent reports `time-limit` and leaves the worker unless these rules permit a stop. |
| Claude Code, reviewer agent | Wakes at the deadline | The agent runs in the background. One background `Bash` command that ends at the deadline wakes the session. Its limit is 120 minutes for each command. `TaskStop` stops the agent. |
| Codex, reviewer agent | Wakes at the deadline | `wait_agent` with the remaining time as its time limit. It returns with an empty status when the time ends. Its limit is 1 hour for each call. |
| OMP, reviewer agent | Wakes at the deadline | One background `bash` job that ends at the deadline, then `wait`, which returns when a job ends. The limit of a job is 1 hour. `write proc://<id>/kill` stops an agent. |
| Antigravity CLI, reviewer agent | Wakes at the deadline | `schedule` with `DurationSeconds` starts a one-shot timer. `manage_task` stops a task. |

The task that writes the table checks each row against the installed version of the host. When a named call is not present, the row becomes "Next event" with the reason. Such a change needs no change of the runtime.

The limit of this decision: on T3 Code and Orca, when the only active run hangs, no event comes before a human message. The workflow then asks the human no question, but it continues only after that message.
**Failure behavior:** A parent that misses a deadline changes no state. The round stays open, and status shows each deadline. After a restart, the parent reports each lost run with `no-verdict`.
**Verification:** `review-guidance.e2e.test.ts` asserts that the rendered `review-rounds.md` has the six rules and the table with six routes, that the same six rows are in `docs/WORKFLOW.md`, and that each row with a wake names its call. The e2e tests of D-5 cover the runtime side.

### D-7: Reviewer lines and review modes
**Covers:** FR-5, FR-6
**Decision:** Each reviewer of round 1 gets its own `line` number. A replacement takes the line of the reviewer that it replaces. `owes_full` starts as true.

1. The comparison of a line for a round is the 7.2.1 comparison with the round of `last_verdict_round`. When the subject key of that round is equal to the subject key of the new round, the comparison is available with zero changed parts. This is also true for a spec above the limits of the section index.
2. The review mode of a line for a round is `full` when `owes_full` is true, or when the comparison is not available. In every other case it is `fix`. So a changed subject that the runtime cannot compare gives a full review to each dispatched reviewer, also to a reviewer with no open finding.
3. After a valid verdict of a full review, `owes_full` becomes false when `complete` is true, and true in every other case. The latest full review of a line therefore decides. A verdict of a fix review does not change `owes_full`.
4. The limits of a verdict follow the mode: 30 blocking findings, 12 other findings, and 24,576 characters for `full`; 12, 12, and 8,192 for `fix`.
5. The late-finding rule of D-9 applies only to a verdict of a fix review.
6. Consensus needs each condition of 7.2.1 and, in addition, `owes_full` false for each active reviewer. When round 5 closes with no consensus, the state is `escalated` as in 7.2.1, and the summary shows `review not complete` for each active reviewer with `owes_full` true. After an incomplete round 5, the state is `awaiting-choice` first, and this rule applies after the human choice.
7. The input record stores `line`, `mode`, the limits, and `deadline` for each reviewer. The check of a verdict reads the mode from the record, never from the present state.
**Failure behavior:** A verdict of a full review with no boolean `complete` is malformed (D-8). `approve` with `complete: false` is valid and is no approval (D-9).
**Verification:** Unit tests: the mode for each pair of `owes_full` and comparison status; a line with `complete: true` in round 1, a comparison that is not available in round 3, and `complete: false` there, which gives a full review in round 4; a replacement that continues a line in the mode `fix`. An e2e test changes the subject with no available comparison and reads the handoff of a reviewer with no open finding.

### D-8: Verdict contract of a rules-2 cycle
**Covers:** FR-5, FR-6, FR-7, NFR-2
**Decision:** A verdict keeps the keys of 7.2.1 and gets these optional keys:

| Place | Key | Form |
|---|---|---|
| Verdict | `complete` | Boolean |
| Verdict | `confirms` | List of at most 200 cycle IDs of follow-ups, with no repeated ID |
| Finding | `caused_by` | Lenient |
| Finding | `unusual_events` | Lenient |
| Spec finding | `scenario`, `conflicts_with` | Lenient |

A lenient key accepts each JSON value. Its value is evidence only in the form below. Another value has the same effect as a missing key and never makes the verdict malformed. `late_reason` is lenient and has no effect. `reproduction` and `unconfirmed` are lenient for a late code finding only (check 7). Every other unknown key makes the verdict malformed.

**Section of a spec location.** The round record of a spec always has the sections of its subject and the count of its lines. The sections are in the section index, or in the `sections` records when the subject is above the limits of the index (D-10, item 7). A location is a section key or `line:<number>`. A line number is valid from 1 to the stored count of lines. The runtime resolves each location to the key of its section, with these stored values and with no limit on the count of sections. So the result is the same for each subject size, and a newer revision of the artifact does not change it.

The runtime checks a verdict when it arrives, in this order:
1. The length is at most the character limit of the mode.
2. The text is one JSON object.
3. The strict schema with the lenient keys.
4. The reviewer, the type, the round, and the subject of the open round.
5. One answer for each open finding that the reviewer owns, and no other answer.
6. Each location exists: a spec location resolves to a section, and a code path is project-relative as in 7.2.1.
7. For each code finding that is not late: `reproduction` and `unconfirmed` have their 7.2.1 forms, and a behavioral finding has a `reproduction` or `unconfirmed: true`. A finding is late here when the mode is `fix`, it is blocking, its path is not a changed part, and `caused_by` does not name a changed part. The records of the round hold the changed parts, so this check needs no other verdict.
8. In the mode `full`: `complete` is present.
9. Each `confirms` value is the ID of a follow-up in the list that the entry of this reviewer names (D-10, item 7). The list holds each finding in the state `follow-up` of the cycle that another reviewer line raised. A finding in the state `accepted` or `directed` is decided and is not in the list.
10. The result rule: `approve` needs zero blocking findings and zero `maintained` answers. `reject` needs a blocking finding, a `maintained` answer, or a `confirms` value. `approve` with a `confirms` value is valid, and D-9 counts it as a reject.
11. The count limits of the mode.

Evidence of a finding:
- `unusual_events` counts when it is the integer 0 or 1.
- A code finding is reproduced when it has a non-blank text as `reproduction`, does not have `unconfirmed: true`, and `unusual_events` counts.
- A `scenario` is valid when it is an object with the non-blank texts `start`, `action`, and `wrong_result` of at most 500 characters each.
- A `conflicts_with` is valid when it is a text of one of two forms. `<section>` names one of the stored sections of the subject other than the section of the finding. `<phase>:<section>` names a section of the approved artifact of an earlier phase. The runtime reads this artifact when the verdict arrives and looks for the section with the key rule of the section index and with no limit on the count of sections. The input record stores the SHA-256 of each earlier artifact. When the artifact is no longer the same, the value is not valid.
- A spec finding is reproduced when `unusual_events` counts and its `scenario` or its `conflicts_with` is valid.
- `caused_by` names a changed part when it is a section location (spec) or a project-relative path (code) that is one of the changed parts of the reviewer for this round.

**Facts of a held verdict.** The runtime computes the evidence one time, on the text that the reviewer sent, before the redaction. It stores the result as `facts` next to the verdict in the `verdicts` record. For each finding in its order, `facts` holds:
- `scope`: `changed`, `caused-by`, or `outside`;
- `evidence`: `reproduced`, `not-reproduced`, or `unusual-events` (D-9, item 3);
- `part_sha256`: the SHA-256 of its section key or path, and for code also `line`.

`facts` has a strict schema and holds no text of the reviewer. The close of the round reads `facts` and never computes evidence from the stored verdict, because the redaction can change the length of a text. So a restart between two `record` calls changes no result.

**Redaction of a stored verdict.** The store of 7.2.1 does not redact the values below some keys, for example `argv`, `paths`, and `tree`, because the runtime writes them. In the new version these exemptions apply only to the fields that the record schema defines. Below `verdict`, no key is exempt. The store redacts each text at each depth there, and also each key name below a lenient key.
**Failure behavior:** A verdict that fails a check is malformed, with the code of the check and a detail of at most 300 characters. The runtime stores no finding from it, does not truncate it, and treats its reviewer as unavailable (D-5). A verdict above its limits is never cut.
**Verification:** Unit tests with one case for each check and each mode, for both review types: 30 and 31 blocking findings, 24,576 and 24,577 characters, a fix verdict with 13 blocking findings, a full verdict with no `complete`, an unknown key, an unknown `confirms` value, `reject` with only `confirms`, `approve` with `confirms`, and each lenient key with a wrong type, which stays valid and gives no evidence. A late behavioral code finding with no `reproduction`, one with a number as `reproduction`, and one with a text as `unconfirmed` are valid verdicts; the same three findings in a changed path are malformed. A store test puts a credential into `caused_by.argv`, into a nested list, and into a key name, and finds it in no stored byte. A service test sends a scenario whose `start` has 500 characters with a short secret at the end, and one with 501 characters, with a restart before the last `record` call: the first finding is open and the second one is a follow-up. A service test uses an approved requirements artifact with more than 5,000 headings, and `requirements:FR-1` is valid evidence for a late design finding. A service test reviews a requirements artifact with 5,001 headings: a complete full review, a dispute with no change, and then a fix review of two reviewers. A finding in FR-1 with `conflicts_with: FR-2` is reproduced, two follow-ups on two different lines of FR-1 are a possible match, and the result is the same when a newer revision is submitted before the `record` call. In the same artifact, the last line is a valid location and the line after it is not, also when a newer revision added lines to the last section or removed lines from it before the `record` call.

### D-9: Classification at the close of a round
**Covers:** FR-5, FR-6, FR-7
**Decision:** A new pure module, `ReviewLateRule`, classifies the findings one time for each round, at the close. `ReviewRoundService` gives it, for each valid verdict of the round, the line, the mode, the sent result, `complete`, the answers, the `confirms` values, the kind of each finding, and the `facts` of D-8. For a held verdict, it reads them from the `verdicts` record.

1. The verdicts are in the order of their `line`. Each new finding gets the next cycle ID in this order, so the result does not depend on the order of the `record` calls.
2. A new blocking finding of a full review gets the state `open`.
3. A new blocking finding of a fix review gets the first result that applies:
   1. its part is a changed part (`scope: changed`): `open`;
   2. `caused_by` names a changed part (`scope: caused-by`): `open` with `via: caused-by`;
   3. it is reproduced: `open` with `late: true`;
   4. every other case: `follow-up` with `late: true` and a `reason`. The reason is `not-reproduced` when the finding has no valid evidence form: for code, no non-blank `reproduction` or `unconfirmed: true`; for a spec, no valid `scenario` and no valid `conflicts_with`. In every other case it is `unusual-events`.
4. A suggestion or a minor finding gets the state `noted`, and an answer changes its finding, as in 7.2.1.
5. Each `confirms` value changes its follow-up to `open` and stores `confirmed_by`. The owner becomes the active reviewer of the line that raised it. When that line has no active reviewer, the owner is the first confirming reviewer in the order of item 1. `by` keeps the original reviewer.
6. Two follow-ups of step 3.4 from two different lines in this round are a possible match when they are at the same place: the same section for a spec, or the same path with lines at most 20 apart for code. The comparison uses `part_sha256` and `line` of the facts. Each one stores the IDs of all its matches in `match`. A line has at most 12 follow-ups in one round, so the other three lines give at most 36 matches. A match alone never changes a state.
7. A line owes a match decision while one of its follow-ups has a match, both findings of the pair have the state `follow-up`, and `last_verdict_round` of the line is the round of this follow-up. The active reviewer of such a line is due in the next round, also when it has an approval for the subject and no open finding. This rule adds a reviewer to a round that starts for another reason. It starts no round and does not prevent consensus. The next valid verdict of the line ends the duty.
8. The counted result of a verdict is the first row that applies:

| Condition | Counted result |
|---|---|
| One or more `confirms` values | reject |
| Full review with `complete: false` | reject |
| The reviewer sent `approve` | approve |
| Fix review, `reject`, zero `maintained` answers, and each new blocking finding has the state `follow-up` | approve |
| Every other case | reject |

9. The marks of a verdict do not depend on the order of these rows. A verdict gets each mark whose condition is true: `review not complete` for each full review with `complete: false`; `confirms` for `approve` with a `confirms` value; and `reject, follow-ups only` for a `reject` that counts as an approval.
10. Only a counted approval stores the approval of the reviewer for the subject. The stored verdict text never changes.
11. A follow-up needs no response of the author, starts no round, and does not prevent consensus.
12. The `outcome` record stores the round and, for each valid verdict: the reviewer, the sent and the counted result, the marks, the file of its `verdicts` record, and for each new finding its cycle ID, the ID of the reviewer, its position, its state, and its reason. It also stores each confirmation, each match, and each waiting reviewer. A `verdicts` record of a rules-2 cycle has no cycle IDs, and each later reader takes them from the `outcome` record.
**Failure behavior:** The close has no error of its own. A missing or changed verdict record gives the `ReviewRoundConflict` of 7.2.1 before any change, and the round stays open.
**Verification:** Table-driven unit tests of `ReviewLateRule` for each row of items 3 and 8, both review types, each evidence form, lines 20 and 21 apart, a confirmation with and without an active reviewer on the line, a full `approve` with `complete: false` and a `confirms` value that gets both marks, four lines with 12 follow-ups each at one place, and a property test that permutes the arrival order of the verdicts. E2E tests in `review-fix-rounds.e2e.test.ts`: `consensus` with one `reject, follow-ups only` verdict and no further round; three reviewers where two lines have a possible match, the third one maintains a finding that the author disputes with an unchanged subject, and the next round sends a handoff to all three; and a reviewer that confirms a follow-up of another line with no possible match, one time itself and one time through its replacement in the same round.

### D-10: Handoff and records of a rules-2 cycle
**Covers:** FR-5, FR-6, FR-7, FR-10, NFR-2, NFR-3
**Decision:** `ReviewHandoff` keeps one template and adds these parts for a rules-2 cycle. The text still holds references only.

1. **Mode.** A full review: read the complete subject; report every blocking finding now, because later rounds check only the fixes; set `complete` to true only when the complete subject is read and no blocking finding is left out. When the mode is `full` because no comparison is available, one sentence states this. A fix review: check the open findings and the changed parts, and do not read the complete subject again. A replacement gets the name of the reviewer that it replaces and the permission to read the complete subject for context.
2. **Late-finding rule**, only in a fix review: a new blocking finding blocks in a changed part, with `caused_by`, or with the evidence of D-8. Every other new blocking finding goes to the follow-up list of the human. The text gives the evidence keys of the review type and the meaning of an unusual event in one sentence.
3. **Follow-ups of other reviewers:** the entry of the reviewer names the records that list them (item 7). Put an ID in `confirms` only for the same defect, and use `reject` with it. When the line owes a match decision (D-9, item 7), the text names every matching follow-up of the other lines, at most 36, and asks for a decision about each one: the same defect or not.
4. **Limits:** the count limits and the character limit of the mode.
5. **Type `tasks`:** report each e2e case that needs work of a task that is not its owner task and not a dependency of the owner task.
6. **Bounds of the text.** The text lists at most 150 open finding IDs. For more, it gives the count and names the record. Every matching follow-up of item 3 is always in the text. The changed parts get the space that remains under 8,192 characters minus a reserve of 200.
7. **Records for the lists.** The input record of a rules-2 cycle holds no list that grows with the findings. Three new record kinds hold the long lists:
   - `findings`: the round, the reviewer, the field `list`, a part number, and the findings with ID, reviewer, place, statement, and proposed change. `list` is `open` for the open findings of this reviewer. It is `follow-ups` for the findings in the state `follow-up` that other lines raised, at most 144: 3 lines, 12 findings, and 4 rounds.
   - `responses`: the round, a part number, and responses of the author. Each response is stored one time.
   - `sections`: only for a spec whose section index is above its limits of 5,000 sections or 1 MiB. It has the round, a part number, and for each section its start line and its key. A section ends before the start of the next one, and the last section ends at the last line of the subject. The input record stores the count of lines of the subject for each spec round, so the last line is known. `open` writes this list for each such round, so each location of the round can be resolved (D-8). It is no comparison index: a changed subject above the limits still has no available comparison.

   The runtime splits each list into records of at most 1 MiB. With the key rule of item 8, one entry is below 300 KiB, so each record holds one or more entries. The artifact limit of 1,048,576 characters gives at most 524,288 sections, which need about 11 MiB in the worst case. The entry of a reviewer in the input record names its `findings` records of both lists and the `responses` records of the round. The entry of a replacement names the same records. The input record names the `sections` records. The handoff names the input record or the `replacement` record, and it tells the reviewer to read the records that its entry names. A `respond` record and an advice input name such records too, and they hold no list themselves.
8. **Long section keys.** The key rule of 7.2.1 cuts a heading text at 100 characters, but it does not cut a recognized ID, for example `FR-` with very many digits. In a rules-2 cycle, a key above 100 characters is stored as `sha256:` and the SHA-256 of the key. This rule applies to the section index, the `sections` and `changes` records, and the place of a finding. The runtime uses the same rule for a location, `caused_by`, and `conflicts_with` before it compares them, so each long key still names its own section. A handoff names such a section by its lines.
9. **Changed parts.** The changed parts of a spec go into a `changes` record, as the changed files of a code review do in 7.2.1. Reviewers with the same last round share it. Its limit becomes 10,000 parts, because two section indexes have at most 5,000 sections each.
10. **Size of the input record.** It holds one section index of at most 1 MiB or the names of the `sections` records, the count of lines, the SHA-256 of each earlier artifact, the authors, the reviewer entries with record names, and the tree. It therefore stays below the 4 MiB limit of a record.
11. **Long text of a finding.** A valid full verdict can hold one text above the 20,000 characters that a record permits for a copy. The runtime therefore redacts the copy of a statement or a proposed change and then cuts it at 20,000 characters. An entry with a cut copy gets `source`: the path of the `verdicts` record with the complete text, the name of the reviewer, and the ID that the reviewer gave. The handoff tells the reviewer to read the complete text there. The `verdicts` record itself is never cut.
12. **Third model.** A rules-2 cycle has at most 600 blocking findings: 5 rounds, 4 reviewers, and 30 findings. The answer of the third model needs one position for each open finding. Its limit becomes 131,072 characters in a rules-2 cycle. With 600 findings and the longest position name `agree-with-reviewer`, this permits a reason of 154 characters for each finding. The space is smaller when a reason has characters that JSON must escape. The handoff states the limit, and its 600 IDs stay below 8,192 characters.
**Failure behavior:** A text above 8,192 characters gives `InternalError` as in 7.2.1, and the call stores nothing.
**Verification:** Unit tests build each mode for both review types and assert each part. One test has 150 open findings with 4-digit IDs, 36 matches, and 10,000 changed parts: the text has at most 8,192 characters and all 36 IDs. A test of the type `tasks` reads the sentence of item 5. A service test records a valid full verdict with a statement of 24,000 characters, and then opens the next round and replaces the reviewer: both calls succeed and the record names the `source`. Another service test opens round 5 with 480 disputed findings, each with a reason of 1,000 and a cited path of 500 characters of 3-byte text: each record is below its limit, each response is stored one time, and a replacement in this round names the same records. A service test with 600 open findings makes an adviser handoff of at most 8,192 characters and records an answer with 600 positions `agree-with-reviewer` and reasons of 150 ASCII characters. A unit test splits the section list of an artifact of 1,048,576 characters with a heading in every line into records of at most 1 MiB and finds the section of its first, middle, and last line. A service test uses two headings with IDs of 350,000 digits that differ in the last digit, one time below and one time above 5,000 headings: `open` succeeds, each record is below its limit, and a finding with one of the two keys resolves to its own section.

### D-11: Follow-up list
**Covers:** FR-8
**Decision:** A follow-up is a finding of the cycle with the state `follow-up`. It keeps its cycle ID in each later state, and no call removes it. Outside its cycle its reference is `c<cycle>:<ID>`. A follow-up is **pending** in two cases: it has the state `follow-up`, or it has the state `directed` and its newest required fix has the state `required`.

1. `sdd-review-round` gets the action `follow-up` with `decisions`. Each entry has `finding` (an ID of the current cycle, or a reference) and `decision`: `accepted`, `must-change` for a spec type, or `must-fix` for the type `code`.
2. A call has 1 to 1,000 entries. Each entry names a different finding in the state `follow-up` of any cycle of the review type. A call does not need to name all of them, so the parent can send a long list in more than one call. The gate and the delegated approval stay closed while one is pending (items 8 and 9). No round can be open.
3. `accepted` gives the state `accepted`. This state is final, also after a change of the content.
4. `must-change` and `must-fix` give the state `directed`. The current cycle gets one required fix `H<n>` with the kind `directed`, the state `required`, and `from` with the reference. The record stores the reference and no copy of the text, and a reader takes the statement from the record of the follow-up. When that record is damaged, the text is the reference. A cycle has at most 1,000 required fixes with `from`. A call that needs more is rejected, and the parent sends the rest after the author fixed the first ones.
5. After item 4 in the state `consensus`, the state becomes `in-review` when the cycle has fewer than 5 rounds, and `escalated` in every other case. In every other state, the state does not change. The required fix then follows the rules of 7.2.1: the author answers `fixed` with new content in the next `open`, or with `respond` after a human decision, and the 7.2.1 rule for `must-fix` with no git tree applies.
6. The state of the newest required fix decides about its follow-up, and the runtime changes both in one write:

| Required fix | Follow-up |
|---|---|
| `required` | `directed`, pending |
| `fixed` | `directed`, settled. It is not in a later question. |
| `accept-risk`, `false-positive`, or `overruled`, by a later human decision or a human approval | `accepted` |

7. The call writes one `decision` record with the source `follow-up`. `start-cycle` carries each required fix that has `from` and the state `required` into the new cycle: a new `H<n>` with the state `required`, the same `from`, and the same base content. The `start` record names them. So the first `open` of the new cycle needs a `fixed` response for each one, and the new cycle has no consensus on unchanged content. Every other open work of the old cycle ends as in 7.2.1.
8. Spec phase: a human approval changes each pending follow-up of every cycle of the phase to `accepted`, in the write of the approval, also in the state `consensus` and in a cycle with zero rounds. It stores them in a `decision` record. A delegated approval is rejected while the phase has a pending follow-up.
9. Code review: a consensus satisfies the code review gate only when no code cycle has a pending follow-up. `confirm`, alone or in a `decide` call, changes each follow-up in the state `follow-up` to `accepted` and stores them in the `confirm` record. An open required fix stops the confirmation, as in 7.2.1.
10. The Skill shows each follow-up before it sends item 1, an approval, or a confirmation (D-16).
**Failure behavior:** `InvalidParams` with the first wrong or repeated reference, for an empty list, for a decision of the other review type, for more than 1,000 required fixes, and for `must-fix` when 7.2.1 rejects it. `ReviewRoundConflict` while a round is open. `ReviewConsensusMissing` with the condition `follow-ups` for a delegated approval. `GateNotSatisfied` with the reason `a follow-up of the code review is not accepted` for `finish`. The stored state does not change in each case.
**Verification:** Unit tests for each state and decision, and for each row of item 6. A service test settles 1,152 follow-ups of six cycles in two calls, with both decisions, and the gate stays closed after the first call. E2E tests in `review-fix-rounds.e2e.test.ts`: a spec consensus with one follow-up rejects a delegated approval, and the human approval accepts it; a code consensus with one follow-up does not complete the feature, `accepted` completes it, and `must-fix` starts a round and is not listed again after its fix; `must-fix`, then a human decision `accept-risk` for its fix, then a new cycle that reaches consensus and satisfies the gate; an escalated code review where `confirm` accepts the follow-ups; a new cycle between `must-fix` and its fix, for a spec type and for code, where the first `open` with unchanged content is rejected; a follow-up of cycle 1 that is in the summary and in status directly after `start-cycle`, in cycle 2, and after a restart; and a human approval in a cycle with zero rounds that accepts it.

### D-12: Summary, status, and guides
**Covers:** FR-3, FR-5, FR-8, FR-11
**Decision:** The new review output exists for each review type with one or more rules-2 cycles, also while its current cycle has zero rounds. The output of item 4 exists for a feature with `task_e2e`. Every other output is the same as in 7.2.1.

1. `summary` adds to each entry of `results`: `mode`, `counted`, and the marks of D-9. It adds `replacements` (round, replaced reviewer, fallback, reason, time), `notComplete` (the reviewers of D-7, item 6), and `followUps`: every follow-up of all cycles of the review type with its reference, reviewer, class or severity, place, statement of at most 300 characters, record path, round, reason, state, whether it is pending, `possibleMatch`, and `confirmedBy`. While a round is open, `held` names each reviewer with a held verdict and the count of its findings.
2. An open finding in `findings` shows `via: caused-by` and `late` when it has them.
3. Status adds to each review type `followUps` and `acceptedFollowUps`, counted over all cycles. For an open round it adds each `deadline`, the reviewers that owe an entry, and the waiting reviewers. It shows `fallback` with its state and `replacements`.
4. Status adds `taskE2e`: each deferred case with its task and reason, and for each owner task its covering runs with the files, the argv, and the source.
5. A new guide key `follow-ups` names the section "Follow-up list". A code review in the state `consensus` with a finding in the state `follow-up` gets this guide, the next action `review-follow-ups`, and the gate state `open`. A spec phase keeps the next action `request-approval`, and the section "Approval question" shows the follow-ups first.
**Failure behavior:** `summary` and status write nothing. A damaged record gives the conflict line of 7.2.1.
**Verification:** The e2e tests of D-5 and D-11 read these fields before and after a restart, and directly after `start-cycle`. A test with a legacy cycle and a feature with no `task_e2e` compares the complete status and summary output with the 7.2.1 baseline.

### D-13: Covering runs and deferred cases
**Covers:** FR-9, NFR-2
**Decision:** `sdd-spec-impl` gets two actions. Both need `expectedRevision`, and each stored call raises the implementation revision by 1. Both need a feature with `task_e2e`.

**Covering form.** For the task T, an argv has a covering form when it is equal to `evidence.regressionCommand` (form a), or when it is this command, then an optional `--`, then one or more paths (form b). In form b, each path starts with a letter, a digit, `.`, or `_`, and is equal to the `Test file` text of a case with the owner task T. Form a covers each mapped test file of T. Form b covers the named files. The runtime reads the command at each check, so a run of an earlier command covers nothing.

**`record-e2e`** with `run.argv` (verified mode) or `evidence` (self-reported mode):
1. The task has the state `in-progress`, `red-observed`, or `green-observed`.
2. The argv has a covering form for the task.
3. Before the run, the runtime observes the tree and takes the SHA-256 of each file that the form covers and that is a file of the project. In form b, each named file must be such a file.
4. The server runs the command with the time limit `evidence.regressionTimeoutMs`, under the evidence-run lock.
5. After the run, the exit code is 0, each file has the same SHA-256, and the tree is the same when both observations are bound. This is the rule of the regression gate of 7.2.1 for a command that changes the tree.
6. The runtime stores one run record with the argv, the files and their SHA-256 values, the tree, the state of the task, and the source `engine`.
7. The newest run of a file replaces the earlier one: the runtime removes each file of the new run from each older run record of the task, and it removes a record with no file. A task has at most 100 mapped test files, because each one is in its list of at most 100 planned artifacts. So a task never has more than 100 run records, and no file loses its newest run.
8. In self-reported mode, `evidence.exitCode` is 0 and `evidence.command` is equal to a covering form that is joined with single spaces. The runtime takes the tree and the SHA-256 values at the time of the call and stores the source `caller`. In verified mode, `evidence` is rejected as in 7.2.1.

**`defer-e2e`** with `cases` (1 to 50 case IDs) and `reason` (1 to 500 characters, not blank):
1. Each case has the owner task of the call, and the task is not complete.
2. The runtime stores the task, the reason, and the time for each case. It redacts the reason with the rule of the round record before it stores or returns it, and then cuts it at 500 characters. A deferred case stays deferred.
3. The Skill sends this call only after a clear human answer in the current turn. The runtime cannot prove this (D-16).

The regression gate after the last task does not change. It needs each mapped test file, also the file of a deferred case.
**Failure behavior:** `InvalidParams` for an argv with no covering form, with the regression command in the details, and for a case of another task, an unknown case, a repeated case, or a blank reason. `RegressionCommandMissing` with no valid command. `E2ETestMissing` when no file that the form covers exists, or a named file is missing. `TaskTransitionInvalid` for another task state, for a feature with no `task_e2e`, for an exit code other than 0, for a changed file, and for a changed tree, with the observed run in the details. `EvidenceRunTimedOut` for a timeout. Nothing is stored in each case.
**Verification:** Unit tests of `TaskE2ECheck` for the covering form: the command alone, with and without `--`, a path that starts with `-`, a path of another task, an extra argument, and `node --version <mapped file>`. Unit tests for the storage: a second run of one of two files, and 100 single runs of 100 files. An e2e test defers a case with a credential in the reason and finds it in no byte of `spec.json` and in no result. More e2e tests are in D-14.

### D-14: Completion check of an owner task
**Covers:** FR-9
**Decision:** The action `complete` of a task T gets one more check when the feature has `task_e2e` and T is the owner task of one or more cases that are not deferred. It applies with `TDD: required` and with `TDD: not-applicable`. The mapped test files of T are the `Test file` values of these cases.

1. A file needs to exist and needs a covering run only when one or more cases of T in this file are not deferred. A file with only deferred cases needs neither. A file with deferred and other cases must pass as a whole, so the test code skips a deferred case until it can pass.
2. The check runs before the completion command and again inside the feature lock before the write, as each precondition of 7.2.1 does. It is part of the transition check, so a failure changes no task state. The first check uses the tree before the command. After the command, the runtime observes the tree again, and the second check uses this new tree. So a completion command that changes a project file makes a stored run invalid. The tree in the completion evidence stays the one of 7.2.1.
3. A file that is not a regular file inside the project is missing. This is the rule of `missingTestFiles` of 7.2.1: a link to a place outside the project counts as missing.
4. With no configured `evidence.verifyCommand`, the completion run is a covering run when its argv has a covering form (D-13) and its exit code is 0. It covers a file that existed before the run and that has the same SHA-256 before the run and at the write. A completion run with a covering form uses the time limit `evidence.regressionTimeoutMs`. In self-reported mode, completion evidence with a covering form and the exit code 0 counts in the same way.
5. With a configured `evidence.verifyCommand`, this command stays the only completion command, and the completion run never covers a file. Each file needs a stored run, also when the verify command is equal to the regression command or has form b.
6. In verified mode, a stored run counts only with the source `engine`. A run with the source `caller` counts only when the completion is in self-reported mode.
7. A stored run covers a file when it has the SHA-256 that the file has at the write, and when one of these rules applies:
   1. the tree of the run and the tree of the check (item 2) are both bound and equal;
   2. one of the two trees is not available, and the task has no GREEN record or the run has the task state `green-observed`. A run is always later than the start of its task, because `record-e2e` needs a started task. GREEN is recorded one time for a task, so a run in the state `green-observed` is later than the GREEN record.
8. More than one run can cover the files of a task together.
9. After a successful completion, `task_e2e.runs` keeps for the task only the runs that covered a file. The completion run is stored with `completion: true` and with the files that no stored run covers, so the limit of 100 records stays true.
10. A task with no case, or with only deferred cases, completes as in 7.2.1.
**Failure behavior:** `E2ETestMissing` with each missing path. `E2ERunMissing` with each path that has no covering run and with the regression command. `RegressionCommandMissing` with no valid command. Each one comes before the completion command when the cause exists then, and the task state and the revision do not change.
**Verification:** E2E tests in `task-e2e-check.e2e.test.ts` through the compiled runtime: a completion with form a and with form b; `node --version <mapped file>` as the completion run, which gives `E2ERunMissing`; a mapped path that looks like an option, which only form a covers; a test file that is created after a passing run, and one that is changed after it; a stored run with an unchanged tree and with a changed tree; a verify command that exits with 0 and changes a source file, which gives `E2ERunMissing`; a verify command that is equal to the regression command, which needs a stored run; a caller run in self-reported mode, a restart in verified mode, and `E2ERunMissing` at the completion; 17 mapped files with 16 stored runs and a completion run for the last one; a project with no git, a fixed verify command, and `TDD: not-applicable`; a run before GREEN with no git; a deferred case, a file with only deferred cases that does not exist, and the regression gate that still needs it; self-reported mode; and a feature with a tasks approval of the 7.2.1 fixture, which completes with no covering run.

### D-15: Owner task rule in the tasks phase
**Covers:** FR-10
**Decision:** `skills/sdd-tasks/REFERENCE.md` states the rule in the section of the acceptance regression map: give each e2e case the first task after which the case can pass; the owner task completes only with a passing e2e run; give cases of different owner tasks different test files, or skip the later cases in the test code until their owner task. The handoff of the type `tasks` asks the reviewer for each case that breaks the rule (D-10, item 5). The validator of the map does not change, because the runtime cannot decide when a case can pass.
**Failure behavior:** A plan that breaks the rule is no validation error. The reviewer reports it, or the owner task later stops with `E2ERunMissing`, and the human can defer the case.
**Verification:** The handoff test of D-10. A documentation test reads the rule in the rendered reference.

### D-16: Skills, references, and docs
**Covers:** FR-2, FR-11, NFR-2, NFR-3
**Decision:** The rules go into the shared reference files, because the Skill bodies have almost no space left under their limit of 4,000 bytes.

1. `skills/sdd-model-setup/references/review-rounds.md`: "Dispatch" gets the record in parts. "Unavailable reviewer" applies only when a result names a waiting reviewer. New sections: "Fallback reviewer and time limit" (D-4 to D-6), "Follow-up list" (D-11), and "E2E check of an owner task" (D-13, D-14). "Approval question", "Code review decision", and "Completion" show the follow-ups first. "Approval question" and "Human decision" also tell the parent what to do when the human wants to approve or decide while a round is open: send `stop`, show the new summary with each finding and follow-up, and then ask. "Implementation" tells the parent to record the covering run before or with the completion of an owner task. "Execution report" adds each replacement with its reason, the count of follow-ups, the covering run of each completed owner task, and each deferred case.
2. The same file changes the start of a review for both review types. "Candidates" counts an independent fallback entry of the active orchestrator as an independent candidate, and tells the parent to send it only as `fallback`. "Loop on or off" is then on when the other conditions of 7.2.1 are true, also with zero independent configured reviewers. "No independent reviewer" applies only when the fallback is also not independent or not configured. "Spec review round" and "Code review gate" tell the parent to send every configured reviewer and the fallback in the `open` call of round 1. The runtime then excludes each reviewer that is not independent and selects the fallback (D-4, item 5). The `dispatch` rule of the `reviewer` route stays.
3. `skills/sdd-implement/SKILL.md` gets one sentence for the covering run. An existing sentence becomes shorter, so the body stays at or below 4,000 bytes.
4. `skills/sdd-model-setup`: the Skill offers the fallback reviewer and the two time limits, and its reference gets one YAML example with `reviewRounds`.
5. `skills/sdd-tasks/REFERENCE.md` gets the rule of D-15.
6. `docs/WORKFLOW.md`, `docs/MODEL-ROUTING.md`, `docs/QUICK-GUIDE.md`, `README.md`, and `AGENTS.md` describe the new behavior. `docs/WORKFLOW.md` has the table of D-6 and the limits of the checks: the runtime cannot prove that a reviewer had no quota, that a reproduction is true, that a `caused_by` value is the real cause, that a `confirms` value names the same defect, that a named fallback comes from the user config, that the human gave an answer, or that the regression command runs each mapped test. An added path does not always make a run smaller, because this depends on the test runner.
7. The tool definitions get the new fields and actions with one-line forms, as the lists of 7.2.1 have.
8. `CHANGELOG.md` states that 7.2.1 stops with an error on a feature with version 2 of the gate state (D-1).
**Failure behavior:** A Skill or a note above its limit fails `canonical-assets.test.ts` or `setup-global`, so the build does not pass.
**Verification:** `canonical-assets.test.ts` with its present limits, the documentation consistency tests, and `review-guidance.e2e.test.ts`, which asserts each new section heading, each guide key of D-12, the rule for an open round in item 1, and the rule of item 2 in the rendered text for a spec phase and for code. An e2e test sends `open` with one configured reviewer that has the author model and with a usable fallback, for both review types, and gets one handoff for the fallback.

### D-17: Verification and rollout
**Covers:** NFR-1, NFR-4
**Decision:** The change set passes `npm run build`, `npm run validate`, and `npm run test:e2e`, with no increase of the ESLint warning count. The e2e tests drive the packed runtime over stdio or the compiled CLI, with stub verdict texts, no model, and no network service. They use the clock offset of D-2 and wait for no real deadline. The feature ships in the next minor version. A rollback to 7.2.1 keeps each feature with version 1 usable. A feature with version 2 needs the new version again.
**Failure behavior:** A failed command stops the completion of the feature through the regression gate and the code review gate of 7.2.1.
**Verification:** The acceptance regression map of the tasks phase gives each acceptance criterion an e2e case or a reason. The e2e files are `review-fallback`, `review-fix-rounds`, `task-e2e-check`, and the extended `review-compat` and `review-guidance`.

## Failure Handling

| Error | Cause | State |
|---|---|---|
| `InvalidParams` | `fallback` or `timeLimitMinutes` after round 1 or in a legacy cycle; an entry of a reviewer that owes none; a missing `reason`; a wrong reference in `follow-up` decisions; an argv with no covering form; a wrong case of `defer-e2e` | No change |
| `ReviewDeadlineNotReached` (new) | `time-limit` before the stored deadline | No change |
| `NoIndependentReviewer` | Round 1 with no independent candidate and no usable fallback | No change |
| `ReviewRoundConflict` | `record` or `follow-up` in the wrong round state; `decide` or a human approval in an open round with a held verdict; a missing or changed record | No change |
| `ReviewConsensusMissing` | A delegated approval with a pending follow-up, or with an active fallback outside `approval.reviewers` | No change |
| `GateNotSatisfied` | `finish` with a pending follow-up of the code review | No change |
| `E2ETestMissing` (new) | A mapped test file of a case that is not deferred is missing | The task state does not change |
| `E2ERunMissing` (new) | A mapped test file has no covering run | The task state does not change |
| `TaskTransitionInvalid`, `EvidenceRunTimedOut` | A failed run of `record-e2e` | Nothing is stored |
| `StateInvariantViolation` | A stored value that fails its schema or its version | No change, no repair |
| Config error of `setup-global` | An invalid `reviewRounds` section or a note above 1,280 bytes | No Skill is written |

- A malformed verdict is data and no error: its reviewer is unavailable.
- A process restart loses no state: each call is one locked write, and the event files are written before the index, as in 7.2.1.
- The runtime never retries a run and never selects a model. Only the stored fallback of the cycle can replace a reviewer without a human choice.

## Verification

| Area | Test level | Decisions |
|---|---|---|
| State schema and compatibility with 7.2.1 | Unit, and e2e with a 7.2.1 fixture | D-1, D-17 |
| Config and rendered notes | Unit, and e2e with the compiled `setup-global` | D-3 |
| Fallback, record in parts, deadlines | Unit of `ReviewCycle`, and e2e with the clock offset | D-2, D-4, D-5 |
| Review modes, verdict contract, late rule | Unit of `ReviewVerdict` and `ReviewLateRule`, service tests with a restart and with an artifact above the index limits, and e2e | D-7, D-8, D-9 |
| Handoff and record size | Unit, and service tests with the largest lists | D-10, D-11 |
| Redaction of new text | Unit of `ReviewEventStore`, and e2e for the reason of a deferred case | D-8, D-13 |
| Follow-ups, summary, status | Unit and e2e, also after a restart and after `start-cycle` | D-11, D-12 |
| Covering runs and the completion check | Unit of `TaskE2ECheck`, and e2e | D-13, D-14 |
| Skills and docs | `canonical-assets`, documentation tests, `review-guidance` | D-6, D-15, D-16 |

The three commands of NFR-4 are the final check. No test calls a model, a provider, or a network service.
