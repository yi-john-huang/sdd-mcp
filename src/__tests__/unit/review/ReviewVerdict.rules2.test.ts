import { createHash } from 'node:crypto';
import * as reviewVerdict from '../../../application/services/ReviewVerdict';

const { parseRules2Verdict, parseAdvice } = reviewVerdict as any;
type Json = Record<string, any>;
const sha = 'a'.repeat(64);
const identity = 'b'.repeat(64);
const hash = (text: string): string => createHash('sha256').update(text).digest('hex');

const specContext = (overrides: Json = {}): Json => ({
  reviewer: 'astra-6-3', type: 'design', round: 2, subject: { revision: 3, artifact_sha256: sha }, openFindings: [], mode: 'fix', confirmable: ['F7'],
  locate: (location: string) => ({ 'line:4': 'D-1', 'line:14': 'D-2' } as Json)[location] ?? (['D-1', 'D-2', 'D-3'].includes(location) ? location : undefined),
  isChangedPart: (part: string) => part === 'D-2' || part === 'D-9', hasEarlierSection: (phase: string, section: string) => phase === 'requirements' && section === 'FR-1', ...overrides,
});
const codeContext = (overrides: Json = {}): Json => ({ ...specContext(), type: 'code', subject: { change_identity: identity }, isChangedPart: (part: string) => part === 'src/changed.ts', ...overrides });
const specFinding = (overrides: Json = {}): Json => ({ id: 'A-1', class: 'blocking', location: 'D-1', statement: 'No limit.', proposed_change: 'Add one.', ...overrides });
const codeFinding = (overrides: Json = {}): Json => ({ id: 'A-1', severity: 'important', path: 'src/a.ts', line: 4, trigger: 't', impact: 'i', evidence: 'e', fix: 'f', behavioral: false, ...overrides });
const specVerdict = (overrides: Json = {}): Json => ({ reviewer: 'astra-6-3', type: 'design', round: 2, subject: { revision: 3, artifact_sha256: sha }, result: 'approve', findings: [], answers: [], ...overrides });
const codeVerdict = (overrides: Json = {}): Json => ({ ...specVerdict(), type: 'code', subject: { change_identity: identity }, ...overrides });
const parse = (verdict: Json | string, context: Json): Json => parseRules2Verdict(typeof verdict === 'string' ? verdict : JSON.stringify(verdict), context);
const many = (count: number, make: (overrides: Json) => Json, overrides: Json): Json[] => Array.from({ length: count }, (_, id) => make({ id: `X-${id}`, ...overrides }));

const types = [
  { type: 'spec', context: specContext, verdict: specVerdict, finding: specFinding, blocking: { class: 'blocking' }, other: { class: 'suggestion' } },
  { type: 'code', context: codeContext, verdict: codeVerdict, finding: codeFinding, blocking: { severity: 'critical' }, other: { severity: 'minor' } },
];

