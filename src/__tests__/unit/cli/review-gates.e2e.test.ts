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
  session = new RuntimeSession({ entrypoint: runtime.entrypoint, cwd: root, projectRoot: root });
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
