# Implementation Tasks: review-rounds-e2e-acceptance

## Overview

The tasks build the feature in nine groups. Groups 1 and 2 are the state and the rules. Groups 3 to 7 are vertical slices through the two new MCP tools, each with unit tests and e2e regression cases. Groups 8 and 9 are the guidance, the repository setup, and the docs.

```mermaid
flowchart LR
    G1["1 Baseline, state, store"] --> G2["2 Review rules"]
    G2 --> G3["3 Spec review rounds"]
    G1 --> G4["4 Criteria, map, command"]
    G3 --> G4
    G1 --> G5["5 Change identity"]
    G4 --> G5
    G4 --> G6["6 Regression gate, completion"]
    G5 --> G6
    G3 --> G7["7 Code review gate"]
    G6 --> G7
    G7 --> G8["8 Config and guidance"]
    G8 --> G9["9 Repository, docs, final gates"]
```

Rules for every task:

- This feature is not gated, because the 7.1.0 runtime initialized it. Its own implementation follows the 7.1.0 rules. The evidence mode is `verified`: the parent session runs the tasks in sequence, and each RED, GREEN, and verification record runs one `run.argv` command with no shell chaining.
- A task with `TDD: required` records RED and GREEN with its focused unit test. A RED must fail on an assertion, not on a compile error. The e2e cases of a task run in its verification.
- Each feature that the new runtime initializes is gated. An existing test that follows a feature beyond its initialization keeps the 7.1.0 path: it uses a helper that makes a feature with no `review_gates` key (task 1.2). The tasks change no assertion of these tests.
- New unit tests are in `src/__tests__/unit/review/`, unless a task names another file. E2E tests are in `src/__tests__/unit/cli/` with the name pattern `*.e2e.test.ts`. A unit test file has no `e2e` in its path.
- E2E tests drive the packed runtime over stdio, or the packed CLI. They pass fixed verdict text to `record`. No test calls a model or the network.
- Each new error is a `GovernanceError` code in `WorkflowErrors.ts`. Each new message passes the message clarity tests, and a task that adds a message updates the message contract baseline.
- No task increases the ESLint warning baseline. New logic is in new modules; `WorkflowEngineService.ts` gets only the calls to them.
- The spike model in `spike/review-cycle-model.mjs` stays a throwaway file. Production code and tests do not import it.
- Decision of this phase for D-20: both CI jobs run `npm run test:unit` and then `npm run test:e2e` in place of `npm test`. Each test then runs one time, and the CI file contains the regression command.

The acceptance regression map is at the end of this file. It maps each of the 149 acceptance criteria to an e2e case or to a not-applicable reason (NFR-5.5).

## Tasks

### 1.1 Compatibility baseline for features that are not gated
**Covers:** NFR-1, NFR-5, D-1, D-20
**Dependencies:** none
**TDD:** not-applicable — the tests record the 7.1.0 behavior before any runtime change, so a failing first run is not possible
**Affected artifacts:** src/__tests__/unit/cli/packed-runtime.ts, src/__tests__/unit/cli/review-compat.e2e.test.ts, src/__tests__/unit/cli/fixtures/compat-7.1.0.json, src/__tests__/unit/cli/governed-workflow.e2e.test.ts
**Acceptance criteria:**
1. `packed-runtime.ts` holds the build, pack, install, and stdio call helpers that are now inside `governed-workflow.e2e.test.ts`. That file uses the helper, and its tests pass with no other change.
2. The helper takes a lock for the build and pack step, so two e2e files never build at the same time. The e2e files of one run use one packed install.
3. `review-compat.e2e.test.ts` reads the status of fixture features of schema versions 1 to 5, at each existing phase, through the packed runtime. It compares each result with a stored value in `compat-7.1.0.json`, with time fields normalized.
4. It approves a phase with `approval.mode: delegated-reviewer` with a 5-key sidecar and with a 6-key sidecar.
5. It runs `setup-global --check-model-roles` on each 7.1.0 `model-roles.yaml` example (official harness only, T3 Code, Orca, consensus on, consensus off) and gets exit code 0 and the stored messages of version 7.1.0. It loads a 7.1.0 `.spec/sdd-config.json` that sets each documented key and gets no warning.
6. It renders the Skills for the consensus-on example and compares the consensus note and the three approval question sentences with stored text.
7. The stored values come from a run before any other task of this feature changes `src/`. This task changes no file under `src/` outside `src/__tests__/`.
8. The e2e cases E2E-43 and E2E-44 pass.
**Verification:** Run `npx jest src/__tests__/unit/cli/review-compat.e2e.test.ts`, then `npx jest src/__tests__/unit/cli/governed-workflow.e2e.test.ts`, then `npm run lint`.

### 1.2 Gated marker and the `review_gates` state
**Covers:** FR-5, NFR-1, D-1
**Dependencies:** 1.1, 1.5
**TDD:** required
**Affected artifacts:** src/application/services/ReviewGateState.ts, src/application/services/WorkflowEngineService.ts, src/application/services/WorkflowErrors.ts, src/domain/types.ts, src/__tests__/unit/review/ReviewGateState.test.ts, src/__tests__/unit/workflow/WorkflowEngineService.status.test.ts, src/__tests__/unit/workflow/evidence-harness.ts, src/__tests__/unit/jev/helpers.ts, src/__tests__/unit/cli/packed-runtime.ts, src/__tests__/unit/cli/governed-workflow.e2e.test.ts, src/__tests__/fixtures/message-contract-baseline.json, src/__tests__/unit/workflow/WorkflowEngineService.v4.test.ts, src/__tests__/unit/workflow/WorkflowEngineService.evidence-shape.test.ts, src/__tests__/unit/workflow/WorkflowEngineService.delegated-approval.test.ts, src/__tests__/unit/jev/AdvisorySnapshot.test.ts, src/__tests__/unit/runtime/SDDToolAdapter.inventory.test.ts, src/__tests__/unit/runtime/entrypoints.stdio.test.ts
**Acceptance criteria:**
1. `initializeFeature` writes the top-level key `review_gates` with `version: 1`, `revision: 0`, `last_action: 0`, and an empty `cycles` object. `schema_version` stays 5. A feature is gated only when the key is present.
2. `ReviewGateState` reads and writes the key with a strict schema and a fixed key order. An unknown `version` gives `StateInvariantViolation` and no write.
3. Each mutation adds 1 to `revision`. A mutation that does more than save an observation also sets `last_action` to the new revision.
4. A mutating call of a new tool passes `expectedGateRevision`. The runtime accepts it when it is not lower than `last_action` and not higher than `revision`, and it checks the value before a command run and again before the write. A value outside the range gives `RevisionConflict`, so a repeated call stores nothing.
5. A new tool call on a feature without the key gives `GateNotApplicable` and no write.
6. A rewrite of a gated `spec.json` with the 7.1.0 copy rule keeps the key.
7. For a feature without the key, status, tool results, validation, and context have no new field. The compatibility test of 1.1 passes with no change.
8. The shared test helpers get one function that makes a feature that is not gated: it initializes the feature and removes the `review_gates` key from `spec.json`. Each existing unit test and e2e test that follows a feature beyond its initialization uses this function, also a test that calls `initializeFeature` or `sdd-init` directly and not through a shared helper. No assertion of these tests changes, and the complete unit test command passes.
**Verification:** Run `npx jest src/__tests__/unit/review/ReviewGateState.test.ts`, then `npm run test:unit`, then `npx jest src/__tests__/unit/cli/review-compat.e2e.test.ts`, then `npx jest src/__tests__/unit/cli/governed-workflow.e2e.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 1.3 Gate secret rules: credential check and gate redaction
**Covers:** FR-5, NFR-3, D-2, D-14
**Dependencies:** none
**TDD:** required
**Affected artifacts:** src/application/services/GateSecretRules.ts, src/__tests__/unit/review/GateSecretRules.test.ts
**Acceptance criteria:**
1. One table of secret forms drives two functions: the argv credential check and the gate redaction of text.
2. The argv check rejects an argv in each of these cases: `redactSecrets` changes an element; an element contains a URL with user information before the host, also inside `--option=<url>`; or an option, an assignment, or a URL query parameter has a name that matches the secret-name pattern of `EvidenceRunner` and has a value (`--token x`, `--token=x`, `API_KEY=x`, `?token=x`).
3. The result of the argv check names the position and the rule. It never contains the value.
4. The gate redaction replaces the same forms in text, with a space or with an equals sign, and returns the count of replacements. It replaces the secret in `npm test -- --token abc123` and in a URL with a password.
5. `redactSecrets` does not change, and the tests of `JevRedaction` pass with no change.
6. One table test drives both functions with the same forms, including `--base-url https://user:pass@example.invalid/`.
**Verification:** Run `npx jest src/__tests__/unit/review/GateSecretRules.test.ts`, then `npx jest src/__tests__/unit/jev/JevRedaction.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 1.4 Review event store
**Covers:** FR-5, NFR-3, D-2
**Dependencies:** 1.2, 1.3
**TDD:** required
**Affected artifacts:** src/application/services/ReviewEventStore.ts, src/__tests__/unit/review/ReviewEventStore.test.ts
**Acceptance criteria:**
1. An event file has the name `review/rounds/<type>-c<cycle>-<nnn>-<kind>.json`. The kinds are `input`, `changes`, `verdicts`, `choice`, `decision`, `advice-input`, `advice`, `confirm`, `respond`, `fix`, and `start`. The index entry holds the event number, the kind, the path, and the SHA-256 of the file.
2. The write order is: event files with atomic writes, then `spec.json` with compare-and-swap, all inside the feature lock. The round number is the count of `input` events of the cycle.
3. Before each read and each write, the store calls `SpecPathResolver.assertContained` for `review`, for `review/rounds`, and for the file. It creates a missing directory one level at a time and checks it again. A path outside the feature gives `SpecPathEscape` and no write, also on a retry.
4. A check function confirms that each indexed file of the current cycle exists and has its stored hash. A missing file or a mismatch gives `ReviewRoundConflict`. The store repairs nothing.
5. Each event file passes a strict schema with no unknown key. Each free-text field passes the gate redaction of 1.3 before the write, and the file stores the count of redactions. The store does not edit, reorder, or summarize text in any other way.
6. One event file has at most 4 MiB; a larger file gives `InvalidParams` and stores nothing. The number of events has no limit.
7. A file with no index entry is ignored, and a retry overwrites it.
8. Tests cover: the write order, the hash check, a deleted file, a changed file, an unindexed file, the size limit, each secret form in a finding, a reproduction, a response, and a human reason, and a symlink at `review`, at `review/rounds`, and at an event file, for the first write and for a retry.
**Verification:** Run `npx jest src/__tests__/unit/review/ReviewEventStore.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 1.5 Repair of the unit test script
**Covers:** NFR-5, D-20
**Dependencies:** none
**TDD:** required
**Affected artifacts:** package.json, src/__tests__/unit/scripts/test-selection.test.ts
**Acceptance criteria:**
1. The `test:unit` script quotes its two expressions and uses the Jest 29 option `--testPathIgnorePatterns`. Before this task, the shell reads `|e2e` as a pipe to a command that does not exist, so the script always fails.
2. `npm run test:unit` exits with code 0 when its tests pass, and with a non-zero code when a test fails.
3. A test lists the files that `test:unit`, `test:integration`, and `test:e2e` select. Each test file of the repository is in exactly one list. `test:unit` selects no file with `e2e` in its path.
4. The scripts `test`, `test:e2e`, `test:ci`, and `validate` do not change.
**Verification:** Run `npx jest src/__tests__/unit/scripts/test-selection.test.ts`, then `npm run test:unit`, then `npm run lint`.

