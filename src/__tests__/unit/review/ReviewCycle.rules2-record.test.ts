import * as reviewCycle from '../../../application/services/ReviewCycle';
import { at, AUTHOR, dispute, FALLBACK, fixVerdict, held, newFinding, reviewer, Rules2Drive, type Json } from './rules2-cycle';

const { dueReviewers, matchesOwed, reviewMode } = reviewCycle as any;
const opened = (fields: Json = {}): Rules2Drive => {
  const drive = new Rules2Drive();
  drive.open(fields);
  return drive;
};
const withSpare = (fields: Json = {}): Rules2Drive => opened({ fallback: FALLBACK, ...fields });
const reviewerOf = (drive: Rules2Drive, name: string): Json => drive.cycle!.reviewers.find((entry) => entry.name === name) as Json;
const blocks = (name: string, fields: Json = {}): Json => held(name, { result: 'reject', findings: [newFinding()], ...fields });
/** Ends round 1 with one open finding of `a` and an approval of `b`, and opens round 2 with a dispute. */
const roundTwo = (fields: Json = {}, change = false): Rules2Drive => {
  const drive = opened(fields);
  drive.record(blocks('a'), ...drive.cycle!.dispatched!.slice(1).map((name) => held(name)));
  if (change) drive.revision += 1;
  drive.open({ responses: [dispute('F1')] });
  return drive;
};

describe('ReviewCycle: record of a rules-2 round', () => {
  it('holds a verdict and changes no finding before the close', () => {
    const drive = opened();
    const { cycle, closed } = drive.record(blocks('a'));
    expect(closed).toBe(false);
    expect(cycle).toMatchObject({ round_open: true, state: 'in-review', recorded: ['a'], findings: {}, approvals: {} });
    expect(reviewerOf(drive, 'a')).toMatchObject({ last_verdict_round: 0, owes_full: true });
    expect(drive.record(held('b'))).toMatchObject({ closed: true, cycle: { round_open: false, state: 'in-review', findings: { F1: { by: 'a', owner: 'a', kind: 'blocking', state: 'open', round: 1, base: '1' } }, approvals: { b: '1:sha1' } } });
    for (const field of ['recorded', 'runs', 'dispatched']) expect(drive.cycle).not.toHaveProperty(field);
  });

  it.each<[string, (drive: Rules2Drive) => Json]>([
    ['no entry', (drive) => drive.recordEvent()],
    ['a repeated reviewer', (drive) => drive.recordEvent('b', 'b')],
    ['a reviewer with a held verdict', (drive) => drive.recordEvent('a')],
    ['a reviewer that is not in the round', (drive) => drive.recordEvent('b', 'c')],
  ])('rejects %s and changes nothing', (_name, make) => {
    const drive = opened();
    drive.record(held('a'));
    expect(drive.rejected(make(drive)).code).toBe('InvalidParams');
  });

  it('rejects a waiting reviewer, a replaced reviewer, and a closed round', () => {
    const waiting = opened();
    waiting.record('a');
    expect(waiting.rejected(waiting.recordEvent('a')).code).toBe('InvalidParams');
    const replaced = withSpare();
    replaced.record('a');
    expect(replaced.rejected(replaced.recordEvent(held('a'))).code).toBe('InvalidParams');
    waiting.record(held('b'));
    expect(waiting.rejected(waiting.recordEvent('a')).code).toBe('ReviewRoundConflict');
  });

  it('gives the same state for each order of two verdicts and one report', () => {
    const parts: Array<Json | string> = [blocks('a'), held('b', { complete: false }), 'c'];
    const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
    const after = (groups: number[][]): Json => {
      const drive = opened({ reviewers: ['a', 'b', 'c'].map((name) => reviewer(name)) });
      drive.order = 3 - groups.length;
      for (const group of groups) drive.record(...group.map((index) => parts[index] as Json | string));
      return drive.cycle as Json;
    };
    const expected = after([[0, 1, 2]]);
    expect(expected).toMatchObject({ state: 'awaiting-choice', unavailable: ['c'] });
    for (const order of orders) for (const groups of [order.map((index) => [index]), [order.slice(0, 2), order.slice(2)]]) expect(JSON.stringify(after(groups))).toBe(JSON.stringify(expected));
  });
});

