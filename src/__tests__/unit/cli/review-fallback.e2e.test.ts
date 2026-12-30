import { AUTHORS, completed, Feature, initRepositoryWith, restart, start, stub, useGatedRuntime, world, write, type Json } from './gated-runtime';

/** The fallback reviewer, the time limit, and a round that is recorded in parts, through the packed runtime over stdio. */

const person = (name: string, model = `model-${name}`): Json => ({ name, provider: 'codex', model });
const FALLBACK = { name: 'spare', provider: 'antigravity', model: 'gemini-4-neon' };
const AUTHOR_MODEL = AUTHORS[0]!.model;
const section = (id: string, text = 'Complete checkout'): string => [
  `### ${id}: Checkout ${id}`, `**Objective:** ${text}`, '**EARS Specification:** WHEN a cart is valid, THE system SHALL create an order.', '**Acceptance Criteria:** 1. A persisted order is returned.',
].join('\n');
const artifact = (...texts: string[]): string => ['# Requirements', ...['FR-1', 'FR-2', 'FR-3'].map((id, index) => section(id, texts[index]))].join('\n');
const blocking = (id: string, fields: Json = {}): Json => ({ id, class: 'blocking', location: 'FR-1', statement: `Statement of ${id}.`, proposed_change: 'Change it.', ...fields });
const answer = (finding: string, value = 'resolved'): Json => ({ finding, answer: value });
const reject = (findings: Json[], ...answers: Json[]): Json => ({ result: 'reject', findings, answers });
const maintain = (...ids: string[]): Json => reject([], ...ids.map((id) => answer(id, 'maintained')));
const resolve = (...ids: string[]): Json => ({ answers: ids.map((id) => answer(id)) });
const dispute = (finding: string): Json => ({ finding, response: 'disputed', reason: 'It is in FR-1.' });
const fixed = (finding: string): Json => ({ finding, response: 'fixed' });
const respond = (feature: Feature, ...responses: Json[]): Promise<Json> => feature.open({ responses });
const minutes = ({ started_at: from, deadline }: Json): number => (Date.parse(deadline) - Date.parse(from)) / 60_000;
const names = (result: Json): string[] => result.handoffs.map(({ reviewer }: Json) => reviewer);

async function submitted(): Promise<Feature> {
  const feature = await start();
  feature.reviewType = 'requirements';
  await feature.submit('requirements', artifact());
  return feature;
}
/** A requirements review with an open round 1. */
async function review(reviewers: string[], fields: Json = { fallback: FALLBACK }): Promise<Feature> {
  const feature = await submitted();
  await feature.open({ reviewers: reviewers.map((name) => person(name)), ...fields });
  return feature;
}
/** The open round `last`; `a` and `b` rejected round 1 and maintain F1 and F2 in each later round. */
async function openRound(last: number, fields?: Json): Promise<Feature> {
  const feature = await review(['a', 'b'], fields);
  await feature.send({ a: reject([blocking('A')]), b: reject([blocking('B')]) });
  for (let round = 2; round <= last; round += 1) {
    await respond(feature, dispute('F1'), dispute('F2'));
    if (round < last) await feature.send({ a: maintain('F1'), b: maintain('F2') });
  }
  return feature;
}
/** The result of a call that must not change `spec.json`. */
async function unchanged(feature: Feature, run: () => Promise<Json>): Promise<Json> {
  const before = feature.bytes();
  const result = await run();
  expect(feature.bytes()).toBe(before);
  return result;
}
const statusOf = async (feature: Feature): Promise<Json> => (await feature.status()).gates.requirements;

useGatedRuntime();

