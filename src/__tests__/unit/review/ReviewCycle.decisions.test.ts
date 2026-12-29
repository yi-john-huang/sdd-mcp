import {
  applyCycleEvent, hasConsensus, openFindings, requiredFixes, settle, type AuthorResponse, type CycleContext, type CycleEvent, type HumanDecision, type RecordedOutcome,
} from '../../../application/services/ReviewCycle';
import type { ReviewCycleRecord, ReviewType } from '../../../application/services/ReviewGateState';
import type { GovernanceError } from '../../../application/services/WorkflowErrors';
import { checkClarity } from '../../helpers/message-clarity';

const AUTHOR = 'claude-opus-5-6';
const UNAVAILABLE = 'unavailable';
const approve: RecordedOutcome = { result: 'approve', answers: [], findings: [] };
const rejectFor = (type: ReviewType, behavioral = false): RecordedOutcome => ({ result: 'reject', answers: [], findings: [{ kind: type === 'code' ? 'important' : 'blocking', behavioral }] });
const withdraw = (...findings: string[]): RecordedOutcome => ({ result: 'approve', answers: findings.map((finding) => ({ finding, answer: 'withdrawn' as const })), findings: [] });

/**
 * One cycle with its world. For code, `see` observes the content and gives a new epoch when it differs from the
 * saved one, as the runtime does; `git` false makes the content unavailable.
 */
class World {
  cycle: ReviewCycleRecord | undefined;
  order = 0;
  content = '1';
  git = true;
  saved = { content: '1', epoch: 1 };
  constructor(readonly type: ReviewType) {}

  private observe(): { content: string; epoch: number } {
    return this.git && this.content !== this.saved.content ? { content: this.content, epoch: this.saved.epoch + 1 } : this.saved;
  }
  context(overrides: Partial<CycleContext> = {}): CycleContext {
    const content = this.type !== 'code' || this.git ? this.content : UNAVAILABLE;
    const subject = this.type === 'code' ? `${content}#${this.observe().epoch}` : `${content}:sha`;
    return { type: this.type, order: this.order + 1, content, subject, implementationRevision: 7, ...overrides };
  }
  send(event: CycleEvent, overrides: Partial<CycleContext> = {}) {
    const result = applyCycleEvent(this.cycle, event, this.context(overrides));
    this.cycle = result.cycle;
    this.order += 1;
    this.saved = this.observe();
    return result;
  }
  /** One status call: it saves an observation and settles the stored state. */
  status(): ReviewCycleRecord {
    if (this.cycle) this.cycle = settle(this.cycle, this.context());
    this.saved = this.observe();
    return this.cycle as ReviewCycleRecord;
  }
  error(event: CycleEvent, overrides: Partial<CycleContext> = {}): GovernanceError {
    const before = structuredClone(this.cycle);
    let error: unknown;
    try { applyCycleEvent(this.cycle, event, this.context(overrides)); } catch (caught) { error = caught; }
    expect(this.cycle).toEqual(before);
    expect(error).toBeInstanceOf(Error);
    expect(checkClarity((error as Error).message, { maxSentences: 2, maxWords: 25 })).toEqual({ ok: true });
    return error as GovernanceError;
  }
  open(responses: AuthorResponse[] = [], names = ['a', 'b']) {
    const reviewers = this.cycle?.rounds ? undefined : names.map((name) => ({ name, provider: 'codex', model: `model-${name}` }));
    return this.send({ kind: 'open', authorModels: [AUTHOR], responses, ...(reviewers ? { reviewers } : {}) });
  }
  record(outcomes: Record<string, RecordedOutcome>) {
    return this.send({ kind: 'record', entries: Object.entries(outcomes).map(([reviewer, outcome]) => ({ reviewer, outcome })) });
  }
  /** Runs rounds with one maintained dispute until `count` rounds are complete; the last one is `last`. */
  rounds(count: number, last: Record<string, RecordedOutcome> | undefined) {
    this.open();
    for (let round = 1; round < count; round += 1) {
      this.record({ a: approve, b: 'unavailable' });
      this.send({ kind: 'choose', choice: 'continue', entries: [{ reviewer: 'b', action: 'keep' }] });
      this.content = String(Number(this.content) + 1);
      this.open();
    }
    if (last) this.record(last);
    return this;
  }
}