describe('ReviewCycle: the replacement of an unavailable reviewer', () => {
  it('gives the fallback the line, the duty, and the open findings of the reviewer', () => {
    const drive = withSpare();
    drive.record(blocks('a'), held('b'));
    drive.open({ responses: [dispute('F1')] });
    drive.minute = 20;
    const { cycle, replacement, closed, waiting } = drive.record('a');
    expect({ replacement, closed, waiting }).toEqual({ replacement: { replaced: 'a', reviewer: 'spare', reason: 'run-failed' }, closed: false, waiting: [] });
    expect(cycle).toMatchObject({
      state: 'in-review', rounds: 2, round_open: true, dispatched: ['spare'], runs: { spare: { started_at: at(20), deadline: at(50) } },
      findings: { F1: { by: 'a', owner: 'spare', state: 'open' } }, fallback: { used: { round: 2, replaced: 'a', reason: 'run-failed', at: at(20) } },
    });
    expect(cycle.runs).not.toHaveProperty('a');
    expect(reviewerOf(drive, 'a').status).toBe('replaced');
    expect(reviewerOf(drive, 'spare')).toEqual({ ...FALLBACK, status: 'active', line: 1, owes_full: false, last_verdict_round: 1 });
    expect(reviewMode(reviewerOf(drive, 'spare'), 'available')).toBe('fix');
    expect(drive.record(fixVerdict('spare', { answers: [{ finding: 'F1', answer: 'resolved' }] })).cycle.state).toBe('consensus');
  });

  it('removes the approval of the replaced reviewer and keeps its place in the round', () => {
    const drive = withSpare({ reviewers: ['a', 'b', 'c'].map((name) => reviewer(name)) });
    drive.record(held('a'), held('b'), blocks('c'));
    drive.revision = 2;
    drive.open({ responses: [dispute('F1')] });
    expect(drive.record('b').cycle).toMatchObject({ approvals: { a: '1:sha1' }, dispatched: ['a', 'spare', 'c'] });
    expect(drive.cycle!.approvals).not.toHaveProperty('b');
  });

  it.each<[string, Json, string]>([
    ['no fallback', {}, 'the cycle has no fallback'],
    ['no model', { fallback: { name: 'spare' } }, 'its model is not known'],
    ['the model of another reviewer', { fallback: { ...FALLBACK, model: 'model-b' } }, 'it has the model of another active reviewer'],
    ['the name of a reviewer', { fallback: { ...FALLBACK, name: 'b' } }, 'its name is in use in this cycle'],
    ['the model of an author', { fallback: { ...FALLBACK, model: AUTHOR } }, 'it has the model of an author'],
  ])('lets the reviewer wait with %s', (_name, fields, reason) => {
    const drive = opened(fields);
    expect(drive.record('a')).toMatchObject({ closed: false, waiting: [{ reviewer: 'a', reason }], cycle: { state: 'in-review', round_open: true, unavailable: ['a'] } });
    expect(drive.record(held('b')).cycle).toMatchObject({ state: 'awaiting-choice', round_open: false, unavailable: ['a'], approvals: { b: '1:sha1' } });
  });

  it('replaces one time only, and a fallback that fails waits', () => {
    const drive = withSpare();
    drive.record('a');
    expect(drive.record('b')).toMatchObject({ closed: false, waiting: [{ reviewer: 'b', reason: 'the cycle used its fallback before' }] });
    expect(drive.record('spare').cycle).toMatchObject({ state: 'awaiting-choice', unavailable: ['b', 'spare'], fallback: { used: { replaced: 'a' } } });
    expect(drive.cycle!.reviewers.map(({ name, status }) => [name, status])).toEqual([['a', 'replaced'], ['b', 'active'], ['spare', 'active']]);
  });

  it('replaces one of two unavailable reviewers of one call', () => {
    const drive = withSpare();
    expect(drive.record('b', 'a')).toMatchObject({ replacement: { replaced: 'a' }, waiting: [{ reviewer: 'b' }], cycle: { dispatched: ['spare', 'b'], unavailable: ['b'] } });
    expect(drive.record(held('spare')).cycle).toMatchObject({ state: 'awaiting-choice', unavailable: ['b'] });
  });

  it('replaces a reviewer in round 5', () => {
    const drive = withSpare();
    drive.record(blocks('a'), held('b'));
    for (let round = 2; round <= 5; round += 1) {
      drive.open({ responses: [dispute('F1')] });
      if (round < 5) drive.record(fixVerdict('a', { result: 'reject', answers: [{ finding: 'F1', answer: 'maintained' }] }));
    }
    expect(drive.record('a').cycle).toMatchObject({ rounds: 5, round_open: true, dispatched: ['spare'] });
    expect(drive.record(fixVerdict('spare', { answers: [{ finding: 'F1', answer: 'withdrawn' }] })).cycle.state).toBe('consensus');
  });
});

