# Implementation Tasks: faster-review-rounds

## Overview

The tasks build the feature in six groups. Group 1 is the baseline and the state. Group 2 is the user config. Group 3 adds the rules of a rules-2 cycle to the pure modules. Group 4 connects these rules to the `sdd-review-round` tool. Group 5 is the e2e check of an owner task. Group 6 is the guidance, the docs, and the final gates.

```mermaid
flowchart LR
    G1["1 Baseline, state, clock, records"] --> G3["3 Cycle rules"]
    G1 --> G5["5 E2E check of a task"]
    G1 --> G2["2 User config and notes"]
    G3 --> G4["4 Tool: rounds, fallback, follow-ups"]
    G2 --> G6["6 Guidance, docs, final gates"]
    G4 --> G6
    G5 --> G6
```

Rules for every task:

- The runtime of version 7.2.1 gates this feature. Its own implementation follows the 7.2.1 rules: the evidence mode is `verified`, the parent session runs the tasks in sequence, and each RED, GREEN, and verification record runs one `run.argv` command with no shell chaining. After the last task come the regression gate and the code review gate.
- A task with `TDD: required` records RED and GREEN with the first test file of its verification. A RED must fail on an assertion, not on a compile error. The e2e cases of a task run in its verification.
- **The switch.** Groups 1 and 3 and the tasks 4.1 and 4.2 add the new rules for a cycle with the marker `rules: 2`. Before task 4.3, no code path of the packed runtime sets the marker, so each existing test keeps its result. Unit tests make a rules-2 cycle with a test helper, or with the internal rules binding of task 4.1. Task 4.3 makes each new cycle a rules-2 cycle and changes the existing tests that this affects.
- The marker `task_e2e` comes with task 5.2. The completion check that reads it comes with task 5.3, which also changes the test helpers that complete an owner task.
- A task changes an assertion of an existing test only when the design changes the behavior for state of the new version. The task names each changed assertion in its completion summary.
- The verification of a task can show that a test file outside its list needs a new input for the same reason, for example `complete: true` in a verdict. The task then changes only this input, keeps each assertion, and names the file in its completion summary and in its affected artifacts at the completion.
- New unit tests are in `src/__tests__/unit/review/` or `src/__tests__/unit/workflow/`, unless a task names another file. A unit test file has no `e2e` in its path, in any letter case, because the test scripts select by this text. E2E tests are in `src/__tests__/unit/cli/` with the name pattern `*.e2e.test.ts`.
- E2E tests drive the packed runtime over stdio, or the packed CLI. They pass fixed verdict text to `record`. They use the clock offset of task 1.3 and wait for no real deadline of a reviewer. No test calls a model or the network.
- Each new error is a `GovernanceError` code in `WorkflowErrors.ts`. Each new message passes the message clarity tests, and a task that adds a message updates the message contract baseline.
- A task that adds a tool field or a tool action measures `tools/list` again. It updates the budget tests and the sentence with the measured size in `docs/OPTIMIZATION-v7.md`, which `documentation-consistency.test.ts` checks.
- No task increases the ESLint warning baseline. New logic is in the modules that the design names; `WorkflowEngineService.ts` gets only the calls to them.

The acceptance regression map is at the end of this file. It maps each of the 94 acceptance criteria to an e2e case or to a not-applicable reason: 87 criteria have a case, and 7 have a reason.

## Tasks

### 1.1 Compatibility baseline of version 7.2.1
**Covers:** NFR-1, D-1, D-17
**Dependencies:** none
**TDD:** not-applicable — the task stores results of the unchanged runtime and adds tests that pass before and after the feature
**Affected artifacts:** src/__tests__/unit/cli/fixtures/compat-7.2.1.json, src/__tests__/unit/cli/legacy-project.ts, src/__tests__/unit/review/fixtures/review-gate-state-7.2.1.ts, src/__tests__/unit/cli/review-compat.e2e.test.ts
**Acceptance criteria:**
1. This task runs before every other task. The packed runtime of the unchanged code makes these features, and `compat-7.2.1.json` stores their files and the results of status and `summary`: a requirements cycle with round 1 closed by one reject; a requirements cycle with round 1 open for two reviewers; a gated feature with approved tasks, a started implementation, and an owner task with `TDD: not-applicable` in the state `in-progress`; and a feature with no `review_gates` with one task in progress.
2. The file also stores the output and the exit code of `setup-global --check-model-roles` for each example config of the model setup reference.
3. `legacy-project.ts` writes one stored feature into a temporary project for a test.
4. `review-gate-state-7.2.1.ts` is a copy of the reader of `ReviewGateState.ts` at the start of this feature. No production file imports it.
5. The cases E2E-1 and E2E-2 pass on the unchanged code. This task changes no production file.
**Verification:** Run `npx jest src/__tests__/unit/cli/review-compat.e2e.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 1.2 Version 2 of the gate state and its new fields
**Covers:** NFR-1, NFR-2, D-1
**Dependencies:** 1.1
**TDD:** required
**Affected artifacts:** src/application/services/ReviewGateState.ts, src/__tests__/unit/review/ReviewGateState.test.ts
**Acceptance criteria:**
1. The reader accepts `review_gates.version` 1 and 2. A write sets 2 when its result has a field of the design section "State added to `spec.json`", and it never sets 1 again.
2. Each of these fields has a strict schema with its limits: `task_e2e`, `rules`, `time_limit_minutes`, `fallback`, `runs`, `recorded`, `line`, `owes_full`, the finding states `follow-up`, `accepted`, and `directed`, and the finding fields `late`, `reason`, `via`, `match`, `confirmed_by`, and `from`. The five new record kinds of the event index come with their payload schemas in task 1.4.
3. Version 1 with a new field, and version 2 with no new field, give `StateInvariantViolation`. An unknown key, a wrong type, and a value above its limit give the same error for each new field.
4. A state with no new field keeps version 1, and a rewrite of it is byte-identical.
5. The copy of the 7.2.1 reader of task 1.1 rejects a state with a marker, with the text `review_gates version 2 is not supported`, and it accepts a state that the new reader wrote with no marker.
6. No code sets a new field in this task, so each existing test passes with no change.
**Verification:** Run `npx jest src/__tests__/unit/review/ReviewGateState.test.ts`, then `npx jest src/__tests__/unit/review`, then `npx tsc --noEmit` and `npm run lint`.

### 1.3 Clock port and the clock offset
**Covers:** FR-4, NFR-4, D-2
**Dependencies:** none
**TDD:** required
**Affected artifacts:** src/domain/ports.ts, src/infrastructure/adapters/SystemClockAdapter.ts, src/infrastructure/di/types.ts, src/infrastructure/di/container.ts, src/application/services/ReviewRoundService.ts, src/__tests__/unit/review/Clock.test.ts
**Acceptance criteria:**
1. The port `Clock` has the method `now()`. The bound clock is the system time plus an offset.
2. The server reads `SDD_CLOCK_OFFSET_MS` one time at its start. It accepts an integer from 0 to 86,400,000. For another value it writes one warning line to stderr and uses 0.
3. `ReviewRoundService` takes the timestamp of each record from the clock. When the offset is not 0, each result of `sdd-review-round` has `clockOffsetMs`.
4. No tool field changes the clock. With the offset 0, each existing test passes with no change.
**Verification:** Run `npx jest src/__tests__/unit/review/Clock.test.ts`, then `npx jest src/__tests__/unit/review/ReviewRoundService.open-record.test.ts`, then `npx jest src/__tests__/unit/evidence/container-wiring.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 1.4 Records of a rules-2 cycle
**Covers:** NFR-2, D-1, D-8, D-10
**Dependencies:** 1.2
**TDD:** required
**Affected artifacts:** src/application/services/ReviewEventStore.ts, src/application/services/ReviewSections.ts, src/application/services/ReviewGateState.ts, src/__tests__/unit/review/ReviewEventStore.test.ts, src/__tests__/unit/review/ReviewSections.test.ts, src/__tests__/unit/review/ReviewGateState.test.ts
**Acceptance criteria:**
1. The event index and the store get the record kinds `replacement`, `outcome`, `findings`, `responses`, and `sections` in one change, so that the types stay complete. Each kind has a strict payload schema with the content of D-5 item 5, D-9 item 12, and D-10 item 7. An index with one of these kinds needs version 2.
2. A `verdicts` entry can hold `facts` with the strict form of D-8 and the reason of D-5. An input record of a rules-2 cycle holds `line`, `mode`, the limits, `deadline`, the count of lines, the SHA-256 of each earlier artifact, and record names in place of lists.
3. One function splits a list into records of at most 1 MiB. Tests use 480 responses with a reason of 1,000 and a cited path of 500 characters of 3-byte text, and the section list of a text with 1,048,576 characters and a heading in every line.
4. `ReviewSections` has the long key rule of D-10 item 8, the section list of a spec above the index limits, and the resolution of a location with stored sections and the count of lines. The first line, a middle line, and the last line each give their section. The line after the last line gives no section.
5. The redaction exemptions apply only to the fields that a record schema defines. Below `verdict` the store redacts each text at each depth and each key name below a lenient key. A test puts a credential into `caused_by.argv`, into a nested list, and into a key name, and finds it in no stored byte.
6. A copy of a statement or of a proposed change is redacted and then cut at 20,000 characters, and the entry gets `source` (D-10 item 11). A `verdicts` record is never cut.
7. Each record of a legacy cycle keeps its form, and the existing store tests pass with no change.
**Verification:** Run `npx jest src/__tests__/unit/review/ReviewEventStore.test.ts`, then `npx jest src/__tests__/unit/review/ReviewSections.test.ts`, then `npx jest src/__tests__/unit/review`, then `npx tsc --noEmit` and `npm run lint`.

