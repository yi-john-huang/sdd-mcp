import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { WorkflowEngineService } from '../../../application/services/WorkflowEngineService';
import type { GitPort, ProcessPort, ProcessRunRequest, ProcessRunResult } from '../../../domain/ports';
import { NodeFileSystemAdapter } from '../../../infrastructure/adapters/NodeFileSystemAdapter';
import { NodeGitAdapter } from '../../../infrastructure/adapters/NodeGitAdapter';
import { createEngine, design, exited, requirements, specBytes, specPathOf, type EngineOptions } from '../workflow/evidence-harness';

export const COMMAND = ['npm', 'run', 'test:e2e'];
export const TEST_FILE = 'src/order.e2e.test.ts';
export type Json = Record<string, any>;

const tasksHead = [
  '# Tasks', '## Tasks', '### 1.1 Create the order', '**Covers:** FR-1, D-1', '**Dependencies:** none', '**TDD:** required', `**Affected artifacts:** src/order.ts, ${TEST_FILE}`,
  '**Acceptance criteria:** 1. The order is atomic.', '**Verification:** Run the order test.', '## Acceptance regression map',
];
const oneCase = ['### E2E-1: Order', '**Covers:** FR-1.1', '**Owner task:** 1.1', `**Test file:** ${TEST_FILE}`, '**Given:** A cart.', '**When:** The shopper pays.', '**Then:** One order exists.'];
const noCase = ['### Not applicable', '- FR-1.1: not-applicable — a unit test measures it.'];

/** A process port whose runs can change files; each entry answers one run and the last one repeats. */
export class ActingPort implements ProcessPort {
  readonly requests: ProcessRunRequest[] = [];
  constructor(private readonly steps: ReadonlyArray<ProcessRunResult | (() => Promise<ProcessRunResult>)>) {}
  async run(request: ProcessRunRequest): Promise<ProcessRunResult> {
    this.requests.push(request);
    const step = this.steps[Math.min(this.requests.length, this.steps.length) - 1] as ProcessRunResult | (() => Promise<ProcessRunResult>);
    return typeof step === 'function' ? step() : step;
  }
}
export const passing = (output = 'PASS\n'): ActingPort => new ActingPort([exited(output, 0)]);

/** A temporary project with gated features whose only task is complete. */
export class GatedProject {
  readonly fileSystem = new NodeFileSystemAdapter();
  private constructor(readonly root: string, readonly hasGit: boolean) {}

  /** The project folder has a commit with the source and the mapped test file, or no git repository. */
  static async create({ git = true }: { git?: boolean } = {}): Promise<GatedProject> {
    const project = new GatedProject(await realpath(await mkdtemp(path.join(os.tmpdir(), 'sdd-gated-'))), git);
    await project.write('src/order.ts', 'export const order = 1;\n');
    await project.write(TEST_FILE, 'test\n');
    await project.write('.gitignore', 'ignored/\n');
    await project.write('.spec/sdd-config.json', JSON.stringify({ evidence: { regressionCommand: COMMAND, regressionCommandChanges: 1 } }));
    if (git) {
      project.git('init', '-q');
      for (const [key, value] of [['user.email', 't@example.com'], ['user.name', 'T'], ['commit.gpgsign', 'false']] as const) project.git('config', key, value);
      project.commit();
    }
    return project;
  }

  git(...args: string[]): string {
    return execFileSync('git', args, { cwd: this.root, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
  }
  commit(message = 'step'): void { this.git('add', '-A'); this.git('commit', '-q', '-m', message); }
  async write(file: string, content: string): Promise<void> {
    await mkdir(path.dirname(path.join(this.root, file)), { recursive: true });
    await writeFile(path.join(this.root, file), content);
  }
  read(file: string): Promise<string> { return readFile(path.join(this.root, file), 'utf8'); }
  remove(file?: string): Promise<void> { return rm(file ? path.join(this.root, file) : this.root, { recursive: true, force: true }); }

  engine(options: EngineOptions = {}): WorkflowEngineService {
    return createEngine(this.fileSystem, { ...(this.hasGit ? { git: new NodeGitAdapter() } : {}), ...options });
  }
  bytes(feature = 'one'): Promise<string> { return specBytes(this.root, feature); }
  async spec(feature = 'one'): Promise<Json> { return JSON.parse(await this.bytes(feature)); }
  async gates(feature = 'one'): Promise<Json> { return (await this.spec(feature)).review_gates; }
  /** Edits the stored gates by hand; each field replaces the stored one. */
  async storeGates(fields: Json, feature = 'one', rest: Json = {}): Promise<void> {
    const spec = await this.spec(feature);
    await writeFile(specPathOf(this.root, feature), `${JSON.stringify({ ...spec, ...rest, review_gates: { ...spec.review_gates, ...fields } }, null, 2)}\n`);
  }

  /** Initializes a feature and records its task; `open` leaves the task without its last record. */
  async feature(name = 'one', { cases = true, open = false }: { cases?: boolean; open?: boolean } = {}): Promise<void> {
    const projectRoot = this.root;
    const engine = this.engine({ env: { SDD_EVIDENCE_MODE: 'self-reported' } });
    await engine.initializeFeature({ projectRoot, featureName: name, description: 'x', language: 'en' });
    const tasks = [...tasksHead, ...(cases ? oneCase : noCase)].join('\n');
    for (const [phase, content] of [['requirements', requirements], ['design', design], ['tasks', tasks]] as const) {
      const { artifact } = await engine.submitPhaseArtifact({
        projectRoot, featureName: name, phase, content, expectedRevision: 0, expectedArtifactSha256: null, ...(phase === 'tasks' ? { reviewTestCases: false } : {}),
      });
      await engine.approve({ projectRoot, featureName: name, phase, expectedRevision: 1, expectedArtifactSha256: artifact.sha256 });
    }
    await engine.beginImplementation({ projectRoot, featureName: name });
    const original = await this.read('src/order.ts');
    const evidence = (exitCode: number) => ({ evidence: { command: 'jest order', exitCode, summary: 'Expected: 1 Received: 2' } });
    const record = (action: 'start' | 'record-red' | 'record-green' | 'complete', expectedRevision: number, extra: object = {}) =>
      engine.recordTaskProgress({ projectRoot, featureName: name, taskNumber: '1.1', action, expectedRevision, ...extra });
    await record('start', 0);
    await record('record-red', 1, evidence(1));
    await this.write('src/order.ts', `${original}// ${name}\n`);
    await record('record-green', 2, evidence(0));
    if (!open) await record('complete', 3, { ...evidence(0), affectedArtifacts: ['src/order.ts'] });
  }
}

/** A git port on the real repository that can stop to answer. */
export class SwitchableGit implements GitPort {
  available = true;
  private readonly adapter = new NodeGitAdapter();
  run(...args: Parameters<GitPort['run']>): ReturnType<GitPort['run']> {
    return this.available ? this.adapter.run(...args) : Promise.resolve({ ok: false });
  }
}

/** The error of a call as data, or `undefined` when the call succeeds. */
export const failureOf = (run: Promise<unknown>): Promise<{ code: string; message: string; details?: Json } | undefined> =>
  run.then(() => undefined, ({ code, message, details }) => ({ code, message, details }));