describe('ReviewCycle: a reviewer that lost its independence in a rules-2 cycle', () => {
  const lose = (models: string[], fields: Json = {}): [Rules2Drive, Json] => {
    const drive = opened(fields);
    drive.record(blocks('a'), held('b'));
    drive.minute = 9;
    return [drive, drive.open({ responses: [dispute('F1')], authorModels: models })];
  };

  it('is replaced at open', () => {
    const [drive, { cycle, replacement }] = lose(['model-b'], { fallback: FALLBACK });
    expect(replacement).toEqual({ replaced: 'b', reviewer: 'spare', reason: 'not-independent' });
    expect(cycle).toMatchObject({ round_open: true, dispatched: ['a', 'spare'], fallback: { used: { round: 2, replaced: 'b', reason: 'not-independent', at: at(9) } }, runs: { spare: { started_at: at(9) } } });
    expect(cycle).not.toHaveProperty('unavailable');
    expect(reviewerOf(drive, 'spare')).toMatchObject({ line: 2, last_verdict_round: 1 });
  });

  it('waits when it is the second one, and the round can still run', () => {
    const [drive, { cycle, replacement }] = lose(['model-a', 'model-b'], { fallback: FALLBACK });
    expect(replacement).toMatchObject({ replaced: 'a' });
    expect(cycle).toMatchObject({ dispatched: ['spare'], unavailable: ['b'], findings: { F1: { owner: 'spare' } } });
    expect(drive.record(fixVerdict('spare', { answers: [{ finding: 'F1', answer: 'resolved' }] })).cycle).toMatchObject({ state: 'awaiting-choice', unavailable: ['b'] });
  });

  it('waits with no fallback, as in version 7.2.1', () => {
    expect(lose(['model-b'])[1].cycle).toMatchObject({ round_open: true, dispatched: ['a'], unavailable: ['b'] });
    expect(lose(['model-a', 'model-b'])[1].cycle).toMatchObject({ round_open: false, state: 'awaiting-choice', unavailable: ['a', 'b'] });
  });
});