### 2.1 The `reviewRounds` section of the user config
**Covers:** FR-1, FR-4, NFR-1, D-3
**Dependencies:** 1.1
**TDD:** required
**Affected artifacts:** src/cli/model-role-config.ts, src/__tests__/unit/cli/model-role-config.test.ts, src/__tests__/unit/cli/review-guidance.e2e.test.ts
**Acceptance criteria:**
1. The config schema has the optional section `reviewRounds` with `fallback.t3Code`, `fallback.orca`, `timeLimitMinutes.spec`, and `timeLimitMinutes.code`, with the forms of D-3. An empty section and a `fallback` with no entry are config errors.
2. A time limit that is not an integer from 10 to 180 is a config error. A fallback `name` that is equal to the name of an `approvalConsensus` reviewer of the same orchestrator is a config error at `reviewRounds.fallback.<orchestrator>.name`.
3. Each error message names the field and never its value. The new keys are in the list of permitted key names of the formatter.
4. The loader gives one warning for each `planner`, `architect`, `implementer`, or `reviewer` route and each `approvalConsensus` reviewer of the same orchestrator with the model of the fallback after `normalizeModel`. The exit code stays 0.
5. The loaded config gives the provider of the fallback from `providerInstanceId`, then `driverKind`, or `agent` for Orca. An Orca entry with no `model` is valid.
6. A config with no `reviewRounds` gives the same routes, warnings, and exit code as before.
7. The cases E2E-3 and E2E-4 pass.
**Verification:** Run `npx jest src/__tests__/unit/cli/model-role-config.test.ts`, then `npm run build`, then `npx jest src/__tests__/unit/cli/review-guidance.e2e.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 2.2 Fallback note and time limit note in the rendered Skills
**Covers:** FR-1, FR-11, NFR-3, D-3
**Dependencies:** 2.1
**TDD:** required
**Affected artifacts:** src/cli/tool-support/orchestrator-notes.ts, src/cli/tool-support/target-installer.ts, src/cli/model-role-config.ts, src/__tests__/unit/cli/orchestrator-notes.test.ts, src/__tests__/unit/cli/target-skill-renderer.test.ts, src/__tests__/unit/cli/review-guidance.e2e.test.ts
**Acceptance criteria:**
1. A fallback note is rendered into `sdd-requirements`, `sdd-design`, `sdd-tasks`, and `sdd-implement` for each orchestrator that the `orchestrator` setting permits and that has an entry. It holds the entry as JSON and the rule of D-3 item 4. Tests cover T3 Code, Orca, and `auto` with both entries.
2. With no entry, or with `orchestrator: none`, no fallback note is rendered.
3. A time limit note is rendered into the same four Skills on every host when its value is set: the `spec` value for the three phase Skills and the `code` value for `sdd-implement`.
4. The size check of a note has the limit 1,280 bytes and names the field and the two byte counts. The other limits of the config keep a valid entry below this limit, so unit tests call the check with notes of 1,280 and 1,281 bytes, and the config loader with a lower limit. The largest valid entry gives a note of at most 1,280 bytes.
5. With no `reviewRounds`, each rendered file is equal to the stored render baseline.
6. The case E2E-5 passes.
**Verification:** Run `npx jest src/__tests__/unit/cli/orchestrator-notes.test.ts`, then `npx jest src/__tests__/unit/cli/target-skill-renderer.test.ts`, then `npx jest src/__tests__/unit/cli/model-role-config.test.ts`, then `npm run build`, then `npx jest src/__tests__/unit/cli/review-guidance.e2e.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 3.1 Cycle rules: lines, review modes, fallback, and time limit at `open`
**Covers:** FR-2, FR-4, FR-5, FR-6, D-4, D-7
**Dependencies:** 1.2
**TDD:** required
**Affected artifacts:** src/application/services/ReviewCycle.ts, src/__tests__/unit/review/rules2-cycle.ts, src/__tests__/unit/review/ReviewCycle.rules2-open.test.ts
**Acceptance criteria:**
1. The `open` event has the optional value `rules: 2`. With it, round 1 of a cycle with zero rounds stores the marker, gives each reviewer its `line`, and sets `owes_full` to true. With no value, the result is the one of 7.2.1.
2. Round 1 of a rules-2 cycle stores `time_limit_minutes`, with the default 30 for a spec type and 45 for `code`, and the `fallback`. `fallback` or `timeLimitMinutes` in a later round or in a legacy cycle gives `InvalidParams`.
3. One function gives the first problem of the fallback for a reviewer R, in the order of D-4 item 2, with `normalizeModel` for each comparison. The result of round 1 has the state `ready` or `not usable`, the reason, and `replaces` when the fallback cannot replace each active reviewer.
4. With no independent candidate and a fallback with none of the problems 2, 3, and 5, the fallback is the only reviewer of round 1, with line 1 and `used` with the reason `no-independent-reviewer`. In every other case with no independent candidate, the error is `NoIndependentReviewer`.
5. One function gives the review mode of a line from `owes_full` and the comparison status (D-7 items 1 and 2). A test covers each pair of the two values.
6. `open` stores `started_at` and `deadline` for each dispatched reviewer from the time of the context.
7. `rules2-cycle.ts` makes a rules-2 cycle for unit tests. The existing tests of `ReviewCycle` pass with no change.
**Verification:** Run `npx jest src/__tests__/unit/review/ReviewCycle.rules2-open.test.ts`, then `npx jest src/__tests__/unit/review`, then `npx tsc --noEmit` and `npm run lint`.

