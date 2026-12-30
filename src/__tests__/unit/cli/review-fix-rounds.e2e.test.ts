import { readFileSync } from 'node:fs';
import { AUTHORS, completed, design, designed, e2eCase, E2E_FILE, excluded, Feature, filesBelow, initRepositoryWith, map, REASON, restart, start, stub, useGatedRuntime, world, write, type Json } from './gated-runtime';

/** Full reviews, fix reviews, the late-finding rule, and follow-ups, through the packed runtime over stdio. */

const person = (name: string): Json => ({ name, provider: 'codex', model: `model-${name}` });
const section = (id: string, text = 'Complete checkout'): string => [
  `### ${id}: Checkout ${id}`, `**Objective:** ${text}`, '**EARS Specification:** WHEN a cart is valid, THE system SHALL create an order.', '**Acceptance Criteria:** 1. A persisted order is returned.',
].join('\n');
/** The sections `FR-1`, `FR-2`, and `FR-3` with these texts, each with 4 lines after the title. */
const artifact = (...texts: string[]): string => ['# Requirements', ...['FR-1', 'FR-2', 'FR-3'].map((id, index) => section(id, texts[index]))].join('\n');
const large = (last = 'end'): string => [artifact(), ...Array.from({ length: 4_997 }, (_, id) => `### Note ${id}\ntext`), last].join('\n');
const blocking = (id: string, fields: Json = {}): Json => ({ id, class: 'blocking', location: 'FR-1', statement: `Statement of ${id}.`, proposed_change: 'Change it.', ...fields });
const bug = (id: string, fields: Json = {}): Json => ({ id, severity: 'important', path: 'src/order.ts', line: 1, trigger: 'Two calls.', impact: 'Two orders.', evidence: 'No guard.', fix: 'Add one.', behavioral: false, ...fields });
const reject = (findings: Json[], ...answers: Json[]): Json => ({ result: 'reject', findings, answers });
const answer = (finding: string, value = 'resolved'): Json => ({ finding, answer: value });
const maintain = (finding: string): Json => reject([], answer(finding, 'maintained'));
const dispute = (finding: string, fields: Json = {}): Json => ({ finding, response: 'disputed', reason: 'It is in FR-1.', ...fields });
const fixed = (finding: string): Json => ({ finding, response: 'fixed' });
const scenario = { start: 'A cart.', action: 'Pay two times.', wrong_result: 'Two orders.' };
const textOf = (result: Json, reviewer = 'a'): string => result.handoffs.find((handoff: Json) => handoff.reviewer === reviewer).text;
const LATE = 'goes to the follow-up list of the human';

/** A requirements review with these reviewers and an open round 1. */
async function review(names: string[], content = artifact()): Promise<Feature> {
  const feature = await start();
  feature.reviewType = 'requirements';
  await feature.submit('requirements', content);
  await feature.open({ reviewers: names.map(person) });
  return feature;
}
const respond = (feature: Feature, ...responses: Json[]): Promise<Json> => feature.open({ responses });
/** Round 2 is open for a fix review of each reviewer, after a change of FR-1 only. Each reviewer owns the finding with its number. */
async function fixRound(names: string[]): Promise<Feature> {
  const feature = await review(names);
  await feature.send(Object.fromEntries(names.map((name) => [name, reject([blocking(name)])])));
  await feature.submit('requirements', artifact('Changed'));
  await respond(feature, ...names.map((_, index) => fixed(`F${index + 1}`)));
  return feature;
}

useGatedRuntime();

