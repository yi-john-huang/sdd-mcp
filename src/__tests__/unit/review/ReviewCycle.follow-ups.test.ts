import * as reviewCycle from '../../../application/services/ReviewCycle';
import type { CycleContext } from '../../../application/services/ReviewCycle';
import type { ReviewCycleRecord } from '../../../application/services/ReviewGateState';
import type { GovernanceError } from '../../../application/services/WorkflowErrors';
import { checkClarity } from '../../helpers/message-clarity';
import { at, AUTHOR, reviewer, type Json } from './rules2-cycle';

const { applyReviewEvent, hasPendingFollowUp, pendingFollowUps } = reviewCycle as any;
type Finding = ReviewCycleRecord['findings'][string];

const followUp = (fields: Json = {}): Finding => ({ by: 'a', owner: 'a', kind: 'blocking', state: 'follow-up', round: 2, since: 3, base: '1', late: true, reason: 'not-reproduced', ...fields }) as Finding;
const cycleOf = (number: number, fields: Json = {}): ReviewCycleRecord => ({
  cycle: number, rules: 2, state: 'consensus', rounds: 2, round_open: false, subject: '1:sha1', author_models: [AUTHOR], approvals: { a: '1:sha1' }, findings: {}, fixes: {}, advice: 'none', events: [],
  reviewers: [{ ...reviewer('a'), status: 'active', last_verdict_round: 2, line: 1, owes_full: false }], ...fields,
}) as ReviewCycleRecord;
const zeroRounds = (number: number, fields: Json = {}): ReviewCycleRecord => cycleOf(number, { state: 'not-started', rounds: 0, subject: undefined, reviewers: [], approvals: {}, ...fields });
const accept = (finding: string): Json => ({ finding, decision: 'accepted' });
const change = (finding: string): Json => ({ finding, decision: 'must-change' });

/** All cycles of one review type; each accepted event changes them. */
class Cycles {
  order = 10;
  constructor(public cycles: ReviewCycleRecord[], readonly type: CycleContext['type'] = 'design', public revision = 1) {}
  context(overrides: Json = {}): CycleContext {
    const code = this.type === 'code';
    return { type: this.type, order: this.order + 1, content: code ? `id${this.revision}` : `${this.revision}`, subject: code ? `id${this.revision}#${this.revision}` : `${this.revision}:sha${this.revision}`, now: at(0), implementationRevision: 7, ...overrides } as CycleContext;
  }
  send(event: Json, overrides: Json = {}): Json {
    const result = applyReviewEvent(this.cycles, event, this.context(overrides));
    this.cycles = result.cycles;
    this.order += 1;
    return result;
  }
  decide(...decisions: Json[]): Json { return this.send({ kind: 'follow-up', decisions }); }
  rejected(event: Json, overrides: Json = {}): GovernanceError {
    const before = structuredClone(this.cycles);
    let error: unknown;
    try { applyReviewEvent(this.cycles, event, this.context(overrides)); } catch (caught) { error = caught; }
    expect(this.cycles).toEqual(before);
    expect(checkClarity((error as Error).message, { maxSentences: 2, maxWords: 25 })).toEqual({ ok: true });
    return error as GovernanceError;
  }
  state(reference: string): string {
    const [, cycle, id] = /^c(\d+):(\w+)$/.exec(reference) as RegExpExecArray;
    return this.cycles[Number(cycle) - 1]!.findings[id as string]!.state;
  }
}
const code = (fields: Json = {}): Json => ({ subject: 'id1#1', approvals: { a: 'id1#1' }, ...fields });