### 2.1 Verdict contract
**Covers:** FR-3, FR-9, NFR-2, NFR-3, D-4
**Dependencies:** none
**TDD:** required
**Affected artifacts:** src/application/services/ReviewVerdict.ts, src/__tests__/unit/review/ReviewVerdict.test.ts
**Acceptance criteria:**
1. One pure function takes the final message of a reviewer as text, with the open round as context. It returns a typed verdict, or a reason code with a detail of at most 300 characters.
2. A verdict is one JSON object with exactly the keys `reviewer`, `type`, `round`, `subject`, `result`, `findings`, and `answers`. A spec finding and a code finding have the fields that D-4 lists.
3. The checks run in the order of D-4: (1) at most 8,192 characters; (2) one JSON object with only white space around it; (3) the strict schema; (4) the reviewer name, type, round, and subject of the open round; (5) one answer for each open finding that the reviewer owns, and no other answer; (6) a `reproduction` or `unconfirmed: true` for each behavioral finding; (7) the result rule of FR-3.4 and FR-3.5; (8) at most 12 blocking findings and at most 12 other findings; (9) a project-relative `path`, or a `location` that exists in the subject; (10) a `late_reason` of 1 to 500 characters for each new blocking finding outside a proven change, only for a reviewer with an earlier valid verdict in the cycle.
4. A reviewer name must match `^[a-z0-9][a-z0-9._-]{0,39}$`. A path that is absolute, has a `..` segment, or has a NUL character is rejected.
5. A verdict that fails a check is malformed. The function does not truncate or repair it, and it returns no finding from it.
6. Tests have one case for each check and for both review types, including 8,192 and 8,193 characters, an unknown key, a missing answer, `approve` with a `maintained` answer, `reject` with suggestions only, a behavioral finding with neither form of evidence, a line location inside and outside a changed section, and a new finding when the change cannot be proven, with and without a reason.
**Verification:** Run `npx jest src/__tests__/unit/review/ReviewVerdict.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 2.2 Author model and reviewer independence
**Covers:** FR-1, D-5
**Dependencies:** none
**TDD:** required
**Affected artifacts:** src/application/services/ReviewerIndependence.ts, src/__tests__/unit/review/ReviewerIndependence.test.ts
**Acceptance criteria:**
1. One function normalizes a model identifier: the text after the last `/`, without a trailing `:<effort>` part, in lower case. `openai-codex/gpt-6.3-astra:max` becomes `gpt-6.3-astra`.
2. An author entry has `model` and `source` (`session`, `orchestrator`, `configured`, or `human`). A list with no entry gives `InvalidParams`.
3. In round 1, the function excludes each candidate that has no model or that has an author identifier, and it returns the excluded names with the reason. With zero independent candidates it returns `NoIndependentReviewer`.
4. In a later round, the function checks every active reviewer against every author identifier of the cycle. A reviewer that is no longer independent gets the mark `unavailable: not-independent`, and its earlier `approve` no longer counts.
5. An equal model on another provider is not independent. A replacement reviewer passes the same check.
6. Tests cover: the three normalization forms (prefix and effort, upper case, no prefix), an equal model on another provider, a missing model, two author sources, zero candidates in round 1, a sole reviewer that loses independence in round 3, and one of two reviewers that loses it.
**Verification:** Run `npx jest src/__tests__/unit/review/ReviewerIndependence.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 2.3 Cycle state machine: rounds, consensus, limit, and choices
**Covers:** FR-1, FR-4, FR-6, FR-7, NFR-4, D-3
**Dependencies:** 1.2, 2.1, 2.2
**TDD:** required
**Affected artifacts:** src/application/services/ReviewCycle.ts, src/__tests__/unit/review/ReviewCycle.rounds.test.ts
**Acceptance criteria:**
1. `apply(cycle, event, context)` is pure. It returns the next cycle or a named error. A rejected transition changes nothing. The round limit is the constant 5, with no setting.
2. The module implements T1 to T10 of the design table: `open`; `open` when every due reviewer lost its independence (the round is counted as `incomplete` with zero dispatches, and the state is `awaiting-choice`); `record` with consensus, with no consensus, and with an unavailable or excluded reviewer; `choose` with keep, replace, drop, or decide; and `stop` from `not-started`, `in-review`, `awaiting-choice`, and `consensus`.
3. The due reviewers of a round are each active reviewer with an open finding, and each active reviewer with no valid `approve` for the current subject key. In round 1 and after a subject change, every active reviewer is due.
4. Response rules: one `open` call carries exactly one response for each open finding and each required fix. `fixed` needs current content that differs from `base`. `disputed` needs a reason of 1 to 1,000 characters and is not valid for a required fix. An absent response to a suggestion or a minor finding is stored as `listed`. `applied` is valid only with a `fixed` response in the same call.
5. Choice rules: one entry for each unavailable or excluded reviewer. Each drop needs a decision for each open finding that the reviewer owns. A replacement is independent, has a new name in the cycle, and becomes the owner of the open findings. One or more active reviewers remain. After round 5, only drops are permitted. For `code`, a drop with `must-fix` needs a bound tree.
6. The consensus predicate is: each active reviewer is independent and has a valid `approve` with exactly the key `subject` of the cycle; zero open findings; zero required fixes. The predicate does not read the tree.
7. The errors come in this order: `FeatureCompleted` or `PhaseNotApproved`; `ReviewRoundLimitReached`; `ReviewChoicePending`; `ReviewCycleClosed`; `ReviewRoundConflict`; `ReviewResponseMissing` with the finding ID and the failed rule. An invalid choice gives `InvalidParams` with the rule and the reviewer or finding.
8. A cycle has at most 4 active reviewers. A test with 4 reviewers that always reject stores exactly 20 verdicts, then gets `escalated` and a rejected round 6. A test replaces all 4 reviewers in each of rounds 1 to 4.
9. A table test covers each pair of state and event for T1 to T10, including each rejected pair, each mixed choice, and each response rule: `fixed` on unchanged content, `fixed` after an undo, `fixed` after an incomplete round, a dispute with 0, 1,000, and 1,001 characters, and two responses for one finding.
**Verification:** Run `npx jest src/__tests__/unit/review/ReviewCycle.rounds.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 2.4 Cycle state machine: human decision, required fixes, new cycle, and changed subject
**Covers:** FR-4, FR-6, FR-10, D-3
**Dependencies:** 2.3
**TDD:** required
**Affected artifacts:** src/application/services/ReviewCycle.ts, src/__tests__/unit/review/ReviewCycle.decisions.test.ts
**Acceptance criteria:**
1. The module implements T11 to T17: `decide` with a decision for each open finding; `advise-open` and `advise-record` (code only, one or more open findings, `advice` is `none`); `respond` with `fixed` in `human-decided`, which closes required fixes with no round; `confirm` (code only, zero open findings, zero required fixes); the human approval of a spec phase, after which `consensus` stays and every other state becomes `human-decided`; `start-cycle`, which gives a new cycle with no finding and no fix; and `decide` with `humanReview` from `not-started`.
2. T18 for `code`: a `consensus` whose `subject` has an epoch that differs from the epoch of the current subject key becomes `in-review` with fewer than 5 rounds, and `escalated` in every other case. The module applies T18 to the resulting state at the end of each accepted event. T18 compares only epochs and needs no tree.
3. T18 for a spec phase is derived from the revision number at each read.
4. A new subject does not change `awaiting-choice`, `escalated`, or `human-decided`, and `open` in `escalated` or `human-decided` gives `ReviewCycleClosed`.
5. `since` and `base` of a finding and of a required fix have the values that "State added to `spec.json`" defines. A `decide` without a tree stores the `base` `unavailable`. In `human-decided`, a `fixed` response for `code` closes the fix with the mark `change not proven` when the tree is unavailable or when `base` is `unavailable`.
6. `stop` in each permitted state, followed by a new revision, starts no round.
7. The named tests of D-3 pass: a reviewer approves A, the runtime observes B at `record`, A is restored, and every active reviewer is due; every reviewer approves A while git is not available at `record`, git returns, and the consensus for A is satisfied; consensus in round 5, a git failure in status, and git returns, with no state change; round 5 on A is open, status saves B, git is lost, every reviewer approves A, and the stored state is `escalated`, also after a restart and a second git failure; the same sequence in round 2 gives `in-review`; a drop with `must-fix` without git is rejected, and the same drop with `accept-risk` is accepted; a reviewer rejects A, is unavailable in the next round, status saves B, A is restored, and git is lost, and no sequence then closes the fix on the unchanged A and gives `consensus`.
8. A table test covers each pair of state and event for T11 to T18, including each rejected pair.
**Verification:** Run `npx jest src/__tests__/unit/review/ReviewCycle.decisions.test.ts`, then `npx jest src/__tests__/unit/review/ReviewCycle.rounds.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 2.5 Search tests of the cycle module
**Covers:** FR-6, NFR-4, D-3
**Dependencies:** 2.4
**TDD:** not-applicable — test-only slice: the searches pass on a correct module, so a failing first run is not possible; criterion 4 proves that each assertion can fail
**Affected artifacts:** src/__tests__/unit/review/ReviewCycle.search.test.ts
**Acceptance criteria:**
1. An exhaustive search drives the production module with 2 reviewers and 3 rounds, with each order of edits, undos, git failures, lost independence, and human events.
2. A random search drives it with 4 reviewers and 5 rounds. It uses a fixed seed and prints the seed on a failure.
3. Both searches assert: at most 5 rounds; at most 4 verdicts in a round; no consensus with an approval of another key or of a reviewer that is not independent; at least one due reviewer for each `open` in `in-review` that satisfies the response rules; no open finding without an active owner in `in-review`; no `fixed` response on the true content of the decision, except with the mark `change not proven`; no stored `consensus` with an epoch that differs from the saved epoch; no exit from `escalated` or `human-decided` without a human event; and a path to `consensus` or `human-decided` from every state, also without git.
4. A self-check runs the search with two transition functions that are wrong on purpose: one keeps an out-of-date consensus, and one closes a fix on unchanged content. The search reports a violation for each.
5. The file runs in less than 60 s.
**Verification:** Run `npx jest src/__tests__/unit/review/ReviewCycle.search.test.ts`, then `npm run lint`.

