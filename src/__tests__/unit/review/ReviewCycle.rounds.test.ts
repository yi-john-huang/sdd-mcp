import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  applyCycleEvent, assertCanOpen, dueReviewers, openFindings, requiredFixes, type AuthorResponse, type ChoiceEntry, type CycleContext, type CycleEvent, type RecordedOutcome,
} from '../../../application/services/ReviewCycle';
import type { ReviewCycleRecord } from '../../../application/services/ReviewGateState';
import type { KnownReviewer } from '../../../application/services/ReviewerIndependence';
import type { GovernanceError } from '../../../application/services/WorkflowErrors';
import { checkClarity } from '../../helpers/message-clarity';
import { extractMessagesFromSource } from '../../helpers/message-extractor';

const AUTHOR = 'claude-opus-5-6';
const reviewer = (name: string, model = `model-${name}`): KnownReviewer => ({ name, provider: 'codex', model });
const approve: RecordedOutcome = { result: 'approve', answers: [], findings: [] };
const reject = (count = 1): RecordedOutcome => ({ result: 'reject', answers: [], findings: Array.from({ length: count }, () => ({ kind: 'blocking' as const })) });
const answers = (...entries: Array<[string, 'resolved' | 'maintained' | 'withdrawn']>): RecordedOutcome => ({
  result: entries.some(([, answer]) => answer === 'maintained') ? 'reject' : 'approve', answers: entries.map(([finding, answer]) => ({ finding, answer })), findings: [],
});
const dispute = (finding: string, reason = 'It is in FR-6.'): AuthorResponse => ({ finding, response: 'disputed', reason });
const fixed = (finding: string): AuthorResponse => ({ finding, response: 'fixed' });

/** Drives one spec cycle; `revision` is the current content. */
class Drive {
  cycle: ReviewCycleRecord | undefined;
  order = 0;
  revision = 1;
  constructor(readonly type: CycleContext['type'] = 'design') {}
  context(overrides: Partial<CycleContext> = {}): CycleContext {
    const content = this.type === 'code' ? `id${this.revision}` : String(this.revision);
    return { type: this.type, order: this.order + 1, content, subject: this.type === 'code' ? `${content}#1` : `${content}:sha${content}`, ...overrides };
  }
  send(event: CycleEvent, overrides: Partial<CycleContext> = {}) {
    const result = applyCycleEvent(this.cycle, event, this.context(overrides));
    this.cycle = result.cycle;
    this.order += 1;
    return result;
  }
  open(responses: AuthorResponse[] = [], names?: string[], authorModels = [AUTHOR]) {
    const reviewers = this.cycle?.rounds ? undefined : (names ?? ['a', 'b']).map((name) => reviewer(name));
    return this.send({ kind: 'open', authorModels, responses, ...(reviewers ? { reviewers } : {}) });
  }
  record(outcomes: Record<string, RecordedOutcome>) {
    return this.send({ kind: 'record', entries: Object.entries(outcomes).map(([name, outcome]) => ({ reviewer: name, outcome })) });
  }
  choose(...entries: ChoiceEntry[]) { return this.send({ kind: 'choose', choice: 'continue', entries }); }
  /** The error of an event, after a check that nothing changed. */
  rejected(event: CycleEvent, overrides: Partial<CycleContext> = {}): GovernanceError {
    const before = structuredClone(this.cycle);
    let error: unknown;
    try { applyCycleEvent(this.cycle, event, this.context(overrides)); } catch (caught) { error = caught; }
    expect(this.cycle).toEqual(before);
    expect(error).toBeInstanceOf(Error);
    expect(checkClarity((error as Error).message, { maxSentences: 2, maxWords: 25 })).toEqual({ ok: true });
    return error as GovernanceError;
  }
}

