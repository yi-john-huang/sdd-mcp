import { GateService } from '../../../application/services/GateService';
import { MAX_EVENT_BYTES } from '../../../application/services/ReviewEventStore';
import { ReviewRoundService, type ReviewRoundRequest } from '../../../application/services/ReviewRoundService';
import { checkClarity } from '../../helpers/message-clarity';
import { AUTHOR, failureOf, GatedProject, passing, person, SpecReview, type Json, type SpecPhase } from './gated-project';

const section = (id: string, text = 'a'): string => [
  `### ${id}: Checkout`, `**Objective:** ${text}`, '**EARS Specification:** WHEN a cart is valid, THE system SHALL create an order.', '**Acceptance Criteria:** 1. A persisted order is returned.',
].join('\n');
const artifact = (...texts: string[]): string => ['# Requirements', ...texts.map((text, index) => section(`FR-${index + 1}`, text))].join('\n');
/** More headings than the section index permits; the last section has the lines of `last`. */
const large = (last = 'end', texts = ['a', 'b']): string => [artifact(...texts), ...Array.from({ length: 5_000 }, (_, id) => `### Note ${id}\ntext`), last].join('\n');
const design = (decision = 'x', more = 'x'): string => [
  '# Design', '## Requirements Traceability', 'FR-1', '## Architecture and Data Flow', more, '## Components and Interfaces', 'x', '## Failure Handling', 'x', '## Verification', 'x',
  '### D-1: Order', '**Covers:** FR-1', `**Decision:** ${decision}`, '**Failure behavior:** x', '**Verification:** x',
].join('\n');
const finding = (id: string, fields: Json = {}): Json => ({ id, class: 'blocking', location: 'FR-1', statement: `Statement of ${id}.`, proposed_change: `Change for ${id}.`, ...fields });
const reject = (...findings: Json[]): Json => ({ result: 'reject', findings });
const maintain = (...ids: string[]): Json => ({ result: 'reject', answers: ids.map((id) => ({ finding: id, answer: 'maintained' })) });
const dispute = (id: string, fields: Json = {}): Json => ({ finding: id, response: 'disputed', reason: 'It is in FR-1.', ...fields });
const scenario = (start = 'A cart.'): Json => ({ start, action: 'Pay two times.', wrong_result: 'Two orders.' });

