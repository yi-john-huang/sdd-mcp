# How sdd-mcp v7.0.0 Was Optimized

This guide explains how sdd-mcp v7.0.0 reduces context size, removes unused code, and moves to one user-level install.

It keeps the same workflow guarantees: revision-bound approvals, hash checks, and verified execution evidence.

## Before and after summary

All "before" values come from commit `ba4838c` (v6.2.0). All "after" values come from v7.0.0 on the same repository.

| Metric | v6.2.0 (`ba4838c`) | v7.0.0 | Change |
|---|---:|---:|---:|
| `tools/list`, JEV off (default) | 17 tools, 11,801 B (~2,951 `estimatedTokens`) | 11 tools, 4,506 B (~1,127 `estimatedTokens`) | -61.8% |
| `tools/list`, JEV on | 17 tools, 11,801 B (~2,951 `estimatedTokens`) | 12 tools, 6,164 B (~1,541 `estimatedTokens`) | -47.8% |
| `SKILL.md` total | 13 files, 36,721 B | 11 files, 31,558 B | -14.1% |
| `REFERENCE.md` total (on demand) | 12 files, 23,027 B | 10 files, 28,541 B | +24.0% |
| Agents | 6 | 5 | -1 |
| Runtime dependencies | 21 | 11 | -47.6% |
| Development dependencies | 16 | 14 | -12.5% |
| ESLint warnings in baseline | 316 | 99 | -68.7% |
| Host-visible static bytes, Codex | 3,382 B (full install) / 8,017 B (v3.5.1) | 1,431 B | -82.15% vs v3.5.1 |
| Host-visible static bytes, OMP | 2,497 B (full install) / 8,017 B (v3.5.1) | 234 B | -97.08% vs v3.5.1 |
| Host-visible static bytes, Claude Code | 2,308 B (full install) / 25,197 B (v3.5.1) | 234 B | -99.07% vs v3.5.1 |
| Compiled test helpers in tarball | 12 files | 0 files | -12 files |

`estimatedTokens` equals `ceil(characters / 4)`. It is a deterministic repository estimate, not a real GPT or Claude tokenizer count.

## Architecture change: v6.2.0 to v7.0.0

```mermaid
flowchart LR
    subgraph Before["v6.2.0 (per-repository)"]
        B1["Per-repo files in each project"] --> B2["17 pretty-printed tools (11,801 B)"]
        B2 --> B3["Plugins, prompts, resources, i18n"]
        B3 --> B4["21 runtime dependencies"]
    end
    subgraph After["v7.0.0 (user-level)"]
        A1["setup-global (once per user)"] --> A2["11 compact slim tools (4,506 B)"]
        A2 --> A3["Opt-in JEV tool (+1,658 B when on)"]
        A2 --> A4["11 Skills + on-demand REFERENCE.md"]
        A2 --> A5["11 runtime dependencies"]
    end
    Before -->|"clean-repo --apply"| After
```

- In v6.2.0, the installer copied files into every repository.
- In v7.0.0, `setup-global` installs Skills, agents, and the runtime entry once per user.
- `clean-repo` removes unchanged files from older repository installs. It never touches `.spec/`.

## Five optimization stages

```mermaid
flowchart TD
    S0["Base: v6.2.0 (ba4838c)<br/>17 tools, 11,801 B, 21 runtime deps"]
    S1["1. Runtime and Skill efficiency (548fa8f)<br/>Compact JSON, slim schemas, conditional JEV<br/>11,801 B to 5,708 B (-51.6%, JEV off)"]
    S2["2. Dead code and startup cleanup (6ac9b91)<br/>Remove plugins, prompts, resources, i18n, old JS<br/>19 to 16 runtime deps; 316 to 196 lint warnings"]
    S3["3. User-level setup and clean-repo (799bc26)<br/>Global-only setup-global + --model-roles<br/>Preserve-first clean-repo migrator"]
    S4["4. Tool, parser, and Skill pruning (f21f927)<br/>17 to 12 defined tools (11 default, 4,506 B)<br/>16 to 11 runtime deps; 196 to 99 lint warnings"]
    S5["5. Docs, v7.0.0, and polish (f8494cb + follow-up)<br/>Non-root container, release script, dev entrypoint,<br/>no test helpers in dist/, clear guides"]
    S0 --> S1 --> S2 --> S3 --> S4 --> S5
```

### 1. Shrink every MCP turn

