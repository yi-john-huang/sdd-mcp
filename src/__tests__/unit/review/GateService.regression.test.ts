import { rm } from 'node:fs/promises';
import path from 'node:path';
import { GateService, type GateRequest } from '../../../application/services/GateService';
import type { ProcessPort, ProcessRunResult } from '../../../domain/ports';
import { checkClarity } from '../../helpers/message-clarity';
import { exited, type EngineOptions } from '../workflow/evidence-harness';
import { ActingPort, COMMAND, failureOf, GatedProject, passing, SwitchableGit, TEST_FILE } from './gated-project';

const HEX = /^[a-f0-9]{64}$/;
const SELF_REPORTED = { SDD_EVIDENCE_MODE: 'self-reported' };
const timedOut: ProcessRunResult = { kind: 'timed-out', output: Buffer.from('slow\n'), truncated: false, totalOutputBytes: 5, durationMs: 5_000 };
const notFound: ProcessRunResult = { kind: 'spawn-failed', reason: 'not-found', output: Buffer.alloc(0), durationMs: 1 };

describe('GateService: regression', () => {
  let project: GatedProject;
  const call = async (port: ProcessPort, fields: Partial<GateRequest> = {}, options: EngineOptions = {}, featureName = 'one') =>
    new GateService(project.engine({ port, ...options }), project.fileSystem).execute({
      projectRoot: project.root, featureName, action: 'regression', expectedGateRevision: (await project.gates(featureName)).revision, ...fields,
    });
  const failure = async (port: ProcessPort, fields: Partial<GateRequest> = {}, options: EngineOptions = {}) => {
    const result = await failureOf(call(port, fields, options));
    if (result) expect(checkClarity(result.message, { maxSentences: 2, maxWords: 25 })).toMatchObject({ ok: true });
    return result;
  };
  const status = async (feature = 'one') => project.engine().getFeatureStatus({ projectRoot: project.root, featureName: feature });

  beforeEach(async () => { project = await GatedProject.create(); });
  afterEach(() => project.remove());

  it('should store a pass with its evidence and the observation, and report the CI configuration', async () => {
    await project.feature();
    await project.write('Jenkinsfile', `sh '${COMMAND.join(' ')}'`);
    const port = passing('https://user:s3cret@example.invalid/ ok\n');
    const result = await call(port);
    expect(result).toMatchObject({
      action: 'regression', regression: 'passed', observed: { exitCode: 0, durationMs: 7 }, ciReport: { status: 'found', path: 'Jenkinsfile' }, guide: expect.stringContaining('Code review gate'),
    });
    const { observed, regression, revision, last_action, completed } = await project.gates();
    expect(result.gateRevision).toBe(revision);
    expect(observed).toEqual({ identity: expect.stringMatching(HEX), command_sha256: expect.stringMatching(HEX), epoch: 1 });
    expect(regression).toEqual({ failed_runs: 0, pass: {
      argv: COMMAND, subject: `${observed.identity}#1`, order: revision, implementation_revision: 4, exit_code: 0, output_sha256: expect.stringMatching(HEX), duration_ms: 7, output_excerpt: expect.stringContaining(' ok'), source: 'engine',
    } });
    expect(last_action).toBe(revision);
    expect(completed).toBeUndefined();
    expect(`${await project.bytes()}${JSON.stringify(result)}`).not.toContain('s3cret');
    expect(port.requests).toEqual([expect.objectContaining({ argv: COMMAND, cwd: project.root, timeoutMs: 600_000 })]);
    expect((await project.spec()).phase).toBe('implementation');
  });

  it('should keep an excerpt of at most 8 KB', async () => {
    await project.feature();
    await call(passing(`${'é'.repeat(20_000)}`));
    const { output_excerpt } = (await project.gates()).regression.pass;
    expect(Buffer.byteLength(output_excerpt)).toBeLessThanOrEqual(8_192);
    expect(Buffer.byteLength(output_excerpt)).toBeGreaterThan(8_000);
  });

  it('should use the regression time limit, not the task time limit', async () => {
    await project.feature();
    await project.write('.spec/sdd-config.json', JSON.stringify({ evidence: { regressionCommand: COMMAND, regressionTimeoutMs: 5_000, timeoutMs: 90_000 } }));
    const port = new ActingPort([timedOut]);
    expect(await failure(port)).toMatchObject({ code: 'RegressionGateFailed', message: expect.stringContaining('5000 ms'), details: { observed: { timedOut: true, outputExcerpt: 'slow\n' }, failedRuns: 1 } });
    expect(port.requests[0]).toMatchObject({ timeoutMs: 5_000 });
  });

  it.each<[string, ProcessRunResult, object]>([
    ['a non-zero exit code', exited('1 failed\n', 1), { exitCode: 1, outputExcerpt: '1 failed\n' }],
    ['a command that cannot start', notFound, { spawnFailed: 'not-found' }],
  ])('should store the failure count and no pass for %s', async (_name, result, observed) => {
    await project.feature();
    await call(passing());
    expect(await failure(new ActingPort([result]))).toMatchObject({ code: 'RegressionGateFailed', details: { observed, failedRuns: 1 } });
    const gates = await project.gates();
    expect(gates.regression).toEqual({ failed_runs: 1 });
    expect(gates.observed.epoch).toBe(1);
    expect((await project.spec()).phase).toBe('implementation');
  });

  it('should fail before the run when a mapped test file is missing', async () => {
    await project.feature();
    await project.remove(TEST_FILE);
    const port = passing();
    expect(await failure(port)).toMatchObject({ code: 'RegressionGateFailed', details: { missing: [TEST_FILE], failedRuns: 1 } });
    expect(port.requests).toHaveLength(0);
    expect((await project.gates()).regression).toEqual({ failed_runs: 1 });
  });

  it('should fail when the command deletes an ignored test file', async () => {
    await project.write('.gitignore', '*.e2e.test.ts\n');
    project.git('rm', '-q', '--cached', TEST_FILE);
    project.commit();
    await project.feature();
    const port = new ActingPort([async () => { await rm(path.join(project.root, TEST_FILE)); return exited('PASS\n', 0); }]);
    const result = await failure(port);
    expect(result).toMatchObject({ code: 'RegressionGateFailed', details: { observed: { exitCode: 0 }, missing: [TEST_FILE] } });
    expect(result?.details).not.toHaveProperty('changedPaths');
  });

  it('should name the one path that the command changed while 201 files are uncommitted', async () => {
    await project.feature();
    for (let index = 0; index < 201; index += 1) await project.write(`many/f${index}.txt`, 'x');
    const port = new ActingPort([async () => { await project.write('many/f77.txt', 'changed'); return exited('PASS\n', 0); }]);
    expect(await failure(port)).toMatchObject({ code: 'RegressionGateFailed', details: { observed: { exitCode: 0 }, changedPaths: ['many/f77.txt'] } });
    expect((await project.gates()).regression).toEqual({ failed_runs: 1 });
  });

  it('should accept a command that commits or restores the same content', async () => {
    await project.feature();
    const port = new ActingPort([async () => { project.commit(); await project.write('src/order.ts', 'x'); project.git('checkout', '--', 'src/order.ts'); return exited('PASS\n', 0); }]);
    await expect(call(port)).resolves.toMatchObject({ regression: 'passed' });
  });

  it('should fail when the configured command changes during the run', async () => {
    await project.feature();
    await project.write('.gitignore', '.spec/\n');
    const port = new ActingPort([async () => {
      await project.write('.spec/sdd-config.json', JSON.stringify({ evidence: { regressionCommand: COMMAND, regressionCommandChanges: 2 } }));
      return exited('PASS\n', 0);
    }]);
    expect(await failure(port)).toMatchObject({ code: 'RegressionGateFailed', message: expect.stringContaining('configured command changed') });
    expect((await project.gates()).regression).toEqual({ failed_runs: 1 });
  });

  it('should stop after 3 failed runs in sequence until a call carries resume', async () => {
    await project.feature();
    const port = new ActingPort([exited('1 failed\n', 1)]);
    for (const failedRuns of [1, 2, 3]) expect(await failure(port)).toMatchObject({ code: 'RegressionGateFailed', details: { failedRuns } });
    expect((await status()).blockers).toEqual([expect.stringContaining('failed 3 times')]);
    const before = await project.bytes();
    expect(await failure(port)).toMatchObject({ code: 'RegressionGateBlocked' });
    expect(await project.bytes()).toBe(before);
    expect(port.requests).toHaveLength(3);

    expect(await failure(port, { resume: true })).toMatchObject({ code: 'RegressionGateFailed', details: { failedRuns: 1 } });
    expect((await status()).blockers).toEqual([]);
    await expect(call(passing())).resolves.toMatchObject({ regression: 'passed' });
    expect((await project.gates()).regression.failed_runs).toBe(0);
  });

  it('should accept caller evidence only in self-reported mode, with its source', async () => {
    await project.feature();
    const evidence = { command: COMMAND.join(' '), exitCode: 0, summary: '12 passed, token=s3cret' };
    const port = passing();
    const before = await project.bytes();
    expect(await failure(port, { evidence })).toMatchObject({ code: 'SelfReportedEvidenceRejected' });
    expect(await failure(port, { evidence: { ...evidence, command: 'npm test' } }, { env: SELF_REPORTED })).toMatchObject({ code: 'InvalidParams' });
    expect(await project.bytes()).toBe(before);
    expect(await failure(port, { evidence: { ...evidence, exitCode: 1 } }, { env: SELF_REPORTED })).toMatchObject({ code: 'RegressionGateFailed', details: { observed: { exitCode: 1 } } });

    await expect(call(port, { evidence }, { env: SELF_REPORTED })).resolves.toMatchObject({ regression: 'passed' });
    const { pass } = (await project.gates()).regression;
    expect(pass).toMatchObject({ argv: COMMAND, exit_code: 0, source: 'caller', output_excerpt: expect.stringContaining('12 passed') });
    expect(pass.output_excerpt).not.toContain('s3cret');
    expect(port.requests).toHaveLength(0);
    await expect(call(port, {}, { env: SELF_REPORTED })).resolves.toMatchObject({ regression: 'passed' });
    expect((await project.gates()).regression.pass.source).toBe('engine');
  });

  it('should store nothing when no command is configured, a task is open, or the map has no e2e case', async () => {
    const port = passing();
    await project.feature('open', { open: true });
    await project.feature('none', { cases: false });
    await project.feature();
    await project.write('.spec/sdd-config.json', '{}');
    const bytes = () => Promise.all(['one', 'open', 'none'].map((name) => project.bytes(name)));
    const before = await bytes();
    expect(await failure(port)).toMatchObject({ code: 'RegressionCommandMissing', message: expect.stringContaining('evidence.regressionCommand') });
    expect(await failureOf(call(port, {}, {}, 'open'))).toMatchObject({ code: 'TaskDependencyIncomplete' });
    expect(await call(port, {}, {}, 'none')).toMatchObject({ regression: 'not-applicable', gateRevision: 1 });
    expect(await bytes()).toEqual(before);
    expect(port.requests).toHaveLength(0);
  });

  it('should check the gate revision before the run and again before the write', async () => {
    await project.feature();
    const port = passing();
    expect(await failure(port, { expectedGateRevision: 9 })).toMatchObject({ code: 'RevisionConflict' });
    expect(await failure(port, { expectedGateRevision: undefined })).toMatchObject({ code: 'InvalidParams' });
    expect(port.requests).toHaveLength(0);
    const racing = new ActingPort([async () => { await project.storeGates({ revision: 5, last_action: 5 }); return exited('PASS\n', 0); }]);
    expect(await failure(racing)).toMatchObject({ code: 'RevisionConflict' });
    expect((await project.gates())).not.toHaveProperty('regression');
    const observing = new ActingPort([async () => { await project.storeGates({ revision: 6, last_action: 5 }); return exited('PASS\n', 0); }]);
    await expect(call(observing)).resolves.toMatchObject({ regression: 'passed', gateRevision: 7 });
  });

  it('should run one evidence command at a time for one feature', async () => {
    await project.feature();
    let running = 0;
    let most = 0;
    const port = new ActingPort([async () => {
      running += 1; most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 100));
      running -= 1;
      return exited('PASS\n', 0);
    }]);
    const results = await Promise.allSettled([call(port), call(port)]);
    expect(results.map(({ status: state }) => state).sort()).toEqual(['fulfilled', 'rejected']);
    expect(most).toBe(1);
  });

  it.each<[string, (git: SwitchableGit) => ActingPort, boolean]>([
    ['never', () => passing(), false],
    ['only before the run', (git) => new ActingPort([async () => { git.available = false; return exited('PASS\n', 0); }]), true],
    ['only after the run', (git) => new ActingPort([async () => { git.available = true; return exited('PASS\n', 0); }]), false],
  ])('should give the pass no identity when git answers %s', async (_name, portOf, available) => {
    await project.feature();
    const git = new SwitchableGit();
    git.available = available;
    await expect(call(portOf(git), {}, { git })).resolves.toMatchObject({ regression: 'passed' });
    expect((await project.gates()).regression.pass.subject).toBe('unavailable#1');
  });
});