describe.each(types)('parseRules2Verdict for a $type review', ({ context, verdict, finding, blocking, other }) => {
  const full = (overrides: Json = {}): Json => context({ mode: 'full', ...overrides });

  it.each([['full', 24_576, { complete: true }], ['fix', 8_192, {}]])('has the character limit of the mode %s', (mode, limit, fields) => {
    const base = JSON.stringify(verdict(fields));
    expect(parse(base + ' '.repeat(limit - base.length), context({ mode }))).toMatchObject({ ok: true });
    expect(parse(base + ' '.repeat(limit + 1 - base.length), context({ mode }))).toMatchObject({ ok: false, code: 'too-long' });
  });

  it.each([['full', 30, { complete: true }], ['fix', 12, {}]])('has the finding limits of the mode %s', (mode, limit, fields) => {
    const reject = (count: number): Json => parse(verdict({ ...fields, result: 'reject', findings: many(count, finding, blocking) }), context({ mode }));
    expect(reject(limit)).toMatchObject({ ok: true });
    expect(reject(limit + 1)).toMatchObject({ ok: false, code: 'too-many-findings' });
    expect(parse(verdict({ ...fields, findings: many(13, finding, other) }), context({ mode }))).toMatchObject({ ok: false, code: 'too-many-findings' });
  });

  it('needs complete in a full review and gives it no effect in a fix review', () => {
    expect(parse(verdict(), full())).toMatchObject({ ok: false, code: 'missing-complete' });
    expect(parse(verdict({ complete: 'yes' }), full())).toMatchObject({ ok: false, code: 'schema' });
    expect(parse(verdict({ complete: false }), full())).toMatchObject({ ok: true, verdict: { result: 'approve', complete: false } });
    expect(parse(verdict({ complete: false }), context())).toMatchObject({ ok: true, verdict: { result: 'approve' } });
    expect(parse(verdict(), context())).toMatchObject({ ok: true, verdict: { confirms: [] } });
  });

  it.each<[string, Json, string]>([
    ['an unknown key', { extra: 1 }, 'schema'],
    ['an unknown key in a finding', { result: 'reject', findings: [finding({ ...blocking, severity_reason: 1 })] }, 'schema'],
    ['a repeated finding ID', { result: 'reject', findings: [finding(blocking), finding(blocking)] }, 'schema'],
    ['a repeated confirms ID', { result: 'reject', confirms: ['F7', 'F7'] }, 'schema'],
    ['201 confirms IDs', { result: 'reject', confirms: Array.from({ length: 201 }, (_, id) => `F${id + 1}`) }, 'schema'],
    ['an unknown confirms ID', { result: 'reject', confirms: ['F8'] }, 'unknown-follow-up'],
    ['another round', { round: 1 }, 'other-subject'],
    ['an answer that is not expected', { answers: [{ finding: 'F1', answer: 'resolved' }] }, 'answers'],
    ['approve with a blocking finding', { findings: [finding(blocking)] }, 'result-disagrees'],
    ['reject with nothing', { result: 'reject', findings: [finding(other)] }, 'result-disagrees'],
  ])('rejects %s', (_name, overrides, code) => {
    expect(parse(verdict(overrides), context())).toMatchObject({ ok: false, code });
  });

  it('accepts confirms with reject and with approve', () => {
    for (const result of ['reject', 'approve']) expect(parse(verdict({ result, confirms: ['F7'] }), context())).toMatchObject({ ok: true, verdict: { result, confirms: ['F7'] } });
  });

  it('accepts each JSON value in a lenient key and takes no evidence from it', () => {
    for (const value of [5, 'text', null, [1], { a: 1 }, true]) {
      const keys = { caused_by: value, unusual_events: value === 5 ? 'one' : value, late_reason: value };
      const outcome = parse(verdict({ result: 'reject', findings: [finding({ ...blocking, ...keys, ...(finding === specFinding ? { scenario: value, conflicts_with: value } : {}) })] }), context());
      expect(outcome).toMatchObject({ ok: true, verdict: { facts: [{ scope: 'outside', evidence: 'not-reproduced' }] } });
    }
  });

  it('reports the first problem in the order of the contract', () => {
    const bad = { reviewer: 'neon-4', result: 'reject', confirms: ['F8'], findings: many(13, finding, blocking) };
    expect(parse(verdict(bad), context())).toMatchObject({ code: 'other-subject' });
    expect(parse(verdict({ ...bad, reviewer: 'astra-6-3' }), context({ openFindings: ['F1'] }))).toMatchObject({ code: 'answers' });
    expect(parse(verdict({ ...bad, reviewer: 'astra-6-3' }), context())).toMatchObject({ code: 'unknown-follow-up' });
    expect(parse(verdict({ ...bad, reviewer: 'astra-6-3', result: 'approve', confirms: [] }), context())).toMatchObject({ code: 'result-disagrees' });
  });
});