describe('full and fix reviews', () => {
  it('E2E-8: asks a tasks review for each case that its owner task cannot run', async () => {
    const sentence = 'Report each e2e case that needs work of a task that is not its owner task and not a dependency of the owner task.';
    const tasks = await designed();
    write(E2E_FILE, 'test');
    await tasks.submit('tasks', map(e2eCase(1, 'FR-1.1, FR-1.2'), excluded('NFR-1.1', REASON)));
    tasks.reviewType = 'tasks';
    expect(textOf(await tasks.open({ reviewers: [person('a')] }))).toContain(sentence);
    const requirements = await start();
    requirements.reviewType = 'requirements';
    await requirements.submit('requirements', artifact());
    expect(textOf(await requirements.open({ reviewers: [person('a')] }))).not.toContain(sentence);
  });

  it('E2E-9: has the limits of a full and of a fix review', async () => {
    const many = (count: number, fields: Json = {}): Json => reject(Array.from({ length: count }, (_, id) => blocking(`A${id}`, fields)));
    const full: Array<[string, (feature: Feature) => Json, string | undefined]> = [
      ['30 findings', () => many(30), undefined], ['31 findings', () => many(31), 'too-many-findings'],
      ['24,576 characters', (feature) => ({ text: feature.verdict('a').padEnd(24_576) }), undefined], ['24,577 characters', (feature) => ({ text: feature.verdict('a').padEnd(24_577) }), 'too-long'],
      ['no complete', () => ({ complete: undefined }), 'missing-complete'], ['an unknown key', () => ({ extra: 1 }), 'schema'],
    ];
    for (const [name, make, code] of full) {
      const feature = await review(['a']);
      const result = await feature.send({ a: make(feature) });
      expect([name, result.verdicts[0].status === 'unavailable' ? result.verdicts[0].code : undefined, result.openFindings]).toEqual([name, code, name === '30 findings' ? 30 : 0]);
      if (code) expect(feature.event('verdicts').data.entries).toEqual([{ reviewer: 'a', status: 'unavailable', reason: 'malformed', code, detail: expect.any(String) }]);
    }
    const fix: Array<[string, (feature: Feature) => Json, string | undefined]> = [
      ['12 findings', () => ({ ...many(12), answers: [answer('F1')] }), undefined], ['13 findings', () => ({ ...many(13), answers: [answer('F1')] }), 'too-many-findings'],
      ['8,193 characters', (feature) => ({ text: feature.verdict('a', { answers: [answer('F1')] }).padEnd(8_193) }), 'too-long'], ['complete: false', () => ({ answers: [answer('F1')], complete: false }), undefined],
    ];
    for (const [name, make, code] of fix) {
      const feature = await fixRound(['a']);
      const result = await feature.send({ a: make(feature) });
      expect([name, result.verdicts[0].code, result.state]).toEqual([name, code, code ? 'awaiting-choice' : name === '12 findings' ? 'in-review' : 'consensus']);
    }
  });

  it('E2E-10: gives the handoff of a full review and of a fix review', async () => {
    const feature = await start();
    feature.reviewType = 'requirements';
    await feature.submit('requirements', artifact());
    const first = textOf(await feature.open({ reviewers: [person('a')] }));
    for (const part of ['This is a full review. Read the complete subject', 'at most 30 blocking and 12 other findings', 'at most 24576 characters', 'Set `complete` to true only when']) expect(first).toContain(part);
    expect(first).not.toContain(LATE);
    await feature.send({ a: reject([blocking('A')]) });
    await feature.submit('requirements', artifact('Changed'));
    const second = textOf(await respond(feature, fixed('F1')));
    for (const part of ['This is a fix review', 'at most 12 blocking and 12 other findings', 'at most 8192 characters', 'Changed parts:\n- FR-1', '`answers`: F1.', LATE, 'Do not read the complete subject again']) expect(second).toContain(part);
  });

  it('E2E-11: repeats a full review that was not complete', async () => {
    const feature = await review(['a']);
    expect(await feature.send({ a: { complete: false } })).toMatchObject({ state: 'in-review', verdicts: [{ status: 'approve', counted: 'reject', marks: ['review not complete'] }] });
    expect(await feature.round('summary')).toMatchObject({ notComplete: ['a'], results: [{ marks: ['review not complete'] }] });
    expect(textOf(await respond(feature))).toContain('This is a full review');
    expect(await feature.send({ a: reject([blocking('A')]) })).toMatchObject({ openFindings: 1 });
    expect(feature.cycle().findings.F1).toMatchObject({ state: 'open' });
    expect(feature.cycle().findings.F1).not.toHaveProperty('late');
  });

  it('E2E-12: escalates after round 5 with a review that is not complete', async () => {
    const feature = await review(['a']);
    for (let round = 1; round <= 5; round += 1) {
      if (round > 1) await respond(feature);
      expect(await feature.send({ a: { complete: false } })).toMatchObject({ round, state: round < 5 ? 'in-review' : 'escalated' });
    }
    expect(await feature.round('summary')).toMatchObject({ state: 'escalated', notComplete: ['a'] });
  });

  it('E2E-13: gives a full review to each reviewer when a changed subject cannot be compared', async () => {
    const feature = await review(['a', 'b'], large());
    await feature.send({ a: {}, b: reject([blocking('B')]) });
    await feature.submit('requirements', large('changed'));
    const opened = await respond(feature, fixed('F1'));
    for (const name of ['a', 'b']) for (const part of ['This is a full review', 'cannot show what changed since your last verdict']) expect(textOf(opened, name)).toContain(part);
  });
});