describe('round 1 with a fallback and a time limit', () => {
  it('E2E-6: stores both and gives each run a deadline', async () => {
    const reviewers = [person('a'), person('b')];
    const [first, second, third] = [await submitted(), await submitted(), await submitted()];
    const opened = await first.open({ reviewers, fallback: FALLBACK });
    expect(opened).toMatchObject({ fallback: { name: 'spare', state: 'ready' } });
    expect(names(opened)).toEqual(['a', 'b']);
    expect(await second.open({ reviewers, fallback: { ...FALLBACK, model: AUTHOR_MODEL } })).toMatchObject({ roundOpen: true, fallback: { state: 'not usable', reason: 'it has the model of an author' } });
    await third.open({ reviewers, timeLimitMinutes: 10 });
    initRepositoryWith('README.md');
    const code = await completed(stub('pass'));
    await code.gate('regression');
    await code.open({ reviewers });
    for (const [feature, limit] of [[first, 30], [second, 30], [third, 10], [code, 45]] as const) {
      const [entry] = feature.event('input').data.reviewers;
      expect(minutes(entry)).toBe(limit);
      expect((await feature.status()).gates[feature.reviewType].deadlines).toMatchObject({ a: entry.deadline });
      expect(feature.cycle().runs.a).toEqual({ started_at: entry.started_at, deadline: entry.deadline });
    }
    expect(opened.handoffs[0].deadline).toBe(first.event('input').data.reviewers[0].deadline);
  });

  it('E2E-7: rejects a late, wrong, or secret fallback', async () => {
    const later = await review(['a'], {});
    await later.send({ a: reject([blocking('A')]) });
    for (const fields of [{ fallback: FALLBACK }, { timeLimitMinutes: 20 }]) {
      expect(await unchanged(later, () => later.open({ responses: [dispute('F1')], ...fields }))).toMatchObject({ code: 'InvalidParams' });
    }
    const fresh = await submitted();
    for (const fields of [{ fallback: { ...FALLBACK, model: 'x --token sampleSecret7' } }, { timeLimitMinutes: 9 }, { fallback: { ...FALLBACK, effort: 'high' } }]) {
      const result = await unchanged(fresh, () => fresh.open({ reviewers: [person('a')], ...fields }));
      expect(result).toMatchObject({ code: 'InvalidParams' });
      expect(JSON.stringify(result)).not.toContain('sampleSecret7');
    }
  });
});