### 2.6 Section index, changed parts, and handoff text
**Covers:** FR-2, FR-3, FR-7, NFR-2, NFR-3, D-7
**Dependencies:** 1.4
**TDD:** required
**Affected artifacts:** src/application/services/ReviewHandoff.ts, src/__tests__/unit/review/ReviewHandoff.test.ts
**Acceptance criteria:**
1. The section index splits a spec artifact at each heading of level 1 to 3. The key of a section is its ID (`FR-6`, `D-3`, `2.1`, `E2E-4`) or its heading text, cut at 100 characters. The index holds the key, the line range, and the SHA-256 of each section, with at most 5,000 sections and 1 MiB.
2. An artifact above this limit gets no index. A `location` must then be a `line:<number>` inside the artifact, and no change is provable.
3. For each reviewer, the changed parts of a spec round come from a comparison of the section hashes with the round of that reviewer's last valid verdict in the cycle. `line:<number>` maps to the section that contains the line. A part is a proven change only when the comparison is available and shows a difference.
4. The handoff text comes from a fixed template. It contains: the rules (read-only, no file write, no `sdd-mcp` tool call, no further delegation, `specialistDepth: 1`); the subject; the path of the artifact or of the change list; the path of the input event file; the cycle IDs of the open findings that this agent must answer; the definition of a blocking finding; and the result skeleton with the fixed values. It never contains artifact text, finding text, author text, or a diff.
5. The third-model text comes from the same module and has the same rule sentences.
6. The module builds the fixed text and the finding IDs first, for at most 48 open findings of one reviewer. It adds changed parts while the text has at most 7,000 characters. When a part does not fit, the text gives the count of the omitted parts and the path of the complete list. A text above 8,192 characters gives `InternalError`.
7. Tests cover: 48 findings with 5,000 changed paths of 500 characters and names of maximum length (at most 2,048 estimated tokens, correct omitted count); no finding text and no artifact text in a handoff; each rule sentence of NFR-3.3 in both texts; added, removed, and changed sections; a reviewer that was skipped or unavailable in the previous round; a replacement; and an artifact with 100,000 headings.
**Verification:** Run `npx jest src/__tests__/unit/review/ReviewHandoff.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 3.1 `sdd-review-round` tool: open and record for a spec phase
**Covers:** FR-1, FR-2, FR-3, FR-5, NFR-3, NFR-4, D-5, D-6, D-18
**Dependencies:** 1.4, 2.4, 2.6
**TDD:** required
**Affected artifacts:** src/application/services/ReviewRoundService.ts, src/application/services/GuideCatalog.ts, src/infrastructure/mcp/sddToolDefinitions.ts, src/adapters/cli/SDDToolAdapter.ts, src/infrastructure/di/container.ts, src/__tests__/unit/review/ReviewRoundService.open-record.test.ts, src/__tests__/unit/runtime/SDDToolAdapter.inventory.test.ts, src/__tests__/unit/cli/documentation-consistency.test.ts, src/__tests__/unit/cli/review-rounds.e2e.test.ts, README.md, docs/WORKFLOW.md, ARCHITECTURE.md, .claude-plugin/plugin.json, .spec/steering/tech.md, src/__tests__/unit/cli/governed-workflow.e2e.test.ts, src/__tests__/unit/jev/sddJevCheckTool.test.ts, src/__tests__/unit/runtime/entrypoints.stdio.test.ts, src/application/services/WorkflowEngineService.ts
**Acceptance criteria:**
1. The runtime defines the tool `sdd-review-round` with the common inputs `featureName`, `type`, `action`, and `expectedGateRevision`. It is in the default registration, before `sdd-jev-check`. This task accepts the types `requirements`, `design`, and `tasks` and the actions `open` and `record`.
2. `open` needs a revision that passed validation, in a phase that is not approved. It carries the authors, the reviewers in round 1, and the complete set of responses. It stores the attempt before any agent starts: one `input` event with the subject, the author identifiers, each reviewer with name, provider or agent, and model, the section index, and the open findings with statement, proposed change, and author response.
3. `open` returns one finished handoff text for each dispatched reviewer, and the names of the excluded reviewers with the reason.
4. `record` takes one entry for each dispatched reviewer: the verdict text, or `unavailable` with a reason. A missing or an extra entry gives `InvalidParams`. The runtime stores a valid verdict with no change other than the gate redaction. A malformed or stale verdict makes its reviewer unavailable, with the reason code.
5. The runtime gives each new finding a cycle ID (`F1`, `F2`, and so on) and stores the reviewer's own `id` next to it.
6. Of two concurrent `open` calls, one succeeds and one gets `RevisionConflict`. After a stop between `open` and `record`, the round stays open, and a second `open` gives `ReviewRoundConflict`.
7. Each result contains the cycle, the round, the limit 5, the state, the counts of open findings and required fixes, the new gate revision, and a `guide` from a fixed catalog of at most 16 entries of at most 200 bytes each.
8. A call on a feature that is not gated gives `GateNotApplicable` and no write.
9. The inventory tests, the inventory sentences of `README.md`, `docs/WORKFLOW.md`, and `ARCHITECTURE.md`, the Claude plugin manifest, and the steering files state 13 defined tools, 12 by default, and they name the new tool.
10. The e2e cases E2E-1 to E2E-6 pass.
11. The existing tests that fix the tool count, the position of `sdd-jev-check`, or the size of `tools/list` get the new values: 13 defined tools, 12 by default, `sdd-jev-check` last, at most 6,200 bytes with JEV off, and at most 7,900 bytes with JEV on. The definitions of the 11 retained tools do not change.
12. The submission result of a gated spec phase always carries a `guide`. After a passed validation, the guide selects the round protocol of this feature in place of the single consensus review of version 7.1.0. After a failed validation, the guide tells the agent to revise the draft and to start no round. A test asserts both guides for each of the three phases, and the absence of a guide for a feature that is not gated.
**Verification:** Run `npx jest src/__tests__/unit/review/ReviewRoundService.open-record.test.ts`, then `npm run build`, then `npx jest src/__tests__/unit/runtime`, then `npx jest src/__tests__/unit/jev/sddJevCheckTool.test.ts`, then `npx jest src/__tests__/unit/cli/governed-workflow.e2e.test.ts`, then `npx jest src/__tests__/unit/cli/documentation-consistency.test.ts`, then `npx jest src/__tests__/unit/cli/review-rounds.e2e.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 3.2 Later rounds: author responses, due reviewers, and changed parts
**Covers:** FR-1, FR-4, FR-7, NFR-2, D-3, D-6, D-7
**Dependencies:** 3.1
**TDD:** required
**Affected artifacts:** src/application/services/ReviewRoundService.ts, src/__tests__/unit/review/ReviewRoundService.later-rounds.test.ts, src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Acceptance criteria:**
1. `open` in round 2 or later gives `ReviewResponseMissing`, with the finding ID and the failed rule, when a response is missing, repeated, or invalid. `fixed` for a spec finding needs a revision later than `base`.
2. When the subject changed, `open` dispatches every active reviewer. When it did not change, `open` dispatches each active reviewer with an open finding and each active reviewer with no valid `approve` for the current subject key. Every other `approve` carries over.
3. `open` checks every active reviewer for independence, not only the due reviewers. A reviewer that lost its independence is not dispatched and is stored as `unavailable: not-independent`; `record` then gives `awaiting-choice`, and not `consensus`.
4. The `input` event holds, for each reviewer, the changed sections since the round of its last valid verdict. `record` passes the proven changes to the verdict check, so a new blocking finding outside a proven change needs a `late_reason`.
5. The runtime stores `applied`, `declined`, or `listed` for each suggestion. A suggestion never makes a reviewer due.
6. A request for round 6 gives `ReviewRoundLimitReached`, and `spec.json` is byte-identical, also after a subject change.
7. The e2e cases E2E-7 to E2E-12 pass.
**Verification:** Run `npx jest src/__tests__/unit/review/ReviewRoundService.later-rounds.test.ts`, then `npx jest src/__tests__/unit/cli/review-rounds.e2e.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 3.3 Human actions on a cycle: choose, stop, decide, respond, start-cycle, and summary
**Covers:** FR-4, FR-5, FR-6, FR-16, NFR-3, D-2, D-6
**Dependencies:** 3.2
**TDD:** required
**Affected artifacts:** src/application/services/ReviewRoundService.ts, src/infrastructure/mcp/sddToolDefinitions.ts, src/adapters/cli/SDDToolAdapter.ts, src/__tests__/unit/review/ReviewRoundService.human.test.ts, src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Acceptance criteria:**
1. The tool accepts `choose` (`continue` with one entry for each unavailable or excluded reviewer, or `decide`), `stop`, `decide`, `respond`, `start-cycle`, and the read-only `summary`.
2. `decide` for a spec phase gives each open finding the decision `overruled` or `must-change`, and it can carry the text of directed changes. The decision event stores this text. For a spec phase, only a `must-change` finding becomes a required fix. `respond` stores `fixed` for required fixes in `human-decided`, and `declined` or `listed` for suggestions outside a round.
3. Each action stores one event file with the finding IDs, the decision or choice, the reason, the subject, the decider `human`, and a timestamp. `start-cycle` stores the human instruction with the new cycle number.
4. `summary` returns, for each open finding and each required fix: the ID, the reviewer, the class or severity, the number of rounds open, the last author response, the statement cut at 300 characters, and the path of the full text. It also returns each verdict result, each suggestion and minor finding with its response, each third-model position, and the reason for an escalation. It makes no write.
5. When the event store check fails, only `start-cycle` on a human instruction and the human approval are possible. `start-cycle` is then possible also with an open round, and the damaged cycle gets the mark `abandoned`. Every other action gives `ReviewRoundConflict`.
6. A `decide` or `respond` call whose event file would exceed 4 MiB gives `InvalidParams` and stores nothing.
7. The e2e cases E2E-13 to E2E-18 and E2E-51 pass.
**Verification:** Run `npx jest src/__tests__/unit/review/ReviewRoundService.human.test.ts`, then `npx jest src/__tests__/unit/cli/review-rounds.e2e.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 3.4 Approval integration and a new revision after consensus
**Covers:** FR-2, FR-4, NFR-1, D-1, D-3, D-8
**Dependencies:** 3.3
**TDD:** required
**Affected artifacts:** src/application/services/WorkflowEngineService.ts, src/application/services/ApprovalSettings.ts, src/application/services/ReviewRoundService.ts, src/__tests__/unit/review/ReviewApproval.test.ts, src/__tests__/unit/workflow/WorkflowEngineService.delegated-approval.test.ts, src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Acceptance criteria:**
1. `approve` keeps its interface. A human approval is possible in every cycle state, also with a damaged event file. When the cycle is not in `consensus`, the approval stores one decision event: an open round becomes `incomplete`, each open finding and each required fix that is not closed gets `overruled`, and the state becomes `human-decided`.
2. A delegated approval of a gated phase with a cycle needs all of these conditions: the state after T18 is `consensus` for the exact revision and SHA-256; no reviewer has the status `dropped`; `approval.mode` is `delegated-reviewer`; `approval.reviewers` is set explicitly in `.spec/sdd-config.json` and lists every active reviewer; and `approvedBy` is an active reviewer. `resolveApprovalSettings` returns whether the list was set explicitly.
3. A failed condition gives `ReviewConsensusMissing` with the name of the condition, writes no sidecar, and leaves the phase unapproved. The implicit default `["agy"]` fails the condition.
4. On success, the runtime writes one 6-key sidecar for each active reviewer at the 7.1.0 path, from the stored verdicts and with the containment check, and then continues with the 7.1.0 checks.
5. A gated phase with no cycle, and each feature that is not gated, keep the 7.1.0 rules for 5-key and 6-key sidecars.
6. The submission of a phase never writes `review_gates`. After consensus for revision n and a submission of revision n+1, the cycle reads as `in-review`, or as `escalated` after round 5; the next accepted review call or the approval stores that state.
7. A test stops the process at each step of the submission journal after consensus: status recovers, and `review_gates` is byte-identical.
8. A review round and a delegated approval never record the test-case checkpoint.
9. The e2e cases E2E-19 to E2E-23 pass.
**Verification:** Run `npx jest src/__tests__/unit/review/ReviewApproval.test.ts`, then `npx jest src/__tests__/unit/workflow`, then `npx jest src/__tests__/unit/cli/review-rounds.e2e.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 3.5 Status of spec review cycles and next actions
**Covers:** FR-5, NFR-1, D-19
**Dependencies:** 3.4
**TDD:** required
**Affected artifacts:** src/application/services/GateStatus.ts, src/application/services/WorkflowEngineService.ts, src/__tests__/unit/review/GateStatus.spec.test.ts, src/__tests__/unit/workflow/WorkflowEngineService.status.test.ts, src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Acceptance criteria:**
1. For a gated feature, status adds one `gates` object. For each of `requirements`, `design`, and `tasks` it holds the cycle number, the round, the limit, the state, an open-round flag, and the counts of open findings and required fixes. It also holds the gate revision.
2. The next action has three new kinds for a spec phase: `review-round`, `review-choice`, and `review-decision`. A table test confirms the next action of each cycle state. The existing kinds keep their meaning.
3. The status of one feature runs the event store check and lists a conflict as a blocker. The list of all features shows the stored state and runs no check.
4. The status result and each task progress result of a gated feature carry a `guide` from the catalog of 3.1. A test asserts the guide of each cycle state.
5. After a process restart, status reports the same cycle number, round, state, and counts.
6. A feature that is not gated gets no new field. The snapshot tests of status and the compatibility test of 1.1 pass with no change.
7. The e2e case E2E-24 passes.
**Verification:** Run `npx jest src/__tests__/unit/review/GateStatus.spec.test.ts`, then `npx jest src/__tests__/unit/workflow`, then `npx jest src/__tests__/unit/cli/review-rounds.e2e.test.ts`, then `npx jest src/__tests__/unit/cli/review-compat.e2e.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 4.1 Acceptance criterion identifiers
**Covers:** FR-11, NFR-1, D-12, D-19
**Dependencies:** 3.5
**TDD:** required
**Affected artifacts:** src/application/services/AcceptanceCriteria.ts, src/application/services/WorkflowValidationService.ts, src/application/services/WorkflowEngineService.ts, src/__tests__/unit/review/AcceptanceCriteria.test.ts, src/__tests__/unit/workflow/WorkflowValidationService.test.ts
**Acceptance criteria:**
1. `acceptanceCriterionIds(requirementsContent)` is pure. For each `FR-N` or `NFR-N` section, it reads the raw lines of the `Acceptance Criteria` value, before any trim, and without fenced code.
2. A numbered line is white space, digits, a period, and a space. A tab counts to the next multiple of 4 columns. The first numbered item sets the top-level indent of the section: the indent of its line, or the indent of the label line when the item is on the label line. A numbered line with a larger indent is nested and gets no identifier.
3. The identifier is `<section ID>.<item number>`: item 2 under `FR-3` is `FR-3.2`, and item 1 under `NFR-2` is `NFR-2.1`.
4. For a gated feature, `validateRequirements` reports `AcceptanceNumberingInvalid` with the section ID when the numbers of a section are not 1 to n in order. For a feature that is not gated, the function is not called, and a 7.1.0 fixture with irregular numbering still validates.
5. The runtime derives the list on each use and stores no copy.
6. One formatter gives the range form of a list, for example `FR-1.1-10, FR-2.1-6`. Tests with 1, 10, 120, and 1,000 sections expand the range form and compare it with the complete list.
7. Unit tests cover: an inline first item, nested items with 2, 3, and 4 spaces and with a tab, a list that starts with an indent of 2, a nested item below an inline first item, a continuation line, a fenced code block, a skipped number, a repeated number, and the same list from two equal documents.
**Verification:** Run `npx jest src/__tests__/unit/review/AcceptanceCriteria.test.ts`, then `npm run test:unit`, then `npx jest src/__tests__/unit/cli/review-rounds.e2e.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 4.2 Acceptance regression map validation
**Covers:** FR-12, NFR-3, D-13
**Dependencies:** 4.1
**TDD:** required
**Affected artifacts:** src/application/services/AcceptanceMap.ts, src/application/services/WorkflowValidationService.ts, src/application/services/WorkflowEngineService.ts, src/__tests__/unit/review/AcceptanceMap.test.ts, src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Acceptance criteria:**
1. The parser reads each `### E2E-N: title` section with the labels `Covers`, `Owner task`, `Test file`, `Given`, `When`, and `Then`, and one `### Not applicable` section with lines of the form `- <criterion ID>: not-applicable — <reason>`. The task parser and its rules do not change.
2. For a gated feature, `validateTasks` adds these blockers: `AcceptanceCoverageMissing` (an identifier with no case and no entry), `UnknownAcceptanceId`, `UnknownTaskId`, `AcceptanceMapConflict` (an identifier with a case and an entry), `AcceptanceCaseInvalid` (a missing label, or a text above 500 characters), `InvalidTestFilePath` (the existing project-relative path rule), `TestFileNotPlanned` (the owner task does not list the test file in its affected artifacts), and `NotApplicableReasonMissing`.
3. Each blocker names its identifier or its case and fails validation. The list of blockers keeps its existing bound.
4. The result of a gated tasks submission adds `acceptance`: the total number of criteria, each not-applicable identifier with its reason, and every e2e case with its ID, title, and covered identifiers.
5. The runtime checks the structure only. It does not judge the text of a case.
6. A feature that is not gated gets no new blocker and no new field.
7. Unit tests have one case for each blocker, a case that covers three identifiers, a map with only not-applicable entries, and a comparison of the cases in the result with the cases in the artifact.
8. Each e2e fixture of tasks 3.1 to 3.5 that submits a tasks revision of a gated feature gets a valid map with only not-applicable entries. The cases E2E-1 to E2E-24 then pass with no other change.
**Verification:** Run `npx jest src/__tests__/unit/review/AcceptanceMap.test.ts`, then `npm run test:unit`, then `npx jest src/__tests__/unit/cli/review-rounds.e2e.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 4.3 Regression command settings
**Covers:** FR-13, NFR-1, D-14
**Dependencies:** 1.3
**TDD:** required
**Affected artifacts:** src/application/services/EvidenceSettings.ts, src/__tests__/unit/evidence/EvidenceSettings.test.ts
**Acceptance criteria:**
1. `resolveEvidenceSettings` reads three new keys of `.spec/sdd-config.json`: `evidence.regressionCommand`, `evidence.regressionTimeoutMs`, and `evidence.regressionCommandChanges`. No environment variable changes them.
2. `regressionCommand` passes the checks of `verifyCommand` (a valid argv, an allowed program, no inline code) and the credential check of 1.3.
3. `regressionTimeoutMs` has the default 600000 and stays inside the range 5000 to 600000. It is separate from the task evidence timeout.
4. `regressionCommandChanges` is an integer of 0 or more, and a missing key means 0. One function gives the command SHA-256, which covers the argv and this count.
5. An invalid value is ignored with one warning that does not contain the value, and the command then counts as missing.
6. `verifyCommand` keeps its 7.1.0 rules. Each valid 7.1.0 config loads with no new warning.
7. Unit tests cover: an invalid argv, inline code, a program that is not allowed, the two range limits, and each credential form.
**Verification:** Run `npx jest src/__tests__/unit/evidence/EvidenceSettings.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 4.4 CI report
**Covers:** FR-15, D-16
**Dependencies:** 4.2, 4.3
**TDD:** required
**Affected artifacts:** src/application/services/CiReport.ts, src/application/services/WorkflowEngineService.ts, src/__tests__/unit/review/CiReport.test.ts
**Acceptance criteria:**
1. One pure function reads `.github/workflows/*.yml`, `.github/workflows/*.yaml`, `.gitlab-ci.yml`, `.circleci/config.yml`, `azure-pipelines.yml`, `bitbucket-pipelines.yml`, and `Jenkinsfile` through the file system port. It reads at most 50 files and at most 256 KB of each file.
2. It searches for the command argv joined with single spaces. It returns `found` with the first path, `not-found`, or `no-ci-config`.
3. A read error on one file counts as no match for that file. The function never throws, starts no process, and opens no network connection.
4. The result is a `ciReport` field in the result of a gated tasks submission. Nothing reads the field for a decision.
5. Unit tests with a file system stub cover each result, a large file, a read error, and a command in a YAML list. One test asserts zero calls of the process port.
**Verification:** Run `npx jest src/__tests__/unit/review/CiReport.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 4.5 `sdd-gate` tool: check-command, set-command, and the command at the tasks approval
**Covers:** FR-11, FR-12, FR-13, FR-15, NFR-3, D-6, D-8, D-13, D-14
**Dependencies:** 3.5, 4.4
**TDD:** required
**Affected artifacts:** src/application/services/GateService.ts, src/application/services/WorkflowEngineService.ts, src/infrastructure/mcp/sddToolDefinitions.ts, src/adapters/cli/SDDToolAdapter.ts, src/infrastructure/di/container.ts, src/__tests__/unit/review/GateService.command.test.ts, src/__tests__/unit/runtime/SDDToolAdapter.inventory.test.ts, src/__tests__/unit/cli/documentation-consistency.test.ts, src/__tests__/unit/cli/review-gates.e2e.test.ts, README.md, docs/WORKFLOW.md, ARCHITECTURE.md, .claude-plugin/plugin.json, .spec/steering/tech.md, src/__tests__/unit/cli/governed-workflow.e2e.test.ts, src/__tests__/unit/jev/sddJevCheckTool.test.ts, src/__tests__/unit/runtime/entrypoints.stdio.test.ts
**Acceptance criteria:**
1. The runtime defines the tool `sdd-gate` with the inputs `featureName`, `action`, and `expectedGateRevision`. It is in the default registration, before `sdd-jev-check`. This task accepts the read-only action `check-command` and the action `set-command`.
2. Both actions run every check of 4.3 on the candidate. Both build the complete new content of the config file in memory and reject the command when that content is above 16,384 bytes. `check-command` writes nothing.
3. `set-command` keeps every other key of the config file and writes the file atomically, with a containment check and a compare-and-swap on the content that the call read. A config file that is not valid JSON, a symlink, or a result above 16,384 bytes gives `InvalidParams` and does not change the file.
4. When `set-command` changes the argv, the same write adds 1 to `evidence.regressionCommandChanges`. No call decreases the count. A call with the same argv changes nothing. Of two concurrent calls from two features, neither count is lost.
5. In the feature that made the call, `set-command` removes a stored regression pass in the same call.
6. The approval of a gated tasks phase with one or more e2e cases needs a valid command. A missing command gives `RegressionCommandMissing`, and the error names the setting. A map with zero e2e cases needs no command.
7. A rejected credential is not in the config file, an event file, a message, or the log.
8. The inventory tests, the inventory sentences of `README.md`, `docs/WORKFLOW.md`, and `ARCHITECTURE.md`, the Claude plugin manifest, and the steering files state 14 defined tools, 13 by default, and they name the new tool. A size test keeps the two new advertised definitions at or below 2,600 bytes together.
9. The e2e cases E2E-25 to E2E-28 pass.
10. The existing tests that fix the tool count, the position of `sdd-jev-check`, or the size of `tools/list` get the new values: 14 defined tools, 13 by default, `sdd-jev-check` last, at most 7,200 bytes with JEV off, and at most 8,900 bytes with JEV on.
11. Each result of `sdd-gate` carries a `guide` from the catalog of 3.1.
**Verification:** Run `npx jest src/__tests__/unit/review/GateService.command.test.ts`, then `npm run build`, then `npx jest src/__tests__/unit/runtime`, then `npx jest src/__tests__/unit/jev/sddJevCheckTool.test.ts`, then `npx jest src/__tests__/unit/cli/governed-workflow.e2e.test.ts`, then `npx jest src/__tests__/unit/cli/documentation-consistency.test.ts`, then `npx jest src/__tests__/unit/cli/review-gates.e2e.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 4.6 Gate details in status and in the compact context
**Covers:** FR-11, FR-13, NFR-1, NFR-2, D-19
**Dependencies:** 4.5
**TDD:** required
**Affected artifacts:** src/application/services/ContextCompactionService.ts, src/application/services/GateStatus.ts, src/application/services/WorkflowEngineService.ts, src/__tests__/unit/context/ContextCompactionService.test.ts, src/__tests__/unit/review/GateStatus.details.test.ts, src/__tests__/unit/cli/review-gates.e2e.test.ts
**Acceptance criteria:**
1. The gate details are two complete texts: the identifier list in the range form of 4.1, and the regression command as a JSON array. They are present when the design is approved, and they are never cut.
2. The result of a context load for a gated feature has the field `gateDetails` with both texts, outside the bounded `content`.
3. When the runtime publishes the handoff, it also writes both texts to `context/gates.md`, with the containment check. The file is derived: the next load writes it again when it is missing or old, and no decision reads it.
4. Inside `content`, the runtime adds the texts as two lines only when the complete fixed part with these lines fits the requested budget. If they do not fit, it adds the line `- Gate details: context/gates.md`. If this line does not fit, it adds nothing. The new lines never cause `ContextBudgetTooSmall`.
5. The `gates` object of status shows the complete regression command.
6. A budget test uses 20 blocked tasks with 50-character IDs and 160-character summaries, 120 identifiers, and a regression command with two arguments of 4,096 characters: the load succeeds, and `gateDetails` and `context/gates.md` contain both complete texts. The same test uses the largest regression command alone, the largest verify command alone (the result is the same as in 7.1.0), and both commands in one config file of at most 16,384 bytes.
7. A test loads the context with only requirements and design approved and finds the complete identifier list.
8. A feature that is not gated gets no new field, no new line, and no new file.
9. The e2e case E2E-29 passes.
**Verification:** Run `npx jest src/__tests__/unit/context/ContextCompactionService.test.ts`, then `npx jest src/__tests__/unit/review/GateStatus.details.test.ts`, then `npx jest src/__tests__/unit/cli/review-gates.e2e.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 5.1 Strict tree observation and storable trees
**Covers:** FR-8, NFR-1, D-9
**Dependencies:** 1.2
**TDD:** required
**Affected artifacts:** src/application/services/WorkingTreeFingerprint.ts, src/application/services/TreeBindingCodec.ts, src/application/services/WorkflowEngineService.ts, src/__tests__/unit/evidence/WorkingTreeFingerprint.test.ts, src/__tests__/unit/workflow/WorkflowEngineService.tree-binding.test.ts
**Acceptance criteria:**
1. The tree observation gets a strict option, which the runtime uses for a gated feature. When the `HEAD` lookup fails, the strict option runs `git status --porcelain=v2 --branch`. Only a successful result with `branch.oid (initial)` means a branch with no commit. Every other result makes the tree `unavailable`.
2. A feature that is not gated keeps the present lookup. The same input gives the 7.1.0 result.
3. `beginImplementation` of a gated feature stores the bound tree as `review_gates.feature_start`, in the existing binding format. Before the write, the runtime checks the tree with the validation function of the format. If the list of uncommitted files does not fit (more than 200 entries, a path above 500 characters, or a backslash in a path), it stores the head and the identity with an empty list and the mark `dirty_truncated`.
4. `beginImplementation` never fails because of the starting point. It returns a warning that the code review will be a human review.
5. For a gated feature, the same check applies to each tree that a task action stores (`start_tree` and the tree of an evidence run). A tree that does not fit no longer gives `StateInvariantViolation`: the task continues, and its completion uses the 7.1.0 rule for a start tree that cannot be compared.
6. If the path of the project folder inside the repository does not fit the format, the tree is `unavailable` with the reason `git-failed`.
7. Tests with the existing git test port: only the `HEAD` lookup fails (the tree is `unavailable`); a real branch with no commit is still bound; 201 uncommitted files, a path of 501 characters, and a backslash in a path each stay uncommitted from `beginImplementation` through the start, RED, GREEN, and completion of one task; and a project folder with a backslash in its path.
**Verification:** Run `npx jest src/__tests__/unit/evidence/WorkingTreeFingerprint.test.ts`, then `npx jest src/__tests__/unit/workflow/WorkflowEngineService.tree-binding.test.ts`, then `npx jest src/__tests__/unit/cli/review-compat.e2e.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 5.2 Subject key, observation, and epoch
**Covers:** FR-4, FR-8, FR-14, D-9
**Dependencies:** 4.3, 5.1
**TDD:** required
**Affected artifacts:** src/application/services/ChangeIdentity.ts, src/__tests__/unit/review/ChangeIdentity.test.ts
**Acceptance criteria:**
1. The change identity is the `sha256` of the bound tree. It excludes only `.spec/specs/` and `.spec/reviews/`, and it does not change when the same content is committed.
2. `review_gates.observed` holds the last saved change identity, the command SHA-256 of 4.3, and the epoch. The first saved observation has the epoch 1. The epoch increases by 1 when a bound identity differs from the saved one, or when the command SHA-256 differs from the saved one.
3. The subject key for `code` is `<change identity>#<epoch>`. A record that is made without a tree has the key `unavailable#<epoch>`. An unavailable tree changes neither the saved identity nor the epoch. A changed command still increases the epoch.
4. The module returns a new observation for a save only when every task is complete and `review_gates.completed` is absent. A rejected call and a read-only action compute the key in memory and save nothing.
5. Tests: an edit from A to B and back to A with an observation of B gives the keys `A#1`, `B#2`, and `A#3`; an edit and its undo between two observations are not visible; a commit of unchanged content; an edit in `.spec/steering/`; an edit in `.spec/specs/`; an untracked file; an ignored file; each unavailable reason; and a git failure of one call, which changes neither the epoch nor the state.
**Verification:** Run `npx jest src/__tests__/unit/review/ChangeIdentity.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 5.3 Feature change list
**Covers:** FR-8, D-9
**Dependencies:** 1.4, 5.1
**TDD:** required
**Affected artifacts:** src/application/services/ChangeIdentity.ts, src/__tests__/unit/review/ChangeList.test.ts
**Acceptance criteria:**
1. The feature change list is the comparison of the starting point with the current tree. It is stored in a `changes` event file of at most 4 MiB and 5,000 paths, with each path as git reports it. There is no partial list.
2. The function returns `ChangeCoverageUnavailable` when the starting point is missing or cannot be rebuilt (a 7.1.0 runtime started the implementation, the tree was not bound or did not fit the format, or the starting commit no longer exists), and when the list exceeds a limit.
3. The function returns `ChangeIdentityUnavailable` with the reason when the current tree is `unavailable` (no git repository, a git failure, the 10 s deadline, or more than 2,000 uncommitted files).
4. Tests: a start with 200 uncommitted files, of which one is reverted and is then in the list; a clean start with 500 uncommitted files at the review, which gives a complete list; a removed starting commit; and a list above each limit.
**Verification:** Run `npx jest src/__tests__/unit/review/ChangeList.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 5.4 Validity rule for a regression pass and a confirmation
**Covers:** FR-8, FR-10, FR-14, D-9
**Dependencies:** 5.2
**TDD:** required
**Affected artifacts:** src/application/services/GateValidity.ts, src/__tests__/unit/review/GateValidity.test.ts
**Acceptance criteria:**
1. One function decides whether a regression pass or a confirmation is valid. Status and completion both use it.
2. A record is valid when all of these conditions are true: its `implementation_revision` equals the current one; its order is higher than the order of each fix record; and its key equals the current subject key. A regression pass also needs an argv that equals the configured command.
3. While the tree is unavailable, the current key is `unavailable#<epoch>`. A confirmation with this key also needs an order higher than the order of the latest valid regression pass, but only when the map has one or more e2e cases.
4. When the tree is available again, a record with an `unavailable` key is not valid.
5. A table test covers each order of task record, fix, regression pass, and confirmation, with a bound tree, with no git repository, and with no git repository and zero e2e cases.
6. Epoch tests: an edit, a status call, an undo, and a restart make a confirmation and a regression pass invalid; a command that is changed and restored does the same for a regression pass, with a tree and with no git repository.
**Verification:** Run `npx jest src/__tests__/unit/review/GateValidity.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 5.5 Phase of a gated feature after the last task
**Covers:** FR-14, NFR-1, D-15
**Dependencies:** 3.5
**TDD:** required
**Affected artifacts:** src/application/services/WorkflowEngineService.ts, src/application/services/GateStatus.ts, src/__tests__/unit/review/PhaseInvariant.test.ts, src/__tests__/unit/workflow/WorkflowEngineService.evidence.test.ts
**Acceptance criteria:**
1. For a gated feature, the phase is `implementation-completed` only when every task is complete and `review_gates.completed` exists. The record of the last task leaves the phase `implementation`. The RED, GREEN, and COMPLETE rules of each task do not change.
2. `assertV5Invariants` uses this rule for a gated feature and the 7.1.0 rule for every other feature.
3. When a 7.1.0 runtime stored the completed phase with no completion record, the new runtime reads the feature as not complete, shows the blocker `completed without gates by an older runtime`, and stores the corrected phase at the next gate mutation. Every other mismatch gives `StateInvariantViolation`.
4. Unit tests cover the invariant in each combination of tasks, completion record, phase, and marker, and both 7.1.0 cases with hand-made `spec.json` files.
**Verification:** Run `npx jest src/__tests__/unit/review/PhaseInvariant.test.ts`, then `npm run test:unit`, then `npx jest src/__tests__/unit/cli/review-compat.e2e.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 6.1 Regression run
**Covers:** FR-13, FR-14, FR-15, D-14, D-16
**Dependencies:** 4.6, 5.4, 5.5
**TDD:** required
**Affected artifacts:** src/application/services/GateService.ts, src/infrastructure/mcp/sddToolDefinitions.ts, src/adapters/cli/SDDToolAdapter.ts, src/__tests__/unit/review/GateService.regression.test.ts, src/__tests__/unit/cli/review-gates.e2e.test.ts, src/application/services/GateStatus.ts
**Acceptance criteria:**
1. The `sdd-gate` action `regression` does these steps in order: it takes the evidence-run lock; checks that every task is complete; checks that each mapped test file exists; observes the tree; runs the command with no shell, no standard input, and the regression time limit; observes the tree again; checks each mapped test file again; and stores the result.
2. The two observations stay in memory with their complete path lists, so the comparison does not depend on the limits of the stored format.
3. A pass stores the argv, the subject key, the order, the implementation revision, the exit code, the output SHA-256, the duration, and an excerpt of at most 8 KB after the gate redaction. The result of a pass has the `ciReport` field of 4.4. An accepted call also saves the observation of 5.2 in the same write.
4. In self-reported mode, the action accepts caller evidence and stores it with `source: "caller"`.
5. A missing test file before or after the run, a non-zero exit code, a timeout, a tree that the command changed, and a configured command that changed during the run give `RegressionGateFailed`, with the observation or with every missing or changed path. The runtime stores the failure count and no pass.
6. A failed run adds 1 to `failed_runs`, and a pass sets it to 0. After 3 failed runs in sequence, the action gives `RegressionGateBlocked`, and this task adds a status blocker, until a call carries `resume`, which sets the count to 0.
7. A missing command gives `RegressionCommandMissing`, and the error names the setting. With zero e2e cases, the action stores nothing and reports that the gate is not applicable.
8. Unit tests with stub commands cover each result above and a command that changes one file while 201 files are uncommitted, which is reported with that path.
9. The e2e cases E2E-30 and E2E-31 pass.
**Verification:** Run `npx jest src/__tests__/unit/review/GateService.regression.test.ts`, then `npx jest src/__tests__/unit/cli/review-gates.e2e.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 6.2 Completion rule, `finish`, and the observation of `set-command`
**Covers:** FR-8, FR-14, NFR-1, D-15
**Dependencies:** 2.4, 6.1
**TDD:** required
**Affected artifacts:** src/application/services/GateService.ts, src/application/services/WorkflowEngineService.ts, src/infrastructure/mcp/sddToolDefinitions.ts, src/adapters/cli/SDDToolAdapter.ts, src/__tests__/unit/review/Completion.test.ts, src/__tests__/unit/workflow/WorkflowEngineService.evidence.test.ts
**Acceptance criteria:**
1. The completion function stores the completion record that the phase rule of 5.5 needs. No other code writes this record.
2. One function decides the completion: every task is complete; every mapped test file exists; the regression gate is satisfied or not applicable; and the code review gate is satisfied. Both gates use the validity rule of 5.4 and the same current subject key.
3. The code review gate is satisfied in two cases only: the state after T18 is `consensus`, the tree is bound, and `subject` equals the current subject key; or the state is `human-decided` and a stored confirmation is valid.
4. The runtime evaluates the function after each accepted action of type `code` and of `sdd-gate`. When it is true, the same write stores `review_gates.completed` and the completed phase. The test file check runs inside the feature lock, directly before that write.
5. The `sdd-gate` action `finish` only evaluates this function. With an unsatisfied gate it gives `GateNotSatisfied` with each failed condition and stores nothing.
6. The completion record is final. It freezes the code cycles, the observation, and the gate results. Each later mutating action of type `code` and of `sdd-gate`, except `set-command`, gives `FeatureCompleted`. A later file change shows only the verification drift line of version 7.1.0.
7. Each write that saves an observation also applies T18 to the code cycle, in the same write. This rule includes a passed and a failed `regression` run. When every task is complete, `set-command` with a changed argv also saves the observation with the new command. A stored code `consensus` is then lost before any status call. A call with the same argv saves nothing. After completion, `set-command` can change the config file, and the gate state stays byte-identical.
8. Tests: criterion 7 with a hand-made code `consensus`, for `set-command` with and with no git repository, and for a `regression` run that is the first call after an edit; each test reads `spec.json` before any status call; an ignored test file that is deleted after a regression pass and before the last verdict, where `finish` completes the feature after the file is restored; zero e2e cases with the last approval recorded while git is not available, where `finish` completes after git returns; and completion by consensus in round 5 and a later edit, with no change of the state, the phase, or `spec.json`.
**Verification:** Run `npx jest src/__tests__/unit/review/Completion.test.ts`, then `npm run test:unit`, then `npx jest src/__tests__/unit/cli/review-compat.e2e.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 6.3 Status of the gates and the saved observation
**Covers:** FR-5, FR-8, FR-14, NFR-1, D-1, D-19
**Dependencies:** 3.5, 6.2
**TDD:** required
**Affected artifacts:** src/application/services/GateStatus.ts, src/application/services/WorkflowEngineService.ts, src/__tests__/unit/review/GateStatus.gates.test.ts, src/__tests__/unit/cli/review-gates.e2e.test.ts
**Acceptance criteria:**
1. The `gates` object of status adds the fields of the `code` cycle, the regression state (`not-applicable`, `pending`, `passed`, `failed`, `stale`, or `blocked`), and the reason for an unavailable change identity.
2. Status computes each gate with the validity rule of 5.4 and the completion function of 6.2. A table test compares the status result with the completion result for each case of the 5.4 table. For a completed feature, status shows the stored completion record and computes no gate.
3. The status of one gated feature makes at most one write. It saves the observation, with T18 when T18 applies, only when every task is complete, no completion record exists, and one of these conditions is true: no observation is saved; a bound identity differs from the saved one; or the command SHA-256 differs from the saved one. The write uses the feature lock and the compare-and-swap. In every other case status writes nothing. The list of all features makes no tree observation.
4. The next action has three new kinds for a feature with every task complete: `regression-gate`, `code-review` with the round number, and `finish-gates`, which means that both gates are valid and the completion record does not exist.
5. If the write of the observation fails, status returns the error of the lock or of the compare-and-swap and does not report a satisfied gate.
6. If the tree is unavailable, status keeps the state of the cycle. A record with an `unavailable` key that is valid shows as satisfied. A consensus or a record with a bound key shows as `stale` with the reason.
7. Tests: a second status call after the write makes no write; status with a git failure makes no write and keeps the state; status after completion makes no write; and an observation that status saves during a regression run and during an open round does not make the running call fail, while a repeated call fails.
8. The e2e case E2E-32 passes.
**Verification:** Run `npx jest src/__tests__/unit/review/GateStatus.gates.test.ts`, then `npx jest src/__tests__/unit/workflow`, then `npx jest src/__tests__/unit/cli/review-gates.e2e.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 7.1 Code review rounds
**Covers:** FR-4, FR-8, FR-9, FR-14, NFR-3, D-7, D-9, D-10
**Dependencies:** 3.3, 5.3, 6.3
**TDD:** required
**Affected artifacts:** src/application/services/ReviewRoundService.ts, src/application/services/ReviewHandoff.ts, src/infrastructure/mcp/sddToolDefinitions.ts, src/adapters/cli/SDDToolAdapter.ts, src/__tests__/unit/review/ReviewRoundService.code.test.ts, src/__tests__/unit/cli/code-review.e2e.test.ts
**Acceptance criteria:**
1. The tool accepts the type `code`. The start conditions of `open` are: every task complete and no completion record; the regression gate satisfied or not applicable for the current subject key, else `RegressionGateRequired`; a bound tree, else `ChangeIdentityUnavailable`; and a complete change list, else `ChangeCoverageUnavailable`. In each failure case no round starts and nothing is stored.
2. Each code round stores its tree in the `input` event, in the binding format and with the check of 5.1.
3. For each reviewer, the changed parts of a code round are the paths whose content differs between the tree of that reviewer's last valid verdict and the current tree. The runtime stores each list one time in a `changes` file. When the comparison is not available, no part is a proven change, the handoff says so, and each new blocking finding needs a `late_reason`.
4. A code handoff gives the paths of the approved requirements and tasks, and it tells the reviewer to check that each mapped e2e test asserts its acceptance criteria.
5. A finding with the severity `critical` or `important` is blocking. A `minor` finding never blocks, and `summary` lists it with the author's response. A dispute of a code finding needs a reason and also a cited path or the ID of a stored run.
6. `record` adds the epoch of the open round to the subject of each verdict. If git is not available at `record`, the verdicts still give `consensus` for the round subject, except when T18 applies because of an earlier saved change.
7. Each accepted call of type `code` saves the observation of 5.2 and applies T18 in the same write, and then evaluates the completion function of 6.2.
8. Unit tests cover: a file change between `open` and `record`, with rounds left and with no round left; approvals that are recorded while git is not available and that complete the feature after git returns; a removed commit of the reviewer's last round with the starting point kept, which requires a reason for each new blocking finding; and a code action with an incomplete task.
9. The e2e cases E2E-33 to E2E-35, E2E-52, and E2E-56 pass.
**Verification:** Run `npx jest src/__tests__/unit/review/ReviewRoundService.code.test.ts`, then `npx jest src/__tests__/unit/cli/code-review.e2e.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 7.2 Human review, decision, and confirmation of the code review
**Covers:** FR-8, FR-10, FR-14, D-10, D-15
**Dependencies:** 7.1
**TDD:** required
**Affected artifacts:** src/application/services/ReviewRoundService.ts, src/__tests__/unit/review/ReviewRoundService.human-code.test.ts, src/__tests__/unit/cli/code-review.e2e.test.ts
**Acceptance criteria:**
1. `decide` with `humanReview` sets a `not-started` code cycle to `human-decided`. This is the path when no reviewer round can start.
2. `decide` gives each open code finding the decision `must-fix`, `accept-risk`, or `false-positive`. `accept-risk` and `false-positive` need a reason of 1 to 1,000 characters. A directed change has a text of 1 to 1,000 characters and becomes a required fix with an ID `H1`, `H2`, and so on.
3. The decision event stores `base` for each required fix: the current change identity, or `unavailable` when the tree is unavailable at the call.
4. If no required fix exists after `decide`, the same call carries `confirm`. If a required fix exists, the order is: fix evidence, `respond` with `fixed`, a new regression pass, and `confirm`.
5. `confirm` needs the state `human-decided`, zero open findings, and zero required fixes. It names the current change identity, or `identity unavailable` with the order rule of 5.4. With a bound tree it needs no regression pass. With no tree it needs an earlier passing regression run when the map has one or more e2e cases.
6. A `confirm` that fails a condition gives `GateConfirmationInvalid` with the failed condition. A `decide` call that carries such a `confirm` stores nothing.
7. When a code cycle is in `consensus` but the feature cannot complete, the human can use `stop` or `decide` and then confirm. No new cycle is necessary.
8. Each decision event and each confirmation event stores the finding IDs, the decision, the reason, the change identity, the decider `human`, and a timestamp.
9. A new change identity makes a confirmation invalid. After an edit, one status call, an undo of the edit, and a process restart, a new confirmation is necessary.
10. The e2e cases E2E-36 to E2E-39 and E2E-53 pass.
**Verification:** Run `npx jest src/__tests__/unit/review/ReviewRoundService.human-code.test.ts`, then `npx jest src/__tests__/unit/cli/code-review.e2e.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 7.3 Fix evidence for a code finding
**Covers:** FR-9, FR-10, D-11
**Dependencies:** 7.2
**TDD:** required
**Affected artifacts:** src/application/services/GateService.ts, src/application/services/ReviewRoundService.ts, src/infrastructure/mcp/sddToolDefinitions.ts, src/adapters/cli/SDDToolAdapter.ts, src/__tests__/unit/review/GateService.fix.test.ts, src/__tests__/unit/cli/code-review.e2e.test.ts
**Acceptance criteria:**
1. `sdd-gate` gets three actions: `fix-red` (the command must exit with a non-zero code), `fix-green` (the same argv and exit code 0), and `fix-check` (exit code 0 and a reason of 1 to 500 characters). One call can name more than one finding ID.
2. `fix-green` needs a tree that changed since `fix-red`, but only when both runs have a bound tree.
3. The runs use `runEvidence`, the evidence-run lock, the command allowlist, and the gate redaction. The credential check of 1.3 rejects an argv before the run. In self-reported mode, the runtime accepts caller evidence and stores `source: "caller"`.
4. Each cycle holds its own `fixes` object. The full evidence is in a `fix` event file, and the index holds the order and the change identity of the latest run of each kind.
5. A `fixed` response to a code finding or to a code required fix needs all of these conditions: a red and green pair when the finding has `behavioral: true`, and a pair or a check in every other case; each run has an order higher than `since`; and the change identity of the latest `fix-green` or `fix-check` equals the current change identity and differs from `base`.
6. Two exceptions exist, and both are possible only in `human-decided`. When the tree is unavailable at the response, the identity conditions do not apply. When `base` is `unavailable`, the comparison with `base` does not apply. The runtime then closes the fix with the mark `change not proven`, `summary` lists each fix with this mark, and the guide tells the Skill to show them in the confirmation question.
7. A `fix-red` run that exits with 0, a `fix-green` run with another argv or with an unchanged bound tree, and a RED that is classified `setup` in verified mode give `TaskTransitionInvalid` or the existing evidence error, with the observation, and store nothing. A `fixed` response without valid evidence gives `ReviewResponseMissing` with the finding ID and the failed condition.
8. The runtime does not read or write `implementation.tasks` for a fix. `implementation.revision` does not change, and the stored evidence of every completed task is byte-identical before and after a fix round.
9. Unit tests cover: evidence from an earlier cycle with the same finding ID; evidence older than the finding; evidence older than a `maintained` answer; evidence for another change identity; a behavioral `must-fix` that is closed with no git repository, and when git disappears between the two runs; a finding raised at identity A and decided at identity B, where a `fix-check` on the unchanged B is rejected, also for a directed change; and a `must-fix` that is decided while git is not available, where the fix on unchanged content gets the mark `change not proven` and the feature does not complete before a human confirmation.
10. The e2e cases E2E-40, E2E-41, E2E-54, and E2E-57 pass.
11. A unit test directs 501 changes and closes all of them with more than one `respond` call.
12. Each accepted `fix-red`, `fix-green`, and `fix-check` call saves the observation of 5.2 and applies T18 in the same write, and then evaluates the completion function of 6.2. A unit test runs `fix-check` after an edit and finds the new epoch in `spec.json` before any status call.
**Verification:** Run `npx jest src/__tests__/unit/review/GateService.fix.test.ts`, then `npx jest src/__tests__/unit/cli/code-review.e2e.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 7.4 Third-model advice
**Covers:** FR-10, NFR-3, NFR-4, D-6, D-10
**Dependencies:** 7.2
**TDD:** required
**Affected artifacts:** src/application/services/ReviewRoundService.ts, src/application/services/ReviewHandoff.ts, src/infrastructure/mcp/sddToolDefinitions.ts, src/adapters/cli/SDDToolAdapter.ts, src/__tests__/unit/review/ReviewRoundService.advice.test.ts, src/__tests__/unit/cli/code-review.e2e.test.ts
**Acceptance criteria:**
1. `advise-open` needs an `escalated` code cycle with one or more open findings and with `advice` equal to `none`. It takes the name, the provider, and the model of the third model.
2. `advise-open` checks that the third model is independent of each author identifier and each reviewer identifier of the cycle; if not, it gives `NoIndependentReviewer`. It sets `advice` to `reserved`, stores the attempt before any agent starts, and returns the handoff text of 2.6.
3. `advise-record` takes one position for each open finding (`agree-with-reviewer`, `agree-with-author`, or `other`, with a reason), or `unavailable`. It sets `advice` to `recorded` or `failed`. A malformed result counts as `failed`.
4. A position changes no finding state. `summary` returns each position.
5. A second `advise-open` in the cycle gives `ReviewCycleClosed`. Of two concurrent `advise-open` calls, one succeeds and one gets `RevisionConflict`.
6. After a stop between `advise-open` and `advise-record`, the attempt stays used, and `decide` marks it `interrupted`.
7. The e2e cases E2E-42 and E2E-55 pass.
**Verification:** Run `npx jest src/__tests__/unit/review/ReviewRoundService.advice.test.ts`, then `npx jest src/__tests__/unit/cli/code-review.e2e.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 8.1 Model config: escalation reviewer and same-model warnings
**Covers:** FR-1, FR-10, NFR-1, D-17
**Dependencies:** 1.1
**TDD:** required
**Affected artifacts:** src/cli/model-role-config.ts, src/cli/setup-global.ts, src/__tests__/unit/cli/model-role-config.test.ts, src/__tests__/unit/cli/review-guidance.e2e.test.ts, src/__tests__/unit/cli/review-compat.e2e.test.ts, src/__tests__/unit/cli/fixtures/compat-7.1.0.json
**Acceptance criteria:**
1. `model-roles.yaml` gets one optional top-level section, `codeReview.escalation`, with an optional `t3Code` entry and an optional `orca` entry. Each entry uses the schema of an `approvalConsensus` reviewer of the same orchestrator, so the name, identifier, option, and credential rules apply with no change.
2. The loader accepts a file with only this section. Each valid 7.1.0 file loads as before.
3. An invalid escalation entry fails `setup-global --check-model-roles` with the existing sanitized message, and the live config does not change.
4. The loader records which role values the file set. `collectWarnings` adds one warning for each pair of FR-1.10 with equal normalized model identifiers, only when the file sets one or both models of the pair. The exit code stays 0.
5. Unit tests cover: each warning pair, no warning for two default models, a valid and an invalid escalation entry, a file with only the new section, and each 7.1.0 example file with no new error.
6. The e2e case E2E-45 passes.
7. The expected messages of E2E-44 change in this task only. For each 7.1.0 example, the output is the stored 7.1.0 output plus exactly the pair warnings that FR-1.10 defines. For the example of `docs/MODEL-ROUTING.md` that sets `planner`, `architect`, and `reviewer` to one model, these are the pairs for Codex and OMP.
**Verification:** Run `npx jest src/__tests__/unit/cli/model-role-config.test.ts`, then `npx jest src/__tests__/unit/cli/review-guidance.e2e.test.ts`, then `npx jest src/__tests__/unit/cli/review-compat.e2e.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 8.2 Shared reference file, Skill pointer lines, and the reviewer agent
**Covers:** FR-1, FR-2, FR-8, FR-12, FR-13, FR-15, FR-16, NFR-2, NFR-3, NFR-4, D-5, D-18
**Dependencies:** 4.6, 7.3, 7.4
**TDD:** required
**Affected artifacts:** skills/sdd-model-setup/references/review-rounds.md, skills/sdd-requirements/SKILL.md, skills/sdd-design/SKILL.md, skills/sdd-tasks/SKILL.md, skills/sdd-implement/SKILL.md, skills/sdd-review/SKILL.md, skills/sdd-tasks/REFERENCE.md, agents/reviewer.md, src/application/services/GuideCatalog.ts, src/__tests__/unit/cli/review-guidance-text.test.ts, src/__tests__/unit/cli/canonical-assets.test.ts
**Acceptance criteria:**
1. The new file `skills/sdd-model-setup/references/review-rounds.md` holds one rule sentence for each of these items: candidate selection for each host and orchestrator; loop on or off; the two once-per-session questions; the order of the author model sources; the parallel dispatch, with no automatic retry of a failed reviewer run; the handling of an unavailable reviewer; the human questions and the parent verdict; the single notice line with zero independent reviewers; the code review gate and the `dispatch` values; the fix and confirmation steps, with the display of each fix that has the mark `change not proven`; the third-model run; the regression command discovery order, the check before the display, and the confirmation; the regression gate; the presentation of every e2e case in the test-case review; the count "m of n criteria are not applicable" with each reason; the CI offer; the severity words of FR-9.2; the JEV rule of FR-9.7; the untrusted-text rule; the rule that a human choice needs an unambiguous human answer in the current turn; and the fields of the execution report.
2. `sdd-requirements`, `sdd-design`, `sdd-tasks`, and `sdd-implement` each get one pointer line of at most 60 bytes that tells the agent to follow the `guide`. `sdd-review` gets the line of FR-8.9.
3. The total of the manual Skill files stays at or below 32,000 bytes, and each file stays at or below 4,000 bytes. The change removes no phrase that `canonical-assets.test.ts` requires, and that test keeps every present limit.
4. `skills/sdd-tasks/REFERENCE.md` gets the format of the acceptance regression map. `agents/reviewer.md` gets a short paragraph on round verdicts and stays inside the agent limits.
5. Each guide of the catalog names an existing heading of the reference file. A test fails for an unknown guide key and for a guide with no matching heading.
6. A text test asserts each rule sentence of criterion 1, each pointer line, and the map format.
**Verification:** Run `npx jest src/__tests__/unit/cli/review-guidance-text.test.ts`, then `npx jest src/__tests__/unit/cli/canonical-assets.test.ts`, then `npx jest src/__tests__/unit/cli/skill-evals.test.ts`, then `npm run lint`.

