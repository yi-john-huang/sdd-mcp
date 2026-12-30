import path from 'node:path';
import { applyCycleEvent } from '../../../application/services/ReviewCycle';
import { MAX_EVENT_BYTES, MAX_LIST_RECORD_BYTES, prepareEvent, ReviewEventStore, type PreparedEvent } from '../../../application/services/ReviewEventStore';
import { NodeFileSystemAdapter } from '../../../infrastructure/adapters/NodeFileSystemAdapter';
import { requirements, specPathOf } from '../workflow/evidence-harness';
import { person, SpecReview, type Json, type SpecPhase } from './gated-project';

const section = (number: number, text = 'a'): string => [
  `### FR-${number}: Checkout`, `**Objective:** ${text}`, '**EARS Specification:** WHEN a cart is valid, THE system SHALL create an order.', '**Acceptance Criteria:** 1. A persisted order is returned.',
].join('\n');
const artifact = (...texts: string[]): string => ['# Requirements', ...texts.map((text, index) => section(index + 1, text))].join('\n');
/** An artifact above the limit of the section index. */
const large = (last = 'z', headings = 5_001): string => [artifact('a'), ...Array.from({ length: headings - 2 }, (_, id) => `### Note ${id}\ntext`), last].join('\n');
const finding = (id: string, fields: Json = {}): Json => ({ id, class: 'blocking', location: 'FR-2', statement: `Statement of ${id}.`, proposed_change: `Change for ${id}.`, ...fields });
const facts = (fields: Json = {}): Json => ({ scope: 'changed', evidence: 'not-reproduced', part_sha256: 'a'.repeat(64), ...fields });
const dispute = (id: string, fields: Json = {}): Json => ({ finding: id, response: 'disputed', reason: 'It is in FR-1.', ...fields });
const two = [person('a'), person('b')];

/** Closes the open round with stored verdicts, as `record` does. */
async function close(review: SpecReview, verdicts: Json): Promise<void> {
  const before = await review.cycle();
  const context = { type: review.phase, order: (await review.gates()).revision + 1, subject: before.subject, content: before.subject.split(':')[0], now: new Date(0).toISOString() } as never;
  const names = Object.keys(verdicts);
  const modes = Object.fromEntries((await review.records('input')).at(-1)!.data.reviewers.map(({ name, mode }: Json) => [name, mode]));
  const header = (n: number): Json => ({ type: review.phase, cycle: before.cycle, n, at: new Date(0).toISOString() });
  const n = before.events.length + 1;
  const stored = prepareEvent(header(n) as never, 'verdicts', { round: before.rounds, entries: names.map((name) => ({ reviewer: name, status: 'valid', verdict: { result: verdicts[name].result ?? 'approve', findings: verdicts[name].findings ?? [] } })) } as never);
  const result = applyCycleEvent(before as never, {
    kind: 'record', entries: names.map((reviewer) => ({ reviewer, outcome: 'valid' })),
    verdicts: names.map((name) => ({
      reviewer: name, file: stored.entry.file, mode: modes[name], result: verdicts[name].result ?? 'approve', complete: true, answers: verdicts[name].answers ?? [], confirms: [],
      findings: (verdicts[name].findings ?? []).map(({ id, class: kind, facts: own }: Json) => ({ own_id: id, kind, facts: own ?? facts() })),
    })),
  } as never, context);
  const events = [stored, prepareEvent(header(n + 1) as never, 'outcome', result.outcome as never)] as PreparedEvent[];
  await save(review, { ...result.cycle, events: [...before.events, ...events.map(({ entry }) => entry)] }, events);
}
async function save(review: SpecReview, cycle: Json, events: PreparedEvent[]): Promise<void> {
  const file = specPathOf(review.root, 'one');
  const fileSystem = new NodeFileSystemAdapter();
  const spec = JSON.parse(await review.bytes());
  spec.review_gates = { ...spec.review_gates, version: 2, revision: spec.review_gates.revision + 1, last_action: spec.review_gates.revision + 1, cycles: { ...spec.review_gates.cycles, [review.phase]: [cycle] } };
  await new ReviewEventStore(fileSystem, path.dirname(file)).commit(events, () => fileSystem.writeFile(file, `${JSON.stringify(spec, null, 2)}\n`));
}

