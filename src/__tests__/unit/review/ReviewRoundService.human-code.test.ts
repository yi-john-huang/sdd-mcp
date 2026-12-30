import { GateService } from '../../../application/services/GateService';
import { ReviewRoundService, type ReviewRoundRequest, type ReviewRoundResult } from '../../../application/services/ReviewRoundService';
import type { GitPort } from '../../../domain/ports';
import { failureOf, GatedProject, passing, SwitchableGit, type Json } from './gated-project';

const authors = [{ model: 'claude-opus-5-6', source: 'session' as const }];
const reviewers = [{ name: 'astra', model: 'gpt-6.3-astra' }];
const important = { id: 'A-1', severity: 'important', path: 'src/order.ts', line: 1, trigger: 'A second call.', impact: 'Two orders.', evidence: 'No guard.', fix: 'Add a guard.', behavioral: false };
const NONE = 'identity unavailable';

describe('ReviewRoundService: the human decision and confirmation for code', () => {
  let project: GatedProject;
  // The fields of this task are not in the request type before it is implemented.
  const round = async (action: string, fields: Json & { git?: GitPort } = {}): Promise<ReviewRoundResult & Json> => {
    const { git, ...request } = fields;
    return new ReviewRoundService(project.engine(git ? { git } : {}), project.fileSystem).execute({
      projectRoot: project.root, featureName: 'one', type: 'code', action, expectedGateRevision: (await project.gates()).revision, ...request,
    } as ReviewRoundRequest);
  };
  const gate = async (action: string, git?: GitPort) => new GateService(project.engine({ port: passing(), ...(git ? { git } : {}) }), project.fileSystem)
    .execute({ projectRoot: project.root, featureName: 'one', action, expectedGateRevision: (await project.gates()).revision });
  const cycle = async (): Promise<Json> => (await project.gates()).cycles.code.at(-1);
  const events = async (...kinds: string[]): Promise<Json[]> => Promise.all((await cycle()).events.filter(({ kind }: Json) => kinds.includes(kind)).map(async ({ file }: Json) => JSON.parse(await project.read(`.spec/specs/one/${file}`))));
  const identity = async (git?: GitPort): Promise<string> => (await round('summary', git ? { git } : {})).changeIdentity as string;
  /** The failure of a call that must store nothing. */
  const refused = async (run: () => Promise<unknown>) => {
    const before = await project.bytes();
    const error = await failureOf(run());
    expect(await project.bytes()).toBe(before);
    return error;
  };
  const record = async (findings: Json[] = []) => {
    const { rounds, subject } = await cycle();
    const verdict = JSON.stringify({ reviewer: 'astra', type: 'code', round: rounds, subject: { change_identity: subject.split('#')[0] }, result: findings.length > 0 ? 'reject' : 'approve', complete: true, findings, answers: [] });
    return round('record', { verdicts: [{ reviewer: 'astra', verdict }] });
  };
  /** An escalated cycle with the findings F1 and F2, and a valid regression pass. */
  const escalate = async (findings: Json[] = [important, { ...important, id: 'A-2' }]) => {
    await project.feature();
    await gate('regression');
    await round('open', { authors, reviewers });
    if (findings.length > 0) await record(findings);
    expect(await round('stop')).toMatchObject({ state: 'escalated', openFindings: findings.length });
  };
  const close = [{ finding: 'F1', decision: 'accept-risk', reason: 'Traffic is low.' }, { finding: 'F2', decision: 'false-positive', reason: 'The caller locks.' }];

  beforeEach(async () => { project = await GatedProject.create(); });
  afterEach(() => project.remove());

  it('should review with no reviewer round, and complete with the later regression pass', async () => {
    await project.feature();
    expect(await refused(() => round('decide'))).toMatchObject({ code: 'InvalidParams', message: expect.stringContaining('humanReview') });
    const confirm = await identity();
    expect(confirm).toMatch(/^[a-f0-9]{64}$/);
    const decided = await round('decide', { humanReview: true, confirm });
    expect(decided).toMatchObject({ state: 'human-decided', round: 0, guide: expect.stringContaining('Regression gate') });
    expect(decided).not.toHaveProperty('completed');
    expect(await events('decision', 'confirm')).toMatchObject([
      { kind: 'decision', at: expect.any(String), data: { decider: 'human', human_review: true, decisions: [], directed: [], subject: `${confirm}#1` } },
      { kind: 'confirm', at: expect.any(String), data: { decider: 'human', identity: confirm, findings: [], implementation_revision: 4 } },
    ]);
    expect(await gate('regression')).toMatchObject({ regression: 'passed', completed: true });
    expect((await project.gates()).completed).toMatchObject({ code_review: 'human' });
  });

  it('should close every finding with a reason and confirm in the same call', async () => {
    await escalate();
    const confirm = await identity();
    for (const decisions of [
      [close[0]], [close[0], { finding: 'F2', decision: 'false-positive' }], [close[0], { ...close[1], reason: ' ' }], [close[0], { ...close[1], reason: 'x'.repeat(1_001) }], [close[0], { ...close[1], decision: 'overruled' }],
    ]) expect(await refused(() => round('decide', { decisions, confirm }))).toMatchObject({ code: 'InvalidParams' });
    expect(await round('decide', { decisions: close, confirm })).toMatchObject({ state: 'human-decided', completed: true });
    expect(await events('decision', 'confirm')).toMatchObject([{ data: { decisions: close } }, { data: { identity: confirm, findings: ['F1', 'F2'], decider: 'human' } }]);
  });

  it('should store the current identity as the base of each required fix, and refuse a confirmation then', async () => {
    await escalate();
    await project.write('src/order.ts', 'edited after the round');
    const confirm = await identity();
    const decision = { decisions: [{ finding: 'F1', decision: 'must-fix' }, close[1]], directed: ['Rename the port.', 'Add a comment.'] };
    expect(await refused(() => round('decide', { ...decision, confirm }))).toMatchObject({ code: 'GateConfirmationInvalid', details: { condition: 'a required fix is open' } });
    for (const directed of [[''], ['x'.repeat(1_001)]]) expect(await refused(() => round('decide', { ...decision, directed }))).toMatchObject({ code: 'InvalidParams' });
    expect(await round('decide', decision)).toMatchObject({ state: 'human-decided', requiredFixes: 3 });
    expect((await cycle()).findings).toMatchObject({ F1: { state: 'required', base: confirm }, F2: { state: 'false-positive' }, H1: { state: 'required', base: confirm }, H2: { state: 'required' } });
    expect(await events('decision')).toMatchObject([{ data: { decisions: [{ finding: 'F1', base: confirm }, { finding: 'F2' }], directed: [{ id: 'H1', text: 'Rename the port.', base: confirm }, { id: 'H2' }] } }]);
    expect(await refused(() => round('confirm', { confirm }))).toMatchObject({ code: 'GateConfirmationInvalid', details: { condition: 'a required fix is open' } });
  });

  it('should name `unavailable` as the base when the tree is unavailable at the decision', async () => {
    await escalate([important]);
    const git = new SwitchableGit();
    git.available = false;
    await round('decide', { decisions: [{ finding: 'F1', decision: 'must-fix' }], git });
    expect((await cycle()).findings.F1).toMatchObject({ state: 'required', base: 'unavailable' });
  });

  it('should refuse a confirmation in another state, for another identity, or without an identity', async () => {
    await escalate([]);
    const confirm = await identity();
    expect(await refused(() => round('confirm', { confirm }))).toMatchObject({ code: 'GateConfirmationInvalid', details: { condition: expect.stringContaining('escalated') } });
    expect(await refused(() => round('confirm'))).toMatchObject({ code: 'InvalidParams' });
    for (const other of ['0'.repeat(64), NONE]) expect(await refused(() => round('decide', { confirm: other }))).toMatchObject({ code: 'GateConfirmationInvalid', details: { condition: 'it names another change identity' } });
    expect(await round('decide', { confirm })).toMatchObject({ state: 'human-decided', completed: true });
  });

  it.each([true, false])('should follow the order rule with no git repository (e2e cases: %s)', async (cases) => {
    await project.remove();
    project = await GatedProject.create({ git: false });
    await project.feature('one', { cases });
    expect(await failureOf(round('open', { authors, reviewers }))).toMatchObject({ code: 'ChangeIdentityUnavailable' });
    expect(await identity()).toBe(NONE);
    const decide = () => round('decide', { humanReview: true, confirm: NONE });
    if (cases) {
      expect(await refused(decide)).toMatchObject({ code: 'GateConfirmationInvalid', details: { condition: expect.stringContaining('regression') } });
      await gate('regression');
    }
    expect(await decide()).toMatchObject({ completed: true });
    expect(await events('confirm')).toMatchObject([{ data: { identity: NONE } }]);
    expect((await project.gates()).completed).toMatchObject({ identity: 'unavailable', regression: cases ? 'passed' : 'not-applicable' });
  });

  it.each(['decide', 'stop'])('should let the human end a consensus that cannot complete, with %s', async (first) => {
    await project.feature();
    await gate('regression');
    await round('open', { authors, reviewers });
    const git = new SwitchableGit();
    git.available = false;
    const { rounds, subject } = await cycle();
    const verdict = JSON.stringify({ reviewer: 'astra', type: 'code', round: rounds, subject: { change_identity: subject.split('#')[0] }, result: 'approve', complete: true, findings: [], answers: [] });
    expect(await round('record', { verdicts: [{ reviewer: 'astra', verdict }], git })).toMatchObject({ state: 'consensus' });
    if (first === 'stop') expect(await round('stop', { git })).toMatchObject({ state: 'escalated' });
    expect(await refused(() => round('decide', { confirm: NONE, git }))).toMatchObject({ code: 'GateConfirmationInvalid' });
    await gate('regression', git);
    expect(await round('decide', { confirm: NONE, git })).toMatchObject({ cycle: 1, state: 'human-decided', completed: true });
  });

  it('should need a new confirmation after an edit, a status call, an undo, and a restart', async () => {
    await project.feature();
    const original = await project.read('src/order.ts');
    const confirm = await identity();
    await round('decide', { humanReview: true, confirm });
    await project.write('src/order.ts', 'edited');
    await project.engine().getFeatureStatus({ projectRoot: project.root, featureName: 'one' });
    expect(await failureOf(round('open', { authors, reviewers }))).toMatchObject({ code: 'ReviewCycleClosed' });
    await project.write('src/order.ts', original);
    expect(await identity()).toBe(confirm);
    expect(await gate('regression')).not.toHaveProperty('completed');
    expect(await round('confirm', { confirm })).toMatchObject({ completed: true });
  });
});
