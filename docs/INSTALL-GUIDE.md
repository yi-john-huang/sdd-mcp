# SDD-MCP Installation Guide

Use one-time personal setup for a local user or profile. Use the optional project installer for shared repository guidance. Neither one invokes a model. Neither one inspects authentication. Neither one grants host or project trust.

```mermaid
flowchart TD
    A[Install SDD-MCP] --> B{Who needs it?}
    B -->|One user or profile| C[One-time personal setup]
    B -->|Whole team or repository| D[New project installation]
    B -->|Repository has guidance from 3.x or 4.x| E[Upgrade from sdd-mcp 3.x or 4.x]
    B -->|Already on 5.x or 6.x| F[Later updates]
```

## One-time personal setup

From any directory with Node.js >=18 and npm available:

```bash
npx -y sdd-mcp-server@latest setup-global
npx -y sdd-mcp-server@latest setup-global --target claude-code
npx -y sdd-mcp-server@latest setup-global --target codex
npx -y sdd-mcp-server@latest setup-global --target omp
npx -y sdd-mcp-server@latest setup-global --target antigravity
```

Without `--target`, setup processes Claude Code, Codex, OMP, then Antigravity. The only option is one `--target` with one of those values. Setup does not accept project install flags such as `--all-tools` and `--profile`.

The equivalent source-checkout wrapper is `./bootstrap.sh`. Only the wrapper requires POSIX `sh`. The wrapper runs `npx -y "${SDD_MCP_PACKAGE:-sdd-mcp-server@latest}" setup-global "$@"`. It keeps the arguments and the exit status. It needs neither `sudo` nor `npm install -g`. Setup pins the exact version of the resolved package in all runtime entries.

### Native personal paths

`H` is the user home. `P` is nonempty `CLAUDE_CONFIG_DIR`, otherwise `H/.claude`. `C` is nonempty `CODEX_HOME`, otherwise `H/.codex`. `A` is the discovered or fallback OMP agent directory.

| Host | Runtime configuration | Runtime ownership directory | Skills | Skills ownership directory |
|---|---|---|---|---|
| Claude, no override | `H/.claude.json` | `H/.claude/.sdd-mcp/global-runtime` | `H/.claude/skills/` | `H/.claude/.sdd-mcp/global-skills` |
| Claude, nonempty override | `P/.claude.json` | `P/.sdd-mcp/global-runtime` | `P/skills/` | `P/.sdd-mcp/global-skills` |
| Codex | `C/config.toml` | `C/.sdd-mcp/global-runtime` | `H/.agents/skills/` | `H/.agents/.sdd-mcp/global-skills` |
| OMP | `A/mcp.json` | `A/.sdd-mcp/global-runtime` | `A/skills/` | `A/.sdd-mcp/global-skills` |
| Antigravity | `H/.gemini/config/mcp_config.json` | `H/.gemini/config/.sdd-mcp/global-runtime` | `H/.gemini/config/skills/` | `H/.gemini/config/.sdd-mcp/global-skills` |

Each ownership directory contains `install-manifest.json`, the transient `install.lock`, and any `backups/<timestamp>/<target>/...`. Runtime ownership and Skills ownership use separate stores. `CODEX_HOME` does not move personal Skills. A nonempty Claude override equal to `H/.claude` still selects the override row.

Explicit directory overrides must be absolute after setup expands only `~` or `~/...`. Setup keeps spaces. Relative paths, control characters, escaping destinations, and managed symlink traversal fail. Setup does not select the current directory instead.

### OMP discovery and profiles

For a selected OMP target, setup calls `omp config path` once without a shell. A single absolute output line selects `A`. If discovery is missing or unusable, setup prints a fallback notice and applies these rules:

1. A defined `OMP_PROFILE` wins over `PI_PROFILE`, including an explicitly empty value. An empty value, a whitespace-only value, or `default` selects the default profile.
2. The default profile uses nonempty `PI_CODING_AGENT_DIR` when you supply it. Otherwise it uses `H/<config-dir>/agent`.
3. A named profile uses `H/<config-dir>/profiles/<profile>/agent` and ignores `PI_CODING_AGENT_DIR`. Run setup once per named profile.
4. `<config-dir>` is nonempty `PI_CONFIG_DIR` or `.omp`, relative to home. Setup rejects absolute config directories, escaping config directories, and unsafe profile names.