const dispute = (finding: string): AuthorResponse => ({ finding, response: 'disputed', reason: 'See the code.', cites: 'src/a.ts' });
const fixed = (finding: string): AuthorResponse => ({ finding, response: 'fixed' });
const decide = (decisions: HumanDecision[] = [], extra: Partial<Extract<CycleEvent, { kind: 'decide' }>> = {}): CycleEvent => ({ kind: 'decide', decisions, directed: [], ...extra });
const accept = (finding: string): HumanDecision => ({ finding, decision: 'accept-risk', reason: 'Small.' });
const check = (order: number, identity: string) => ({ order, identity, argv_sha256: 'x' });

const state: Record<string, (type: ReviewType) => World> = {
  'not-started': (type) => new World(type),
  'round open': (type) => { const w = new World(type); w.open(); return w; },
  'in-review': (type) => { const w = new World(type); w.open(); w.record({ a: approve, b: rejectFor(type) }); return w; },
  'awaiting-choice': (type) => { const w = new World(type); w.open(); w.record({ a: approve, b: 'unavailable' }); return w; },
  consensus: (type) => { const w = new World(type); w.open(); w.record({ a: approve, b: approve }); return w; },
  escalated: (type) => { const w = new World(type); w.open(); w.record({ a: approve, b: rejectFor(type) }); w.send({ kind: 'stop' }); return w; },
  'human-decided': (type) => { const w = (state.consensus as (t: ReviewType) => World)(type); w.send(decide()); return w; },
};

const decisionsFor = (w: World): HumanDecision[] => (w.cycle ? openFindings(w.cycle) : []).map((finding) => (w.type === 'code' ? accept(finding) : { finding, decision: 'overruled' }));
const events: Record<string, (w: World) => CycleEvent> = {
  decide: (w) => decide(decisionsFor(w), w.type === 'code' && !w.cycle ? { humanReview: true } : {}),
  confirm: () => ({ kind: 'confirm' }),
  'advise-open': () => ({ kind: 'advise-open', model: 'model-z' }),
  'advise-record': () => ({ kind: 'advise-record', status: 'recorded' }),
  approve: () => ({ kind: 'approve' }),
  'start-cycle': () => ({ kind: 'start-cycle' }),
};
type Row = Record<'decide' | 'confirm' | 'advise-open' | 'advise-record' | 'approve' | 'start-cycle', string>;
const row = (...values: string[]): Row => Object.fromEntries(Object.keys(events).map((name, index) => [name, values[index]])) as Row;
const [closed, conflict, badConfirm] = ['ReviewCycleClosed', 'ReviewRoundConflict', 'GateConfirmationInvalid'];
const tables: Record<string, Record<string, Row>> = {
  code: {
    'not-started': row('human-decided', badConfirm, closed, conflict, 'human-decided', 'not-started'),
    'round open': row('human-decided', badConfirm, closed, conflict, 'human-decided', conflict),
    'in-review': row('human-decided', badConfirm, closed, conflict, 'human-decided', 'not-started'),
    'awaiting-choice': row('human-decided', badConfirm, closed, conflict, 'human-decided', 'not-started'),
    consensus: row('human-decided', badConfirm, closed, conflict, 'consensus', 'not-started'),
    escalated: row('human-decided', badConfirm, 'escalated', conflict, 'human-decided', 'not-started'),
    'human-decided': row(closed, 'human-decided', closed, conflict, 'human-decided', 'not-started'),
  },
  design: {
    'not-started': row('human-decided', badConfirm, 'InvalidParams', conflict, 'human-decided', 'not-started'),
    'round open': row('human-decided', badConfirm, 'InvalidParams', conflict, 'human-decided', conflict),
    'in-review': row('human-decided', badConfirm, 'InvalidParams', conflict, 'human-decided', 'not-started'),
    'awaiting-choice': row('human-decided', badConfirm, 'InvalidParams', conflict, 'human-decided', 'not-started'),
    consensus: row('human-decided', badConfirm, 'InvalidParams', conflict, 'consensus', 'not-started'),
    escalated: row('human-decided', badConfirm, 'InvalidParams', conflict, 'human-decided', 'not-started'),
    'human-decided': row(closed, badConfirm, 'InvalidParams', conflict, 'human-decided', 'not-started'),
  },
};

