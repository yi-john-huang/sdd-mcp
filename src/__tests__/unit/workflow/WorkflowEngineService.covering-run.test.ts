import { createHash } from 'node:crypto';
import { checkClarity } from '../../helpers/message-clarity';
import { failureOf, type Json } from '../review/gated-project';
import { exited } from './evidence-harness';
import { A, ActingPort, B, COMMAND, OTHER, OwnerTaskProject } from './owner-task-project';

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const hashes = { [A]: sha(`test of ${A}\n`), [B]: sha(`test of ${B}\n`) };
const CALLER = { env: { SDD_EVIDENCE_MODE: 'self-reported' } };

describe('the e2e runs of an owner task', () => {
  let own: OwnerTaskProject;
  const refused = async (run: () => Promise<unknown>): Promise<Json> => {
    const before = await own.project.bytes();
    const error = await failureOf(run());
    expect(await own.project.bytes()).toBe(before);
    expect(checkClarity(error!.message, { maxSentences: 2, maxWords: 25 })).toEqual({ ok: true });
    return error!;
  };
  beforeEach(async () => { own = await OwnerTaskProject.create(); });
  afterEach(() => own.project.remove());

  it('starts with the tasks approval, with no run and no deferred case', async () => {
    expect(await own.project.gates()).toMatchObject({ version: 2, task_e2e: { runs: {}, deferred: {} } });
  });

  it('stores a passing run of the regression command with each file', async () => {
    const { implementation: { revision } } = await own.spec();
    const port = new ActingPort([exited('PASS\n', 0)]);
    const result = await own.run(COMMAND, { port });
    expect(result).toMatchObject({ taskNumber: '1.1', taskState: 'in-progress', revision: revision + 1, coveredFiles: [A, B], observed: { exitCode: 0 } });
    expect(port.requests[0]).toMatchObject({ argv: COMMAND });
    const { runs } = await own.e2e();
    expect(runs['1.1']).toEqual([{
      order: expect.any(Number), at: expect.any(String), argv: COMMAND, source: 'engine', files: hashes, tree: expect.stringMatching(/^[a-f0-9]{64}$/), task_state: 'in-progress', output_sha256: expect.any(String), duration_ms: expect.any(Number),
    }]);
    await own.green();
    await own.run([...COMMAND, '--', B]);
    expect((await own.e2e()).runs['1.1']).toMatchObject([{ files: { [A]: hashes[A] } }, { files: { [B]: hashes[B] }, argv: [...COMMAND, '--', B], task_state: 'green-observed' }]);
  });

  it('covers only the files that exist with the command alone', async () => {
    await own.project.remove(B);
    expect(await own.run()).toMatchObject({ coveredFiles: [A] });
    expect(await refused(() => own.run([...COMMAND, B]))).toMatchObject({ code: 'E2ETestMissing', details: { missing: [B] } });
    await own.project.remove(A);
    expect(await refused(() => own.run())).toMatchObject({ code: 'E2ETestMissing', details: { missing: [A, B] } });
  });

  it.each<[string, string[]]>([['another command', ['node', '--version', A]], ['a file of another task', [...COMMAND, OTHER]], ['an option', [...COMMAND, '--bail']]])('rejects %s', async (_name, argv) => {
    const port = new ActingPort([exited('', 0)]);
    expect(await refused(() => own.run(argv, { port }))).toMatchObject({ code: 'InvalidParams', details: { regressionCommand: COMMAND } });
    expect(port.requests).toEqual([]);
  });

  it('stores nothing for a run that fails or changes a file', async () => {
    const change = (file: string) => new ActingPort([async () => { await own.project.write(file, 'changed'); return exited('PASS\n', 0); }]);
    expect(await refused(() => own.run(COMMAND, { port: new ActingPort([exited('1 failed\n', 1)]) }))).toMatchObject({ code: 'TaskTransitionInvalid', details: { observed: { exitCode: 1 } } });
    expect(await refused(() => own.run(COMMAND, { port: change(A) }))).toMatchObject({ code: 'TaskTransitionInvalid', details: { changedPaths: [A], observed: { exitCode: 0 } } });
    expect(await refused(() => own.run(COMMAND, { port: change('src/new.ts') }))).toMatchObject({ code: 'TaskTransitionInvalid', details: { changedPaths: ['src/new.ts'] } });
  });

  it('runs with the time limit of the regression command', async () => {
    await own.config({ regressionTimeoutMs: 550_000 });
    const port = new ActingPort([exited('', 0), { kind: 'timed-out', output: Buffer.from(''), truncated: false, totalOutputBytes: 0, durationMs: 1 } as never]);
    await own.run(COMMAND, { port });
    expect(port.requests[0]).toMatchObject({ timeoutMs: 550_000 });
    expect(await refused(() => own.run(COMMAND, { port }))).toMatchObject({ code: 'EvidenceRunTimedOut', message: expect.stringContaining('550000') });
  });

  it('needs a command, a started task, and the present revision', async () => {
    expect(await refused(() => own.record('record-e2e', { run: { argv: COMMAND }, taskNumber: '1.2' }))).toMatchObject({ code: 'TaskTransitionInvalid' });
    expect(await refused(() => own.record('record-e2e', { run: { argv: COMMAND }, expectedRevision: 0 }))).toMatchObject({ code: 'RevisionConflict' });
    await own.project.write('.spec/sdd-config.json', '{}');
    expect(await refused(() => own.run())).toMatchObject({ code: 'RegressionCommandMissing' });
  });

  it('accepts caller evidence in self-reported mode only', async () => {
    const evidence = (command: string, exitCode = 0): Json => ({ evidence: { command, exitCode, summary: 'pass' } });
    const text = COMMAND.join(' ');
    expect(await refused(() => own.record('record-e2e', evidence(text)))).toMatchObject({ code: 'SelfReportedEvidenceRejected' });
    expect(await refused(() => own.record('record-e2e', evidence('npm test'), CALLER))).toMatchObject({ code: 'InvalidParams' });
    expect(await refused(() => own.record('record-e2e', evidence(text, 1), CALLER))).toMatchObject({ code: 'TaskTransitionInvalid' });
    expect(await refused(() => own.record('record-e2e', {}, CALLER))).toMatchObject({ code: 'TaskTransitionInvalid' });
    expect(await own.record('record-e2e', evidence(`${text} -- ${A}`), CALLER)).toMatchObject({ coveredFiles: [A] });
    expect((await own.e2e()).runs['1.1']).toMatchObject([{ source: 'caller', argv: [...COMMAND, '--', A], files: { [A]: hashes[A] } }]);
  });

  it('defers a case with a reason that holds no secret', async () => {
    const defer = (cases: string[], reason = 'The case needs task 1.2.', fields: Json = {}): Promise<Json> => own.record('defer-e2e', { cases, reason, ...fields });
    const { implementation: { revision } } = await own.spec();
    const result = await defer(['E2E-1', 'E2E-2'], `Later --token sampleSecret7 ${'x'.repeat(460)}`);
    expect(result).toMatchObject({ revision: revision + 1, deferred: [{ case: 'E2E-1', reason: expect.stringContaining('[REDACTED]') }, { case: 'E2E-2' }] });
    expect((await own.e2e()).deferred).toMatchObject({ 'E2E-1': { task: '1.1', reason: result.deferred[0].reason, at: expect.any(String) }, 'E2E-2': {} });
    expect(result.deferred[0].reason.length).toBeLessThanOrEqual(500);
    for (const text of [JSON.stringify(result), await own.project.bytes()]) expect(text).not.toContain('sampleSecret7');
    for (const [cases, reason] of [[['E2E-90'], 'x'], [['E2E-7'], 'x'], [['E2E-1', 'E2E-1'], 'x'], [[], 'x'], [['E2E-1'], ' '], [['E2E-1'], 'x'.repeat(501)]] as const) {
      expect(await refused(() => defer([...cases], reason))).toMatchObject({ code: 'InvalidParams' });
    }
  });

  it('is not available for a feature whose tasks were approved with version 7.2.1', async () => {
    const { task_e2e: _removed, ...gates } = await own.project.gates();
    const spec = await own.spec();
    await own.project.write('.spec/specs/one/spec.json', `${JSON.stringify({ ...spec, review_gates: { ...gates, version: 1 } }, null, 2)}\n`);
    expect(await refused(() => own.run())).toMatchObject({ code: 'TaskTransitionInvalid' });
    expect(await refused(() => own.record('defer-e2e', { cases: ['E2E-1'], reason: 'x' }))).toMatchObject({ code: 'TaskTransitionInvalid' });
  });
});