describe('the late-finding rule', () => {
  const settled = (findings: Json[]): Json => reject(findings, answer('F1'));
  const states = (feature: Feature, first = 2): Json[] => Object.entries<Json>(feature.cycle().findings).filter(([id]) => Number(id.slice(1)) >= first).map(([, { state, late, via, reason }]) => [state, via ?? (late ? 'late' : undefined), reason]);
  const FOLLOW_UP = ['follow-up', 'late', 'not-reproduced'];

  it('E2E-14: blocks for a changed part and for its effect only', async () => {
    const feature = await fixRound(['a']);
    await feature.send({ a: settled([blocking('A1'), blocking('A2', { location: 'FR-2', caused_by: 'FR-1' }), blocking('A3', { location: 'FR-2', caused_by: 'FR-2' }), blocking('A4', { location: 'FR-2', late_reason: 'Seen now.' })]) });
    expect(states(feature)).toEqual([['open', undefined, undefined], ['open', 'caused-by', undefined], FOLLOW_UP, FOLLOW_UP]);
    const { findings } = await feature.round('summary');
    expect(findings).toMatchObject([{ id: 'F2' }, { id: 'F3', via: 'caused-by' }]);
    expect(findings[0]).not.toHaveProperty('via');
  });

  it('E2E-15: needs evidence for a late spec finding', async () => {
    const two = (decision = 'x'): string => [design.replaceAll('FR-1, NFR-1', 'FR-1, FR-2, FR-3'), '### D-2: Second', '**Covers:** FR-2', '**Decision:** x', '**Failure behavior:** x', '**Verification:** x'].join('\n').replace('Commit the order atomically.', decision);
    const feature = await start();
    feature.reviewType = 'design';
    await feature.submit('requirements', artifact());
    await feature.approve('requirements');
    await feature.submit('design', two());
    await feature.open({ reviewers: [person('a')] });
    await feature.send({ a: reject([blocking('A', { location: 'D-1' })]) });
    await feature.submit('design', two('Changed'));
    await respond(feature, fixed('F1'));
    const late = (fields: Json): Json => blocking('A', { location: 'D-2', ...fields });
    const findings = [
      { scenario, unusual_events: 0 }, { conflicts_with: 'D-1', unusual_events: 1 }, { conflicts_with: 'requirements:FR-1', unusual_events: 0 }, { scenario, unusual_events: 2 }, { conflicts_with: 'D-1' }, { scenario: 5, unusual_events: 0 }, {},
    ].map((fields, index) => ({ ...late(fields), id: `A${index}` }));
    expect((await feature.send({ a: settled(findings) })).verdicts).toMatchObject([{ status: 'reject' }]);
    const unusual = ['follow-up', 'late', 'unusual-events'];
    expect(states(feature)).toEqual([['open', 'late', undefined], ['open', 'late', undefined], ['open', 'late', undefined], unusual, unusual, FOLLOW_UP, FOLLOW_UP]);
  });

  it('E2E-16: needs evidence for a late code finding', async () => {
    const feature = await completedReview(['a']);
    await feature.send({ a: reject([bug('A')]) });
    write('src/lock.ts', 'export const lock = 1;');
    await feature.gate('regression');
    await respond(feature, dispute('F1', { cites: 'src/order.ts' }));
    const findings = [
      { reproduction: 'npm test', unusual_events: 1 }, { reproduction: 'npm test', unusual_events: 0, unconfirmed: true }, { behavioral: true }, { reproduction: 5, unusual_events: 0 }, { reproduction: 'npm test', unusual_events: 3 },
    ].map((fields, index) => bug(`A${index}`, fields));
    expect((await feature.send({ a: settled(findings) })).verdicts).toMatchObject([{ status: 'reject' }]);
    expect(states(feature)).toEqual([['open', 'late', undefined], FOLLOW_UP, FOLLOW_UP, FOLLOW_UP, ['follow-up', 'late', 'unusual-events']]);
  });

  it('E2E-17: counts a reject with follow-ups only as an approval', async () => {
    const feature = await review(['a', 'b']);
    expect(await feature.send({ a: {}, b: {} })).toMatchObject({ state: 'consensus' });
    await feature.submit('requirements', artifact('Changed'));
    await respond(feature);
    const text = feature.verdict('b', reject([blocking('B', { location: 'FR-2' })]));
    expect(await feature.send({ a: {}, b: { text } })).toMatchObject({ state: 'consensus', openFindings: 0 });
    expect((await feature.round('summary')).results.at(-1)).toMatchObject({ reviewer: 'b', result: 'reject', counted: 'approve', marks: ['reject, follow-ups only'] });
    expect(JSON.stringify(feature.event('verdicts').data.entries[1].verdict)).toBe(text);
    expect(feature.cycle().findings.F1).toMatchObject({ state: 'follow-up' });
    expect(feature.cycle().findings.F1).not.toHaveProperty('response');
    expect(await respond(feature)).toMatchObject({ code: 'ReviewCycleClosed' });
  });

  it('E2E-20: resolves each place of an unchanged spec above the limits of the section index', async () => {
    const run = async (extra: Json, newer = false): Promise<[Json, Feature]> => {
      const feature = await review(['a', 'b'], large());
      await feature.send({ a: reject([blocking('A')]), b: reject([blocking('B')]) });
      await respond(feature, dispute('F1'), dispute('F2'));
      if (newer) await feature.submit('requirements', large('end\nmore'));
      await feature.send({ a: settled([blocking('A1', { conflicts_with: 'FR-2', unusual_events: 0 }), blocking('A2', { location: 'line:3' })]) });
      return [await feature.send({ b: reject([blocking('B1', extra)], answer('F2')) }), feature];
    };
    for (const newer of [false, true]) {
      const [, feature] = await run({ location: 'line:4' }, newer);
      expect(feature.cycle().findings).toMatchObject({ F3: { state: 'open', late: true }, F4: { state: 'follow-up', match: ['F5'] }, F5: { state: 'follow-up', match: ['F4'] } });
      const [result] = await run({ location: `line:${large().split('\n').length + 1}` }, newer);
      expect(result.verdicts.at(-1)).toMatchObject({ reviewer: 'b', status: 'unavailable', code: 'unknown-location' });
    }
  });
});

