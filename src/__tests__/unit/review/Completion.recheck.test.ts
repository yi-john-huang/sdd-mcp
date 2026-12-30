import { symlink, writeFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GateService, type GateRequest, type GateResult } from '../../../application/services/GateService';
import { ReviewRoundService, type ReviewRoundRequest, type ReviewRoundResult } from '../../../application/services/ReviewRoundService';
import type { GitPort, ProcessPort } from '../../../domain/ports';
import { exited } from '../workflow/evidence-harness';
import { ActingPort, COMMAND, failureOf, GatedProject, passing, SwitchableGit, TEST_FILE, type Json } from './gated-project';

/** The completion is final, so it counts only what is true directly before its write. */
describe('the check directly before the completion', () => {
  let project: GatedProject;
  interface Ports { readonly git?: GitPort; readonly port?: ProcessPort }
  const gate = async (action: string, fields: Partial<GateRequest> & Ports = {}, featureName = 'one'): Promise<GateResult> => {
    const { git, port, ...request } = fields;
    return new GateService(project.engine({ port: port ?? passing(), ...(git ? { git } : {}) }), project.fileSystem)
      .execute({ projectRoot: project.root, featureName, action, expectedGateRevision: (await project.gates(featureName)).revision, ...request });
  };
  const round = async (action: string, fields: Partial<ReviewRoundRequest> & Ports = {}): Promise<ReviewRoundResult> => {
    const { git, port: _port, ...request } = fields;
    return new ReviewRoundService(project.engine(git ? { git } : {}), project.fileSystem)
      .execute({ projectRoot: project.root, featureName: 'one', type: 'code', action, expectedGateRevision: (await project.gates()).revision, ...request });
  };
  const status = () => project.engine().getFeatureStatus({ projectRoot: project.root, featureName: 'one' });
  const code = async (): Promise<Json> => (await project.gates()).cycles.code.at(-1);
  const open = () => round('open', { authors: [{ model: 'claude-opus-5-6', source: 'session' }], reviewers: [{ name: 'astra', model: 'gpt-6.3-astra' }] });
  const approve = async (ports: Ports = {}) => {
    const { rounds, subject } = await code();
    const verdict = JSON.stringify({ reviewer: 'astra', type: 'code', round: rounds, subject: { change_identity: subject.split('#')[0] }, result: 'approve', complete: true, findings: [], answers: [] });
    return round('record', { verdicts: [{ reviewer: 'astra', verdict }], ...ports });
  };
  const confirm = async () => round('decide', { humanReview: true, confirm: (await round('summary')).changeIdentity as string });
  /** Runs `action` one time, directly after the write of the first file whose name ends with `ending`. */
  const afterWriteOf = (ending: string, action: () => Promise<unknown>): void => {
    const write = project.fileSystem.writeFileAtomic.bind(project.fileSystem);
    let done = false;
    jest.spyOn(project.fileSystem, 'writeFileAtomic').mockImplementation(async (file, content) => {
      await write(file, content);
      if (done || !file.endsWith(ending)) return;
      done = true;
      await action();
    });
  };
  const notComplete = async () => {
    const { phase, review_gates: gates } = await project.spec();
    expect([phase, gates.completed]).toEqual(['implementation', undefined]);
  };

  beforeEach(async () => { project = await GatedProject.create(); await project.feature(); });
  afterEach(async () => { jest.restoreAllMocks(); await project.remove(); });

  it('should not complete with finish when a file changes before the feature lock', async () => {
    await gate('regression');
    await open();
    const git = new SwitchableGit();
    git.available = false;
    expect(await approve({ git })).toMatchObject({ state: 'consensus' });
    const engine = project.engine();
    const locked = engine.withGatedFeature.bind(engine);
    jest.spyOn(engine, 'withGatedFeature').mockImplementation(async (request, action) => { await project.write('src/order.ts', 'edited'); return locked(request, action); });
    const finish = new GateService(engine, project.fileSystem).execute({ projectRoot: project.root, featureName: 'one', action: 'finish', expectedGateRevision: (await project.gates()).revision });
    expect(await failureOf(finish)).toMatchObject({ code: 'GateNotSatisfied' });
    await notComplete();
  });

  it.each<[string, () => Promise<unknown>]>([
    ['a source file changes', () => project.write('src/order.ts', 'edited')],
    ['a mapped test file disappears', () => project.remove(TEST_FILE)],
  ])('should not complete with the last verdict when %s during the write of the record', async (_name, change) => {
    await gate('regression');
    await open();
    afterWriteOf('-verdicts.json', change);
    const result = await approve();
    expect(result).not.toHaveProperty('completed');
    expect(result.changeIdentity).toBe((await project.gates()).observed.identity);
    expect((await code()).state).toBe('in-review');
    await notComplete();
    expect((await status()).nextAction).toMatchObject({ kind: 'regression-gate' });
  });

  it('should not complete when another feature changes the command during the write of the record', async () => {
    await project.engine().initializeFeature({ projectRoot: project.root, featureName: 'two', description: 'x', language: 'en' });
    await gate('regression');
    await open();
    afterWriteOf('-verdicts.json', () => gate('set-command', { command: ['npm', 'test'] }, 'two'));
    expect(await approve()).not.toHaveProperty('completed');
    await notComplete();
  });

  it('should still complete with the last verdict when nothing changes', async () => {
    await gate('regression');
    await open();
    expect(await approve()).toMatchObject({ state: 'consensus', completed: true });
  });

  it.each<[string, (file: string) => Promise<void>]>([
    ['deleted', (file) => project.remove(file)],
    ['changed', (file) => project.write(file, '{}\n')],
  ])('should not run a gate when a record of the code review is %s, until a new cycle starts', async (_name, damage) => {
    await confirm();
    const { events } = await code();
    await damage(`.spec/specs/one/${events.find(({ kind }: Json) => kind === 'confirm').file}`);
    const before = await project.bytes();
    const port = passing();
    for (const action of ['regression', 'finish']) expect(await failureOf(gate(action, { port }))).toMatchObject({ code: 'ReviewRoundConflict' });
    expect(await failureOf(gate('set-command', { command: ['npm', 'test'] }))).toMatchObject({ code: 'ReviewRoundConflict' });
    expect(port.requests).toHaveLength(0);
    expect(await project.bytes()).toBe(before);
    expect(JSON.parse(await project.read('.spec/sdd-config.json')).evidence.regressionCommand).toEqual(COMMAND);
    await round('start-cycle', { instruction: 'Start again.' });
    expect(await gate('regression')).toMatchObject({ regression: 'passed' });
    await notComplete();
  });

  it('should not complete when a record disappears during the regression run', async () => {
    await confirm();
    const { events } = await code();
    const port = new ActingPort([async () => { await project.remove(`.spec/specs/one/${events[0].file}`); return exited('PASS\n', 0); }]);
    expect(await failureOf(gate('regression', { port }))).toMatchObject({ code: 'ReviewRoundConflict' });
    await notComplete();
  });

  it('should end a confirmation when the regression command restores the confirmed content', async () => {
    const confirmed = await project.read('src/order.ts');
    await confirm();
    await project.write('src/order.ts', 'edited');
    const port = new ActingPort([async () => { await project.write('src/order.ts', confirmed); return exited('PASS\n', 0); }]);
    expect(await failureOf(gate('regression', { port }))).toMatchObject({ code: 'RegressionGateFailed', details: { changedPaths: ['src/order.ts'] } });
    expect((await project.gates()).observed.epoch).toBe(3);
    expect(await gate('regression')).not.toHaveProperty('completed');
    await notComplete();
  });

  it('should end a confirmation when the command changed and came back while git was not available', async () => {
    const config = await project.read('.spec/sdd-config.json');
    await confirm();
    await project.write('.spec/sdd-config.json', JSON.stringify({ evidence: { regressionCommand: ['npm', 'test'], regressionCommandChanges: 1 } }));
    const git = new SwitchableGit();
    git.available = false;
    const port = new ActingPort([async () => { await project.write('.spec/sdd-config.json', config); git.available = true; return exited('PASS\n', 0); }]);
    expect(await failureOf(gate('regression', { git, port }))).toMatchObject({ code: 'RegressionGateFailed' });
    expect((await project.gates()).observed.epoch).toBe(3);
    expect(await gate('regression')).not.toHaveProperty('completed');
    await notComplete();
  });

  it('should name the damaged code review in the status, and not a finish that the runtime refuses', async () => {
    await gate('regression');
    await open();
    const git = new SwitchableGit();
    git.available = false;
    await approve({ git });
    expect(await status()).toMatchObject({ nextAction: { kind: 'finish-gates' }, gates: { code: { gate: 'satisfied' } } });
    const { events } = await code();
    await project.remove(`.spec/specs/one/${events[0].file}`);
    expect(await status()).toMatchObject({
      nextAction: { kind: 'code-review', round: 1 }, gates: { code: { gate: 'stale' }, regression: 'passed' }, blockers: [expect.stringContaining('is missing')], guide: expect.stringContaining('Completion'),
    });
  });

  it.each(['one', 'two'])('should end the records of a command when an older config came back and feature %s sets the command again', async (caller) => {
    await project.engine().initializeFeature({ projectRoot: project.root, featureName: 'two', description: 'x', language: 'en' });
    const other = ['npm', 'test'];
    const old = JSON.stringify({ evidence: { regressionCommand: other } });
    await project.write('.spec/sdd-config.json', old);
    await gate('set-command', { command: COMMAND });
    await gate('regression');
    await open();
    await project.write('.spec/sdd-config.json', old);
    await gate('set-command', { command: COMMAND }, caller);
    // The own call drops the pass, and a new pass must not make the old round valid.
    if (caller === 'one') await gate('regression');
    expect(await approve()).not.toHaveProperty('completed');
    await notComplete();
  });

  it('should observe the tree before and after a fix run', async () => {
    const original = await project.read('src/order.ts');
    await round('decide', { humanReview: true, directed: ['Rename the port.'] });
    await project.write('src/order.ts', 'edited');
    const port = new ActingPort([async () => { await project.write('src/order.ts', original); return exited('ok\n', 0); }]);
    await gate('fix-check', { port, command: ['npm', 'run', 'lint'], findings: ['H1'], reason: 'A new name only.' });
    expect((await project.gates()).observed.epoch).toBe(3);
  });

  it('should not count a mapped test file that is a link to a file outside the project', async () => {
    const outside = await mkdtemp(path.join(os.tmpdir(), 'sdd-outside-'));
    try {
      await writeFile(path.join(outside, 'order.test.ts'), 'test\n');
      await project.remove(TEST_FILE);
      await symlink(path.join(outside, 'order.test.ts'), path.join(project.root, TEST_FILE));
      expect(await failureOf(gate('regression'))).toMatchObject({ code: 'RegressionGateFailed', details: { missing: [TEST_FILE] } });
      await project.remove(TEST_FILE);
      await project.write('src/shared.test.ts', 'test\n');
      await symlink('shared.test.ts', path.join(project.root, TEST_FILE));
      expect(await gate('regression')).toMatchObject({ regression: 'passed' });
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  describe('with an ignored test file and an ignored config file', () => {
    beforeEach(async () => {
      await project.remove();
      project = await GatedProject.create();
      await project.write('.gitignore', `${TEST_FILE}\n.spec/sdd-config.json\n`);
      project.git('rm', '-q', '--cached', TEST_FILE, '.spec/sdd-config.json');
      project.commit();
      await project.feature();
      await project.engine().initializeFeature({ projectRoot: project.root, featureName: 'two', description: 'x', language: 'en' });
      await gate('regression');
      await open();
    });

    it.each<[string, () => Promise<unknown>]>([
      ['the mapped test file', () => project.remove(TEST_FILE)],
      ['the command', () => gate('set-command', { command: ['npm', 'test'] }, 'two')],
    ])('should not complete when only %s changes during the write of the record', async (_name, change) => {
      const { identity } = (await project.gates()).observed;
      afterWriteOf('-verdicts.json', change);
      expect(await approve()).not.toHaveProperty('completed');
      expect((await project.gates()).observed.identity).toBe(identity);
      await notComplete();
    });
  });
});