### 3.2 Verdict contract of a rules-2 cycle
**Covers:** FR-5, FR-6, FR-7, NFR-2, D-8, D-10
**Dependencies:** 1.2
**TDD:** required
**Affected artifacts:** src/application/services/ReviewVerdict.ts, src/__tests__/unit/review/ReviewVerdict.rules2.test.ts
**Acceptance criteria:**
1. The verdict check takes the mode, the limits, the changed parts, a section resolver, the follow-ups that the reviewer can confirm, and a resolver for a section of an earlier artifact. It applies the 11 checks of D-8 in their order.
2. The limits are 30 blocking findings, 12 other findings, and 24,576 characters for `full`, and 12, 12, and 8,192 for `fix`. A verdict above a limit is malformed and is not cut.
3. `complete` is necessary as a boolean in the mode `full`. `confirms` holds at most 200 IDs with no repeated ID, and each one must be in the list of the reviewer.
4. `caused_by`, `unusual_events`, `scenario`, `conflicts_with`, and `late_reason` accept each JSON value. `reproduction` and `unconfirmed` accept each JSON value for a late code finding only. For a code finding that is not late, the 7.2.1 rule for a behavioral finding applies. Tests use a behavioral finding with no `reproduction`, one with a number as `reproduction`, and one with a text as `unconfirmed`: each one is valid when it is late, and malformed in a changed path.
5. `approve` with a `confirms` value is valid. `reject` is valid with a blocking finding, a `maintained` answer, or a `confirms` value.
6. For each finding, the check returns the facts of D-8: `scope`, `evidence`, `part_sha256`, and `line` for code. It computes them on the text that the reviewer sent.
7. The answer of the third model has the limit 131,072 characters in a rules-2 cycle.
8. A verdict of a legacy cycle gets the checks of 7.2.1, and the existing verdict tests pass with no change.
**Verification:** Run `npx jest src/__tests__/unit/review/ReviewVerdict.rules2.test.ts`, then `npx jest src/__tests__/unit/review/ReviewVerdict.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 3.3 Late rule: classification at the close of a round
**Covers:** FR-5, FR-6, FR-7, D-9
**Dependencies:** 1.2
**TDD:** required
**Affected artifacts:** src/application/services/ReviewLateRule.ts, src/__tests__/unit/review/ReviewLateRule.test.ts
**Acceptance criteria:**
1. The pure module takes the valid verdicts of one round with their line, mode, sent result, `complete`, answers, `confirms` values, finding kinds, and facts, and the follow-ups of the cycle.
2. It orders the verdicts by line and gives each new finding the next cycle ID. A property test permutes the input order and gets the same result.
3. A new blocking finding of a full review is `open`. For a fix review, the first rule of D-9 item 3 that applies gives `open`, `open` with `via: caused-by`, `open` with `late: true`, or `follow-up` with the reason `not-reproduced` or `unusual-events`.
4. Each `confirms` value makes its follow-up `open` with `confirmed_by`. The owner is the active reviewer of the line that raised it, or the first confirming reviewer when that line has no active reviewer.
5. Two new follow-ups of two lines at the same place are a possible match: the same section, or the same path with lines at most 20 apart. Tests use lines 20 and 21 apart. Each one stores all its matches, at most 36. A test has four lines with 12 follow-ups each at one place.
6. The counted result follows the table of D-9 item 8. The marks follow D-9 item 9 and do not depend on the row order: a full `approve` with `complete: false` and a `confirms` value gets both marks.
7. The module returns the data of the `outcome` record of D-9 item 12.
**Verification:** Run `npx jest src/__tests__/unit/review/ReviewLateRule.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 3.4 Handoff of a rules-2 cycle
**Covers:** FR-5, FR-6, FR-7, FR-10, NFR-3, D-10
**Dependencies:** 1.2
**TDD:** required
**Affected artifacts:** src/application/services/ReviewHandoff.ts, src/__tests__/unit/review/ReviewHandoff.rules2.test.ts
**Acceptance criteria:**
1. The handoff of a full review has the text of D-10 item 1 for the mode, the meaning of `complete`, and the limits 30, 12, and 24,576. When the mode is `full` because no comparison is available, one sentence states this.
2. The handoff of a fix review tells the reviewer to check the open findings and the changed parts and not to read the complete subject again. It states the late-finding rule, the evidence keys of the review type, the meaning of an unusual event, and the limits 12, 12, and 8,192.
3. The handoff of a replacement names the reviewer that it replaces and permits it to read the complete subject for context.
4. The text tells the reviewer where the follow-ups of other reviewers are and how to use `confirms`. For a line that owes a match decision, it names every matching follow-up, at most 36.
5. The handoff of the type `tasks` asks for each e2e case that needs work of a task that is not its owner task and not a dependency of it.
6. The text lists at most 150 open finding IDs, and the changed parts get the space that remains. A test with 150 open findings, 36 matches, and 10,000 changed parts gives at most 8,192 characters with all 36 IDs.
7. The adviser handoff of a rules-2 cycle states the limit 131,072, and with 600 IDs it has at most 8,192 characters.
8. The handoff of a legacy cycle is byte-identical to the one of 7.2.1.
**Verification:** Run `npx jest src/__tests__/unit/review/ReviewHandoff.rules2.test.ts`, then `npx jest src/__tests__/unit/review/ReviewHandoff.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 3.5 Cycle rules: record in parts, close of a round, and replacement
**Covers:** FR-2, FR-3, FR-4, FR-5, FR-8, D-4, D-5, D-7, D-9
**Dependencies:** 3.1, 3.3
**TDD:** required
**Affected artifacts:** src/application/services/ReviewCycle.ts, src/__tests__/unit/review/ReviewCycle.rules2-record.test.ts
**Acceptance criteria:**
1. In a rules-2 cycle, the `record` event has 1 or more entries of reviewers that owe an entry. The module checks every entry before a change. An entry of a reviewer that owes none, and a repeated reviewer, give `InvalidParams`.
2. A valid verdict is held: the reviewer goes into `recorded`, and no finding changes before the close.
3. An unavailable reviewer with a usable fallback is replaced with the steps of D-5 item 5. In every other case it waits for the human choice. A test covers each problem of D-4 item 2 at the time of the replacement. A fallback that is unavailable is a waiting reviewer.
4. `open` replaces the first active reviewer that lost its independence and has a usable fallback, with the reason `not-independent`. Each other lost reviewer waits, as in 7.2.1.
5. The round closes when no reviewer owes an entry. The close applies the result of the late rule of task 3.3, the answers, the counted approvals, and `owes_full` (D-7 item 3). With a waiting reviewer the state is `awaiting-choice`.
6. The latest full review of a line decides. A test has `complete: true` in round 1, no available comparison in round 3, and `complete: false` there: the line gets a full review in round 4. A replacement continues its line in the mode `fix` when the line does not owe a full review.
7. Consensus needs `owes_full` false for each active reviewer. A reviewer whose line owes a match decision is due in the next round (D-9 item 7). This rule starts no round.
8. A reviewer that the human names in `choose` takes `line`, `owes_full`, and `last_verdict_round` of the reviewer that it replaces.
9. `stop` in an open round closes the round with the held verdicts and then sets `escalated`. `decide` and `approve` in an open round with a held verdict give `ReviewRoundConflict`.
10. A table test shows that each order of two verdicts and one report gives the same state after the close. A legacy cycle keeps each transition of 7.2.1.
**Verification:** Run `npx jest src/__tests__/unit/review/ReviewCycle.rules2-record.test.ts`, then `npx jest src/__tests__/unit/review`, then `npx tsc --noEmit` and `npm run lint`.

### 3.6 Cycle rules: follow-up decisions and a new cycle
**Covers:** FR-8, D-11
**Dependencies:** 3.5
**TDD:** required
**Affected artifacts:** src/application/services/ReviewCycle.ts, src/__tests__/unit/review/ReviewCycle.follow-ups.test.ts
**Acceptance criteria:**
1. The event `follow-up` has 1 to 1,000 decisions for findings in the state `follow-up` of any cycle of the review type. A wrong or repeated reference, an empty list, and a decision of the other review type give `InvalidParams`. An open round gives `ReviewRoundConflict`.
2. `accepted` gives the final state `accepted`. `must-change` and `must-fix` give `directed` and one required fix `H<n>` with `from` in the current cycle, at most 1,000 in a cycle.
3. After a directed follow-up in the state `consensus`, the state is `in-review` with fewer than 5 rounds, and `escalated` in every other case.
4. The state of the newest required fix decides about its follow-up, as the table of D-11 item 6 states, in the same change. A test covers each row of the table.
5. `start-cycle` carries each required fix with `from` and the state `required` into the new cycle, with the same `from` and base content.
6. A human approval changes each pending follow-up of every cycle to `accepted`, also in the state `consensus` and in a cycle with zero rounds. `confirm` changes each follow-up in the state `follow-up` to `accepted`.
7. One function tells whether a review type has a pending follow-up, as D-11 defines `pending`.
**Verification:** Run `npx jest src/__tests__/unit/review/ReviewCycle.follow-ups.test.ts`, then `npx jest src/__tests__/unit/review`, then `npx tsc --noEmit` and `npm run lint`.

### 4.1 `open` of a rules-2 cycle in the service
**Covers:** FR-5, FR-6, FR-10, NFR-2, D-7, D-10
**Dependencies:** 1.3, 1.4, 3.1, 3.4
**TDD:** required
**Affected artifacts:** src/application/services/ReviewRoundService.ts, src/application/services/ReviewRules.ts, src/infrastructure/di/types.ts, src/infrastructure/di/container.ts, src/__tests__/unit/review/gated-project.ts, src/__tests__/unit/review/ReviewRoundService.rules2-open.test.ts
**Acceptance criteria:**
1. `ReviewRules` holds the rules of a new cycle, 1 or 2. Its bound value is 1 in this task. A unit test binds the value 2.
2. With the value 2, `open` of round 1 passes `rules: 2` and the time of the clock to the cycle module. `open` of a legacy cycle never passes `rules: 2`.
3. `open` of a rules-2 round writes the input record with no list, and the `findings`, `responses`, `changes`, and `sections` records of D-10 items 7 to 10. Each response is stored one time.
4. The entry of each reviewer has `line`, `mode`, the limits, and the names of its records. The mode comes from `owes_full` and the comparison. An equal subject key gives an available comparison with zero changed parts.
5. Each handoff is the text of task 3.4 for the mode of its reviewer, and it names the input record.
6. A service test opens round 5 with 480 disputed findings of the largest size, and each record is below its limit. Another test uses a spec with 5,001 headings and reads the `sections` records.
7. With the bound value 1, each existing test passes with no change.
**Verification:** Run `npx jest src/__tests__/unit/review/ReviewRoundService.rules2-open.test.ts`, then `npx jest src/__tests__/unit/review`, then `npx tsc --noEmit` and `npm run lint`.

### 4.2 `record` and the close of a rules-2 round in the service
**Covers:** FR-3, FR-5, FR-6, FR-7, NFR-2, D-5, D-8, D-9, D-10, D-12
**Dependencies:** 3.2, 3.5, 4.1
**TDD:** required
**Affected artifacts:** src/application/services/ReviewRoundService.ts, src/__tests__/unit/review/ReviewRoundService.rules2-record.test.ts
**Acceptance criteria:**
1. `record` of a rules-2 round accepts 1 or more entries. An `unavailable` entry needs a `reason` of D-5: `provider-refused`, `run-failed`, or `no-verdict`. The reason `time-limit` comes with task 4.4 and gives `InvalidParams` before it. `reason` in a legacy cycle gives `InvalidParams`.
2. It checks each verdict with task 3.2. It takes the mode, the limits, the changed parts, the sections, the count of lines, and the list of follow-ups from the records of the round, never from the present state or from a newer revision.
3. For `conflicts_with` with a phase, the service reads the approved artifact of that phase and accepts it only with the SHA-256 that the input record stores.
4. The service stores each valid verdict with its facts in a `verdicts` record. At the close it reads the facts of each verdict of the round, calls the late rule, and writes one `outcome` record.
5. Each later reader takes the cycle IDs and the statements from the `outcome` and `verdicts` records: the next `open`, `summary`, and the input of the third model.
6. `summary` adds `mode`, `counted`, and the marks to each result, `notComplete`, and `via: caused-by` and `late` for an open finding.
7. The third-model calls of a rules-2 cycle use the list records and the limit of task 3.2. A test records an answer with 600 positions `agree-with-reviewer` and reasons of 150 characters.
8. Service tests for the evidence of a late spec finding:
   - A `scenario.start` with 500 characters and one with 501 characters. Each one ends with a short credential whose redaction makes the text longer. The server state is loaded again before the last `record` call. The first finding is `open`, and the second one is a follow-up.
   - A design fix review with an approved requirements artifact of more than 5,000 headings. A late finding with `conflicts_with: requirements:FR-1` and `unusual_events` 0 is `open`.
   - A fix review of an unchanged requirements artifact with 5,001 headings: `conflicts_with: FR-2` for a finding in FR-1, two findings on two lines of FR-1, the last line, and the line after it. The results are the same when a newer revision added or removed lines before `record`.
9. A service test sends a finding text of 24,000 characters through the next `open`, and the entry names its `source`.
10. Service tests use long section IDs, one time below and one time above 5,000 headings. Two IDs of 350,000 digits differ only in the last digit; a finding names each of them with `line:<number>`, because such a key does not fit in a verdict. Two IDs of 200 digits differ in the same way, and a finding names each of them by its key. `open` succeeds, each record is below its limit, and each finding resolves to its own section.
11. With the bound value 1, each existing test passes with no change.
**Verification:** Run `npx jest src/__tests__/unit/review/ReviewRoundService.rules2-record.test.ts`, then `npx jest src/__tests__/unit/review`, then `npx tsc --noEmit` and `npm run lint`.

### 4.3 The switch: each new cycle is a rules-2 cycle
**Covers:** FR-5, FR-6, FR-7, FR-10, NFR-1, NFR-2, NFR-4, D-1, D-8, D-9, D-10
**Dependencies:** 4.2
**TDD:** required
**Affected artifacts:** src/application/services/ReviewRoundService.ts, src/application/services/ReviewRules.ts, src/infrastructure/di/types.ts, src/infrastructure/di/container.ts, src/infrastructure/mcp/sddToolDefinitions.ts, docs/OPTIMIZATION-v7.md, src/__tests__/unit/review/gated-project.ts, src/__tests__/unit/cli/gated-runtime.ts, src/__tests__/unit/review/ReviewRoundService.open-record.test.ts, src/__tests__/unit/review/ReviewRoundService.later-rounds.test.ts, src/__tests__/unit/review/ReviewRoundService.human.test.ts, src/__tests__/unit/review/ReviewRoundService.code.test.ts, src/__tests__/unit/review/ReviewRoundService.human-code.test.ts, src/__tests__/unit/review/ReviewRoundService.advice.test.ts, src/__tests__/unit/review/ReviewRoundService.redaction.test.ts, src/__tests__/unit/review/ReviewApproval.test.ts, src/__tests__/unit/review/GateService.fix.test.ts, src/__tests__/unit/review/Completion.recheck.test.ts, src/__tests__/unit/review/GateStatus.spec.test.ts, src/__tests__/unit/runtime/SDDToolAdapter.inventory.test.ts, src/__tests__/unit/runtime/entrypoints.stdio.test.ts, src/__tests__/unit/cli/documentation-consistency.test.ts, src/__tests__/unit/cli/review-rounds.e2e.test.ts, src/__tests__/unit/cli/code-review.e2e.test.ts, src/__tests__/unit/cli/review-gates.e2e.test.ts, src/__tests__/unit/cli/review-compat.e2e.test.ts, src/__tests__/unit/cli/review-fix-rounds.e2e.test.ts
**Acceptance criteria:**
1. Round 1 of each cycle and each `start-cycle` call make a rules-2 cycle. The rules binding of task 4.1 is removed. A cycle with one or more rounds and no marker stays a legacy cycle.
2. The first write of a marker sets `review_gates.version` to 2.
3. The tool definition of a `verdicts` entry names `reason`, and the size of `tools/list` is measured again.
4. An existing test that opens round 1 through the service or the runtime sends `complete: true` in each full review, and `reason` in each `unavailable` entry of a rules-2 cycle. `gated-project.ts` and `gated-runtime.ts` give `complete: true` by default.
5. An existing test of a rule that only a legacy cycle has now runs on a legacy cycle: the limit 12 in a round 1, `late_reason`, and the form of the `input` and `verdicts` records. A unit test makes the legacy cycle with a helper of `gated-project.ts`, and an e2e test uses the stored feature of task 1.1. No such assertion is removed.
6. The completion summary of this task lists each changed assertion with its file.
7. The cases E2E-1 and E2E-2 still pass, and the cases E2E-8 to E2E-21 and E2E-57 pass.
**Verification:** Run `npx jest src/__tests__/unit/review/ReviewRoundService.open-record.test.ts`, then `npx jest src/__tests__/unit/review`, then `npx jest src/__tests__/unit/runtime`, then `npm run build`, then `npx jest src/__tests__/unit/cli/review-fix-rounds.e2e.test.ts`, then `npx jest src/__tests__/unit/cli/documentation-consistency.test.ts`, then `npm run test:e2e`, then `npx tsc --noEmit` and `npm run lint`.

### 4.4 Fallback, time limit, and replacement through the tool
**Covers:** FR-2, FR-3, FR-4, FR-5, FR-7, NFR-1, NFR-2, NFR-4, D-4, D-5, D-10, D-12
**Dependencies:** 4.3
**TDD:** required
**Affected artifacts:** src/application/services/ReviewRoundService.ts, src/application/services/WorkflowEngineService.ts, src/application/services/GateStatus.ts, src/application/services/WorkflowErrors.ts, src/infrastructure/mcp/sddToolDefinitions.ts, docs/OPTIMIZATION-v7.md, src/__tests__/fixtures/message-contract-baseline.json, src/__tests__/unit/review/ReviewRoundService.fallback.test.ts, src/__tests__/unit/review/GateStatus.spec.test.ts, src/__tests__/unit/runtime/SDDToolAdapter.inventory.test.ts, src/__tests__/unit/runtime/entrypoints.stdio.test.ts, src/__tests__/unit/cli/documentation-consistency.test.ts, src/__tests__/unit/cli/review-fallback.e2e.test.ts
**Acceptance criteria:**
1. The tool accepts `fallback` and `timeLimitMinutes` in `open`. A credential in the name, the provider, or the model of the fallback is rejected, as for `reviewers`.
2. The result of `open` has the state of the fallback and one `deadline` for each handoff.
3. `record` accepts the reason `time-limit`. Before the stored deadline it gives the new error `ReviewDeadlineNotReached` with the reviewer and the deadline, and no change. A valid verdict after the deadline is accepted.
4. A replacement writes the `replacement` record and returns `replacement` and one handoff with a deadline for the fallback. The handoff cites the `replacement` record. `open` does the same for a reviewer that lost its independence.
5. The entry of the fallback names the same `findings`, `responses`, and `changes` records as the entry of the replaced reviewer, and no list is stored again. Service tests replace a reviewer in a round after a finding text of 24,000 characters, where the entry keeps the `source`, and in round 5 with 480 disputed findings of the largest size, where each record is below its limit.
6. The result names each reviewer that owes an entry and each waiting reviewer with the reason of the fallback.
7. `stop` in an open round closes it with the held verdicts. `decide` and `sdd-approve` in an open round with a held verdict give `ReviewRoundConflict` and no change.
8. `summary` adds `replacements` and `held`. Status shows, for an open round, each deadline, the reviewers that owe an entry, the waiting reviewers, the fallback with its state, and the replacements. The values are the same after a restart.
9. A cycle with 4 reviewers that always reject, 5 rounds, and one replacement stores 21 reviewer runs.
10. The cases E2E-6, E2E-7, E2E-22 to E2E-34, and E2E-58 pass.
**Verification:** Run `npx jest src/__tests__/unit/review/ReviewRoundService.fallback.test.ts`, then `npx jest src/__tests__/unit/review`, then `npx jest src/__tests__/unit/runtime`, then `npx jest src/__tests__/unit/workflow`, then `npm run build`, then `npx jest src/__tests__/unit/cli/review-fallback.e2e.test.ts`, then `npx jest src/__tests__/unit/cli/documentation-consistency.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 4.5 Follow-up list through the tool
**Covers:** FR-7, FR-8, FR-11, NFR-2, D-11, D-12, D-16
**Dependencies:** 3.6, 4.4
**TDD:** required
**Affected artifacts:** src/application/services/ReviewRoundService.ts, src/application/services/WorkflowEngineService.ts, src/application/services/GateCompletion.ts, src/application/services/GateStatus.ts, src/application/services/GuideCatalog.ts, src/infrastructure/mcp/sddToolDefinitions.ts, docs/OPTIMIZATION-v7.md, skills/sdd-model-setup/references/review-rounds.md, src/__tests__/fixtures/message-contract-baseline.json, src/__tests__/unit/review/ReviewRoundService.follow-ups.test.ts, src/__tests__/unit/review/ReviewRoundService.open-record.test.ts, src/__tests__/unit/review/ReviewApproval.test.ts, src/__tests__/unit/review/Completion.test.ts, src/__tests__/unit/review/GateStatus.gates.test.ts, src/__tests__/unit/runtime/SDDToolAdapter.inventory.test.ts, src/__tests__/unit/runtime/entrypoints.stdio.test.ts, src/__tests__/unit/cli/documentation-consistency.test.ts, src/__tests__/unit/cli/review-guidance-text.test.ts, src/__tests__/unit/cli/review-fix-rounds.e2e.test.ts
**Acceptance criteria:**
1. The tool has the action `follow-up` with `decisions`. A `finding` is an ID of the current cycle or a reference `c<cycle>:<ID>`. The call writes one `decision` record with the source `follow-up`.
2. A service test settles 1,152 follow-ups of six cycles in two calls, and the gate stays closed after the first call.
3. A human approval of a spec phase accepts each pending follow-up of every cycle of the phase in the write of the approval, and stores them in a `decision` record. A delegated approval with a pending follow-up gives `ReviewConsensusMissing` with the condition `follow-ups`.
4. A code review consensus satisfies the gate only when no code cycle has a pending follow-up. `finish` then gives `GateNotSatisfied` with the reason `a follow-up of the code review is not accepted`. The `follow-up` call that settles the last one completes the feature when every other gate is satisfied. `confirm` stores the follow-ups that it accepts in its record.
5. `summary` adds `followUps` for all cycles of the review type, with the fields of D-12 item 1, which include `possibleMatch`. Status adds `followUps` and `acceptedFollowUps`. Both exist for a review type with one or more rules-2 cycles, also directly after `start-cycle` and in an open round after a restart.
6. The guide catalog has the new key `follow-ups` for the section "Follow-up list". This task writes this section into `review-rounds.md` in the same change, because each guide must name a section that exists. The test of the guide catalog permits 17 entries and keeps its limit of 200 bytes for each entry.
7. A code review in the state `consensus` with a finding in the state `follow-up` gets this guide, the next action `review-follow-ups`, and the gate state `open`.
8. The output of a review type with only legacy cycles is equal to the stored result of task 1.1.
9. The cases E2E-35 to E2E-40 and E2E-54 to E2E-56 pass.
**Verification:** Run `npx jest src/__tests__/unit/review/ReviewRoundService.follow-ups.test.ts`, then `npx jest src/__tests__/unit/review`, then `npx jest src/__tests__/unit/runtime`, then `npx jest src/__tests__/unit/cli/review-guidance-text.test.ts`, then `npm run build`, then `npx jest src/__tests__/unit/cli/review-fix-rounds.e2e.test.ts`, then `npx jest src/__tests__/unit/cli/review-compat.e2e.test.ts`, then `npx jest src/__tests__/unit/cli/documentation-consistency.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 5.1 Covering form, run storage, and the completion rule
**Covers:** FR-9, D-13, D-14
**Dependencies:** 1.2
**TDD:** required
**Affected artifacts:** src/application/services/TaskE2ECheck.ts, src/__tests__/unit/workflow/TaskCoveringRun.test.ts
**Acceptance criteria:**
1. One function tells which mapped test files of a task an argv covers for a given regression command: form a, form b with and without `--`, and nothing for every other argv. In form b each path starts with a letter, a digit, `.`, or `_` and is the `Test file` text of a case of the task. The same function reads a command text that is joined with single spaces.
2. Tests cover the command alone, a path that starts with `-`, a path of another task, an extra argument, and `node --version <mapped file>`.
3. One function gives the mapped test files of a task from the acceptance regression map and the deferred cases. A file with only deferred cases is not in the result.
4. One function adds a run record to the runs of a task: the newest run of a file replaces the earlier one, and a record with no file is removed. Tests use a second run of one of two files, and 100 single runs of 100 files, which give 100 records.
5. One pure function decides the completion. It takes the current regression command, the files with their SHA-256 values, the stored runs, the completion run, the evidence mode, whether a verify command is configured, the two trees, and whether the task has a GREEN record. It returns the missing files and the files with no covering run, with the rules of D-14 items 4 to 8.
6. This function reads the argv of each stored run and of the completion run with the function of criterion 1 and the current regression command. A stored run of an earlier command therefore covers no file, also when its files, its tree, and its task state are the same.
**Verification:** Run `npx jest src/__tests__/unit/workflow/TaskCoveringRun.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 5.2 The actions `record-e2e` and `defer-e2e`
**Covers:** FR-9, NFR-1, NFR-2, D-1, D-13
**Dependencies:** 5.1
**TDD:** required
**Affected artifacts:** src/application/services/WorkflowEngineService.ts, src/application/services/TaskE2ECheck.ts, src/application/services/WorkflowErrors.ts, src/infrastructure/mcp/sddToolDefinitions.ts, src/adapters/cli/SDDToolAdapter.ts, docs/OPTIMIZATION-v7.md, src/__tests__/fixtures/message-contract-baseline.json, src/__tests__/unit/workflow/WorkflowEngineService.covering-run.test.ts, src/__tests__/unit/runtime/SDDToolAdapter.inventory.test.ts, src/__tests__/unit/runtime/entrypoints.stdio.test.ts, src/__tests__/unit/cli/documentation-consistency.test.ts, src/__tests__/unit/cli/task-e2e-check.e2e.test.ts
**Acceptance criteria:**
1. The write that stores the tasks approval of a gated feature adds `task_e2e` with no run and no deferred case. A feature with a stored tasks approval of version 7.2.1 gets no `task_e2e`.
2. `sdd-spec-impl` has the action `record-e2e`. It needs a feature with `task_e2e`, a task in the state `in-progress`, `red-observed`, or `green-observed`, and an argv with a covering form.
3. In verified mode the server runs the command under the evidence-run lock with the time limit `evidence.regressionTimeoutMs`. It stores a run only when the exit code is 0, each covered file has the same SHA-256 before and after, and the tree is the same when both observations are bound.
4. In self-reported mode the action accepts `evidence` with the exit code 0 and a command text with a covering form, and it stores the source `caller`. In verified mode `evidence` is rejected as in 7.2.1.
5. `sdd-spec-impl` has the action `defer-e2e` with `cases` and `reason`. Each case has the owner task of the call, and the task is not complete. The reason is redacted before it is stored or returned.
6. Each stored call raises the implementation revision by 1. Each failure has the error of D-13 and stores nothing. `E2ETestMissing` is a new error code.
7. The cases E2E-41 and E2E-42 pass.
**Verification:** Run `npx jest src/__tests__/unit/workflow/WorkflowEngineService.covering-run.test.ts`, then `npx jest src/__tests__/unit/workflow`, then `npx jest src/__tests__/unit/runtime`, then `npm run build`, then `npx jest src/__tests__/unit/cli/task-e2e-check.e2e.test.ts`, then `npx jest src/__tests__/unit/cli/documentation-consistency.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 5.3 Completion check of an owner task and its status
**Covers:** FR-9, NFR-1, NFR-4, D-12, D-13, D-14
**Dependencies:** 5.2
**TDD:** required
**Affected artifacts:** src/application/services/WorkflowEngineService.ts, src/application/services/TaskE2ECheck.ts, src/application/services/GateStatus.ts, src/application/services/WorkflowErrors.ts, src/__tests__/fixtures/message-contract-baseline.json, src/__tests__/unit/workflow/WorkflowEngineService.completion-check.test.ts, src/__tests__/unit/review/gated-project.ts, src/__tests__/unit/review/GateStatus.gates.test.ts, src/__tests__/unit/cli/gated-runtime.ts, src/__tests__/unit/cli/code-review.e2e.test.ts, src/__tests__/unit/cli/review-gates.e2e.test.ts, src/__tests__/unit/cli/task-e2e-check.e2e.test.ts
**Acceptance criteria:**
1. `complete` of an owner task of a feature with `task_e2e` checks the mapped test files of its cases that are not deferred. The check is part of the transition check: it runs before the completion command and again inside the feature lock before the write.
2. After the completion command, the runtime observes the tree again, and the second check uses this tree. The tree in the completion evidence stays the one of 7.2.1.
3. With no configured verify command, a completion run with a covering form and the exit code 0 covers its files, and it uses the time limit `evidence.regressionTimeoutMs`. With a configured verify command, the completion run never covers a file.
4. Each of the two checks reads the present regression command. A stored run counts only when its argv has a covering form for this command (D-13), and with the rules of D-14 items 6 and 7: the source, the SHA-256 of the file, and the tree or the state `green-observed`.
5. A missing file gives the error `E2ETestMissing` with each path. A file with no covering run gives the new error `E2ERunMissing` with each path and the regression command. With no valid command the error is `RegressionCommandMissing`. The task state and the revision do not change.
6. After a completion, `task_e2e.runs` keeps the runs that covered a file, and the completion run with `completion: true` for the files that no stored run covers.
7. Status adds `taskE2e` with each deferred case and the covering runs of each owner task, only for a feature with `task_e2e`. The status of the stored gated feature of task 1.1 is equal to its stored result.
8. The test helpers `gated-project.ts` and `gated-runtime.ts` record the covering run of each owner task. The test in `GateStatus.gates.test.ts` that completes the owner task directly gets the regression command as its evidence. No assertion of an existing test changes for this.
9. A task with no case, a task with only deferred cases, and a task of a feature with no `task_e2e` complete as in 7.2.1.
10. The cases E2E-43 to E2E-50 pass.
**Verification:** Run `npx jest src/__tests__/unit/workflow/WorkflowEngineService.completion-check.test.ts`, then `npx jest src/__tests__/unit/workflow`, then `npx jest src/__tests__/unit/review`, then `npm run build`, then `npx jest src/__tests__/unit/cli/task-e2e-check.e2e.test.ts`, then `npm run test:e2e`, then `npx tsc --noEmit` and `npm run lint`.

### 6.1 Review rules file, Skill texts, and the tasks reference
**Covers:** FR-2, FR-3, FR-4, FR-10, FR-11, NFR-3, D-6, D-15, D-16
**Dependencies:** 2.2, 4.5, 5.3
**TDD:** required
**Affected artifacts:** skills/sdd-model-setup/references/review-rounds.md, skills/sdd-model-setup/SKILL.md, skills/sdd-model-setup/REFERENCE.md, skills/sdd-implement/SKILL.md, skills/sdd-tasks/REFERENCE.md, src/__tests__/unit/cli/fixtures/workflow-skill-render-baseline.json, src/__tests__/unit/cli/review-guidance-text.test.ts, src/__tests__/unit/cli/canonical-assets.test.ts, src/__tests__/unit/cli/review-guidance.e2e.test.ts
**Acceptance criteria:**
1. `review-rounds.md` has the changes of D-16 item 1: the record in parts in "Dispatch", the new sections "Fallback reviewer and time limit" and "E2E check of an owner task" next to the section "Follow-up list" of task 4.5, the follow-ups in "Approval question", "Code review decision", and "Completion", the rule for an approval or a decision while a round is open, the covering run in "Implementation", and the new fields of "Execution report".
2. The same file has the start rules of D-16 item 2 for a spec phase and for code, so that the parent sends `open` with zero independent configured reviewers and a usable fallback.
3. The section "Fallback reviewer and time limit" has the six rules and the table of D-6 with one row for each of the six routes. Before it writes a row with a wake, the task checks the named call in the installed version of that host. A row whose call is not present becomes "Next event" with the reason.
4. `skills/sdd-implement/SKILL.md` has one sentence for the covering run and stays at or below 4,000 bytes. The render baseline gets the new hash of each changed Skill and of no other Skill.
5. `sdd-model-setup` offers the fallback reviewer and the two time limits. Its reference has one YAML example with `reviewRounds`, and this example passes the config check.
6. `skills/sdd-tasks/REFERENCE.md` states the owner task rule of D-15.
7. Each guide key names a section that exists. `canonical-assets.test.ts` passes with its present limits. The task changes this test file only when a list of section names in it needs the new sections.
8. The cases E2E-51 to E2E-53 and E2E-59 pass.
**Verification:** Run `npx jest src/__tests__/unit/cli/review-guidance-text.test.ts`, then `npx jest src/__tests__/unit/cli/canonical-assets.test.ts`, then `npx jest src/__tests__/unit/cli/target-skill-renderer.test.ts`, then `npm run build`, then `npx jest src/__tests__/unit/cli/review-guidance.e2e.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 6.2 Docs and changelog
**Covers:** FR-11, NFR-1, NFR-2, D-6, D-16
**Dependencies:** 6.1
**TDD:** required
**Affected artifacts:** docs/WORKFLOW.md, docs/MODEL-ROUTING.md, docs/QUICK-GUIDE.md, README.md, AGENTS.md, CHANGELOG.md, src/__tests__/unit/cli/documentation-consistency.test.ts
**Acceptance criteria:**
1. `docs/WORKFLOW.md` describes the fallback, the time limit, the review modes, the late-finding rule, the follow-up list, and the e2e check of an owner task. It has the table of D-6 with the same six rows as `review-rounds.md`.
2. `docs/WORKFLOW.md` states the limits of the checks of D-16 item 6, and that an added path does not always make a run smaller.
3. `docs/MODEL-ROUTING.md` describes `reviewRounds` with its keys, limits, warnings, and one example. `docs/QUICK-GUIDE.md`, `README.md`, and `AGENTS.md` name the new behavior in their workflow text.
4. `CHANGELOG.md` states that version 7.2.1 stops with an error on a feature with version 2 of the gate state and changes nothing in it.
5. The documentation consistency tests assert each item above and pass.
**Verification:** Run `npx jest src/__tests__/unit/cli/documentation-consistency.test.ts`, then `npx jest src/__tests__/unit/cli`, then `npx tsc --noEmit` and `npm run lint`.

