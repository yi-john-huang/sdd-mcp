import { GateService } from '../../../application/services/GateService';
import { ReviewRoundService, type ReviewRoundRequest, type ReviewRoundResult } from '../../../application/services/ReviewRoundService';
import { specPathOf } from '../workflow/evidence-harness';
import { failureOf, GatedProject, makeLegacy, passing, type Json } from './gated-project';

const authors = [{ model: 'claude-opus-5-6', source: 'session' as const }];
const astra = { name: 'astra', provider: 'codex', model: 'gpt-6.3-astra' };
const adviser = { name: 'neon', provider: 'antigravity', model: 'gemini-4-neon' };
const important = { id: 'A-1', severity: 'important', path: 'src/order.ts', line: 1, trigger: 'A second call.', impact: 'Two orders.', evidence: 'No guard.', fix: 'Add a guard.', behavioral: false };
const positions = [{ finding: 'F1', position: 'agree-with-reviewer', reason: 'The guard is missing.' }, { finding: 'F2', position: 'other', reason: 'A queue also works.' }];

describe('ReviewRoundService: third-model advice', () => {
  let project: GatedProject;
  const round = async (action: string, fields: Json = {}): Promise<ReviewRoundResult & Json> => new ReviewRoundService(project.engine(), project.fileSystem)
    .execute({ projectRoot: project.root, featureName: 'one', type: 'code', action, expectedGateRevision: (await project.gates()).revision, ...fields } as ReviewRoundRequest);
  const cycle = async (): Promise<Json> => (await project.gates()).cycles.code.at(-1);
  const adviseOpen = (fields: Json = {}) => round('advise-open', { reviewers: [adviser], ...fields });
  const answer = (value: unknown = { positions }) => round('advise-record', { verdicts: [{ reviewer: 'neon', verdict: typeof value === 'string' ? value : JSON.stringify(value) }] });
  const refused = async (run: () => Promise<unknown>) => {
    const before = await project.bytes();
    const error = await failureOf(run());
    expect(await project.bytes()).toBe(before);
    return error;
  };
  /** An escalated cycle after round 2, in which the author disputed F1 and F2. */
  const escalate = async ({ legacy = false } = {}) => {
    const send = async (overrides: Json) => {
      const { rounds, subject, rules } = await cycle();
      return round('record', { verdicts: [{ reviewer: 'astra', verdict: JSON.stringify({ reviewer: 'astra', type: 'code', round: rounds, subject: { change_identity: subject.split('#')[0] }, result: 'reject', ...(rules === 2 ? { complete: true } : {}), findings: [], answers: [], ...overrides }) }] });
    };
    await new GateService(project.engine({ port: passing() }), project.fileSystem).execute({ projectRoot: project.root, featureName: 'one', action: 'regression', expectedGateRevision: (await project.gates()).revision });
    await round('open', { authors, reviewers: [astra] });
    if (legacy) await makeLegacy(specPathOf(project.root, 'one'), 'code');
    await send({ findings: [important, { ...important, id: 'A-2', trigger: 'A crash.' }] });
    await round('open', { authors, responses: ['F1', 'F2'].map((finding) => ({ finding, response: 'disputed', reason: `The caller locks ${finding}.`, cites: 'src/order.ts' })) });
    await send({ answers: ['F1', 'F2'].map((finding) => ({ finding, answer: 'maintained' })) });
    await round('stop');
  };

  beforeEach(async () => { project = await GatedProject.create(); await project.feature(); });
  afterEach(() => project.remove());

  it('should store the attempt first, and give a handoff with paths and finding IDs only, in a cycle of version 7.2.1', async () => {
    await escalate({ legacy: true });
    const opened = await adviseOpen();
    expect(opened).toMatchObject({ state: 'escalated', openFindings: 2, handoffs: [{ reviewer: 'neon', provider: 'antigravity', model: 'gemini-4-neon' }] });
    const { advice, events } = await cycle();
    expect(advice).toBe('reserved');
    const { file } = events.at(-1);
    expect(JSON.parse(await project.read(`.spec/specs/one/${file}`)).data).toMatchObject({
      adviser, findings: [{ id: 'F1', by: 'astra', kind: 'important', place: 'src/order.ts:1', statement: expect.stringContaining('A second call.'), response: 'disputed', reason: 'The caller locks F1.' }, { id: 'F2' }],
    });
    const text = opened.handoffs?.[0]?.text ?? '';
    for (const part of [file, 'code-c1-004-changes.json', 'F1, F2', 'Work read-only', 'Do not call an `sdd-mcp` tool', 'specialistDepth: 1']) expect(text).toContain(part);
    for (const leaked of ['A second call.', 'The caller locks']) expect(text).not.toContain(leaked);
  });

  it('should store one position for each finding, and change no finding', async () => {
    await escalate();
    await adviseOpen();
    const { findings } = await cycle();
    expect(await answer()).toMatchObject({ state: 'escalated', openFindings: 2, advice: 'recorded', positions });
    expect((await cycle()).findings).toEqual(findings);
    expect(await round('summary')).toMatchObject({ advice: 'recorded', positions, findings: [{ id: 'F1', state: 'open' }, { id: 'F2', state: 'open' }] });
    expect(await refused(adviseOpen)).toMatchObject({ code: 'ReviewCycleClosed' });
    expect(await refused(answer)).toMatchObject({ code: 'ReviewRoundConflict' });
  });

  it.each<[string, unknown]>([
    ['text around the object', `Here it is: ${JSON.stringify({ positions })}`],
    ['a missing position', { positions: [positions[0]] }],
    ['a repeated position', { positions: [positions[0], positions[0]] }],
    ['a position for another finding', { positions: [positions[0], { ...positions[1], finding: 'F3' }] }],
    ['an unknown position', { positions: [positions[0], { ...positions[1], position: 'maybe' }] }],
    ['a blank reason', { positions: [positions[0], { ...positions[1], reason: ' ' }] }],
    ['a long reason', { positions: [positions[0], { ...positions[1], reason: 'x'.repeat(1_001) }] }],
    ['an unknown key', { positions, decision: 'must-fix' }],
  ])('should count %s as a failed run that is not repeated', async (_name, value) => {
    await escalate();
    await adviseOpen();
    expect(await answer(value)).toMatchObject({ state: 'escalated', openFindings: 2, advice: 'failed' });
    expect(await refused(adviseOpen)).toMatchObject({ code: 'ReviewCycleClosed' });
    expect(await round('summary')).toMatchObject({ advice: 'failed', positions: [] });
  });

  it('should store an unavailable third model as a failed run', async () => {
    await escalate();
    await adviseOpen();
    expect(await round('advise-record', { verdicts: [{ reviewer: 'neon', unavailable: 'It did not answer.' }] })).toMatchObject({ advice: 'failed' });
  });

  it('should refuse a third model that is not independent, and a call in another state', async () => {
    expect(await refused(adviseOpen)).toMatchObject({ code: 'ReviewCycleClosed' });
    await escalate();
    for (const model of ['claude-opus-5-6', 'gpt-6.3-astra', 'GPT-6.3-Astra']) expect(await refused(() => adviseOpen({ reviewers: [{ ...adviser, model }] }))).toMatchObject({ code: 'NoIndependentReviewer' });
    for (const reviewers of [undefined, [], [adviser, { ...adviser, name: 'other' }], [{ name: 'neon' }]]) expect(await refused(() => adviseOpen({ reviewers }))).toMatchObject({ code: 'InvalidParams' });
    await adviseOpen();
    for (const verdicts of [undefined, [], [{ reviewer: 'neon' }], [{ reviewer: 'other', unavailable: 'x' }]]) expect(await refused(() => round('advise-record', { verdicts }))).toMatchObject({ code: 'InvalidParams' });
  });

  it('should accept only one of two concurrent calls', async () => {
    await escalate();
    const expectedGateRevision = (await project.gates()).revision;
    const results = await Promise.all([adviseOpen({ expectedGateRevision }), adviseOpen({ expectedGateRevision })].map(failureOf));
    expect(results.filter((failure) => failure === undefined)).toHaveLength(1);
    expect(results.find((failure) => failure)).toMatchObject({ code: 'RevisionConflict' });
  });

  it('should keep the attempt used after a stop, and mark it as interrupted by the decision', async () => {
    await escalate();
    await adviseOpen();
    expect(await refused(adviseOpen)).toMatchObject({ code: 'ReviewCycleClosed' });
    await round('decide', { decisions: ['F1', 'F2'].map((finding) => ({ finding, decision: 'accept-risk', reason: 'Low traffic.' })) });
    expect(await round('summary')).toMatchObject({ state: 'human-decided', advice: 'interrupted' });
    expect(await refused(answer)).toMatchObject({ code: 'ReviewRoundConflict' });
  });
});
