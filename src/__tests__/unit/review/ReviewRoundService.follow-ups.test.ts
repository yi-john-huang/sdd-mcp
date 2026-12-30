import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { GateService } from '../../../application/services/GateService';
import { guide } from '../../../application/services/GuideCatalog';
import { newCycle } from '../../../application/services/ReviewCycle';
import { ReviewRoundService, type ReviewRoundRequest } from '../../../application/services/ReviewRoundService';
import { checkClarity } from '../../helpers/message-clarity';
import { failureOf, GatedProject, passing, person, SpecReview, type Json } from './gated-project';

const section = (id: number, text = 'a'): string => [
  `### FR-${id}: Checkout`, `**Objective:** ${text}`, '**EARS Specification:** WHEN a cart is valid, THE system SHALL create an order.', '**Acceptance Criteria:** 1. A persisted order is returned.',
].join('\n');
const artifact = (...texts: string[]): string => ['# Requirements', ...texts.map((text, index) => section(index + 1, text))].join('\n');
const finding = (id: string, fields: Json = {}): Json => ({ id, class: 'blocking', location: 'FR-1', statement: `Statement of ${id}.`, proposed_change: 'Change it.', ...fields });
const answered = (id: string, ...findings: Json[]): Json => ({ result: findings.length > 0 ? 'reject' : 'approve', findings, answers: [{ finding: id, answer: 'resolved' }] });