### 6.3 Final verification gates
**Covers:** NFR-4, D-17
**Dependencies:** 6.2
**TDD:** not-applicable — the task runs the three gates of the change set and adds no behavior
**Affected artifacts:** none
**Acceptance criteria:**
1. `npm run build` exits with 0.
2. `npm run validate` exits with 0, and the count of ESLint warnings is not above the baseline.
3. `npm run test:e2e` exits with 0 and runs the cases E2E-1 to E2E-59.
4. A search of the new e2e files finds no call of a model, no network address, and no wait for a real deadline of a reviewer.
**Verification:** Run `npm run build`, then `npm run validate`, then `npm run test:e2e`.

## Acceptance regression map

Each case is an e2e regression test through the packed runtime over stdio, or through the packed CLI. Reviewers are stubs: the test passes fixed verdict text to `record`. The command `npm run test:e2e` runs every case. A case that names the state of a finding or of a match reads it from the stored cycle in `spec.json`, unless it names `summary` or status. A follow-up in a starting state comes from a fix review, so its cycle has two or more rounds.

### E2E-1: A legacy cycle of version 7.2.1 keeps its rules
**Covers:** NFR-1.3
**Owner task:** 1.1
**Test file:** src/__tests__/unit/cli/review-compat.e2e.test.ts
**Given:** The stored features of version 7.2.1: one with a requirements cycle whose round 1 one reject closed, and one with round 1 open for two reviewers.
**When:** The test opens round 2 of the first feature and records, in sub-cases, a verdict with 13 blocking findings, a late finding with no `late_reason`, and one `unavailable` entry. In the second feature it sends `record` with one of the two entries.
**Then:** The 13 findings and the missing `late_reason` each make the verdict malformed. The unavailable reviewer gives `awaiting-choice`. The partial `record` gives `InvalidParams`. `review_gates` keeps version 1 and has no new field.