If successful discovery returns an unsafe path, setup fails. Setup does not replace that path with a guessed fallback.

### Scope, preservation, and verification

Personal setup installs only the runtime and the target-rendered Skills. It also installs their supporting references and the Codex invocation policy. The workflow Skills are manual-only. `output-clarity-ladder` is the only model-invocable Skill. Setup creates no `CLAUDE.md`, `AGENTS.md`, agents, rules, contexts, hooks, steering, `.gitignore`, or project installation files. Setup neither creates nor changes **any Claude permission settings**, even if an existing settings file is malformed. Existing user, project, and managed permission policy continues to apply.

These Skills are local-machine and user-profile assets. Claude cloud and Cowork sessions do not read these local personal Skills. Reload or restart the host. Then accept its normal trust and tool permission prompts.

Run the verification from a directory that meets two conditions. It is not the `sdd-mcp-server` source checkout. It does not already contain a same-name project runtime entry.

```text
claude mcp get sdd-mcp
codex mcp get sdd-mcp
agy mcp list   # shows the entry; it does not connect
# In OMP:
/mcp test sdd-mcp
```

`setup-global` can succeed and the host can still fail to connect. Two checks explain this:

**1. A project registration wins.** `install` in a repository writes `.mcp.json`, `.codex/config.toml`, `.omp/mcp.json`, or `.agents/mcp_config.json`. That entry hides the personal one.

- Remove only that project's `sdd-mcp` entry. Keep the other entries and settings.
- Review an owned Codex marked block before you remove it.
- Setup does not scan repositories and does not perform this migration.
- Do not run the project installer in the source checkout as a substitute for personal setup. That action creates the shadowing entry.

**2. The host runs inside this package checkout.** The pinned runtime command is `npx -y sdd-mcp-server@<version>`. In this checkout, npm 11 resolves that name to the local tree. It then exits with `sh: sdd-mcp-server: command not found` (`CONNECTION_CLOSED` in Claude). `npm install` does not link the bin of this package. To fix it:

1. Build the checkout.
2. Create `node_modules/.bin/sdd-mcp-server` as a `node ./sdd-entry.js` shim.
3. Reload the host.

Other project directories do not need the shim.

A user server named `sdd` with command `sdd-mcp-server` is a different, broken entry. Remove it with `claude mcp remove sdd -s user`.

Runtime scope precedence is not Skill precedence. Each host applies its own discovery rules to Skill-name collisions. Inspect the Skill source. Do not assume that a runtime switch selects a different Skill copy.

A rerun of setup upgrades unmodified owned runtime entries and Skills. The report has three groups:

| Report group | Content | Exit status |
|---|---|---|
| **Installed / unchanged** | Retained results, not rolled-back attempts | 0 when the other groups are empty |
| **Preserved conflicts** | User-modified or unknown conflicting content that setup kept | 1 |
| **Failures** | Malformed configuration, unsafe paths, and I/O or state errors | 1 |

Independent hosts continue after a conflict or failure. A Skills failure does not remove a runtime that setup already committed. Fix the reported path and rerun setup explicitly. Concurrent setup versions hold the runtime lock through the nested Skills pass.

Workflow state stays project-local. A nonempty `CLAUDE_PROJECT_DIR` selects the project. Otherwise the runtime uses its process working directory. If you supply an invalid root, the runtime fails. It does not fall back.

### Packed-package and host acceptance

For local release testing, use an absolute npm **file spec**. Do not use a bare archive path.

```bash
npm run build
npm pack --pack-destination /absolute/temp
SDD_MCP_PACKAGE=file:/absolute/temp/sdd-mcp-server-6.2.0.tgz ./bootstrap.sh
# Independent cross-platform path, without the wrapper:
npx -y file:/absolute/temp/sdd-mcp-server-6.2.0.tgz setup-global
```