const facts = (finding: Json, context: Json): Json => {
  const outcome = parse({ ...(context.type === 'code' ? codeVerdict() : specVerdict()), result: 'reject', findings: [finding] }, context);
  expect(outcome).toMatchObject({ ok: true });
  return outcome.verdict.facts[0];
};

describe('the facts of a spec finding', () => {
  const scenario = { start: 'A cart.', action: 'Pay.', wrong_result: 'Two orders.' };
  it.each<[string, Json, Json]>([
    ['a changed section', { location: 'D-2' }, { scope: 'changed', evidence: 'not-reproduced' }],
    ['a line of a changed section', { location: 'line:14' }, { scope: 'changed', evidence: 'not-reproduced', part_sha256: hash('D-2') }],
    ['caused_by with a changed section', { caused_by: 'D-2' }, { scope: 'caused-by', evidence: 'not-reproduced', part_sha256: hash('D-1') }],
    ['caused_by with a line', { caused_by: 'line:14' }, { scope: 'caused-by' }],
    ['caused_by with a removed section', { caused_by: 'D-9' }, { scope: 'caused-by' }],
    ['caused_by with an unchanged section', { caused_by: 'D-3' }, { scope: 'outside' }],
    ['a scenario and no unusual event', { scenario, unusual_events: 0 }, { scope: 'outside', evidence: 'reproduced' }],
    ['a scenario of 500 characters and one unusual event', { scenario: { ...scenario, start: 'x'.repeat(500) }, unusual_events: 1 }, { evidence: 'reproduced' }],
    ['a scenario of 501 characters', { scenario: { ...scenario, start: 'x'.repeat(501) }, unusual_events: 0 }, { evidence: 'not-reproduced' }],
    ['a blank text in the scenario', { scenario: { ...scenario, action: ' ' }, unusual_events: 0 }, { evidence: 'not-reproduced' }],
    ['a scenario and two unusual events', { scenario, unusual_events: 2 }, { evidence: 'unusual-events' }],
    ['a scenario with no count', { scenario }, { evidence: 'unusual-events' }],
    ['a count of 0.5', { scenario, unusual_events: 0.5 }, { evidence: 'unusual-events' }],
    ['a conflict with another section', { conflicts_with: 'D-3', unusual_events: 1 }, { evidence: 'reproduced' }],
    ['a conflict with its own section', { conflicts_with: 'D-1', unusual_events: 0 }, { evidence: 'not-reproduced' }],
    ['a conflict with a line', { conflicts_with: 'line:14', unusual_events: 0 }, { evidence: 'not-reproduced' }],
    ['a conflict with an earlier artifact', { conflicts_with: 'requirements:FR-1', unusual_events: 0 }, { evidence: 'reproduced' }],
    ['a conflict with an unknown earlier section', { conflicts_with: 'requirements:FR-2', unusual_events: 0 }, { evidence: 'not-reproduced' }],
    ['a valid conflict and an invalid scenario', { conflicts_with: 'D-3', scenario: 5, unusual_events: 0 }, { evidence: 'reproduced' }],
  ])('has %s', (_name, overrides, expected) => {
    expect(facts(specFinding(overrides), specContext())).toMatchObject(expected);
  });

  it('rejects a location that is not in the subject', () => {
    expect(parse(specVerdict({ result: 'reject', findings: [specFinding({ location: 'D-7' })] }), specContext())).toMatchObject({ code: 'unknown-location' });
  });
});