describe('ReviewCycle: the decision about a follow-up', () => {
  it('accepts a follow-up of the current and of an earlier cycle', () => {
    const all = new Cycles([cycleOf(1, { findings: { F1: followUp() } }), cycleOf(2, { findings: { F1: followUp(), F2: followUp() } })]);
    const result = all.decide(accept('F2'), accept('c1:F1'));
    expect(result.accepted).toEqual(['c1:F1', 'c2:F2']);
    expect(['c1:F1', 'c2:F1', 'c2:F2'].map((reference) => all.state(reference))).toEqual(['accepted', 'follow-up', 'accepted']);
    expect(all.cycles[1]).toMatchObject({ state: 'consensus' });
    expect(pendingFollowUps(all.cycles)).toEqual(['c2:F1']);
  });

  it.each<[string, string, string, Json]>([['design', 'must-change', '1', {}], ['code', 'must-fix', 'id1', code()]])('makes a required fix of a directed follow-up for the type %s', (type, decision, base, fields) => {
    const all = new Cycles([cycleOf(1, { ...fields, findings: { F1: followUp(), H1: followUp({ kind: 'directed', state: 'fixed', late: undefined, reason: undefined }) } })], type as CycleContext['type']);
    const result = all.decide({ finding: 'F1', decision });
    expect(result.followUpFixes).toEqual([{ id: 'H2', from: 'c1:F1' }]);
    expect(all.cycles[0]).toMatchObject({ state: 'in-review', findings: { F1: { state: 'directed' } } });
    expect(all.cycles[0]!.findings.H2).toEqual({ by: 'human', owner: 'human', kind: 'directed', state: 'required', round: 2, since: 11, base, from: 'c1:F1' });
    expect(pendingFollowUps(all.cycles)).toEqual(['c1:F1']);
  });

  it.each<[string, Json, string]>([
    ['consensus with 4 rounds', { rounds: 4 }, 'in-review'],
    ['consensus with 5 rounds', { rounds: 5 }, 'escalated'],
    ['escalated', { state: 'escalated', escalation: 'stopped' }, 'escalated'],
    ['human-decided', { state: 'human-decided' }, 'human-decided'],
    ['in-review', { state: 'in-review' }, 'in-review'],
    ['awaiting-choice', { state: 'awaiting-choice', unavailable: ['a'] }, 'awaiting-choice'],
  ])('gives the next state after a directed follow-up in %s', (_name, fields, state) => {
    const all = new Cycles([cycleOf(1, { ...fields, findings: { F1: followUp() } })]);
    all.decide(change('F1'));
    expect(all.cycles[0]).toMatchObject({ state, ...(_name.endsWith('5 rounds') ? { escalation: 'round-limit' } : {}) });
  });

  it.each<[string, Json[], string]>([
    ['an empty list', [], 'InvalidParams'],
    ['1,001 decisions', Array.from({ length: 1_001 }, () => accept('F1')), 'InvalidParams'],
    ['an unknown finding', [accept('F1'), accept('F9')], 'InvalidParams'],
    ['an unknown cycle', [accept('c4:F1')], 'InvalidParams'],
    ['a text that is no reference', [accept('c1:H1')], 'InvalidParams'],
    ['a finding that is not a follow-up', [accept('F2')], 'InvalidParams'],
    ['one finding with two forms', [accept('F1'), change('c1:F1')], 'InvalidParams'],
    ['the decision of a code review', [{ finding: 'F1', decision: 'must-fix' }], 'InvalidParams'],
    ['another decision', [{ finding: 'F1', decision: 'overruled' }], 'InvalidParams'],
  ])('rejects %s', (_name, decisions, errorCode) => {
    expect(new Cycles([cycleOf(1, { findings: { F1: followUp(), F2: followUp({ state: 'resolved' }) } })]).rejected({ kind: 'follow-up', decisions }).code).toBe(errorCode);
  });

  it('names the first wrong reference', () => {
    expect(new Cycles([cycleOf(1, { findings: { F1: followUp() } })]).rejected({ kind: 'follow-up', decisions: [accept('F1'), accept('c1:F8'), accept('F9')] }).message).toContain('c1:F8');
  });

  it('rejects an open round and an approved phase', () => {
    const open = cycleOf(1, { state: 'in-review', round_open: true, dispatched: ['a'], recorded: [], findings: { F1: followUp() } });
    expect(new Cycles([open]).rejected({ kind: 'follow-up', decisions: [accept('F1')] }).code).toBe('ReviewRoundConflict');
    expect(new Cycles([cycleOf(1, { findings: { F1: followUp() } })]).rejected({ kind: 'follow-up', decisions: [accept('F1')] }, { closed: true }).code).toBe('PhaseNotApproved');
  });

  it('needs a git tree for a code fix that reviewers approve', () => {
    const noTree = { content: 'unavailable', subject: 'unavailable#1' };
    const event = { kind: 'follow-up', decisions: [{ finding: 'F1', decision: 'must-fix' }] };
    const findings = { F1: followUp({ kind: 'critical' }) };
    expect(new Cycles([cycleOf(1, code({ findings }))], 'code').rejected(event, noTree).code).toBe('InvalidParams');
    expect(new Cycles([cycleOf(1, code({ state: 'human-decided', findings }))], 'code').send(event, noTree).cycles[0].findings.H1).toMatchObject({ base: 'unavailable' });
  });

  it('has at most 1,000 required fixes with a reference in a cycle', () => {
    const many = (count: number, make: (id: number) => [string, Finding]): Json => Object.fromEntries(Array.from({ length: count }, (_, id) => make(id + 1)));
    const fixes = many(999, (id) => [`H${id}`, followUp({ kind: 'directed', state: 'fixed', from: `c1:F${id}`, late: undefined, reason: undefined })]);
    const all = new Cycles([cycleOf(1, { findings: { ...many(999, (id) => [`F${id}`, followUp({ state: 'directed' })]), F1000: followUp(), F1001: followUp(), ...fixes } })]);
    expect(all.rejected({ kind: 'follow-up', decisions: [change('F1000'), change('F1001')] }).code).toBe('InvalidParams');
    expect(all.decide(change('F1000'), accept('F1001')).followUpFixes).toEqual([{ id: 'H1000', from: 'c1:F1000' }]);
  });
});

