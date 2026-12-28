# MCP SDD Server Deployment Guide

This document explains how to run sdd-mcp for a user, from source, and in a container.

The server speaks MCP over **stdio**. The host starts one process per session and closes it at the end. The server opens no network port, has no HTTP endpoint, and needs no database. The only state is the `.spec/` directory of the project.

## Set up the hosts

Most users need only this step. It installs the runtime entry, 12 Skills, and 5 agents for Claude Code, Codex, OMP, and Antigravity CLI:

```bash
npx -y sdd-mcp-server@latest setup-global

# Optional: one host, custom role models, or check-only validation
npx -y sdd-mcp-server@latest setup-global --target codex --model-roles ./models.yaml
npx -y sdd-mcp-server@latest setup-global --check-model-roles
```

- Setup writes only user-level files. No repository needs its own install.
- Without `--model-roles`, setup reads `~/.config/sdd-mcp/model-roles.yaml` when that file exists. Use `/sdd-model-setup` for guided setup of official harnesses, T3 Code / Orca cross-provider routes, and toggleable `approvalConsensus`.
- `--check-model-roles` validates the effective YAML without spawning host tools or touching any host files.
- Reload the host, then accept its trust prompt.
- For a repository with files from a 3.x to 6.x install, run `npx -y sdd-mcp-server@latest clean-repo`, review the report, then add `--apply`.

See the [installation guide](docs/INSTALL-GUIDE.md).

## Run from source

```bash
git clone https://github.com/yi-john-huang/sdd-mcp.git
cd sdd-mcp
npm install
npm run build
npm start
```

`npm start` runs `node dist/index.js` and waits for MCP messages on stdin. It exits when stdin closes.

To let a host use a source build, register `node /absolute/path/sdd-mcp/mcp-server.js` as the command.

## Requirements

- Node.js 18 or newer.
- Git 2.30 or newer for the optional JEV `baseRef`. Git is also needed to bind evidence to the working tree. Without a git repository, the server skips those checks.
- The test programs of your project, because the server runs the test commands itself.

The package has 11 runtime dependencies: `@modelcontextprotocol/sdk`, `ajv`, `ajv-formats`, `inversify`, `jsonc-parser`, `reflect-metadata`, `smol-toml`, `uuid`, `write-file-atomic`, `yaml`, and `zod`.

## Environment configuration

Every variable is optional.

| Variable | Description | Default | Example |
|----------|-------------|---------|---------|
| `CLAUDE_PROJECT_DIR` | Project root that holds `.spec/`. An empty value counts as unset | The working directory | `/home/me/project` |
| `SDD_JEV_ENABLED` | Enables the optional JEV advisory (`1`, `true`, `yes`, or `on`). Any other value disables it. Wins over `.spec/sdd-config.json` `{"jev":{"enabled":true}}` | unset (off) | `true` |
| `SDD_JEV_API_KEY` | JEV API key. Read only from this variable | - | - |
| `SDD_JEV_ALLOW_CODE` | Lets JEV send bounded code excerpts (same values as `SDD_JEV_ENABLED`) | unset (off) | `true` |
| `SDD_JEV_TIMEOUT_MS` | JEV request timeout (ms), limited to 1000–15000 | `5000` | `8000` |
| `SDD_EVIDENCE_MODE` | `verified`: the server runs each task's test command from `run.argv` and records the observed exit code. `self-reported`: the 5.5.0 evidence object is accepted. Wins over `.spec/sdd-config.json` `{"evidence":{"mode":...}}`. Any other value means `verified` plus a warning | `verified` | `self-reported` |
| `SDD_EVIDENCE_TIMEOUT_MS` | Timeout for one evidence command (ms), limited to 5000–600000. Wins over `.spec/sdd-config.json` `{"evidence":{"timeoutMs":...}}`. The host must wait at least this long for a tool result; the Codex registration sets `tool_timeout_sec = 660` | `120000` | `300000` |

