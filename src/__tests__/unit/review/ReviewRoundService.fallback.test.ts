import { MAX_LIST_RECORD_BYTES } from '../../../application/services/ReviewEventStore';
import { checkClarity } from '../../helpers/message-clarity';
import { AUTHOR, failureOf, person, SpecReview, type Json } from './gated-project';

const section = (id: number, text = 'a'): string => [
  `### FR-${id}: Checkout`, `**Objective:** ${text}`, '**EARS Specification:** WHEN a cart is valid, THE system SHALL create an order.', '**Acceptance Criteria:** 1. A persisted order is returned.',
].join('\n');
const artifact = (...texts: string[]): string => ['# Requirements', ...texts.map((text, index) => section(index + 1, text))].join('\n');
const fallback = { name: 'spare', provider: 'antigravity', model: 'gemini-4-neon' };
const finding = (id: string, fields: Json = {}): Json => ({ id, class: 'blocking', location: 'FR-1', statement: `Statement of ${id}.`, proposed_change: 'Change it.', ...fields });
const reject = (...findings: Json[]): Json => ({ result: 'reject', findings });
const answers = (value: string, ...ids: string[]): Json => ({ ...(value === 'maintained' ? { result: 'reject' } : {}), answers: ids.map((id) => ({ finding: id, answer: value })) });
const dispute = (id: string, fields: Json = {}): Json => ({ finding: id, response: 'disputed', reason: 'It is in FR-1.', ...fields });
const time = (minute: number): string => new Date(Date.parse('2026-12-30T00:00:00.000Z') + minute * 60_000).toISOString();