describe('ReviewCycle: the newest required fix decides about its follow-up', () => {
  const directed = (type: CycleContext['type'] = 'design'): Cycles => {
    const all = new Cycles([cycleOf(1, { state: 'human-decided', ...(type === 'code' ? { subject: 'id1#1' } : {}), findings: { F1: followUp() } })], type);
    all.decide({ finding: 'F1', decision: type === 'code' ? 'must-fix' : 'must-change' });
    return all;
  };

  it('is settled after the fix', () => {
    const all = directed();
    expect([all.state('c1:F1'), hasPendingFollowUp(all.cycles)]).toEqual(['directed', true]);
    all.revision = 2;
    all.send({ kind: 'respond', responses: [{ finding: 'H1', response: 'fixed' }] });
    expect([all.state('c1:H1'), all.state('c1:F1'), hasPendingFollowUp(all.cycles)]).toEqual(['fixed', 'directed', false]);
  });

  it.each<[string, CycleContext['type']]>([['overruled', 'design'], ['accept-risk', 'code'], ['false-positive', 'code']])('is accepted after the human decision %s', (decision, type) => {
    const cycles = directed(type).cycles.map((cycle) => ({ ...cycle, state: 'escalated' as const, escalation: 'stopped' as const }));
    const all = new Cycles(cycles, type);
    all.send({ kind: 'decide', decisions: [{ finding: 'H1', decision, reason: 'It is rare.' }], directed: [] });
    expect([all.state('c1:H1'), all.state('c1:F1'), hasPendingFollowUp(all.cycles)]).toEqual([decision, 'accepted', false]);
  });

  it('is pending again when the fix of a new cycle is open, and follows that fix', () => {
    const all = directed();
    const result = all.send({ kind: 'start-cycle' });
    expect(result.carried).toEqual([{ id: 'H1', from: 'c1:F1' }]);
    expect(all.cycles[1]).toMatchObject({ cycle: 2, rules: 2, state: 'not-started', rounds: 0 });
    expect(all.cycles[1]!.findings).toEqual({ H1: { by: 'human', owner: 'human', kind: 'directed', state: 'required', round: 0, since: 12, base: '1', from: 'c1:F1' } });
    expect(hasPendingFollowUp(all.cycles)).toBe(true);
    const open = { kind: 'open', rules: 2, authorModels: [AUTHOR], reviewers: [reviewer('a')] };
    expect(all.rejected({ ...open, responses: [] }).code).toBe('ReviewResponseMissing');
    expect(all.rejected({ ...open, responses: [{ finding: 'H1', response: 'fixed' }] }).code).toBe('ReviewResponseMissing');
    all.revision = 2;
    all.send({ ...open, responses: [{ finding: 'H1', response: 'fixed' }] });
    expect([all.state('c1:F1'), all.state('c2:H1'), hasPendingFollowUp(all.cycles)]).toEqual(['directed', 'fixed', false]);
  });
});

