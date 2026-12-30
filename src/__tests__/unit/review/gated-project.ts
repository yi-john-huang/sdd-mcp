import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ReviewEventPayload } from '../../../application/services/ReviewEventStore';
import type { ReviewEventKind } from '../../../application/services/ReviewGateState';
import { ReviewRoundService, type ReviewRoundRequest, type ReviewRoundResult } from '../../../application/services/ReviewRoundService';
import type { WorkflowEngineService } from '../../../application/services/WorkflowEngineService';
import type { GitPort, ProcessPort, ProcessRunRequest, ProcessRunResult } from '../../../domain/ports';
import { NodeFileSystemAdapter } from '../../../infrastructure/adapters/NodeFileSystemAdapter';
import { NodeGitAdapter } from '../../../infrastructure/adapters/NodeGitAdapter';
import { createEngine, design, exited, requirements, specBytes, specPathOf, type EngineOptions } from '../workflow/evidence-harness';

export const COMMAND = ['npm', 'run', 'test:e2e'];
export const TEST_FILE = 'src/order.e2e.test.ts';
/** The completion evidence of an owner task: a run of the regression command covers its e2e cases. */
export const COVERING = { evidence: { command: COMMAND.join(' '), exitCode: 0, summary: 'pass' } };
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
    if (!open) await record('complete', 3, { ...COVERING, affectedArtifacts: ['src/order.ts'] });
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

const without = (value: Json, ...keys: string[]): Json => Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
/** Gives an open round 1 the form that version 7.2.1 stored, so that the cycle keeps the rules of that version. */
export async function makeLegacy(specFile: string, type: string): Promise<void> {
  const spec = JSON.parse(await readFile(specFile, 'utf8'));
  const [cycle] = spec.review_gates.cycles[type];
  if (cycle.rounds !== 1 || !cycle.round_open || spec.review_gates.cycles[type].length > 1) throw new Error('makeLegacy needs an open round 1 of the first cycle');
  const input = cycle.events.find(({ kind }: Json) => kind === 'input');
  const file = path.join(path.dirname(specFile), input.file);
  const event = JSON.parse(await readFile(file, 'utf8'));
  event.data = without(event.data, 'rules', 'response_files', 'lines', 'earlier');
  event.data.reviewers = event.data.reviewers.map((reviewer: Json) => without(reviewer, 'line', 'mode', 'limits', 'started_at', 'deadline', 'open_files', 'follow_up_files', 'response_files'));
  const bytes = `${JSON.stringify(event)}\n`;
  await writeFile(file, bytes);
  input.sha256 = createHash('sha256').update(bytes).digest('hex');
  spec.review_gates.version = 1;
  delete spec.review_gates.task_e2e;
  spec.review_gates.cycles[type] = [{ ...without(cycle, 'rules', 'time_limit_minutes', 'fallback', 'runs', 'recorded'), excluded: [], reviewers: cycle.reviewers.map((reviewer: Json) => without(reviewer, 'line', 'owes_full')) }];
  await writeFile(specFile, `${JSON.stringify(spec, null, 2)}\n`);
}

/** Reviewers whose models are independent of `AUTHOR`. */
export const AUTHOR = { model: 'claude-opus-5-6', source: 'session' as const };
export const person = (name: string): { name: string; provider: string; model: string } => ({ name, provider: 'codex', model: `model-${name}` });
export type SpecPhase = 'requirements' | 'design' | 'tasks';

/** Drives the review of one spec phase through the service. Each call uses a new engine and service, as after a restart. */
export class SpecReview {
  /** The time of the next call, in minutes after the start. */
  minute = 0;
  current: Record<SpecPhase, { revision: number; sha: string | null }> = { requirements: { revision: 0, sha: null }, design: { revision: 0, sha: null }, tasks: { revision: 0, sha: null } };
  private readonly fileSystem = new NodeFileSystemAdapter();
  private constructor(readonly root: string, public phase: SpecPhase) {}