describe.each(Object.entries(tables))('ReviewCycle decisions for %s: states and events', (type, table) => {
  const pairs = Object.entries(table).flatMap(([from, cells]) => Object.entries(cells).map(([event, expected]) => [from, event, expected] as const));
  it.each(pairs)('%s: %s gives %s', (from, name, expected) => {
    const world = (state[from] as (t: ReviewType) => World)(type as ReviewType);
    const event = (events[name] as (w: World) => CycleEvent)(world);
    if (/^[A-Z]/.test(expected)) expect(world.error(event).code).toBe(expected);
    else expect(world.send(event).cycle.state).toBe(expected);
  });
});

describe('ReviewCycle: decide', () => {
  it('needs one decision for each open finding, of the right kind and with a reason', () => {
    const code = (state.escalated as (t: ReviewType) => World)('code');
    for (const decisions of [[], [accept('F1'), accept('F1')], [accept('F1'), accept('F2')], [{ finding: 'F1', decision: 'overruled' }], [{ finding: 'F1', decision: 'accept-risk' }], [{ finding: 'F1', decision: 'false-positive', reason: ' ' }]]) {
      expect(code.error(decide(decisions as HumanDecision[])).code).toBe('InvalidParams');
    }
    const spec = (state.escalated as (t: ReviewType) => World)('design');
    expect(spec.error(decide([{ finding: 'F1', decision: 'must-fix' }])).code).toBe('InvalidParams');
    expect(spec.send(decide([{ finding: 'F1', decision: 'must-change' }])).cycle).toMatchObject({ state: 'human-decided', findings: { F1: { state: 'required', base: '1', since: 4 } } });
  });

  it('makes a directed change a required fix only for code', () => {
    const code = (state.escalated as (t: ReviewType) => World)('code');
    const result = code.send(decide([accept('F1')], { directed: ['Rename x.', 'Add a test.'] }));
    expect(result.directed).toEqual(['H1', 'H2']);
    expect(result.cycle.findings).toMatchObject({ F1: { state: 'accept-risk' }, H1: { by: 'human', kind: 'directed', state: 'required', base: '1' }, H2: { state: 'required' } });
    const spec = (state.escalated as (t: ReviewType) => World)('design');
    const decided = spec.send(decide([{ finding: 'F1', decision: 'must-change' }], { directed: ['Shorten FR-2.'] }));
    expect(decided.directed).toEqual([]);
    expect(requiredFixes(decided.cycle)).toEqual(['F1']);
    for (const text of ['', ' ', 'x'.repeat(1_001)]) expect((state.escalated as (t: ReviewType) => World)('code').error(decide([accept('F1')], { directed: [text] })).code).toBe('InvalidParams');
  });

  it('takes humanReview only for a code review with no reviewer round', () => {
    expect(new World('code').error(decide()).code).toBe('InvalidParams');
    expect((state.escalated as (t: ReviewType) => World)('code').error(decide([accept('F1')], { humanReview: true })).code).toBe('InvalidParams');
    expect(new World('design').error(decide([], { humanReview: true })).code).toBe('InvalidParams');
    expect(new World('code').send(decide([], { humanReview: true, confirm: {} })).cycle).toMatchObject({ state: 'human-decided', confirmation: { subject: '1#1', order: 1, implementation_revision: 7 } });
  });

  it('stores nothing when the confirmation in the same answer is not valid', () => {
    const world = (state.escalated as (t: ReviewType) => World)('code');
    expect(world.error(decide([accept('F1')], { directed: ['Rename x.'], confirm: {} }))).toMatchObject({ code: 'GateConfirmationInvalid', details: { condition: 'a required fix is open' } });
    expect(world.error(decide([accept('F1')], { confirm: { identity: 'other' } })).code).toBe('GateConfirmationInvalid');
    expect(world.error(decide([accept('F1')], { confirm: {} }), { confirmProblem: 'no regression run passed' })).toMatchObject({ details: { condition: 'no regression run passed' } });
    expect(world.send(decide([accept('F1')], { confirm: { identity: '1' } })).cycle.confirmation).toBeDefined();
  });

  it('marks third-model advice that did not finish as interrupted', () => {
    const world = (state.escalated as (t: ReviewType) => World)('code');
    world.send({ kind: 'advise-open', model: 'model-z' });
    expect(world.send(decide([accept('F1')])).cycle.advice).toBe('interrupted');
  });
});

