import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { packedRuntime, RuntimeSession, type PackedRuntime } from './packed-runtime';

/** Gated features in a temporary project, driven through the packed runtime over stdio. */

const description = [
  'The goal is to let a shopper complete checkout for developers and users.',
  'This feature provides an order transaction and supports a latency measurement.',
  'Success criteria measure that 100% of valid carts create exactly one persisted order.',
].join(' ');
export const COMMAND = ['npm', 'run', 'test:e2e'];
export const E2E_FILE = 'src/checkout.e2e.test.ts';

export const requirement = (id: string, items: readonly string[]): string => [
  `### ${id}: Checkout ${id}`, '**Objective:** Complete checkout', '**EARS Specification:** WHEN a cart is valid, THE system SHALL create an order.', '**Acceptance Criteria:**', ...items,
].join('\n');
/** `FR-1` has two criteria and a nested list; `NFR-1` has one. */
export const requirements = [
  '# Requirements', requirement('FR-1', ['1. A persisted order is returned:', '   1. with a number', '   2. with a date', '2. A second order is refused.']), requirement('NFR-1', ['1. The answer needs 100 ms.']),
].join('\n');
export const design = [
  '# Design', '## Requirements Traceability', 'FR-1, NFR-1', '## Architecture and Data Flow', 'Request to service to store.', '## Components and Interfaces', 'Checkout service and order store.',
  '## Failure Handling', 'Failures do not leave partial writes.', '## Verification', 'Focused unit checks.', '### D-1: Atomic order creation', '**Covers:** FR-1, NFR-1',
  '**Decision:** Commit the order atomically.', '**Failure behavior:** Roll back the transaction.', '**Verification:** Exercise successful and failed commits.',
].join('\n');
const tasksHead = [
  '# Tasks', '## Tasks', '### 1.1 Create the order', '**Covers:** FR-1, NFR-1, D-1', '**Dependencies:** none', '**TDD:** required', `**Affected artifacts:** src/order.ts, ${E2E_FILE}`,
  '**Acceptance criteria:** 1. The order is atomic.', '**Verification:** Run the order test.', '## Acceptance regression map',
].join('\n');
export const e2eCase = (id: number, covers: string, fields: Json = {}): string => [`### E2E-${id}: Case ${id}`, ...Object.entries({
  Covers: covers, 'Owner task': '1.1', 'Test file': E2E_FILE, Given: 'A valid cart.', When: 'The shopper pays.', Then: 'One order exists.', ...fields,
}).map(([label, value]) => `**${label}:** ${value}`)].join('\n');
export const excluded = (id: string, reason: string): string => `### Not applicable\n\n- ${id}: not-applicable — ${reason}`;
export const map = (...sections: string[]): string => [tasksHead, ...sections].join('\n');
export const REASON = 'a unit test measures the time.';
export type Json = Record<string, any>;
type Phase = 'requirements' | 'design' | 'tasks';

/** The runtime, the project folder, and the open session of the running test. */
export const world = {} as { runtime: PackedRuntime; session: RuntimeSession; root: string };
export const AUTHORS = [{ model: 'claude-opus-5-6', source: 'session' }];
export const REVIEWERS = [{ name: 'astra-6-3', provider: 'codex', model: 'gpt-6.3-astra' }, { name: 'neon-4', provider: 'antigravity', model: 'gemini-4-neon' }];
export const IMPORTANT = { id: 'A-1', severity: 'important', path: 'src/order.ts', line: 1, trigger: 'A second call.', impact: 'Two orders.', evidence: 'No guard.', fix: 'Add a guard.', behavioral: false };

const roots: string[] = [];
let count = 0;

export class Feature {
  readonly name: string;
  /** The review type of the calls below. */
  reviewType: Phase | 'code' = 'code';
  readonly submitted: Partial<Record<Phase, { revision: number; sha: string }>> = {};
  constructor() {
    count += 1;
    this.name = `feature-${count}`;
  }
  get folder(): string { return path.join(world.root, '.spec', 'specs', this.name); }
  spec(): Json { return JSON.parse(readFileSync(path.join(this.folder, 'spec.json'), 'utf8')); }
  async submit(phase: Phase, content: string): Promise<Json> {
    const prior = this.submitted[phase];
    const result: Json = await world.session.call(`sdd-${phase}`, {
      featureName: this.name, content, expectedRevision: prior?.revision ?? 0, expectedArtifactSha256: prior?.sha ?? null, ...(phase === 'tasks' ? { reviewTestCases: false } : {}),
    });
    expect(result).toMatchObject({ revision: (prior?.revision ?? 0) + 1 });
    this.submitted[phase] = { revision: result.revision, sha: result.artifact.sha256 };
    return result;
  }
  approve(phase: Phase): Promise<Json> {
    const { revision, sha } = this.submitted[phase]!;
    return world.session.call('sdd-approve', { featureName: this.name, phase, expectedRevision: revision, expectedArtifactSha256: sha });
  }
  gate(action: string, fields: Json = {}): Promise<Json> {
    return world.session.call('sdd-gate', { featureName: this.name, action, expectedGateRevision: this.spec().review_gates.revision, ...fields });
  }
  bytes(): string { return readFileSync(path.join(this.folder, 'spec.json'), 'utf8'); }
  status(): Promise<Json> { return world.session.call('sdd-status', { featureName: this.name }); }

