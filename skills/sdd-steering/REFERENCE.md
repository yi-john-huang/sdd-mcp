# Steering Reference

Read only when creating a missing section or a custom document.

## Product

Record verified purpose, primary users, core capabilities, explicit boundaries, and success measures. Avoid roadmap promises and marketing prose.

## Technology

Record runtime/language versions, package manager, frameworks, important dependencies, architecture boundaries, persistence/integration choices, and commands proven by manifests or configuration. Label inferred architecture as such.

## Structure

Record responsibilities of top-level directories, source/test locations, naming and import conventions observed repeatedly, public boundaries, generated artifacts, and placement rules for new work.

## Custom Document Template

```markdown
# Topic
## Purpose
Why this guidance exists.
## Scope
Included and excluded files or workflows.
## Rules
Actionable MUST/SHOULD guidance with rationale.
## Exceptions
Bounded exceptions and approval path.
## Verification
How a maintainer proves compliance.
## Inclusion
Mode: Conditional
Pattern: src/http/*
```

Write the mode as exactly `Mode: Always`, `Mode: Conditional`, or `Mode: Manual`. Add one `Pattern:` line per glob, only for conditional documents.

## Inclusion Examples

- Always: a repository-wide legal or safety constraint that applies to every task.
- Conditional: test conventions for `**/*.test.ts` and `**/*.spec.ts`; HTTP handler rules for `src/http/*` (in `SteeringDocumentService`, `*` matches path separators too, so `src/http/*` covers both direct and nested files under `src/http/`).
- Manual: release procedure, rare migration playbook, or domain glossary.

Use forward-slash globs and test both matching and near-miss paths: `src/http/*` must match `src/http/index.ts` and `src/http/orders/create.ts` and must not match `src/http-client/index.ts`, `src/routes/index.ts`, `other/http/index.ts`, or `src/controllers/a.ts`. Note that filenames containing `api` or `test` inherit extra default patterns in `SteeringDocumentService` (`*/api/*`, `*/routes/*`, `*/controllers/*` or `*.test.*`, `*.spec.*`), so use a neutral filename when strict scoping is required. Avoid a broad `**/*` conditional scope when manual inclusion is honest. A custom file supplements rather than contradicts mandatory security or workflow gates. Use synthetic values in examples, never live credentials or private endpoints.

## Sample Domain Steering

For `http-handlers.md`, Conditional on `src/http/*`:

- Purpose: keep every HTTP handler consistent at the trust boundary.
- Rule: a handler MUST validate its input before it calls a service, because services trust their callers.
- Exception: health checks take no input; a maintainer approves any other exception.
- Verification: the handler's focused test sends malformed input and observes a 400 response.

## Validation Checklist

- each fact cites a repository source or is labeled unknown;
- commands and paths exist and use current names;
- existing user guidance remains intact unless directly updated;
- no credential, endpoint secret, personal data, or machine-specific value appears;
- guidance describes this project rather than generic best practices;
- conflicts between documentation and code are reported instead of silently resolved;
- update mode changes only sections supported by new evidence.

## Specialist Handoff

Include only verified project facts, existing conventions, requested scope, intended file scope of a custom document, and unresolved decisions. The specialist must not delegate again.