describe('ReviewCycle: required fixes after a human decision', () => {
  const mustFix = (git = true): World => {
    const world = (state.escalated as (t: ReviewType) => World)('code');
    world.git = git;
    world.send(decide([{ finding: 'F1', decision: 'must-fix' }]));
    return world;
  };
  const respond = (...responses: AuthorResponse[]): CycleEvent => ({ kind: 'respond', responses });

  it('closes a fix with changed content and evidence, with no round, and then permits the confirmation', () => {
    const world = mustFix();
    expect(world.error({ kind: 'confirm' })).toMatchObject({ code: 'GateConfirmationInvalid' });
    const cycle = world.cycle as ReviewCycleRecord;
    cycle.fixes.F1 = { check: check(9, '1') };
    expect(world.error(respond(fixed('F1')))).toMatchObject({ code: 'ReviewResponseMissing', details: { rule: 'fixed needs changed content' } });
    world.content = '2';
    expect(world.error(respond(fixed('F1'))).details?.rule).toMatch(/other content/);
    cycle.fixes.F1 = { check: check(9, '2') };
    const { cycle: after } = world.send(respond(fixed('F1')));
    expect(after).toMatchObject({ state: 'human-decided', rounds: 1, findings: { F1: { state: 'fixed' } } });
    expect(after.findings.F1).not.toHaveProperty('unproven');
    expect(world.send({ kind: 'confirm' }).cycle.confirmation?.subject).toBe('2#2');
  });

  it('marks a fix that cannot be proven, when git is missing at the decision or at the response', () => {
    const decidedWithout = mustFix(false);
    expect(decidedWithout.cycle?.findings.F1).toMatchObject({ base: UNAVAILABLE });
    (decidedWithout.cycle as ReviewCycleRecord).fixes.F1 = { check: check(9, '1') };
    decidedWithout.git = true;
    expect(decidedWithout.send(respond(fixed('F1'))).cycle.findings.F1).toMatchObject({ state: 'fixed', unproven: true });

    const answeredWithout = mustFix();
    answeredWithout.git = false;
    expect(answeredWithout.error(respond(fixed('F1'))).details?.rule).toMatch(/check run is missing/);
    (answeredWithout.cycle as ReviewCycleRecord).fixes.F1 = { check: check(9, UNAVAILABLE) };
    expect(answeredWithout.send(respond(fixed('F1'))).cycle.findings.F1).toMatchObject({ state: 'fixed', unproven: true });
  });

  it('needs a later revision for a spec phase', () => {
    const world = (state.escalated as (t: ReviewType) => World)('design');
    world.send(decide([{ finding: 'F1', decision: 'must-change' }]));
    expect(world.error(respond(fixed('F1'))).details?.rule).toMatch(/new revision/);
    world.content = '2';
    expect(world.send(respond(fixed('F1'))).cycle.findings.F1).toMatchObject({ state: 'fixed' });
  });

  it('stores a response to a suggestion outside a round, and nothing else', () => {
    const world = new World('design');
    world.open();
    world.record({ a: { result: 'approve', answers: [], findings: [{ kind: 'suggestion' }] }, b: rejectFor('design') });
    expect(world.send(respond({ finding: 'F1', response: 'declined' })).cycle.findings.F1).toMatchObject({ state: 'noted', response: 'declined' });
    expect(world.error(respond(dispute('F2'))).code).toBe('ReviewResponseMissing');
    expect(world.error(respond({ finding: 'F1', response: 'applied' })).code).toBe('ReviewResponseMissing');
    expect(world.error(respond()).code).toBe('InvalidParams');
    world.open([dispute('F2')]);
    expect(world.error(respond({ finding: 'F1', response: 'listed' })).code).toBe('ReviewRoundConflict');
  });
});