describe('ReviewRoundService: record of a rules-2 cycle', () => {
  let review: SpecReview;
  const start = async (names = ['a', 'b'], content = artifact('a', 'b', 'c'), phase: SpecPhase = 'requirements', approved: Json = {}): Promise<void> => {
    review = await SpecReview.create(phase, approved);
    await review.submit(content);
    await review.open({ reviewers: names.map(person) });
  };
  const findingOf = async (id: string): Promise<Json> => (await review.cycle()).findings[id];
  const refused = async (run: () => Promise<unknown>): Promise<Json> => {
    const before = await review.bytes();
    const error = await failureOf(run());
    expect(await review.bytes()).toBe(before);
    expect(checkClarity(error!.message, { maxSentences: 2, maxWords: 25 })).toEqual({ ok: true });
    return error!;
  };
  afterEach(() => review?.remove());

  it('holds a verdict with its facts and closes the round with one outcome record', async () => {
    await start();
    const held = await review.record({ a: reject(finding('A', { location: 'line:3' })) });
    expect(held).toMatchObject({ state: 'in-review', roundOpen: true, openFindings: 0, verdicts: [{ reviewer: 'a', status: 'reject', held: true }] });
    expect(held.verdicts![0]).not.toHaveProperty('findings');
    expect(await review.cycle()).toMatchObject({ recorded: ['a'], findings: {} });
    const [stored] = await review.records('verdicts');
    expect(stored!.data.entries[0]).toMatchObject({ reviewer: 'a', status: 'valid', facts: [{ scope: 'outside', evidence: 'not-reproduced', part_sha256: expect.stringMatching(/^[a-f0-9]{64}$/) }] });
    expect(stored!.data.entries[0]).not.toHaveProperty('ids');
    expect(await review.records('outcome')).toEqual([]);

    const closed = await review.record({ b: {} });
    expect(closed).toMatchObject({
      state: 'in-review', roundOpen: false, openFindings: 1,
      verdicts: [{ reviewer: 'a', status: 'reject', counted: 'reject', marks: [], findings: ['F1'] }, { reviewer: 'b', status: 'approve', counted: 'approve', findings: [] }],
    });
    const outcomes = await review.records('outcome');
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.data).toMatchObject({ round: 1, entries: [{ reviewer: 'a', file: stored!.file, findings: [{ id: 'F1', own_id: 'A', position: 0, state: 'open' }] }, { reviewer: 'b' }] });
  });

  it('gives the same outcome for each order of the calls', async () => {
    const outcome = async (calls: Json[]): Promise<Json> => {
      await start();
      for (const call of calls) await review.record(call);
      const { findings, state } = await review.cycle();
      const { entries } = (await review.records('outcome'))[0]!.data;
      await review.remove();
      return { state, ids: entries.map(({ reviewer, findings: list }: Json) => [reviewer, list.map(({ id, own_id }: Json) => [id, own_id])]), by: Object.values<Json>(findings).map(({ by }) => by) };
    };
    const [a, b] = [{ a: reject(finding('A')) }, { b: reject(finding('B')) }];
    const expected = await outcome([a, b]);
    expect(expected).toEqual({ state: 'in-review', ids: [['a', [['F1', 'A']]], ['b', [['F2', 'B']]]], by: ['a', 'b'] });
    expect(await outcome([b, a])).toEqual(expected);
    expect(await outcome([{ ...b, ...a }])).toEqual(expected);
  });

  it('needs a reason for an unavailable reviewer in a rules-2 cycle only', async () => {
    await start();
    const unavailable = { reviewer: 'a', unavailable: 'No quota.' };
    expect(await refused(() => review.call('record', { verdicts: [unavailable] }))).toMatchObject({ code: 'InvalidParams', message: expect.stringContaining('reason') });
    expect(await refused(() => review.call('record', { verdicts: [{ ...unavailable, reason: 'malformed' }] }))).toMatchObject({ code: 'InvalidParams' });
    expect(await refused(() => review.call('record', { verdicts: [{ reviewer: 'a', verdict: '{}', reason: 'run-failed' }] }))).toMatchObject({ code: 'InvalidParams' });
    const result = await review.call('record', { verdicts: [{ ...unavailable, reason: 'provider-refused' }, { reviewer: 'b', verdict: 'no JSON' }] });
    expect(result).toMatchObject({ state: 'awaiting-choice', verdicts: [{ reviewer: 'a', status: 'unavailable', reason: 'provider-refused', detail: 'No quota.' }, { reviewer: 'b', status: 'unavailable', reason: 'malformed', code: 'not-one-json-object' }] });
    expect((await review.records('outcome'))[0]!.data).toMatchObject({ entries: [], waiting: ['a', 'b'] });
    await review.remove();

    review = await SpecReview.create('requirements');
    await review.submit(artifact('a'));
    await review.openLegacy({ reviewers: [person('a')] });
    expect(await refused(() => review.call('record', { verdicts: [{ ...unavailable, reason: 'run-failed' }] }))).toMatchObject({ code: 'InvalidParams' });
    expect(await review.call('record', { verdicts: [unavailable] })).toMatchObject({ state: 'awaiting-choice' });
  });

  it('applies the limits of the mode that the record has', async () => {
    await start();
    const many = (count: number): Json => reject(...Array.from({ length: count }, (_, id) => finding(`A${id}`)));
    expect((await review.record({ a: many(13), b: {} })).verdicts).toMatchObject([{ reviewer: 'a', status: 'reject', findings: { length: 13 } }, {}]);
    await review.open({ responses: Array.from({ length: 13 }, (_, id) => dispute(`F${id + 1}`)) });
    expect(await review.record({ a: { ...many(13), answers: Array.from({ length: 13 }, (_, id) => ({ finding: `F${id + 1}`, answer: 'resolved' })) } })).toMatchObject({ state: 'awaiting-choice', verdicts: [{ code: 'too-many-findings', reason: 'malformed' }] });
  });

  it('confirms a follow-up of another line and shows the marks in the summary', async () => {
    await start(['a', 'b', 'c']);
    await review.record({ a: {}, b: {}, c: reject(finding('C', { location: 'FR-2' })) });
    await review.submit(artifact('a', 'changed', 'c'));
    await review.open({ responses: [dispute('F1')] });
    await review.record({ a: reject(finding('A')), b: reject(finding('B', { caused_by: 'FR-2' }), finding('B2', { scenario: scenario(), unusual_events: 0 })), c: maintain('F1') });
    expect((await review.cycle()).findings).toMatchObject({ F2: { state: 'follow-up', reason: 'not-reproduced' }, F3: { state: 'open', via: 'caused-by' }, F4: { state: 'open', late: true } });
    await review.open({ responses: ['F1', 'F3', 'F4'].map((id) => dispute(id)) });
    expect(await refused(() => review.call('record', { verdicts: [{ reviewer: 'c', unavailable: 'x', reason: 'time-limit' }] }))).toMatchObject({ code: 'ReviewDeadlineNotReached' });
    const settle = (...ids: string[]): Json => ({ answers: ids.map((id) => ({ finding: id, answer: 'resolved' })) });
    await review.record({ c: { ...settle('F1'), result: 'approve', confirms: ['F2'] }, b: settle('F3', 'F4') });
    expect(await findingOf('F2')).toMatchObject({ state: 'open', owner: 'a', confirmed_by: ['c'] });
    const summary = await review.call('summary');
    expect(summary.findings).toMatchObject([{ id: 'F2', reviewer: 'a', state: 'open', late: true, statement: 'Statement of A.' }]);
    expect(summary.results).toMatchObject([
      { round: 1, reviewer: 'a', mode: 'full', result: 'approve', counted: 'approve', marks: [] }, { round: 1, reviewer: 'b' }, { round: 1, reviewer: 'c', result: 'reject' },
      { round: 2, reviewer: 'a', mode: 'fix', result: 'reject', counted: 'approve', marks: ['reject, follow-ups only'] }, { round: 2, reviewer: 'b', counted: 'reject' }, { round: 2, reviewer: 'c' },
      { round: 3, reviewer: 'c', result: 'approve', counted: 'reject', marks: ['confirms'] }, { round: 3, reviewer: 'b', counted: 'approve' },
    ]);
    expect(summary).not.toHaveProperty('notComplete');
  });

  it('shows an open finding with its cause and a review that is not complete', async () => {
    await start();
    await review.record({ a: { complete: false }, b: reject(finding('B', { location: 'FR-2' })) });
    expect(await review.call('summary')).toMatchObject({ notComplete: ['a'], results: [{ reviewer: 'a', counted: 'reject', marks: ['review not complete'] }, {}] });
    await review.submit(artifact('a', 'changed', 'c'));
    await review.open({ responses: [dispute('F1')] });
    expect([(await review.entry('a')).mode, (await review.entry('b')).mode]).toEqual(['full', 'fix']);
    await review.record({ a: {}, b: { ...reject(finding('B2', { caused_by: 'FR-2' })), answers: [{ finding: 'F1', answer: 'resolved' }] } });
    expect((await review.call('summary')).findings).toMatchObject([{ id: 'F2', via: 'caused-by' }]);
  });

  it('computes the evidence before the redaction, also after a restart', async () => {
    await start();
    await review.record({ a: {}, b: reject(finding('B', { location: 'FR-2' })) });
    await review.submit(artifact('a', 'changed', 'c'));
    await review.open({ responses: [dispute('F1')] });
    const long = (length: number): string => `${'x'.repeat(length - 8)} token=x`;
    expect(long(500)).toHaveLength(500);
    await review.record({ a: reject(finding('A', { scenario: scenario(long(500)), unusual_events: 0 }), finding('A2', { scenario: scenario(long(501)), unusual_events: 0 })) });
    const stored = (await review.records('verdicts')).at(-1)!.data.entries[0]!.verdict as Json;
    expect(stored.findings[0].scenario.start).toHaveLength(509);
    // Each call uses a new service, so this one reads the held verdict from its record.
    await review.record({ b: { answers: [{ finding: 'F1', answer: 'resolved' }] } });
    expect(await findingOf('F2')).toMatchObject({ state: 'open', late: true });
    expect(await findingOf('F3')).toMatchObject({ state: 'follow-up', reason: 'not-reproduced' });
  });

  it('reads an earlier artifact with more than 5,000 headings for a conflict', async () => {
    await start(['a', 'b'], design(), 'design', { requirements: large('end', ['a']) });
    await review.record({ a: {}, b: reject(finding('B', { location: 'D-1' })) });
    await review.submit(design('changed'));
    await review.open({ responses: [dispute('F1')] });
    const conflict = (id: string, value: string): Json => finding(id, { location: 'Verification', conflicts_with: value, unusual_events: 0 });
    await review.record({ a: reject(conflict('A', 'requirements:FR-1'), conflict('A2', 'requirements:FR-9'), conflict('A3', 'design:D-1')), b: { answers: [{ finding: 'F1', answer: 'resolved' }] } });
    expect([(await findingOf('F2')).state, (await findingOf('F3')).state, (await findingOf('F4')).state]).toEqual(['open', 'follow-up', 'follow-up']);
  });

  it.each<[string, string | undefined]>([['the same revision', undefined], ['a newer revision with more lines', 'one\ntwo\nthree'], ['a newer revision with fewer lines', 'one']])('resolves each place of a large spec with its stored sections, with %s', async (_name, newer) => {
    const content = large('one\ntwo');
    const last = content.split('\n').length;
    await start(['a', 'b', 'c'], content);
    await review.record({ a: reject(finding('A')), b: reject(finding('B')), c: reject(finding('C', { location: 'FR-2' })) });
    await review.open({ responses: ['F1', 'F2', 'F3'].map((id) => dispute(id)) });
    if (newer !== undefined) await review.submit(large(newer));
    const settle = (id: string, ...late: Json[]): Json => ({ ...reject(...late.map((fields, index) => finding(`L${index}`, { unusual_events: 0, ...fields }))), answers: [{ finding: id, answer: 'resolved' }] });
    await review.record({ a: settle('F1', { location: 'line:3', conflicts_with: 'FR-2' }, { location: 'line:3' }, { location: `line:${last}` }), b: settle('F2', { location: 'line:4' }) });
    expect(await review.record({ c: settle('F3', { location: `line:${last + 1}` }) })).toMatchObject({ state: 'awaiting-choice', verdicts: [{ findings: ['F4', 'F5', 'F6'] }, { findings: ['F7'] }, { reviewer: 'c', reason: 'malformed', code: 'unknown-location' }] });
    expect((await review.cycle()).findings).toMatchObject({ F4: { state: 'open', late: true }, F5: { state: 'follow-up', match: ['F7'] }, F6: { state: 'follow-up' }, F7: { match: ['F5'] } });
    expect((await review.cycle()).findings.F6).not.toHaveProperty('match');
  });

  it('gives the next round the source of a text that a record cannot copy', async () => {
    await start(['a']);
    const statement = 'x'.repeat(24_000);
    await review.record({ a: reject(finding('A', { statement, proposed_change: 'y' })) });
    await review.open({ responses: [dispute('F1')] });
    const [list] = await review.records('findings');
    const [verdicts] = await review.records('verdicts');
    expect(list!.data.findings[0]).toMatchObject({ statement: statement.slice(0, 20_000), source: { file: verdicts!.file, reviewer: 'a', id: 'A' } });
    expect((verdicts!.data.entries[0]!.verdict as Json).findings[0].statement).toBe(statement);
    expect((await review.call('summary')).findings).toMatchObject([{ statement: 'x'.repeat(300), path: `.spec/specs/one/${verdicts!.file}`, response: { response: 'disputed', reason: 'It is in FR-1.' } }]);
  });

  it('goes on with a finding whose ID and statement get longer through the redaction', async () => {
    await start(['a']);
    const secrets = (count: number): string => 'key=a;'.repeat(count);
    // The cut at 100 characters is inside the text that replaces the credential.
    const cut = `${'x'.repeat(92)}key=sampleSecret7`;
    const recorded = await review.record({ a: reject(finding(secrets(1_640), { statement: secrets(1_340), proposed_change: 'Change it.' }), finding(cut)) });
    expect(recorded).toMatchObject({ roundOpen: false, openFindings: 2 });
    for (const { own_id } of (await review.records('outcome'))[0]!.data.entries[0]!.findings) expect(own_id.length).toBeLessThanOrEqual(100);
    expect(await review.open({ responses: [dispute('F1'), dispute('F2')] })).toMatchObject({ round: 2, roundOpen: true });
    const [{ source }] = (await review.records('findings'))[0]!.data.findings as [Json];
    expect(source.id.length).toBeLessThanOrEqual(24_576);
    for (const kind of ['verdicts', 'outcome', 'findings'] as const) expect(JSON.stringify(await review.records(kind))).not.toContain('sampleSecret7');
  });

  it.each<[string, number]>([['below', 0], ['above', 5_000]])('gives each section with a long ID its own key, %s 5,000 headings', async (_name, notes) => {
    const id = (length: number, end: string): string => `FR-${'1'.repeat(length - 1)}${end}`;
    const ids = [id(350_000, '1'), id(350_000, '2'), id(200, '1'), id(200, '2')];
    // The body of a section with such an ID needs no EARS text when the ID is in a level that the validation does not read.
    const content = [artifact('a', 'b'), ...ids.map((entry) => `## ${entry}: Long\ntext`), ...Array.from({ length: notes }, (_, number) => `## Note ${number}`)].join('\n');
    const line = (index: number): string => `line:${10 + 2 * index}`;
    await start(['a', 'b'], content);
    for (const { bytes } of [...await review.records('input'), ...await review.records('sections')]) expect(bytes).toBeLessThan(MAX_EVENT_BYTES);
    await review.record({ a: reject(finding('A')), b: reject(finding('B')) });
    await review.open({ responses: [dispute('F1'), dispute('F2')] });
    const late = (...locations: string[]): Json => reject(...locations.map((location, index) => finding(`L${index}`, { location })));
    await review.record({ a: { ...late(line(0), line(1), ids[2]!, ids[3]!), answers: [{ finding: 'F1', answer: 'resolved' }] }, b: { ...late(line(1), line(3)), answers: [{ finding: 'F2', answer: 'resolved' }] } });
    const { findings } = await review.cycle();
    expect(['F3', 'F4', 'F5', 'F6', 'F7', 'F8'].map((entry) => findings[entry].match)).toEqual([undefined, ['F7'], undefined, ['F8'], ['F4'], ['F6']]);
  });

  it('stores the responses of a human decision in records of their own', async () => {
    await start(['a']);
    await review.record({ a: reject(finding('A'), finding('A2', { class: 'suggestion' })) });
    await review.call('decide', { decisions: [{ finding: 'F1', decision: 'must-change' }] });
    await review.submit(artifact('fixed', 'b', 'c'));
    const responses = [{ finding: 'F1', response: 'fixed' }, { finding: 'F2', response: 'declined', reason: 'It is a preference.' }];
    await review.call('respond', { responses });
    const [respond] = await review.records('respond');
    const [list] = await review.records('responses');
    expect(respond!.data).toMatchObject({ responses: [], response_files: [list!.file] });
    expect(list!.data).toEqual({ round: 1, part: 1, responses });
    expect((await review.call('summary')).suggestions).toMatchObject([{ id: 'F2', response: 'declined' }]);
  });
});

