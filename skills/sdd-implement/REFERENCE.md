# Implementation Reference

Read only when a detailed checklist is needed for the current task.

## Mandatory Checks

- Preserve approved interfaces and existing conventions; update every affected caller.
- Test boundaries, errors, invariants, transitions, and precedence, not implementation plumbing.
- Validate untrusted input, enforce authorization, avoid injection, protect secrets and sensitive logs, and fail safely.
- Consider concurrency, cleanup, compatibility, cancellation, rollback, and error propagation.
- Run focused verification while iterating, then all affected checks. Never fabricate test, coverage, lint, or build results.

## Test Design

Identify the exact behavior contract, then read nearby tests. Avoid duplicate coverage and assertions on incidental implementation. If no stable interface exposes the contract, report that design blocker.

For each contract consider: normal input, empty/zero, minimum/maximum boundary, malformed input, missing dependency, dependency error identity, repeated call/idempotency, ordering/precedence, concurrent transition, cancellation/cleanup, authorization, and sensitive output. Include only cases plausible for the target.

- Name the condition and the expected behavior. Arrange only necessary state, act once, and assert the observable result plus critical side effects.
- Keep tests deterministic, isolated, and full-suite safe: control time, randomness, network, and filesystem boundaries, restore global state, and close resources.
- Prefer real domain collaborators; mock only external or nondeterministic boundaries. Prefer table-driven cases when inputs share one contract.
- A valid RED reaches the intended assertion and fails because the behavior is missing. A syntax, import, or setup failure is not valid RED.
- Never weaken assertions, snapshot unstable output, add sleeps, or claim coverage or results that were not observed.

## Focused Test Commands

Detect the runner and conventions from project files; do not assume Jest. Place tests in the established test tree, and reuse helpers only when they preserve isolation. Run the narrowest command that executes the new test:

| Runner | Focused command |
|---|---|
| Jest | `npx jest src/order.test.ts -t "rejects an empty cart"` |
| Vitest | `npx vitest run src/order.test.ts -t "rejects an empty cart"` |
| pytest | `pytest tests/test_order.py::test_rejects_empty_cart` |
| Go | `go test ./order -run '^TestRejectsEmptyCart$'` |
| Cargo | `cargo test rejects_empty_cart` |
| .NET | `dotnet test --filter FullyQualifiedName~RejectsEmptyCart` |

Some runners exit 0 when a filter matches no test, so confirm that the new test ran.

Pass each part as one `run.argv` element, without shell quotes.

## REFACTOR

Simplify names, remove duplication, and narrow interfaces without changing observable behavior. Rerun the focused test after each change; a red result means the refactor changed behavior, so undo it rather than adjust the test.

## Not-Applicable Tasks

For a task marked `not-applicable`, record start, implement, verify, then complete with the verification `run.argv`. No RED or GREEN record is needed.

## Progress Recording Example

For a TDD-required task, persist the observed sequence: start; RED with `run: { argv: ["npx", "jest", "src/order.test.ts"] }`, which the server runs and must see fail; GREEN with the same `run`, which the server must see pass; COMPLETE with the final verification `run` plus affected project-relative artifacts. The server stores the observed exit code, a SHA-256 of the output, and an 8 KB excerpt on each record; you never supply them. A RED whose excerpt is classified `setup` can be recorded again after the test is fixed. If interrupted, status supplies the persisted state and next action; never reconstruct it from conversation history.

## Evidence Errors

- `SelfReportedEvidenceRejected`: the project runs in verified evidence mode; pass the command as `run.argv` instead of an evidence object. Projects configured for `self-reported` mode still accept the legacy object.
- `EvidenceCommandNotAllowed`: the program is not on the allowlist (`node`, `npm`, `npx`, `pnpm`, `yarn`, `bun`, `jest`, `vitest`, `tsc`, `pytest`, `python`, `python3`, `go`, `cargo`, `make`, `mvn`, `gradle`, `dotnet`, or the project's `evidence.allowedCommands`). Shells are never allowed.
- `EvidenceRunTimedOut`: the command exceeded the configured timeout (default 120 s); narrow the test selection or raise `SDD_EVIDENCE_TIMEOUT_MS`.
- `EvidenceCommandInlineEval`: the command runs inline code (`node -e`, `python -c`, a `data:` loader, `npx -c`, `bun eval`, or a package manager running one of these). Put the code in a test file and run the file.
- `RedSetupFailure`: in verified mode, GREEN was recorded while the latest RED is classified `setup`. Fix the test setup and record RED again.
- `EvidenceContinuityViolation`: GREEN used a different `argv` from RED, or no file changed since RED. Run the same command after changing the code.
- `ObservedArtifactMismatch`: a completion artifact did not change since `start`. Remove the listed paths or make the change first.
- `VerifyCommandMismatch`: the project sets `evidence.verifyCommand` and COMPLETE ran a different command. Omit `run` at COMPLETE so the server runs `evidence.verifyCommand`, or pass exactly that argv.

A program given by path must sit in `node_modules/.bin`, `.venv/bin`, `venv/bin`, `.venv/Scripts`, or `venv/Scripts` inside the project; otherwise use its bare name.

## Design Prompts

- SRP: does each unit own one reason to change?
- OCP: is a real extension point needed, or is direct code simpler?
- LSP: can every subtype preserve the advertised contract?
- ISP: can consumers depend on a smaller capability?
- DIP: do policy decisions avoid depending on infrastructure details?
- Prefer KISS and YAGNI over speculative abstraction; eliminate special cases through better data shape when possible.

## Security Prompts

Check only relevant risks, but never skip the analysis: authorization/ownership, validation and canonicalization, parameterized queries and command arguments, output encoding, safe URL handling, cryptographic primitives, secret storage, session state, dependency integrity, error disclosure, and sensitive logging. Default deny at trust boundaries and clean up resources on every failure path.

## Completion Checklist

- acceptance criteria have observable tests;
- RED failure was caused by missing behavior, not broken setup;
- GREEN and post-refactor focused results were observed;
- all affected callers and schemas were migrated;
- concurrency, errors, cancellation, and rollback were considered;
- no dead compatibility alias, debug output, placeholder, or secret remains;
- task record names exact evidence rather than estimated coverage.
