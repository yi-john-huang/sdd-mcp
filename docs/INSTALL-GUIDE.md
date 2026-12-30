# SDD-MCP Installation Guide

sdd-mcp installs once per local user or profile. `setup-global` installs the runtime, Skills, and agents for each host. `clean-repo` removes the files that older per-repository installs left behind.

Neither command invokes a model, inspects authentication, or grants host or project trust.

```mermaid
flowchart TD
    A[Install or upgrade SDD-MCP] --> G[setup-global]
    G --> B{Does a repository hold files<br/>from a 3.x to 6.x install?}
    B -->|No| R[Reload the host and accept trust]
    B -->|Yes| C[clean-repo: dry run]
    C --> D[Review the report]
    D --> E[clean-repo --apply]
    E --> R
```

## Set up

You need Node.js 18 or newer and npm. Run setup from any directory:

```bash
npx -y sdd-mcp-server@latest setup-global
npx -y sdd-mcp-server@latest setup-global --target claude-code
npx -y sdd-mcp-server@latest setup-global --target codex
npx -y sdd-mcp-server@latest setup-global --target omp
npx -y sdd-mcp-server@latest setup-global --target antigravity
```

| Option | Meaning |
|---|---|
| `--target <host>` | Set up one host: `claude-code`, `codex`, `omp`, or `antigravity`. Without it, setup processes all four in that order. |
| `--model-roles <file>` | Use this YAML file for role models, efforts, T3 Code / Orca routes, and `approvalConsensus`. See [Configure model routes](#configure-model-routes). |
| `--check-model-roles` | Validate the effective model roles file without spawning host tools or touching any host files. |

Then do these steps:

1. Reload or restart the host.
2. Accept its normal trust and tool permission prompts.
3. Invoke the native requirements Skill in your project: `/sdd-requirements <feature>` in Claude Code and Antigravity, `$sdd-requirements <feature>` in Codex, or `/skill:sdd-requirements <feature>` in OMP.

The wrapper `./bootstrap.sh` in a source checkout does the same. It runs `npx -y "${SDD_MCP_PACKAGE:-sdd-mcp-server@latest}" setup-global "$@"`, and keeps the arguments and the exit status. Only the wrapper needs POSIX `sh`. Neither path needs `sudo` or `npm install -g`.

## What setup installs

Setup installs four things for each host:

- One pinned runtime entry, `npx -y sdd-mcp-server@<version>`, with the exact version of the package that ran setup.
- 12 Skills with their references. Eleven workflow Skills are manual-only. `output-clarity-ladder` is the only Skill that the model may invoke.
- 5 agents: `planner`, `architect`, `reviewer`, `security-auditor`, and `implementer`.
- For OMP only: the extension `sdd-skill-routing.js`, which selects the model for each invoked Skill.

Setup does **not** create or change these:

- `CLAUDE.md`, `AGENTS.md`, rules, contexts, hooks, steering, or `.gitignore`.
- Any file in a repository.
- Any Claude permission setting. Your user, project, and managed policy continues to apply. To stop the tool prompts, add `mcp__sdd-mcp__*` to `permissions.allow` in your own Claude Code settings.

### Paths

`H` is the user home. `P` is a nonempty `CLAUDE_CONFIG_DIR`. `C` is a nonempty `CODEX_HOME`, otherwise `H/.codex`. `A` is the OMP agent directory, by default `H/.omp/agent`.

| Host | Runtime configuration | Skills | Agents |
|---|---|---|---|
| Claude Code | `H/.claude.json` | `H/.claude/skills/<name>/` | `H/.claude/agents/<role>.md` |
| Claude Code with `CLAUDE_CONFIG_DIR` | `P/.claude.json` | `P/skills/<name>/` | `P/agents/<role>.md` |
| Codex | `C/config.toml` | `H/.agents/skills/<name>/` | `C/agents/<role>.toml` |
| OMP | `A/mcp.json` | `A/skills/<name>/` and `A/extensions/sdd-skill-routing.js` | `A/agents/<role>.md` |
| Antigravity | `H/.gemini/config/mcp_config.json` | `H/.gemini/config/skills/<name>/` | `H/.gemini/config/agents/<role>.md` |

`CODEX_HOME` does not move the Codex Skills. A `CLAUDE_CONFIG_DIR` equal to `H/.claude` still selects the override row.

Setup keeps its ownership records next to these files, in three separate stores:

| Store | Claude Code | Codex | OMP | Antigravity |
|---|---|---|---|---|
| `.sdd-mcp/global-runtime` | `H/.claude` or `P` | `C` | `A` | `H/.gemini/config` |
| `.sdd-mcp/global-skills` | `H/.claude` or `P` | `H/.agents` | `A` | `H/.gemini/config` |
| `.sdd-mcp/global-agents` | `H/.claude` or `P` | `C` | `A` | `H/.gemini/config` |

Each store holds `install-manifest.json`, the transient `install.lock`, and any `backups/<timestamp>/<target>/`.

Directory overrides must be absolute after setup expands `~` or `~/`. Relative paths, control characters, escaping destinations, and symlinks inside a managed path fail.

### Host-specific entries

- The Codex entry sets `tool_timeout_sec = 660`. Codex otherwise stops waiting for a tool result after 60 s, and a verified-evidence command can run for up to 600 s.
- The Antigravity entry sets `timeoutSeconds = 660`, because Antigravity stops a tool call after 180 s by default. Antigravity creates `mcp_config.json` as an empty file. Setup treats that file as an empty object.
- Setup changes only its `sdd-mcp` entry. It keeps other servers, comments, and settings.

### OMP discovery and profiles

Setup calls `omp config path` once, without a shell. A single absolute output line selects `A`. When discovery is missing or unusable, setup prints a notice and applies these rules:

1. A defined `OMP_PROFILE` wins over `PI_PROFILE`, even when it is empty. An empty value, whitespace, or `default` selects the default profile.
2. The default profile uses a nonempty `PI_CODING_AGENT_DIR`. Otherwise it uses `H/<config-dir>/agent`.
3. A named profile uses `H/<config-dir>/profiles/<profile>/agent` and ignores `PI_CODING_AGENT_DIR`. Run setup once per named profile.
4. `<config-dir>` is a nonempty `PI_CONFIG_DIR` or `.omp`, relative to home. Setup rejects absolute or escaping values and unsafe profile names.

If discovery returns an unsafe path, setup fails. It does not guess another path.

## Check the connection

Run the check from a directory that is not the `sdd-mcp-server` source checkout:

```text
claude mcp get sdd-mcp
codex mcp get sdd-mcp
agy mcp list   # shows the entry; it does not connect
# In OMP:
/mcp test sdd-mcp
```

Setup can succeed and the host can still fail to connect. Two checks explain this:

**1. An old project entry wins.** An `sdd-mcp` entry in `.mcp.json`, `.codex/config.toml`, `.omp/mcp.json`, or `.agents/mcp_config.json` hides the user-level entry. Run [`clean-repo`](#upgrade-from-3x-to-6x) in that repository.

**2. The host runs inside the source checkout.** npm resolves `sdd-mcp-server` to the local tree and exits with `sh: sdd-mcp-server: command not found` (`CONNECTION_CLOSED` in Claude). `npm install` does not link the bin of the package itself. Build the checkout, add this shim, then reload the host:

```bash
npm install && npm run build
mkdir -p node_modules/.bin
printf '%s\n' '#!/bin/sh' 'cd "$(dirname "$0")/../.." && exec node ./sdd-entry.js "$@"' > node_modules/.bin/sdd-mcp-server
chmod +x node_modules/.bin/sdd-mcp-server
```

Other project directories do not need the shim.

A user server named `sdd` with the command `sdd-mcp-server` is a different, broken entry. Remove it with `claude mcp remove sdd -s user`.

Runtime precedence is not Skill precedence. Each host applies its own rules when two Skills share a name, so inspect the source of the Skill.

Workflow state stays in the project. A nonempty `CLAUDE_PROJECT_DIR` selects the project. Otherwise the runtime uses its working directory.

## Configure model routes

Setup selects the role models in this order:

1. The file that you pass with `--model-roles <file>`. `~` expands to home, and a relative path resolves from the current directory.
2. `~/.config/sdd-mcp/model-roles.yaml`, when it exists.
3. The package defaults. See [Role routing](MODEL-ROUTING.md#role-routing).

Setup reads one file. It does not merge the first two. Save your overrides in the default file so that every later setup uses them.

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

| Item | Rule |
|---|---|
| Valid roles | `planner`, `architect`, `reviewer`, `security-auditor`, `implementer` |
| Scalar `provider/model:effort` | Sets **both Codex and OMP**, not Claude Code. Use a host mapping when providers differ. |
| `claudeCode` | A model name or a `{ model, effort }` mapping. Either field is optional. |
| Codex and OMP efforts | `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| Claude efforts | `low`, `medium`, `high`, `xhigh`, `max` |
| Unknown roles, duplicate keys, invalid selectors | Setup fails before it touches any host |
| Roles and hosts that you omit | Use the package default |
| Antigravity | Native agents keep `model: inherit`. T3 Code / Orca routes and `approvalConsensus` render conditional notes on every host, including Antigravity. |

Run `/sdd-model-setup` (`$sdd-model-setup` in Codex, `/skill:sdd-model-setup` in OMP) for guided configuration of official harnesses, T3 Code / Orca cross-provider routes, and the toggleable `approvalConsensus` feature, validated with `setup-global --check-model-roles` before replacing your live file. See [Model Routing](MODEL-ROUTING.md) for the full `t3Code`, `orca`, and `approvalConsensus` schema and runtime precedence.

The overrides reach the Claude Code Skills and agents, the Codex agents, and the OMP agents and routing extension. They never change generic host subagents or the interactive parent session. OMP host roles such as `default`, `smol`, and `task` belong to OMP settings.

Setup does not check host, model, or effort support. The pinned Claude defaults need Claude Code 2.1.284 or newer. For OMP, `omp models find <model>` is an optional check.

## Rerun and upgrade

Run setup again to upgrade. Add `--target` or `--model-roles` as before. For each file, setup does one of these actions:

| File state | Action |
|---|---|
| Missing | Install it and record its SHA-256 |
| Owned and unchanged | Upgrade it |
| Changed by you, or not written by setup | Keep it and report a conflict |
| Owned, unchanged, and no longer shipped | Back it up, then remove it |

The report has three groups:

| Report group | Content | Exit status |
|---|---|---|
| **Installed / unchanged** | Files that setup wrote or left as they were | 0 when the other groups are empty |
| **Preserved conflicts** | Content that setup kept | 1 |
| **Failures** | Malformed configuration, unsafe paths, and I/O or state errors | 1 |

Setup continues with the next host after a conflict or failure. A Skills failure does not remove a runtime entry that setup already committed. Fix the reported path and run setup again.

## Upgrade from 3.x to 6.x

Before version 7, `install` wrote Skills, rules, contexts, agents, hooks, root guidance, and a runtime entry into each repository. Version 7 does not use those files. They can hide the user-level runtime and Skills, so remove them.

### Steps

1. Commit or otherwise save the current repository state.
2. **If your model roles file has a `tdd-guide` entry, delete that entry.** Version 7 has five roles. A file with `tdd-guide` makes `setup-global` fail with a usage error before it touches any host.
3. Install the user-level setup. Save custom role models in `~/.config/sdd-mcp/model-roles.yaml`, or pass the file:

   ```bash
   npx -y sdd-mcp-server@latest setup-global
   npx -y sdd-mcp-server@latest setup-global --model-roles ./models.yaml
   ```

4. In each old repository, run the preview. It changes nothing:

   ```bash
   npx -y sdd-mcp-server@latest clean-repo
   ```

5. Review the report. Then make the changes:

   ```bash
   npx -y sdd-mcp-server@latest clean-repo --apply
   ```

6. Reload the host.

In a shared repository, each teammate needs step 3, because the repository no longer carries the Skills.

### What `clean-repo` does

| Option | Meaning |
|---|---|
| `--dry-run` | Show the planned changes only. This is the default. |
| `--apply` | Make the changes. |
| `--project <dir>` | Repository to clean. The default is the current directory. |

| Item | Action |
|---|---|
| A file that the install manifest records, unchanged | Delete |
| A file that the install manifest records, changed by you | Keep, and report as `user-modified` |
| The `sdd-mcp` entry in `.mcp.json`, `.codex/config.toml`, `.omp/mcp.json`, and `.agents/mcp_config.json` | Remove when SDD wrote it and nobody changed it. Other servers stay. |
| `mcp__sdd-mcp__*` in `.claude/settings.json` | Remove. Your other rules stay. |
| The sdd-mcp block in `.gitignore` | Remove the install directories. The JEV review entries and your lines stay. |
| The old `.agent/workflows` and `.agent/rules` symlinks | Remove when they point to a managed directory. Other files in `.agent/` stay. |
| Directories that become empty | Remove |
| `.sdd-mcp/install-manifest.json` | Delete when nothing is left to resolve. Otherwise keep only the records of the preserved files. |
| `.sdd-mcp/backups/` | Keep, and report |
| `.spec/` | **Never touched**: specs, steering, `sdd-config.json`, `corrections.md`, and reviews stay byte for byte |

- A second `--apply` changes nothing more.
- `clean-repo` refuses your home directory and any directory that holds user-level setup files.
- The exit status is 0 on success, also when it preserves files. It is 1 after a failure or a usage error.

After the cleanup, review the preserved files. A changed `CLAUDE.md` or `AGENTS.md` can still point to rules or Skills that are gone.

### Repositories from 3.x

The install manifest arrived in 4.0.0. A repository that only a 3.x release wrote has no manifest, so `clean-repo` cannot prove who wrote its Skills, rules, and agents. It cleans the runtime entries, the permission, the `.gitignore` block, and the old symlinks. It does not list or delete the other files. Delete those by hand, for example `.claude/skills/sdd-*`.

A repository that still uses a `.kiro/` directory needs a rename to `.spec/`. Version 7 reads only `.spec/`.

### Removed commands

`install`, `install-skills`, `migrate-kiro`, and `migrate-steering` exit with status 1 and print these migration steps. `--profile`, `--all-tools`, `--refresh-generated`, and the component flags no longer exist.

| Retired | Use instead |
|---|---|
| `sdd-test-gen` Skill | `simple-task` with a test-only request |
| `sdd-steering-custom` Skill and tool | `sdd-steering` |
| `tdd-guide` agent and role | `implementer` |

When an earlier `setup-global` installed a retired Skill, the next setup backs up and removes the unchanged copy.

### Behavior changes by version

Read each row below your current version.

| Update to | What changes | What you do |
|---|---|---|
| 5.x | The four phase Skills are the complete public workflow. Approvals are explicit decisions inside the Skills. | Use the Skills, not the MCP tools. |
| **6.0.0** | **Breaking default:** the server runs each RED, GREEN, and completion command and records the exit code. | See the list below. |
| 6.1.0 | GREEN must rerun the RED command on a changed tree. The server rejects inline code such as `node -e` as evidence. | Put evidence code in a test file. Optional: set `evidence.verifyCommand`. |
| 6.2.0 | Antigravity is a host target. [Delegated reviewer approval](WORKFLOW.md#delegated-reviewer-approval) is available and off by default. | If you do not want Antigravity files, pass `--target`. |
| **7.0.0** | **Breaking:** setup is user-level only. Several commands, tools, Skills, and one role are gone. See the [changelog](../CHANGELOG.md). | Follow the steps above. |
| 7.2.0 | A feature that you start with this version is gated: it has review rounds by another model, an e2e case or a reason for each acceptance criterion, a regression gate, and a code review gate. An earlier feature keeps its rules. See [Review rounds and gates](WORKFLOW.md#review-rounds-and-gates). | Run `setup-global` again and reload the host. Optional: name the reviewer models with `/sdd-model-setup`. |
| 7.3.0 | Each new review cycle has a time limit for each reviewer, and its later reviews check the fixes only. A late finding with weak evidence goes to a follow-up list. With a new tasks approval, a task that owns an e2e case needs a passing e2e run or your decision to defer the case. An open review cycle and an earlier tasks approval keep their rules. See [Review rounds and gates](WORKFLOW.md#review-rounds-and-gates). | Run `setup-global` again and reload the host. Optional: then name a [fallback reviewer](MODEL-ROUTING.md#fallback-reviewer-and-time-limits). |

For an update from a version before 6.0.0, check three settings before you continue open work:

1. **Test program:** the server runs only programs on its allowlist, such as `npm`, `pytest`, `go`, and `cargo`. For another program, set `evidence.allowedCommands` in `.spec/sdd-config.json`. Your list replaces the default list.
2. **Secrets in tests:** the test process does not receive variables with names such as `*_TOKEN` or `*_SECRET`. List the ones that your tests need in `evidence.passEnv`.
3. **Old behavior:** to accept caller evidence as in 5.5.0, set `SDD_EVIDENCE_MODE=self-reported` in the environment of the server.

Existing `spec.json` files stay readable. The spec stays on schema version 5. See [Verified execution evidence](WORKFLOW.md#verified-execution-evidence).

## Test a local package

Use an absolute npm **file spec**. Native npm 11.12.1 tries to execute a bare archive path (exit 126).

```bash
npm run build
npm pack --pack-destination /absolute/temp
SDD_MCP_PACKAGE=file:/absolute/temp/sdd-mcp-server-7.3.0.tgz ./bootstrap.sh
# Without the wrapper:
npx -y file:/absolute/temp/sdd-mcp-server-7.3.0.tgz setup-global
```

Isolate the test from your real user state:

1. Use fresh temporary home, config, and project directories.
2. Pass `HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, and the OMP profile and agent settings to the child process.
3. Put a controlled `omp` program first on `PATH`.
4. Run setup twice. The second run must install nothing and exit 0.
5. Test the conflict paths and `clean-repo` on a copy of a repository.

File existence does not prove that a host discovers the files. Check the native commands in [Check the connection](#check-the-connection) for each host version that you support.

Upstream references: [Claude MCP](https://code.claude.com/docs/en/mcp), [Claude Skills](https://code.claude.com/docs/en/skills), [Claude environment variables](https://code.claude.com/docs/en/env-vars), [Codex MCP](https://developers.openai.com/codex/mcp/), [Codex Skills](https://developers.openai.com/codex/skills), [Codex advanced configuration](https://developers.openai.com/codex/config-advanced/), [OMP MCP configuration](https://github.com/can1357/oh-my-pi/blob/main/docs/mcp-config.md), [OMP Skills](https://github.com/can1357/oh-my-pi/blob/main/docs/skills.md), and [OMP configuration discovery](https://github.com/can1357/oh-my-pi/blob/main/docs/config-usage.md).

## Package context reporter

The reporter is an offline package command, not an MCP tool:

```bash
npx sdd-mcp-server context-report
npx sdd-mcp-server context-report --before ./before --after ./after
npx sdd-mcp-server context-report --json
```

It installs each measured host (Codex, Claude Code, and OMP) into a temporary home and counts exact UTF-8 bytes. It reads usage only from the OMP session roots that you pass. `estimatedTokens` means `ceil(characters / 4)`, not a provider tokenizer result.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `Invalid model roles file: ... tdd-guide` | Delete the `tdd-guide` entry. See [Steps](#steps). |
| Setup reports a preserved conflict | Compare your file with the package version. Delete or rename it to accept the package version, then run setup again. |
| A Skill or agent is missing in the host | Run setup again, then reload the host. |
| The host uses an old Skill | A project copy may win. Run `clean-repo` in that repository. |
| `clean-repo` says that the lock is held | Wait for the other sdd-mcp process. If none runs, delete `.sdd-mcp/install.lock`. |
| OMP does not switch the model | Enable OMP extensions and restart OMP. `--no-extensions` disables the routing. |