describe('ReviewRoundService: the fallback and the time limit', () => {
  let review: SpecReview;
  const start = async (fields: Json = { fallback }, names = ['a', 'b']): Promise<Json> => {
    review = await SpecReview.create('requirements');
    await review.submit(artifact('a', 'b'));
    return review.open({ reviewers: names.map(person), ...fields });
  };
  const refused = async (run: () => Promise<unknown>): Promise<Json> => {
    const before = await review.bytes();
    const error = await failureOf(run());
    expect(await review.bytes()).toBe(before);
    expect(checkClarity(error!.message, { maxSentences: 2, maxWords: 25 })).toEqual({ ok: true });
    return error!;
  };
  const status = async (): Promise<Json> => (await review.engine().getFeatureStatus({ projectRoot: review.root, featureName: 'one' })).gates!.requirements;
  afterEach(() => review?.remove());

  it('gives the state of the fallback and one deadline for each handoff', async () => {
    const opened = await start();
    expect(opened).toMatchObject({ fallback: { name: 'spare', state: 'ready' }, owing: ['a', 'b'], handoffs: [{ reviewer: 'a', deadline: time(30) }, { reviewer: 'b', deadline: time(30) }] });
    await review.remove();
    expect(await start({ fallback: { ...fallback, model: AUTHOR.model }, timeLimitMinutes: 10 })).toMatchObject({ fallback: { state: 'not usable', reason: 'it has the model of an author' }, handoffs: [{ deadline: time(10) }, {}] });
    await review.remove();
    expect(await start({})).not.toHaveProperty('fallback');
  });

  it.each<[string, Json, string]>([
    ['a credential', { fallback: { ...fallback, model: 'x --token sampleSecret7' } }, 'fallback'],
    ['an unknown key', { fallback: { ...fallback, effort: 'high' } }, 'fallback'],
    ['a wrong name', { fallback: { ...fallback, name: 'Spare' } }, 'fallback'],
    ['a time limit below 10', { timeLimitMinutes: 9 }, 'timeLimitMinutes'],
  ])('rejects %s', async (_name, fields, word) => {
    review = await SpecReview.create('requirements');
    await review.submit(artifact('a'));
    const error = await refused(() => review.open({ reviewers: [person('a')], ...fields }));
    expect(error).toMatchObject({ code: 'InvalidParams', message: expect.stringContaining(word) });
    expect(JSON.stringify(error)).not.toContain('sampleSecret7');
  });

  it('accepts a fallback in round 1 only', async () => {
    await start();
    await review.record({ a: reject(finding('A')), b: {} });
    for (const fields of [{ fallback }, { timeLimitMinutes: 20 }]) expect(await refused(() => review.open({ responses: [dispute('F1')], ...fields }))).toMatchObject({ code: 'InvalidParams' });
  });

  it('replaces an unavailable reviewer in the same round and names the same records', async () => {
    await start();
    const statement = 'x'.repeat(24_000);
    await review.record({ a: reject(finding('A', { statement })), b: reject(finding('B')) });
    await review.submit(artifact('a', 'changed'));
    await review.open({ responses: [dispute('F1'), dispute('F2')] });
    review.minute = 12;
    const events = (await review.cycle()).events.length;
    const result = await review.record({ a: 'provider-refused' });
    expect(result).toMatchObject({
      state: 'in-review', round: 2, roundOpen: true, replacement: { replaced: 'a', reviewer: 'spare', reason: 'provider-refused' }, owing: ['spare', 'b'], waiting: [],
      handoffs: [{ reviewer: 'spare', provider: 'antigravity', model: 'gemini-4-neon', deadline: time(42) }], verdicts: [{ reviewer: 'a', status: 'unavailable', reason: 'provider-refused' }],
    });
    expect((await review.cycle()).events.slice(events).map(({ kind }: Json) => kind)).toEqual(['verdicts', 'replacement']);
    const [replacement] = await review.records('replacement');
    const { name, provider, model, started_at, deadline, ...shared } = await review.entry('a');
    expect(replacement!.data).toEqual({ round: 2, replaced: 'a', reason: 'provider-refused', detail: 'The run ended.', at: time(12), reviewer: { ...shared, ...fallback, started_at: time(12), deadline: time(42) } });
    expect(shared).toMatchObject({ mode: 'fix', open_files: { length: 1 }, response_files: { length: 1 }, changes_file: expect.any(String) });
    expect((await review.records('findings')).find(({ file }) => file === shared.open_files[0])!.data.findings[0]).toMatchObject({ id: 'F1', source: { reviewer: 'a', id: 'A' } });
    const text = result.handoffs![0]!.text;
    for (const part of [replacement!.file, 'You replace the reviewer `a`', 'This is a fix review', '`answers`: F1.', 'Changed parts:\n- FR-2', '"reviewer":"spare"']) expect(text).toContain(part);

    expect(await review.record({ spare: { complete: undefined, ...answers('resolved', 'F1') }, b: answers('resolved', 'F2') })).toMatchObject({ state: 'consensus' });
    expect((await review.call('summary')).results.slice(-3)).toMatchObject([{ round: 2, reviewer: 'a', result: 'unavailable' }, { reviewer: 'spare', mode: 'fix', counted: 'approve' }, { reviewer: 'b' }]);
    expect(await refused(() => review.record({ a: {} }))).toMatchObject({ code: 'ReviewRoundConflict' });
  });

  it('stores the code of a malformed verdict in the replacement', async () => {
    await start();
    expect(await review.call('record', { verdicts: [{ reviewer: 'b', verdict: 'I approve.' }] })).toMatchObject({ replacement: { replaced: 'b', reason: 'malformed' } });
    expect((await review.records('replacement'))[0]!.data).toMatchObject({ reason: 'malformed', code: 'not-one-json-object', detail: expect.any(String) });
  });

  it('replaces a reviewer whose verdict is nested too deeply', async () => {
    await start();
    const value = `${'['.repeat(12_000)}${']'.repeat(12_000)}`;
    const verdict = (await review.message('a', reject(finding('A', { caused_by: 'VALUE' })))).replace('"VALUE"', value);
    expect(await review.call('record', { verdicts: [{ reviewer: 'a', verdict }] })).toMatchObject({ replacement: { replaced: 'a', reason: 'malformed' }, verdicts: [{ code: 'schema' }] });
  });

  it('stores the deepest value that a verdict can have', async () => {
    await start();
    const verdict = (await review.message('a', reject(finding('A', { caused_by: 'VALUE' })))).replace('"VALUE"', `${'['.repeat(497)}${']'.repeat(497)}`);
    expect(await review.call('record', { verdicts: [{ reviewer: 'a', verdict }] })).toMatchObject({ verdicts: [{ reviewer: 'a', status: 'reject', held: true }] });
    expect(await review.record({ b: {} })).toMatchObject({ openFindings: 1 });
  });

  it('accepts time-limit only at the deadline, and a verdict also after it', async () => {
    await start();
    const late = { verdicts: [{ reviewer: 'a', unavailable: 'No answer.', reason: 'time-limit' }, { reviewer: 'b', unavailable: 'x', reason: 'run-failed' }] };
    review.minute = 29;
    expect(await refused(() => review.call('record', late))).toMatchObject({ code: 'ReviewDeadlineNotReached', details: { reviewer: 'a', deadline: time(30) } });
    review.minute = 30;
    expect(await review.record({ b: {} })).toMatchObject({ roundOpen: true });
    expect(await review.record({ a: 'time-limit' })).toMatchObject({ replacement: { reason: 'time-limit' }, handoffs: [{ deadline: time(60) }] });
    expect(await refused(() => review.record({ a: 'time-limit' }))).toMatchObject({ code: 'InvalidParams' });
  });

  it('uses the fallback as the only reviewer when no candidate is independent', async () => {
    const same = { ...person('a'), model: AUTHOR.model };
    review = await SpecReview.create('requirements');
    await review.submit(artifact('a'));
    expect(await refused(() => review.open({ reviewers: [same], fallback: { ...fallback, model: AUTHOR.model } }))).toMatchObject({ code: 'NoIndependentReviewer' });
    expect(await review.open({ reviewers: [same], fallback })).toMatchObject({ handoffs: [{ reviewer: 'spare' }], excluded: [{ name: 'a', reason: 'not independent' }], fallback: { state: 'used' } });
    expect(await review.record({ spare: 'run-failed' })).toMatchObject({ state: 'awaiting-choice', waiting: [{ reviewer: 'spare', reason: 'the cycle used its fallback before' }] });
    expect(await status()).toMatchObject({ replacements: [] });
  });

  it('replaces a reviewer that lost its independence at open', async () => {
    await start();
    await review.record({ a: reject(finding('A')), b: reject(finding('B')) });
    const opened = await review.open({ responses: [dispute('F1'), dispute('F2')], authors: [AUTHOR, { model: 'model-a', source: 'orchestrator' }] });
    expect(opened).toMatchObject({ handoffs: [{ reviewer: 'b' }, { reviewer: 'spare' }], replacement: { replaced: 'a', reviewer: 'spare', reason: 'not-independent' }, owing: ['b', 'spare'], excluded: [] });
    const [replacement] = await review.records('replacement');
    expect(replacement!.data).toMatchObject({ replaced: 'a', reason: 'not-independent', reviewer: { name: 'spare', open_files: (await review.entry('spare')).open_files } });
    expect(opened.handoffs![1]!.text).toContain(replacement!.file);
    expect(opened.handoffs![0]!.text).not.toContain(replacement!.file);
    expect(await review.record({ b: answers('resolved', 'F2'), spare: answers('resolved', 'F1') })).toMatchObject({ state: 'consensus' });
  });

  it('names each waiting reviewer with the reason of the fallback', async () => {
    await start(undefined, ['a', 'b', 'c']);
    await review.record({ a: 'run-failed' });
    const waiting = [{ reviewer: 'b', reason: 'the cycle used its fallback before' }];
    expect(await review.record({ b: 'no-verdict' })).toMatchObject({ roundOpen: true, owing: ['spare', 'c'], waiting });
    expect(await status()).toMatchObject({ owing: ['spare', 'c'], waiting });
    expect(await review.record({ spare: {}, c: {} })).toMatchObject({ state: 'awaiting-choice', owing: [], waiting });
  });

  it('closes the round with the held verdicts on stop, and rejects a decision before it', async () => {
    await start({}, ['a', 'b']);
    await review.record({ a: reject(finding('A')) });
    const { revision, sha } = review.current.requirements;
    const approve = (): Promise<unknown> => review.engine().approve({ projectRoot: review.root, featureName: 'one', phase: 'requirements', expectedRevision: revision, expectedArtifactSha256: sha as string });
    for (const run of [approve, () => review.call('decide', { decisions: [] })]) expect(await refused(run)).toMatchObject({ code: 'ReviewRoundConflict', message: expect.stringContaining('stop') });
    expect(await review.call('stop')).toMatchObject({ state: 'escalated', openFindings: 1, verdicts: [{ reviewer: 'a', findings: ['F1'] }] });
    expect((await review.cycle()).events.map(({ kind }: Json) => kind)).toEqual(['input', 'verdicts', 'choice', 'outcome']);
    expect(await review.call('summary')).toMatchObject({ findings: [{ id: 'F1', statement: 'Statement of A.' }], results: [{ reviewer: 'a', counted: 'reject' }] });
    await approve();
  });

  it('shows the held verdicts, the deadlines, and the replacement in the summary and in status', async () => {
    await start(undefined, ['a', 'b', 'c']);
    review.minute = 5;
    await review.record({ a: 'run-failed', b: reject(finding('B'), finding('B2')) });
    const replacements = [{ round: 1, replaced: 'a', reviewer: 'spare', reason: 'run-failed', at: time(5) }];
    expect(await review.call('summary')).toMatchObject({ held: [{ reviewer: 'b', findings: 2 }], replacements, findings: [] });
    const shown = { round: 1, roundOpen: true, deadlines: { spare: time(35), c: time(30) }, owing: ['spare', 'c'], waiting: [], fallback: { name: 'spare', state: 'used' }, replacements };
    expect(await status()).toMatchObject(shown);
    expect((await status()).deadlines).not.toHaveProperty('b');
    await review.record({ spare: {}, c: {} });
    const closed = await status();
    for (const field of ['deadlines', 'owing', 'waiting']) expect(closed).not.toHaveProperty(field);
    expect(closed).toMatchObject({ replacements });
    expect(await review.call('summary')).not.toHaveProperty('held');
  });

  it('counts 21 runs for 4 reviewers, 5 rounds, and one replacement', async () => {
    const names = ['a', 'b', 'c', 'd'];
    await start(undefined, names);
    await review.record(Object.fromEntries(names.map((name) => [name, reject(finding(name))])));
    const owner = ['a', 'b', 'c', 'd'];
    for (let round = 2; round <= 5; round += 1) {
      await review.open({ responses: owner.map((_, index) => dispute(`F${index + 1}`)) });
      if (round === 2) { await review.record({ a: 'run-failed' }); owner[0] = 'spare'; }
      await review.record(Object.fromEntries(owner.map((name, index) => [name, { complete: undefined, ...answers('maintained', `F${index + 1}`) }])));
    }
    const sent = (await review.records('input')).flatMap(({ data }) => data.reviewers).filter(({ dispatch }: Json) => dispatch === 'sent').length;
    expect([sent, (await review.records('replacement')).length]).toEqual([20, 1]);
    expect(await review.cycle()).toMatchObject({ state: 'escalated' });
    expect(await refused(() => review.open({ responses: owner.map((_, index) => dispute(`F${index + 1}`)) }))).toMatchObject({ code: 'ReviewRoundLimitReached' });
  });

  it('replaces a reviewer in round 5 with 480 disputed findings and stores no list again', async () => {
    const names = ['a', 'b', 'c', 'd'];
    const wide = '\u754c';
    await start(undefined, names);
    for (let round = 1; round <= 4; round += 1) {
      const open = Object.entries((await review.cycle()).findings as Json);
      await review.record(Object.fromEntries(names.map((name) => [name, {
        complete: false, ...reject(...Array.from({ length: 30 }, (_, id) => finding(`${name}${id}`, { statement: wide.repeat(300) }))),
        answers: open.filter(([, { owner }]) => owner === name).map(([id]) => ({ finding: id, answer: 'maintained' })),
      }])));
      await review.open({ responses: Array.from({ length: round * 120 }, (_, id) => dispute(`F${id + 1}`, { reason: wide.repeat(1_000), cites: wide.repeat(500) })) });
    }
    const before = await review.cycle();
    expect(before).toMatchObject({ rounds: 5, round_open: true });
    const result = await review.record({ a: 'run-failed' });
    expect(result.handoffs![0]!.text.length).toBeLessThanOrEqual(8_192);
    expect((await review.cycle()).events.slice(before.events.length).map(({ kind }: Json) => kind)).toEqual(['verdicts', 'replacement']);
    const [replacement] = await review.records('replacement');
    const entry = await review.entry('a');
    expect(replacement!.bytes).toBeLessThan(MAX_LIST_RECORD_BYTES);
    for (const field of ['open_files', 'response_files', 'follow_up_files'] as const) expect(replacement!.data.reviewer[field]).toEqual(entry[field]);
  });
});
