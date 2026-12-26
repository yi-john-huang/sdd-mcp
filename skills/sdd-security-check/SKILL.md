---
name: sdd-security-check
description: Audit a focused scope for exploitable security flaws and prioritized remediation.
disable-model-invocation: true
---

# Security Audit

## Required Audit

1. Define trust boundaries, assets, actors, entry points, data sensitivity, and the exact review scope.
2. Trace untrusted input through validation, authorization, storage, commands, queries, templates, URLs, and output.
3. Check relevant OWASP risks: access control, cryptography, injection, insecure design, misconfiguration, vulnerable components, authentication, integrity, logging, and SSRF.
4. Search for embedded secrets and unsafe sensitive-data logging. Never print a discovered secret; redact it and identify only its location/type.
5. Inspect dependency and automated scan results only when the project provides safe focused commands; distinguish tool evidence from manual review.
6. For each finding, prove the path to impact, assign severity, cite location, and give a minimal remediation plus a regression test.
7. After the audit returns, if `sdd-jev-check` is available, the parent (never an agent) internally runs the JEV `security` check on the finding records and notes severity disagreements. For a PR or branch audit, pass its base (for example `origin/<base-branch>` or a commit SHA) as `baseRef` so committed changes are judged; omit `baseRef` when only uncommitted changes are audited. Without JEV, keep the audit severity.
8. Compare implementation with security requirements and design controls. Record coverage gaps and residual risk.

Do not make destructive probes, contact the audited target or its systems, or claim exploitability without evidence. The only permitted outbound call is the parent's opt-in JEV triage after the audit returns.

## Specialist Delegation

Route: `security-auditor`. Default is inline. Only when project agents are installed, ask once per session, in the user's language, "inline or project agent for this run?" and reuse the answer.
Agent mode: exactly one compact handoff (`specialistDepth: 1`, ≤2,048 estimated tokens each way), no nesting, retry, or generic child. If unavailable, record one fallback and continue in the parent.

## Output

Return findings ordered critical/high/medium/low, each with evidence, impact, remediation, and verification. Then list checked areas, unresolved blockers, and residual risk. Execution report: mode (inline|project-agent; asked|reused|not offered), agents and parallelism, configured model/effort (never unobserved values), fallbacks.

## Optional Reference

Read [REFERENCE.md](REFERENCE.md) only for handoff contents, OWASP prompts, severity guidance, or the report checklist.
