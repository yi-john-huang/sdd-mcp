import * as reviewCycle from '../../../application/services/ReviewCycle';
import { at, AUTHOR, FALLBACK, reviewer, Rules2Drive, type Json } from './rules2-cycle';

const { reviewMode, fallbackProblem } = reviewCycle as any;
const openEvent = (fields: Json = {}): Json => ({ kind: 'open', authorModels: [AUTHOR], responses: [], rules: 2, reviewers: [reviewer('a'), reviewer('b')], ...fields });

describe('ReviewCycle: round 1 of a rules-2 cycle', () => {
  it('stores the marker, the lines, the time limit, and the runs', () => {
    const drive = new Rules2Drive();
    drive.minute = 5;
    expect(drive.open().cycle).toMatchObject({
      rules: 2, state: 'in-review', rounds: 1, round_open: true, time_limit_minutes: 30, dispatched: ['a', 'b'], recorded: [],
      reviewers: [{ name: 'a', line: 1, owes_full: true, last_verdict_round: 0 }, { name: 'b', line: 2, owes_full: true }],
      runs: { a: { started_at: at(5), deadline: at(35) }, b: { started_at: at(5), deadline: at(35) } },
    });
    expect(drive.cycle).not.toHaveProperty('fallback');
    expect(new Rules2Drive('code').open().cycle).toMatchObject({ time_limit_minutes: 45, runs: { a: { deadline: at(45) } } });
    expect(new Rules2Drive().open({ timeLimitMinutes: 10 }).cycle).toMatchObject({ time_limit_minutes: 10, runs: { a: { deadline: at(10) } } });
  });

  it('gives the result of version 7.2.1 with no marker', () => {
    const { cycle } = new Rules2Drive().open({ rules: undefined });
    for (const field of ['rules', 'time_limit_minutes', 'fallback', 'runs', 'recorded']) expect(cycle).not.toHaveProperty(field);
    expect(cycle.reviewers[0]).toEqual({ ...reviewer('a'), status: 'active', last_verdict_round: 0 });
  });

  it.each([9, 181, 10.5])('rejects the time limit %d', (timeLimitMinutes) => {
    expect(new Rules2Drive().rejected(openEvent({ timeLimitMinutes })).code).toBe('InvalidParams');
  });

  it('takes a fallback and a time limit in round 1 of a rules-2 cycle only', () => {
    expect(new Rules2Drive().rejected(openEvent({ rules: undefined, fallback: FALLBACK })).code).toBe('InvalidParams');
    const drive = new Rules2Drive();
    drive.open();
    drive.cycle = { ...drive.cycle!, round_open: false, runs: undefined, recorded: undefined, dispatched: undefined };
    for (const field of [{ fallback: FALLBACK }, { timeLimitMinutes: 20 }]) expect(drive.rejected({ kind: 'open', authorModels: [AUTHOR], responses: [], ...field }).code).toBe('InvalidParams');
  });
});

describe('ReviewCycle: the fallback at round 1', () => {
  const opened = (fallback: Json, fields: Json = {}): Json => new Rules2Drive().open({ fallback, ...fields });

  it('stores a usable fallback and does not dispatch it', () => {
    const { cycle, fallback } = opened(FALLBACK);
    expect(fallback).toEqual({ name: 'spare', state: 'ready' });
    expect(cycle).toMatchObject({ fallback: FALLBACK, dispatched: ['a', 'b'] });
    expect(cycle.fallback).not.toHaveProperty('used');
  });

  it.each<[string, Json, string]>([
    ['no model', { name: 'spare', provider: 'antigravity' }, 'its model is not known'],
    ['the model of the author', { ...FALLBACK, model: `vendor/${AUTHOR.toUpperCase()}:high` }, 'it has the model of an author'],
    ['the name of a reviewer', { ...FALLBACK, name: 'a' }, 'its name is in use in this cycle'],
  ])('opens the round with %s and names the reason', (_name, fallback, reason) => {
    const { cycle, fallback: state } = opened(fallback);
    expect(state).toEqual({ name: fallback.name, state: 'not usable', reason });
    expect(cycle).toMatchObject({ round_open: true, fallback });
  });

  it('names the reviewers that it can replace when it has the model of one of them', () => {
    expect(opened({ ...FALLBACK, model: 'x/Model-a:low' }).fallback).toEqual({ name: 'spare', state: 'ready', replaces: ['a'] });
    expect(opened({ ...FALLBACK, model: 'model-a' }, { reviewers: [reviewer('a'), reviewer('b', 'model-a')] }).fallback).toEqual({ name: 'spare', state: 'not usable', reason: 'it has the model of another active reviewer' });
  });

  it('gives the first problem in the fixed order', () => {
    const drive = new Rules2Drive();
    drive.open({ fallback: { name: 'a', model: AUTHOR } });
    const used = { ...drive.cycle!, fallback: { name: 'a', model: AUTHOR, used: { round: 1, reason: 'run-failed', at: at(0) } } };
    expect(fallbackProblem(used, 'a')).toBe('the cycle used its fallback before');
    expect(fallbackProblem(drive.cycle, 'a')).toBe('it has the model of an author');
    expect(fallbackProblem({ ...drive.cycle, fallback: { name: 'a' } }, 'a')).toBe('its model is not known');
    expect(fallbackProblem({ ...drive.cycle, fallback: { name: 'a', model: 'model-b' } }, 'a')).toBe('it has the model of another active reviewer');
    expect(fallbackProblem({ ...drive.cycle, fallback: undefined }, 'a')).toBe('the cycle has no fallback');
  });

  it('is the only reviewer when no candidate is independent', () => {
    const { cycle, fallback } = opened(FALLBACK, { reviewers: [] });
    expect(fallback).toEqual({ name: 'spare', state: 'used' });
    expect(cycle).toMatchObject({
      dispatched: ['spare'], reviewers: [{ ...FALLBACK, line: 1, status: 'active', owes_full: true }], fallback: { ...FALLBACK, used: { round: 1, reason: 'no-independent-reviewer', at: at(0) } },
    });
    expect(cycle.fallback.used).not.toHaveProperty('replaced');
    for (const other of [undefined, { ...FALLBACK, model: AUTHOR }, { name: 'spare' }]) {
      expect(new Rules2Drive().rejected(openEvent({ reviewers: [], fallback: other })).code).toBe('NoIndependentReviewer');
    }
  });
});

describe('ReviewCycle: the review mode of a line', () => {
  it.each([
    [true, 'none', 'full'], [true, 'available', 'full'], [true, 'unavailable', 'full'], [false, 'none', 'full'], [false, 'available', 'fix'], [false, 'unavailable', 'full'],
  ])('owes_full %s with the comparison %s gives %s', (owes_full, comparison, mode) => {
    expect(reviewMode({ owes_full }, comparison)).toBe(mode);
  });
});