  static async create(phase: SpecPhase, approved: Partial<Record<SpecPhase, string>> = {}): Promise<SpecReview> {
    const review = new SpecReview(await realpath(await mkdtemp(path.join(os.tmpdir(), 'sdd-spec-review-'))), phase);
    await review.engine().initializeFeature({ projectRoot: review.root, featureName: 'one', description: 'x', language: 'en' });
    for (const [earlier, content] of Object.entries(approved) as Array<[SpecPhase, string]>) {
      await review.submit(content, earlier);
      await review.engine().approve({ projectRoot: review.root, featureName: 'one', phase: earlier, expectedRevision: 1, expectedArtifactSha256: review.current[earlier].sha as string });
    }
    return review;
  }
  service(): ReviewRoundService {
    const clock = { offsetMs: 0, now: () => new Date(Date.parse('2026-12-30T00:00:00.000Z') + this.minute * 60_000) };
    return new ReviewRoundService(this.engine(), this.fileSystem, clock);
  }
  engine(): WorkflowEngineService { return createEngine(this.fileSystem); }
  remove(): Promise<void> { return rm(this.root, { recursive: true, force: true }); }
  async submit(content: string, phase = this.phase): Promise<void> {
    const { revision, sha } = this.current[phase];
    const result = await this.engine().submitPhaseArtifact({
      projectRoot: this.root, featureName: 'one', phase, content, expectedRevision: revision, expectedArtifactSha256: sha, ...(phase === 'tasks' ? { reviewTestCases: false } : {}),
    });
    if (result.validation.status !== 'passed') throw new Error(JSON.stringify(result.validation));
    this.current[phase] = { revision: result.revision, sha: result.artifact.sha256 };
  }
  bytes(): Promise<string> { return specBytes(this.root, 'one'); }
  async gates(): Promise<Json> { return JSON.parse(await this.bytes()).review_gates; }
  async cycle(): Promise<Json> { return (await this.gates()).cycles[this.phase].at(-1); }
  /** The stored data of each record of one kind in the current cycle, in order. */
  async records<K extends ReviewEventKind>(kind: K): Promise<Array<{ file: string; bytes: number; data: ReviewEventPayload<K> & Json }>> {
    const entries = (await this.cycle()).events.filter((event: Json) => event.kind === kind);
    return Promise.all(entries.map(async ({ file }: Json) => {
      const text = await readFile(path.join(path.dirname(specPathOf(this.root, 'one')), file), 'utf8');
      return { file, bytes: Buffer.byteLength(text, 'utf8'), data: JSON.parse(text).data };
    }));
  }
  /** The input entry of one reviewer in the latest round. */
  async entry(name: string): Promise<Json> { return (await this.records('input')).at(-1)!.data.reviewers.find((reviewer: Json) => reviewer.name === name) as Json; }
  async call(action: string, fields: Json = {}): Promise<ReviewRoundResult & Json> {
    return this.service().execute({ projectRoot: this.root, featureName: 'one', type: this.phase, action, expectedGateRevision: (await this.gates()).revision, ...fields });
  }
  open(fields: Json = {}): Promise<ReviewRoundResult & Json> { return this.call('open', { authors: [AUTHOR], ...fields }); }
  /** Opens round 1 of a cycle that keeps the rules of version 7.2.1. */
  async openLegacy(fields: Json = {}): Promise<void> {
    await this.open(fields);
    await makeLegacy(specPathOf(this.root, 'one'), this.phase);
  }
  /** The final message of a reviewer for the open round. A full review is complete when the fields do not say otherwise. */
  async message(name: string, fields: Json = {}): Promise<string> {
    const { round, artifact, reviewers } = (await this.records('input')).at(-1)!.data;
    const replacements = (await this.records('replacement')).map(({ data }) => data.reviewer);
    const isFull = [...reviewers, ...replacements].find((reviewer: Json) => reviewer.name === name)?.mode === 'full';
    return JSON.stringify({
      reviewer: name, type: this.phase, round, subject: { revision: artifact!.revision, artifact_sha256: artifact!.sha256 }, result: fields.findings || fields.confirms ? 'reject' : 'approve',
      ...(isFull ? { complete: true } : {}), findings: [], answers: [], ...fields,
    });
  }
  /** One `record` call: an object has the fields of a verdict, and a text is the reason of an unavailable reviewer. */
  async record(entries: Record<string, Json | string>, fields: Json = {}): Promise<ReviewRoundResult & Json> {
    const verdicts = await Promise.all(Object.entries(entries).map(async ([reviewer, value]) => (typeof value === 'string'
      ? { reviewer, unavailable: 'The run ended.', reason: value }
      : { reviewer, verdict: await this.message(reviewer, value) })));
    return this.call('record', { verdicts, ...fields });
  }
}
