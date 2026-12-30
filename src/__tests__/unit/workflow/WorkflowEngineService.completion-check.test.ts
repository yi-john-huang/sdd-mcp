import { symlink, unlink } from 'node:fs/promises';
import path from 'node:path';
import { checkClarity } from '../../helpers/message-clarity';
import { failureOf, type Json } from '../review/gated-project';
import { exited, type EngineOptions } from './evidence-harness';
import { A, ActingPort, B, COMMAND, OwnerTaskProject, type OwnerTaskOptions } from './owner-task-project';

const CALLER = { env: { SDD_EVIDENCE_MODE: 'self-reported' } };
const NOT_TDD = 'not-applicable — a measurement' as const;
const VERSION = ['node', '--version'];

describe('the completion of an owner task', () => {
  let own: OwnerTaskProject;
  const start = async (options: OwnerTaskOptions & { git?: boolean } = {}): Promise<void> => { own = await OwnerTaskProject.create({ tdd: NOT_TDD, ...options }); await own.project.write('src/order.ts', 'export const order = 3;\n'); };
  const complete = (argv?: readonly string[], options: EngineOptions = {}, fields: Json = {}): Promise<Json> =>
    own.record('complete', { ...(argv ? { run: { argv } } : {}), affectedArtifacts: ['src/order.ts'], ...fields }, options);
  const refused = async (run: () => Promise<unknown>): Promise<Json> => {
    const before = await own.project.bytes();
    const error = await failureOf(run());
    expect(await own.project.bytes()).toBe(before);
    expect(checkClarity(error!.message, { maxSentences: 2, maxWords: 25 })).toEqual({ ok: true });
    return error!;
  };
  const runs = async (): Promise<Json[]> => (await own.e2e()).runs['1.1'];
  afterEach(() => own.project.remove());

  it('needs a covering run before the completion command runs', async () => {
    await start();
    const port = new ActingPort([exited('v22\n', 0)]);
    expect(await refused(() => complete(VERSION, { port }))).toMatchObject({ code: 'E2ERunMissing', details: { files: [A, B], regressionCommand: COMMAND } });
    expect(await refused(() => complete([...VERSION, A], { port }))).toMatchObject({ code: 'E2ERunMissing' });
    expect(port.requests).toEqual([]);
    await own.run();
    expect(await complete(VERSION, { port })).toMatchObject({ taskState: 'completed' });
    expect(await runs()).toMatchObject([{ argv: COMMAND, files: { [A]: expect.any(String), [B]: expect.any(String) } }]);
    expect((await runs())[0]).not.toHaveProperty('completion');
  });

  it('counts a completion run with a covering form and gives it the longer time limit', async () => {
    await start();
    await own.config({ regressionTimeoutMs: 500_000 });
    await own.run([...COMMAND, '--', A]);
    const port = new ActingPort([exited('PASS\n', 0)]);
    expect(await complete([...COMMAND, B], { port })).toMatchObject({ taskState: 'completed' });
    expect(port.requests[0]).toMatchObject({ timeoutMs: 500_000 });
    expect(await runs()).toMatchObject([{ files: { [A]: expect.any(String) } }, { files: { [B]: expect.any(String) }, completion: true, task_state: 'in-progress', source: 'engine' }]);
  });

  it('never counts the completion run when a verify command is configured', async () => {
    await start();
    await own.config({ verifyCommand: COMMAND });
    const port = new ActingPort([exited('PASS\n', 0)]);
    expect(await refused(() => complete(undefined, { port }))).toMatchObject({ code: 'E2ERunMissing' });
    await own.run();
    expect(await complete(undefined, { port })).toMatchObject({ taskState: 'completed' });
    expect(port.requests[0]!.timeoutMs).not.toBe(550_000);
    expect(await runs()).toHaveLength(1);
  });

  it('names each missing file, also a link to a place outside the project', async () => {
    await start();
    await own.project.remove(A);
    await unlink(path.join(own.project.root, B));
    await symlink('/etc/hostname', path.join(own.project.root, B));
    expect(await refused(() => complete(COMMAND))).toMatchObject({ code: 'E2ETestMissing', details: { missing: [A, B] } });
  });

  it('needs a valid regression command', async () => {
    await start();
    await own.project.write('.spec/sdd-config.json', '{}');
    expect(await refused(() => complete(COMMAND))).toMatchObject({ code: 'RegressionCommandMissing' });
  });

  it.each<[string, () => Promise<unknown>, string[]]>([
    ['a changed test file', () => own.project.write(B, 'changed'), [B]],
    ['another regression command', () => own.config({ regressionCommand: ['npm', 'test'] }), [A, B]],
  ])('does not count a run after %s', async (_name, change, files) => {
    await start({ git: false });
    await own.run();
    await change();
    expect(await refused(() => complete(VERSION))).toMatchObject({ code: 'E2ERunMissing', details: { files } });
  });

  it('does not count a run of an earlier tree, also when the completion command changes a file', async () => {
    await start();
    await own.run();
    const port = new ActingPort([async () => { await own.project.write('src/order.ts', 'changed by the command'); return exited('', 0); }]);
    expect(await refused(() => complete(VERSION, { port }))).toMatchObject({ code: 'E2ERunMissing' });
    expect(port.requests).toHaveLength(1);
    expect(await refused(() => complete(VERSION))).toMatchObject({ code: 'E2ERunMissing' });
    await own.run();
    expect(await complete(VERSION)).toMatchObject({ taskState: 'completed' });
  });

  it('needs a run after GREEN when there is no tree', async () => {
    await start({ git: false, tdd: 'required' });
    await own.run();
    await own.green();
    expect(await refused(() => complete(VERSION))).toMatchObject({ code: 'E2ERunMissing' });
    await own.run();
    expect(await complete(VERSION)).toMatchObject({ taskState: 'completed' });
  });

  it('counts a caller run in self-reported mode only', async () => {
    await start();
    const evidence = (command: string): Json => ({ evidence: { command, exitCode: 0, summary: 'pass' } });
    await own.record('record-e2e', evidence(COMMAND.join(' ')), CALLER);
    expect(await refused(() => complete(VERSION))).toMatchObject({ code: 'E2ERunMissing' });
    expect(await complete(undefined, CALLER, evidence('jest order'))).toMatchObject({ taskState: 'completed' });
    await own.project.remove();
    await start();
    expect(await complete(undefined, CALLER, evidence(`${COMMAND.join(' ')} ${A} ${B}`))).toMatchObject({ taskState: 'completed' });
    expect(await runs()).toMatchObject([{ source: 'caller', completion: true }]);
  });

  it('needs no file and no run for a deferred case', async () => {
    await start();
    await own.project.remove(A);
    await own.record('defer-e2e', { cases: ['E2E-1'], reason: 'It needs task 1.2.' });
    expect(await refused(() => complete(VERSION))).toMatchObject({ code: 'E2ERunMissing', details: { files: [B] } });
    await own.record('defer-e2e', { cases: ['E2E-2'], reason: 'It needs task 1.2.' });
    expect(await complete(VERSION)).toMatchObject({ taskState: 'completed' });
  });

  it('completes a task of a feature with no e2e check as before', async () => {
    await start();
    const { task_e2e: _removed, ...gates } = await own.project.gates();
    await own.project.write('.spec/specs/one/spec.json', `${JSON.stringify({ ...await own.spec(), review_gates: { ...gates, version: 1 } }, null, 2)}\n`);
    expect(await complete(VERSION)).toMatchObject({ taskState: 'completed' });
    expect(await own.project.gates()).toMatchObject({ version: 1 });
  });

  it('shows the runs and the deferred cases in status', async () => {
    await start();
    await own.record('defer-e2e', { cases: ['E2E-2'], reason: 'It needs task 1.2.' });
    await own.run([...COMMAND, A]);
    const status = (): Promise<Json> => own.engine().getFeatureStatus({ projectRoot: own.project.root, featureName: 'one' }) as Promise<Json>;
    const run = { files: [A], argv: [...COMMAND, A], source: 'engine' };
    expect((await status()).gates.taskE2e).toEqual({ deferred: [{ case: 'E2E-2', task: '1.1', reason: 'It needs task 1.2.' }], tasks: { '1.1': [run] } });
    await complete(VERSION);
    expect((await status()).gates.taskE2e.tasks).toEqual({ '1.1': [run] });
  });
});