describe('ReviewCycle: a new cycle', () => {
  it('carries only the required fixes with a reference', () => {
    const fix = (fields: Json): Finding => followUp({ kind: 'directed', state: 'required', late: undefined, reason: undefined, by: 'human', owner: 'human', ...fields });
    const all = new Cycles([cycleOf(1, { state: 'human-decided', findings: {
      F1: followUp({ state: 'directed' }), F2: followUp({ state: 'directed' }), F3: followUp(), F4: followUp({ state: 'open' }),
      H1: fix({}), H2: fix({ from: 'c1:F1', state: 'fixed' }), H3: fix({ from: 'c1:F2' }),
    } })]);
    expect(all.send({ kind: 'start-cycle' }).carried).toEqual([{ id: 'H1', from: 'c1:F2' }]);
    expect(pendingFollowUps(all.cycles)).toEqual(['c1:F2', 'c1:F3']);
  });

  it('has the marker when the call asks for it', () => {
    const legacy = { ...cycleOf(1), rules: undefined, reviewers: [] } as ReviewCycleRecord;
    expect(new Cycles([legacy]).send({ kind: 'start-cycle', rules: 2 }).cycles[1]).toMatchObject({ rules: 2 });
    expect(new Cycles([legacy]).send({ kind: 'start-cycle' }).cycles[1]).not.toHaveProperty('rules');
    expect(new Cycles([]).send({ kind: 'start-cycle', rules: 2 }).cycles).toMatchObject([{ cycle: 1, rules: 2 }]);
  });

  it('keeps a damaged cycle as abandoned', () => {
    const all = new Cycles([cycleOf(1, { state: 'in-review', round_open: true, findings: { F1: followUp() } })]);
    all.send({ kind: 'start-cycle' }, { damaged: true });
    expect(all.cycles).toMatchObject([{ abandoned: true, findings: { F1: { state: 'follow-up' } } }, { cycle: 2 }]);
  });
});

describe('ReviewCycle: a human approval or confirmation', () => {
  it.each<[string, () => ReviewCycleRecord, string]>([
    ['with consensus', () => cycleOf(2, { findings: { F1: followUp() } }), 'consensus'],
    ['with zero rounds', () => zeroRounds(2, { findings: { H1: followUp({ kind: 'directed', state: 'required', from: 'c1:F2', late: undefined, reason: undefined }) } }), 'human-decided'],
  ])('accepts every pending follow-up in a cycle %s', (_name, current, state) => {
    const all = new Cycles([cycleOf(1, { state: 'human-decided', findings: { F1: followUp(), F2: followUp({ state: 'directed' }) } }), current()]);
    const pending = pendingFollowUps(all.cycles);
    expect(all.send({ kind: 'approve' }).accepted).toEqual(pending);
    expect(all.cycles[1]!.state).toBe(state);
    expect([all.state('c1:F1'), hasPendingFollowUp(all.cycles)]).toEqual(['accepted', false]);
  });

  it('accepts follow-ups with confirm, alone and in a decision, and not with a rejected one', () => {
    const cycles = (state: string): ReviewCycleRecord[] => [cycleOf(1, code({ findings: { F1: followUp() } })), cycleOf(2, code({ state, findings: { F1: followUp() } }))];
    for (const [state, event] of [['human-decided', { kind: 'confirm' }], ['escalated', { kind: 'decide', decisions: [], directed: [], confirm: {} }]] as const) {
      const all = new Cycles(cycles(state), 'code');
      expect(all.rejected(event, { confirmProblem: 'the regression gate is open' }).code).toBe('GateConfirmationInvalid');
      expect(all.send(event).accepted).toEqual(['c1:F1', 'c2:F1']);
      expect(all.cycles[1]).toMatchObject({ state: 'human-decided', confirmation: { implementation_revision: 7 }, findings: { F1: { state: 'accepted' } } });
    }
    const decided = new Cycles(cycles('escalated'), 'code');
    expect(decided.send({ kind: 'decide', decisions: [], directed: [] })).not.toHaveProperty('accepted');
    expect(hasPendingFollowUp(decided.cycles)).toBe(true);
  });
});