/** One cycle in each state that rounds and choices can reach. */
const states: Record<string, () => Drive> = {
  'not-started': () => new Drive(),
  'round open': () => { const d = new Drive(); d.open(); return d; },
  'in-review': () => { const d = new Drive(); d.open(); d.record({ a: approve, b: reject() }); return d; },
  'awaiting-choice': () => { const d = new Drive(); d.open(); d.record({ a: approve, b: 'unavailable' }); return d; },
  consensus: () => { const d = new Drive(); d.open(); d.record({ a: approve, b: approve }); return d; },
  escalated: () => { const d = new Drive(); d.open(); d.record({ a: approve, b: reject() }); d.send({ kind: 'stop' }); return d; },
};
const events: Record<string, (d: Drive) => CycleEvent> = {
  open: (d) => ({ kind: 'open', authorModels: [AUTHOR], responses: openFindings(d.cycle ?? ({ findings: {} } as ReviewCycleRecord)).map((id) => dispute(id)), ...(d.cycle?.rounds ? {} : { reviewers: [reviewer('a')] }) }),
  record: () => ({ kind: 'record', entries: [{ reviewer: 'a', outcome: approve }, { reviewer: 'b', outcome: approve }] }),
  'choose continue': () => ({ kind: 'choose', choice: 'continue', entries: [{ reviewer: 'b', action: 'keep' }] }),
  'choose decide': () => ({ kind: 'choose', choice: 'decide' }),
  stop: () => ({ kind: 'stop' }),
};
/** The next state, or the error code, of each pair of a state and an event. */
const table: Record<string, Record<string, string>> = {
  'not-started': { open: 'in-review', record: 'ReviewRoundConflict', 'choose continue': 'InvalidParams', 'choose decide': 'InvalidParams', stop: 'escalated' },
  'round open': { open: 'ReviewRoundConflict', record: 'consensus', 'choose continue': 'InvalidParams', 'choose decide': 'InvalidParams', stop: 'escalated' },
  'in-review': { open: 'in-review', record: 'ReviewRoundConflict', 'choose continue': 'InvalidParams', 'choose decide': 'InvalidParams', stop: 'escalated' },
  'awaiting-choice': { open: 'ReviewChoicePending', record: 'ReviewRoundConflict', 'choose continue': 'in-review', 'choose decide': 'escalated', stop: 'escalated' },
  consensus: { open: 'ReviewCycleClosed', record: 'ReviewRoundConflict', 'choose continue': 'InvalidParams', 'choose decide': 'InvalidParams', stop: 'escalated' },
  escalated: { open: 'ReviewCycleClosed', record: 'ReviewRoundConflict', 'choose continue': 'InvalidParams', 'choose decide': 'InvalidParams', stop: 'ReviewCycleClosed' },
};

describe('ReviewCycle: states and events', () => {
  for (const [state, row] of Object.entries(table)) {
    it.each(Object.entries(row))(`${state}: %s gives %s`, (name, expected) => {
      const drive = (states[state] as () => Drive)();
      const event = (events[name] as (d: Drive) => CycleEvent)(drive);
      if (/^[A-Z]/.test(expected)) expect(drive.rejected(event).code).toBe(expected);
      else expect(drive.send(event).cycle.state).toBe(expected);
    });
  }

  it('refuses every event on an approved phase and on a complete feature', () => {
    for (const make of Object.values(events)) {
      const spec = new Drive();
      expect(spec.rejected(make(spec), { closed: true })).toMatchObject({ code: 'PhaseNotApproved', message: 'design is already approved. Reload status and continue with the next phase.' });
      const code = new Drive('code');
      expect(code.rejected(make(code), { closed: true }).code).toBe('FeatureCompleted');
    }
  });
});

