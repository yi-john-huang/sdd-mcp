import * as reviewLateRule from '../../../application/services/ReviewLateRule';
import { prepareEvent } from '../../../application/services/ReviewEventStore';

type Json = Record<string, any>;
const place = (character: string): string => character.repeat(64);

const facts = (overrides: Json = {}): Json => ({ scope: 'outside', evidence: 'not-reproduced', part_sha256: place('a'), ...overrides });
const finding = (overrides: Json = {}): Json => ({ own_id: 'A-1', kind: 'blocking', facts: facts(), ...overrides });
const late = (overrides: Json = {}): Json => finding({ facts: facts(overrides) });
const verdict = (line: number, overrides: Json = {}): Json => ({
  reviewer: `reviewer-${line}`, line, file: `review/rounds/design-c1-00${line}-verdicts.json`, mode: 'fix', result: 'reject', answers: [], confirms: [], findings: [], ...overrides,
});
const lines = [1, 2, 3, 4].map((line) => ({ line, reviewer: `reviewer-${line}` }));
const close = (verdicts: Json[], overrides: Json = {}): Json =>
  (reviewLateRule as any).classifyRound({ round: 2, firstNumber: 1, verdicts, followUps: [], active: lines, waiting: [], ...overrides });
const only = (entry: Json): Json => close([entry]).outcome.entries[0];

