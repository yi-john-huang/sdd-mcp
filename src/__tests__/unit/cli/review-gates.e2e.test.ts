import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { packedRuntime, RuntimeSession, type PackedRuntime } from './packed-runtime';

/** The acceptance regression map, the regression command, and the gates through the packed runtime over stdio. */

const description = [
  'The goal is to let a shopper complete checkout for developers and users.',
  'This feature provides an order transaction and supports a latency measurement.',
  'Success criteria measure that 100% of valid carts create exactly one persisted order.',
].join(' ');
const COMMAND = ['npm', 'run', 'test:e2e'];
const E2E_FILE = 'src/checkout.e2e.test.ts';

const requirement = (id: string, items: readonly string[]): string => [
  `### ${id}: Checkout ${id}`, '**Objective:** Complete checkout', '**EARS Specification:** WHEN a cart is valid, THE system SHALL create an order.', '**Acceptance Criteria:**', ...items,
].join('\n');
/** `FR-1` has two criteria and a nested list; `NFR-1` has one. */
const requirements = [
  '# Requirements', requirement('FR-1', ['1. A persisted order is returned:', '   1. with a number', '   2. with a date', '2. A second order is refused.']), requirement('NFR-1', ['1. The answer needs 100 ms.']),
].join('\n');
const design = [
  '# Design', '## Requirements Traceability', 'FR-1, NFR-1', '## Architecture and Data Flow', 'Request to service to store.', '## Components and Interfaces', 'Checkout service and order store.',
  '## Failure Handling', 'Failures do not leave partial writes.', '## Verification', 'Focused unit checks.', '### D-1: Atomic order creation', '**Covers:** FR-1, NFR-1',
  '**Decision:** Commit the order atomically.', '**Failure behavior:** Roll back the transaction.', '**Verification:** Exercise successful and failed commits.',
].join('\n');
const tasksHead = [
  '# Tasks', '## Tasks', '### 1.1 Create the order', '**Covers:** FR-1, NFR-1, D-1', '**Dependencies:** none', '**TDD:** required', `**Affected artifacts:** src/order.ts, ${E2E_FILE}`,
  '**Acceptance criteria:** 1. The order is atomic.', '**Verification:** Run the order test.', '## Acceptance regression map',
].join('\n');
const e2eCase = (id: number, covers: string, fields: Json = {}): string => [`### E2E-${id}: Case ${id}`, ...Object.entries({
  Covers: covers, 'Owner task': '1.1', 'Test file': E2E_FILE, Given: 'A valid cart.', When: 'The shopper pays.', Then: 'One order exists.', ...fields,
}).map(([label, value]) => `**${label}:** ${value}`)].join('\n');
const excluded = (id: string, reason: string): string => `### Not applicable\n\n- ${id}: not-applicable — ${reason}`;
const map = (...sections: string[]): string => [tasksHead, ...sections].join('\n');
const REASON = 'a unit test measures the time.';
type Json = Record<string, any>;
type Phase = 'requirements' | 'design' | 'tasks';

let runtime: PackedRuntime;
let session: RuntimeSession;
let root: string;
const roots: string[] = [];
let count = 0;

class Feature {
  readonly name: string;
  readonly submitted: Partial<Record<Phase, { revision: number; sha: string }>> = {};
  constructor() {
    count += 1;
    this.name = `feature-${count}`;
  }
  get folder(): string { return path.join(root, '.spec', 'specs', this.name); }
  spec(): Json { return JSON.parse(readFileSync(path.join(this.folder, 'spec.json'), 'utf8')); }
  async submit(phase: Phase, content: string): Promise<Json> {
    const prior = this.submitted[phase];
    const result: Json = await session.call(`sdd-${phase}`, {
      featureName: this.name, content, expectedRevision: prior?.revision ?? 0, expectedArtifactSha256: prior?.sha ?? null, ...(phase === 'tasks' ? { reviewTestCases: false } : {}),
    });
    expect(result).toMatchObject({ revision: (prior?.revision ?? 0) + 1 });
    this.submitted[phase] = { revision: result.revision, sha: result.artifact.sha256 };
    return result;
  }
  approve(phase: Phase): Promise<Json> {
    const { revision, sha } = this.submitted[phase]!;
    return session.call('sdd-approve', { featureName: this.name, phase, expectedRevision: revision, expectedArtifactSha256: sha });
  }
  gate(action: string, fields: Json = {}): Promise<Json> {
    return session.call('sdd-gate', { featureName: this.name, action, expectedGateRevision: this.spec().review_gates.revision, ...fields });
  }
}