describe('ReviewCycle: rounds', () => {
  it('needs 1 to 4 independent reviewers in round 1, and names none later', () => {
    const drive = new Drive();
    const open = (reviewers?: KnownReviewer[]): CycleEvent => ({ kind: 'open', authorModels: [AUTHOR], responses: [], reviewers });
    for (const reviewers of [undefined, [], ['a', 'b', 'c', 'd', 'e'].map((name) => reviewer(name)), [reviewer('a', AUTHOR)]]) expect(drive.rejected(open(reviewers)).code).toBe('InvalidParams');
    expect(drive.open([], ['a', 'b', 'c', 'd']).cycle).toMatchObject({ state: 'in-review', rounds: 1, round_open: true, dispatched: ['a', 'b', 'c', 'd'], subject: '1:sha1', author_models: [AUTHOR] });
    drive.record({ a: approve, b: approve, c: approve, d: reject() });
    expect(drive.rejected({ ...open([reviewer('z')]), responses: [dispute('F1')] } as CycleEvent).code).toBe('InvalidParams');
  });

  it('needs exactly one entry for each dispatched reviewer', () => {
    const drive = (states['round open'] as () => Drive)();
    const entry = (name: string) => ({ reviewer: name, outcome: approve });
    for (const entries of [[entry('a')], [entry('a'), entry('b'), entry('c')], [entry('a'), entry('a')]]) expect(drive.rejected({ kind: 'record', entries }).code).toBe('InvalidParams');
  });

  it('gives cycle IDs to new findings and keeps the owner, the round, the order, and the content', () => {
    const drive = new Drive();
    drive.open();
    const result = drive.record({
      a: { result: 'reject', answers: [], findings: [{ kind: 'blocking', behavioral: true }, { kind: 'suggestion' }] },
      b: { result: 'approve', answers: [], findings: [{ kind: 'suggestion' }] },
    });
    expect(result.newFindings).toEqual({ a: ['F1', 'F2'], b: ['F3'] });
    expect(result.cycle.findings.F1).toEqual({ by: 'a', owner: 'a', kind: 'blocking', state: 'open', round: 1, since: 2, base: '1', behavioral: true });
    expect(result.cycle.findings.F3).toMatchObject({ by: 'b', state: 'noted' });
    expect(result.cycle).toMatchObject({ state: 'in-review', approvals: { b: '1:sha1' }, round_open: false });
    expect(result.cycle).not.toHaveProperty('dispatched');
  });

  it('dispatches every active reviewer after a new subject, and only the due ones with the same subject', () => {
    const same = (states['in-review'] as () => Drive)();
    expect(same.open([dispute('F1')]).cycle.dispatched).toEqual(['b']);
    expect(same.record({ b: answers(['F1', 'withdrawn']) }).cycle).toMatchObject({ state: 'consensus', rounds: 2, approvals: { a: '1:sha1', b: '1:sha1' } });

    const changed = (states['in-review'] as () => Drive)();
    changed.revision = 2;
    expect(changed.open([fixed('F1')]).cycle).toMatchObject({ dispatched: ['a', 'b'], subject: '2:sha2' });
    expect(changed.record({ a: approve, b: answers(['F1', 'resolved']) }).cycle.state).toBe('consensus');
  });

  it('needs a new response after a maintained answer, and counts the content of that round', () => {
    const drive = (states['in-review'] as () => Drive)();
    drive.revision = 2;
    drive.open([fixed('F1')]);
    drive.record({ a: approve, b: answers(['F1', 'maintained']) });
    expect(drive.cycle?.findings.F1).toMatchObject({ state: 'open', since: 4, base: '2' });
    expect(drive.cycle?.findings.F1).not.toHaveProperty('response');
    expect(drive.rejected({ kind: 'open', authorModels: [AUTHOR], responses: [] }).code).toBe('ReviewResponseMissing');
    expect(drive.rejected({ kind: 'open', authorModels: [AUTHOR], responses: [fixed('F1')] })).toMatchObject({ code: 'ReviewResponseMissing', details: { finding: 'F1' } });
  });

  it('makes a later round wait for a choice when an active reviewer has the model of an author', () => {
    const drive = (states['in-review'] as () => Drive)();
    const opened = drive.open([dispute('F1')], undefined, ['model-a']);
    expect(opened.cycle).toMatchObject({ dispatched: ['b'], excluded: ['a'], author_models: [AUTHOR, 'model-a'] });
    expect(drive.record({ b: answers(['F1', 'withdrawn']) }).cycle).toMatchObject({ state: 'awaiting-choice', unavailable: ['a'] });
    drive.choose({ reviewer: 'a', action: 'drop' });
    expect(drive.cycle?.state).toBe('consensus');
  });

  it('counts a round with no dispatch when every due reviewer lost its independence', () => {
    const drive = new Drive();
    drive.open([], ['a']);
    drive.record({ a: reject() });
    expect(drive.open([dispute('F1')], undefined, ['model-a']).cycle).toMatchObject({ state: 'awaiting-choice', rounds: 2, round_open: false, unavailable: ['a'] });
    expect(drive.cycle).not.toHaveProperty('dispatched');
  });
});