describe('follow-ups of other reviewers', () => {
  /** After round 2: F3 is a follow-up of `a`, and F2 is an open finding of `b`. */
  const followUp = async (names = ['a', 'b']): Promise<Feature> => {
    const feature = await fixRound(names);
    await feature.send({ a: reject([blocking('A1', { location: 'FR-2' })], answer('F1')), b: maintain('F2') });
    expect(feature.cycle().findings.F3).toMatchObject({ state: 'follow-up', by: 'a' });
    return feature;
  };

  it('E2E-18: opens a follow-up that another reviewer confirms', async () => {
    const cases: Array<[Json, string, Json]> = [
      [{ ...reject([], answer('F2')), confirms: ['F3'] }, 'open', { counted: 'reject', status: 'reject' }],
      [{ answers: [answer('F2')], confirms: ['F3'] }, 'open', { counted: 'reject', status: 'approve', marks: ['confirms'] }],
      [{ ...reject([], answer('F2')), confirms: ['F9'] }, 'follow-up', { status: 'unavailable', code: 'unknown-follow-up' }],
      [reject([blocking('B1', { location: 'FR-2' })], answer('F2')), 'follow-up', { counted: 'approve' }],
    ];
    for (const [entry, state, verdict] of cases) {
      const feature = await followUp();
      const opened = await respond(feature, dispute('F2'));
      expect(opened.handoffs.map(({ reviewer }: Json) => reviewer)).toEqual(['b']);
      const { follow_up_files: [file] } = feature.event('input').data.reviewers.find(({ name }: Json) => name === 'b');
      expect(feature.file(file).data.findings).toMatchObject([{ id: 'F3', by: 'a', statement: 'Statement of A1.' }]);
      expect((await feature.send({ b: entry })).verdicts).toMatchObject([verdict]);
      expect(feature.cycle().findings.F3).toMatchObject({ state, by: 'a', owner: 'a', ...(state === 'open' ? { confirmed_by: ['b'] } : {}) });
    }
  });

  it('E2E-57: gives a confirmed follow-up of a dropped reviewer to the reviewer that confirms it', async () => {
    const feature = await followUp();
    await feature.submit('requirements', artifact('Changed again'));
    await respond(feature, fixed('F2'));
    expect(await feature.send({ a: 'run-failed', b: maintain('F2') })).toMatchObject({ state: 'awaiting-choice' });
    expect(await feature.round('choose', { choice: 'continue', entries: [{ reviewer: 'a', action: 'drop' }] })).toMatchObject({ state: 'in-review' });
    await respond(feature, dispute('F2'));
    await feature.send({ b: { ...reject([], answer('F2')), confirms: ['F3'] } });
    expect(feature.cycle().findings.F3).toMatchObject({ state: 'open', by: 'a', owner: 'b' });
  });

  it('E2E-19: asks both reviewers about a possible match in the next round', async () => {
    const feature = await fixRound(['a', 'b', 'c']);
    const late = (id: string, own: string): Json => reject([blocking(id, { location: 'FR-2' })], answer(own));
    await feature.send({ a: late('A1', 'F1'), b: late('B1', 'F2'), c: maintain('F3') });
    expect(feature.cycle().findings).toMatchObject({ F4: { by: 'a', match: ['F5'] }, F5: { by: 'b', match: ['F4'] } });
    const opened = await respond(feature, dispute('F3'));
    expect(opened.handoffs.map(({ reviewer }: Json) => reviewer)).toEqual(['a', 'b', 'c']);
    const question = (id: string): string => `at the same place as one of yours: ${id}. Decide about each one: the same defect or not.`;
    expect(textOf(opened, 'a')).toContain(question('F5'));
    expect(textOf(opened, 'b')).toContain(question('F4'));
    expect(textOf(opened, 'c')).not.toContain('at the same place');
  });
});

