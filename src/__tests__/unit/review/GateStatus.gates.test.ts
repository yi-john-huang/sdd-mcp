import { ContextCompactionService } from '../../../application/services/ContextCompactionService';
import { applyGateChange, type GateView } from '../../../application/services/GateCompletion';
import { observationOf } from '../../../application/services/ChangeIdentity';
import { GateService } from '../../../application/services/GateService';
import { gateNextAction, gateProgress } from '../../../application/services/GateStatus';
import { newCycle } from '../../../application/services/ReviewCycle';
import { initialReviewGates, type ReviewCycleRecord, type ReviewGates } from '../../../application/services/ReviewGateState';
import type { TreeBinding } from '../../../domain/types';
import type { GitPort, ProcessPort } from '../../../domain/ports';
import { exited } from '../workflow/evidence-harness';
import { ActingPort, COMMAND, failureOf, GatedProject, passing, SwitchableGit, TEST_FILE, type Json } from './gated-project';

const A = 'a'.repeat(64);
const C1 = '1'.repeat(64);
const bound = (sha256: string): TreeBinding => ({ status: 'bound', sha256, head: null, prefix: '' });
const lost: TreeBinding = { status: 'unavailable', reason: 'not-a-git-repo' };
type Step = 'task' | 'fix' | 'pass' | 'confirm';
const permutations = (steps: Step[]): Step[][] => (steps.length < 2 ? [steps] : steps.flatMap((step) => permutations(steps.filter((other) => other !== step)).map((rest) => [step, ...rest])));

describe('the status of the gates and the completion rule', () => {
  const orders = permutations(['task', 'fix', 'pass', 'confirm']);
  const environments: Array<[string, TreeBinding, boolean]> = [['a bound tree', bound(A), true], ['no git repository', lost, true], ['no git repository and zero e2e cases', lost, false]];
  it.each(environments.flatMap(([name, tree, hasCases]) => orders.map((steps) => [`${name}: ${steps.join(', ')}`, tree, hasCases, steps] as const)))('should agree with %s', (_name, tree, hasCases, steps) => {
    const observed = observationOf(undefined, tree, C1);
    const cycle: ReviewCycleRecord = { ...newCycle(1), state: 'human-decided' };
    const gates: ReviewGates = { ...initialReviewGates(), revision: 20, last_action: 20, observed: observed.observed, cycles: { code: [cycle] } };
    let revision = 1;
    steps.forEach((step, index) => {
      const record = { subject: observed.subject, order: index + 1, implementation_revision: revision };
      if (step === 'task') revision += 1;
      if (step === 'fix') cycle.fixes.F1 = { check: { order: index + 1, identity: A, argv_sha256: C1 } };
      if (step === 'pass') gates.regression = { failed_runs: 0, pass: { argv: COMMAND, ...record } };
      if (step === 'confirm') cycle.confirmation = record;
    });
    const view: GateView = { tree, commandSha256: C1, command: COMMAND, hasCases, missing: [], implementationRevision: revision };
    const completes = applyGateChange(gates, view, () => undefined).completed !== undefined;
    const { code, regression } = gateProgress(gates, view) ?? {};
    expect(gateNextAction(gates, view)?.kind === 'finish-gates').toBe(completes);
    expect(code?.gate === 'satisfied' && ['passed', 'not-applicable'].includes(regression as string)).toBe(completes);
    if (steps.join() === 'task,fix,pass,confirm') expect(completes).toBe(true);
  });
});