describe('ReviewCycle: the close of a rules-2 round', () => {
  it('counts a fix reject with follow-ups only as an approval', () => {
    const drive = roundTwo();
    const { cycle, outcome } = drive.record(fixVerdict('a', { result: 'reject', answers: [{ finding: 'F1', answer: 'resolved' }], findings: [newFinding()] }));
    expect(cycle).toMatchObject({ state: 'consensus', approvals: { a: '1:sha1' }, findings: { F1: { state: 'resolved' }, F2: { state: 'follow-up', late: true, reason: 'not-reproduced', owner: 'a' } } });
    expect(outcome).toMatchObject({ round: 2, entries: [{ reviewer: 'a', file: 'review/rounds/a.json', counted: 'approve', marks: ['reject, follow-ups only'] }], waiting: [] });
  });

  it('opens a late finding that is reproduced', () => {
    const drive = roundTwo();
    drive.record(fixVerdict('a', { result: 'reject', answers: [{ finding: 'F1', answer: 'resolved' }], findings: [newFinding({ evidence: 'reproduced' }, { behavioral: true })] }));
    expect(drive.cycle).toMatchObject({ state: 'in-review', findings: { F2: { state: 'open', late: true, behavioral: true } } });
    expect(drive.cycle!.approvals).not.toHaveProperty('a');
  });

  it('gives a confirmed follow-up to the reviewer of its line', () => {
    const drive = roundTwo({}, true);
    drive.record(fixVerdict('a', { result: 'reject', answers: [{ finding: 'F1', answer: 'maintained' }], findings: [newFinding()] }), fixVerdict('b'));
    drive.revision = 3;
    drive.open({ responses: [dispute('F1')] });
    const { cycle, outcome } = drive.record(fixVerdict('a', { answers: [{ finding: 'F1', answer: 'resolved' }] }), fixVerdict('b', { result: 'reject', confirms: ['F2'] }));
    expect(outcome.confirmations).toEqual([{ finding: 'F2', by: ['b'], owner: 'a' }]);
    expect(cycle).toMatchObject({ state: 'in-review', findings: { F2: { by: 'a', owner: 'a', state: 'open', confirmed_by: ['b'], base: '3' } } });
    expect(dueReviewers(cycle, '3:sha3')).toEqual(['a', 'b']);
  });

  it('takes the duty of a full review from the latest full review', () => {
    const drive = opened({ reviewers: [reviewer('a')] });
    drive.record(blocks('a'));
    expect(reviewMode(reviewerOf(drive, 'a'), 'available')).toBe('fix');
    drive.open({ responses: [dispute('F1')] });
    drive.record(fixVerdict('a', { result: 'reject', answers: [{ finding: 'F1', answer: 'maintained' }], complete: false }));
    expect(reviewerOf(drive, 'a').owes_full).toBe(false);
    drive.open({ responses: [dispute('F1')] });
    expect(reviewMode(reviewerOf(drive, 'a'), 'unavailable')).toBe('full');
    const { cycle, outcome } = drive.record(held('a', { complete: false, answers: [{ finding: 'F1', answer: 'resolved' }] }));
    expect(outcome.entries[0]).toMatchObject({ counted: 'reject', marks: ['review not complete'] });
    expect(cycle).toMatchObject({ state: 'in-review', approvals: {} });
    drive.open();
    expect(reviewMode(reviewerOf(drive, 'a'), 'available')).toBe('full');
    expect(drive.record(held('a')).cycle.state).toBe('consensus');
  });

  it('needs a complete full review of each active reviewer for consensus', () => {
    const drive = opened();
    drive.record(held('a'), held('b'));
    expect((reviewCycle as any).hasConsensus(drive.cycle)).toBe(true);
    expect((reviewCycle as any).hasConsensus({ ...drive.cycle, reviewers: drive.cycle!.reviewers.map((entry) => ({ ...entry, owes_full: entry.name === 'b' })) })).toBe(false);
  });
});

describe('ReviewCycle: a line that owes a match decision', () => {
  const matched = (): Rules2Drive => {
    const drive = opened({ reviewers: ['a', 'b', 'c'].map((name) => reviewer(name)) });
    drive.record(held('a'), held('b'), blocks('c'));
    drive.revision = 2;
    drive.open({ responses: [dispute('F1')] });
    const late = (name: string): Json => fixVerdict(name, { result: 'reject', findings: [newFinding()] });
    drive.record(late('a'), late('b'), fixVerdict('c', { result: 'reject', answers: [{ finding: 'F1', answer: 'maintained' }] }));
    return drive;
  };

  it('is due in the next round, also with an approval', () => {
    const drive = matched();
    expect(drive.cycle).toMatchObject({ state: 'in-review', approvals: { a: '2:sha2', b: '2:sha2' }, findings: { F2: { match: ['F3'] }, F3: { match: ['F2'] } } });
    expect(['a', 'b', 'c'].map((name) => matchesOwed(drive.cycle, name))).toEqual([['F3'], ['F2'], []]);
    expect(drive.open({ responses: [dispute('F1')] }).cycle.dispatched).toEqual(['a', 'b', 'c']);
    drive.record(fixVerdict('a'), fixVerdict('b'), fixVerdict('c', { result: 'reject', answers: [{ finding: 'F1', answer: 'maintained' }] }));
    expect(matchesOwed(drive.cycle, 'a')).toEqual([]);
    expect(drive.open({ responses: [dispute('F1')] }).cycle.dispatched).toEqual(['c']);
  });

  it('does not prevent consensus, and a replacement takes the duty', () => {
    const drive = matched();
    drive.open({ responses: [dispute('F1')], authorModels: ['model-a'] });
    expect(drive.cycle).toMatchObject({ unavailable: ['a'] });
    const consensus = opened({ reviewers: ['a', 'b', 'c'].map((name) => reviewer(name)) });
    consensus.record(held('a'), held('b'), blocks('c'));
    consensus.revision = 2;
    consensus.open({ responses: [dispute('F1')] });
    const late = (name: string): Json => fixVerdict(name, { result: 'reject', findings: [newFinding()] });
    expect(consensus.record(late('a'), late('b'), fixVerdict('c', { answers: [{ finding: 'F1', answer: 'resolved' }] })).cycle.state).toBe('consensus');
  });
});