describe('ReviewRoundService: the follow-up list of a spec phase', () => {
  let review: SpecReview;
  /** Consensus in round 2 with the follow-ups F3 of `a` and F4 of `b` at one place. */
  const consensus = async (): Promise<void> => {
    review = await SpecReview.create('requirements');
    await review.submit(artifact('a', 'b'));
    await review.open({ reviewers: [person('a'), person('b')] });
    await review.record({ a: { result: 'reject', findings: [finding('A')] }, b: { result: 'reject', findings: [finding('B')] } });
    await review.submit(artifact('changed', 'b'));
    await review.open({ responses: ['F1', 'F2'].map((id) => ({ finding: id, response: 'fixed' })) });
    expect(await review.record({ a: answered('F1', finding('A1', { location: 'FR-2', statement: 'z'.repeat(400) })), b: answered('F2', finding('B1', { location: 'line:7', unusual_events: 2, scenario: { start: 'a', action: 'b', wrong_result: 'c' } })) })).toMatchObject({ state: 'consensus' });
  };
  const decide = (...decisions: Json[]): Promise<Json> => review.call('follow-up', { decisions });
  const refused = async (run: () => Promise<unknown>): Promise<Json> => {
    const before = await review.bytes();
    const error = await failureOf(run());
    expect(await review.bytes()).toBe(before);
    expect(checkClarity(error!.message, { maxSentences: 2, maxWords: 25 })).toEqual({ ok: true });
    return error!;
  };
  const status = async (): Promise<Json> => (await review.engine().getFeatureStatus({ projectRoot: review.root, featureName: 'one' })).gates!.requirements;
  const approve = (fields: Json = {}): Promise<unknown> => review.engine().approve({ projectRoot: review.root, featureName: 'one', phase: 'requirements', expectedRevision: 2, expectedArtifactSha256: review.current.requirements.sha as string, ...fields });
  afterEach(() => review?.remove());

  it('lists each follow-up in the summary and counts it in status, also in a new cycle', async () => {
    await consensus();
    const file = `.spec/specs/one/${(await review.records('verdicts')).at(-1)!.file}`;
    const expected = [
      { reference: 'c1:F3', reviewer: 'a', kind: 'blocking', place: 'FR-2', statement: 'z'.repeat(300), path: file, round: 2, reason: 'not-reproduced', state: 'follow-up', pending: true, possibleMatch: ['c1:F4'] },
      { reference: 'c1:F4', reviewer: 'b', kind: 'blocking', place: 'line:7', statement: 'Statement of B1.', path: file, round: 2, reason: 'unusual-events', state: 'follow-up', pending: true, possibleMatch: ['c1:F3'] },
    ];
    expect((await review.call('summary')).followUps).toEqual(expected);
    expect(await status()).toMatchObject({ followUps: 2, acceptedFollowUps: 0 });
    expect(await decide({ finding: 'F3', decision: 'accepted' })).toMatchObject({ state: 'consensus', openFindings: 0 });
    const [decision] = await review.records('decision');
    expect(decision!.data).toEqual({ decider: 'human', source: 'follow-up', subject: expect.any(String), decisions: [{ finding: 'c1:F3', decision: 'accepted' }], directed: [] });
    await review.call('start-cycle', { instruction: 'Again.' });
    const later = [{ ...expected[0], state: 'accepted', pending: false }, expected[1]];
    expect((await review.call('summary')).followUps).toEqual(later);
    expect(await status()).toMatchObject({ cycle: 2, round: 0, followUps: 2, acceptedFollowUps: 1 });
    await review.open({ reviewers: [person('a')] });
    expect((await review.call('summary')).followUps).toEqual(later);

    // A record of an earlier cycle can be damaged; the list then shows the reference in place of the text.
    await writeFile(path.join(review.root, file), '{}');
    expect((await review.call('summary')).followUps).toMatchObject([{ reference: 'c1:F3', statement: 'c1:F3' }, { statement: 'c1:F4' }]);
  });

  it('makes a required fix of a directed follow-up and carries it into a new cycle', async () => {
    await consensus();
    expect(await decide({ finding: 'c1:F3', decision: 'must-change' }, { finding: 'F4', decision: 'accepted' })).toMatchObject({ state: 'in-review', requiredFixes: 1, guide: guide('respond') });
    expect((await review.records('decision'))[0]!.data).toMatchObject({ decisions: [{ finding: 'c1:F3', decision: 'must-change' }, { finding: 'c1:F4', decision: 'accepted' }], directed: [{ id: 'H1', from: 'c1:F3', base: '2' }] });
    expect((await review.call('summary')).findings).toMatchObject([{ id: 'H1', kind: 'directed', state: 'required', statement: 'z'.repeat(300) }]);
    await review.call('start-cycle', { instruction: 'Again.' });
    expect((await review.records('start'))[0]!.data).toEqual({ decider: 'human', instruction: 'Again.', carried: [{ id: 'H1', from: 'c1:F3' }] });
    const open = (): Promise<Json> => review.open({ reviewers: [person('a')], responses: [{ finding: 'H1', response: 'fixed' }] });
    expect(await refused(open)).toMatchObject({ code: 'ReviewResponseMissing' });
    await review.submit(artifact('changed', 'again'));
    await open();
    expect((await review.call('summary')).followUps).toMatchObject([{ reference: 'c1:F3', state: 'directed', pending: false }, { state: 'accepted' }]);
  });

  it('rejects a wrong call and an open round', async () => {
    await consensus();
    expect(await refused(() => decide())).toMatchObject({ code: 'InvalidParams' });
    expect(await refused(() => decide({ finding: 'F9', decision: 'accepted' }))).toMatchObject({ code: 'InvalidParams', message: expect.stringContaining('F9') });
    expect(await refused(() => decide({ finding: 'F3', decision: 'must-fix' }))).toMatchObject({ code: 'InvalidParams' });
    expect(await refused(() => review.call('decide', { decisions: [{ finding: 'F3', decision: 'accepted' }] }))).toMatchObject({ code: 'InvalidParams' });
    await review.call('start-cycle', { instruction: 'Again.' });
    await review.open({ reviewers: [person('a')] });
    expect(await refused(() => decide({ finding: 'c1:F3', decision: 'accepted' }))).toMatchObject({ code: 'ReviewRoundConflict' });
  });

  it.each<[string, boolean, string]>([['with consensus', false, 'follow-ups'], ['with zero rounds', true, 'state']])('accepts each pending follow-up with the human approval of a cycle %s', async (_name, restarted, condition) => {
    await consensus();
    await decide({ finding: 'F4', decision: 'accepted' });
    if (restarted) await review.call('start-cycle', { instruction: 'Again.' });
    await writeFile(path.join(review.root, '.spec/sdd-config.json'), JSON.stringify({ approval: { mode: 'delegated-reviewer', reviewers: ['a', 'b'] } }));
    expect(await refused(() => approve({ approvedBy: 'a', reviewSidecar: 'review/a-requirements-r2.json' }))).toMatchObject({ code: 'ReviewConsensusMissing', details: { condition } });
    await rm(path.join(review.root, '.spec/sdd-config.json'));
    await approve();
    expect((await review.gates()).cycles.requirements[0].findings).toMatchObject({ F3: { state: 'accepted' }, F4: { state: 'accepted' } });
    expect((await review.records('decision')).at(-1)!.data).toMatchObject({ source: 'approval', decisions: [{ finding: 'c1:F3', decision: 'accepted' }] });
    expect(await status()).toMatchObject({ state: restarted ? 'human-decided' : 'consensus', acceptedFollowUps: 2 });
  });
});