describe('ReviewCycle: round limit', () => {
  it('stores 20 verdicts with 4 reviewers that always reject, escalates, and refuses round 6', () => {
    const drive = new Drive();
    const names = ['a', 'b', 'c', 'd'];
    let verdicts = 0;
    for (let round = 1; round <= 5; round += 1) {
      const responses = drive.cycle ? openFindings(drive.cycle).map((id) => dispute(id)) : [];
      verdicts += drive.open(responses, names).cycle.dispatched?.length ?? 0;
      drive.record(Object.fromEntries(names.map((name, index) => [name, round === 1 ? reject() : answers([`F${index + 1}`, 'maintained'])])));
    }
    expect(verdicts).toBe(20);
    expect(drive.cycle).toMatchObject({ state: 'escalated', escalation: 'round-limit', rounds: 5 });
    expect(drive.rejected({ kind: 'open', authorModels: [AUTHOR], responses: openFindings(drive.cycle as ReviewCycleRecord).map((id) => dispute(id)) }).code).toBe('ReviewRoundLimitReached');
    drive.revision = 2;
    expect(drive.rejected({ kind: 'open', authorModels: [AUTHOR], responses: [] }).code).toBe('ReviewRoundLimitReached');
    expect(() => assertCanOpen(drive.cycle, drive.context())).toThrow(/all 5 rounds/);
  });

  it('replaces all 4 reviewers in each of rounds 1 to 4 and still ends after round 5', () => {
    const drive = new Drive();
    let names = ['a1', 'b1', 'c1', 'd1'];
    drive.open([], names);
    for (let round = 1; round <= 4; round += 1) {
      drive.record(Object.fromEntries(names.map((name) => [name, 'unavailable' as const])));
      const next = names.map((name) => `${name[0]}${round + 1}`);
      drive.choose(...names.map((name, index): ChoiceEntry => ({ reviewer: name, action: 'replace', replacement: reviewer(next[index] as string) })));
      names = next;
      expect(drive.open().cycle.dispatched).toEqual(names);
    }
    drive.record(Object.fromEntries(names.map((name) => [name, reject()])));
    expect(drive.cycle).toMatchObject({ state: 'escalated', rounds: 5 });
    expect(drive.cycle?.reviewers).toHaveLength(20);
  });
});