async function start(): Promise<Feature> {
  const feature = new Feature();
  expect(await session.call('sdd-init', { featureName: feature.name, description, language: 'en' })).toMatchObject({ status: 'initialized' });
  return feature;
}
/** A gated feature with approved requirements and design. */
async function designed(text = requirements): Promise<Feature> {
  const feature = await start();
  for (const [phase, content] of [['requirements', text], ['design', design]] as const) {
    expect((await feature.submit(phase, content)).validation).toMatchObject({ status: 'passed' });
    expect(await feature.approve(phase)).toMatchObject({ approved: true });
  }
  return feature;
}
const openSession = (env: Record<string, string> = {}): RuntimeSession => new RuntimeSession({ entrypoint: runtime.entrypoint, cwd: root, projectRoot: root, env });
const git = (...args: string[]): string => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
function initRepository(): void {
  git('init', '-q');
  for (const [key, value] of [['user.email', 't@example.com'], ['user.name', 'T'], ['commit.gpgsign', 'false']] as const) git('config', key, value);
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
}

const initRepositoryWith = (file: string, content = 'x'): void => { write(file, content); initRepository(); };

/** What the stub regression command does; the first argument selects it. */
const STUB = `import { rmSync, writeFileSync } from 'node:fs';
const [, , action, ...rest] = process.argv;
let input = '';
for await (const chunk of process.stdin) input += chunk;
console.log(JSON.stringify({ rest, input }));
if (action === 'fail') process.exitCode = 1;
if (action === 'sleep') await new Promise((resolve) => setTimeout(resolve, 30_000));
if (action === 'delete') rmSync('${E2E_FILE}');
if (action === 'change') writeFileSync('src/order.ts', 'changed');
`;
const stub = (...args: string[]): string[] => ['node', 'stub.mjs', ...args];

/** A gated feature with one e2e case and with its only task complete. The project then has the stub command. */
async function completed(command: readonly string[] = stub('pass')): Promise<Feature> {
  for (const [file, content] of [['stub.mjs', STUB], [E2E_FILE, 'test'], ['src/order.ts', 'one']] as const) write(file, content);
  const feature = await designed();
  expect(await feature.gate('set-command', { command })).toMatchObject({ command });
  await feature.submit('tasks', map(e2eCase(1, 'FR-1.1, FR-1.2'), excluded('NFR-1.1', REASON)));
  expect(await feature.approve('tasks')).toMatchObject({ approved: true });
  const reporting = openSession({ SDD_EVIDENCE_MODE: 'self-reported' });
  try {
    expect(await reporting.call('sdd-implement', { featureName: feature.name })).toMatchObject({ ready: true });
    const evidence = (exitCode: number): Json => ({ evidence: { command: 'jest order', exitCode, summary: 'Expected: 1 Received: 2' } });
    const steps: Array<[string, Json]> = [['start', {}], ['record-red', evidence(1)], ['record-green', evidence(0)], ['complete', { ...evidence(0), affectedArtifacts: ['src/order.ts'] }]];
    for (const [expectedRevision, [action, extra]] of steps.entries()) {
      if (action === 'record-green') write('src/order.ts', `two of ${feature.name}`);
      expect(await reporting.call('sdd-spec-impl', { featureName: feature.name, taskNumber: '1.1', action, expectedRevision, ...extra })).toMatchObject({ revision: expectedRevision + 1 });
    }
  } finally {
    await reporting.close();
  }
  return feature;
}
const write = (file: string, content: string): void => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), content);
};
const configFile = (): string => path.join(root, '.spec', 'sdd-config.json');
const filesBelow = (folder: string): string[] => readdirSync(folder, { recursive: true, encoding: 'utf8' }).map((name) => path.join(folder, name)).filter((file) => statSync(file).isFile());

beforeAll(async () => { runtime = await packedRuntime(); }, 120_000);
beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'sdd-gates-e2e-'));
  roots.push(root);
  session = openSession();
});
afterEach(() => session.close());
afterAll(() => { for (const folder of roots) rmSync(folder, { recursive: true, force: true }); });