describe('the facts of a code finding', () => {
  it.each<[string, Json, Json]>([
    ['a changed path', { path: 'src/changed.ts' }, { scope: 'changed', line: 4, part_sha256: hash('src/changed.ts') }],
    ['caused_by with a changed path', { caused_by: 'src/changed.ts' }, { scope: 'caused-by', line: 4, part_sha256: hash('src/a.ts') }],
    ['a reproduction and one unusual event', { reproduction: 'npm test', unusual_events: 1 }, { scope: 'outside', evidence: 'reproduced' }],
    ['a reproduction and two unusual events', { reproduction: 'npm test', unusual_events: 2 }, { evidence: 'unusual-events' }],
    ['a blank reproduction', { reproduction: ' ', unusual_events: 0 }, { evidence: 'not-reproduced' }],
    ['a reproduction that is unconfirmed', { reproduction: 'npm test', unusual_events: 0, unconfirmed: true }, { evidence: 'not-reproduced' }],
    ['a reproduction with an invalid unconfirmed', { reproduction: 'npm test', unusual_events: 0, unconfirmed: 'no' }, { evidence: 'reproduced' }],
  ])('has %s', (_name, overrides, expected) => {
    expect(facts(codeFinding(overrides), codeContext())).toMatchObject(expected);
  });

  it.each<[string, Json, string]>([
    ['no reproduction', { behavioral: true }, 'missing-reproduction'],
    ['a number as reproduction', { behavioral: true, reproduction: 5 }, 'schema'],
    ['a text as unconfirmed', { behavioral: true, unconfirmed: 'yes' }, 'schema'],
  ])('accepts a late behavioral finding with %s, and rejects it in a changed path and in a full review', (_name, overrides, code) => {
    expect(facts(codeFinding(overrides), codeContext())).toMatchObject({ scope: 'outside', evidence: 'not-reproduced' });
    const reject = (extra: Json, context: Json): Json => parse(codeVerdict({ result: 'reject', complete: true, findings: [codeFinding({ ...overrides, ...extra })] }), context);
    expect(reject({ path: 'src/changed.ts' }, codeContext())).toMatchObject({ ok: false, code });
    expect(reject({ caused_by: 'src/changed.ts' }, codeContext())).toMatchObject({ ok: false, code });
    expect(reject({}, codeContext({ mode: 'full' }))).toMatchObject({ ok: false, code });
    expect(reject({ severity: 'minor' }, codeContext())).toMatchObject({ ok: false });
  });

  it('rejects a path outside the project', () => {
    expect(parse(codeVerdict({ result: 'reject', findings: [codeFinding({ path: '../x.ts' })] }), codeContext())).toMatchObject({ code: 'unknown-location' });
  });
});

describe('a deeply nested evidence value', () => {
  const nested = (depth: number): string => `${'['.repeat(depth)}${']'.repeat(depth)}`;
  const message = (value: string): string => JSON.stringify(specVerdict({ result: 'reject', complete: true, findings: [specFinding({ caused_by: 'VALUE' })] })).replace('"VALUE"', value);

  it('is a malformed verdict above the limit, so that the record of the round cannot fail', () => {
    // The value is at depth 4: the verdict, its findings, the finding, and the value.
    expect(parse(message(nested(497)), specContext({ mode: 'full' }))).toMatchObject({ ok: true });
    for (const depth of [498, 4_000, 12_000]) expect(parse(message(nested(depth)), specContext({ mode: 'full' }))).toMatchObject({ ok: false, code: 'schema', detail: expect.stringContaining('500 levels') });
    expect(parse(message(`${'{"a":'.repeat(3_000)}1${'}'.repeat(3_000)}`), specContext({ mode: 'full' }))).toMatchObject({ ok: false, code: 'schema' });
  });
});

describe('the answer of the third model', () => {
  it('fits 600 positions with a reason of 150 characters in a rules-2 cycle only', () => {
    const open = Array.from({ length: 600 }, (_, id) => `F${id + 1}`);
    const message = JSON.stringify({ positions: open.map((finding) => ({ finding, position: 'agree-with-reviewer', reason: 'x'.repeat(150) })) });
    expect(parseAdvice(message, open, 131_072)).toMatchObject({ ok: true });
    expect(parseAdvice(message, open)).toMatchObject({ ok: false });
    expect((reviewVerdict as any).MAX_RULES2_ADVICE_CHARACTERS).toBe(131_072);
  });
});
