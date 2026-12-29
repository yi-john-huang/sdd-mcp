import { execFileSync, spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withFilesystemLock } from '../../../utils/withFilesystemLock';

/**
 * One packed install of this package for every e2e file of a run.
 *
 * The install lives in a temporary directory whose name is a hash of the shipped sources, so a second
 * e2e file (or a second run on the same sources) reuses it. A lock covers the build and pack step.
 * The build goes to a staging directory, never to the repository's own `dist`, so it cannot disturb a
 * test that reads `dist` at the same time.
 */

const repositoryRoot = process.cwd();
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const CACHE_PREFIX = 'sdd-packed-runtime-';
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
/** Every shipped path except `dist`, which the staging build creates. */
const SHIPPED = [
  'skills', 'agents', 'scripts/context-usage-report.mjs', 'sdd-entry.js', 'bootstrap.sh', 'mcp-server.js',
  'README.md', 'CHANGELOG.md', 'LICENSE', 'package.json',
] as const;

export interface PackedRuntime {
  /** The consumer directory that holds the install. */
  readonly sandbox: string;
  readonly packageRoot: string;
  readonly entrypoint: string;
}

function filesBelow(target: string): string[] {
  if (!statSync(target).isDirectory()) return [target];
  return readdirSync(target, { withFileTypes: true })
    .filter((entry) => entry.name !== '__tests__')
    .flatMap((entry) => filesBelow(path.join(target, entry.name)));
}

function sourceKey(): string {
  const hash = createHash('sha256');
  for (const file of [...SHIPPED, 'src', 'tsconfig.json'].flatMap((entry) => filesBelow(path.join(repositoryRoot, entry))).sort()) {
    hash.update(`${path.relative(repositoryRoot, file)}\0`).update(readFileSync(file)).update('\0');
  }
  return hash.digest('hex').slice(0, 20);
}

function runtimeAt(sandbox: string): PackedRuntime {
  const packageRoot = path.join(sandbox, 'node_modules', 'sdd-mcp-server');
  return { sandbox, packageRoot, entrypoint: path.join(packageRoot, 'sdd-entry.js') };
}

function buildInto(sandbox: string): void {
  const staging = path.join(sandbox, 'staging');
  mkdirSync(staging, { recursive: true });
  for (const entry of SHIPPED) cpSync(path.join(repositoryRoot, entry), path.join(staging, entry), { recursive: true });
  execFileSync(process.execPath, [
    path.join(repositoryRoot, 'node_modules', 'typescript', 'bin', 'tsc'),
    '-p', path.join(repositoryRoot, 'tsconfig.json'), '--outDir', path.join(staging, 'dist'),
  ], { cwd: repositoryRoot, stdio: 'ignore' });
  const packed = JSON.parse(execFileSync(npm, ['pack', '--json', '--ignore-scripts', '--pack-destination', sandbox], { cwd: staging, encoding: 'utf8' })) as Array<{ filename: string }>;
  execFileSync(npm, ['init', '-y'], { cwd: sandbox, stdio: 'ignore' });
  execFileSync(npm, ['install', '--ignore-scripts', '--no-audit', '--no-fund', path.join(sandbox, packed[0].filename)], { cwd: sandbox, stdio: 'ignore' });
  rmSync(staging, { recursive: true, force: true });
}

/** Removes installs of this helper that no recent run used. */
function removeStaleInstalls(root: string, keep: string): void {
  for (const name of readdirSync(root)) {
    const target = path.join(root, name);
    if (name === keep || !name.startsWith(CACHE_PREFIX) || name.endsWith('.lock')) continue;
    try {
      if (Date.now() - statSync(target).mtimeMs > STALE_AFTER_MS) rmSync(target, { recursive: true, force: true });
    } catch {
      // Another run removed it first.
    }
  }
}

/** Builds, packs, and installs the package one time for the current sources. */
export async function packedRuntime(): Promise<PackedRuntime> {
  const root = os.tmpdir();
  const name = `${CACHE_PREFIX}${sourceKey()}`;
  const sandbox = path.join(root, name);
  await withFilesystemLock(path.join(root, `${CACHE_PREFIX}build.lock`), async () => {
    if (existsSync(runtimeAt(sandbox).entrypoint)) return;
    const partial = `${sandbox}.partial`;
    rmSync(partial, { recursive: true, force: true });
    rmSync(sandbox, { recursive: true, force: true });
    mkdirSync(partial);
    buildInto(partial);
    renameSync(partial, sandbox);
    removeStaleInstalls(root, name);
  }, { timeoutMs: 110_000, retryDelayMs: 100 });
  return runtimeAt(sandbox);
}

export type ToolResult = Record<string, unknown>;

export interface SessionOptions {
  readonly entrypoint: string;
  /** Working directory of the server process. */
  readonly cwd: string;
  /** The project that the tools act on; absent means the server's own default. */
  readonly projectRoot?: string;
  readonly env?: Readonly<Record<string, string>>;
}