Test each path in isolation:

1. Use fresh, distinct temporary home, config, and project directories for each path.
2. Pass `HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, and the OMP profile and agent settings to the child process.
3. Control `omp` discovery on `PATH`. Then an unrelated installed host cannot select real user state.
4. Rerun both commands. Check the pinned entries, the rendered references, and the unchanged Claude settings.
5. Exercise conflicts and Skills failures.

Native npm 11.12.1 attempts to execute a bare `/absolute/package.tgz` (exit 126). The explicit `file:` syntax is the verified package-resolution path.

Earlier release acceptance exercised these host versions:

- Claude Code 2.1.181 (`claude mcp get`: user scope, connected).
- Codex 0.147.0 (`codex mcp get`: pinned stdio entry).
- OMP 18.3.0 (`/mcp test`: connected).

The Claude check verified MCP discovery only. The pinned Opus/Sonnet 5.5 skill defaults require Claude Code 2.1.284 or newer. The isolated Claude check specifically confirmed `<CLAUDE_CONFIG_DIR>/.claude.json`. File existence alone is not this host-discovery check. Revalidate native discovery and model routing when you release against different host versions.

Upstream references: [Claude MCP](https://code.claude.com/docs/en/mcp), [Claude Skills](https://code.claude.com/docs/en/skills), [Claude environment variables](https://code.claude.com/docs/en/env-vars), [Codex MCP](https://developers.openai.com/codex/mcp/), [Codex Skills](https://developers.openai.com/codex/skills), [Codex advanced configuration](https://developers.openai.com/codex/config-advanced/), [OMP MCP configuration](https://github.com/can1357/oh-my-pi/blob/main/docs/mcp-config.md), [OMP Skills](https://github.com/can1357/oh-my-pi/blob/main/docs/skills.md), and [OMP configuration discovery](https://github.com/can1357/oh-my-pi/blob/main/docs/config-usage.md).

## New project installation

The following project-scoped path is optional. Use it for team or repository guidance. You do not need it after personal setup.

Use this procedure when the repository does not contain guidance that an earlier sdd-mcp release generated:

1. Start in the project root.
2. In automation, choose the host target explicitly.
3. For the smallest guidance surface, keep the default lean profile. For additional target-native rules, contexts, and agents, select `full`. Runtime registration is mandatory in both profiles and in the `install-skills` alias.
4. Restart or reload the host. Accept project trust. Claude `ask`/`deny` or organization policy may still override the installed allow rule.
5. Invoke the native requirements Skill with a feature name and goal. The Skill initializes or resumes state. It submits artifacts, presents validation, and asks for approval internally.

Do not use `--refresh-generated` for a new project. A normal installation creates generated files, the runtime registration, and the `.sdd-mcp/install-manifest.json` ownership record.

**Source checkout exception:** Do not treat `node ./sdd-entry.js install` as personal setup. That command writes project runtime files in this checkout and hides `setup-global`. The pinned `npx` runtime also fails here with `sh: sdd-mcp-server: command not found`. It fails until `node_modules/.bin/sdd-mcp-server` runs `node ./sdd-entry.js`. Use the local entrypoint only when you intend to install project guidance into this checkout. In another project, run `npx` from the root of that project, as shown below.

### Choose a target

In an interactive terminal, a full install shows four choices:

```bash
npx sdd-mcp-server install --profile full
```

```text
Choose the primary LLM agent target:
  1) Codex
  2) Claude Code
  3) Oh My Pi
  4) Antigravity