describe('a replacement in the same round', () => {
  it('E2E-22: goes on in round 4 when a provider has no quota', async () => {
    const feature = await openRound(4);
    const { subject } = feature.cycle();
    const states: string[] = [];
    const replaced = await feature.send({ a: 'provider-refused' });
    states.push(replaced.state);
    expect(replaced).toMatchObject({ round: 4, roundOpen: true, replacement: { replaced: 'a', reviewer: 'spare', reason: 'provider-refused' }, handoffs: [{ reviewer: 'spare', deadline: expect.any(String) }], owing: ['spare', 'b'] });
    states.push((await feature.send({ spare: resolve('F1') })).state);
    states.push((await feature.send({ b: resolve('F2') })).state);
    expect(states).toEqual(['in-review', 'in-review', 'consensus']);
    expect(feature.cycle()).toMatchObject({ rounds: 4, subject, approvals: { spare: subject, b: subject } });
  });

  it('E2E-23: accepts each reason and one entry for a reviewer', async () => {
    const cases: Array<[Json | string, string, string?]> = [
      ['provider-refused', 'provider-refused'], ['run-failed', 'run-failed'], ['no-verdict', 'no-verdict'], [{ text: 'I approve.' }, 'malformed', 'not-one-json-object'],
      [{ subject: { revision: 9, artifact_sha256: 'a'.repeat(64) } }, 'malformed', 'other-subject'],
    ];
    for (const [entry, reason, code] of cases) {
      const feature = await review(['a', 'b']);
      expect(await feature.send({ a: entry })).toMatchObject({ replacement: { replaced: 'a', reason } });
      expect(feature.event('replacement').data).toMatchObject({ replaced: 'a', reason, ...(code ? { code } : {}) });
      expect(await unchanged(feature, () => feature.send({ a: {} }))).toMatchObject({ code: 'InvalidParams' });
      expect(await unchanged(feature, () => feature.round('record', { verdicts: [{ reviewer: 'b', unavailable: 'x' }] }))).toMatchObject({ code: 'InvalidParams' });
    }
  });

  it('E2E-24: replaces a run that has no answer at its deadline', async () => {
    const feature = await review(['a', 'b']);
    const { deadline } = feature.cycle().runs.a;
    expect(await unchanged(feature, () => feature.send({ a: 'time-limit' }))).toMatchObject({ code: 'ReviewDeadlineNotReached', details: { reviewer: 'a', deadline } });
    await restart({ SDD_CLOCK_OFFSET_MS: String(31 * 60_000) });
    expect(await feature.send({ b: {} })).toMatchObject({ roundOpen: true, clockOffsetMs: 1_860_000, verdicts: [{ reviewer: 'b', held: true }] });
    expect(await feature.send({ a: 'time-limit' })).toMatchObject({ replacement: { replaced: 'a', reviewer: 'spare', reason: 'time-limit' } });
    expect(await unchanged(feature, () => feature.send({ a: {} }))).toMatchObject({ code: 'InvalidParams' });
  });

  it('E2E-25: replaces a reviewer that lost its independence at open', async () => {
    const feature = await review(['a', 'b']);
    await feature.send({ a: reject([blocking('A')]), b: reject([blocking('B')]) });
    const opened = await feature.open({ authors: [...AUTHORS, { model: 'model-a', source: 'orchestrator' }], responses: [dispute('F1'), dispute('F2')] });
    expect(names(opened)).toEqual(['b', 'spare']);
    expect(feature.cycle()).toMatchObject({ dispatched: ['b', 'spare'], reviewers: [{ name: 'a', status: 'replaced' }, {}, { name: 'spare', status: 'active' }], fallback: { used: { replaced: 'a', reason: 'not-independent' } } });
  });

  it('E2E-26: continues the line of the replaced reviewer', async () => {
    const second = async (fields: Json): Promise<Feature> => {
      const feature = await review(['a'], fields);
      await feature.send({ a: reject([blocking('A'), blocking('A2')]) });
      await feature.submit('requirements', artifact('Changed'));
      await respond(feature, fixed('F1'), fixed('F2'));
      return feature;
    };
    const feature = await second({ fallback: FALLBACK });
    const [{ text }] = (await feature.send({ a: 'run-failed' })).handoffs;
    for (const part of ['This is a fix review', 'You replace the reviewer `a` in this round. You can read the complete subject for context.', '`answers`: F1, F2.']) expect(text).toContain(part);
    await feature.send({ spare: maintain('F1', 'F2') });
    expect(feature.cycle().findings).toMatchObject({ F1: { by: 'a', owner: 'spare' }, F2: { owner: 'spare' } });
    expect(names(await respond(feature, dispute('F1'), dispute('F2')))).toEqual(['spare']);
    await feature.round('stop');
    await feature.round('start-cycle', { instruction: 'Start again.' });
    expect(await feature.open({ reviewers: [person('a')], fallback: FALLBACK })).toMatchObject({ cycle: 2, round: 1, fallback: { state: 'ready' }, handoffs: [{ reviewer: 'a' }] });

    const named = await second({});
    await named.send({ a: 'run-failed' });
    await named.round('choose', { choice: 'continue', entries: [{ reviewer: 'a', action: 'replace', replacement: person('d') }] });
    const opened = await respond(named, fixed('F1'), fixed('F2'));
    expect(opened).toMatchObject({ round: 3, handoffs: [{ reviewer: 'd' }] });
    expect(opened.handoffs[0].text).toContain('This is a fix review');
  });

  it('E2E-27: uses the fallback as the only reviewer of round 1', async () => {
    const spec = await submitted();
    initRepositoryWith('README.md');
    const code = await completed(stub('pass'));
    await code.gate('regression');
    for (const feature of [spec, code]) {
      const opened = await feature.open({ reviewers: [person('a', AUTHOR_MODEL)], fallback: FALLBACK });
      expect(opened).toMatchObject({ handoffs: [{ reviewer: 'spare' }], excluded: [{ name: 'a', reason: 'not independent' }] });
      expect(names(opened)).toHaveLength(1);
      expect(await feature.send({ spare: 'run-failed' })).toMatchObject({ state: 'awaiting-choice', waiting: [{ reviewer: 'spare' }] });
    }
  });

  it('E2E-28: lets a reviewer wait when the fallback cannot replace it', async () => {
    const first = await review(['a', 'b', 'c']);
    await first.send({ a: 'run-failed' });
    expect(await first.send({ b: 'run-failed' })).toMatchObject({ roundOpen: true, waiting: [{ reviewer: 'b' }], owing: ['spare', 'c'] });
    await first.send({ c: {} });
    expect(await first.send({ spare: {} })).toMatchObject({ state: 'awaiting-choice', roundOpen: false });
    expect(await first.round('choose', { choice: 'continue', entries: [{ reviewer: 'b', action: 'keep' }] })).toMatchObject({ state: 'in-review' });

    const second = await review(['a', 'b']);
    await second.send({ a: 'run-failed' });
    await second.send({ spare: 'no-verdict' });
    expect(await second.send({ b: {} })).toMatchObject({ state: 'awaiting-choice', waiting: [{ reviewer: 'spare' }] });
    expect(await second.round('choose', { choice: 'continue', entries: [{ reviewer: 'spare', action: 'replace', replacement: person('a') }] })).toMatchObject({ code: 'InvalidParams' });

    const third = await review(['a', 'b']);
    await third.send({ a: reject([blocking('A')]), b: {} });
    await third.open({ authors: [...AUTHORS, { model: FALLBACK.model, source: 'orchestrator' }], responses: [dispute('F1')] });
    const reported = await third.send({ a: 'run-failed' });
    expect(reported).toMatchObject({ state: 'awaiting-choice', waiting: [{ reviewer: 'a', reason: 'it has the model of an author' }] });
    expect(reported).not.toHaveProperty('replacement');
  });

  it('E2E-29: works in round 5', async () => {
    const first = await openRound(5);
    expect(await first.send({ a: 'run-failed' })).toMatchObject({ round: 5, replacement: { replaced: 'a' } });
    expect(await first.send({ spare: maintain('F1'), b: maintain('F2') })).toMatchObject({ round: 5, state: 'escalated' });

    const second = await review(['a', 'b'], {});
    for (let round = 1; round < 5; round += 1) {
      await second.send({ a: { complete: false }, b: { complete: false } });
      await respond(second);
    }
    expect(await second.send({ a: 'run-failed', b: { complete: false } })).toMatchObject({ round: 5, state: 'awaiting-choice' });
    expect(await second.round('choose', { choice: 'continue', entries: [{ reviewer: 'a', action: 'drop' }] })).toMatchObject({ state: 'escalated' });
    expect(await second.round('summary')).toMatchObject({ notComplete: ['b'] });
  });

  it('E2E-58: confirms a follow-up through the replacement', async () => {
    const feature = await review(['a', 'b']);
    await feature.send({ a: reject([blocking('A')]), b: reject([blocking('B')]) });
    await feature.submit('requirements', artifact('Changed'));
    await respond(feature, fixed('F1'), fixed('F2'));
    await feature.send({ a: reject([blocking('A1', { location: 'FR-2' })], answer('F1')), b: maintain('F2') });
    await respond(feature, dispute('F2'));
    const files = feature.event('input').data.reviewers.find(({ name }: Json) => name === 'b').follow_up_files;
    await feature.send({ b: 'provider-refused' });
    expect(files).toHaveLength(1);
    expect(feature.event('replacement').data.reviewer.follow_up_files).toEqual(files);
    await feature.send({ spare: { ...reject([], answer('F2')), confirms: ['F3'] } });
    expect(feature.cycle().findings.F3).toMatchObject({ state: 'open', by: 'a', owner: 'a', confirmed_by: ['spare'] });
    expect(feature.event('outcome').data.confirmations).toEqual([{ finding: 'F3', by: ['spare'], owner: 'a' }]);
  });
});