describe('ReviewRoundService: open of a rules-2 cycle', () => {
  let review: SpecReview;
  const start = async (content = artifact('a', 'b', 'c'), phase: SpecPhase = 'requirements', approved: Json = {}): Promise<void> => {
    review = await SpecReview.create(phase, approved);
    await review.submit(content);
  };
  const textOf = (result: Json, name: string): string => result.handoffs.find(({ reviewer }: Json) => reviewer === name).text;
  afterEach(() => review.remove());

  it('starts each run at the time of the clock', async () => {
    await start();
    review.minute = 7;
    await review.open({ reviewers: two });
    expect(await review.gates()).toMatchObject({ version: 2 });
    expect(await review.cycle()).toMatchObject({ rules: 2, time_limit_minutes: 30, runs: { a: { started_at: '2026-12-30T00:07:00.000Z', deadline: '2026-12-30T00:37:00.000Z' } } });
  });

  it('keeps the rules of a cycle of version 7.2.1 in its next round', async () => {
    await start();
    await review.openLegacy({ reviewers: [person('a')] });
    const { rounds } = await review.cycle();
    const { revision, sha } = review.current.requirements;
    const verdict = { reviewer: 'a', type: 'requirements', round: rounds, subject: { revision, artifact_sha256: sha }, result: 'reject', findings: [finding('A')], answers: [] };
    await review.call('record', { verdicts: [{ reviewer: 'a', verdict: JSON.stringify(verdict) }] });
    const result = await review.open({ responses: [dispute('F1')] });
    expect(await review.cycle()).not.toHaveProperty('rules');
    expect(await review.gates()).toMatchObject({ version: 1 });
    expect((await review.entry('a')).findings).toMatchObject([{ id: 'F1', response: 'disputed' }]);
    expect(textOf(result, 'a')).toContain('late_reason');
  });

  it('writes an input record with no list and a full handoff for round 1', async () => {
    await start();
    const result = await review.open({ reviewers: two });
    const [input] = await review.records('input');
    expect(input!.data).toMatchObject({ round: 1, rules: 2, responses: [], response_files: [], lines: 13 });
    expect(input!.data.section_index).toHaveLength(4);
    expect(input!.data.reviewers).toEqual(['a', 'b'].map((name, index) => ({
      name, provider: 'codex', model: `model-${name}`, dispatch: 'sent', first: true, findings: [], comparison: 'none', line: index + 1, mode: 'full', limits: { blocking: 30, other: 12, characters: 24_576 },
      started_at: '2026-12-30T00:00:00.000Z', deadline: '2026-12-30T00:30:00.000Z', open_files: [], follow_up_files: [], response_files: [],
    })));
    expect((await review.cycle()).events.map(({ kind }: Json) => kind)).toEqual(['input']);
    expect(textOf(result, 'a')).toContain('This is a full review');
    expect(textOf(result, 'a')).toContain(`.spec/specs/one/${input!.file}`);
  });

  it('writes one record for each list of a later round and a fix handoff', async () => {
    await start();
    await review.open({ reviewers: [...two, person('c')] });
    await close(review, { a: { result: 'reject', findings: [finding('A'), finding('B', { location: `FR-2${'x'.repeat(200)}` })] }, b: { result: 'reject', findings: [finding('C')] }, c: {} });
    await review.submit(artifact('a', 'changed', 'c'));
    const responses = [dispute('F1'), dispute('F2'), dispute('F3', { response: 'fixed', reason: undefined })];
    const result = await review.open({ responses });
    const [changes] = await review.records('changes');
    const [response] = await review.records('responses');
    const findings = await review.records('findings');
    expect(changes!.data).toEqual({ scope: 'since-round', round: 2, since_round: 1, paths: ['FR-2'] });
    expect(response!.data).toEqual({ round: 2, part: 1, responses: JSON.parse(JSON.stringify(responses)) });
    expect(findings.map(({ data }) => [data.reviewer, data.list, data.part, data.findings.map(({ id }: Json) => id)])).toEqual([['a', 'open', 1, ['F1', 'F2']], ['b', 'open', 1, ['F3']]]);
    expect(findings[0]!.data.findings[0]).toEqual({ id: 'F1', by: 'a', kind: 'blocking', round: 1, place: 'FR-2', statement: 'Statement of A.', proposed_change: 'Change for A.' });
    expect(findings[0]!.data.findings[1].place).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(await review.entry('a')).toMatchObject({
      dispatch: 'sent', first: false, mode: 'fix', comparison: 'available', limits: { blocking: 12, other: 12, characters: 8_192 }, changes_file: changes!.file, open_files: [findings[0]!.file], follow_up_files: [], response_files: [response!.file],
    });
    expect(await review.entry('c')).toMatchObject({ dispatch: 'sent', open_files: [], changes_file: changes!.file });
    expect((await review.records('input')).at(-1)!.data).toMatchObject({ response_files: [response!.file], responses: [] });
    const text = textOf(result, 'a');
    for (const part of ['This is a fix review', 'F1, F2', 'Changed parts:\n- FR-2']) expect(text).toContain(part);
    expect(text).not.toContain('Statement of A');
  });

  it('lists the follow-ups of other lines and names each possible match', async () => {
    await start();
    await review.open({ reviewers: [...two, person('c')] });
    await close(review, { a: {}, b: {}, c: { result: 'reject', findings: [finding('C')] } });
    await review.submit(artifact('a', 'changed', 'c'));
    await review.open({ responses: [dispute('F1')] });
    const late = (id: string): Json => ({ result: 'reject', findings: [finding(id, { location: 'FR-1', facts: facts({ scope: 'outside' }) })] });
    await close(review, { a: late('A'), b: late('B'), c: { result: 'reject', answers: [{ finding: 'F1', answer: 'maintained' }] } });
    const result = await review.open({ responses: [dispute('F1')] });
    expect(result.handoffs!.map(({ reviewer }) => reviewer)).toEqual(['a', 'b', 'c']);
    const lists = (await review.records('findings')).filter(({ data }) => data.round === 3 && data.list === 'follow-ups');
    expect(lists.map(({ data }) => [data.reviewer, data.findings.map(({ id }: Json) => id)])).toEqual([['a', ['F3']], ['b', ['F2']], ['c', ['F2', 'F3']]]);
    expect((await review.entry('a')).follow_up_files).toEqual([lists[0]!.file]);
    expect(textOf(result, 'a')).toContain('at the same place as one of yours: F3.');
    expect(textOf(result, 'c')).not.toContain('at the same place');
    expect(textOf(result, 'c')).toContain('`confirms`');
    // The subject did not change, so the comparison is available with zero parts.
    expect(await review.entry('a')).toMatchObject({ mode: 'fix', comparison: 'available' });
    expect(await review.entry('a')).not.toHaveProperty('changes_file');
    expect(textOf(result, 'a')).toContain('Nothing changed since your last verdict');
  });

  it('stores the complete section list of a spec above the limits of the index', async () => {
    await start(large());
    await review.open({ reviewers: two });
    const sections = await review.records('sections');
    const [input] = await review.records('input');
    expect(input!.data).toMatchObject({ section_files: sections.map(({ file }) => file), lines: large().split('\n').length });
    expect(input!.data).not.toHaveProperty('section_index');
    const all = sections.flatMap(({ data }) => data.sections);
    expect(all).toHaveLength(5_001);
    expect(all.slice(0, 3)).toEqual([[1, 'Requirements'], [2, 'FR-1'], [6, 'Note 0']]);
    await close(review, { a: { result: 'reject', findings: [finding('A')] }, b: {} });

    // An unchanged subject needs no comparison index.
    await review.open({ responses: [dispute('F1')] });
    expect(await review.entry('a')).toMatchObject({ mode: 'fix', comparison: 'available' });
    await close(review, { a: { result: 'reject', answers: [{ finding: 'F1', answer: 'maintained' }] } });

    await review.submit(large('changed'));
    const result = await review.open({ responses: [dispute('F1')] });
    for (const name of ['a', 'b']) {
      expect(await review.entry(name)).toMatchObject({ mode: 'full', comparison: 'unavailable', dispatch: 'sent' });
      expect(textOf(result, name)).toContain('cannot show what changed since your last verdict');
    }
  });

  it('stores the SHA-256 of each approved earlier artifact', async () => {
    const design = ['# Design', '## Requirements Traceability', 'FR-1', '## Architecture and Data Flow', 'x', '## Components and Interfaces', 'x', '## Failure Handling', 'x', '## Verification', 'x', '### D-1: Order', '**Covers:** FR-1', '**Decision:** x', '**Failure behavior:** x', '**Verification:** x'].join('\n');
    await start(design, 'design', { requirements });
    await review.open({ reviewers: two });
    expect((await review.records('input'))[0]!.data.earlier).toEqual({ requirements: review.current.requirements.sha });
  });

  it('opens round 5 with 480 disputed findings of the largest size', async () => {
    await start();
    const names = ['a', 'b', 'c', 'd'];
    await review.open({ reviewers: names.map(person) });
    // Each verdict of a full review has at most 24,576 characters.
    const statement = '\u754c'.repeat(700);
    const verdicts = (round: number): Json => Object.fromEntries(names.map((name, index) => [name, {
      result: 'reject', findings: Array.from({ length: 30 }, (_, id) => finding(`${name}-${round}-${id}`, { statement })),
      answers: Array.from({ length: (round - 1) * 30 }, (_, id) => ({ finding: `F${Math.floor(id / 30) * 120 + index * 30 + (id % 30) + 1}`, answer: 'maintained' })),
    }]));
    const responses = (count: number): Json[] => Array.from({ length: count }, (_, id) => dispute(`F${id + 1}`, { reason: '\u754c'.repeat(1_000), cites: '\u754c'.repeat(500) }));
    for (let round = 1; round <= 4; round += 1) {
      await close(review, verdicts(round));
      await review.open({ responses: responses(round * 120) });
    }
    const cycle = await review.cycle();
    expect(cycle).toMatchObject({ rounds: 5, round_open: true });
    const round5 = async (kind: 'findings' | 'responses'): Promise<Json[]> => (await review.records(kind)).filter(({ data }) => data.round === 5);
    const stored = await round5('responses');
    expect(stored.flatMap(({ data }) => data.responses.map(({ finding: id }: Json) => id))).toEqual(Array.from({ length: 480 }, (_, id) => `F${id + 1}`));
    for (const { bytes } of [...stored, ...await round5('findings')]) expect(bytes).toBeLessThanOrEqual(MAX_LIST_RECORD_BYTES);
    expect((await round5('findings')).filter(({ data }) => data.reviewer === 'a').flatMap(({ data }) => data.findings)).toHaveLength(120);
    expect((await review.records('input')).at(-1)!.bytes).toBeLessThan(MAX_EVENT_BYTES / 10);
    expect((await review.entry('d')).response_files).toEqual(stored.map(({ file }) => file));
  });
});