### E2E-2: A feature that is not gated
**Covers:** NFR-1.5
**Owner task:** 1.1
**Test file:** src/__tests__/unit/cli/review-compat.e2e.test.ts
**Given:** The stored feature of version 7.2.1 with no `review_gates`, approved phases, and one task in progress.
**When:** The test reads status, completes the task with a passing command, and reads status again.
**Then:** Each result is equal to the stored result of version 7.2.1, apart from the timestamps. The task completes with no covering run, and `spec.json` has no `review_gates` key.

### E2E-3: The `reviewRounds` section in the config check
**Covers:** FR-1.1, FR-1.2, FR-1.3, FR-4.1
**Owner task:** 2.1
**Test file:** src/__tests__/unit/cli/review-guidance.e2e.test.ts
**Given:** Config files with: a valid `fallback.t3Code` and both time limits; a valid `fallback.orca` alone; a `fallback` with no entry; an unknown key in an entry; `timeLimitMinutes.spec` with 9 and with 181; and a fallback name that is equal to the name of a consensus reviewer. Each invalid text value holds a secret-like text.
**When:** The test runs the compiled `setup-global --check-model-roles` on each file.
**Then:** The two valid files exit with 0. Each other file exits with a code other than 0, its message names the field, and the secret-like text is not in the output.

### E2E-4: Fallback warnings, and the configs of version 7.2.1
**Covers:** FR-1.4, NFR-1.1
**Owner task:** 2.1
**Test file:** src/__tests__/unit/cli/review-guidance.e2e.test.ts
**Given:** A config whose fallback has the model of the `architect` route and of one consensus reviewer of the same orchestrator, and each example config of version 7.2.1 with its stored output.
**When:** The test runs the compiled config check on each file.
**Then:** The first file prints one warning for the route and one for the reviewer. Each one states that the fallback cannot run while this model is an author or stays an active reviewer, and the exit code is 0. Each config of version 7.2.1 gives its stored output and exit code.

### E2E-5: Rendered fallback and time limit notes
**Covers:** FR-1.5, NFR-3.2
**Owner task:** 2.2
**Test file:** src/__tests__/unit/cli/review-guidance.e2e.test.ts
**Given:** Configs: (1) a T3 Code fallback with both time limits; (2) the same with no `reviewRounds`; (3) `orchestrator: none` with a fallback and both limits; (4) the largest valid T3 Code fallback entry; (5) a fallback with a time limit of 9.
**When:** The test runs the compiled `setup-global` with each config into a temporary home.
**Then:** 1: the four Skills hold the fallback entry and their time limit, and no other Skill holds them. 2: no Skill has one of the two notes. 3: only the time limit note is present. 4: each fallback note has at most 1,280 bytes. 5: the exit code is not 0, the message names the field, and no Skill is written.

### E2E-6: Round 1 with a fallback and a time limit
**Covers:** FR-2.2, FR-2.5, FR-4.1, FR-4.2
**Owner task:** 4.4
**Test file:** src/__tests__/unit/cli/review-fallback.e2e.test.ts
**Given:** Four features: a requirements review with two reviewers and a usable fallback; one whose fallback has the model of the author; one with `timeLimitMinutes` 10; and a code review with no time limit.
**When:** The test calls `open` for round 1 of each feature.
**Then:** Feature 1 returns handoffs for the two reviewers only, and the fallback is `ready`. Feature 2 opens its round and shows the fallback as `not usable` with the reason. Each handoff has a `deadline`: 30 minutes after the start for features 1 and 2, 10 for feature 3, and 45 for feature 4. The round record and status hold the start time and the deadline.

### E2E-7: The fallback after round 1, a credential, and an unknown key
**Covers:** FR-2.1, NFR-2.1, NFR-2.2
**Owner task:** 4.4
**Test file:** src/__tests__/unit/cli/review-fallback.e2e.test.ts
**Given:** A cycle after a rejected round 1, and a new feature with no round.
**When:** The test opens round 2 with `fallback`, and again with `timeLimitMinutes`. On the new feature it opens round 1 with a credential in the model of the fallback, with `timeLimitMinutes` 9, and with an unknown key in `fallback`.
**Then:** Each call gives `InvalidParams`, and the bytes of `spec.json` do not change. The credential is in no result.

### E2E-8: The handoff of a tasks review
**Covers:** FR-10.2
**Owner task:** 4.3
**Test file:** src/__tests__/unit/cli/review-fix-rounds.e2e.test.ts
**Given:** A gated feature with a validated tasks revision, and one with a validated requirements revision.
**When:** The test calls `open` for round 1 of each feature.
**Then:** The tasks handoff asks the reviewer to report each e2e case that needs work of a task that is not its owner task and not a dependency of it. The requirements handoff has no such sentence.

### E2E-9: Limits of a full review and of a fix review
**Covers:** FR-5.1, FR-5.6, NFR-2.1
**Owner task:** 4.3
**Test file:** src/__tests__/unit/cli/review-fix-rounds.e2e.test.ts
**Given:** For each sub-case, an open round 1 with a full review, or an open round 2 with a fix review.
**When:** Full review: 30 blocking findings; 31; 24,576 characters; 24,577; no `complete`; an unknown key. Fix review: 12 blocking findings; 13; 8,193 characters; and a valid verdict with `complete: false`.
**Then:** The verdicts with 30 findings and with 24,576 characters are valid. Each other full verdict is malformed: its reviewer is unavailable, no finding is stored, and no text is cut. In the fix review, 12 findings are valid, 13 findings and 8,193 characters are malformed, and `complete` changes nothing.

### E2E-10: The handoff of a full review and of a fix review
**Covers:** FR-5.2, FR-5.7, FR-6.5
**Owner task:** 4.3
**Test file:** src/__tests__/unit/cli/review-fix-rounds.e2e.test.ts
**Given:** A requirements review with one reviewer. Round 1 ends with a reject with `complete: true`. The author submits a revision that changes one section.
**When:** The test reads the handoff of round 1 and the handoff of round 2.
**Then:** Round 1: a full review of the complete subject, the limits 30, 12, and 24,576, and when `complete` is true. Round 2: a fix review, the limits 12, 12, and 8,192, the changed part, the open finding, the late-finding rule, and the instruction not to read the complete subject again.