describe('ReviewRoundService: a rules-2 cycle for code', () => {
  let project: GatedProject;
  const round = async (action: string, fields: Json = {}): Promise<Json> => new ReviewRoundService(project.engine(), project.fileSystem)
    .execute({ projectRoot: project.root, featureName: 'one', type: 'code', action, expectedGateRevision: (await project.gates()).revision, ...fields } as ReviewRoundRequest);
  const cycle = async (): Promise<Json> => (await project.gates()).cycles.code.at(-1);
  const records = async (kind: string): Promise<Json[]> => Promise.all((await cycle()).events.filter((event: Json) => event.kind === kind).map(async ({ file }: Json) => ({ file, ...JSON.parse(await project.read(`.spec/specs/one/${file}`)).data })));
  const bug = (id: string, fields: Json = {}): Json => ({ id, severity: 'important', path: 'src/order.ts', line: 1, trigger: 't', impact: 'i', evidence: 'e', fix: 'f', behavioral: false, ...fields });
  const send = async (byReviewer: Json): Promise<Json> => {
    const { rounds, subject } = await cycle();
    const message = (reviewer: string): string => JSON.stringify({ reviewer, type: 'code', round: rounds, subject: { change_identity: subject.split('#')[0] }, result: 'reject', findings: [], answers: [], ...byReviewer[reviewer] });
    return round('record', { verdicts: Object.keys(byReviewer).map((reviewer) => ({ reviewer, verdict: message(reviewer) })) });
  };
  const disputes = (count: number): Json[] => Array.from({ length: count }, (_, id) => ({ finding: `F${id + 1}`, response: 'disputed', reason: 'The caller holds a lock.', cites: 'src/order.ts' }));
  const regression = async (): Promise<unknown> => new GateService(project.engine({ port: passing() }), project.fileSystem).execute({ projectRoot: project.root, featureName: 'one', action: 'regression', expectedGateRevision: (await project.gates()).revision });

  beforeEach(async () => { project = await GatedProject.create(); await project.feature(); await regression(); });
  afterEach(() => project.remove());

  it('classifies a finding by the changed paths since the last verdict', async () => {
    await round('open', { authors: [AUTHOR], reviewers: [person('a'), person('b')] });
    await send({ a: { complete: true, findings: [bug('A')] }, b: { complete: true, result: 'approve' } });
    await project.write('src/lock.ts', 'export const lock = 1;\n');
    await regression();
    const opened = await round('open', { authors: [AUTHOR], responses: disputes(1) });
    expect(opened.handoffs.map(({ text }: Json) => text.includes('- src/lock.ts'))).toEqual([true, true]);
    expect((await records('changes')).filter(({ scope }) => scope === 'since-round')).toMatchObject([{ round: 2, since_round: 1, paths: ['src/lock.ts'] }]);
    await send({
      a: { result: 'approve', answers: [{ finding: 'F1', answer: 'resolved' }] },
      b: { findings: [bug('B', { path: 'src/lock.ts' }), bug('B2', { behavioral: true }), bug('B3', { reproduction: 'npm test', unusual_events: 1 }), bug('B4', { caused_by: 'src/lock.ts' })] },
    });
    expect((await cycle()).findings).toMatchObject({ F2: { state: 'open' }, F3: { state: 'follow-up', reason: 'not-reproduced', behavioral: true }, F4: { state: 'open', late: true }, F5: { state: 'open', via: 'caused-by' } });
  });

  it('ignores a reproduction that is no text in the summary and in the next round', async () => {
    await round('open', { authors: [AUTHOR], reviewers: [person('a'), person('b')] });
    await send({ a: { complete: true, findings: [bug('A')] }, b: { complete: true, result: 'approve' } });
    await project.write('src/lock.ts', 'export const lock = 1;\n');
    await regression();
    await round('open', { authors: [AUTHOR], responses: disputes(1) });
    const values: unknown[] = [JSON.parse('{"toString":1}'), { command: 'npm test' }, ['npm test'], 5, true];
    await send({ a: { answers: [{ finding: 'F1', answer: 'maintained' }] }, b: { findings: values.map((reproduction, index) => bug(`B${index}`, { reproduction, unusual_events: 0 })) } });
    const statement = 'Trigger: t\nImpact: i\nEvidence: e';
    expect((await round('summary')).followUps).toMatchObject(values.map(() => ({ state: 'follow-up', reason: 'not-reproduced', statement })));
    expect(await round('open', { authors: [AUTHOR], responses: disputes(1) })).toMatchObject({ round: 3, roundOpen: true });
    const lists = (await records('findings')).filter(({ list }) => list === 'follow-ups');
    expect(lists.at(-1)!.findings.map((entry: Json) => entry.statement)).toEqual(values.map(() => statement));
  });

  it('gives a third model 600 findings and stores its answer', async () => {
    const names = ['a', 'b', 'c', 'd'];
    const findings = Array.from({ length: 30 }, (_, id) => bug(`A${id}`));
    // `complete: false` keeps each review full, so each round can add 30 findings for each reviewer.
    for (let number = 1; number <= 5; number += 1) {
      await round('open', { authors: [AUTHOR], ...(number === 1 ? { reviewers: names.map(person) } : { responses: disputes((number - 1) * 120) }) });
      const open = Object.entries((await cycle()).findings) as Array<[string, Json]>;
      await send(Object.fromEntries(names.map((name) => [name, { complete: false, findings, answers: open.filter(([, { owner }]) => owner === name).map(([id]) => ({ finding: id, answer: 'maintained' })) }])));
    }
    const ids = Object.keys((await cycle()).findings);
    expect(ids).toHaveLength(600);
    const opened = await round('advise-open', { reviewers: [{ name: 'neon', provider: 'x', model: 'gemini-4-neon' }] });
    const text = opened.handoffs[0].text as string;
    expect(text.length).toBeLessThanOrEqual(8_192);
    expect(text).toContain('131072');
    const [input] = await records('advice-input');
    const lists = (await records('findings')).filter(({ reviewer }) => reviewer === 'neon');
    expect(input).toMatchObject({ findings: [], open_files: lists.map(({ file }) => file), response_files: (await records('input')).at(-1)!.response_files });
    expect(lists.flatMap((list) => list.findings.map(({ id }: Json) => id))).toEqual(ids);
    const positions = ids.map((id) => ({ finding: id, position: 'agree-with-reviewer', reason: 'r'.repeat(150) }));
    expect(await round('advise-record', { verdicts: [{ reviewer: 'neon', verdict: JSON.stringify({ positions }) }] })).toMatchObject({ advice: 'recorded', positions: { length: 600 } });
  }, 30_000);
});