describe('ReviewCycle: human actions in a rules-2 cycle', () => {
  it('gives a reviewer that the human names the line and the last round of the old one', () => {
    const drive = roundTwo();
    drive.record('a');
    drive.send({ kind: 'choose', choice: 'continue', entries: [{ reviewer: 'a', action: 'replace', replacement: reviewer('d') }] });
    expect(reviewerOf(drive, 'd')).toMatchObject({ line: 1, owes_full: false, last_verdict_round: 1, status: 'active' });
    drive.open({ responses: [dispute('F1')] });
    expect(drive.cycle).toMatchObject({ rounds: 3, dispatched: ['d'] });
  });

  it('closes the round with the held verdicts on stop', () => {
    const drive = roundTwo({}, true);
    drive.record(fixVerdict('a', { result: 'reject', answers: [{ finding: 'F1', answer: 'resolved' }], findings: [newFinding()] }));
    const { cycle, outcome } = drive.stop();
    expect(cycle).toMatchObject({ state: 'escalated', escalation: 'stopped', round_open: false, findings: { F1: { state: 'resolved' }, F2: { state: 'follow-up' } }, approvals: { a: '2:sha2', b: '1:sha1' } });
    expect(outcome.entries.map(({ reviewer: name }: Json) => name)).toEqual(['a']);
    expect(cycle).not.toHaveProperty('recorded');
  });

  it('stops round 5 with a held verdict', () => {
    const drive = opened();
    drive.record(blocks('a'), blocks('b'));
    const again = (name: string, finding: string): Json => fixVerdict(name, { result: 'reject', answers: [{ finding, answer: 'maintained' }] });
    for (let round = 2; round <= 5; round += 1) {
      drive.open({ responses: [dispute('F1'), dispute('F2')] });
      if (round < 5) drive.record(again('a', 'F1'), again('b', 'F2'));
    }
    drive.record(again('a', 'F1'));
    expect(drive.stop().cycle).toMatchObject({ rounds: 5, state: 'escalated', escalation: 'stopped' });
  });

  it('stops a round with no held verdict and a review with no open round', () => {
    const drive = opened();
    const { cycle, outcome } = drive.stop();
    expect(cycle).toMatchObject({ state: 'escalated', findings: {} });
    expect(outcome).toBeUndefined();
    const closed = opened();
    closed.record(blocks('a'), held('b'));
    expect(closed.stop()).toMatchObject({ cycle: { state: 'escalated' } });
  });

  it.each<[string, Json]>([['decide', { kind: 'decide', decisions: [], directed: [] }], ['approve', { kind: 'approve' }]])('rejects %s in an open round with a held verdict only', (_name, event) => {
    const drive = opened();
    drive.record(blocks('a'));
    const error = drive.rejected(event);
    expect(error.code).toBe('ReviewRoundConflict');
    expect(error.message).toContain('stop');
    expect(opened().send(event).cycle.state).toBe('human-decided');
  });

  it('rejects verdicts that do not belong to the round', () => {
    const drive = opened();
    const event = drive.recordEvent(held('a'));
    expect(drive.rejected({ ...event, verdicts: [] }).code).toBe('ReviewRoundConflict');
    expect(drive.rejected({ ...event, verdicts: [held('a'), held('b')] }).code).toBe('ReviewRoundConflict');
  });
});