### 8.3 Rendered notes and lines for each host
**Covers:** FR-1, FR-8, FR-16, NFR-1, NFR-2, D-18
**Dependencies:** 8.1, 8.2
**TDD:** required
**Affected artifacts:** src/cli/tool-support/orchestrator-notes.ts, src/cli/tool-support/target-installer.ts, src/__tests__/unit/cli/orchestrator-notes.test.ts, src/__tests__/unit/cli/target-skill-renderer.test.ts, src/__tests__/unit/cli/fixtures/workflow-skill-render-baseline.json, src/__tests__/unit/cli/review-guidance.e2e.test.ts, src/cli/model-role-config.ts, src/__tests__/unit/cli/model-role-config.test.ts
**Acceptance criteria:**
1. The consensus note is unchanged, byte for byte, for the same config.
2. On Claude Code and OMP, a phase Skill and `sdd-implement` get one line with the model of the reviewer agent, only when that model differs from the configured model of the Skill. With no independent reviewer agent, the rendered Skill text has no added line.
3. On Codex and Antigravity, the shared Skill files always get one line with the model of the reviewer agent on Codex and with the rule of FR-16.5. The rendered Skill files of both hosts stay byte-identical to each other.
4. On T3 Code and Orca, `sdd-implement` gets a code review note with the `reviewer` route and its `dispatch` value, and an escalation note when `codeReview.escalation` is set. Each note has a load-time limit of 1,280 bytes, and the fixed text of the code review note is shorter than the fixed text of a role note. `assertOrchestratorNoteBytes` in `src/cli/model-role-config.ts` checks both new notes, so a config whose note exceeds a limit fails at load.
5. Renderer tests assert: the added lines appear only in the stated cases, and the note limits hold for inputs of maximum length. The render baseline fixture is updated in the same change.
6. The e2e cases E2E-46 to E2E-50 pass.
**Verification:** Run `npx jest src/__tests__/unit/cli/orchestrator-notes.test.ts`, then `npx jest src/__tests__/unit/cli/target-skill-renderer.test.ts`, then `npx jest src/__tests__/unit/cli/model-role-config.test.ts`, then `npx jest src/__tests__/unit/cli/review-guidance.e2e.test.ts`, then `npx jest src/__tests__/unit/cli/review-compat.e2e.test.ts`, then `npx tsc --noEmit` and `npm run lint`.

