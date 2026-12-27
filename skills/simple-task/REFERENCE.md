# Simple Task Reference

Read only when scope, test design, or completion is unclear.

## Appropriate Scope

Good candidates are one focused bug, a small behavior addition, a contained refactor, or a configuration correction with known acceptance behavior. Use formal SDD when the work needs competing architecture decisions, new subsystem boundaries, durable phase approvals, or a multi-step migration contract.

## TDD Reminder

RED proves the test can detect the missing behavior. GREEN implements the complete requested contract with minimal surface area. REFACTOR removes duplication or accidental complexity while preserving GREEN. Test externally observable results and real failures rather than private calls or source text.

## Test Design

Identify the exact behavior contract, then read nearby tests. Avoid duplicate coverage and assertions on incidental implementation. If no stable interface exposes the contract, report that design blocker.

For each contract consider: normal input, empty/zero, minimum/maximum boundary, malformed input, missing dependency, dependency error identity, repeated call/idempotency, ordering/precedence, concurrent transition, cancellation/cleanup, authorization, and sensitive output. Include only cases plausible for the target.

- Name the condition and the expected behavior. Arrange only necessary state, act once, and assert the observable result plus critical side effects.
- Keep tests deterministic, isolated, and full-suite safe: control time, randomness, network, and filesystem boundaries, restore global state, and close resources.
- Prefer real domain collaborators; mock only external or nondeterministic boundaries. Prefer table-driven cases when inputs share one contract.
- A valid RED reaches the intended assertion and fails because the behavior is missing. A syntax, import, or setup failure is not valid RED.
- Never weaken assertions, snapshot unstable output, add sleeps, or claim coverage or results that were not observed.

## Test-Only Work

When the user asks only for tests (including a delegated slice), do not change production code. A test for missing behavior stays RED; report that evidence and skip GREEN/REFACTOR. A test for existing behavior passes at once; report that RED was not observed.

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

## Completion Checklist

- request and non-goals remain unchanged;
- existing repository conventions were reused;
- focused RED and GREEN evidence was observed (or for test-only work, immediate-pass evidence for existing behavior or RED evidence for missing behavior without changing production code);
- relevant boundary and error behavior is protected;
- authorization, injection, secrets, and logging were considered;
- every affected caller/artifact is updated;
- unrelated user work is preserved;
- response lists exact changes, verification, and blockers without dumping file contents.