describe('the follow-up list of a spec phase', () => {
  const LATE_SPOT = { location: 'FR-2' };
  /** Consensus in round 2 of cycle 1; F3 is a follow-up of `a`. */
  const consensus = async (): Promise<Feature> => {
    const feature = await fixRound(['a', 'b']);
    expect(await feature.send({ a: reject([blocking('A1', LATE_SPOT)], answer('F1')), b: { answers: [answer('F2')] } })).toMatchObject({ state: 'consensus' });
    return feature;
  };
  const status = async (feature: Feature): Promise<Json> => (await feature.status()).gates[feature.reviewType];
  const delegated = (feature: Feature): Promise<Json> => {
    const { revision, sha } = feature.submitted.requirements!;
    return world.session.call('sdd-approve', { featureName: feature.name, phase: 'requirements', expectedRevision: revision, expectedArtifactSha256: sha, approvedBy: 'a', reviewSidecar: `review/a-requirements-r${revision}.json` });
  };
  const delegation = (): void => write('.spec/sdd-config.json', JSON.stringify({ approval: { mode: 'delegated-reviewer', reviewers: ['a', 'b'] } }));
  const unchanged = async (feature: Feature, run: () => Promise<Json>): Promise<Json> => {
    const before = feature.bytes();
    const result = await run();
    expect(feature.bytes()).toBe(before);
    return result;
  };

  it('E2E-35: shows the follow-ups of an earlier cycle in the summary and in status', async () => {
    const two = (decision = 'x'): string => [design.replaceAll('FR-1, NFR-1', 'FR-1, FR-2, FR-3'), '### D-2: Second', '**Covers:** FR-2', '**Decision:** x', '**Failure behavior:** x', '**Verification:** x'].join('\n').replace('Commit the order atomically.', decision);
    const feature = await start();
    await feature.submit('requirements', artifact());
    await feature.approve('requirements');
    feature.reviewType = 'design';
    await feature.submit('design', two());
    await feature.open({ reviewers: ['a', 'b'].map(person) });
    await feature.send({ a: reject([blocking('A', { location: 'D-1' })]), b: reject([blocking('B', { location: 'D-1' })]) });
    await feature.submit('design', two('Changed'));
    await respond(feature, fixed('F1'), fixed('F2'));
    await feature.send({ a: reject([blocking('A1', { location: 'D-2' })], answer('F1')), b: reject([blocking('B1', { location: 'D-2', scenario, unusual_events: 2 })], answer('F2')) });
    const read = async (): Promise<Json> => {
      const [{ followUps }, { followUps: count, acceptedFollowUps, round, deadlines }] = [await feature.round('summary'), await status(feature)];
      return { followUps, count, acceptedFollowUps, round, deadlines };
    };
    const entry = (id: string, own: string, reviewer: string, reason: string, match: string): Json => ({
      reference: `c1:${id}`, reviewer, kind: 'blocking', place: 'D-2', statement: `Statement of ${own}.`, path: expect.stringContaining('-verdicts.json'), round: 2, reason, state: 'follow-up', pending: true, possibleMatch: [`c1:${match}`],
    });
    const listed = [entry('F3', 'A1', 'a', 'not-reproduced', 'F4'), entry('F4', 'B1', 'b', 'unusual-events', 'F3')];
    expect(await read()).toMatchObject({ followUps: listed, count: 2, acceptedFollowUps: 0 });
    await feature.round('follow-up', { decisions: [{ finding: 'F3', decision: 'accepted' }] });
    await feature.round('start-cycle', { instruction: 'Again.' });
    const later = { followUps: [{ ...listed[0], state: 'accepted', pending: false }, listed[1]], count: 2, acceptedFollowUps: 1 };
    expect(await read()).toMatchObject({ ...later, round: 0 });
    await feature.open({ reviewers: [person('a')] });
    const open = await read();
    expect(open).toMatchObject({ ...later, round: 1, deadlines: { a: expect.any(String) } });
    await restart();
    expect(await read()).toEqual(open);
    await feature.send({ a: {} });
    expect(await read()).toMatchObject(later);
  });

  it('E2E-36: needs a human for a phase with a follow-up', async () => {
    delegation();
    const feature = await consensus();
    expect(await unchanged(feature, () => delegated(feature))).toMatchObject({ code: 'ReviewConsensusMissing', details: { condition: 'follow-ups' } });
    expect(await feature.approve('requirements')).toMatchObject({ approved: true });
    expect(feature.cycle().findings.F3).toMatchObject({ state: 'accepted' });
    expect(feature.event('decision').data).toMatchObject({ source: 'approval', decisions: [{ finding: 'c1:F3', decision: 'accepted' }] });
  });

  it('E2E-37: closes a round with a held verdict before a decision', async () => {
    const feature = await fixRound(['a', 'b']);
    await feature.send({ a: reject([blocking('A1', LATE_SPOT)], answer('F1')) });
    for (const run of [() => feature.approve('requirements'), () => feature.round('decide', { decisions: [{ finding: 'F1', decision: 'overruled' }, { finding: 'F2', decision: 'overruled' }] })]) {
      expect(await unchanged(feature, run)).toMatchObject({ code: 'ReviewRoundConflict' });
    }
    expect(await feature.round('stop')).toMatchObject({ state: 'escalated' });
    expect(await feature.round('summary')).toMatchObject({ followUps: [{ reference: 'c1:F3', pending: true }] });
    expect(await feature.approve('requirements')).toMatchObject({ approved: true });
    expect(feature.cycle().findings).toMatchObject({ F2: { state: 'overruled' }, F3: { state: 'accepted' } });
  });

  it('E2E-40: carries a directed follow-up into a new cycle until its fix', async () => {
    const feature = await consensus();
    expect(await feature.round('follow-up', { decisions: [{ finding: 'F3', decision: 'must-change' }] })).toMatchObject({ state: 'in-review', requiredFixes: 1 });
    await feature.round('start-cycle', { instruction: 'Again.' });
    expect(feature.cycle().findings).toMatchObject({ H1: { state: 'required', from: 'c1:F3' } });
    const open = (): Promise<Json> => feature.open({ reviewers: [person('a')], responses: [fixed('H1')] });
    expect(await unchanged(feature, open)).toMatchObject({ code: 'ReviewResponseMissing' });
    await feature.submit('requirements', artifact('Changed', 'Changed too'));
    expect(await open()).toMatchObject({ cycle: 2, round: 1 });
    expect(await feature.send({ a: {} })).toMatchObject({ state: 'consensus' });
    expect((await feature.round('summary')).followUps).toMatchObject([{ reference: 'c1:F3', state: 'directed', pending: false }]);
  });

  it('E2E-56: accepts a follow-up with an approval in a cycle with zero rounds', async () => {
    delegation();
    const feature = await consensus();
    await feature.round('start-cycle', { instruction: 'Again.' });
    expect((await feature.round('summary')).followUps).toMatchObject([{ reference: 'c1:F3', pending: true }]);
    expect(await unchanged(feature, () => delegated(feature))).toMatchObject({ code: 'ReviewConsensusMissing' });
    expect(await feature.approve('requirements')).toMatchObject({ approved: true });
    expect(feature.spec().review_gates.cycles.requirements[0].findings.F3).toMatchObject({ state: 'accepted' });
    expect(feature.event('decision').data).toMatchObject({ decisions: [{ finding: 'c1:F3', decision: 'accepted' }] });
  });
});

