# Design amendment 1

`design.md` stays as approved (revision 6), because the feature is complete and its records are bound to that file. This file records two later differences.

## D-11: Fix evidence for a finding

**Approved by the human:** 2026-12-29, after pull request #88.
**Reason:** The last code review round found that a `fix-check` on newer content could stand for the passing test run of a behavioral finding. The design permitted this.

The third condition for a `fixed` response changes:

- **Before:** the change identity of the latest `fix-green` or `fix-check` equals the current change identity.
- **Now:** for a finding with `behavioral: true`, the change identity of the latest `fix-green` equals the current change identity. A `fix-check` does not count. In every other case, the earlier condition stays.

The comparison with `base` and the two exceptions of `human-decided` do not change.

## D-14: Regression command

**Reported to the human:** 2026-12-29, in pull request #88.
**Reason:** The change count can repeat after an older copy of `.spec/sdd-config.json` comes back.

`set-command` also writes `evidence.regressionCommandChangeId`, a new UUID for each change. The command SHA-256 covers the argv, the change count, and this ID when it is present.
