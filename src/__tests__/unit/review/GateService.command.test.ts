import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveEvidenceSettings } from '../../../application/services/EvidenceSettings';
import { GateService, type GateRequest, type GateResult } from '../../../application/services/GateService';
import { readProjectConfig } from '../../../application/services/ProjectConfig';
import type { WorkflowEngineService } from '../../../application/services/WorkflowEngineService';
import type { GovernanceError } from '../../../application/services/WorkflowErrors';
import { NodeFileSystemAdapter } from '../../../infrastructure/adapters/NodeFileSystemAdapter';
import { SDD_TOOL_DEFINITIONS } from '../../../infrastructure/mcp/sddToolDefinitions';
import { checkClarity } from '../../helpers/message-clarity';
import { createEngine, design, initializeUngated, requirements, specBytes, specPathOf } from '../workflow/evidence-harness';

const COMMAND = ['npm', 'run', 'test:e2e'];
const LIMIT = 16_384;
const task = [
  '# Tasks', '## Tasks', '### 1.1 Create the order', '**Covers:** FR-1, D-1', '**Dependencies:** none', '**TDD:** required', '**Affected artifacts:** src/a.e2e.test.ts',
  '**Acceptance criteria:** 1. x', '**Verification:** Run the test.', '## Acceptance regression map',
].join('\n');
const withCase = [
  task, '### E2E-1: Order', '**Covers:** FR-1.1', '**Owner task:** 1.1', '**Test file:** src/a.e2e.test.ts', '**Given:** A cart.', '**When:** The shopper pays.', '**Then:** One order exists.',
].join('\n');
const withoutCase = [task, '### Not applicable', '- FR-1.1: not-applicable — a unit test measures it.'].join('\n');