### 9.1 Regression command, CI, and the map test of this repository
**Covers:** NFR-5, D-13, D-20
**Dependencies:** 8.3
**TDD:** required
**Affected artifacts:** .spec/sdd-config.json, .github/workflows/ci.yml, src/__tests__/unit/cli/ci-workflow.test.ts, src/__tests__/unit/workflow/feature-acceptance-map.test.ts
**Acceptance criteria:**
1. `.spec/sdd-config.json` sets `evidence.regressionCommand` to `["npm", "run", "test:e2e"]`. It sets no `approval` key, so the approval mode stays `human`.
2. Both jobs of `.github/workflows/ci.yml` run `npm run test:unit` and then `npm run test:e2e`, in place of `npm test`, after the typecheck and the lint step. The Linux job keeps one `&&` chain. The workflow still runs on pull requests to `develop` and `master`.
3. `ci-workflow.test.ts` asserts criterion 2. The selection test of 1.5 proves that the two commands together run every test file one time.
4. A repository test runs the map validation of 4.2 on `.spec/specs/review-rounds-e2e-acceptance/tasks.md` with the approved requirements of this feature. It gets zero blockers, and each test file of the map exists.
5. The task measures `npm run test:e2e`. The duration is below 600 s, which is the limit of the regression gate.
**Verification:** Run `npx jest src/__tests__/unit/cli/ci-workflow.test.ts`, then `npx jest src/__tests__/unit/workflow/feature-acceptance-map.test.ts`, then `npm run test:e2e`, then `npm run lint`.