### E2E-11: A review that is not complete
**Covers:** FR-5.3, FR-5.4
**Owner task:** 4.3
**Test file:** src/__tests__/unit/cli/review-fix-rounds.e2e.test.ts
**Given:** A requirements review with one reviewer and an open round 1.
**When:** The test records `approve` with `complete: false`. It opens round 2 on the unchanged revision and records a reject with one new blocking finding with no evidence.
**Then:** After round 1 the state is `in-review`, and the summary shows `review not complete`. The handoff of round 2 asks for a full review. The new finding has the state `open` and is no follow-up.

### E2E-12: Round 5 with a review that is not complete
**Covers:** FR-5.5
**Owner task:** 4.3
**Test file:** src/__tests__/unit/cli/review-fix-rounds.e2e.test.ts
**Given:** A requirements review with one reviewer that sent `approve` with `complete: false` in the rounds 1 to 4.
**When:** The test records the same verdict in round 5.
**Then:** The state is `escalated`, and the summary shows `review not complete` for the reviewer. The cycle never had the state `consensus`.

### E2E-13: A changed subject that the runtime cannot compare
**Covers:** FR-5.8, NFR-4.5
**Owner task:** 4.3
**Test file:** src/__tests__/unit/cli/review-fix-rounds.e2e.test.ts
**Given:** A requirements artifact with 5,001 headings and two reviewers. In round 1, one approves and one rejects, both with `complete: true`.
**When:** The author submits a changed revision with 5,001 headings and opens round 2.
**Then:** Both handoffs ask for a full review and state that no comparison is available. This includes the reviewer with no open finding.

### E2E-14: Scope of a new finding in a fix review
**Covers:** FR-6.1, FR-6.2, FR-6.3, FR-6.6
**Owner task:** 4.3
**Test file:** src/__tests__/unit/cli/review-fix-rounds.e2e.test.ts
**Given:** An open round 2 with a fix review, after a revision that changed only the section FR-1.
**When:** The test records a reject with four new blocking findings: one in FR-1; one in FR-2 with `caused_by: FR-1`; one in FR-2 with `caused_by: FR-2`; and one in FR-2 with only `late_reason`.
**Then:** The verdict is valid. The first two findings are `open`, and the summary marks the second one with `caused-by`. The last two are follow-ups, so `late_reason` and a `caused_by` that names no changed part have no effect.

### E2E-15: Evidence of a late spec finding
**Covers:** FR-7.2, FR-7.7
**Owner task:** 4.3
**Test file:** src/__tests__/unit/cli/review-fix-rounds.e2e.test.ts
**Given:** A fix review of a design revision. The section D-2 did not change.
**When:** The test records late findings in D-2: (1) a valid `scenario`, `unusual_events` 0; (2) only `conflicts_with: D-1`, `unusual_events` 1; (3) only `conflicts_with: requirements:FR-1`, `unusual_events` 0; (4) a valid `scenario`, `unusual_events` 2; (5) `conflicts_with: D-1` with no `unusual_events`; (6) a number as `scenario`; (7) no evidence key.
**Then:** The verdict is valid in each case. The findings 1 to 3 are `open` with the mark `late`. The findings 4 and 5 are follow-ups with the reason `unusual-events`. The findings 6 and 7 are follow-ups with the reason `not-reproduced`.

### E2E-16: Evidence of a late code finding
**Covers:** FR-7.1, FR-7.7
**Owner task:** 4.3
**Test file:** src/__tests__/unit/cli/review-fix-rounds.e2e.test.ts
**Given:** A code review with an open round 2 and a fix review. One file changed since round 1.
**When:** The test records late findings in an unchanged file with: a `reproduction` and `unusual_events` 1; a `reproduction` and `unconfirmed: true`; a behavioral finding with no `reproduction` and no `unconfirmed`; a number as `reproduction`; and a `reproduction` with `unusual_events` 3.
**Then:** The verdict is valid in each case. The first finding is `open`. The next three are follow-ups with the reason `not-reproduced`. The last one is a follow-up with the reason `unusual-events`.

### E2E-17: A reject with follow-ups only
**Covers:** FR-7.9, FR-8.2
**Owner task:** 4.3
**Test file:** src/__tests__/unit/cli/review-fix-rounds.e2e.test.ts
**Given:** Two reviewers reached consensus in round 1. The author then submitted a new revision, and round 2 is open with a fix review for each reviewer.
**When:** One reviewer approves. The other sends `reject` with one late finding with no evidence.
**Then:** The state is `consensus`, and the summary shows `reject, follow-ups only`. The stored verdict text is equal to the sent text. The finding is a follow-up with no response of the author, and a further `open` gives `ReviewCycleClosed`.

### E2E-18: Confirmation of a follow-up
**Covers:** FR-7.3, FR-7.5, FR-7.6
**Owner task:** 4.3
**Test file:** src/__tests__/unit/cli/review-fix-rounds.e2e.test.ts
**Given:** Round 2 left one follow-up of the reviewer A and one open finding of the reviewer B. The author disputed the finding with no new revision, so round 3 is open for B only.
**When:** In sub-cases, B sends: `reject` with the ID in `confirms`; `approve` with the ID in `confirms`; an unknown ID in `confirms`; and a late finding at the same place with no `confirms`.
**Then:** The records that the entry of B names list the follow-up. A confirmed follow-up is `open` with the owner A and the original reviewer A. `approve` with `confirms` counts as a reject. The unknown ID makes the verdict malformed. The same place alone leaves the follow-up as it is.

### E2E-57: Confirmation after the first reviewer was dropped
**Covers:** FR-7.6
**Owner task:** 4.3
**Test file:** src/__tests__/unit/cli/review-fix-rounds.e2e.test.ts
**Given:** Round 2 left one follow-up of the reviewer A and one open finding of the reviewer B. The cycle has no fallback.
**When:** The author submits a revision and opens round 3. A is reported with `run-failed`, B maintains its finding, and the human drops A. The author disputes the finding, and in round 4 B sends `reject` with the ID of the follow-up in `confirms`.
**Then:** The follow-up is `open`. Its owner is B, and its original reviewer is still A.

### E2E-19: A possible match in the next round
**Covers:** FR-7.4
**Owner task:** 4.3
**Test file:** src/__tests__/unit/cli/review-fix-rounds.e2e.test.ts
**Given:** Three reviewers in round 2 with fix reviews. A and B each report a late finding with no evidence in the section FR-2. C maintains one finding.
**When:** The test records round 2. The author disputes the finding of C with no new revision and opens round 3.
**Then:** Each of the two follow-ups stores the other one as its match. Round 3 dispatches A, B, and C. The handoffs of A and B each name the follow-up of the other line and ask for a decision about the same defect. The handoff of C names no match.

### E2E-20: An unchanged spec above the limits of the section index
**Covers:** FR-7.2, FR-7.4
**Owner task:** 4.3
**Test file:** src/__tests__/unit/cli/review-fix-rounds.e2e.test.ts
**Given:** A requirements artifact with 5,001 headings. In round 1, two reviewers each rejected with one finding and `complete: true`. The author disputed both findings with no change, and round 2 is open with two fix reviews.
**When:** The test records: a finding in FR-1 with `conflicts_with: FR-2` and `unusual_events` 0; two findings of the two reviewers on different lines of FR-1 with no evidence; and, in a sub-case, a finding at the line after the last line. In one more sub-case the author submits a newer revision before `record`.
**Then:** The first finding is `open`. The two others are follow-ups with a possible match. The line after the last line makes the verdict malformed. The newer revision changes no result.

### E2E-21: A secret in the text of a verdict
**Covers:** NFR-2.2
**Owner task:** 4.3
**Test file:** src/__tests__/unit/cli/review-fix-rounds.e2e.test.ts
**Given:** An open round with one reviewer.
**When:** The test records a valid verdict with a credential in a statement, in `scenario.start`, in a value below the key `argv` of an object in `caused_by`, and in a key name below `caused_by`.
**Then:** The verdict is valid. The credential is in no file of the feature folder and in no result of `record` or `summary`.

### E2E-22: The recorded case: no quota in round 4
**Covers:** NFR-4.3, FR-3.2, FR-3.3
**Owner task:** 4.4
**Test file:** src/__tests__/unit/cli/review-fallback.e2e.test.ts
**Given:** Two reviewers and a usable fallback. The rounds 1 to 3 each end with a reject, and round 4 is open for both reviewers.
**When:** The test sends `record` with one entry: the first reviewer is unavailable with the reason `provider-refused`, while the second one owes its entry. Then it records the verdicts of the fallback and of the second reviewer.
**Then:** The first result has `replacement` and a handoff with a deadline for the fallback. The round is still round 4 with the same subject. Both verdicts count in round 4, and the cycle never has the state `awaiting-choice`.

### E2E-23: Each reason of an unavailable reviewer
**Covers:** FR-3.1, FR-3.8, FR-4.6
**Owner task:** 4.4
**Test file:** src/__tests__/unit/cli/review-fallback.e2e.test.ts
**Given:** For each sub-case, an open round 1 with two reviewers and a usable fallback, at a time before the deadline.
**When:** The test reports a reviewer with `provider-refused`, `run-failed`, and `no-verdict`. It records a malformed verdict, and a verdict for another revision. Then it sends a second entry for the replaced reviewer, and an `unavailable` entry with no `reason`.
**Then:** In each of the five cases the fallback replaces the reviewer at once, and the record stores the reason; a malformed verdict has the code of its check. The second entry and the entry with no `reason` give `InvalidParams` and change nothing.

### E2E-24: The time limit and the deadline
**Covers:** FR-4.3, FR-4.4, FR-4.5
**Owner task:** 4.4
**Test file:** src/__tests__/unit/cli/review-fallback.e2e.test.ts
**Given:** An open round 1 with the limit of 30 minutes, the reviewers A and B, and a usable fallback. The server starts again with a clock offset of 31 minutes for the second part.
**When:** With the offset 0, the test reports A with `time-limit`. With the offset of 31 minutes, it records a valid verdict of B, reports A with `time-limit`, and then records a verdict of A.
**Then:** The first report gives `ReviewDeadlineNotReached` with the deadline and changes nothing. After the deadline, the verdict of B is accepted and the fallback replaces A with the reason `time-limit`. The verdict of A is rejected with no change.

### E2E-25: A reviewer that lost its independence at `open`
**Covers:** FR-3.1, FR-3.3
**Owner task:** 4.4
**Test file:** src/__tests__/unit/cli/review-fallback.e2e.test.ts
**Given:** The reviewers A and B both rejected round 1. The cycle has a usable fallback.
**When:** The test opens round 2 with an author entry that has the model of A.
**Then:** The round does not dispatch A. A has the status `replaced` with the reason `not-independent`. The result of `open` has the handoff of the fallback and the handoff of B.

### E2E-26: The fallback continues the reviewer line
**Covers:** FR-3.4, FR-3.5, FR-6.4
**Owner task:** 4.4
**Test file:** src/__tests__/unit/cli/review-fallback.e2e.test.ts
**Given:** Feature 1: A rejected round 1 with `complete: true` and two findings, the author submitted a revision, and round 2 is open. Feature 2: the same state with no fallback.
**When:** Feature 1: A is unavailable, the fallback maintains both findings, round 3 runs, and the human starts a new cycle. Feature 2: A is unavailable, the human replaces it by a named reviewer, and round 3 opens.
**Then:** The handoff of the fallback is a fix review that names A, lists both findings, and permits it to read the complete subject. The fallback owns the findings. Round 3 of feature 1 does not dispatch A. The new cycle starts with the configured reviewers and takes a fallback again. The named reviewer of feature 2 also gets a fix review.

