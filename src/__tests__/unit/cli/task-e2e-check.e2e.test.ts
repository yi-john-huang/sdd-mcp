import { mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { compat721, legacyFolder, writeLegacy } from './legacy-project';
import { design, e2eCase, excluded, Feature, filesBelow, initRepositoryWith, openSession, REASON, requirements, restart, start, stub, useGatedRuntime, world, write, type Json } from './gated-runtime';

/** The e2e check of an owner task, through the packed runtime over stdio. */

interface OwnerOptions { readonly files?: readonly string[]; readonly tdd?: string; readonly evidence?: Json; readonly command?: readonly string[] }
const [A, B] = ['tests/a.e2e.test.ts', 'tests/b.e2e.test.ts'];
const STUB = `import { writeFileSync } from 'node:fs';
const [, , action, file] = process.argv;
console.log('ran', action);
if (action === 'fail') process.exitCode = 1;
if (action === 'sleep') await new Promise((resolve) => setTimeout(resolve, 20_000));
if (action === 'change') writeFileSync(file, 'changed by the command');
`;
const NOT_TDD = 'not-applicable — a measurement';

/** `E2E-1` to `E2E-n` belong to task 1.1. Task 1.2 owns no case, and task 1.3 owns `E2E-90`. */
function tasksOf({ files = [A], tdd = NOT_TDD }: OwnerOptions): string {
  const task = (id: string, kind: string, artifacts: readonly string[]): string => [
    `### ${id} Task ${id}`, '**Covers:** FR-1, NFR-1, D-1', '**Dependencies:** none', `**TDD:** ${kind}`, `**Affected artifacts:** ${['src/order.ts', ...artifacts].join(', ')}`, '**Acceptance criteria:** 1. It works.', '**Verification:** Run the test.',
  ].join('\n');
  return [
    '# Tasks', '## Tasks', task('1.1', tdd, files), task('1.2', NOT_TDD, []), task('1.3', NOT_TDD, ['tests/other.e2e.test.ts']), '## Acceptance regression map',
    ...files.map((file, index) => e2eCase(index + 1, 'FR-1.1, FR-1.2', { 'Test file': file })), e2eCase(90, 'FR-1.1', { 'Owner task': '1.3', 'Test file': 'tests/other.e2e.test.ts' }), excluded('NFR-1.1', REASON),
  ].join('\n');
}

class OwnerTask {
  constructor(readonly feature: Feature) {}
  revision(): number { return this.feature.spec().implementation.revision; }
  e2e(): Json { return this.feature.spec().review_gates.task_e2e; }
  runs(): Json[] { return this.e2e().runs['1.1'] ?? []; }
  state(task = '1.1'): string { return this.feature.spec().implementation.tasks[task].status; }
  call(action: string, fields: Json = {}, session = world.session): Promise<Json> {
    return session.call('sdd-spec-impl', { featureName: this.feature.name, taskNumber: '1.1', action, expectedRevision: this.revision(), ...fields });
  }
  run(argv: readonly string[]): Promise<Json> { return this.call('record-e2e', { run: { argv } }); }
  complete(argv?: readonly string[], fields: Json = {}): Promise<Json> { return this.call('complete', { ...(argv ? { run: { argv } } : {}), affectedArtifacts: ['src/order.ts'], ...fields }); }
  /** The result of a call that must not change `spec.json`. */
  async unchanged(run: () => Promise<Json>): Promise<Json> {
    const before = this.feature.bytes();
    const result = await run();
    expect(this.feature.bytes()).toBe(before);
    return result;
  }
}

/** A gated feature with approved tasks and with task 1.1 in progress. The mapped test files exist when `written` has them. */
async function ownerTask(options: OwnerOptions = {}, written = options.files ?? [A]): Promise<OwnerTask> {
  write('stub.mjs', STUB);
  write('src/order.ts', 'one');
  for (const file of written) write(file, `test of ${file}`);
  const command = options.command ?? stub('pass');
  write('.spec/sdd-config.json', JSON.stringify({ evidence: { regressionCommand: command, regressionCommandChanges: 1, ...options.evidence } }));
  const feature = await start();
  for (const [phase, content] of [['requirements', requirements], ['design', design], ['tasks', tasksOf(options)]] as const) {
    expect((await feature.submit(phase, content)).validation).toMatchObject({ status: 'passed' });
    expect(await feature.approve(phase)).toMatchObject({ approved: true });
  }
  expect(await world.session.call('sdd-implement', { featureName: feature.name })).toMatchObject({ ready: true });
  const task = new OwnerTask(feature);
  expect(await task.call('start')).toMatchObject({ taskState: 'in-progress' });
  write('src/order.ts', `two of ${feature.name}`);
  return task;
}

useGatedRuntime();

describe('the actions record-e2e and defer-e2e', () => {
  it('E2E-41: uses the time limit of the regression command', async () => {
    const task = await ownerTask({ command: stub('sleep'), evidence: { regressionTimeoutMs: 5_000 } });
    const started = Date.now();
    const result = await task.unchanged(() => task.run(stub('sleep')));
    expect(result).toMatchObject({ code: 'EvidenceRunTimedOut', message: expect.stringContaining('5000 ms') });
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(task.runs()).toEqual([]);
  });

  it('E2E-42: stores and shows no secret of a reason', async () => {
    const task = await ownerTask();
    const result = await task.call('defer-e2e', { cases: ['E2E-1'], reason: 'It needs task 1.3 with --token sampleSecret7 first.' });
    expect(result).toMatchObject({ deferred: [{ case: 'E2E-1', reason: expect.stringContaining('[REDACTED]') }] });
    expect(task.e2e().deferred['E2E-1']).toMatchObject({ task: '1.1' });
    const shown = [JSON.stringify(result), JSON.stringify(await task.feature.status()), ...filesBelow(task.feature.folder).map((file) => readFileSync(file, 'utf8'))];
    for (const text of shown) expect(text).not.toContain('sampleSecret7');
  });
});

describe('the completion of an owner task', () => {
  const PASS = stub('pass');
  const VERSION = ['node', '--version'];
  const file = (name: string): string => path.join(world.root, name);
  const done = { taskState: 'completed' };
  const uncovered = (files: string[], command: readonly string[] = PASS): Json => ({ code: 'E2ERunMissing', details: { files, regressionCommand: command } });
  /** The verify command writes a source file, or only passes. */
  const verify = (...args: string[]): Json => ({ verifyCommand: stub(...args) });

  it('E2E-43: covers the files with one run or with more than one', async () => {
    const first = await ownerTask({ files: [A, B] });
    expect(await first.complete(PASS)).toMatchObject(done);
    expect(first.runs()).toMatchObject([{ argv: PASS, completion: true, files: { [A]: expect.any(String), [B]: expect.any(String) } }]);

    const second = await ownerTask({ files: [A, B] });
    await second.run([...PASS, '--', A]);
    expect(await second.complete([...PASS, B])).toMatchObject(done);
    expect(second.runs().map(({ files, completion }) => [Object.keys(files), completion])).toEqual([[[A], undefined], [[B], true]]);

    const files = Array.from({ length: 17 }, (_, id) => `tests/${id}.e2e.test.ts`);
    const third = await ownerTask({ files });
    for (const name of files.slice(0, 16)) await third.run([...PASS, name]);
    expect(await third.complete([...PASS, files[16]!])).toMatchObject(done);
    expect(third.runs().map(({ files: covered }) => Object.keys(covered))).toEqual(files.map((name) => [name]));
    const { taskE2e } = (await third.feature.status()).gates;
    expect(taskE2e.tasks['1.1'].map(({ files: covered }: Json) => covered)).toEqual(files.map((name) => [name]));
  });

  it('E2E-44: needs the regression command, and not a command that only names the file', async () => {
    const first = await ownerTask();
    expect(await first.unchanged(() => first.complete([...VERSION, A]))).toMatchObject(uncovered([A]));
    expect(first.state()).toBe('in-progress');
    expect(await first.unchanged(() => first.run([...VERSION, A]))).toMatchObject({ code: 'InvalidParams', details: { regressionCommand: PASS } });

    const option = '--x.e2e.test.ts';
    const second = await ownerTask({ files: [option] });
    expect(await second.unchanged(() => second.run([...PASS, option]))).toMatchObject({ code: 'InvalidParams' });
    expect(await second.run(PASS)).toMatchObject({ coveredFiles: [option] });
    expect(await second.complete(VERSION)).toMatchObject(done);
  });

  it('E2E-45: does not count a run of a missing file, an old file, or an old command', async () => {
    const first = await ownerTask({ files: [A, B] }, []);
    mkdirSync(file('tests'), { recursive: true });
    symlinkSync('/etc/hostname', file(B));
    expect(await first.unchanged(() => first.complete(VERSION))).toMatchObject({ code: 'E2ETestMissing', details: { missing: [A, B] } });
    rmSync(file(B));

    const second = await ownerTask({ files: [A, B] }, [A]);
    await second.run(PASS);
    write(B, 'created');
    expect(await second.unchanged(() => second.complete(VERSION))).toMatchObject(uncovered([B]));

    const third = await ownerTask({ files: [A, B] });
    await third.run(PASS);
    write(A, 'changed');
    expect(await third.unchanged(() => third.complete(VERSION))).toMatchObject(uncovered([A]));

    const fourth = await ownerTask({ files: [A, B] });
    await fourth.run(PASS);
    const other = stub('pass', 'again');
    expect(await fourth.feature.gate('set-command', { command: other })).toMatchObject({ command: other });
    expect(await fourth.unchanged(() => fourth.complete(VERSION))).toMatchObject(uncovered([A, B], other));
    await fourth.run(other);
    expect(await fourth.complete(VERSION)).toMatchObject(done);
  });

  it('E2E-46: compares the tree of a stored run', async () => {
    initRepositoryWith('README.md');
    const first = await ownerTask();
    await first.run(PASS);
    expect(await first.complete(VERSION)).toMatchObject(done);

    const second = await ownerTask();
    await second.run(PASS);
    write('src/order.ts', 'changed after the run');
    expect(await second.unchanged(() => second.complete(VERSION))).toMatchObject(uncovered([A]));

    const third = await ownerTask({ evidence: verify('change', 'src/order.ts') });
    await third.run(PASS);
    expect(await third.unchanged(() => third.complete())).toMatchObject(uncovered([A]));
    expect(readFileSync(file('src/order.ts'), 'utf8')).toBe('changed by the command');
  });

  it('E2E-47: needs a stored run when a verify command is configured', async () => {
    const first = await ownerTask({ evidence: verify('verify') });
    expect(await first.unchanged(() => first.complete())).toMatchObject(uncovered([A]));
    await first.run(PASS);
    expect(await first.complete()).toMatchObject(done);
    expect(first.feature.spec().implementation.tasks['1.1'].evidence.verification.argv).toEqual(stub('verify'));
    expect(first.runs()).toMatchObject([{ argv: PASS }]);
    expect(first.runs()[0]).not.toHaveProperty('completion');

    const second = await ownerTask({ evidence: verify('pass') });
    expect(await second.unchanged(() => second.complete())).toMatchObject(uncovered([A]));

    const third = await ownerTask({ evidence: verify('verify'), tdd: 'required' });
    await third.run(PASS);
    const reporting = openSession({ SDD_EVIDENCE_MODE: 'self-reported' });
    try {
      const evidence = (exitCode: number): Json => ({ evidence: { command: 'jest order', exitCode, summary: 'Expected: 1 Received: 2' } });
      expect(await third.call('record-red', evidence(1), reporting)).toMatchObject({ taskState: 'red-observed' });
      write('src/order.ts', 'three');
      expect(await third.call('record-green', evidence(0), reporting)).toMatchObject({ taskState: 'green-observed' });
    } finally {
      await reporting.close();
    }
    expect(await third.unchanged(() => third.complete())).toMatchObject(uncovered([A]));
  });

  it('E2E-48: counts a caller run in self-reported mode only', async () => {
    const evidence = (command: string, exitCode = 0): Json => ({ evidence: { command, exitCode, summary: 'pass' } });
    await restart({ SDD_EVIDENCE_MODE: 'self-reported' });
    const first = await ownerTask();
    expect(await first.call('record-e2e', evidence(PASS.join(' ')))).toMatchObject({ coveredFiles: [A] });
    expect(first.runs()).toMatchObject([{ source: 'caller', files: { [A]: expect.stringMatching(/^[a-f0-9]{64}$/) } }]);
    expect(await first.unchanged(() => first.call('record-e2e', evidence('npm test')))).toMatchObject({ code: 'InvalidParams' });
    expect(await first.unchanged(() => first.call('record-e2e', evidence(PASS.join(' '), 1)))).toMatchObject({ code: 'TaskTransitionInvalid' });
    expect(await first.complete(undefined, evidence('jest order'))).toMatchObject(done);

    const second = await ownerTask({ evidence: verify('verify') });
    await second.call('record-e2e', evidence(PASS.join(' ')));
    await restart({ SDD_EVIDENCE_MODE: 'verified' });
    expect(await second.unchanged(() => second.complete())).toMatchObject(uncovered([A]));
  });

  it('E2E-49: completes a task with deferred cases, and still needs their files at the gate', async () => {
    const defer = (task: OwnerTask, cases: string[], reason = 'It needs task 1.3.'): Promise<Json> => task.call('defer-e2e', { cases, reason });
    const first = await ownerTask({ files: [A, B] }, []);
    expect(await first.unchanged(() => defer(first, ['E2E-90']))).toMatchObject({ code: 'InvalidParams' });
    expect(await first.unchanged(() => defer(first, ['E2E-1'], 'x'.repeat(501)))).toMatchObject({ code: 'InvalidParams' });
    await defer(first, ['E2E-1', 'E2E-2']);
    expect(await first.complete(VERSION)).toMatchObject(done);
    const reason = 'It needs task 1.3.';
    expect((await first.feature.status()).gates.taskE2e.deferred).toEqual([{ case: 'E2E-1', task: '1.1', reason }, { case: 'E2E-2', task: '1.1', reason }]);
    write('tests/other.e2e.test.ts', 'other');
    for (const taskNumber of ['1.2', '1.3']) {
      await first.call('start', { taskNumber });
      write('src/order.ts', `done ${taskNumber}`);
      expect(await first.complete(taskNumber === '1.3' ? PASS : VERSION, { taskNumber })).toMatchObject(done);
    }
    expect(await first.feature.gate('regression')).toMatchObject({ code: 'RegressionGateFailed', details: { missing: [A, B] } });

    rmSync(file('tests'), { recursive: true });
    const second = await ownerTask({ files: [A, B] }, []);
    await defer(second, ['E2E-1']);
    expect(await second.unchanged(() => second.complete(VERSION))).toMatchObject({ code: 'E2ETestMissing', details: { missing: [B] } });
  });

  it('E2E-50: keeps the earlier completion for a task with no case and for a feature of version 7.2.1', async () => {
    const own = await ownerTask();
    expect(own.e2e()).toEqual({ runs: {}, deferred: {} });
    await own.call('start', { taskNumber: '1.2' });
    write('src/order.ts', 'done 1.2');
    expect(await own.complete(VERSION, { taskNumber: '1.2' })).toMatchObject(done);

    const { status } = compat721.features['owner-task'];
    const featureName = writeLegacy(world.root, 'owner-task');
    const { gates } = await world.session.call('sdd-status', { featureName });
    expect(gates).toEqual(status.gates);
    const spec = (): Json => JSON.parse(readFileSync(path.join(legacyFolder(world.root, 'owner-task'), 'spec.json'), 'utf8'));
    write('src/order.ts', 'done by the older feature');
    expect(await world.session.call('sdd-spec-impl', { featureName, taskNumber: '1.1', action: 'complete', expectedRevision: spec().implementation.revision, run: { argv: VERSION }, affectedArtifacts: ['src/order.ts'] })).toMatchObject(done);
    expect(spec().review_gates).toMatchObject({ version: 1 });
    expect(spec().review_gates).not.toHaveProperty('task_e2e');
  });
});