describe('the follow-up list of a code review', () => {
  /** Round 2 of the code review is recorded, with these late findings of `a`, which get the IDs F2, F3, and so on. */
  const reviewed = async (late: Json[]): Promise<Feature> => {
    const feature = await completedReview(['a']);
    await feature.send({ a: reject([bug('A')]) });
    write('src/lock.ts', 'export const lock = 1;');
    await feature.gate('regression');
    await respond(feature, dispute('F1', { cites: 'src/order.ts' }));
    await feature.send({ a: reject(late, answer('F1')) });
    return feature;
  };
  const followUp = (feature: Feature, ...decisions: Array<[string, string]>): Promise<Json> => feature.round('follow-up', { decisions: decisions.map(([finding, decision]) => ({ finding, decision })) });
  const phase = (feature: Feature): string => feature.spec().phase;
  /** Changes the code, proves the fix, and passes the regression gate. */
  const fix = async (feature: Feature, id: string): Promise<void> => {
    write('src/order.ts', `fixed ${id}`);
    expect(await feature.gate('fix-check', { findings: [id], command: stub('pass'), reason: 'The guard has a unit test.' })).toMatchObject({ observed: { exitCode: 0 } });
    expect(await feature.gate('regression')).toMatchObject({ regression: 'passed' });
  };

  it('E2E-38: completes the feature after each follow-up is settled', async () => {
    const feature = await reviewed([bug('A1'), bug('A2')]);
    expect(feature.cycle().state).toBe('consensus');
    expect(await feature.gate('finish')).toMatchObject({ code: 'GateNotSatisfied', details: { conditions: [{ reason: 'a follow-up of the code review is not accepted' }] } });
    expect(await feature.status()).toMatchObject({ nextAction: { kind: 'review-follow-ups' }, guide: expect.stringContaining('Follow-up list'), gates: { code: { gate: 'open', followUps: 2 } } });
    expect(await followUp(feature, ['F2', 'accepted'], ['F3', 'must-fix'])).toMatchObject({ state: 'in-review', requiredFixes: 1 });
    await fix(feature, 'H1');
    await respond(feature, fixed('H1'));
    expect(await feature.send({ a: {} })).toMatchObject({ state: 'consensus', completed: true });
    expect((await feature.round('summary')).followUps).toMatchObject([{ reference: 'c1:F2', state: 'accepted', pending: false }, { reference: 'c1:F3', state: 'directed', pending: false }]);
    expect(phase(feature)).toBe('implementation-completed');
  });

  it('E2E-39: accepts the follow-ups with the confirmation of an escalated review', async () => {
    const feature = await completedReview(['a', 'b']);
    await feature.send({ a: reject([bug('A')]), b: { complete: false } });
    write('src/lock.ts', 'export const lock = 1;');
    await feature.gate('regression');
    await respond(feature, dispute('F1', { cites: 'src/order.ts' }));
    await feature.send({ a: reject([bug('A1')], answer('F1')), b: { complete: false } });
    expect(await feature.round('stop')).toMatchObject({ state: 'escalated', openFindings: 0 });
    const { changeIdentity, followUps } = await feature.round('summary');
    expect(followUps).toMatchObject([{ reference: 'c1:F2', pending: true }]);
    expect(await feature.round('decide', { decisions: [], confirm: changeIdentity })).toMatchObject({ completed: true });
    expect(feature.cycle().findings.F2).toMatchObject({ state: 'accepted' });
    expect(feature.event('confirm').data).toMatchObject({ accepted: ['c1:F2'] });
  });

  it('E2E-54: accepts a directed follow-up with a later human decision', async () => {
    const first = await reviewed([bug('A1')]);
    await followUp(first, ['F2', 'must-fix']);
    await first.round('decide', { decisions: [{ finding: 'H1', decision: 'accept-risk', reason: 'It is rare.' }] });
    expect(first.cycle().findings).toMatchObject({ F2: { state: 'accepted' }, H1: { state: 'accept-risk' } });
    await first.round('start-cycle', { instruction: 'Again.' });
    expect(first.cycle().findings).toEqual({});
    await first.open({ reviewers: [person('b')] });
    expect(await first.send({ b: {} })).toMatchObject({ cycle: 2, state: 'consensus', completed: true });
  });

  it('E2E-54: completes the feature when the human accepts the only follow-up', async () => {
    const second = await reviewed([bug('A1')]);
    expect(phase(second)).toBe('implementation');
    expect(await followUp(second, ['F2', 'accepted'])).toMatchObject({ state: 'consensus', completed: true });
  });

  it('E2E-55: keeps a directed fix open in a new cycle', async () => {
    const feature = await reviewed([bug('A1')]);
    await followUp(feature, ['F2', 'must-fix']);
    await feature.round('start-cycle', { instruction: 'Again.' });
    expect(feature.cycle().findings).toMatchObject({ H1: { state: 'required', from: 'c1:F2' } });
    const open = (): Promise<Json> => feature.open({ reviewers: [person('a')], responses: [fixed('H1')] });
    const before = feature.bytes();
    expect(await open()).toMatchObject({ code: 'ReviewResponseMissing' });
    expect(feature.bytes()).toBe(before);
    await fix(feature, 'H1');
    expect(await open()).toMatchObject({ cycle: 2, round: 1 });
    expect(phase(feature)).toBe('implementation');
    expect(await feature.send({ a: {} })).toMatchObject({ completed: true });
    expect((await feature.round('summary')).followUps).toMatchObject([{ reference: 'c1:F2', pending: false }]);
  });
});

it('E2E-21: stores and shows no credential of a verdict', async () => {
  const secret = 'https://user:sampleSecret7@example.invalid/x';
  const feature = await fixRound(['a']);
  const finding = blocking('A1', { statement: `See ${secret}.`, scenario: { ...scenario, start: secret }, caused_by: { argv: ['curl', secret], [secret]: 1 }, unusual_events: 0 });
  const recorded = await feature.send({ a: reject([finding], answer('F1')) });
  expect(recorded.verdicts).toMatchObject([{ status: 'reject', findings: ['F2'] }]);
  const shown = [recorded, await feature.round('summary')].map((result) => JSON.stringify(result));
  for (const text of [...filesBelow(feature.folder).map((file) => readFileSync(file, 'utf8')), ...shown]) expect(text).not.toContain('sampleSecret7');
});

/** A feature with every task complete, a regression pass, and an open round 1 of its code review. */
async function completedReview(names: string[]): Promise<Feature> {
  initRepositoryWith('README.md');
  const feature = await completed(stub('pass'));
  await feature.gate('regression');
  expect(await feature.round('open', { authors: AUTHORS, reviewers: names.map(person) })).toMatchObject({ round: 1, roundOpen: true });
  return feature;
}