See [Optional JEV advisory](docs/WORKFLOW.md#optional-jev-advisory) and [Verified execution evidence](docs/WORKFLOW.md#verified-execution-evidence).

`.spec/sdd-config.json` may also hold these settings:

| Setting | Meaning |
|---|---|
| `evidence.allowedCommands` | The programs the server may run. The default list is `node`, `npm`, `npx`, `pnpm`, `yarn`, `bun`, `jest`, `vitest`, `tsc`, `pytest`, `python`, `python3`, `go`, `cargo`, `make`, `mvn`, `gradle`, `dotnet`. |
| `evidence.passEnv` | Variable names that reach the test process although they look like secrets. |
| `evidence.verifyCommand` | A fixed argv the server runs at COMPLETE in verified mode, so COMPLETE may omit `run`. |

A list with an invalid entry is ignored as a whole, and the default applies.

`setup-global` and `clean-repo` also read `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, and the OMP variables. See [Paths](docs/INSTALL-GUIDE.md#paths).

## Docker

The `Dockerfile` builds the server in `node:18-alpine` and copies `dist/` and the production dependencies into `gcr.io/distroless/nodejs18-debian11:nonroot` with `USER 65532:65532`. The image has no shell, no package manager, and no exposed port. It needs no data, template, or extension mount.

```bash
docker build --target production -t sdd-mcp-server .
```

Register this command in your host. It mounts one project and keeps stdin open with `-i`:

```bash
docker run -i --rm \
  --read-only --cap-drop ALL --security-opt no-new-privileges \
  --user "$(id -u):$(id -g)" \
  -v "$PWD:/project" -e CLAUDE_PROJECT_DIR=/project \
  sdd-mcp-server
```

- **Test commands:** the image has no `npm`, `git`, or test runner. So the server cannot run most evidence commands or bind evidence to the working tree. Use the `npx` runtime for normal work. In the container, set `SDD_EVIDENCE_MODE=self-reported` only if you accept evidence that nobody checks.
- **Setup commands:** the image holds only the server. Run `setup-global` and `clean-repo` with `npx`.
- **Detached mode:** the server exits when stdin closes. Always run it attached with `-i` (or `stdin_open: true` in Compose).

`docker-compose.yml` configures the same hardening settings with `stdin_open: true`, `restart: "no"`, and `user: "${UID:-65532}:${GID:-65532}"`. To start the server from it, pass your host UID and GID in an attached run:

```bash
env UID="$(id -u)" GID="$(id -g)" docker compose run --rm -T \
  -v "$PWD:/project" -e CLAUDE_PROJECT_DIR=/project \
  sdd-mcp-server
```

## Verify a deployment

Send two MCP messages and read the tool list:

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"check","version":"1.0.0"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  | node mcp-server.js
```

The server prints two JSON lines and exits with status 0. The second line lists 11 tools, or 12 when JEV is enabled.

## Continuous integration
CI runs these steps on Linux and macOS, in this order:

```bash
npm ci
npm run build
npm run typecheck   # strict TypeScript; any error fails the build
npm run lint        # lint ratchet against scripts/lint-baseline.json
npm test
```

The lint ratchet fails on any ESLint error, and on any warning count per file and rule that is above `scripts/lint-baseline.json`. After you fix warnings, run `npm run lint:baseline` to lower the recorded counts and commit the baseline. The command never raises a count. A missing or malformed baseline exits 2; `node scripts/lint-ratchet.mjs --init` writes a new one.

## Update

1. Run `npx -y sdd-mcp-server@latest setup-global` again. It upgrades unchanged files and reports the files that you changed.
2. Reload the host.
3. Rebuild the image if you use Docker.

Specs need no migration. Back up `.spec/` with the repository.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| The host cannot connect | See [Check the connection](docs/INSTALL-GUIDE.md#check-the-connection). |
| The process exits at once | Its stdin is closed. Start it from an MCP host, or use `docker run -i`. |
| `EvidenceCommandNotAllowed` | Add the program to `evidence.allowedCommands`. |
| `EvidenceRunTimedOut` | Narrow the test selection or raise `SDD_EVIDENCE_TIMEOUT_MS`. |
| `sdd-jev-check` is missing | JEV is off. Set `SDD_JEV_ENABLED`, then restart the server. |
