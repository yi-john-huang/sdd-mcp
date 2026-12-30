# Quick Guide

This guide shows which Skill to use for a task, and how to combine Skills into a workflow. For setup details, see the [Installation Guide](INSTALL-GUIDE.md). For the full rules, see [Workflow](WORKFLOW.md).

## Before you start

1. Install sdd-mcp once per user: `npx -y sdd-mcp-server@latest setup-global`. No project needs its own install.
2. Reload or restart your host (Claude Code, Codex, Oh My Pi, or Antigravity CLI).
3. Accept the trust prompt of the host.
4. Does a repository still hold files from a 3.x to 6.x install? Preview the cleanup there with `npx -y sdd-mcp-server@latest clean-repo`. See the [migration steps](INSTALL-GUIDE.md#upgrade-from-3x-to-6x).

You use Skills only. You do not call MCP tools, and you do not paste workflow JSON. Each Skill restores its saved state when it starts.

**A Skill is missing?** Your installed Skills are older than the package. For example, `/sdd-correct` arrived in 6.1.0. Run `setup-global` again, then reload the host.

## How to call a Skill

Each host uses a different prefix. This guide uses the Claude Code form.

| Host | Form | Example |
|---|---|---|
| Claude Code | `/<skill>` | `/sdd-requirements user-export` |
| Codex | `$<skill>` | `$sdd-requirements user-export` |
| Oh My Pi | `/skill:<skill>` | `/skill:sdd-requirements user-export` |
| Antigravity CLI | `/<skill>` | `/sdd-requirements user-export` |

## Pick a Skill

```mermaid
flowchart TD
    Start([What do you need?]) --> Q1{Change code?}
    Q1 -- No --> Q2{What then?}
    Q2 -- Describe the project --> Steering["/sdd-steering"]
    Q2 -- Review a change --> Review["/sdd-review"]
    Q2 -- Check security --> Sec["/sdd-security-check"]
    Q2 -- Commit or open a PR --> Commit["/sdd-commit"]
    Q2 -- Configure role models --> ModelSetup["/sdd-model-setup"]
    Q1 -- Yes --> Q3{Small and clear?}
    Q3 -- Yes --> Simple["/simple-task"]
    Q3 -- "No: new feature or several parts" --> Formal["/sdd-requirements → /sdd-design → /sdd-tasks → /sdd-implement"]
    Q1 -- Only add tests --> Simple
    Q1 -- An agent repeats a mistake --> Correct["/sdd-correct"]
```

| I want to... | Use |
|---|---|
| Fix a bug, or make a small change with clear behavior | `/simple-task` |
| Build a feature that needs requirements, design, or several parts | `/sdd-requirements`, then the next phases |
| Add tests to code that has none | `/simple-task` |
| Get a review of my change | `/sdd-review` |
| Check my change for security flaws | `/sdd-security-check` |
| Commit, or prepare a pull request | `/sdd-commit` |
| Describe this project for the agent (stack, layout, commands) | `/sdd-steering` |
| Add a project rule for one area, such as an API or database layer | `/sdd-steering` |
| Stop an agent from making the same mistake again | `/sdd-correct` |
| Configure per-role models, T3 Code/Orca routing, or multi-agent spec consensus | `/sdd-model-setup` |

## Skills one by one

### `/simple-task`

- **Use for:** a bug fix, a refactor, a small feature with clear expected behavior, or tests only.
- **Example:** `/simple-task Fix the date parser so it accepts ISO week dates`
- **Example for tests only:** `/simple-task Only add tests for the retry limits in src/http/client.ts`
- **What it does:** it writes a failing test, makes the smallest fix, and cleans up. It runs the test at each step.
- **Tests only:** it does not change production code. A test for existing behavior may pass at once. A test for missing behavior stays red, and the Skill reports it.
- **You get:** changed files, the failing and passing test output, and checks it could not run.
- **Do not use for:** work that needs a design decision or touches several components. Use the formal workflow.

### `/sdd-requirements`

- **Use for:** the first phase of a feature. Give a feature name and a goal.
- **Example:** `/sdd-requirements user-export Let users export their data as CSV`
- **What it does:** it writes testable requirements, each with acceptance criteria, and validates them.
- **You get:** `.spec/specs/<feature>/requirements.md` and the question **"Approve these requirements?"**

### `/sdd-design`

- **Use for:** the second phase, after you approve the requirements.
- **Example:** `/sdd-design user-export`
- **What it does:** it maps each requirement to a design decision, with interfaces, failure behavior, and verification.
- **You get:** `design.md` and the question **"Approve this design?"**

### `/sdd-tasks`

- **Use for:** the third phase, after you approve the design.
- **Example:** `/sdd-tasks user-export`
- **What it does:** it splits the design into small ordered tasks. Each task has acceptance criteria and a test-first plan.
- **You get:** `tasks.md`. It asks once whether you want to review test cases. Then it asks **"Approve these implementation tasks?"**
- **Acceptance regression map:** each acceptance criterion gets an e2e test or a reason. The Skill also asks you to confirm the regression command (`evidence.regressionCommand`), and it shows the CI report: does CI run this command?

### `/sdd-implement`

- **Use for:** the last phase, after you approve the tasks. Also use it to continue after a break.
- **Example:** `/sdd-implement user-export`
- **What it does:** for each task, it writes a failing test (RED), makes it pass (GREEN), cleans up, and runs the final check. The server runs the test commands itself and records the real exit codes.
- **After the last task:** the regression gate runs your e2e tests, and the code review gate asks another model to review the complete change. The feature completes when both gates pass.
- **You get:** task states, the changed files, and the test results for each step.

### `/sdd-review`

- **Use for:** a review of a diff, a branch, or a pull request before you merge.
- **Example:** `/sdd-review the current branch against develop`
- **What it does:** it checks correctness, regressions, security, and maintainability. It removes false positives.
- **You get:** findings ranked critical, important, minor, each with a file, a line, and a fix. It does not edit code unless you ask.

### `/sdd-security-check`

- **Use for:** changes that touch input handling, authentication, secrets, commands, or files.
- **Example:** `/sdd-security-check src/api/upload`
- **You get:** findings ranked critical to low, each with evidence, impact, a fix, and a regression test. It does not probe live systems.

### `/sdd-commit`

- **Use for:** committing verified work, or writing a pull request description.
- **Example:** `/sdd-commit`
- **What it does:** it reviews the staged diff, checks that tests passed, and writes a commit in the repository's style. It never stages secrets or unrelated files.

### `/sdd-steering`

- **Use for:** the first time you use sdd-mcp in a repository, or after a large change to the stack or layout. Also use it for a rule that applies to one area.
- **Example:** `/sdd-steering`
- **Example for one area:** `/sdd-steering Add api-handlers.md: all HTTP handlers in src/api validate input with zod`
- **You get:** `.spec/steering/product.md`, `tech.md`, and `structure.md`. The facts come from the repository, and it keeps text you wrote. A custom file loads always, only for matching files, or only when you ask.

### `/sdd-correct`

- **Use for:** an agent that makes the same mistake again.
- **Example:** `/sdd-correct The agent keeps editing generated files under .claude/`
- **What it does:** it logs the mistake in `.spec/corrections.md`. Then it adds the strongest fix it can: a type or engine check first, then a lint or CI check, then a test. It adds rule text only as the last step, and only with your approval.

### `/sdd-model-setup`

- **Use for:** configuring `~/.config/sdd-mcp/model-roles.yaml` for official harnesses, T3 Code, or Orca cross-provider routing, and toggling multi-agent spec consensus (`approvalConsensus`).
- **Example:** `/sdd-model-setup`
- **What it does:** it inspects installed hosts and live provider catalogs, offers presets or custom per-role routes, validates a temporary candidate with `setup-global --check-model-roles`, asks for explicit confirmation, backs up the existing file, and runs `setup-global`.
- **You get:** a validated `model-roles.yaml` and updated user-level Skills across your hosts (12 Skills total).

### `/output-clarity-ladder`

- **Use for:** nothing. The model applies it on its own to explanations and summaries.
- **What it does:** it keeps replies plain and easy to check. It uses a diagram or a page when that is clearer.

## Combined workflows

### Start in a new repository

1. `/sdd-steering` writes the project description.
2. Read the three steering files and correct any wrong fact.
3. Optional: run `/sdd-steering` again for area-specific rules.

### Fix a bug

1. `/simple-task <what is wrong and what should happen>`
2. `/sdd-review` the change.
3. `/sdd-commit`

### Build a feature

```mermaid
flowchart LR
    R["/sdd-requirements"] --> A1{{You approve}}
    A1 --> D["/sdd-design"]
    D --> A2{{You approve}}
    A2 --> T["/sdd-tasks"]
    T --> A3{{You review test cases<br/>and approve}}
    A3 --> I["/sdd-implement"]
    I --> V["/sdd-review<br/>/sdd-security-check"]
    V --> C["/sdd-commit"]
```

1. `/sdd-requirements <feature> <goal>`. Read the requirements, and answer the approval question.
2. `/sdd-design <feature>`. Approve the design.
3. `/sdd-tasks <feature>`. Review the test cases if you chose to, then approve the tasks.
4. `/sdd-implement <feature>`. It works through the tasks in order.
5. `/sdd-review`, and `/sdd-security-check` when the change touches security.
6. `/sdd-commit`

Another model reviews each phase in review rounds before the question comes to you. A review has at most 5 rounds. If the models do not agree after that, the human makes the final decision.

The first review reads everything, and later reviews check the fixes only. A late finding with weak evidence does not block: it goes to a list of follow-ups, and you accept each one or direct a change. A fallback reviewer replaces a reviewer that is not available, and each review has a time limit.

Each phase waits for your explicit "yes". If you run a later phase too early, the Skill shows what blocks it and changes nothing.

### Continue after a break

Run the Skill for the phase you were in, for example `/sdd-implement user-export`. It reads the saved state from `.spec/specs/<feature>/spec.json` and continues from the last recorded step. It does not depend on the chat history.

### Add tests before a refactor

1. `/simple-task Only add tests for <the behavior you will change>`
2. `/simple-task` for the refactor. The new tests protect the behavior.
3. `/sdd-commit`

### Fix a repeated agent mistake

1. `/sdd-correct <the mistake>`
2. Approve or decline any proposed rule text.
3. `/sdd-commit`

## Things to know

- **Approvals are yours.** Only a clear "yes" to the Skill's question approves a phase. A tool permission prompt is not an approval.
- **The saved record is the authority.** `.spec/specs/<feature>/spec.json` holds the workflow state. Chat text and checkboxes in Markdown do not count as progress.
- **Hand edits are detected.** If you edit an approved document by hand, the workflow stops and reports the drift. Run that phase's Skill again to revise it.
- **Test results are real.** In the default `verified` mode, the server runs each test command and records the exit code it sees. To go back to the 5.5.0 behavior, set `SDD_EVIDENCE_MODE=self-reported`. See [Verified execution evidence](WORKFLOW.md#verified-execution-evidence).
- **E2E tests come with their task.** A task that owns an e2e case completes only with a passing e2e run. You can defer a case that needs a later task.
- **The reviewer has another model.** With no independent reviewer, you get one notice line, and you review as before. A third model for advice is optional; set `codeReview.escalation` with `/sdd-model-setup`. The same Skill sets the fallback reviewer and the time limits (`reviewRounds`). See [Review rounds and gates](WORKFLOW.md#review-rounds-and-gates).
- **Project settings** live in `.spec/sdd-config.json`. For example, `evidence.verifyCommand` sets the command that each task's final check runs.

## Read more

- [Workflow](WORKFLOW.md): the full rules, evidence settings, and the optional JEV advisory.
- [Installation Guide](INSTALL-GUIDE.md): setup, the `clean-repo` migration, and troubleshooting.
- [Model Routing](MODEL-ROUTING.md): which model and effort each Skill uses.