describe('ReviewCycle: advice, approval, and a new cycle', () => {
  it('runs one independent third model for open findings of a code review', () => {
    const world = (state.escalated as (t: ReviewType) => World)('code');
    for (const model of ['host/model-a:high', AUTHOR, '']) expect(world.error({ kind: 'advise-open', model }).code).toBe('NoIndependentReviewer');
    expect(world.send({ kind: 'advise-open', model: 'model-z' }).cycle.advice).toBe('reserved');
    expect(world.error({ kind: 'advise-open', model: 'model-z' }).code).toBe('ReviewCycleClosed');
    const after = world.send({ kind: 'advise-record', status: 'failed' }).cycle;
    expect(after).toMatchObject({ advice: 'failed', state: 'escalated', findings: { F1: { state: 'open' } } });
    expect(world.error({ kind: 'advise-open', model: 'model-z' }).code).toBe('ReviewCycleClosed');
    const noFinding = new World('code');
    noFinding.send({ kind: 'stop' });
    expect(noFinding.error({ kind: 'advise-open', model: 'model-z' }).code).toBe('ReviewCycleClosed');
  });

  it('overrules open work when the human approves a spec phase', () => {
    const world = (state['in-review'] as (t: ReviewType) => World)('design');
    world.open([dispute('F1')]);
    expect(world.send({ kind: 'approve' }).cycle).toMatchObject({ state: 'human-decided', round_open: false, findings: { F1: { state: 'overruled' } } });
  });

  it('starts a new cycle with no finding, and ends an open round only when a record is damaged', () => {
    const world = (state.escalated as (t: ReviewType) => World)('design');
    const result = world.send({ kind: 'start-cycle' });
    expect(result.cycle).toMatchObject({ cycle: 2, state: 'not-started', rounds: 0, findings: {}, events: [] });
    expect(result).not.toHaveProperty('abandoned');
    expect(world.open().cycle).toMatchObject({ cycle: 2, rounds: 1 });
    const damaged = world.send({ kind: 'start-cycle' }, { damaged: true });
    expect(damaged).toMatchObject({ cycle: { cycle: 3 }, abandoned: { cycle: 2, abandoned: true } });
  });
});