### E2E-27: The fallback as the only reviewer of round 1
**Covers:** FR-2.4
**Owner task:** 4.4
**Test file:** src/__tests__/unit/cli/review-fallback.e2e.test.ts
**Given:** One configured reviewer with the model of the author, and a usable fallback. The case runs for a requirements review and for a code review.
**When:** The test opens round 1, and then reports the fallback with `run-failed`.
**Then:** The result has one handoff, for the fallback, and the configured reviewer is excluded as `not independent`. After the report the state is `awaiting-choice`, and no second replacement happens.

### E2E-28: A second unavailable reviewer, and a fallback that fails or is no longer usable
**Covers:** FR-2.3, FR-3.6, FR-3.7
**Owner task:** 4.4
**Test file:** src/__tests__/unit/cli/review-fallback.e2e.test.ts
**Given:** Three features with a fallback that is `ready` at round 1. Feature 1 has three reviewers. The two others have two, and round 1 of feature 3 ended with a reject.
**When:** Feature 1: two reviewers are reported; then the third one and the fallback send verdicts. Feature 2: one reviewer is reported, then the fallback, and the other one sends its verdict. Feature 3: round 2 opens with an author that has the model of the fallback, and a reviewer is reported.
**Then:** 1: the fallback replaces the first reviewer, and the second one waits. The round stays open until the last entry; then it is `incomplete` with `awaiting-choice` and the choices of 7.2.1. 2: the replacement stays, the fallback is the waiting reviewer, and the replaced name cannot be named again. 3: no replacement happens, and the reason is the author model.

### E2E-29: A replacement and a waiting reviewer in round 5
**Covers:** FR-3.2, FR-5.5
**Owner task:** 4.4
**Test file:** src/__tests__/unit/cli/review-fallback.e2e.test.ts
**Given:** Two features with an open round 5 and two reviewers. Feature 1 has a usable fallback. Feature 2 has none.
**When:** Feature 1: one reviewer is unavailable, and the fallback and the other reviewer reject. Feature 2: one reviewer is unavailable, the other sends `approve` with `complete: false`, and the human then drops the unavailable reviewer.
**Then:** Feature 1: the replacement happens in round 5, both verdicts count, and the state is `escalated`. Feature 2: the state is `awaiting-choice` first. After the drop it is `escalated`, and the summary shows `review not complete`.

### E2E-30: The replacement record, the summary, and a restart
**Covers:** FR-3.9, NFR-2.4
**Owner task:** 4.4
**Test file:** src/__tests__/unit/cli/review-fallback.e2e.test.ts
**Given:** An open round with one replacement, one held verdict, and the fallback, which owes its entry.
**When:** The test reads the `replacement` record, status, and `summary`. It starts the server again and reads status and `summary` again.
**Then:** The record stores the replaced reviewer, the fallback, the reason, the round, and a timestamp. The summary lists the replacement. Status shows the round, each deadline, the reviewer that owes an entry, and the fallback as used. Each value is the same after the restart.

### E2E-31: A delegated approval with an active fallback
**Covers:** FR-3.10
**Owner task:** 4.4
**Test file:** src/__tests__/unit/cli/review-fallback.e2e.test.ts
**Given:** A project with a delegated approval whose `approval.reviewers` names the two configured reviewers. A phase has consensus with the fallback as an active reviewer.
**When:** The test sends a delegated approval. Then it adds the fallback to `approval.reviewers` and sends it again.
**Then:** The first call gives `ReviewConsensusMissing` with the condition `approval.reviewers` and changes nothing. The second call approves the phase and writes one sidecar for each active reviewer.

### E2E-32: The count of reviewer runs
**Covers:** NFR-2.3
**Owner task:** 4.4
**Test file:** src/__tests__/unit/cli/review-fallback.e2e.test.ts
**Given:** Four reviewers that reject in each round, and a usable fallback.
**When:** The test runs 5 rounds. In round 2 one reviewer is unavailable one time, and the fallback rejects in its place from then on.
**Then:** The records hold 20 reviewer entries with the dispatch `sent` and one `replacement` record: 21 runs. The state is `escalated`, and a sixth `open` gives `ReviewRoundLimitReached`.

### E2E-33: A cycle with no fallback
**Covers:** NFR-1.2
**Owner task:** 4.4
**Test file:** src/__tests__/unit/cli/review-fallback.e2e.test.ts
**Given:** For each sub-case, round 1 of a new cycle, opened with two reviewers and no `fallback`.
**When:** One reviewer is reported with `run-failed`, and the other approves with `complete: true`. Then the human keeps the reviewer, replaces it, drops it, or decides personally.
**Then:** No automatic replacement happens. The state is `awaiting-choice`, and each choice gives the state of 7.2.1. The handoffs have the default deadline of 30 minutes, and round 1 is a full review.

### E2E-34: The order of the verdicts
**Covers:** FR-7.8
**Owner task:** 4.4
**Test file:** src/__tests__/unit/cli/review-fallback.e2e.test.ts
**Given:** Two equal features with an open round 2. The verdicts of the reviewers A and B each have one late finding.
**When:** Feature 1 records A and then B in two calls. Feature 2 records B and then A.
**Then:** After the first call of each feature, no finding has changed. After the second call, both features have the same finding IDs, states, matches, marks, and counted results in the same reviewer order. In each `outcome` record, the file of a reviewer is the `verdicts` record that holds the verdict of this reviewer.

### E2E-58: A confirmation through a replacement in the same round
**Covers:** FR-7.5, FR-7.6
**Owner task:** 4.4
**Test file:** src/__tests__/unit/cli/review-fallback.e2e.test.ts
**Given:** Round 2 left one follow-up of the reviewer A and one open finding of the reviewer B, at different places. The cycle has a usable fallback, and round 3 is open for B.
**When:** B is reported with `provider-refused`. The fallback answers the finding of B and sends `reject` with the ID of the follow-up in `confirms`.
**Then:** The entry of the fallback names the same list of follow-ups as the entry of B. The follow-up is `open` with the owner A, and the record names the fallback as the confirming reviewer.

### E2E-35: Follow-ups in the summary and in status
**Covers:** FR-7.4, FR-8.1, FR-8.3, FR-8.8, NFR-2.4
**Owner task:** 4.5
**Test file:** src/__tests__/unit/cli/review-fix-rounds.e2e.test.ts
**Given:** Cycle 1 of a design review. In round 2, two reviewers each left a follow-up in D-2: one with no evidence, and one with a `scenario` and `unusual_events` 2.
**When:** The test reads `summary`. The human accepts the first follow-up and starts a new cycle. The test reads `summary` and status before round 1 of cycle 2, while this round is open, after a restart of the server in the open round, and after the round closes.
**Then:** Each follow-up has its reference, reviewer, class, place, statement, round, reason, and state, and the mark `possible match` with the ID of the other one. Status counts 2 follow-ups and 1 accepted follow-up. Both follow-ups are in each later result. The restart in the open round changes no count, reference, round, or deadline.

### E2E-36: A spec phase with a follow-up
**Covers:** FR-8.4
**Owner task:** 4.5
**Test file:** src/__tests__/unit/cli/review-fix-rounds.e2e.test.ts
**Given:** A project with a delegated approval. A requirements phase has consensus and one follow-up.
**When:** The test sends a delegated approval, and then the human approval.
**Then:** The delegated approval gives `ReviewConsensusMissing` with the condition `follow-ups` and changes nothing. The human approval approves the phase, changes the follow-up to `accepted`, and stores it in a `decision` record.

### E2E-37: An approval while a round holds a verdict
**Covers:** FR-8.4
**Owner task:** 4.5
**Test file:** src/__tests__/unit/cli/review-fix-rounds.e2e.test.ts
**Given:** An open round 2. One fix verdict with a late finding with no evidence is held, and the other reviewer owes its entry.
**When:** The test sends `sdd-approve`, then `decide`, then `stop`, then `summary`, and then `sdd-approve` again.
**Then:** The first two calls give `ReviewRoundConflict` and change nothing. `stop` closes the round, and the summary lists the finding as a follow-up with its ID. The last call approves the phase and accepts the follow-up.

### E2E-38: A code review with follow-ups
**Covers:** FR-8.5, FR-8.7
**Owner task:** 4.5
**Test file:** src/__tests__/unit/cli/review-fix-rounds.e2e.test.ts
**Given:** A feature with all tasks complete and a passed regression gate. Its code review has consensus in round 2 and two follow-ups.
**When:** The test calls `finish`. It sends `follow-up` with `accepted` for the first one and `must-fix` for the second. The author fixes with evidence, the regression gate passes again, and a new round gives consensus.
**Then:** `finish` gives `GateNotSatisfied` for the follow-ups, and status names the next action `review-follow-ups`. After the decisions the cycle is `in-review` with one required fix. The last verdict of the new round completes the feature. The first follow-up is still `accepted` for the changed content, and the second one is not pending.

### E2E-39: Follow-ups of an escalated code review
**Covers:** FR-8.6
**Owner task:** 4.5
**Test file:** src/__tests__/unit/cli/review-fix-rounds.e2e.test.ts
**Given:** A code review that the human stopped after round 2, with no open finding and one follow-up. The regression gate passed.
**When:** The test reads `summary` and sends `decide` with `confirm` for the current change identity.
**Then:** The summary lists the follow-up before the confirmation. The call changes it to `accepted`, stores it in the `confirm` record, and completes the feature.

### E2E-40: A directed follow-up in a spec phase, and a new cycle before its fix
**Covers:** FR-8.7
**Owner task:** 4.5
**Test file:** src/__tests__/unit/cli/review-fix-rounds.e2e.test.ts
**Given:** A design phase with consensus in round 2 and one follow-up.
**When:** The test sends `follow-up` with `must-change`. The human starts a new cycle. The test opens round 1 of cycle 2 on the unchanged revision with the response `fixed`. Then the author submits a revision, opens the round with `fixed`, and the round gives consensus.
**Then:** After the decision the cycle is `in-review` with one required fix. Cycle 2 has a required fix with the same reference. `open` on the unchanged revision gives `ReviewResponseMissing`. After the fix the follow-up is settled and is in no later question.

### E2E-54: A directed follow-up of a code review that the human later accepts
**Covers:** FR-8.5, FR-8.7
**Owner task:** 4.5
**Test file:** src/__tests__/unit/cli/review-fix-rounds.e2e.test.ts
**Given:** Two features with a passed regression gate and consensus in round 2 of code cycle 1. Round 1 was a reject with `complete: true`. In round 2 the fix review resolved this finding and left one follow-up.
**When:** Feature 1 sends `follow-up` with `must-fix`. The human then sends `decide` with `accept-risk` for the required fix and starts a new cycle, and its round 1 gives consensus. Feature 2 sends `follow-up` with `accepted`.
**Then:** Feature 1: the decision `accept-risk` changes the follow-up to `accepted`. Cycle 2 has no required fix, and its consensus completes the feature. Feature 2: the call with `accepted` completes the feature.

### E2E-55: A new cycle of a code review before a directed fix
**Covers:** FR-8.7
**Owner task:** 4.5
**Test file:** src/__tests__/unit/cli/review-fix-rounds.e2e.test.ts
**Given:** A feature with a passed regression gate and a code review with consensus in round 2 and one follow-up.
**When:** The test sends `follow-up` with `must-fix`, and the human starts a new cycle. The test opens round 1 on the unchanged content with the response `fixed`. Then the author fixes with evidence, the regression gate passes, and the round opens and gives consensus.
**Then:** Cycle 2 has a required fix with the same reference. The first `open` gives `ReviewResponseMissing` and changes nothing, and the feature is not complete. The consensus after the fix completes the feature, and the follow-up is not pending.