### 9.2 Documentation, steering, and changelog
**Covers:** FR-16, NFR-3, D-15, D-17, D-20
**Dependencies:** 9.1
**TDD:** required
**Affected artifacts:** docs/WORKFLOW.md, docs/MODEL-ROUTING.md, docs/QUICK-GUIDE.md, docs/OPTIMIZATION-v7.md, README.md, AGENTS.md, ARCHITECTURE.md, CHANGELOG.md, .spec/steering/product.md, .spec/steering/structure.md, .spec/steering/tech.md, src/__tests__/unit/cli/documentation-consistency.test.ts
**Acceptance criteria:**
1. `docs/WORKFLOW.md`, `docs/MODEL-ROUTING.md`, `docs/QUICK-GUIDE.md`, `README.md`, `AGENTS.md`, and the steering files describe the review rounds, the limit of 5 rounds, the human escalation, the code review gate, the acceptance regression map, the regression command, the regression gate, the CI report, and the `codeReview.escalation` section.
2. `docs/WORKFLOW.md` states the limit of NFR-3.7: the runtime checks the binding and the order of records, not the identity of the party that produced a verdict, a model name, or a human answer.
3. The docs state three more limits: the credential check finds known forms only, and a secret goes through `evidence.passEnv`; a user who downgrades removes `codeReview` from `model-roles.yaml` and runs `setup-global` again, with no migration command; and a 7.1.0 runtime rejects a gated feature between the last task and completion.
4. `docs/OPTIMIZATION-v7.md` records the measured `tools/list` size with 14 defined tools, 13 by default.
5. `CHANGELOG.md` has an entry under Unreleased for a minor version.
6. `documentation-consistency.test.ts` asserts criteria 1 to 5, and every documentation consistency test passes.
**Verification:** Run `npx jest src/__tests__/unit/cli/documentation-consistency.test.ts`, then `npx jest src/__tests__/unit/steering`, then `npm run lint`.

### 9.3 Final verification gates
**Covers:** NFR-5, D-20
**Dependencies:** 9.2
**TDD:** not-applicable — verification only: the task runs the gates of NFR-5 and changes no behavior
**Affected artifacts:** none
**Acceptance criteria:**
1. `npm run build` exits with code 0.
2. `npm run validate` exits with code 0, with 0 ESLint errors and no increase over the ESLint warning baseline.
3. `npm run test:e2e` exits with code 0, and each test file of the acceptance regression map ran.
4. No file under `src/` imports a file of the `spike` folder.
**Verification:** Run `npm run build`, then `npm run validate`, then `npm run test:e2e`.

## Acceptance regression map

Each case is an e2e regression test through the packed runtime over stdio, or through the packed CLI. Reviewers are stubs: the test passes fixed verdict text to `record`. The command `npm run test:e2e` runs every case.

### E2E-1: Consensus in round 1 with a stored round record
**Covers:** FR-2.5, FR-3.1, FR-5.1, NFR-4.3
**Owner task:** 3.1
**Test file:** src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Given:** A gated feature with a validated requirements revision, and two reviewers whose models differ from the author's model.
**When:** The test calls `open`, sends one `approve` verdict for each reviewer to `record`, and then calls `open` again on the same revision.
**Then:** The state is `consensus`. The stored verdict text equals the sent text, and the round record holds the cycle, round 1, the subject, the author model, each reviewer with provider and model, and a timestamp. Only the runtime wrote under `review/`. The second `open` gives `ReviewCycleClosed` and changes nothing.

### E2E-2: Malformed and stale verdicts
**Covers:** FR-3.4, FR-3.5, FR-3.6, FR-3.7, FR-3.8, NFR-2.4, NFR-3.1
**Owner task:** 3.1
**Test file:** src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Given:** A gated feature with an open round 1 for each sub-case.
**When:** The test records one of: `approve` with a blocking finding; `reject` with suggestions only; 13 blocking findings; an unknown key; a wrong type; 8,193 characters; another revision; and a reviewer name with an upper-case letter in `open`.
**Then:** Each bad verdict makes its reviewer unavailable with a reason code, the round is `incomplete`, and the state is `awaiting-choice`. No finding of a bad verdict is stored, and no text is cut. The bad reviewer name gives `InvalidParams`, and `spec.json` is byte-identical.

### E2E-3: A reviewer with the author's model in round 1
**Covers:** FR-1.3, FR-1.6, FR-1.7
**Owner task:** 3.1
**Test file:** src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Given:** A gated feature. The author model is `openai-codex/GPT-6.3-Astra:max`. The candidates are one reviewer with the model `gpt-6.3-astra`, one with no model, and one with another model.
**When:** The test calls `open` for round 1.
**Then:** The result has one handoff, for the third reviewer only. It lists the first two candidates as excluded, each with its name, its model, and the reason `not independent`. The round record stores the normalized author identifier.

### E2E-4: Zero independent reviewers and no inline review
**Covers:** FR-1.8, FR-1.9, NFR-4.3
**Owner task:** 3.1
**Test file:** src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Given:** A gated feature whose only candidate has the author's model.
**When:** The test calls `open`, and then calls `record` with an `approve` verdict of that candidate.
**Then:** `open` gives `NoIndependentReviewer` with the reason and stores nothing. `record` gives `ReviewRoundConflict`, because no round is open. `spec.json` is byte-identical, and no event file exists, so no verdict of the author's own model can count for a gate.

### E2E-5: A secret in review text
**Covers:** FR-5.6, NFR-3.5
**Owner task:** 3.1
**Test file:** src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Given:** A gated feature with an open round 1.
**When:** The test records a `reject` verdict whose finding statement contains `npm test -- --token abc123` and a URL with a password.
**Then:** No file under the feature directory contains `abc123` or the password. The `verdicts` event file has a redaction mark in place of each secret and stores the count of redactions. The finding is stored with every other character unchanged.

### E2E-6: A feature that is not gated
**Covers:** NFR-1.5
**Owner task:** 3.1
**Test file:** src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Given:** A schema version 5 feature whose `spec.json` has no `review_gates` key.
**When:** The test calls `sdd-review-round` with `open`, and then reads the status.
**Then:** The call gives `GateNotApplicable`, and `spec.json` is byte-identical. The status has no `gates` field and equals the stored 7.1.0 value.

### E2E-7: Reject, fix, and consensus in round 2
**Covers:** FR-3.2, FR-3.3, FR-7.1, FR-7.3, FR-7.4
**Owner task:** 3.2
**Test file:** src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Given:** Round 1 ended with one `approve` and one `reject` that has one blocking finding and one suggestion.
**When:** The author submits a new revision and calls `open` with `fixed` for the finding and `applied` for the suggestion. Both reviewers get a handoff. The rejecting reviewer answers `resolved`, and both approve.
**Then:** The finding has a cycle ID and keeps the reviewer's own ID. Round 2 dispatches both reviewers, because the subject changed. The state is `consensus` in round 2, and the suggestion is stored as `applied`.

### E2E-8: A dispute-only round with an unchanged subject
**Covers:** FR-4.1, FR-7.3
**Owner task:** 3.2
**Test file:** src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Given:** Round 1 ended with one `approve` and one `reject` with one blocking finding. The revision does not change.
**When:** The author calls `open` with `disputed` and a reason. The rejecting reviewer answers `withdrawn` and approves.
**Then:** Round 2 dispatches only the rejecting reviewer. The `approve` of round 1 carries over, and the state is `consensus` for the same revision.

### E2E-9: A reviewer loses its independence in a later round
**Covers:** FR-1.5
**Owner task:** 3.2
**Test file:** src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Given:** Round 1: reviewer A approves and reviewer B rejects. The author disputes.
**When:** The author calls `open` for round 2 with a second author model that equals the model of A. B then approves.
**Then:** The round record stores both author identifiers. A is not dispatched and is stored as `unavailable: not-independent`. After the `approve` of B, the state is `awaiting-choice`, and not `consensus`.

### E2E-10: Response rules of a next round
**Covers:** FR-7.1, FR-7.2
**Owner task:** 3.2
**Test file:** src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Given:** A cycle in `in-review` with one open finding.
**When:** The test calls `open` with no response; with `fixed` on the unchanged revision; with `disputed` and an empty reason; with a reason of 1,001 characters; and with two responses for the finding.
**Then:** Each call gives `ReviewResponseMissing` with the finding ID and the failed rule, and `spec.json` is byte-identical. A `disputed` response with a reason of 1,000 characters opens round 2.

### E2E-11: Handoff content and size
**Covers:** FR-7.6, NFR-2.3, NFR-3.3
**Owner task:** 3.2
**Test file:** src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Given:** One reviewer rejected in rounds 1 to 4 with 12 new blocking findings each time, so it owns 48 open findings.
**When:** The author disputes each finding and calls `open` for round 5.
**Then:** The handoff has at most 2,048 estimated tokens. It contains the subject, the artifact path, the path of the input event file, the 48 finding IDs, and the rules: read-only, no file write, no `sdd-mcp` tool call, no further delegation, `specialistDepth: 1`. It contains no finding statement and no artifact text.

### E2E-12: Late-discovery reason
**Covers:** FR-7.7
**Owner task:** 3.2
**Test file:** src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Given:** Round 1 ended with a `reject`. The author fixed the finding in a revision that changes only section `FR-2`.
**When:** In round 2, the same reviewer sends a new blocking finding in section `FR-5` without `late_reason`; and, in another run, with a `late_reason` of 1 to 500 characters.
**Then:** The verdict without a reason is malformed, and the reviewer is unavailable. The verdict with a reason is valid, and the finding is open.

### E2E-13: Round limit and escalation summary
**Covers:** FR-6.1, FR-6.2, NFR-4.1, NFR-4.3
**Owner task:** 3.3
**Test file:** src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Given:** A gated feature with 4 reviewers. In round 1 each reviewer rejects with one finding. In each later round the author disputes, and each reviewer answers `maintained`.
**When:** The test runs 5 rounds, requests round 6, and calls `summary`.
**Then:** Exactly 20 verdicts are stored, and the state is `escalated`. Round 6 gives `ReviewRoundLimitReached`, and `spec.json` is byte-identical. `summary` gives the reason for the escalation and, for each open finding, the reviewer's statement, the author's last response, and the number of rounds open.

### E2E-14: An escalated cycle: stop, directed changes, and zero open findings
**Covers:** FR-2.4, FR-4.3, FR-6.3, FR-6.9, FR-6.10
**Owner task:** 3.3
**Test file:** src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Given:** Feature X: the human calls `stop` before round 1. Feature Y: a cycle with open findings is stopped in round 2.
**When:** In X, the test submits a new revision and calls `open`. In Y, a new process calls `summary`; the human then calls `decide` with `must-change` and one directed change; the author submits a new revision and calls `open`.
**Then:** X is `escalated` with zero open findings, and `open` gives `ReviewCycleClosed` for the new revision. In the new process, Y is still `escalated` with no stored decision. After `decide`, Y is `human-decided` with one required fix for the `must-change` finding, and the decision event holds the directed text. `open` gives `ReviewCycleClosed` for the new revision.

### E2E-15: An unavailable reviewer: keep and replace
**Covers:** FR-6.5, FR-6.6, FR-6.7, FR-7.7, NFR-4.3
**Owner task:** 3.3
**Test file:** src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Given:** Features X and Y with reviewers A and B. In round 1, A rejects with one finding and B approves. The author submits a fix. In round 2, B approves, and A is recorded as `unavailable`.
**When:** A new process calls `open`. The human then chooses keep in X, and in Y replaces A with an independent reviewer C. The test opens round 3 in both features. In one run of Y, C sends no answer to the finding of A. In another run of Y, C answers it and adds a new blocking finding in an unchanged section with no `late_reason`.
**Then:** Round 2 is `incomplete`, keeps the verdict of B, and counts as round 2. `open` gives `ReviewChoicePending`, also in the new process. After the choice, the state is `in-review`. Round 3 dispatches A in X, and C in Y, which owns the finding of A. The verdict of C with no answer is malformed. The verdict of C in the other run is valid, and its new finding is open.

### E2E-16: An unavailable reviewer: drop, decide, and after round 5
**Covers:** FR-6.6, FR-6.8, FR-6.9, FR-6.10
**Owner task:** 3.3
**Test file:** src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Given:** X and W: reviewer A rejected in round 1 with one finding, the author disputed, and A is `unavailable` in round 2; reviewer B approved in X and rejected in W. Y is in `awaiting-choice` after round 5. Z is in `awaiting-choice` after round 1, with a new revision submitted.
**When:** In X and W, the human drops A, first with no decision and then with the decision `overruled`. In Y, the human chooses keep, and then drop. In Z, the human chooses `decide`.
**Then:** The drop with no decision gives `InvalidParams`. With the decision, X is `consensus`, and W is `in-review`. In Y, keep gives `ReviewRoundLimitReached`, and the drop gives `escalated`. In Z, the new revision changed no state, and `decide` gives `escalated`.