describe('classifyRound', () => {
  describe.each(['blocking', 'critical', 'important'])('the state of a new finding of the kind %s', (kind) => {
    it.each<[string, string, Json, Json]>([
      ['open in a full review', 'full', {}, { state: 'open' }],
      ['open in a changed part', 'fix', { scope: 'changed' }, { state: 'open' }],
      ['open in a changed part before each other rule', 'fix', { scope: 'changed', evidence: 'reproduced' }, { state: 'open' }],
      ['open when a changed part causes it', 'fix', { scope: 'caused-by', evidence: 'reproduced' }, { state: 'open', via: 'caused-by' }],
      ['open and late when it is reproduced', 'fix', { evidence: 'reproduced' }, { state: 'open', late: true }],
      ['a follow-up with no evidence', 'fix', {}, { state: 'follow-up', late: true, reason: 'not-reproduced' }],
      ['a follow-up with unusual events', 'fix', { evidence: 'unusual-events' }, { state: 'follow-up', late: true, reason: 'unusual-events' }],
    ])('is %s', (_name, mode, given, expected) => {
      const result = close([verdict(1, { mode, findings: [finding({ kind, facts: facts(given) })] })], { firstNumber: 5 });
      expect(result.outcome.entries[0].findings).toEqual([{ id: 'F5', own_id: 'A-1', position: 0, ...expected }]);
      expect(result.findings).toEqual({ F5: { by: 'reviewer-1', kind, ...expected } });
    });
  });

  it.each(['suggestion', 'minor'])('notes a finding of the kind %s in each mode', (kind) => {
    for (const mode of ['full', 'fix']) {
      const { outcome, findings } = close([verdict(1, { mode, result: 'approve', findings: [finding({ kind, behavioral: true })] })]);
      expect(outcome.entries[0].findings).toEqual([{ id: 'F1', own_id: 'A-1', position: 0, state: 'noted' }]);
      expect(findings.F1).toEqual({ by: 'reviewer-1', kind, state: 'noted', behavioral: true });
    }
  });

  it.each<[string, Json, 'approve' | 'reject', string[]]>([
    ['a confirms value', { confirms: ['F1'] }, 'reject', []],
    ['approve with a confirms value', { result: 'approve', confirms: ['F1'] }, 'reject', ['confirms']],
    ['a full review that is not complete', { mode: 'full', result: 'approve', complete: false }, 'reject', ['review not complete']],
    ['a full reject that is not complete', { mode: 'full', complete: false, findings: [finding()] }, 'reject', ['review not complete']],
    ['a full approve with both conditions', { mode: 'full', result: 'approve', complete: false, confirms: ['F1'] }, 'reject', ['review not complete', 'confirms']],
    ['a full approve', { mode: 'full', result: 'approve', complete: true }, 'approve', []],
    ['a fix approve with complete: false', { result: 'approve', complete: false }, 'approve', []],
    ['a fix reject with follow-ups only', { findings: [late(), late({ evidence: 'unusual-events' })] }, 'approve', ['reject, follow-ups only']],
    ['a fix reject with follow-ups and a maintained answer', { answers: [{ finding: 'F1', answer: 'maintained' }], findings: [late()] }, 'reject', []],
    ['a fix reject with one late finding that is reproduced', { findings: [late(), late({ evidence: 'reproduced' })] }, 'reject', []],
    ['a fix reject with a finding in a changed part', { findings: [late({ scope: 'changed' })] }, 'reject', []],
    ['a full reject', { mode: 'full', complete: true, findings: [finding()] }, 'reject', []],
  ])('counts %s', (_name, overrides, counted, marks) => {
    expect(only(verdict(1, overrides))).toMatchObject({ result: overrides.result ?? 'reject', counted, marks });
  });

  describe('a confirmation', () => {
    const followUps = [{ id: 'F1', line: 1 }, { id: 'F2', line: 1 }];
    const confirm = (overrides: Json = {}): Json => close([verdict(3, { confirms: ['F1'] }), verdict(2, { confirms: ['F2', 'F1'] })], { firstNumber: 3, followUps, ...overrides });

    it('gives the finding to the active reviewer of its line', () => {
      const active = [{ line: 1, reviewer: 'neon-4' }, ...lines.slice(1)];
      expect(confirm({ active }).outcome.confirmations).toEqual([
        { finding: 'F1', by: ['reviewer-2', 'reviewer-3'], owner: 'neon-4' }, { finding: 'F2', by: ['reviewer-2'], owner: 'neon-4' },
      ]);
    });

    it('gives the finding to the first confirming reviewer when its line has no active reviewer', () => {
      expect(confirm({ active: lines.slice(1) }).outcome.confirmations.map(({ owner }: Json) => owner)).toEqual(['reviewer-2', 'reviewer-2']);
    });
  });

  describe('a possible match', () => {
    const at = (line: number, part = 'a'): Json => finding({ kind: 'critical', facts: facts({ line, part_sha256: place(part) }) });
    const matches = (verdicts: Json[]): Json => Object.fromEntries(Object.entries<Json>(close(verdicts).findings).map(([id, { match }]) => [id, match]));

    it('needs the same section for a spec', () => {
      expect(matches([verdict(1, { findings: [late()] }), verdict(2, { findings: [late({ part_sha256: place('b') }), late()] })])).toEqual({ F1: ['F3'], F2: undefined, F3: ['F1'] });
    });

    it('needs the same path and at most 20 lines for code', () => {
      const pair = (first: Json, second: Json): Json => matches([verdict(1, { findings: [first] }), verdict(2, { findings: [second] })]);
      expect(pair(at(30), at(50))).toEqual({ F1: ['F2'], F2: ['F1'] });
      expect(pair(at(50), at(30))).toEqual({ F1: ['F2'], F2: ['F1'] });
      expect(pair(at(30), at(51))).toEqual({ F1: undefined, F2: undefined });
      expect(pair(at(30), at(30, 'b'))).toEqual({ F1: undefined, F2: undefined });
    });

    it('is for follow-ups of different lines only, and changes no state', () => {
      expect(matches([verdict(1, { findings: [late(), late()] })])).toEqual({ F1: undefined, F2: undefined });
      expect(matches([verdict(1, { findings: [late()] }), verdict(2, { findings: [late({ evidence: 'reproduced' })] })])).toEqual({ F1: undefined, F2: undefined });
      const { findings, outcome } = close([verdict(1, { findings: [late()] }), verdict(2, { findings: [late()] })]);
      expect(Object.values<Json>(findings).map(({ state }) => state)).toEqual(['follow-up', 'follow-up']);
      expect(outcome.entries.map(({ counted }: Json) => counted)).toEqual(['approve', 'approve']);
    });

    it('stores all 36 matches of four lines with 12 follow-ups each at one place', () => {
      const result = matches([1, 2, 3, 4].map((line) => verdict(line, { findings: Array.from({ length: 12 }, () => late()) })));
      expect(Object.keys(result)).toHaveLength(48);
      for (const match of Object.values<string[]>(result)) expect(match).toHaveLength(36);
      expect(result.F13).toEqual([...Array.from({ length: 12 }, (_, id) => `F${id + 1}`), ...Array.from({ length: 24 }, (_, id) => `F${id + 25}`)]);
    });
  });

  it('gives the same result for each order of the verdicts', () => {
    const verdicts = [
      verdict(1, { findings: [late(), finding({ own_id: 'A-2', kind: 'suggestion' })] }),
      verdict(2, { mode: 'full', complete: false, findings: [finding({ own_id: 'B-1' })], confirms: ['F1'] }),
      verdict(3, { findings: [late(), late({ evidence: 'reproduced' })] }),
      verdict(4, { result: 'approve', confirms: ['F1', 'F2'] }),
    ];
    const permutations = (items: Json[]): Json[][] => (items.length < 2 ? [items] : items.flatMap((item, index) => permutations(items.filter((_, other) => other !== index)).map((rest) => [item, ...rest])));
    const options = { firstNumber: 3, followUps: [{ id: 'F1', line: 1 }, { id: 'F2', line: 3 }] };
    const expected = close(verdicts, options);
    expect(expected.outcome.entries.map(({ reviewer, findings }: Json) => [reviewer, findings.map(({ id }: Json) => id)])).toEqual([
      ['reviewer-1', ['F3', 'F4']], ['reviewer-2', ['F5']], ['reviewer-3', ['F6', 'F7']], ['reviewer-4', []],
    ]);
    const all = permutations(verdicts);
    expect(all).toHaveLength(24);
    for (const order of all) expect(JSON.stringify(close(order, options))).toBe(JSON.stringify(expected));
  });

  it('returns the data of the outcome record', () => {
    const { outcome } = close([verdict(2, { findings: [late()] }), verdict(1, { findings: [late(), late({ scope: 'caused-by' })], confirms: ['F1'] })], { firstNumber: 2, followUps: [{ id: 'F1', line: 2 }], waiting: ['reviewer-3'] });
    const stored = prepareEvent({ type: 'design', cycle: 1, n: 9, at: '2026-01-01T00:00:00.000Z' }, 'outcome', outcome);
    expect(stored.data).toEqual(outcome);
    expect(outcome).toMatchObject({ round: 2, waiting: ['reviewer-3'], confirmations: [{ finding: 'F1', by: ['reviewer-1'], owner: 'reviewer-2' }], entries: [{ file: 'review/rounds/design-c1-001-verdicts.json' }, { reviewer: 'reviewer-2' }] });
  });
});