### E2E-56: A human approval in a cycle with zero rounds
**Covers:** FR-8.4, FR-8.8
**Owner task:** 4.5
**Test file:** src/__tests__/unit/cli/review-fix-rounds.e2e.test.ts
**Given:** A requirements phase whose cycle 1 has consensus in round 2 and one follow-up. The human then started cycle 2, which has zero rounds.
**When:** The test reads `summary`, sends a delegated approval, and then sends the human approval.
**Then:** The summary lists the follow-up of cycle 1 as pending. The delegated approval is rejected with no change. The human approval approves the phase, changes the follow-up of cycle 1 to `accepted`, and stores it in a `decision` record.

### E2E-41: The time limit of a covering run
**Covers:** FR-9.7
**Owner task:** 5.2
**Test file:** src/__tests__/unit/cli/task-e2e-check.e2e.test.ts
**Given:** A feature with `task_e2e` and an owner task in progress. The project sets `evidence.regressionTimeoutMs` to 5,000 and keeps the default `evidence.timeoutMs`. The regression command is a script that waits for 20 seconds.
**When:** The test sends `record-e2e` with the regression command.
**Then:** The call gives `EvidenceRunTimedOut` after about 5 seconds, and its message names 5,000 ms. No run is stored.

### E2E-42: A secret in the reason of a deferred case
**Covers:** NFR-2.2
**Owner task:** 5.2
**Test file:** src/__tests__/unit/cli/task-e2e-check.e2e.test.ts
**Given:** A feature with `task_e2e` and an owner task with one case.
**When:** The test sends `defer-e2e` with a reason that holds a credential, and reads status.
**Then:** The case is deferred. The credential is in no byte of `spec.json`, in no result of the call, and not in status.

### E2E-43: Covering forms at the completion
**Covers:** FR-9.1, FR-9.3
**Owner task:** 5.3
**Test file:** src/__tests__/unit/cli/task-e2e-check.e2e.test.ts
**Given:** Three features with a passing regression command and no verify command. The owner tasks of features 1 and 2 have two mapped test files. The owner task of feature 3 has 17.
**When:** Feature 1 completes with the regression command. Feature 2 records a run of the command, `--`, and the first file, and completes with the command and the second file. Feature 3 records 16 runs of one file each, and completes with the command and the last file.
**Then:** Each task completes. In feature 1 the completion run covers both files. In feature 2 the two runs cover the two files together. In feature 3 all 16 stored runs are still in `spec.json`, and the completion run covers the last file. Status shows the run of each file.

### E2E-44: A command that only names the file, and a path that looks like an option
**Covers:** FR-9.2, NFR-4.4
**Owner task:** 5.3
**Test file:** src/__tests__/unit/cli/task-e2e-check.e2e.test.ts
**Given:** Feature 1 has an owner task with one mapped test file. In feature 2 the mapped path starts with `--`.
**When:** Feature 1: `complete` with `node --version <file>`, and `record-e2e` with the same argv. Feature 2: `record-e2e` with the command and the path, and then with the command alone.
**Then:** The completion gives `E2ERunMissing` with the path and the regression command, and the task state does not change. Each `record-e2e` with a wrong form gives `InvalidParams`. The command alone covers the path that looks like an option.

### E2E-45: A run that no longer counts: a missing or changed file, or a changed command
**Covers:** FR-9.1, FR-9.4, FR-9.5, NFR-4.4
**Owner task:** 5.3
**Test file:** src/__tests__/unit/cli/task-e2e-check.e2e.test.ts
**Given:** For each sub-case, a project with no git, and an owner task with `TDD: not-applicable`, two mapped test files, and a completion command that covers no file.
**When:** 1: one file is missing and the other is a link to a place outside the project. 2: a run passes while the second file is missing, then the file is created. 3: a run passes, then one file is changed. 4: a run passes, then `set-command` sets another passing command. Each sub-case sends `complete`. Sub-case 4 then records a run of the new command and sends it again.
**Then:** 1: `E2ETestMissing` with both paths. 2: `E2ERunMissing` with the created file only. 3: `E2ERunMissing` with the changed file only. 4: `E2ERunMissing` with both paths and the new command; after the new run, the task completes. No failed call changes the task state or the revision.

### E2E-46: A stored run and a changed tree
**Covers:** FR-9.4
**Owner task:** 5.3
**Test file:** src/__tests__/unit/cli/task-e2e-check.e2e.test.ts
**Given:** For each sub-case, a project with git and an owner task with one mapped test file and one stored passing run.
**When:** Sub-case 1: `complete` with `node --version`. Sub-case 2: a source file changes, and then `complete`. Sub-case 3: the project has a verify command that exits with 0 and changes a source file, and then `complete`.
**Then:** Sub-case 1 completes the task. Sub-cases 2 and 3 give `E2ERunMissing`, because the tree is no longer the tree of the run.

### E2E-47: A fixed verify command, a project with no git, and a task with no TDD
**Covers:** FR-9.6, FR-9.10, NFR-4.4
**Owner task:** 5.3
**Test file:** src/__tests__/unit/cli/task-e2e-check.e2e.test.ts
**Given:** Projects with no git and a configured verify command. Feature 1: an owner task with `TDD: not-applicable`. Feature 2: the verify command is equal to the regression command. Feature 3: an owner task with `TDD: required` and a run that was recorded before GREEN.
**When:** Feature 1: `complete`, then `record-e2e`, then `complete`. Feature 2: `complete` with no stored run. Feature 3: `complete` after GREEN.
**Then:** Feature 1: the first call gives `E2ERunMissing`; the second completion succeeds with the verify command as the completion run and the covering run as a separate record. Features 2 and 3 give `E2ERunMissing`.

### E2E-48: Self-reported mode
**Covers:** FR-9.8
**Owner task:** 5.3
**Test file:** src/__tests__/unit/cli/task-e2e-check.e2e.test.ts
**Given:** A server in self-reported mode, and an owner task with one mapped test file.
**When:** The test sends `record-e2e` with evidence: the regression command as text with the exit code 0; another command text; and the exit code 1. It completes the task. In a second feature it records a caller run, starts the server in verified mode with a verify command, and sends `complete`.
**Then:** The first evidence is stored with the source `caller` and the SHA-256 of the file at that time. The two others are rejected. The first task completes. In verified mode the caller run does not count, and the call gives `E2ERunMissing`.

### E2E-49: A deferred case
**Covers:** FR-9.9, FR-9.10, NFR-4.4
**Owner task:** 5.3
**Test file:** src/__tests__/unit/cli/task-e2e-check.e2e.test.ts
**Given:** Two features. Each has an owner task with two cases in two test files that do not exist.
**When:** Feature 1 defers both cases with a reason and completes the task. Feature 2 defers one case and sends `complete`. The test also sends `defer-e2e` for a case of another task, and with a reason of 501 characters. After the last task of feature 1, it runs the regression gate.
**Then:** Feature 1 completes with no file and no run, and status shows each deferred case with its reason. Feature 2 gives `E2ETestMissing` for the other file. The two wrong calls give `InvalidParams`. The regression gate fails for the missing files of the deferred cases.

### E2E-50: A task with no e2e case, and a feature of version 7.2.1
**Covers:** FR-9.10, NFR-1.4
**Owner task:** 5.3
**Test file:** src/__tests__/unit/cli/task-e2e-check.e2e.test.ts
**Given:** A new feature whose second task owns no case, and the stored feature of version 7.2.1 with approved tasks and an owner task in progress.
**When:** The test completes the second task of the new feature, and the owner task of the stored feature, each with `node --version`.
**Then:** Both tasks complete as in 7.2.1. The new feature has `task_e2e` from its tasks approval. The stored feature has no `task_e2e`, and its `review_gates` keeps version 1.

### E2E-51: Rules for the fallback, the time limit, and the follow-ups in the installed files
**Covers:** FR-11.1, FR-4.7
**Owner task:** 6.1
**Test file:** src/__tests__/unit/cli/review-guidance.e2e.test.ts
**Given:** A temporary home, and the compiled `setup-global` for each supported host.
**When:** The test reads the installed `review-rounds.md` of each host.
**Then:** The file tells the parent when to start the fallback, how to report a time limit, and how to show the follow-ups. "Unavailable reviewer" applies only when a result names a waiting reviewer. The file has the six deadline rules and a table with one row for each of the six routes, and each row with a wake names its call.

### E2E-59: Start rules and the open-round rule in the installed files
**Covers:** FR-11.1
**Owner task:** 6.1
**Test file:** src/__tests__/unit/cli/review-guidance.e2e.test.ts
**Given:** A temporary home, and the compiled `setup-global` for each supported host.
**When:** The test reads the installed `review-rounds.md` of each host, and each guide text of the packed runtime.
**Then:** For a spec phase and for code, the file tells the parent to send `open` when only the fallback is independent. It tells the parent to send `stop` and to show the new summary before an approval or a decision in an open round. It has the sections "Fallback reviewer and time limit", "Follow-up list", and "E2E check of an owner task", and each guide names a section of the file.

### E2E-52: The setup Skill and the tasks reference in the installed files
**Covers:** FR-11.2, FR-10.1
**Owner task:** 6.1
**Test file:** src/__tests__/unit/cli/review-guidance.e2e.test.ts
**Given:** A temporary home, and the compiled `setup-global`.
**When:** The test reads the installed `sdd-model-setup` Skill with its reference, and the installed reference of `sdd-tasks`. It runs the config check on the YAML example of the reference.
**Then:** The Skill offers the fallback reviewer and the two time limits. The reference has one YAML example with `reviewRounds`, and the check accepts it. The tasks reference states the owner task rule and that an owner task completes only with a passing e2e run.

### E2E-53: The implement Skill and the execution report in the installed files
**Covers:** FR-11.3, FR-11.4
**Owner task:** 6.1
**Test file:** src/__tests__/unit/cli/review-guidance.e2e.test.ts
**Given:** A temporary home, and the compiled `setup-global`.
**When:** The test reads the installed `sdd-implement` Skill and the section "Execution report" of the installed `review-rounds.md`.
**Then:** The Skill tells the parent to record the covering run before or with the completion of an owner task, and it has at most 4,000 bytes. The report section lists each replacement with its reason, the count of follow-ups, the covering run of each completed owner task, and each deferred case.

### Not applicable

- FR-11.5: not-applicable — the criterion is about the content of five docs files; the documentation consistency tests of task 6.2 assert it.
- NFR-1.6: not-applicable — a test cannot run the package of version 7.2.1 with no network; the unit test of task 1.2 runs a copy of its reader on a state of the new version, and the test of task 6.2 asserts the sentence of the changelog.
- NFR-2.5: not-applicable — the criterion is one section of `docs/WORKFLOW.md`; the documentation consistency test of task 6.2 asserts it.
- NFR-3.1: not-applicable — the criterion is a unit test of repository files; the tasks 6.1 and 6.3 run `canonical-assets.test.ts`.
- NFR-3.3: not-applicable — no sequence of tool calls gives one reviewer 150 open findings before its last handoff, because round 5 can list at most the findings of four rounds; the unit test of task 3.4 builds the handoff with 150 open findings.
- NFR-4.1: not-applicable — the criterion is the build, validate, and regression gate of the change set; task 6.3 runs it.
- NFR-4.2: not-applicable — the criterion is a property of the test code (stub reviewers, no model, no network, no real deadline), not a behavior of the product; task 6.3 searches the new e2e files, and the code review of this feature checks it.