  // ---- The review rounds ----
  round(action: string, fields: Json = {}): Promise<Json> {
    return world.session.call('sdd-review-round', { featureName: this.name, type: this.reviewType, action, expectedGateRevision: this.spec().review_gates.revision, ...fields });
  }
  cycle(): Json { return this.spec().review_gates.cycles[this.reviewType].at(-1); }
  /** The stored record of a kind in the current cycle; the last one when no position is given. */
  event(kind: string, position = -1): Json {
    const { file } = this.cycle().events.filter((entry: Json) => entry.kind === kind).at(position);
    return this.file(file);
  }
  file(name: string): Json { return JSON.parse(readFileSync(path.join(this.folder, name), 'utf8')); }
  open(fields: Json = {}): Promise<Json> {
    return this.round('open', { authors: AUTHORS, ...(this.spec().review_gates.cycles[this.reviewType]?.at(-1).rounds ? {} : { reviewers: REVIEWERS }), ...fields });
  }
  verdict(reviewer: string, overrides: Json = {}): string {
    const { rounds, subject } = this.cycle();
    const [revision, sha] = subject.split(':');
    const bound = this.reviewType === 'code' ? { change_identity: subject.split('#')[0] } : { revision: Number(revision), artifact_sha256: sha };
    return JSON.stringify({ reviewer, type: this.reviewType, round: rounds, subject: bound, result: 'approve', complete: true, findings: [], answers: [], ...overrides });
  }
  /** Sends one verdict for each reviewer of the open round; a reviewer without an entry approves. */
  record(byReviewer: Json = {}): Promise<Json> {
    return this.round('record', { verdicts: this.cycle().dispatched.map((reviewer: string) => ({ reviewer, verdict: this.verdict(reviewer, byReviewer[reviewer]) })) });
  }
  /** Sends only these entries: the fields of a verdict, the exact text of one with `{ text }`, or the reason of an unavailable reviewer. */
  send(entries: Record<string, Json | string>): Promise<Json> {
    return this.round('record', { verdicts: Object.entries(entries).map(([reviewer, entry]) => (typeof entry === 'string'
      ? { reviewer, unavailable: 'The run ended.', reason: entry }
      : { reviewer, verdict: entry.text ?? this.verdict(reviewer, entry) })) });
  }
  /** What a human confirmation of the current content names. */
  async identity(): Promise<string> { return (await this.round('summary')).changeIdentity; }
  /** A cycle that the human stopped after round 1, with these open findings and a valid regression pass. */
  async escalate(findings: Json[]): Promise<void> {
    expect(await this.gate('regression')).toMatchObject({ regression: 'passed' });
    await this.open();
    if (findings.length > 0) await this.record({ 'astra-6-3': { result: 'reject', findings } });
    expect(await this.round('stop')).toMatchObject({ state: 'escalated', openFindings: findings.length });
  }
  /** Rounds 1 to `last`, in which the author disputes one finding, and the last one stays open. */
  async openRound(last: number): Promise<Json> {
    let opened = await this.open();
    for (let round = 1; round < last; round += 1) {
      await this.record({ 'astra-6-3': round === 1 ? { result: 'reject', findings: [IMPORTANT] } : { result: 'reject', answers: [{ finding: 'F1', answer: 'maintained' }] } });
      opened = await this.open({ responses: [{ finding: 'F1', response: 'disputed', reason: 'The caller holds a lock.', cites: 'src/order.ts' }] });
    }
    expect(opened).toMatchObject({ round: last, roundOpen: true });
    return opened;
  }
  /** Every reviewer approves the open round; the owner of an open finding withdraws it. */
  approveRound(): Promise<Json> {
    return this.record(this.cycle().findings.F1?.state === 'open' ? { 'astra-6-3': { answers: [{ finding: 'F1', answer: 'withdrawn' }] } } : {});
  }
}

