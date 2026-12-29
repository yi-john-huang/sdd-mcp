import { observationOf } from '../../../application/services/ChangeIdentity';
import { regressionCommandSha256, resolveEvidenceSettings } from '../../../application/services/EvidenceSettings';
import { GateService, type GateRequest } from '../../../application/services/GateService';
import { readProjectConfig } from '../../../application/services/ProjectConfig';
import { newCycle } from '../../../application/services/ReviewCycle';
import { observeTree } from '../../../application/services/WorkingTreeFingerprint';
import type { GitPort, ProcessPort } from '../../../domain/ports';
import { NodeGitAdapter } from '../../../infrastructure/adapters/NodeGitAdapter';
import { exited } from '../workflow/evidence-harness';
import { ActingPort, COMMAND, failureOf, GatedProject, passing, SwitchableGit, TEST_FILE, type Json } from './gated-project';

const OTHER = ['npm', 'test'];
const reviewer = { name: 'astra', model: 'gpt-6.3-astra', status: 'active', last_verdict_round: 1 };

describe('the completion of a gated feature', () => {
  let project: GatedProject;
  const call = async (action: string, fields: Partial<GateRequest> & { git?: GitPort; port?: ProcessPort } = {}, featureName = 'one') => {
    const { git, port, ...request } = fields;
    const engine = project.engine({ ...(git ? { git } : {}), port: port ?? passing() });
    return new GateService(engine, project.fileSystem).execute({ projectRoot: project.root, featureName, action, expectedGateRevision: (await project.gates(featureName)).revision, ...request });
  };
  const status = (feature = 'one') => project.engine().getFeatureStatus({ projectRoot: project.root, featureName: feature });

  /** The subject key of the content as it is now, for a feature with the saved observation. */
  async function currentSubject(feature = 'one'): Promise<string> {
    const settings = resolveEvidenceSettings({}, await readProjectConfig(project.root));
    const tree = await observeTree(project.hasGit ? new NodeGitAdapter() : undefined, project.root, undefined, { strict: true });
    return observationOf((await project.gates(feature)).observed, tree, regressionCommandSha256(settings)).subject;
  }
  const consensus = (subject: string, fields: Json = {}): Json => ({ ...newCycle(1), state: 'consensus', rounds: 1, subject, reviewers: [reviewer], approvals: { astra: subject }, ...fields });
  /** Stores a code cycle by hand, as the review tool would after its last call. */
  const storeReview = (cycle: Json, feature = 'one') => project.storeGates({ cycles: { code: [cycle] } }, feature);
  const confirmed = (subject: string, order: number): Json => ({ ...newCycle(1), state: 'human-decided', confirmation: { subject, order, implementation_revision: 4 } });
  const code = async (feature = 'one'): Promise<Json> => (await project.gates(feature)).cycles.code.at(-1);
  const stored = async (feature = 'one') => { const { phase, review_gates: { completed } } = await project.spec(feature); return { phase, completed }; };
  const OPEN = { phase: 'implementation', completed: undefined };

  afterEach(() => project.remove());

  describe('with a git repository', () => {
    beforeEach(async () => { project = await GatedProject.create(); });

    it('should complete with finish when both gates are valid for the same content', async () => {
      await project.feature();
      expect(await call('regression')).not.toHaveProperty('completed');
      await storeReview(consensus(await currentSubject()));
      expect(await stored()).toEqual(OPEN);
      expect(await call('finish')).toMatchObject({ action: 'finish', completed: true, guide: expect.any(String) });
      const { observed } = await project.gates();
      expect(await stored()).toEqual({ phase: 'implementation-completed', completed: { identity: observed.identity, regression: 'passed', code_review: 'consensus', at: expect.any(String) } });
      expect(await status()).toMatchObject({ phase: 'implementation-completed', blockers: [] });
    });

    it('should complete in the same write as the regression pass when the human confirmed before', async () => {
      await project.feature();
      await call('regression');
      await storeReview(confirmed(await currentSubject(), (await project.gates()).revision));
      const port = new ActingPort([exited('1 failed\n', 1), exited('PASS\n', 0)]);
      expect(await failureOf(call('regression', { port }))).toMatchObject({ code: 'RegressionGateFailed' });
      expect(await stored()).toEqual(OPEN);
      expect(await call('regression', { port })).toMatchObject({ regression: 'passed', completed: true });
      expect((await stored()).completed).toMatchObject({ regression: 'passed', code_review: 'human' });
    });

    it('should name each open condition and store nothing', async () => {
      await project.feature();
      const conditions = async (git?: GitPort) => {
        const before = await project.bytes();
        const error = await failureOf(call('finish', git ? { git } : {}));
        expect(await project.bytes()).toBe(before);
        expect(error?.code).toBe('GateNotSatisfied');
        return (error?.details?.conditions as Json[]).map(({ gate, missing }) => (missing ? [gate, ...missing] : gate));
      };
      expect(await conditions()).toEqual(['regression', 'code-review']);
      await call('regression');
      expect(await conditions()).toEqual(['code-review']);
      const subject = await currentSubject();
      for (const state of ['in-review', 'awaiting-choice', 'escalated', 'human-decided']) {
        await storeReview({ ...consensus(subject), state });
        expect(await conditions()).toEqual(['code-review']);
      }
      await storeReview(consensus(`${'0'.repeat(64)}#1`));
      expect(await conditions()).toEqual(['code-review']);
      await storeReview(consensus(subject));
      const git = new SwitchableGit();
      git.available = false;
      expect(await conditions(git)).toEqual(['regression', 'code-review']);
      await project.write('src/order.ts', 'edited');
      expect(await conditions()).toEqual(['regression', 'code-review']);
    });

    it('should wait for a deleted test file that git ignores, and complete after it is restored', async () => {
      await project.write('.gitignore', '*.e2e.test.ts\n');
      project.git('rm', '-q', '--cached', TEST_FILE);
      project.commit();
      await project.feature();
      await call('regression');
      await project.remove(TEST_FILE);
      await storeReview(consensus(await currentSubject()));
      expect(await failureOf(call('finish'))).toMatchObject({ code: 'GateNotSatisfied', details: { conditions: [{ gate: 'regression', missing: [TEST_FILE] }] } });
      expect(await stored()).toEqual(OPEN);
      await project.write(TEST_FILE, 'test\n');
      expect(await call('finish')).toMatchObject({ completed: true });
    });

    it('should complete a feature with zero e2e cases after git returns', async () => {
      await project.feature('one', { cases: false });
      await storeReview(consensus(await currentSubject()));
      const git = new SwitchableGit();
      git.available = false;
      expect(await failureOf(call('finish', { git }))).toMatchObject({ code: 'GateNotSatisfied', details: { conditions: [{ gate: 'code-review' }] } });
      git.available = true;
      expect(await call('finish', { git })).toMatchObject({ completed: true });
      expect((await stored()).completed).toMatchObject({ regression: 'not-applicable', code_review: 'consensus' });
    });

    it('should keep the completion final after a consensus in round 5 and a later edit', async () => {
      await project.feature();
      await call('regression');
      await storeReview(consensus(await currentSubject(), { rounds: 5 }));
      await call('finish');
      const gates = await project.gates();
      const bytes = await project.bytes();
      await project.write('src/order.ts', 'edited after completion');

      expect(await status()).toMatchObject({ phase: 'implementation-completed', nextAction: { kind: 'complete' }, verificationDrift: { taskNumber: '1.1' } });
      for (const action of ['regression', 'finish']) expect(await failureOf(call(action))).toMatchObject({ code: 'FeatureCompleted' });
      expect(await call('set-command', { command: OTHER })).toMatchObject({ changed: true });
      expect(JSON.parse(await project.read('.spec/sdd-config.json')).evidence).toMatchObject({ regressionCommand: OTHER, regressionCommandChanges: 2 });
      expect(await project.bytes()).toBe(bytes);
      expect(await project.gates()).toEqual(gates);
    });

    it('should not see the lock of another set-command call as a change of the content', async () => {
      await project.feature();
      await status();
      const before = await project.bytes();
      const { readFile } = project.fileSystem;
      let looks = 0;
      let subjectDuringLock = '';
      jest.spyOn(project.fileSystem, 'readFile').mockImplementation(async (file: string) => {
        // The second read of the config happens while the call holds its lock.
        if (file.endsWith('sdd-config.json') && (looks += 1) === 2) subjectDuringLock = await currentSubject();
        return readFile.call(project.fileSystem, file);
      });
      expect(await call('set-command', { command: COMMAND })).toMatchObject({ changed: false });
      expect(subjectDuringLock).toMatch(/^[a-f0-9]{64}#1$/);
      expect(await project.bytes()).toBe(before);
    });

    it('should check the gate revision and the tasks before finish', async () => {
      await project.feature('open', { open: true });
      expect(await failureOf(call('finish', {}, 'open'))).toMatchObject({ code: 'TaskDependencyIncomplete' });
      expect(await failureOf(call('finish', { expectedGateRevision: 40 }, 'open'))).toMatchObject({ code: 'RevisionConflict' });
    });

    it.each<[string, number, string]>([['a passed', 0, 'in-review'], ['a failed', 1, 'in-review'], ['a passed', 0, 'escalated'], ['a failed', 1, 'escalated']])('should end a consensus in the write of %s run (exit %i) after an edit: %s', async (_name, exitCode, state) => {
      await project.feature();
      await call('regression');
      await storeReview(consensus(await currentSubject(), { rounds: state === 'escalated' ? 5 : 1 }));
      await project.write('src/order.ts', 'edited');
      await call('regression', { port: new ActingPort([exited('out\n', exitCode)]) }).catch(() => undefined);
      expect(await code()).toMatchObject({ state });
      expect((await project.gates()).observed.epoch).toBe(2);
      expect(await stored()).toEqual(OPEN);
    });
  });

  it.each([true, false])('should end a consensus in the write of set-command with another argv only (git: %s)', async (git) => {
    project = await GatedProject.create({ git });
    await project.feature();
    await call('regression');
    await storeReview(consensus(git ? await currentSubject() : `${'a'.repeat(64)}#1`));
    const before = await project.bytes();
    expect(await call('set-command', { command: COMMAND })).toMatchObject({ changed: false });
    expect(await project.bytes()).toBe(before);

    const { gateRevision } = await call('set-command', { command: OTHER });
    const gates = await project.gates();
    expect(gates).toMatchObject({ revision: gateRevision, observed: { epoch: 2 }, regression: { failed_runs: 0 } });
    expect(gates.regression).not.toHaveProperty('pass');
    expect(await code()).toMatchObject({ state: 'in-review' });
    expect(await failureOf(call('finish'))).toMatchObject({ code: 'GateNotSatisfied', details: { conditions: [{ gate: 'regression' }, { gate: 'code-review' }] } });
  });

  it('should complete with no git repository through a pass and a later confirmation', async () => {
    project = await GatedProject.create({ git: false });
    await project.feature();
    await call('regression');
    const { revision } = await project.gates();
    await storeReview(confirmed('unavailable#1', revision));
    expect(await failureOf(call('finish'))).toMatchObject({ code: 'GateNotSatisfied', details: { conditions: [{ gate: 'code-review' }] } });
    await project.storeGates({ revision: revision + 1, last_action: revision + 1 });
    await storeReview(confirmed('unavailable#1', revision + 1));
    expect(await call('finish')).toMatchObject({ completed: true });
    expect((await stored()).completed).toMatchObject({ identity: 'unavailable', regression: 'passed', code_review: 'human' });
  });
});