Selection:
```

For automation, select exactly one target:

```bash
npx sdd-mcp-server install --target claude-code
npx sdd-mcp-server install --target codex
npx sdd-mcp-server install --target omp
npx sdd-mcp-server install --target antigravity
```

Without a target in non-interactive mode, the compatibility default remains `claude-code`. The installer prints a notice. Deprecated `--codex` means Codex only. `--all-tools` installs the native Claude Code, Codex, OMP, and Antigravity trees. Deprecated `--antigravity` adds only legacy `.agent/` symlinks to the Claude Code files. The installer rejects generic path overrides with `--all-tools`. One override cannot safely identify four roots.

## Profiles and components

Profiles depend on the target:

| Target | Lean (default) | Full |
|---|---|---|
| Claude Code | runtime, skills, steering, supported hook guidance | lean + rules, contexts, agents |
| Codex | runtime, skills, steering, supported lifecycle hooks | lean + rules, contexts, agents |
| OMP | runtime, skills, steering, agents | lean + rules, contexts |
| Antigravity | runtime, skills, steering | lean + rules, contexts, agents |

OMP and Antigravity have no executable Markdown hook integration. `--hooks` fails fast for both targets. The installer does not install guidance and call it a native hook.

Examples:

```bash
npx sdd-mcp-server install --target omp
npx sdd-mcp-server install --profile full --target omp
npx sdd-mcp-server install --target codex --skills --rules --agents
npx sdd-mcp-server install --list
```

`--all` selects every component that the chosen target supports. `install-skills` is an alias for the unified target-aware installer with `--skills`. It uses the same target resolution and the same recursive renderer.

## Configuring model routes

If the package defaults do not match the available models, pass a project YAML file on each install. For example:

```yaml
modelRoles:
  planner:
    claudeCode: { model: claude-opus-5-5, effort: high }
    codex: openai-codex/gpt-6-sol:high
    omp: xai-oauth/grok-4.7:xhigh
  reviewer:
    claudeCode: { effort: low }
  implementer: openai-codex/gpt-6-luna:max