describe('ReviewCycle: responses', () => {
  const openWith = (drive: Drive, ...responses: AuthorResponse[]): GovernanceError => drive.rejected({ kind: 'open', authorModels: [AUTHOR], responses });

  it.each<[string, AuthorResponse[], RegExp]>([
    ['no response', [], /missing/],
    ['two responses', [dispute('F1'), dispute('F1')], /repeated/],
    ['an unknown finding', [dispute('F1'), dispute('F9')], /no such finding/],
    ['fixed on unchanged content', [fixed('F1')], /new revision/],
    ['a dispute with no reason', [{ finding: 'F1', response: 'disputed' }], /reason/],
    ['a dispute with 0 characters', [dispute('F1', '')], /reason/],
    ['a dispute with white space', [dispute('F1', '   ')], /reason/],
    ['a dispute with 1,001 characters', [dispute('F1', 'x'.repeat(1_001))], /reason/],
    ['listed for a blocking finding', [{ finding: 'F1', response: 'listed' }], /fixed or disputed/],
  ])('rejects %s', (_name, responses, rule) => {
    const error = openWith((states['in-review'] as () => Drive)(), ...responses);
    expect(error).toMatchObject({ code: 'ReviewResponseMissing', details: { finding: expect.stringMatching(/^F[19]$/), rule: expect.stringMatching(rule) } });
  });

  it('accepts a dispute with 1,000 characters', () => {
    const drive = (states['in-review'] as () => Drive)();
    expect(drive.open([dispute('F1', 'x'.repeat(1_000))]).cycle.findings.F1).toMatchObject({ response: 'disputed', state: 'open' });
  });

  it('needs changed content and its evidence for a fix of code, so an undo is not a fix', () => {
    const drive = new Drive('code');
    drive.open([], ['a']);
    drive.record({ a: { result: 'reject', answers: [], findings: [{ kind: 'important', behavioral: true }] } });
    expect(openWith(drive, fixed('F1')).details).toMatchObject({ rule: 'fixed needs changed content' });
    const run = (order: number, identity: string, argv = 'x') => ({ order, identity, argv_sha256: argv });
    const cycle = drive.cycle as ReviewCycleRecord;
    drive.revision = 2;
    expect(openWith(drive, fixed('F1')).details?.rule).toMatch(/failing and the passing/);
    cycle.fixes.F1 = { red: run(3, 'id1') };
    expect(openWith(drive, fixed('F1')).details?.rule).toMatch(/passing test run is missing/);
    cycle.fixes.F1 = { red: run(3, 'id1'), green: run(4, 'id2', 'other') };
    expect(openWith(drive, fixed('F1')).details?.rule).toMatch(/passing test run is missing/);
    cycle.fixes.F1 = { red: run(1, 'id1'), green: run(2, 'id2') };
    expect(openWith(drive, fixed('F1')).details?.rule).toMatch(/failing and the passing/);
    cycle.fixes.F1 = { red: run(3, 'id1'), green: run(4, 'id3') };
    expect(openWith(drive, fixed('F1')).details?.rule).toMatch(/other content/);
    cycle.fixes.F1 = { red: run(3, 'id1'), green: run(4, 'id3'), check: run(5, 'id2') };
    expect(openWith(drive, fixed('F1')).details?.rule).toMatch(/other content/);
    cycle.fixes.F1 = { red: run(3, 'id1'), green: run(6, 'id2'), check: run(5, 'id3') };
    expect(drive.open([fixed('F1')]).cycle).toMatchObject({ rounds: 2, dispatched: ['a'] });

    // After an incomplete round the same rules hold again, and the original content is still not a fix.
    drive.record({ a: 'unavailable' });
    drive.choose({ reviewer: 'a', action: 'keep' });
    drive.revision = 1;
    expect(openWith(drive, fixed('F1')).details).toMatchObject({ rule: 'fixed needs changed content' });
  });

  it('needs a check run for a fix of code with no behavior, and a citation for a dispute of code', () => {
    const drive = new Drive('code');
    drive.open([], ['a']);
    drive.record({ a: { result: 'reject', answers: [], findings: [{ kind: 'critical' }] } });
    for (const cites of [undefined, ' ', '../x.ts', '/abs.ts']) expect(openWith(drive, { ...dispute('F1'), cites }).details?.rule).toMatch(/cited path/);
    drive.revision = 2;
    expect(openWith(drive, fixed('F1')).details?.rule).toMatch(/check run is missing/);
    expect(drive.open([{ ...dispute('F1'), cites: 'src/a.ts' }]).cycle.rounds).toBe(2);
  });

  it('stores listed for a suggestion with no response, and applied only together with a fix', () => {
    const start = (): Drive => {
      const drive = new Drive();
      drive.open();
      drive.record({ a: { result: 'approve', answers: [], findings: [{ kind: 'suggestion' }, { kind: 'suggestion' }] }, b: reject() });
      return drive;
    };
    const applied: AuthorResponse = { finding: 'F1', response: 'applied' };
    expect(openWith(start(), dispute('F3'), applied).details?.rule).toMatch(/applied needs a fixed response/);
    const drive = start();
    drive.revision = 2;
    const { findings } = drive.open([fixed('F3'), applied]).cycle;
    expect([findings.F1?.response, findings.F2?.response, findings.F3?.response]).toEqual(['applied', 'listed', 'fixed']);
    // A suggestion never makes its reviewer due.
    const same = start();
    expect(dueReviewers(same.cycle as ReviewCycleRecord, '1:sha1')).toEqual(['b']);
  });
});