describe('ReviewRoundService: the follow-up list of a code review', () => {
  let project: GatedProject;
  const round = async (action: string, fields: Json = {}): Promise<Json> => new ReviewRoundService(project.engine(), project.fileSystem)
    .execute({ projectRoot: project.root, featureName: 'one', type: 'code', action, expectedGateRevision: (await project.gates()).revision, ...fields } as ReviewRoundRequest);
  const gate = async (action: string): Promise<unknown> => new GateService(project.engine({ port: passing() }), project.fileSystem).execute({ projectRoot: project.root, featureName: 'one', action, expectedGateRevision: (await project.gates()).revision });
  const status = (): Promise<Json> => project.engine().getFeatureStatus({ projectRoot: project.root, featureName: 'one' }) as Promise<Json>;
  const followUp = { by: 'a', owner: 'a', kind: 'critical', state: 'follow-up', round: 2, since: 2, base: 'x', late: true, reason: 'not-reproduced' };
  const list = (count: number, fields: Json = {}): Json => Object.fromEntries(Array.from({ length: count }, (_, id) => [`F${id + 1}`, { ...followUp, ...fields }]));
  /** Stores code cycles by hand; the last one has consensus for the present content. */
  const store = async (findings: Json[], last: Json = {}): Promise<void> => {
    await gate('regression');
    const { regression: { pass: { subject } } } = await project.gates();
    const cycle = (own: Json, index: number): Json => ({
      ...newCycle(index + 1), rules: 2, state: 'consensus', rounds: 2, subject, approvals: { a: subject }, reviewers: [{ ...person('a'), status: 'active', last_verdict_round: 2, line: 1, owes_full: false }], findings: own,
      ...(index === findings.length - 1 ? last : {}),
    });
    await project.storeGates({ version: 2, cycles: { code: findings.map(cycle) } });
  };

  beforeEach(async () => { project = await GatedProject.create(); await project.feature(); });
  afterEach(() => project.remove());

  it('keeps the gate open until the last follow-up is settled', async () => {
    await store([list(1), list(1)]);
    expect(await status()).toMatchObject({ nextAction: { kind: 'review-follow-ups' }, guide: guide('follow-ups' as never), gates: { code: { state: 'consensus', gate: 'open', followUps: 2, acceptedFollowUps: 0 }, regression: 'passed' } });
    expect(await failureOf(gate('finish'))).toMatchObject({ code: 'GateNotSatisfied', details: { conditions: [{ gate: 'code-review', reason: 'a follow-up of the code review is not accepted' }] } });
    expect(await round('follow-up', { decisions: [{ finding: 'F1', decision: 'accepted' }] })).toMatchObject({ state: 'consensus', guide: guide('follow-ups' as never) });
    expect(await round('follow-up', { decisions: [{ finding: 'c1:F1', decision: 'accepted' }] })).toMatchObject({ state: 'consensus', completed: true, guide: guide('finish') });
    expect(await project.spec()).toMatchObject({ phase: 'implementation-completed' });
  });

  it('settles 1,152 follow-ups of six cycles in two calls', async () => {
    await store(Array.from({ length: 6 }, () => list(192)));
    const references = Array.from({ length: 1_152 }, (_, id) => `c${Math.floor(id / 192) + 1}:F${(id % 192) + 1}`);
    const decisions = references.map((reference, id) => ({ finding: reference, decision: id % 2 === 0 ? 'accepted' : 'must-fix' }));
    expect(await failureOf(round('follow-up', { decisions }))).toMatchObject({ code: 'InvalidParams' });
    expect(await round('follow-up', { decisions: decisions.slice(0, 1_000) })).toMatchObject({ state: 'in-review', requiredFixes: 500 });
    expect((await status()).gates.code).toMatchObject({ gate: 'open', followUps: 1_152, acceptedFollowUps: 500 });
    expect(await round('follow-up', { decisions: decisions.slice(1_000) })).toMatchObject({ state: 'in-review', requiredFixes: 576 });
    expect((await project.gates()).cycles.code.flatMap(({ findings }: Json) => Object.values<Json>(findings)).filter(({ state }: Json) => state === 'follow-up')).toEqual([]);
  });

  it('accepts the follow-ups with the confirmation and stores them in its record', async () => {
    await store([list(1), list(1)], { state: 'escalated', escalation: 'stopped' });
    const { changeIdentity } = await round('summary');
    expect(await round('decide', { decisions: [], confirm: changeIdentity })).toMatchObject({ state: 'human-decided', completed: true });
    const { events } = (await project.gates()).cycles.code.at(-1);
    expect(JSON.parse(await project.read(`.spec/specs/one/${events.at(-1).file}`)).data).toMatchObject({ accepted: ['c1:F1', 'c2:F1'] });
  });
});