```

```bash
npx sdd-mcp-server install --profile full --target claude-code --model-roles models.yaml
npx sdd-mcp-server install --profile full --target codex --model-roles models.yaml
npx sdd-mcp-server install --target omp --model-roles models.yaml
```

The path is relative to the project root. The installer reads the YAML. It does not copy or modify it.

| Item | Rule |
|---|---|
| Valid SDD keys | `planner`, `architect`, `reviewer`, `security-auditor`, `implementer`, `tdd-guide` |
| Scalar `provider/model:effort` | Sets **both Codex and OMP** agents, not Claude Code. Use a host mapping when providers differ. |
| `claudeCode` | A model name or a `{ model, effort }` mapping. Either field is optional. |
| Codex and OMP efforts | `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| Claude efforts | `low`, `medium`, `high`, `xhigh`, `max` |
| Unknown roles, duplicate keys, invalid selectors | Fail before the installer writes anything |
| Unspecified roles and hosts | Use the default route |
| `--all-tools` | Uses the same overrides for all targets, except Antigravity (see [Generated files](#generated-files)) |

The profile decides whether a target gets agents with these routes:

- **Claude Code lean** installs skills with native current-turn model and effort overrides. Full (or `--agents`) also installs matching subagents.
- **Codex lean** installs skills but **not** agent TOML. To install custom agents with model and reasoning effort, use full or `--agents`.
- **OMP lean** includes agents.

After you change overrides, reinstall with the file. The installer updates package-owned, unmodified generated files. It leaves user-modified files untouched and reports them as conflicts.

This option never configures generic host subagents or the interactive parent session. The OMP roles `default`, `smol`, `slow`, `plan`, `task`, and `advisor` belong to OMP host settings, not to this SDD role map.

## Generated files

| Component | Claude Code | Codex | OMP | Antigravity |
|---|---|---|---|---|
| Root guidance | `CLAUDE.md` | `AGENTS.md` | `.omp/AGENTS.md` | `.agents/AGENTS.md` |
| Skills | `.claude/skills/<name>/` | `.agents/skills/<name>/` | `.omp/skills/<name>/` | `.agents/skills/<name>/` |
| Agents | `.claude/agents/<role>.md` | `.codex/agents/<role>.toml` | `.omp/agents/<role>.md` | `.agents/agents/<role>.md` |
| Rules | `.claude/rules/` with native `paths` | `.codex/guidance/rules/` | `.omp/rules/` with `globs` and `alwaysApply: false` | `.agents/rules/` with `trigger: glob` |
| Context references | `.claude/contexts/` | `.codex/guidance/contexts/` | `.omp/contexts/` | `.agents/contexts/` |
| Steering | `.spec/steering/` | `.spec/steering/` | `.spec/steering/` | `.spec/steering/` |
| Runtime registration | `.mcp.json` plus `.claude/settings.json` allow | `.codex/config.toml` | `.omp/mcp.json` | `.agents/mcp_config.json` |

The installer merges only its `sdd-mcp` entry. It preserves unrelated config, comments, and Claude permission rules. The Codex entry, from `install` or `setup-global`, sets `tool_timeout_sec = 660`. Codex otherwise stops waiting for a tool result after 60 s, and a verified-evidence command can run for up to 600 s. The installer preserves a malformed config or a conflicting same-name server byte-for-byte. The installation is then incomplete.

The Antigravity entry sets `timeoutSeconds = 660` for the same reason, because Antigravity stops a tool call after 180 s by default. Antigravity creates `mcp_config.json` as an empty file. The installer treats that empty file as an empty object.

Codex and Antigravity both read `.agents/skills/`. The installer renders identical Skill files for both targets, so you can install both in one repository. An upgrade of one target also upgrades the shared files. The installer keeps a shared file while either target still owns it. Antigravity agents use `model: inherit`, because Antigravity agent files accept only `inherit`, `flash`, or `pro`. So `--model-roles` does not change Antigravity.

After reload and trust, use `/sdd-requirements <feature>` in Claude Code, `$sdd-requirements <feature>` in Codex, `/skill:sdd-requirements <feature>` in OMP, or `/sdd-requirements <feature>` in Antigravity. Continue with the native design, tasks, and implement Skills after each explicit human gate. End users do not call MCP tools or paste workflow JSON.

Manual skill syntax is `/skill:<name>` in OMP, `/<name>` in Claude Code and Antigravity, and `$<name>` in Codex. All SDD workflow skills are manual-only. Prose does not activate them implicitly. The only exception is `output-clarity-ladder`. The model applies it to explanation, summary, and teaching replies.

### Published-host smoke

This smoke requires `npx` to resolve `sdd-mcp-server@6.2.0`. The package must be published or otherwise resolvable. Repository CI cannot substitute a real host trust prompt. Follow these steps:

1. In a clean temporary repository, run `npx sdd-mcp-server@6.2.0 install --profile lean --target <claude-code|codex|omp|antigravity>`.
2. Reload the selected host. Accept project trust once.
3. Invoke only the host-native requirements Skill shown above.
4. Approve the artifact explicitly.
5. Restart the host. Then invoke only its design Skill.
6. Verify that `.spec/specs/<feature>/spec.json` retains the requirements revision, hash, and approval.
7. Verify that `requirements.md` contains the content that the Skill produced.
8. Verify that `context/handoff.md` is repairable without any user-facing raw MCP instruction.

## Managed ownership and reruns

The installer stores a merge-safe ownership manifest at `.sdd-mcp/install-manifest.json`. It updates only the chosen target record:

- Missing output: the installer installs it and records its SHA-256.
- Unchanged managed output: the installer upgrades it automatically.
- User-modified managed output: the installer preserves it and reports a conflict.
- Unknown legacy output: the installer preserves it unless it exactly matches a recognized generated asset.
- Obsolete unchanged managed output: the installer backs it up, then removes it.
- Mutable `.spec/steering/` content: the installer records provenance. It never auto-replaces or tombstones this content.

The installer adds `.sdd-mcp/` and the target-generated trees to its managed `.gitignore` block. It does not rewrite unrelated entries.

## Upgrade from sdd-mcp 3.x or 4.x

Use this procedure when the repository contains generated guidance from an earlier release. The governed runtime normalizes existing `.spec/specs/` workflow documents when needed.

### Map the existing installation to a current target

| Existing target | Current target | Guidance |
|---|---|---|
| Claude Code (`.claude/`, `CLAUDE.md`) | `claude-code` | Refresh the Claude-native generated set and register its project runtime. |
| Codex (`.agents/`, `.codex/`, `AGENTS.md`) | `codex` | Refresh the Codex-native generated set and register its project runtime. |
| Native OMP (`.omp/`) | `omp` | Refresh the OMP-native generated set and register its project runtime. |
| OMP previously using Codex files | `omp` | Install native `.omp/` files; preserved Codex TOML agents are not executable by OMP. |

Do not select a target only because its files already exist. Select the host that will execute the workflow after the upgrade.

### Run one reversible migration

1. Commit or otherwise preserve the current repository state.
2. Run one refresh for the selected target and desired profile:

```bash
# Replace <target> with claude-code, codex, omp, or antigravity
npx sdd-mcp-server@6.2.0 install \
  --profile full \
  --target <target> \
  --refresh-generated
```

3. Inspect the installer report. The installer upgrades unchanged generated files. It preserves and reports modified or unknown files. It backs up selected replaced files under:

```text
.sdd-mcp/backups/<timestamp>/<target>/...
```

4. Review conflicts before you manually remove any old target directory.
5. Restart or reload the host. Confirm that it discovers the selected native root guidance and skills.

The refresh rebuilds only the selected package-owned set. It removes recognized legacy tombstones after backup. It does not replace project source, `.spec/specs/`, user steering, unknown custom files, or modified generated files.

### Behavior changes since 4.x

- The four Formal SDD phase Skills are the complete public workflow. The backend lifecycle is hidden.
- Requirements owns feature initialization and cross-session resume.
- Approvals and optional test review are explicit human decisions inside Skill flows.
- The runtime persists and resumes the RED, GREEN, block, and final evidence of implementation.
- Runtime registration is mandatory for every install profile.
- Since 6.0.0, the server runs each test command itself. See [Changes by version](#changes-by-version).

## Later updates

Use this procedure when the repository or your user profile already has sdd-mcp 5.x or 6.x.

1. **Project:** rerun the installer from the project root for each installed target. Use the same profile. Omit `--refresh-generated`:

   ```bash
   npx sdd-mcp-server@6.2.0 install --profile full --target <target>
   ```

   If you use custom role models, pass `--model-roles models.yaml` again. Otherwise the defaults apply.
2. **Personal setup, if you use it:** rerun it separately. It does not migrate project entries:

   ```bash
   npx -y sdd-mcp-server@6.2.0 setup-global --target <target>
   ```

3. Review the reported conflicts. The ownership manifest upgrades unchanged package files and preserves modified files.
4. Reload or restart the host. Accept host trust if it asks.

No update from 5.0.0 to 6.2.0 needs a specification migration. The spec stays on schema version 5.

### Changes by version

Read each row above your current version, up to the version that you install.

| Update to | What changes | What you do |
|---|---|---|
| 5.0.1 | The runtime accepts a numbered list on the lines after `**Acceptance Criteria:**`. | Resubmit rejected requirements through the requirements Skill. You do not need to rewrite them. |
| 5.1.0 | Custom role models and one-time personal setup are available. | Optional: pass `--model-roles`, or run `setup-global`. |
| 5.1.1 | Documentation and package version only. | Nothing more. |
| 5.2.0 | Claude Code Skills use pinned 5.5 models. | Use Claude Code 2.1.284 or newer. On older hosts, override the role model. |
| 5.3.0 | Skills ask once per session for the execution mode and print an execution report. Codex planning Skills run inline. Root guidance adds the commit and PR attribution rule. | Nothing more. |
| 5.4.0 | The `output-clarity-ladder` Skill is new. The model applies it to explanations without a command. | Nothing more. |
| 5.5.0 | JEV advisory checks are available. They are off by default. | Optional: see [Optional JEV advisory](WORKFLOW.md#optional-jev-advisory). |
| **6.0.0** | **Breaking default:** the server runs each RED, GREEN, and completion command and records the exit code. | Read [Update to 6.0.0 or later](#update-to-600-or-later). |
| 6.1.0 | GREEN must rerun the RED command on a changed tree. The server rejects inline code such as `node -e` as evidence. The installer removes unmodified copies of the `validate-sdd-workflow` and `check-test-coverage` hooks. | Put evidence code in a test file. Optional: set `evidence.verifyCommand` to fix the completion command. |
| 6.2.0 | Antigravity is a native target. `setup-global` without `--target` and `--all-tools` now include it. [Delegated reviewer approval](WORKFLOW.md#delegated-reviewer-approval) is available and off by default. | If you do not want Antigravity files, pass `--target`. Replace the deprecated `--antigravity` with `--target antigravity`. |

### Update to 6.0.0 or later

In the default `verified` mode, the server rejects evidence that an agent only reports. Check three things before you continue open work:

1. **Test program:** the server runs only programs on its allowlist, such as `npm`, `pytest`, `go`, and `cargo`. For another program, set `evidence.allowedCommands` in `.spec/sdd-config.json`. Your list replaces the default list, so include every program that you need.
2. **Secrets in tests:** the test process does not receive variables with names such as `*_TOKEN` or `*_SECRET`. List the ones that your tests need in `evidence.passEnv`.
3. **Codex timeout:** rerun the project installer or personal setup. The new Codex entry waits 660 s for a tool result. Without it, Codex stops waiting after 60 s.

Existing `spec.json` files stay readable. To keep the 5.5.0 behavior, set `SDD_EVIDENCE_MODE=self-reported` in the environment of the server. See [Verified execution evidence](WORKFLOW.md#verified-execution-evidence) for all settings.

## Model routing and availability

- Claude Code uses native model **and effort** overrides for the invoked skill turn and the installed project subagents. Defaults: `claude-opus-5-5`/high for high-level roles, and `claude-sonnet-5-5`/medium for implementation/TDD.
- Codex generated custom agents carry model and `model_reasoning_effort`. Defaults: `gpt-6-sol`/xhigh for advisors, and `gpt-6-luna`/medium for implementation/TDD. Review and security skills may use one child after the user chooses it once per session. This option does not switch inline parent turns.
- OMP installs `.omp/extensions/sdd-skill-routing.js` alongside skills. On `/skill:<name>`, the extension applies the configured model and `thinkingLevel` of the role to the parent for that turn. Defaults: `openai-codex/gpt-6-sol`/xhigh or `openai-codex/gpt-6-luna`/medium. Then it restores the previous route. If the model is unavailable, the invocation aborts. OMP does not silently use a different model. After installation, enable project extensions and restart OMP. Generated `.omp/agents` keep explicit opt-in advisor routes.

The installer emits selectors. It does not grant access. It does not verify host, model, or effort support. Availability depends on the configured provider and account. The OMP install reports model availability as “not verified”. It offers an optional `omp models find <provider/model>` diagnostic. See [MODEL-ROUTING.md](MODEL-ROUTING.md).

## Package context reporter

The reporter is an offline package command, not an MCP tool:

```bash
npx sdd-mcp-server context-report
npx sdd-mcp-server context-report --before ./before --after ./after
npx sdd-mcp-server context-report --json
```

The reporter counts exact UTF-8 bytes for generated target trees. It aggregates only usage fields from explicitly supplied OMP session roots. `estimatedTokens` means deterministic `ceil(characters / 4)`. It is not an actual provider tokenizer result. Provider-reported input, output, cache, reasoning-normalization, and cost remain separate from static installed bytes.

Measured fresh-install static reductions from the v3.5.1 baseline are Codex **74.37%**, OMP **83.21%**, and Claude Code **95.64%**.

## Custom paths and safety

Single-target installs may override component paths. The installer validates destinations beneath the chosen project roots. It rejects escaping symlinks and out-of-root paths. When each target needs a custom root, run separate explicit target installs.

## Troubleshooting

- In automation, pass `--target claude-code`, `--target codex`, `--target omp`, or `--target antigravity` explicitly.
- If the installer reports a managed file as modified, inspect the conflict. Normal reruns intentionally preserve it.
- Use `--refresh-generated` only for selected generated assets. If needed, recover the prior bytes from `.sdd-mcp/backups/`.
- OMP does not discover Codex TOML agents. Install native `.omp/agents/*.md` instead.
- OMP and Antigravity `--hooks` requests fail by design until a native executable hook integration exists. `--all` skips hooks for both targets.