interface RpcResponse {
  readonly id?: number;
  readonly result?: { readonly content?: Array<{ readonly text: string }>; readonly tools?: unknown };
  readonly error?: unknown;
}

/** One running server. Closing it and opening another one is a process restart. */
export class RuntimeSession {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly waiting = new Map<number, (response: RpcResponse) => void>();
  private readonly failures = new Map<number, (error: Error) => void>();
  private buffered = '';
  private nextId = 1;
  private exitCode: number | null | undefined;
  /** Everything the server wrote to stderr. */
  stderr = '';

  constructor(options: SessionOptions) {
    this.child = spawn(process.execPath, [options.entrypoint], {
      cwd: options.cwd,
      env: {
        ...process.env, MCP_MODE: '1', FORCE_COLOR: '0', SDD_JEV_ENABLED: '0',
        ...(options.projectRoot === undefined ? {} : { CLAUDE_PROJECT_DIR: options.projectRoot }),
        ...options.env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdout.on('data', (chunk: Buffer) => this.receive(chunk.toString()));
    this.child.stderr.on('data', (chunk: Buffer) => { this.stderr += chunk.toString(); });
    this.child.stdin.on('error', () => undefined);
    this.child.on('error', (error) => this.failAll(error));
    this.child.on('close', (code) => {
      this.exitCode = code;
      this.failAll(new Error(`The packed runtime exited with ${code}: ${this.stderr}`));
    });
    void this.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'packed-test', version: '1' } }).catch(() => undefined);
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  }

  private receive(text: string): void {
    this.buffered += text;
    const lines = this.buffered.split('\n');
    this.buffered = lines.pop() ?? '';
    for (const line of lines) {
      if (line.trim().length === 0) continue;
      let response: RpcResponse;
      try { response = JSON.parse(line) as RpcResponse; } catch { continue; }
      if (response.id === undefined) continue;
      const resolve = this.waiting.get(response.id);
      this.waiting.delete(response.id);
      this.failures.delete(response.id);
      resolve?.(response);
    }
  }

  private failAll(error: Error): void {
    for (const fail of this.failures.values()) fail(error);
    this.waiting.clear();
    this.failures.clear();
  }

  private request(method: string, params: unknown): Promise<RpcResponse> {
    if (this.exitCode !== undefined) return Promise.reject(new Error(`The packed runtime is closed (${this.exitCode}).`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, resolve);
      this.failures.set(id, reject);
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async listTools(): Promise<Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>> {
    return (await this.request('tools/list', {})).result?.tools as never;
  }

  /** The parsed JSON of the tool result, `{ text }` for other text, or `{ error }` for a protocol error. */
  async call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const response = await this.request('tools/call', { name, arguments: args });
    const text = response.result?.content?.[0]?.text;
    if (text === undefined) return { error: response.error };
    try { return JSON.parse(text) as ToolResult; } catch { return { text }; }
  }

  async close(): Promise<void> {
    if (this.exitCode !== undefined) return;
    const closed = new Promise<void>((resolve) => { this.child.once('close', () => resolve()); });
    this.child.kill();
    await closed;
  }
}

/** One server process for one call; the spec on disk carries the state between calls. */
export async function callOnce(options: SessionOptions, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const session = new RuntimeSession(options);
  try {
    return await session.call(name, args);
  } finally {
    await session.close();
  }
}

/** The error code of a tool result, wherever the adapter put it. */
export const codeOf = (result: ToolResult): string | undefined => JSON.stringify(result).match(/"code":"([A-Za-z]+)"/)?.[1];

/**
 * Turns a new feature into one that version 7.1.0 started: it has no `review_gates` key, so it is not gated.
 * Tests of the earlier rules use this for a feature that they follow beyond its initialization.
 */
export function removeGatedMarker(projectRoot: string, featureName: string): void {
  const file = path.join(projectRoot, '.spec', 'specs', featureName, 'spec.json');
  const spec = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  delete spec.review_gates;
  writeFileSync(file, `${JSON.stringify(spec, null, 2)}\n`);
}

export interface CliOutcome {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** The host directories of an isolated home, as `setup-global` writes them. */
export const HOST_SKILLS = {
  'claude-code': 'claude/skills',
  codex: '.agents/skills',
  omp: 'omp/skills',
  antigravity: '.gemini/config/skills',
} as const;

/** Runs the packed CLI with every host directory inside `home`. */
export function runCli(entrypoint: string, args: readonly string[], options: { readonly cwd: string; readonly home: string }): CliOutcome {
  const { cwd, home } = options;
  const result = spawnSync(process.execPath, [entrypoint, ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env, FORCE_COLOR: '0', HOME: home, USERPROFILE: home,
      CLAUDE_CONFIG_DIR: path.join(home, 'claude'), CODEX_HOME: path.join(home, 'codex'), PI_CODING_AGENT_DIR: path.join(home, 'omp'),
    },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}