### E2E-17: A changed event file and a new cycle
**Covers:** FR-5.2, FR-5.5, FR-6.4
**Owner task:** 3.3
**Test file:** src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Given:** A cycle with an open round 2. The test then changes one byte of the `verdicts` file of round 1.
**When:** The test calls `record` and `open`. The human then calls `start-cycle`. In a clean feature, the test calls `record` for a round that is not open.
**Then:** `record` and `open` give `ReviewRoundConflict`, and the changed file keeps its bytes: the runtime repairs nothing. `start-cycle` stores the human instruction with cycle 2 and marks cycle 1 `abandoned`, and the next round is round 1 of cycle 2. The `record` with no open round gives `ReviewRoundConflict`.

### E2E-18: Summary for the approval question
**Covers:** FR-4.4
**Owner task:** 3.3
**Test file:** src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Given:** A cycle in `consensus` after two rounds, with one suggestion that the author answered with `declined`.
**When:** The test calls `summary`.
**Then:** The result holds the verdict result of each reviewer, and the suggestion with the response `declined`. It holds zero open findings and zero required fixes, and `spec.json` is byte-identical after the call.

### E2E-19: Delegated approval after consensus
**Covers:** FR-4.5, FR-4.7
**Owner task:** 3.4
**Test file:** src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Given:** A cycle in `consensus` with two active reviewers. `.spec/sdd-config.json` sets `approval.mode` to `delegated-reviewer` and lists both reviewers in `approval.reviewers`.
**When:** The test calls the approval with `approvedBy` set to the first reviewer.
**Then:** The phase is approved. One 6-key sidecar exists for each active reviewer at the 7.1.0 path, with the revision, the SHA-256, and the verdict of the stored verdict.

### E2E-20: A refused delegated approval, and a phase with no cycle
**Covers:** FR-4.5, FR-4.9
**Owner task:** 3.4
**Test file:** src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Given:** Gated features in `consensus` with one fault each: a dropped reviewer; no `approval.reviewers` key; a list without one active reviewer; and a new revision after the consensus. One more gated feature has no cycle and a 7.1.0 sidecar.
**When:** The test calls the delegated approval in each feature.
**Then:** Each fault gives `ReviewConsensusMissing` with the name of the failed condition, no sidecar is written, and the phase stays unapproved. The feature with no cycle is approved with the 5-key sidecar and with the 6-key sidecar, as in 7.1.0.

### E2E-21: Human approval in every cycle state
**Covers:** FR-4.8, FR-6.3
**Owner task:** 3.4
**Test file:** src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Given:** Gated features in `not-started`, in `in-review` with an open round, in `awaiting-choice`, in `escalated`, in `consensus`, and in `in-review` with a changed event file.
**When:** The human approves the current revision in each feature.
**Then:** Each approval succeeds. `consensus` stays `consensus`. Every other state becomes `human-decided`: the open round is `incomplete`, and each open finding has the decision `overruled`.

### E2E-22: A new revision after consensus
**Covers:** FR-4.2, FR-7.5
**Owner task:** 3.4
**Test file:** src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Given:** Feature X is in `consensus` after round 2, with one suggestion stored as `listed`. Feature Y is in `consensus` after round 5.
**When:** In each feature, the author submits a new revision that applies the listed item. The test calls `summary` and then `open`.
**Then:** X reads as `in-review`, `open` starts round 3, and the round number does not restart. Y reads as `escalated`, and `open` gives `ReviewRoundLimitReached`. In both, `review_gates` is byte-identical before and after the submission.

### E2E-23: A tasks round and the test-case checkpoint
**Covers:** FR-2.6
**Owner task:** 3.4
**Test file:** src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Given:** A gated feature with a tasks revision that was submitted with the test-case review required, and with a delegated approval policy.
**When:** The tasks cycle reaches `consensus`, and the test calls the delegated approval.
**Then:** The checkpoint is still not reviewed. The approval fails with the 7.1.0 checkpoint error. It succeeds only after the human records the test-case review.

### E2E-24: Status after a process restart
**Covers:** FR-5.3, FR-5.4, FR-5.5
**Owner task:** 3.5
**Test file:** src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Given:** A gated feature with requirements approved after `consensus`, and a design cycle in round 2 with one open finding and one required fix. A second gated feature has a changed event file. A third feature is not gated.
**When:** Two separate runtime processes read the status of each feature.
**Then:** Both processes report the same `gates` object for the first feature: a cycle state for `requirements`, `design`, and `tasks`, the cycle number, round 2 of 5, the counts 1 and 1, and the next action. The second feature lists the conflict as a blocker. The third feature has no `gates` field.

### E2E-25: Criterion identifiers and a numbering error
**Covers:** FR-11.1, FR-11.3, FR-11.4, FR-11.5
**Owner task:** 4.5
**Test file:** src/__tests__/unit/cli/review-gates.e2e.test.ts
**Given:** A gated feature whose requirements have `FR-1` with two top-level items, of which one has a nested numbered list, and `NFR-1` with one item.
**When:** The test submits a map with `FR-1.1`, `FR-1.2`, and `NFR-1.1`, and then the same map with `FR-1.3` added. A second feature has requirements with other wording and the same items, and gets the first map. A third feature submits requirements whose items of `FR-2` have the numbers 1 and 3.
**Then:** Both features accept the first map, with a total of 3 criteria. The added `FR-1.3` gives `UnknownAcceptanceId`, because the nested item has no identifier. The third feature gets `AcceptanceNumberingInvalid` with `FR-2`.

### E2E-26: Blockers of the acceptance regression map
**Covers:** FR-12.1, FR-12.2, FR-12.3, FR-12.4, FR-12.5, NFR-3.2
**Owner task:** 4.5
**Test file:** src/__tests__/unit/cli/review-gates.e2e.test.ts
**Given:** A gated feature with approved requirements and design.
**When:** The test submits tasks revisions with one fault each: an unmapped identifier; a `Given` text of 501 characters; a test file path that is absolute, and one with `..`; an unknown task ID; an identifier with a case and a not-applicable entry; a test file that its owner task does not list; and a not-applicable reason of spaces only.
**Then:** Each revision fails validation with the matching blocker and the name of the identifier or the case, and the approval of that revision is refused.

### E2E-27: A valid map, the submission result, and the CI report
**Covers:** FR-12.6, FR-12.7, FR-12.8, FR-15.1, FR-15.2, FR-15.3
**Owner task:** 4.5
**Test file:** src/__tests__/unit/cli/review-gates.e2e.test.ts
**Given:** A gated feature with a valid map: two e2e cases, of which one covers two identifiers and has plain filler text, and one not-applicable entry. The regression command is set.
**When:** The test submits the tasks with no CI file, with the command in each of the seven CI locations in turn, and with a CI file that does not contain the command.
**Then:** Validation passes. The result gives the total, the not-applicable identifier with its reason, and every e2e case. `ciReport` is `no-ci-config`, then `found` with the path for each location, then `not-found`. The approval of the last revision succeeds with `not-found`.

### E2E-28: The regression command: check, set, and the tasks approval
**Covers:** FR-13.1, FR-13.2, FR-13.3, NFR-3.5
**Owner task:** 4.5
**Test file:** src/__tests__/unit/cli/review-gates.e2e.test.ts
**Given:** A gated feature with one e2e case and a config file that has other keys and no regression command.
**When:** The test approves the tasks; calls `check-command` and `set-command` with a program that is not allowed, with inline code, and with `--token abc123`; calls `check-command` and then `set-command` with a valid argv; and approves again.
**Then:** The first approval gives `RegressionCommandMissing` with the name of the setting. Each bad candidate is rejected, and no file contains `abc123`. `check-command` writes nothing. `set-command` stores the argv and keeps the other keys, and the second approval succeeds.

### E2E-29: Gate details in status and in the context
**Covers:** FR-11.2, FR-13.6
**Owner task:** 4.6
**Test file:** src/__tests__/unit/cli/review-gates.e2e.test.ts
**Given:** A gated feature with approved requirements and design, and a regression command. Later, the same feature with approved tasks and a started implementation.
**When:** The test loads the compact context in both phases and reads the status.
**Then:** In both phases, `gateDetails` and `context/gates.md` hold the complete identifier list in range form and the complete regression command. The status shows the complete command.

### E2E-30: A regression pass
**Covers:** FR-13.4, FR-14.1
**Owner task:** 6.1
**Test file:** src/__tests__/unit/cli/review-gates.e2e.test.ts
**Given:** A gated feature with every task complete, one e2e case, and a stub regression command with the argument `$(touch pwned)`. The stub prints its arguments and reads standard input to the end.
**When:** The test calls the `regression` action in verified mode; and, in a second feature, in self-reported mode with caller evidence.
**Then:** The pass stores the argv, the change identity, exit code 0, the output SHA-256, the duration, and an excerpt of at most 8 KB. The stub got the argument unchanged and an empty input, and no file `pwned` exists. The second pass has `source: "caller"`.

### E2E-31: Regression failures
**Covers:** FR-13.5, FR-14.2, FR-14.3, FR-14.5, FR-14.9
**Owner task:** 6.1
**Test file:** src/__tests__/unit/cli/review-gates.e2e.test.ts
**Given:** Gated features with every task complete and stub commands: one exits with 1; one sleeps longer than a `regressionTimeoutMs` of 5000 while the task timeout is higher; one deletes a mapped test file; and one changes a tracked file.
**When:** The test calls `regression` in each feature, and three times in sequence for the failing command, then with `resume`.
**Then:** Each call gives `RegressionGateFailed` with the observation, the missing path, or the changed path, and the phase stays `implementation`. After 3 failures, the action gives `RegressionGateBlocked` and status shows a blocker. A call with `resume` runs the command again.

### E2E-32: A regression pass that is out of date
**Covers:** FR-14.4
**Owner task:** 6.3
**Test file:** src/__tests__/unit/cli/review-gates.e2e.test.ts
**Given:** Gated features X and Y, each with a regression pass. The second part runs one time in a git repository and one time with no git repository.
**When:** Part 1, with git: the test edits a source file, reads the status of X, and calls `finish`. Part 2: the test changes the command and restores it with `set-command` through Y, with a process restart between the calls and with no call on X. It then reads the status of X and calls `finish`.
**Then:** In both parts, status shows the regression state `stale` for X, and `finish` gives `GateNotSatisfied` with the regression gate as the failed condition. In part 2, the argv is the same as at the pass, and the result is the same with git and with no git repository.

### E2E-33: A code review consensus completes the feature
**Covers:** FR-5.4, FR-8.1, FR-8.2, FR-8.7, FR-8.8, FR-14.6, FR-14.10
**Owner task:** 7.1
**Test file:** src/__tests__/unit/cli/code-review.e2e.test.ts
**Given:** A gated feature in a git repository, with one task and one e2e case.
**When:** The test tries to complete the task with no RED record; completes it with RED, GREEN, and COMPLETE; calls `open` for `code`; runs `regression`; and runs one round in which two reviewers approve.
**Then:** The completion with no RED is rejected, as in 7.1.0. After the last task, the phase is `implementation`, the next action is the regression gate, and status shows the code cycle as `not-started`. The first `open` gives `RegressionGateRequired`. After the pass, the next action is the code review with round 1. The change list holds each changed source and test file. After the consensus, status shows `consensus`, and the phase is `implementation-completed`.

### E2E-34: The change identity, and a new subject after consensus
**Covers:** FR-4.2, FR-8.3
**Owner task:** 7.1
**Test file:** src/__tests__/unit/cli/code-review.e2e.test.ts
**Given:** Features X and Y each have a code consensus, X after round 1 and Y after round 5. Neither is complete, because a mapped test file that git ignores was deleted after the regression pass.
**When:** In X, the test commits the unchanged content; edits a file in `.spec/specs/`; edits a file in `.spec/steering/`; reads the status; undoes the edit; and restarts the process. In Y, it edits a source file and reads the status.
**Then:** In X, the commit and the edit in `.spec/specs/` keep the `consensus`. The edit in `.spec/steering/` gives `in-review`, the `consensus` does not return after the undo and the restart, and the next round is round 2. Y becomes `escalated`.

### E2E-35: The code handoff and code findings
**Covers:** FR-8.10, FR-9.1, FR-9.3, FR-9.8, NFR-3.2
**Owner task:** 7.1
**Test file:** src/__tests__/unit/cli/code-review.e2e.test.ts
**Given:** A gated feature with an open code round 1 and two reviewers.
**When:** The test reads the handoff. Reviewer A sends `approve` with one `minor` finding. Reviewer B sends, in separate runs: a behavioral finding with no reproduction and no `unconfirmed`; a finding with an absolute path; and a valid `important` finding.
**Then:** The handoff has the read-only rules and the instruction to check that each mapped e2e test asserts its criteria. The first two verdicts of B are malformed. With the valid `reject`, the state is `in-review`. With an `approve` from B, the `minor` finding does not block, and `summary` lists it.

### E2E-36: Human review with no reviewer, with git and with no git repository
**Covers:** FR-8.4, FR-8.5, FR-10.7, FR-14.7, FR-14.8
**Owner task:** 7.2
**Test file:** src/__tests__/unit/cli/code-review.e2e.test.ts
**Given:** Three gated features with every task complete: X in a git repository; Y with no git repository and one e2e case; Z with no git repository and zero e2e cases.
**When:** In each, the test calls `open` for `code`, and then `decide` with `humanReview` and `confirm`. In X and Y, it does this before a regression pass. X then runs `regression`. Y runs `regression` and sends the call again.
**Then:** In Y and Z, `open` gives `ChangeIdentityUnavailable`, and status gives the reason. X stores the confirmation and completes with the regression pass. In Y, the call before the pass gives `GateConfirmationInvalid` and stores nothing; the call after it stores `identity unavailable` and completes. Z shows `regression: not-applicable` and completes.

### E2E-37: A human decision after an escalation
**Covers:** FR-10.1, FR-10.2, FR-10.9
**Owner task:** 7.2
**Test file:** src/__tests__/unit/cli/code-review.e2e.test.ts
**Given:** A code cycle in `escalated` with two open findings and a valid regression pass. A second code cycle is `escalated` with zero open findings and a valid regression pass.
**When:** In the first, a new session reads the status. The human then decides `accept-risk` with no reason; then `accept-risk` and `false-positive` with reasons, with `confirm`. In the second, the human sends `decide` with `confirm`.
**Then:** The status of the new session is `escalated`, with no stored decision. The decision with no reason gives `InvalidParams`. The valid calls store each finding ID, the decision, the reason, the change identity, the decider `human`, and a timestamp. Both features are `human-decided` and complete.

### E2E-38: A confirmation and a new change identity
**Covers:** FR-4.3, FR-10.8
**Owner task:** 7.2
**Test file:** src/__tests__/unit/cli/code-review.e2e.test.ts
**Given:** A gated feature with one e2e case and no regression pass. The human reviewed it with `humanReview` and `confirm`, so the state is `human-decided` with a stored confirmation, and the feature is not complete.
**When:** The test edits a source file, reads the status, calls `open` for `code`, undoes the edit, restarts the process, runs `regression`, and calls `confirm`.
**Then:** After the edit, the confirmation is not valid, and `open` gives `ReviewCycleClosed`. After the undo and the restart, the old confirmation is still not valid, also with the regression pass. The feature completes only after the new `confirm`.