describe('the records of a round in parts', () => {
  it('E2E-30: shows the replacement and the open round, also after a restart', async () => {
    const feature = await review(['a', 'b']);
    await feature.send({ a: 'run-failed' });
    await feature.send({ b: reject([blocking('B')]) });
    const { data, at } = feature.event('replacement');
    expect(data).toMatchObject({ round: 1, replaced: 'a', reason: 'run-failed', reviewer: { ...FALLBACK, line: 1 }, at });
    const replacement = { round: 1, replaced: 'a', reviewer: 'spare', reason: 'run-failed', at };
    const read = async (): Promise<Json[]> => [await statusOf(feature), await feature.round('summary')];
    const before = await read();
    expect(before[0]).toMatchObject({ round: 1, roundOpen: true, deadlines: { spare: data.reviewer.deadline }, owing: ['spare'], waiting: [], fallback: { name: 'spare', state: 'used' }, replacements: [replacement] });
    expect(before[1]).toMatchObject({ replacements: [replacement], held: [{ reviewer: 'b', findings: 1 }] });
    await restart();
    expect(await read()).toEqual(before);
  });

  it('E2E-31: needs the fallback in the list for a delegated approval', async () => {
    const config = (reviewers: string[]): void => write('.spec/sdd-config.json', JSON.stringify({ approval: { mode: 'delegated-reviewer', reviewers } }));
    config(['a', 'b']);
    const feature = await review(['a', 'b']);
    await feature.send({ a: 'run-failed' });
    expect(await feature.send({ spare: {}, b: {} })).toMatchObject({ state: 'consensus' });
    const { revision, sha } = feature.submitted.requirements!;
    const approve = (): Promise<Json> => world.session.call('sdd-approve', { featureName: feature.name, phase: 'requirements', expectedRevision: revision, expectedArtifactSha256: sha, approvedBy: 'b', reviewSidecar: 'review/b-requirements-r1.json' });
    expect(await unchanged(feature, approve)).toMatchObject({ code: 'ReviewConsensusMissing', details: { condition: 'approval.reviewers' } });
    config(['a', 'b', 'spare']);
    expect(await approve()).toMatchObject({ approved: true, approvedBy: 'b' });
    for (const name of ['b', 'spare']) expect(feature.file(`review/${name}-requirements-r1.json`)).toMatchObject({ reviewer: name, verdict: 'approve' });
  });

  it('E2E-32: has at most 21 runs in a cycle', async () => {
    const owners = ['a', 'b', 'c', 'd'];
    const feature = await review(owners);
    const ids = owners.map((_, index) => `F${index + 1}`);
    await feature.send(Object.fromEntries(owners.map((name) => [name, reject([blocking(name)])])));
    for (let round = 2; round <= 5; round += 1) {
      await respond(feature, ...ids.map(dispute));
      if (round === 2) { await feature.send({ a: 'run-failed' }); owners[0] = 'spare'; }
      await feature.send(Object.fromEntries(owners.map((name, index) => [name, maintain(ids[index]!)])));
    }
    const { events, state } = feature.cycle();
    const sent = events.filter(({ kind }: Json) => kind === 'input').flatMap(({ file }: Json) => feature.file(file).data.reviewers).filter(({ dispatch }: Json) => dispatch === 'sent').length;
    expect([sent, events.filter(({ kind }: Json) => kind === 'replacement').length, state]).toEqual([20, 1, 'escalated']);
    expect(await respond(feature, ...ids.map(dispute))).toMatchObject({ code: 'ReviewRoundLimitReached' });
  });

  it('E2E-33: asks the human when the cycle has no fallback', async () => {
    const choices: Array<[Json, string]> = [
      [{ choice: 'continue', entries: [{ reviewer: 'a', action: 'keep' }] }, 'in-review'], [{ choice: 'continue', entries: [{ reviewer: 'a', action: 'replace', replacement: person('d') }] }, 'in-review'],
      [{ choice: 'continue', entries: [{ reviewer: 'a', action: 'drop' }] }, 'consensus'], [{ choice: 'decide' }, 'escalated'],
    ];
    for (const [choice, state] of choices) {
      const feature = await submitted();
      const opened = await feature.open({ reviewers: [person('a'), person('b')] });
      expect(opened.handoffs[0].text).toContain('This is a full review');
      expect(minutes(feature.cycle().runs.a)).toBe(30);
      const reported = await feature.send({ a: 'run-failed', b: {} });
      expect(reported).toMatchObject({ state: 'awaiting-choice', waiting: [{ reviewer: 'a', reason: 'the cycle has no fallback' }] });
      expect(reported).not.toHaveProperty('replacement');
      expect(await feature.round('choose', choice)).toMatchObject({ state });
    }
  });

  it('E2E-34: gives the same result for each order of the verdicts', async () => {
    const run = async (order: string[]): Promise<Json> => {
      const feature = await review(['a', 'b']);
      await feature.send({ a: reject([blocking('A')]), b: reject([blocking('B')]) });
      await feature.submit('requirements', artifact('Changed'));
      await respond(feature, fixed('F1'), fixed('F2'));
      const late = (id: string, own: string): Json => reject([blocking(id, { location: 'FR-2' })], answer(own));
      const entries: Json = { a: late('A1', 'F1'), b: late('B1', 'F2') };
      const before = feature.cycle().findings;
      await feature.send({ [order[0]!]: entries[order[0]!] });
      expect(feature.cycle().findings).toEqual(before);
      await feature.send({ [order[1]!]: entries[order[1]!] });
      const { data } = feature.event('outcome');
      for (const { reviewer, file } of data.entries) expect(feature.file(file).data.entries).toMatchObject([{ reviewer, status: 'valid' }]);
      const { findings } = feature.cycle();
      return { outcome: data.entries.map(({ file: _file, ...rest }: Json) => rest), findings: Object.entries<Json>(findings).map(([id, { state, by, match }]) => [id, state, by, match]) };
    };
    const first = await run(['a', 'b']);
    expect(first.findings.slice(2)).toEqual([['F3', 'follow-up', 'a', ['F4']], ['F4', 'follow-up', 'b', ['F3']]]);
    expect(await run(['b', 'a'])).toEqual(first);
  });
});