describe('acceptance regression map', () => {
  it('E2E-25: gives each criterion one identifier and reports a numbering error', async () => {
    const good = map(e2eCase(1, 'FR-1.1, FR-1.2'), excluded('NFR-1.1', REASON));
    const first = await designed();
    expect(await first.submit('tasks', good)).toMatchObject({ validation: { status: 'passed' }, acceptance: { total: 3 } });
    const second = await designed(requirements.replaceAll('order', 'booking').replace('100 ms', '200 ms'));
    expect(await second.submit('tasks', good)).toMatchObject({ validation: { status: 'passed' }, acceptance: { total: 3 } });

    const { validation } = await first.submit('tasks', map(e2eCase(1, 'FR-1.1, FR-1.2, FR-1.3'), excluded('NFR-1.1', REASON)));
    expect(validation).toMatchObject({ status: 'failed', blockers: [{ code: 'UnknownAcceptanceId', reference: 'FR-1.3' }] });

    const third = await start();
    const numbered = await third.submit('requirements', `${requirements}\n${requirement('FR-2', ['1. One.', '3. Three.'])}`);
    expect(numbered.validation).toMatchObject({ status: 'failed', blockers: [{ code: 'AcceptanceNumberingInvalid', reference: 'FR-2' }] });
  });

  it('E2E-26: refuses each faulty map and names the identifier or the case', async () => {
    const feature = await designed();
    const reason = excluded('NFR-1.1', REASON);
    const faults: Array<[string, string, string]> = [
      ['AcceptanceCoverageMissing', 'FR-1.2', map(e2eCase(1, 'FR-1.1'), reason)],
      ['AcceptanceCaseInvalid', 'E2E-1', map(e2eCase(1, 'FR-1.1, FR-1.2', { Given: 'x'.repeat(501) }), reason)],
      ['InvalidTestFilePath', 'E2E-1', map(e2eCase(1, 'FR-1.1, FR-1.2', { 'Test file': '/etc/checkout.test.ts' }), reason)],
      ['InvalidTestFilePath', 'E2E-1', map(e2eCase(1, 'FR-1.1, FR-1.2', { 'Test file': 'src/../../checkout.test.ts' }), reason)],
      ['UnknownTaskId', 'E2E-1', map(e2eCase(1, 'FR-1.1, FR-1.2', { 'Owner task': '9.9' }), reason)],
      ['AcceptanceMapConflict', 'NFR-1.1', map(e2eCase(1, 'FR-1.1, FR-1.2, NFR-1.1'), reason)],
      ['TestFileNotPlanned', 'E2E-1', map(e2eCase(1, 'FR-1.1, FR-1.2', { 'Test file': 'src/other.e2e.test.ts' }), reason)],
      ['NotApplicableReasonMissing', 'NFR-1.1', map(e2eCase(1, 'FR-1.1, FR-1.2'), excluded('NFR-1.1', '   '))],
    ];
    for (const [code, name, content] of faults) {
      const { validation } = await feature.submit('tasks', content);
      expect(validation.status).toBe('failed');
      expect(validation.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ code, reference: name })]));
      expect(await feature.approve('tasks')).toMatchObject({ code: 'PhaseValidationFailed' });
      expect(feature.spec().approvals.tasks.approved).toBe(false);
    }
  });

  it('E2E-27: accepts a valid map, shows every case, and reports the CI configuration', async () => {
    const feature = await designed();
    expect(await feature.gate('set-command', { command: COMMAND })).toMatchObject({ changed: true });
    const good = map(e2eCase(1, 'FR-1.1, FR-1.2'), e2eCase(2, 'FR-1.1', { Given: 'lorem ipsum', When: 'lorem ipsum', Then: 'lorem ipsum' }), excluded('NFR-1.1', REASON));
    const submit = async (): Promise<Json> => {
      const result = await feature.submit('tasks', good);
      expect(result).toMatchObject({
        validation: { status: 'passed' },
        acceptance: { total: 3, notApplicable: [{ id: 'NFR-1.1', reason: REASON }], cases: [{ id: 'E2E-1', title: 'Case 1', covers: ['FR-1.1', 'FR-1.2'] }, { id: 'E2E-2', title: 'Case 2', covers: ['FR-1.1'] }] },
      });
      return result.ciReport;
    };
    expect(await submit()).toEqual({ status: 'no-ci-config' });
    for (const file of ['.github/workflows/ci.yml', '.github/workflows/ci.yaml', '.gitlab-ci.yml', '.circleci/config.yml', 'azure-pipelines.yml', 'bitbucket-pipelines.yml', 'Jenkinsfile']) {
      write(file, `steps:\n  - run: ${COMMAND.join(' ')}\n`);
      expect(await submit()).toEqual({ status: 'found', path: file });
      rmSync(path.join(root, file));
    }
    write('.gitlab-ci.yml', 'steps:\n  - run: npm test\n');
    expect(await submit()).toEqual({ status: 'not-found' });
    expect(await feature.approve('tasks')).toMatchObject({ approved: true });
  });
});