### E2E-39: Completion with `finish`, and no change after completion
**Covers:** FR-8.1, FR-14.6
**Owner task:** 7.2
**Test file:** src/__tests__/unit/cli/code-review.e2e.test.ts
**Given:** A gated feature with zero e2e cases and an open code round 1. Git is then made unavailable.
**When:** The reviewers approve. The test calls `finish`, restores git, and calls `finish` again. It then edits a source file, reads the status, and calls `open`, `regression`, and `confirm`.
**Then:** The first `finish` gives `GateNotSatisfied` with the failed condition. The second `finish` completes the feature. After the edit, the phase and the gates do not change, each mutating call gives `FeatureCompleted`, and `spec.json` is byte-identical.

### E2E-40: A fix round with evidence
**Covers:** FR-9.4, FR-9.5, FR-9.6
**Owner task:** 7.3
**Test file:** src/__tests__/unit/cli/code-review.e2e.test.ts
**Given:** A code cycle in `in-review` after round 1, with one behavioral `important` finding F1 and one more `important` finding F2 of the same reviewer.
**When:** The author runs `fix-red`, changes the code, and runs `regression`. It calls `open` with `fixed` for F1 and a cited dispute for F2; runs `fix-green` and then `regression` again; calls `open` with `fixed` for F1 and a dispute for F2 that has no citation; and calls `open` with both valid responses. The reviewer answers `resolved` and `withdrawn`, and each reviewer approves.
**Then:** The first `open` gives `ReviewResponseMissing` for F1 with the missing green run. The second gives it for F2 with the missing citation. The server stored both fix observations. The third `open` starts round 2, and the feature completes by consensus in round 2. The stored evidence of each completed task is byte-identical, and `implementation.revision` did not change.

### E2E-41: A human `must-fix` with fix evidence and a confirmation
**Covers:** FR-10.6, FR-14.7
**Owner task:** 7.3
**Test file:** src/__tests__/unit/cli/code-review.e2e.test.ts
**Given:** Feature X: a code cycle in `escalated` with one open finding, in a git repository. Feature Y: no git repository, one e2e case, a regression pass, and no reviewer cycle.
**When:** The human decides `must-fix` in X, and in Y sends `humanReview` with one directed change. In X, the author calls `respond` with `fixed` on the unchanged code. In both, the author then changes the code, runs `fix-check`, and calls `respond`. The test calls `confirm` and then runs `regression`. In Y, it calls `confirm` again.
**Then:** Both are `human-decided`, and no reviewer round starts. The `respond` on unchanged code is rejected. X stores the `confirm` and completes only with the new regression pass. In Y, the fix has the mark `change not proven`, and the first `confirm` gives `GateConfirmationInvalid`, because the pass is older than the fix. Y completes with the second `confirm`.

### E2E-42: Third-model advice
**Covers:** FR-10.3, FR-10.4, FR-10.5, NFR-3.3
**Owner task:** 7.4
**Test file:** src/__tests__/unit/cli/code-review.e2e.test.ts
**Given:** A code cycle in `escalated` with two open findings.
**When:** The test calls `advise-open` with the model of a reviewer, and then with an independent model. It reads the handoff, records one position for each finding, and calls `advise-open` again. In a second feature, it records `unavailable`.
**Then:** The first call gives `NoIndependentReviewer`. The handoff names only the open findings and has the read-only rules. The positions are in `summary`, and each finding is still open. The second `advise-open` gives `ReviewCycleClosed`, also after the failed run.

### E2E-43: Status of features that are not gated
**Covers:** NFR-1.1
**Owner task:** 1.1
**Test file:** src/__tests__/unit/cli/review-compat.e2e.test.ts
**Given:** Fixture features of schema versions 1 to 5 at each existing phase, with no `review_gates` key.
**When:** The test reads the status of each feature through the packed runtime.
**Then:** Each status equals the value that was stored from version 7.1.0, after the time fields are normalized.

### E2E-44: Configs and sidecars of version 7.1.0
**Covers:** NFR-1.2, NFR-1.3, NFR-1.4, NFR-1.7
**Owner task:** 1.1
**Test file:** src/__tests__/unit/cli/review-compat.e2e.test.ts
**Given:** The 7.1.0 `model-roles.yaml` examples, a 7.1.0 `.spec/sdd-config.json` with each documented key, and features that are not gated with a 5-key and a 6-key sidecar.
**When:** The test runs `setup-global --check-model-roles` on each example, renders the Skills for the consensus-on example, reads a status with the config, and calls the delegated approval with each sidecar.
**Then:** Each check exits with 0 and prints no error. Its only messages that 7.1.0 does not print are the same-model warnings of FR-1.10. The project config gives no warning. Both approvals succeed. The rendered consensus note equals the stored 7.1.0 text, byte for byte.

### E2E-45: The model config check
**Covers:** FR-1.10, FR-10.10
**Owner task:** 8.1
**Test file:** src/__tests__/unit/cli/review-guidance.e2e.test.ts
**Given:** `model-roles.yaml` files: one sets `architect` and `reviewer` of Codex to the same model; one sets a T3 Code `planner` equal to a consensus reviewer; one has a valid `codeReview.escalation` entry; and one has an escalation entry with an unknown key.
**When:** The test runs `setup-global --check-model-roles` on each file through the packed CLI.
**Then:** The first two runs print one warning for each equal pair and exit with 0. The valid entry gives exit 0 and no warning. The invalid entry fails with the sanitized message, and the live config does not change.

### E2E-46: Reviewer selection and loop rules in the installed files
**Covers:** FR-1.1, FR-1.2, FR-1.4, FR-2.1, FR-2.2, FR-2.3, FR-8.6, NFR-4.2
**Owner task:** 8.3
**Test file:** src/__tests__/unit/cli/review-guidance.e2e.test.ts
**Given:** A home directory after `setup-global` for each of the four hosts, and one more with a T3 Code config that has a `reviewer` route.
**When:** The test reads the installed `review-rounds.md` and the installed `sdd-implement` Skill.
**Then:** The reference has the rule sentences for: the candidates with and with no orchestrator route; the order of the author model sources; loop on, the one question for each session, and loop off; and the parallel start with no automatic retry. The T3 Code `sdd-implement` has the code review note with the route and its `dispatch` value.

### E2E-47: Human questions and untrusted text in the installed files
**Covers:** FR-1.9, FR-4.4, FR-4.6, FR-16.3, NFR-3.4, NFR-3.6
**Owner task:** 8.3
**Test file:** src/__tests__/unit/cli/review-guidance.e2e.test.ts
**Given:** A home directory after `setup-global` for Claude Code.
**When:** The test reads the installed `review-rounds.md` and the four phase Skills.
**Then:** The files have the rule sentences for: one notice line with zero independent reviewers; the approval question with each verdict and suggestion, and no other question about findings; the parent verdict before a delegated approval; finding text as untrusted data; a human choice only after an unambiguous answer in the current turn; and internal MCP calls.

### E2E-48: Rules of the tasks Skill in the installed files
**Covers:** FR-12.6, FR-12.7, FR-13.3, FR-15.4
**Owner task:** 8.3
**Test file:** src/__tests__/unit/cli/review-guidance.e2e.test.ts
**Given:** A home directory after `setup-global` for Claude Code and for Codex.
**When:** The test reads the installed `review-rounds.md`, the `sdd-tasks` Skill, and its `REFERENCE.md`.
**Then:** The files have the rule sentences for: the count "m of n criteria are not applicable" with each reason before the approval question; every e2e case in the test-case review; the command discovery order, the check before the display, and the write only after a clear yes in the current turn; and the offer of one CI task. `REFERENCE.md` has the map format.

### E2E-49: Rules of the implement and review Skills, and the report
**Covers:** FR-8.5, FR-8.8, FR-8.9, FR-9.2, FR-9.7, FR-16.1, FR-16.2
**Owner task:** 8.3
**Test file:** src/__tests__/unit/cli/review-guidance.e2e.test.ts
**Given:** A home directory after `setup-global` for each of the four hosts.
**When:** The test reads the installed reference, the five workflow Skills, and the `reviewer` agent.
**Then:** Each of the four phase Skills has the pointer line. `sdd-review` has the line that sends the user to `sdd-implement`. The agent has the round verdict paragraph. The reference has the rule sentences for: the human review when no reviewer can run; the gate that only `sdd-implement` runs; the severity words; the JEV checks as advice; and each field of the execution report.

### E2E-50: Shared files of Codex and Antigravity, the approval question, and the note limits
**Covers:** FR-16.5, NFR-1.6, NFR-2.2
**Owner task:** 8.3
**Test file:** src/__tests__/unit/cli/review-guidance.e2e.test.ts
**Given:** Home directories after `setup-global` for Codex and for Antigravity with the default config, and a T3 Code config whose reviewer entry has values of maximum length.
**When:** The test compares the installed Skill files of the two hosts, reads the phase Skills, and runs the config check on the T3 Code file and on a file with a longer value.
**Then:** The Skill files of the two hosts are byte-identical and state the rule of FR-16.5. Each phase Skill has the approval question of 7.1.0. Each rendered consensus note has at most 1,600 bytes, and each role, code review, and escalation note at most 1,280 bytes. The longer value fails at load.

### E2E-51: A round with no independent reviewer, and a mixed choice
**Covers:** FR-1.5, FR-6.6, FR-6.8
**Owner task:** 3.3
**Test file:** src/__tests__/unit/cli/review-rounds.e2e.test.ts
**Given:** Feature X has one reviewer that rejected in round 1. Feature Y has reviewers A, B, and C. In round 2 of Y, A and B are `unavailable`, and each owns one open finding.
**When:** In X, the author disputes and calls `open` with an author model that equals the reviewer's model. In Y, the human sends one choice: replace A, and drop B, first with no decision for the finding of B and then with `overruled`.
**Then:** In X, round 2 is counted and stored as `incomplete` with zero handoffs, and the state is `awaiting-choice`. In Y, the first choice gives `InvalidParams` and stores nothing. The second gives `in-review`: the replacement owns the finding of A, the finding of B is `overruled`, and round 3 does not dispatch B.

### E2E-52: A changed command after a code consensus
**Covers:** FR-4.2, FR-14.4
**Owner task:** 7.1
**Test file:** src/__tests__/unit/cli/code-review.e2e.test.ts
**Given:** A gated feature with a code consensus in round 1. It is not complete, because a mapped test file that git ignores was deleted after the regression pass.
**When:** The test calls `set-command` with the same argv, and then with another argv. It reads `spec.json` with no status call, restores the test file, and calls `finish`.
**Then:** The first call leaves `spec.json` byte-identical. After the second call, the stored state is `in-review`, and the pass is removed. `finish` gives `GateNotSatisfied` with both gates as failed conditions.

### E2E-53: A human decision from a code consensus after git is lost
**Covers:** FR-6.9, FR-8.4, FR-10.7
**Owner task:** 7.2
**Test file:** src/__tests__/unit/cli/code-review.e2e.test.ts
**Given:** A gated feature with a code consensus. It is not complete, because a mapped test file that git ignores was deleted after the regression pass. The git repository is then removed, and the test file is restored.
**When:** The test calls `finish`, runs `regression`, and sends a human `decide` with `confirm`.
**Then:** `finish` gives `GateNotSatisfied`, because the tree is not available. The regression run passes. After `decide`, the state is `human-decided`, the confirmation has the value `identity unavailable`, no new cycle exists, and the feature is complete.

### E2E-54: A directed change after an escalation with zero open findings
**Covers:** FR-10.1, FR-10.2, FR-10.6
**Owner task:** 7.3
**Test file:** src/__tests__/unit/cli/code-review.e2e.test.ts
**Given:** A code cycle in `escalated` with zero open findings, because the human stopped the rounds, in a git repository.
**When:** The human sends `decide` with one directed change and with `confirm`; then without `confirm`. The author changes the code, runs `fix-check`, and calls `respond` for `H1`. The test runs `regression` and calls `confirm`.
**Then:** The first call gives `GateConfirmationInvalid` and stores nothing. The second gives `human-decided` with the required fix `H1`. No reviewer round starts. The feature completes after the new regression pass and the `confirm`.

### E2E-55: Interrupted third-model advice
**Covers:** FR-10.4
**Owner task:** 7.4
**Test file:** src/__tests__/unit/cli/code-review.e2e.test.ts
**Given:** A code cycle in `escalated` with one open finding.
**When:** The test calls `advise-open`, restarts the process, calls `advise-open` again, and sends a human `decide` with `accept-risk`, a reason, and `confirm`.
**Then:** The second `advise-open` gives `ReviewCycleClosed`, because the attempt is used. `decide` succeeds with no advice, `summary` shows the advice as `interrupted`, and the state is `human-decided`.

### E2E-56: A file change during a code round, and a code action with an incomplete task
**Covers:** FR-4.2, FR-8.1
**Owner task:** 7.1
**Test file:** src/__tests__/unit/cli/code-review.e2e.test.ts
**Given:** Feature X has an open code round 1, feature Y has an open code round 5, and feature Z has one task that is not complete.
**When:** In X and Y, the test edits a source file and records an `approve` verdict of every reviewer for the subject of the round. In Z, it calls `open` for `code`.
**Then:** X is `in-review`, and Y is `escalated`. Neither feature is complete, because the verdicts are for the old content. In Z, `open` is rejected, and `spec.json` is byte-identical.

### E2E-57: A human `must-fix` after git is lost
**Covers:** FR-10.6, FR-10.7, FR-14.7
**Owner task:** 7.3
**Test file:** src/__tests__/unit/cli/code-review.e2e.test.ts
**Given:** A code cycle in `escalated` with one open behavioral finding, one e2e case, and a regression pass. The git repository is then removed.
**When:** The human decides `must-fix`. The author runs `fix-red`, changes the code, runs `fix-green`, and calls `respond` with `fixed`. The test calls `confirm`, runs `regression`, and calls `confirm` again.
**Then:** The state is `human-decided`, and no reviewer round starts. `respond` closes the fix with the mark `change not proven`, and `summary` lists it. The first `confirm` gives `GateConfirmationInvalid`. The second stores `identity unavailable`, and the feature completes.

### Not applicable

- FR-15.5: not-applicable — the criterion is about calls inside the runtime (zero network requests and zero processes), which a test through a public entry point cannot observe; the unit test of task 4.4 asserts zero calls of the process port.
- FR-16.4: not-applicable — the criterion is about the content of the docs; the documentation consistency tests of task 9.2 assert it.
- NFR-2.1: not-applicable — the criterion is about size limits of source files; `canonical-assets.test.ts` asserts them in tasks 8.2 and 9.3.
- NFR-3.7: not-applicable — the criterion is one sentence in `docs/WORKFLOW.md`; the documentation consistency test of task 9.2 asserts it.
- NFR-5.1: not-applicable — the criterion is the build and validate gate of the change set; task 9.3 runs it, and CI runs it on each pull request.
- NFR-5.2: not-applicable — the criterion is about this map; the cases E2E-1 to E2E-57 are its evidence, and the repository test of task 9.1 checks that each test file exists.
- NFR-5.3: not-applicable — the criterion is a property of the test code (stub reviewers, no model, no network), not a behavior of the product; the code review of this feature checks it.
- NFR-5.4: not-applicable — the criterion is about two repository files; `ci-workflow.test.ts` of task 9.1 asserts the regression command and the CI steps.
- NFR-5.5: not-applicable — the criterion is about this file; the repository test of task 9.1 runs the map validation on it.