export async function start(): Promise<Feature> {
  const feature = new Feature();
  expect(await world.session.call('sdd-init', { featureName: feature.name, description, language: 'en' })).toMatchObject({ status: 'initialized' });
  return feature;
}
/** A gated feature with approved requirements and design. */
export async function designed(text = requirements): Promise<Feature> {
  const feature = await start();
  for (const [phase, content] of [['requirements', text], ['design', design]] as const) {
    expect((await feature.submit(phase, content)).validation).toMatchObject({ status: 'passed' });
    expect(await feature.approve(phase)).toMatchObject({ approved: true });
  }
  return feature;
}
export const openSession = (env: Record<string, string> = {}): RuntimeSession => new RuntimeSession({ entrypoint: world.runtime.entrypoint, cwd: world.root, projectRoot: world.root, env });
export const git = (...args: string[]): string => execFileSync('git', args, { cwd: world.root, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
export function initRepository(): void {
  git('init', '-q');
  for (const [key, value] of [['user.email', 't@example.com'], ['user.name', 'T'], ['commit.gpgsign', 'false']] as const) git('config', key, value);
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
}

export const initRepositoryWith = (file: string, content = 'x'): void => { write(file, content); initRepository(); };

/** What the stub regression command does; the first argument selects it. */
const STUB = `import { readFileSync, rmSync, writeFileSync } from 'node:fs';
const [, , action, ...rest] = process.argv;
let input = '';
for await (const chunk of process.stdin) input += chunk;
console.log(JSON.stringify({ rest, input }));
if (action === 'fail') process.exitCode = 1;
if (action === 'guard' && !readFileSync('src/order.ts', 'utf8').includes('guard')) {
  console.log('Expected: 1 order. Received: 2 orders.');
  process.exitCode = 1;
}
if (action === 'sleep') await new Promise((resolve) => setTimeout(resolve, 30_000));
if (action === 'delete') rmSync('${E2E_FILE}');
if (action === 'change') writeFileSync('src/order.ts', 'changed');
`;
export const stub = (...args: string[]): string[] => ['node', 'stub.mjs', ...args];
/** A test that fails until `src/order.ts` has a guard. */
export const GUARD_TEST = stub('guard');

export interface CompletedOptions {
  /** False gives a map with zero e2e cases. */
  readonly cases?: boolean;
  /** Runs after the start of the task and before its RED. */
  readonly started?: (reporting: RuntimeSession, feature: Feature) => Promise<void>;
  /** False leaves the task without its last record. */
  readonly finish?: boolean;
}

/** A gated feature with one e2e case and with its only task complete. The project then has the stub command. */
export async function completed(command: readonly string[] = stub('pass'), { cases = true, started, finish = true }: CompletedOptions = {}): Promise<Feature> {
  for (const [file, content] of [['stub.mjs', STUB], [E2E_FILE, 'test'], ['src/order.ts', 'one']] as const) write(file, content);
  const feature = await designed();
  expect(await feature.gate('set-command', { command })).toMatchObject({ command });
  await feature.submit('tasks', cases ? map(e2eCase(1, 'FR-1.1, FR-1.2'), excluded('NFR-1.1', REASON)) : map(['### Not applicable', ...['FR-1.1', 'FR-1.2', 'NFR-1.1'].map((id) => `- ${id}: not-applicable — ${REASON}`)].join('\n')));
  expect(await feature.approve('tasks')).toMatchObject({ approved: true });
  const reporting = openSession({ SDD_EVIDENCE_MODE: 'self-reported' });
  try {
    expect(await reporting.call('sdd-implement', { featureName: feature.name })).toMatchObject({ ready: true });
    const evidence = (exitCode: number): Json => ({ evidence: { command: 'jest order', exitCode, summary: 'Expected: 1 Received: 2' } });
    const steps: Array<[string, Json]> = [['start', {}], ['record-red', evidence(1)], ['record-green', evidence(0)], ['complete', { evidence: { command: command.join(' '), exitCode: 0, summary: 'pass' }, affectedArtifacts: ['src/order.ts'] }]];
    for (const [expectedRevision, [action, extra]] of steps.entries()) {
      if (action === 'complete' && !finish) break;
      if (action === 'record-green') write('src/order.ts', `two of ${feature.name}`);
      expect(await reporting.call('sdd-spec-impl', { featureName: feature.name, taskNumber: '1.1', action, expectedRevision, ...extra })).toMatchObject({ revision: expectedRevision + 1 });
      if (action === 'start') await started?.(reporting, feature);
    }
  } finally {
    await reporting.close();
  }
  return feature;
}
export const write = (file: string, content: string): void => {
  mkdirSync(path.dirname(path.join(world.root, file)), { recursive: true });
  writeFileSync(path.join(world.root, file), content);
};
export const configFile = (): string => path.join(world.root, '.spec', 'sdd-config.json');
export const filesBelow = (folder: string): string[] => readdirSync(folder, { recursive: true, encoding: 'utf8' }).map((name) => path.join(folder, name)).filter((file) => statSync(file).isFile());

/** Gives each test of a file its own project folder and session. */
export function useGatedRuntime(): void {
  beforeAll(async () => { world.runtime = await packedRuntime(); }, 120_000);
  beforeEach(() => {
    world.root = mkdtempSync(path.join(os.tmpdir(), 'sdd-gates-e2e-'));
    roots.push(world.root);
    world.session = openSession();
  });
  afterEach(() => world.session.close());
  afterAll(() => { for (const folder of roots.splice(0)) rmSync(folder, { recursive: true, force: true }); });
}

/** Hides the git repository of the project, or brings it back. */
export const loseGit = (): void => renameSync(path.join(world.root, '.git'), path.join(world.root, '.git-lost'));
export const restoreGit = (): void => renameSync(path.join(world.root, '.git-lost'), path.join(world.root, '.git'));

/** Ends the server process and starts a new one. */
export async function restart(env: Record<string, string> = {}): Promise<void> {
  await world.session.close();
  world.session = openSession(env);
}