describe('regression command', () => {
  it('E2E-28: checks and sets the command, and the tasks approval needs it', async () => {
    const other = { evidence: { passEnv: ['BASE_URL'] }, custom: { keep: true } };
    const feature = await designed();
    write('.spec/sdd-config.json', JSON.stringify(other));
    await feature.submit('tasks', map(e2eCase(1, 'FR-1.1, FR-1.2'), excluded('NFR-1.1', REASON)));
    expect(await feature.approve('tasks')).toMatchObject({ code: 'RegressionCommandMissing', message: expect.stringContaining('evidence.regressionCommand') });

    for (const command of [['curl', 'example.invalid'], ['node', '-e', 'process.exit(0)'], [...COMMAND, '--token', 'abc123']]) {
      for (const action of ['check-command', 'set-command']) {
        const result = await feature.gate(action, { command });
        expect(result).toMatchObject({ code: 'InvalidParams' });
        expect(JSON.stringify(result)).not.toContain('abc123');
      }
    }
    expect(filesBelow(root).filter((file) => readFileSync(file, 'utf8').includes('abc123'))).toEqual([]);
    expect(session.stderr).not.toContain('abc123');

    expect(await feature.gate('check-command', { command: COMMAND })).toMatchObject({ command: COMMAND, guide: expect.stringContaining('Regression command') });
    expect(readFileSync(configFile(), 'utf8')).toBe(JSON.stringify(other));
    expect(await feature.gate('set-command', { command: COMMAND })).toMatchObject({ command: COMMAND, changed: true, guide: expect.any(String) });
    expect(JSON.parse(readFileSync(configFile(), 'utf8'))).toEqual({ ...other, evidence: { ...other.evidence, regressionCommand: COMMAND, regressionCommandChanges: 1 } });
    expect(existsSync(path.join(root, '.spec', '.sdd-config.lock'))).toBe(false);
    expect(await feature.approve('tasks')).toMatchObject({ approved: true });
  });
});

describe('gate details', () => {
  it('E2E-29: shows the complete identifier list and command in the context and in the status', async () => {
    const feature = await designed();
    await feature.gate('set-command', { command: COMMAND });
    const criteria = 'FR-1.1-2, NFR-1.1';
    const check = async (phase: string): Promise<void> => {
      const context = await session.call('sdd-context-load', { featureName: feature.name });
      expect(context).toMatchObject({ effectivePhase: phase, gateDetails: { criteria, regressionCommand: JSON.stringify(COMMAND) } });
      const file = readFileSync(path.join(feature.folder, 'context', 'gates.md'), 'utf8');
      for (const text of [criteria, JSON.stringify(COMMAND)]) expect(file).toContain(text);
      expect(await session.call('sdd-status', { featureName: feature.name })).toMatchObject({ gates: { regressionCommand: COMMAND } });
    };
    await check('design');
    await feature.submit('tasks', map(e2eCase(1, 'FR-1.1, FR-1.2'), excluded('NFR-1.1', REASON)));
    expect(await feature.approve('tasks')).toMatchObject({ approved: true });
    expect(await session.call('sdd-implement', { featureName: feature.name })).toMatchObject({ ready: true });
    await check('implementation');
  });
});