- `MCPServer` serializes object responses with compact JSON instead of pretty-printed JSON.
- `tools/list` advertises slim input schemas without repeated constraint prose.
- `SDDToolAdapter` registers `sdd-jev-check` only when JEV is enabled in the environment or `.spec/sdd-config.json`.
- Repeated delegation and checklist text moved from `SKILL.md` into on-demand `REFERENCE.md` files.

### 2. Remove unused subsystems and startup writes

- The server dropped the unused plugin manager, stale prompt and resource handlers, unused services, and duplicate root JS generators.
- The server advertises only the `tools` and `logging` capabilities.
- Startup creates no directories inside the working directory.
- `ConsoleLoggerAdapter` writes logs to stderr when stdin is piped, so stdout carries clean JSON-RPC only.

### 3. Move to one user-level install

- `setup-global` installs the runtime entry, 11 Skills, and 5 agents for Claude Code, Codex, OMP, and Antigravity CLI.
- `--model-roles <file>` (or `~/.config/sdd-mcp/model-roles.yaml`) configures role models before setup touches any host.
- `clean-repo` previews changes by default. With `--apply`, it deletes only manifest-owned files whose SHA-256 hash matches.
- `clean-repo` edits shared JSONC, TOML, settings, and `.gitignore` files in place. It keeps user edits, comments, sibling servers, and directory ignores for surviving files (including nested and case-insensitive paths).

### 4. Prune redundant tools, parsers, and Skills

- Five redundant MCP tools were removed. The runtime defines 12 tools and registers 11 by default.
- Removing those tools unlocked deletion of the AST parsers, the template engine, and their TypeScript wrappers.
- Runtime dependencies dropped from 21 to 11.
- Two overlapping Skills and one overlapping agent merged into `sdd-steering`, `simple-task`, `sdd-implement`, and `implementer`. See [CHANGELOG.md](../CHANGELOG.md) for the exact retired names and migration steps.

### 5. Final package and developer-experience polish

- `tsconfig.json` excludes `src/__tests__/**/*`, so `dist/` and the npm tarball no longer ship compiled test helpers.
- Compared with pre-polish v7.0.0 (`f8494cb`), the packed tarball dropped from 297 files (377.8 kB) to 282 files (364.0 kB). That removes 12 compiled test helper files and 3 compiled `DomainService` files (-15 files, -13.8 kB).
- `isDirectExecution()` in `src/index.ts` compares resolved real paths, and the `dev` script runs `tsx src/index.ts` without `watch`. Use `npm run --silent dev` for clean stdio JSON-RPC (plain `npm run dev` prints npm's startup banner to stdout).
- Unused `DomainService.ts` and stale `.gitignore` install comments are gone.
- `Dockerfile` uses the `:nonroot` distroless image with `USER 65532:65532`, and `docker-compose.yml` runs the stdio server only.

## Slim wire schema vs strict server validation

Shrinking `tools/list` does not weaken safety. The server keeps strict validation on every call.

```mermaid
flowchart LR
    Host["MCP host"] -->|"1. tools/list"| Slim["Slim schemas (4,506 B default)"]
    Host -->|"2. tools/call"| Strict["Strict AJV schema check"]
    Strict -->|Valid| Engine["Workflow engine + evidence runner"]
    Strict -->|Invalid| Err["InvalidParams error (no write)"]
    Engine --> Compact["Compact JSON response"]
    Compact --> Host
```

## Size after the review rounds

The review rounds and gates add two tools, `sdd-review-round` and `sdd-gate`. Now 14 tools are defined and 13 are registered by default: 6,973 B with JEV off and 8,631 B with JEV on. The limits are 7,200 B and 8,900 B. The numbers in the other sections describe version 7.0.0.

## What stayed unchanged

- `spec.json` stays on schema version 5. Existing `.spec/` directories need no migration.
- Approvals stay bound to exact revisions and artifact SHA-256 hashes.
- Verified execution evidence stays on by default. The server still runs test commands itself and records observed exit codes.
- `REFERENCE.md` grew from 23,027 B to 28,541 B because detailed rules moved out of `SKILL.md`. Those files load only when a model reads them.

## Measurement limits

- Static byte counts measure repository files on disk. They do not measure provider caching, hidden host prompts, reasoning tokens, or billing cost.
- `tools/list` bytes were measured over real stdio from the compiled runtime.
- Live container image builds were not executed when Docker daemon access was unavailable.
- This document uses short, active-voice sentences for readability. It is not certified or conformant ASD-STE100, and no approved-word check ran.