describe('GateService: check-command and set-command', () => {
  let projectRoot: string;
  let engine: WorkflowEngineService;
  let service: GateService;
  let configPath: string;
  const fileSystem = new NodeFileSystemAdapter();
  const spec = async (featureName: string) => JSON.parse(await specBytes(projectRoot, featureName));
  const configBytes = () => readFile(configPath, 'utf8');
  const config = async () => JSON.parse(await configBytes());
  const start = (featureName: string) => engine.initializeFeature({ projectRoot, featureName, description: 'x', language: 'en' });

  const call = async (action: string, fields: Partial<GateRequest> = {}, featureName = 'one'): Promise<GateResult> => service.execute({
    projectRoot, featureName, action, expectedGateRevision: (await spec(featureName)).review_gates?.revision ?? 0, command: COMMAND, ...fields,
  });
  /** The error of a call, after a check that the spec and the config file did not change. */
  async function refused(run: () => Promise<unknown>): Promise<GovernanceError> {
    const state = async () => [await specBytes(projectRoot, 'one'), await configBytes().catch(() => null)];
    const before = await state();
    let error: unknown;
    try { await run(); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(Error);
    expect(await state()).toEqual(before);
    expect(checkClarity((error as Error).message, { maxSentences: 2, maxWords: 25 })).toMatchObject({ ok: true });
    return error as GovernanceError;
  }
  async function storePass(featureName: string, extra: Record<string, unknown> = {}): Promise<void> {
    const value = await spec(featureName);
    value.review_gates = { ...value.review_gates, regression: { pass: { argv: COMMAND, subject: `${'a'.repeat(64)}#1`, order: 0, implementation_revision: 1 }, failed_runs: 0 }, ...extra };
    await writeFile(specPathOf(projectRoot, featureName), JSON.stringify(value));
  }

  async function submitTasks(featureName: string, content: string) {
    for (const [phase, artifact] of [['requirements', requirements], ['design', design]] as const) {
      const { artifact: { sha256 } } = await engine.submitPhaseArtifact({ projectRoot, featureName, phase, content: artifact, expectedRevision: 0, expectedArtifactSha256: null });
      await engine.approve({ projectRoot, featureName, phase, expectedRevision: 1, expectedArtifactSha256: sha256 });
    }
    const { artifact: { sha256 } } = await engine.submitPhaseArtifact({ projectRoot, featureName, phase: 'tasks', content, expectedRevision: 0, expectedArtifactSha256: null, reviewTestCases: false });
    return () => engine.approve({ projectRoot, featureName, phase: 'tasks', expectedRevision: 1, expectedArtifactSha256: sha256 });
  }

  beforeEach(async () => {
    // The runtime uses the real path, and the temporary folder of macOS is a link.
    projectRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'sdd-gate-')));
    configPath = path.join(projectRoot, '.spec', 'sdd-config.json');
    engine = createEngine(fileSystem);
    service = new GateService(engine, fileSystem);
    await start('one');
  });
  afterEach(() => rm(projectRoot, { recursive: true, force: true }));

  it('should accept a valid candidate with check-command and write nothing', async () => {
    const before = await specBytes(projectRoot, 'one');
    expect(await call('check-command', { expectedGateRevision: undefined })).toEqual({
      featureName: 'one', action: 'check-command', command: COMMAND, gateRevision: 0, guide: expect.stringContaining('Regression command'),
    });
    expect(existsSync(configPath)).toBe(false);
    expect(await specBytes(projectRoot, 'one')).toBe(before);
    expect((await readdir(path.join(projectRoot, '.spec'))).sort()).toEqual(['specs']);
  });

  it.each<[string, readonly string[] | undefined]>([
    ['no command', undefined],
    ['an empty argv', []],
    ['a line break', ['npm', 'run\ntest']],
    ['a program that is not allowed', ['s3cret-program', 'x']],
    ['inline code', ['node', '-e', 's3cret()']],
    ['an option with a secret', ['npm', 'test', '--token', 's3cret']],
    ['an option with a secret after an equals sign', ['npm', 'test', '--token=s3cret']],
    ['a variable with a secret', ['npm', 'test', 'API_KEY=s3cret']],
    ['a query parameter with a secret', ['npm', 'test', 'https://example.invalid/?token=s3cret']],
    ['a URL with a password', ['npm', 'test', '--base-url', 'https://user:s3cret@example.invalid/']],
  ])('should reject %s in both actions and never show the value', async (_name, command) => {
    await writeFile(configPath, '{"keep":1}');
    for (const action of ['check-command', 'set-command']) {
      const error = await refused(() => call(action, { command }));
      expect(error).toMatchObject({ code: 'InvalidParams' });
      expect(`${error.message}${JSON.stringify(error)}`).not.toContain('s3cret');
    }
  });

  it('should write a new config file that the runtime reads', async () => {
    expect(await call('set-command')).toMatchObject({ command: COMMAND, changed: true, gateRevision: 0 });
    expect(await config()).toEqual({ evidence: { regressionCommand: COMMAND, regressionCommandChanges: 1, regressionCommandChangeId: expect.stringMatching(/^[0-9a-f-]{36}$/) } });
    expect(resolveEvidenceSettings({}, await readProjectConfig(projectRoot))).toMatchObject({ regressionCommand: COMMAND, regressionCommandChanges: 1, warnings: [] });
    expect((await readdir(path.join(projectRoot, '.spec'))).sort()).toEqual(['sdd-config.json', 'specs']);
  });

  it('should keep every other key and the indentation', async () => {
    const other = { jev: { enabled: false }, evidence: { verifyCommand: ['npm', 'test'], passEnv: ['BASE_URL'] }, custom: [1, { a: null }] };
    await writeFile(configPath, JSON.stringify(other, null, 4));
    await call('set-command');
    expect(await config()).toEqual({ ...other, evidence: { ...other.evidence, regressionCommand: COMMAND, regressionCommandChanges: 1, regressionCommandChangeId: expect.stringMatching(/^[0-9a-f-]{36}$/) } });
    expect(await configBytes()).toContain('\n    "jev"');
  });

  it('should count each change of the argv and change nothing for the same argv', async () => {
    const other = ['npm', 'test'];
    await call('set-command');
    const bytes = await configBytes();
    const { mtimeMs } = await stat(configPath);
    expect(await call('set-command')).toMatchObject({ changed: false });
    expect(await configBytes()).toBe(bytes);
    expect((await stat(configPath)).mtimeMs).toBe(mtimeMs);
    await call('set-command', { command: other });
    await call('set-command');
    expect((await config()).evidence).toEqual({ regressionCommand: COMMAND, regressionCommandChanges: 3, regressionCommandChangeId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
  });

  it.each<[string, () => Promise<unknown>]>([
    ['invalid JSON', () => writeFile(configPath, '{"token":"s3cret",')],
    ['a JSON array', () => writeFile(configPath, '["s3cret"]')],
    ['a key evidence that is not an object', () => writeFile(configPath, '{"evidence":"s3cret"}')],
    ['a file above the size limit', () => writeFile(configPath, `{"a":1}${' '.repeat(LIMIT)}`)],
    ['a symlink', async () => { await writeFile(path.join(projectRoot, 'real.json'), '{}'); await symlink(path.join(projectRoot, 'real.json'), configPath); }],
    ['a symlink to a missing file', () => symlink(path.join(projectRoot, 'missing.json'), configPath)],
    ['a directory', () => mkdir(configPath)],
  ])('should give InvalidParams for a config file with %s and not change it', async (_name, arrange) => {
    await arrange();
    for (const action of ['check-command', 'set-command']) {
      const error = await refused(() => call(action));
      expect(error).toMatchObject({ code: 'InvalidParams' });
      expect(error.message).not.toContain('s3cret');
    }
    expect(existsSync(path.join(projectRoot, 'missing.json'))).toBe(false);
  });

  it('should accept a result of 16,384 bytes and reject a result of 16,385 bytes', async () => {
    const filled = (length: number) => JSON.stringify({ fill: 'x'.repeat(length) });
    await writeFile(configPath, filled(1));
    await call('set-command');
    const overhead = (await stat(configPath)).size - 1;

    await writeFile(configPath, filled(LIMIT - overhead + 1));
    for (const action of ['check-command', 'set-command']) expect(await refused(() => call(action))).toMatchObject({ code: 'InvalidParams' });

    await writeFile(configPath, filled(LIMIT - overhead));
    await call('check-command');
    await call('set-command');
    expect((await stat(configPath)).size).toBe(LIMIT);
    expect(resolveEvidenceSettings({}, await readProjectConfig(projectRoot)).regressionCommand).toEqual(COMMAND);
  });

  it('should count both changes of two concurrent calls from two features', async () => {
    await start('two');
    const results = await Promise.all([call('set-command'), call('set-command', { command: ['npm', 'test'] }, 'two')]);
    expect(results).toEqual([expect.objectContaining({ changed: true }), expect.objectContaining({ changed: true })]);
    expect((await config()).evidence.regressionCommandChanges).toBe(2);
  });

  it('should reject the change when another program edits the config file during the call', async () => {
    await writeFile(configPath, '{"a":1}');
    class EditedDuringCall extends NodeFileSystemAdapter {
      reads = 0;
      override async readFile(file: string): Promise<string> {
        const content = await super.readFile(file);
        if (file === configPath && (this.reads += 1) === 1) await writeFile(configPath, '{"a":2}');
        return content;
      }
    }
    const racing = new GateService(engine, new EditedDuringCall());
    await expect(racing.execute({ projectRoot, featureName: 'one', action: 'set-command', expectedGateRevision: 0, command: COMMAND })).rejects.toMatchObject({ code: 'RevisionConflict' });
    expect(await configBytes()).toBe('{"a":2}');
  });

  it('should remove the stored pass of the calling feature only, and only for a changed argv', async () => {
    await start('two');
    await call('set-command');
    await storePass('one');
    await storePass('two');
    await call('set-command');
    expect((await spec('one')).review_gates.regression.pass).toBeDefined();
    expect(await call('set-command', { command: ['npm', 'test'] })).toMatchObject({ changed: true, gateRevision: 1 });
    expect((await spec('one')).review_gates).toMatchObject({ revision: 1, last_action: 1, regression: { failed_runs: 0 } });
    expect((await spec('one')).review_gates.regression).not.toHaveProperty('pass');
    expect((await spec('two')).review_gates.regression.pass).toBeDefined();
  });

  /** Completes the only task of the feature with caller evidence. */
  async function completeTask(): Promise<void> {
    const reporting = createEngine(fileSystem, { env: { SDD_EVIDENCE_MODE: 'self-reported' } });
    const evidence = (exitCode: number) => ({ command: 'jest', exitCode, summary: 'Expected: 1 Received: 2' });
    await reporting.beginImplementation({ projectRoot, featureName: 'one' });
    const steps: Array<['start' | 'record-red' | 'record-green' | 'complete', object]> = [['start', {}], ['record-red', { evidence: evidence(1) }], ['record-green', { evidence: evidence(0) }], ['complete', { evidence: evidence(0), affectedArtifacts: ['src/a.e2e.test.ts'] }]];
    for (const [expectedRevision, [action, extra]] of steps.entries()) {
      await reporting.recordTaskProgress({ projectRoot, featureName: 'one', taskNumber: '1.1', action, expectedRevision, ...extra });
    }
  }

  it('should set the command and keep the final gate results of a complete feature', async () => {
    await (await submitTasks('one', withoutCase))();
    await completeTask();
    await storePass('one', { completed: { identity: 'a'.repeat(64), regression: 'passed', code_review: 'consensus' } });
    await writeFile(specPathOf(projectRoot, 'one'), JSON.stringify({ ...await spec('one'), phase: 'implementation-completed' }));
    const before = await specBytes(projectRoot, 'one');
    expect(await call('set-command')).toMatchObject({ changed: true });
    expect(await specBytes(projectRoot, 'one')).toBe(before);
  });

  it('should refuse a stale or missing gate revision, an unknown action, and a feature that is not gated', async () => {
    expect(await refused(() => call('set-command', { expectedGateRevision: 4 }))).toMatchObject({ code: 'RevisionConflict' });
    expect(await refused(() => call('set-command', { expectedGateRevision: undefined }))).toMatchObject({ code: 'InvalidParams' });
    for (const action of ['toString', 'other']) expect(await refused(() => call(action))).toMatchObject({ code: 'InvalidParams' });
    await initializeUngated(engine, { projectRoot, featureName: 'older' });
    for (const action of ['check-command', 'set-command']) expect(await refused(() => call(action, {}, 'older'))).toMatchObject({ code: 'GateNotApplicable' });
  });

  describe('the approval of the tasks phase', () => {
    it('should need a valid regression command when the map has an e2e case', async () => {
      const approve = await submitTasks('one', withCase);
      const missing = await refused(approve);
      expect(missing).toMatchObject({ code: 'RegressionCommandMissing', message: expect.stringContaining('evidence.regressionCommand') });
      await writeFile(configPath, JSON.stringify({ evidence: { regressionCommand: ['npm', 'test', '--token', 's3cret'] } }));
      expect(await refused(approve)).toMatchObject({ code: 'RegressionCommandMissing', message: expect.not.stringContaining('s3cret') });

      expect((await call('set-command')).guide).toContain('Spec review round');
      await expect(approve()).resolves.toMatchObject({ approved: true });
      expect((await call('set-command')).guide).toContain('Regression gate');
      await rm(configPath);
      await expect(approve()).resolves.toMatchObject({ approved: true });
    });

    it('should need no command for a map with zero e2e cases or for a feature that is not gated', async () => {
      await expect((await submitTasks('one', withoutCase))()).resolves.toMatchObject({ approved: true });
      await initializeUngated(engine, { projectRoot, featureName: 'older' });
      await expect((await submitTasks('older', withCase))()).resolves.toMatchObject({ approved: true });
    });
  });
});

describe('the advertised definitions of the review and gate tools', () => {
  it('should have at most 2,800 bytes together', () => {
    const added = SDD_TOOL_DEFINITIONS.filter(({ name }) => ['sdd-review-round', 'sdd-gate'].includes(name));
    expect(added).toHaveLength(2);
    expect(Buffer.byteLength(JSON.stringify(added))).toBeLessThanOrEqual(2_800);
  });
});