describe('regression gate', () => {
  it('E2E-30: stores a pass from the server, and from the caller in self-reported mode', async () => {
    initRepositoryWith('README.md');
    const command = stub('pass', '$(touch pwned)');
    const feature = await completed(command);
    expect(await feature.gate('regression')).toMatchObject({ regression: 'passed', observed: { exitCode: 0 } });
    const { review_gates: gates, phase } = feature.spec();
    expect(phase).toBe('implementation');
    expect(gates.regression.pass).toMatchObject({
      argv: command, subject: expect.stringMatching(/^[a-f0-9]{64}#\d+$/), exit_code: 0, output_sha256: expect.stringMatching(/^[a-f0-9]{64}$/), duration_ms: expect.any(Number), source: 'engine',
    });
    expect(Buffer.byteLength(gates.regression.pass.output_excerpt)).toBeLessThanOrEqual(8_192);
    expect(JSON.parse(gates.regression.pass.output_excerpt)).toEqual({ rest: ['$(touch pwned)'], input: '' });
    expect(existsSync(path.join(root, 'pwned'))).toBe(false);

    const second = await completed(command);
    await session.close();
    session = openSession({ SDD_EVIDENCE_MODE: 'self-reported' });
    expect(await second.gate('regression', { evidence: { command: command.join(' '), exitCode: 0, summary: '1 passed' } })).toMatchObject({ regression: 'passed' });
    expect(second.spec().review_gates.regression.pass).toMatchObject({ source: 'caller', output_excerpt: '1 passed' });
  });

  it('E2E-31: fails for an exit code, a timeout, a deleted test file, and a changed file, and stops after 3 failures', async () => {
    initRepositoryWith('.gitignore', `${E2E_FILE}\n`);
    const cases: Array<[string, Json]> = [
      ['sleep', { observed: { timedOut: true } }],
      ['delete', { observed: { exitCode: 0 }, missing: [E2E_FILE] }],
      ['change', { observed: { exitCode: 0 }, changedPaths: ['src/order.ts'] }],
      ['fail', { observed: { exitCode: 1 } }],
    ];
    let feature = await completed();
    const config = JSON.parse(readFileSync(configFile(), 'utf8'));
    writeFileSync(configFile(), JSON.stringify({ ...config, evidence: { ...config.evidence, regressionTimeoutMs: 5_000, timeoutMs: 60_000 } }));
    for (const [action, details] of cases) {
      feature = await completed(stub(action));
      expect(await feature.gate('regression')).toMatchObject({ code: 'RegressionGateFailed', details: { ...details, failedRuns: 1 } });
      expect(feature.spec()).toMatchObject({ phase: 'implementation', review_gates: { regression: { failed_runs: 1 } } });
    }
    for (const failedRuns of [2, 3]) expect(await feature.gate('regression')).toMatchObject({ code: 'RegressionGateFailed', details: { failedRuns } });
    expect(await feature.gate('regression')).toMatchObject({ code: 'RegressionGateBlocked' });
    expect(await session.call('sdd-status', { featureName: feature.name })).toMatchObject({ blockers: [expect.stringContaining('failed 3 times')] });
    expect(await feature.gate('regression', { resume: true })).toMatchObject({ code: 'RegressionGateFailed', details: { failedRuns: 1 } });
  }, 60_000);

  it.each([true, false])('E2E-32: a pass is out of date after an edit, and after a command that is changed and restored (git: %s)', async (withGit) => {
    if (withGit) initRepositoryWith('README.md');
    const [x, y] = [await completed(), await completed()];
    const statusOfX = (): Promise<Json> => session.call('sdd-status', { featureName: x.name });
    const pass = async (feature: Feature): Promise<void> => { expect(await feature.gate('regression')).toMatchObject({ regression: 'passed' }); };
    const expectStale = async (): Promise<void> => {
      expect(await statusOfX()).toMatchObject({ phase: 'implementation', nextAction: { kind: 'regression-gate' }, gates: { regression: 'stale' } });
      expect(await x.gate('finish')).toMatchObject({ code: 'GateNotSatisfied', details: { conditions: expect.arrayContaining([expect.objectContaining({ gate: 'regression' })]) } });
    };
    if (withGit) {
      await pass(x);
      expect(await statusOfX()).toMatchObject({ gates: { regression: 'passed' } });
      write('src/order.ts', 'edited');
      await expectStale();
    }
    await pass(x);
    await pass(y);
    expect(await statusOfX()).toMatchObject({ gates: { regression: 'passed' } });
    expect(await y.gate('set-command', { command: stub('other') })).toMatchObject({ changed: true });
    await session.close();
    session = openSession();
    expect(await y.gate('set-command', { command: stub('pass') })).toMatchObject({ changed: true });
    expect(x.spec().review_gates.regression.pass.argv).toEqual(JSON.parse(readFileSync(configFile(), 'utf8')).evidence.regressionCommand);
    await expectStale();
  }, 60_000);
});
