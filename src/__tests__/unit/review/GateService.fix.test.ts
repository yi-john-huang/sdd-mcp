import { GateService, type GateRequest } from '../../../application/services/GateService';
import { ReviewRoundService, type ReviewRoundRequest, type ReviewRoundResult } from '../../../application/services/ReviewRoundService';
import type { GitPort, ProcessPort, ProcessRunResult } from '../../../domain/ports';
import { exited } from '../workflow/evidence-harness';
import { ActingPort, failureOf, GatedProject, passing, SwitchableGit, type Json } from './gated-project';

const authors = [{ model: 'claude-opus-5-6', source: 'session' as const }];
const reviewers = [{ name: 'astra', model: 'gpt-6.3-astra' }];
const TEST = ['npm', 'test', 'order'];
const ASSERTION = exited('FAIL src/order.test.ts\nExpected: 1\nReceived: 2\n', 1);
const PASS = exited('PASS\n', 0);
const finding = (id: string, behavioral: boolean): Json => ({ id, severity: 'important', path: 'src/order.ts', line: 1, trigger: 'A second call.', impact: 'Two orders.', evidence: 'No guard.', fix: 'Add a guard.', behavioral, ...(behavioral ? { reproduction: 'npm test order' } : {}) });
interface Fields extends Json { readonly git?: GitPort; readonly port?: ProcessPort; readonly env?: Record<string, string> }