describe('ReviewCycle: choices', () => {
  /** Reviewers a, b, and c; a and b each own one open finding and are unavailable in round 2. */
  const twoUnavailable = (type: CycleContext['type'] = 'design'): Drive => {
    const drive = new Drive(type);
    const finding = (): RecordedOutcome => ({ result: 'reject', answers: [], findings: [{ kind: type === 'code' ? 'important' : 'blocking' }] });
    drive.open([], ['a', 'b', 'c']);
    drive.record({ a: finding(), b: finding(), c: approve });
    drive.open([{ ...dispute('F1'), cites: 'src/a.ts' }, { ...dispute('F2'), cites: 'src/a.ts' }]);
    drive.record({ a: 'unavailable', b: 'unavailable' });
    return drive;
  };
  const drop = (name: string, ...decisions: NonNullable<ChoiceEntry['decisions']>): ChoiceEntry => ({ reviewer: name, action: 'drop', decisions });
  const keep = (name: string): ChoiceEntry => ({ reviewer: name, action: 'keep' });
  const replace = (name: string, next: KnownReviewer): ChoiceEntry => ({ reviewer: name, action: 'replace', replacement: next });
  const event = (...entries: ChoiceEntry[]): CycleEvent => ({ kind: 'choose', choice: 'continue', entries });

  it.each<[string, ChoiceEntry[], string]>([
    ['a missing entry', [keep('a')], 'InvalidParams'],
    ['an entry for an available reviewer', [keep('a'), keep('b'), keep('c')], 'InvalidParams'],
    ['a drop with no decision for its finding', [drop('a'), keep('b')], 'InvalidParams'],
    ['a drop with a decision for a finding of another reviewer', [drop('a', { finding: 'F2', decision: 'overruled' }), keep('b')], 'InvalidParams'],
    ['a decision of a code review in a spec phase', [drop('a', { finding: 'F1', decision: 'must-fix' }), keep('b')], 'InvalidParams'],
    ['a keep with a decision', [{ ...keep('a'), decisions: [{ finding: 'F1', decision: 'overruled' }] }, keep('b')], 'InvalidParams'],
    ['a replacement with no reviewer', [{ reviewer: 'a', action: 'replace' }, keep('b')], 'InvalidParams'],
    ['a replacement with a used name', [replace('a', reviewer('c')), keep('b')], 'InvalidParams'],
    ['two replacements with one name', [replace('a', reviewer('d')), replace('b', reviewer('d'))], 'InvalidParams'],
    ['a replacement with the model of the author', [replace('a', reviewer('d', AUTHOR)), keep('b')], 'NoIndependentReviewer'],
  ])('rejects %s', (_name, entries, code) => {
    expect(twoUnavailable().rejected(event(...entries)).code).toBe(code);
  });

  it('replaces one reviewer and drops another in one choice', () => {
    const drive = twoUnavailable();
    const { cycle } = drive.choose(replace('a', reviewer('d')), drop('b', { finding: 'F2', decision: 'overruled' }));
    expect(cycle.state).toBe('in-review');
    expect(cycle.reviewers.map(({ name, status }) => [name, status])).toEqual([['a', 'replaced'], ['b', 'dropped'], ['c', 'active'], ['d', 'active']]);
    expect(cycle.findings).toMatchObject({ F1: { by: 'a', owner: 'd', state: 'open' }, F2: { state: 'overruled' } });
    expect(drive.open([dispute('F1')]).cycle).toMatchObject({ rounds: 3, dispatched: ['d'] });
  });

  it('gives consensus, in-review, or escalated after drops only', () => {
    const overrule = [drop('a', { finding: 'F1', decision: 'overruled' }), drop('b', { finding: 'F2', decision: 'overruled' })];
    expect(twoUnavailable().choose(...overrule).cycle.state).toBe('consensus');

    const must = twoUnavailable();
    must.choose(drop('a', { finding: 'F1', decision: 'must-change' }), overrule[1] as ChoiceEntry);
    expect(must.cycle).toMatchObject({ state: 'in-review', findings: { F1: { state: 'required', base: '1', since: 5 } } });
    expect(must.rejected({ kind: 'open', authorModels: [AUTHOR], responses: [dispute('F1')] }).details?.rule).toMatch(/must be fixed/);
    expect(must.rejected({ kind: 'open', authorModels: [AUTHOR], responses: [fixed('F1')] }).details?.rule).toMatch(/new revision/);
    must.revision = 2;
    expect(must.open([fixed('F1')]).cycle).toMatchObject({ dispatched: ['c'], findings: { F1: { state: 'fixed' } } });
    expect(requiredFixes(must.cycle as ReviewCycleRecord)).toEqual([]);
  });

  it('permits only drops after round 5, and keeps one or more reviewers', () => {
    const drive = new Drive();
    drive.open();
    for (let round = 1; round <= 4; round += 1) {
      drive.record({ a: 'unavailable', b: 'unavailable' });
      drive.choose(keep('a'), keep('b'));
      drive.open();
    }
    drive.record({ a: reject(), b: 'unavailable' });
    for (const entry of [keep('b'), replace('b', reviewer('d'))]) expect(drive.rejected(event(entry)).code).toBe('ReviewRoundLimitReached');
    expect(drive.choose(drop('b')).cycle).toMatchObject({ state: 'escalated', escalation: 'round-limit' });
    const sole = new Drive();
    sole.open([], ['a']);
    sole.record({ a: 'unavailable' });
    expect(sole.rejected(event(drop('a'))).code).toBe('InvalidParams');
  });

  it('needs a git tree for must-fix in a drop of a code review, and a reason for the closing decisions', () => {
    const drive = twoUnavailable('code');
    const noTree = { content: 'unavailable', subject: 'unavailable#1' };
    const second = drop('b', { finding: 'F2', decision: 'false-positive', reason: 'Checked.' });
    const mustFix = event(drop('a', { finding: 'F1', decision: 'must-fix' }), second);
    expect(drive.rejected(mustFix, noTree)).toMatchObject({ code: 'InvalidParams', message: expect.stringContaining('git tree') });
    for (const reason of [undefined, '', 'x'.repeat(1_001)]) expect(drive.rejected(event(drop('a', { finding: 'F1', decision: 'accept-risk', reason }), second)).code).toBe('InvalidParams');
    expect(applyCycleEvent(drive.cycle, mustFix, drive.context()).cycle).toMatchObject({ state: 'in-review', findings: { F1: { state: 'required', base: 'id1' } } });
    const accept = event(drop('a', { finding: 'F1', decision: 'accept-risk', reason: 'Small.' }), second);
    expect(applyCycleEvent(drive.cycle, accept, drive.context(noTree)).cycle.state).toBe('consensus');
  });
});

it('has clear messages', () => {
  const file = 'src/application/services/ReviewCycle.ts';
  const messages = extractMessagesFromSource(file, readFileSync(path.resolve(file), 'utf8'));
  expect(messages.filter(({ literal, message }) => literal && !checkClarity(message, { maxSentences: 2, maxWords: 25 }).ok)).toEqual([]);
});