describe('the status of a gated feature after the last task', () => {
  let project: GatedProject;
  const call = async (action: string, fields: Json = {}, options: { port?: ProcessPort; git?: GitPort } = {}) => {
    const engine = project.engine({ ...options, port: options.port ?? passing() });
    return new GateService(engine, project.fileSystem).execute({ projectRoot: project.root, featureName: 'one', action, expectedGateRevision: (await project.gates()).revision, ...fields });
  };
  const status = (git?: GitPort): Promise<Json> => project.engine(git ? { git } : {}).getFeatureStatus({ projectRoot: project.root, featureName: 'one' }) as Promise<Json>;
  const storeReview = async (fields: Json) => project.storeGates({ cycles: { code: [{ ...newCycle(1), reviewers: [{ name: 'astra', model: 'gpt-6.3-astra', status: 'active', last_verdict_round: 1 }], rounds: 1, ...fields }] } });
  const passSubject = async (): Promise<string> => (await project.gates()).regression.pass.subject;

  beforeEach(async () => { project = await GatedProject.create(); });
  afterEach(() => project.remove());

  it('should name each gate in turn, with its state and its guide', async () => {
    await project.feature();
    expect(await status()).toMatchObject({ nextAction: { kind: 'regression-gate' }, gates: { regression: 'pending', code: { state: 'not-started', round: 0, gate: 'open' } }, guide: expect.stringContaining('Regression gate') });
    await call('regression', {}, { port: new ActingPort([exited('1 failed\n', 1)]) }).catch(() => undefined);
    expect(await status()).toMatchObject({ nextAction: { kind: 'regression-gate' }, gates: { regression: 'failed' }, blockers: [] });
    await project.storeGates({ regression: { failed_runs: 3 } });
    expect(await status()).toMatchObject({ gates: { regression: 'blocked' }, blockers: [expect.stringContaining('3 times')] });
    await call('regression', { resume: true });
    expect(await status()).toMatchObject({ nextAction: { kind: 'code-review', round: 1 }, gates: { regression: 'passed' }, guide: expect.stringContaining('Code review gate') });

    const subject = await passSubject();
    await storeReview({ state: 'in-review', round_open: true, rounds: 2, subject, dispatched: ['astra'] });
    expect(await status()).toMatchObject({ nextAction: { kind: 'code-review', round: 2 }, guide: expect.stringContaining('Dispatch') });
    await storeReview({ state: 'in-review', rounds: 2, subject });
    expect(await status()).toMatchObject({ nextAction: { kind: 'code-review', round: 3 } });
    await storeReview({ state: 'consensus', subject, approvals: { astra: subject } });
    expect(await status()).toMatchObject({ phase: 'implementation', nextAction: { kind: 'finish-gates' }, gates: { regression: 'passed', code: { gate: 'satisfied' } }, guide: expect.stringContaining('Completion') });
    expect((await status()).gates).not.toHaveProperty('completed');

    await project.remove(TEST_FILE);
    expect(await status()).toMatchObject({ nextAction: { kind: 'regression-gate' }, gates: { regression: 'stale', missingTestFiles: [TEST_FILE] } });
  });

  it('should show the gates before the last task, and the stored record after the completion', async () => {
    await project.feature('one', { open: true, cases: false });
    expect(await status()).toMatchObject({ nextAction: { kind: 'continue-task' }, gates: { regression: 'not-applicable', code: { state: 'not-started', gate: 'open' } } });
    await project.remove('.spec/specs/one');
    await project.feature('one', { cases: false });
    const { observed } = (await status(), await project.gates());
    await storeReview({ state: 'consensus', subject: `${observed.identity}#1`, approvals: { astra: `${observed.identity}#1` } });
    await call('finish');
    const before = await project.bytes();
    await project.write('src/order.ts', 'later');
    expect(await status()).toMatchObject({ phase: 'implementation-completed', nextAction: { kind: 'complete' }, gates: { regression: 'not-applicable', completed: { code_review: 'consensus' } } });
    expect(await project.bytes()).toBe(before);
  });

  it('should save a new observation one time, with T18 in the same write', async () => {
    await project.feature();
    await call('regression');
    const subject = await passSubject();
    await storeReview({ state: 'consensus', subject, approvals: { astra: subject } });
    const saved = await project.bytes();
    expect(await status()).toMatchObject({ gates: { regression: 'passed', code: { state: 'consensus' } } });
    expect(await project.bytes()).toBe(saved);

    await project.write('src/order.ts', 'edited');
    const { gateRevision } = (await status()).gates;
    const gates = await project.gates();
    expect(gates).toMatchObject({ observed: { epoch: 2 }, cycles: { code: [{ state: 'in-review' }] } });
    expect(gates.revision).toBe(gateRevision);
    expect(gates.last_action).toBeLessThan(gates.revision);
    const bytes = await project.bytes();
    expect(await status()).toMatchObject({ nextAction: { kind: 'regression-gate' }, gates: { regression: 'stale', code: { state: 'in-review', gate: 'open' } } });
    expect(await project.bytes()).toBe(bytes);
  });

  it('should keep the state and write nothing during a git failure, and give the reason', async () => {
    await project.feature();
    await call('regression');
    const subject = await passSubject();
    await storeReview({ state: 'consensus', subject, approvals: { astra: subject } });
    const git = new SwitchableGit();
    git.available = false;
    const before = await project.bytes();
    expect(await status(git)).toMatchObject({ nextAction: { kind: 'regression-gate' }, gates: { regression: 'stale', identityUnavailable: 'not-a-git-repo', code: { state: 'consensus', gate: 'stale' } } });
    expect(await project.bytes()).toBe(before);
    expect(await status()).toMatchObject({ nextAction: { kind: 'finish-gates' } });
    expect(await project.bytes()).toBe(before);
  });

  it('should show valid records without a tree as satisfied', async () => {
    await project.remove();
    project = await GatedProject.create({ git: false });
    await project.feature();
    await call('regression');
    const { revision } = await project.gates();
    await project.storeGates({ revision: revision + 1, last_action: revision + 1 });
    await storeReview({ state: 'human-decided', confirmation: { subject: 'unavailable#1', order: revision + 1, implementation_revision: 4 } });
    expect(await status()).toMatchObject({ nextAction: { kind: 'finish-gates' }, gates: { regression: 'passed', identityUnavailable: 'git-unavailable', code: { gate: 'satisfied' } } });
  });

  it('should show the stored state in the list, with no tree observation and no write', async () => {
    await project.feature();
    await call('regression');
    await project.write('src/order.ts', 'edited');
    const before = await project.bytes();
    const git = new SwitchableGit();
    const run = jest.spyOn(git, 'run');
    const [listed] = await project.engine({ git }).listFeatureStatuses({ projectRoot: project.root }) as Json[];
    expect(listed).toMatchObject({ nextAction: { kind: 'code-review', round: 1 }, gates: { regression: 'passed' } });
    expect(run).not.toHaveBeenCalled();
    expect(await project.bytes()).toBe(before);
  });

  it('should not make a running call fail, and a repeated call should fail', async () => {
    await project.feature();
    const during = new ActingPort([async () => { await status(); return exited('PASS\n', 0); }]);
    const expectedGateRevision = (await project.gates()).revision;
    await expect(call('regression', { expectedGateRevision }, { port: during })).resolves.toMatchObject({ regression: 'passed' });
    expect(await failureOf(call('regression', { expectedGateRevision }))).toMatchObject({ code: 'RevisionConflict' });
  });

  it('should return the error of a failed write and no gate state', async () => {
    await project.feature();
    const failing = project.engine();
    jest.spyOn(project.fileSystem, 'writeFileAtomic').mockRejectedValue(new Error('disk full'));
    await expect(failing.getFeatureStatus({ projectRoot: project.root, featureName: 'one' })).rejects.toThrow('disk full');
  });

  it('should give new context after the completion, and not `not-modified`', async () => {
    await project.feature('none', { cases: false });
    const contexts = new ContextCompactionService(project.fileSystem, { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined });
    const load = (ifNoneMatch?: string) => contexts.loadContext({ projectRoot: project.root, featureName: 'none', mode: 'compact', ...(ifNoneMatch ? { ifNoneMatch } : {}) });
    const before = await load();
    expect(before.content).toContain('Settle the gate that sdd-status names');
    expect((await load(before.fingerprint)).cacheStatus).toBe('not-modified');
    await project.storeGates({ completed: { identity: 'unavailable', regression: 'not-applicable', code_review: 'human' } }, 'none');
    const after = await load(before.fingerprint);
    expect(after.cacheStatus).not.toBe('not-modified');
    expect(after.content).toContain('Implementation is complete.');
  });

  it('should name a gate, and not the completion, after the last task record and in the handoff', async () => {
    await project.feature('one', { open: true });
    const engine = project.engine({ env: { SDD_EVIDENCE_MODE: 'self-reported' } });
    const last = await engine.recordTaskProgress({
      projectRoot: project.root, featureName: 'one', taskNumber: '1.1', action: 'complete', expectedRevision: 3, evidence: { command: 'jest', exitCode: 0, summary: 'pass' }, affectedArtifacts: ['src/order.ts'],
    });
    expect(last).toMatchObject({ nextAction: { kind: 'regression-gate' }, guide: expect.stringContaining('Regression gate') });
    expect(await engine.beginImplementation({ projectRoot: project.root, featureName: 'one' })).toMatchObject({ nextAction: { kind: 'regression-gate' } });
    expect(await project.read('.spec/specs/one/context/handoff.md')).toContain('Settle the gate that sdd-status names');
    await project.feature('none', { cases: false });
    expect(await engine.beginImplementation({ projectRoot: project.root, featureName: 'none' })).toMatchObject({ nextAction: { kind: 'code-review', round: 1 } });
  });
});