describe('GateService: fix evidence', () => {
  let project: GatedProject;
  const gate = async (action: string, { git, port = passing(), env, ...request }: Fields = {}): Promise<Json> => new GateService(project.engine({ port, ...(git ? { git } : {}), ...(env ? { env } : {}) }), project.fileSystem)
    .execute({ projectRoot: project.root, featureName: 'one', action, expectedGateRevision: (await project.gates()).revision, ...request } as GateRequest) as unknown as Promise<Json>;
  const round = async (action: string, { git, ...request }: Fields = {}): Promise<ReviewRoundResult & Json> => new ReviewRoundService(project.engine(git ? { git } : {}), project.fileSystem)
    .execute({ projectRoot: project.root, featureName: 'one', type: 'code', action, expectedGateRevision: (await project.gates()).revision, ...request } as ReviewRoundRequest);
  const fix = (kind: string, findings: string[], result: ProcessRunResult = kind === 'red' ? ASSERTION : PASS, fields: Fields = {}) =>
    gate(`fix-${kind}`, { findings, command: TEST, port: new ActingPort([result]), ...(kind === 'check' ? { reason: 'Only a name changed.' } : {}), ...fields });
  const cycle = async (): Promise<Json> => (await project.gates()).cycles.code.at(-1);
  const edit = (content: string) => project.write('src/order.ts', content);
  const refused = async (run: () => Promise<unknown>) => {
    const before = await project.bytes();
    const error = await failureOf(run());
    expect(await project.bytes()).toBe(before);
    return error;
  };
  const record = async (overrides: Json = {}) => {
    const { rounds, subject } = await cycle();
    return round('record', { verdicts: [{ reviewer: 'astra', verdict: JSON.stringify({ reviewer: 'astra', type: 'code', round: rounds, subject: { change_identity: subject.split('#')[0] }, result: 'approve', complete: true, findings: [], answers: [], ...overrides }) }] });
  };
  /** Round 1 leaves F1, and the project content is `A`. */
  const raise = async (behavioral = true, findings = [finding('A-1', behavioral)]) => {
    await project.feature();
    await edit('A');
    await gate('regression');
    await round('open', { authors, reviewers });
    await record({ result: 'reject', findings });
  };
  const fixed = (...ids: string[]) => ({ responses: ids.map((id) => ({ finding: id, response: 'fixed' })) });
  const reopen = async (ids = ['F1']) => { await gate('regression'); return round('open', { authors, ...fixed(...ids) }); };
  const mustFix = (fields: Fields = {}) => round('decide', { decisions: [{ finding: 'F1', decision: 'must-fix' }], ...fields });

  beforeEach(async () => { project = await GatedProject.create(); });
  afterEach(() => project.remove());

  it('should close a behavioral finding with a failing and a passing run, and leave the task records alone', async () => {
    await raise();
    const { implementation } = await project.spec();
    const red = await fix('red', ['F1']);
    expect(red).toMatchObject({ action: 'fix-red', findings: ['F1'], record: expect.stringMatching(/^code-c1-\d{3}-fix$/), observed: { exitCode: 1, classification: 'assertion' }, guide: expect.stringContaining('Fix evidence') });
    expect(await failureOf(reopen())).toMatchObject({ code: 'ReviewResponseMissing', details: { finding: 'F1' } });
    await edit('B');
    await fix('green', ['F1']);
    const { fixes, events } = await cycle();
    expect(fixes.F1).toEqual({ red: { order: expect.any(Number), identity: expect.any(String), argv_sha256: fixes.F1.green.argv_sha256 }, green: { order: expect.any(Number), identity: expect.any(String), argv_sha256: expect.stringMatching(/^[a-f0-9]{64}$/) } });
    const stored = JSON.parse(await project.read(`.spec/specs/one/${events.at(-1).file}`));
    expect(stored).toMatchObject({ kind: 'fix', data: { findings: ['F1'], run: 'green', argv: TEST, exit_code: 0, source: 'engine', output_sha256: expect.any(String), duration_ms: 7, identity: fixes.F1.green.identity } });
    expect(await reopen()).toMatchObject({ round: 2 });
    expect(await record({ answers: [{ finding: 'F1', answer: 'resolved' }] })).toMatchObject({ state: 'consensus', completed: true });
    expect((await project.spec()).implementation).toEqual(implementation);
  });

  it('should save the new observation in the write of each run', async () => {
    await raise(false);
    await edit('B');
    await fix('check', ['F1']);
    expect((await project.gates()).observed.epoch).toBe(2);
    expect((await cycle()).fixes.F1).toMatchObject({ check: { identity: (await project.gates()).observed.identity } });
  });

  it.each<[string, string, ProcessRunResult, Fields, string]>([
    ['a failing run that passes', 'red', PASS, {}, 'TaskTransitionInvalid'],
    ['a failing run that stops in the setup', 'red', exited("Error: Cannot find module './order'\n", 1), {}, 'RedSetupFailure'],
    ['a passing run that fails', 'green', ASSERTION, {}, 'TaskTransitionInvalid'],
    ['a passing run of another command', 'green', PASS, { command: ['npm', 'test', 'other'] }, 'TaskTransitionInvalid'],
    ['a check run that fails', 'check', ASSERTION, {}, 'TaskTransitionInvalid'],
  ])('should reject %s with the observation', async (_name, kind, result, fields, code) => {
    await raise();
    await fix('red', ['F1']);
    await edit('B');
    expect(await refused(() => fix(kind, ['F1'], result, fields))).toMatchObject({ code, details: { observed: { exitCode: expect.any(Number), outputExcerpt: expect.any(String) } } });
  });

  it('should reject a passing run on the tree of the failing run, and before a failing run', async () => {
    await raise();
    const port = new ActingPort([PASS]);
    expect(await refused(() => fix('green', ['F1'], PASS, { port }))).toMatchObject({ code: 'TaskTransitionInvalid', message: expect.stringContaining('fix-red') });
    expect(port.requests).toHaveLength(0);
    await fix('red', ['F1']);
    expect(await refused(() => fix('green', ['F1']))).toMatchObject({ code: 'TaskTransitionInvalid', message: expect.stringContaining('Change the implementation') });
  });

  it('should check the input before the run', async () => {
    await raise();
    const port = new ActingPort([ASSERTION]);
    const cases: Fields[] = [
      { findings: [] }, { findings: ['F9'] }, { findings: ['F1', 'F1'] }, { command: undefined }, { command: ['npm', 'test', '--token', 's3cret'] }, { expectedGateRevision: 99 }, { expectedGateRevision: undefined },
    ];
    for (const fields of cases) {
      const error = await refused(() => fix('red', ['F1'], ASSERTION, { port, ...fields }));
      expect(error?.code).toMatch(/InvalidParams|RevisionConflict/);
      expect(JSON.stringify(error)).not.toContain('s3cret');
    }
    for (const reason of [undefined, ' ', 'x'.repeat(501)]) expect(await refused(() => fix('check', ['F1'], PASS, { port, reason }))).toMatchObject({ code: 'InvalidParams' });
    expect(await refused(() => fix('red', ['F1'], ASSERTION, { port, command: ['curl', 'x'] }))).toMatchObject({ code: 'EvidenceCommandNotAllowed' });
    expect(port.requests).toHaveLength(0);
  });

  it('should accept caller evidence only in self-reported mode', async () => {
    await raise();
    const env = { SDD_EVIDENCE_MODE: 'self-reported' };
    const evidence = (exitCode: number) => ({ command: undefined, evidence: { command: 'npm test order', exitCode, summary: 'token=s3cret' } });
    expect(await refused(() => fix('red', ['F1'], ASSERTION, evidence(1)))).toMatchObject({ code: 'SelfReportedEvidenceRejected' });
    await fix('red', ['F1'], ASSERTION, { env, ...evidence(1) });
    await edit('B');
    await fix('green', ['F1'], PASS, { env, ...evidence(0) });
    const stored = JSON.parse(await project.read(`.spec/specs/one/${(await cycle()).events.at(-1).file}`));
    expect(stored.data).toMatchObject({ source: 'caller', command: 'npm test order', run: 'green' });
    expect(JSON.stringify(stored)).not.toContain('s3cret');
    expect(await reopen()).toMatchObject({ round: 2 });
  });

  it('should name the failed condition of each response that has no valid evidence', async () => {
    await raise();
    // Each fix run makes the earlier regression pass out of date.
    const problem = async () => {
      await gate('regression');
      return (await refused(() => round('open', { authors, ...fixed('F1') })))?.details?.rule;
    };
    await edit('B');
    expect(await problem()).toContain('failing and the passing');
    await edit('A');
    await fix('red', ['F1']);
    await edit('B');
    expect(await problem()).toContain('passing test run is missing');
    await fix('check', ['F1']);
    expect(await problem()).toContain('passing test run is missing');
    await fix('green', ['F1']);
    await edit('C');
    expect(await problem()).toContain('other content');
    await fix('green', ['F1']);
    expect(await reopen()).toMatchObject({ round: 2 });

    // A maintained answer needs new evidence.
    await record({ result: 'reject', answers: [{ finding: 'F1', answer: 'maintained' }] });
    expect(await problem()).toContain('changed content');
    await edit('D');
    expect(await problem()).toContain('failing and the passing');
  });

  it.each(['in a round', 'after a human decision'])('should not accept a check on newer content for a behavioral finding %s', async (moment) => {
    await raise(true, [finding('A-1', true), finding('A-2', false)]);
    const decided = moment !== 'in a round';
    if (decided) {
      await round('stop');
      await round('decide', { decisions: [{ finding: 'F1', decision: 'must-fix' }, { finding: 'F2', decision: 'must-fix' }] });
    }
    const answer = async () => { await gate('regression'); return decided ? round('respond', fixed('F1', 'F2')) : round('open', { authors, ...fixed('F1', 'F2') }); };
    await fix('red', ['F1']);
    await edit('B');
    await fix('green', ['F1']);
    await edit('C');
    await fix('check', ['F1', 'F2']);
    expect(await failureOf(answer())).toMatchObject({ code: 'ReviewResponseMissing', details: { finding: 'F1', rule: expect.stringContaining('other content') } });
    await fix('green', ['F1']);
    expect(await answer()).toMatchObject(decided ? { state: 'human-decided', requiredFixes: 0 } : { round: 2 });
  });

  it('should not use the evidence of an earlier cycle', async () => {
    await raise();
    await fix('red', ['F1']);
    await edit('B');
    await fix('green', ['F1']);
    await round('start-cycle', { instruction: 'Start over.' });
    await gate('regression');
    await round('open', { authors, reviewers });
    await record({ result: 'reject', findings: [finding('A-1', true)] });
    await edit('C');
    await gate('regression');
    expect(await refused(() => round('open', { authors, ...fixed('F1') }))).toMatchObject({ code: 'ReviewResponseMissing', details: { finding: 'F1', rule: expect.stringContaining('failing and the passing') } });
  });

  it('should need a change after the human decision, for a finding and for a directed change', async () => {
    await raise(false);
    await round('stop');
    await edit('B');
    await mustFix({ directed: ['Rename the port.'] });
    await fix('check', ['F1', 'H1']);
    for (const id of ['F1', 'H1']) expect(await refused(() => round('respond', fixed(id)))).toMatchObject({ code: 'ReviewResponseMissing', details: { finding: id, rule: 'fixed needs changed content' } });
    await edit('C');
    await fix('check', ['F1', 'H1']);
    expect(await round('respond', fixed('F1', 'H1'))).toMatchObject({ state: 'human-decided', requiredFixes: 0 });
    expect(await round('summary')).not.toHaveProperty('changeNotProven');
    const { changeIdentity } = await round('summary');
    expect(await round('confirm', { confirm: changeIdentity })).not.toHaveProperty('completed');
    expect(await gate('regression')).toMatchObject({ completed: true });
  });

  it.each(['before both runs', 'between the runs'])('should close a behavioral must-fix when git disappears %s, with a mark for the human', async (moment) => {
    await raise();
    await round('stop');
    const git = new SwitchableGit();
    await mustFix({ git });
    if (moment === 'before both runs') git.available = false;
    await fix('red', ['F1'], ASSERTION, { git });
    git.available = false;
    await edit('B');
    await fix('green', ['F1'], PASS, { git });
    expect(await round('respond', { ...fixed('F1'), git })).toMatchObject({ requiredFixes: 0 });
    expect(await round('summary', { git })).toMatchObject({ changeNotProven: [{ id: 'F1', reviewer: 'astra', statement: expect.stringContaining('A second call.') }] });
    const confirm = { confirm: 'identity unavailable', git };
    expect(await refused(() => round('confirm', confirm))).toMatchObject({ code: 'GateConfirmationInvalid' });
    expect(await gate('regression', { git })).not.toHaveProperty('completed');
    expect(await round('confirm', confirm)).toMatchObject({ completed: true });
  });

  it('should mark a fix on unchanged content when the decision had no tree', async () => {
    await raise(false);
    await round('stop');
    const git = new SwitchableGit();
    git.available = false;
    await mustFix({ git });
    await fix('check', ['F1']);
    expect(await round('respond', fixed('F1'))).toMatchObject({ requiredFixes: 0 });
    expect(await round('summary')).toMatchObject({ changeNotProven: [{ id: 'F1' }] });
    expect(await gate('regression')).not.toHaveProperty('completed');
    expect((await project.spec()).phase).toBe('implementation');
    const { changeIdentity } = await round('summary');
    expect(await round('confirm', { confirm: changeIdentity })).toMatchObject({ completed: true });
  });

  it('should close 501 directed changes with more than one response call', async () => {
    await project.feature();
    await round('decide', { humanReview: true, directed: Array.from({ length: 501 }, (_, index) => `Change ${index + 1}.`) });
    await edit('B');
    const ids = Array.from({ length: 501 }, (_, index) => `H${index + 1}`);
    await fix('check', ids);
    expect(await round('respond', fixed(...ids.slice(0, 300)))).toMatchObject({ requiredFixes: 201 });
    expect(await round('respond', fixed(...ids.slice(300)))).toMatchObject({ requiredFixes: 0 });
  });
});