describe('ReviewCycle: a changed subject', () => {
  it('ends a consensus: in-review with a round left, escalated after round 5', () => {
    const spec = (state.consensus as (t: ReviewType) => World)('design');
    spec.content = '2';
    expect(settle(spec.cycle as ReviewCycleRecord, spec.context()).state).toBe('in-review');
    expect(spec.cycle?.state).toBe('consensus');
    expect(spec.open().cycle).toMatchObject({ state: 'in-review', rounds: 2, dispatched: ['a', 'b'] });

    const last = new World('code').rounds(5, { a: approve, b: approve });
    expect(last.cycle).toMatchObject({ state: 'consensus', rounds: 5 });
    last.content = 'other';
    expect(last.status()).toMatchObject({ state: 'escalated', escalation: 'subject-changed' });
    expect(last.error({ kind: 'open', authorModels: [AUTHOR], responses: [] }).code).toBe('ReviewRoundLimitReached');
  });

  it('changes no other state', () => {
    for (const type of ['design', 'code'] as const) {
      for (const from of ['awaiting-choice', 'escalated', 'human-decided', 'in-review', 'round open']) {
        const world = (state[from] as (t: ReviewType) => World)(type);
        const before = world.cycle?.state;
        world.content = '2';
        expect(world.status().state).toBe(before);
      }
    }
  });

  it('starts no round for a new revision after stop in each state', () => {
    for (const from of ['not-started', 'round open', 'in-review', 'awaiting-choice', 'consensus']) {
      const world = (state[from] as (t: ReviewType) => World)('design');
      world.send({ kind: 'stop' });
      world.content = '2';
      expect(world.error({ kind: 'open', authorModels: [AUTHOR], responses: [] }).code).toBe('ReviewCycleClosed');
    }
  });

  it('makes every reviewer due when the runtime saw another content in between', () => {
    const world = new World('code');
    world.open();
    world.content = '2';
    // B is observed at record; the verdicts are for A.
    world.record({ a: approve, b: rejectFor('code') });
    world.content = '1';
    expect(world.open([dispute('F1')]).cycle).toMatchObject({ subject: '1#3', dispatched: ['a', 'b'] });
  });

  it('keeps a consensus that was recorded without git, when git returns with the same content', () => {
    const world = new World('code');
    world.open();
    world.git = false;
    expect(world.record({ a: approve, b: approve }).cycle.state).toBe('consensus');
    expect(world.status().state).toBe('consensus');
    world.git = true;
    expect(world.status()).toMatchObject({ state: 'consensus', subject: '1#1' });
  });

  it('keeps a consensus of round 5 through a git failure', () => {
    const world = new World('code').rounds(5, { a: approve, b: approve });
    const before = structuredClone(world.cycle);
    world.git = false;
    expect(world.status()).toEqual(before);
    world.git = true;
    expect(world.status()).toEqual(before);
  });

  it.each([[5, 'escalated'], [2, 'in-review']])('counts an earlier saved change when round %i is recorded without git', (round, expected) => {
    const world = new World('code').rounds(round as number, undefined);
    world.content = 'B';
    world.status();
    world.git = false;
    expect(world.record({ a: approve, b: approve }).cycle.state).toBe(expected);
    // A restart reads the stored state, and a second failure changes nothing.
    world.cycle = JSON.parse(JSON.stringify(world.cycle));
    world.git = true;
    expect(world.status().state).toBe(expected);
    world.git = false;
    expect(world.status().state).toBe(expected);
  });

  it('never gives consensus for a fix on unchanged content after a drop', () => {
    const start = (): World => {
      const world = new World('code');
      world.open();
      world.record({ a: approve, b: rejectFor('code') });
      world.open([dispute('F1')]);
      world.record({ b: 'unavailable' });
      world.content = '2';
      world.status();
      world.content = '1';
      world.git = false;
      return world;
    };
    const drop = (decision: HumanDecision): CycleEvent => ({ kind: 'choose', choice: 'continue', entries: [{ reviewer: 'b', action: 'drop', decisions: [decision] }] });
    expect(start().error(drop({ finding: 'F1', decision: 'must-fix' })).code).toBe('InvalidParams');
    // Accepting the risk is possible, but the change that status saw makes the approval of A old.
    expect(start().send(drop(accept('F1'))).cycle.state).toBe('in-review');

    const world = start();
    world.git = true;
    world.send(drop({ finding: 'F1', decision: 'must-fix' }));
    (world.cycle as ReviewCycleRecord).fixes.F1 = { check: check(99, '1') };
    expect(world.error({ kind: 'open', authorModels: [AUTHOR], responses: [fixed('F1')] }).details?.rule).toBe('fixed needs changed content');
    expect(hasConsensus(world.cycle as ReviewCycleRecord)).toBe(false);
  });
});

it('withdraws a finding and reaches consensus in the same round', () => {
  const world = (state['in-review'] as (t: ReviewType) => World)('code');
  world.open([dispute('F1')]);
  expect(world.record({ b: withdraw('F1') }).cycle.state).toBe('consensus');
});
