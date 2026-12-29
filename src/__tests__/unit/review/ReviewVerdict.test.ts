import { isBlockingFinding, parseVerdict, type VerdictContext, type VerdictOutcome } from '../../../application/services/ReviewVerdict';

const sha = 'a'.repeat(64);
const identity = 'b'.repeat(64);
/** Lines 1 to 9 are FR-1, which did not change, and lines 10 to 19 are FR-2, which changed. */
const locate = (location: string): string | undefined => {
  const line = /^line:(\d+)$/.exec(location);
  if (!line) return ['FR-1', 'FR-2'].includes(location) ? location : undefined;
  const number = Number(line[1]);
  return number >= 1 && number <= 9 ? 'FR-1' : number >= 10 && number <= 19 ? 'FR-2' : undefined;
};
const specContext = (overrides: Partial<VerdictContext> = {}): VerdictContext => ({
  reviewer: 'astra-6-3', type: 'design', round: 1, subject: { revision: 3, artifact_sha256: sha }, openFindings: [], hasEarlierVerdict: false,
  locate, isProvenChange: (part) => part === 'FR-2', ...overrides,
});
const codeContext = (overrides: Partial<VerdictContext> = {}): VerdictContext => ({
  ...specContext(), type: 'code', subject: { change_identity: identity }, isProvenChange: (part) => part === 'src/changed.ts', ...overrides,
});

const specFinding = (overrides: Record<string, unknown> = {}) => ({ id: 'A-1', class: 'blocking', location: 'FR-1', statement: 'No limit.', proposed_change: 'Add one.', ...overrides });
const codeFinding = (overrides: Record<string, unknown> = {}) => ({
  id: 'C-1', severity: 'important', path: 'src/a.ts', line: 4, trigger: 't', impact: 'i', evidence: 'e', fix: 'f', behavioral: false, ...overrides,
});
const specVerdict = (overrides: Record<string, unknown> = {}) => ({
  reviewer: 'astra-6-3', type: 'design', round: 1, subject: { revision: 3, artifact_sha256: sha }, result: 'approve', findings: [], answers: [], ...overrides,
});
const codeVerdict = (overrides: Record<string, unknown> = {}) => ({ ...specVerdict(), type: 'code', subject: { change_identity: identity }, ...overrides });

const parse = (verdict: unknown, context: VerdictContext): VerdictOutcome => parseVerdict(typeof verdict === 'string' ? verdict : JSON.stringify(verdict), context);
const many = (count: number, make: (overrides: Record<string, unknown>) => unknown, overrides: Record<string, unknown> = {}) =>
  Array.from({ length: count }, (_, index) => make({ id: `X-${index}`, ...overrides }));

/** Both review types, so that each rule runs for each of them. */
const types = [
  { type: 'spec', context: specContext, verdict: specVerdict, finding: specFinding, blocking: { class: 'blocking' }, other: { class: 'suggestion' } },
  { type: 'code', context: codeContext, verdict: codeVerdict, finding: codeFinding, blocking: { severity: 'critical' }, other: { severity: 'minor' } },
];

describe.each(types)('parseVerdict for a $type review', ({ context, verdict, finding, blocking, other }) => {
  it('accepts approve and reject, and keeps the object as it was sent', () => {
    const approve = verdict({ findings: [finding(other)] });
    expect(parse(approve, context())).toEqual({ ok: true, verdict: { result: 'approve', findings: approve.findings, answers: [], raw: approve } });
    expect(parse(`\n  ${JSON.stringify(verdict({ result: 'reject', findings: [finding(blocking)] }))}\n`, context())).toMatchObject({ ok: true, verdict: { result: 'reject' } });
    expect([isBlockingFinding(finding(blocking) as never), isBlockingFinding(finding(other) as never)]).toEqual([true, false]);
  });

  it('accepts 8,192 characters and rejects 8,193', () => {
    const base = JSON.stringify(verdict());
    expect(parse(base + ' '.repeat(8_192 - base.length), context())).toMatchObject({ ok: true });
    expect(parse(base + ' '.repeat(8_193 - base.length), context())).toMatchObject({ ok: false, code: 'too-long' });
  });

  it.each<[string, unknown]>([
    ['text around the object', `Here it is: ${JSON.stringify(verdict())}`],
    ['a Markdown fence', `\`\`\`json\n${JSON.stringify(verdict())}\n\`\`\``],
    ['two objects', `${JSON.stringify(verdict())}${JSON.stringify(verdict())}`],
    ['an array', [verdict()]],
    ['no text', ''],
  ])('rejects %s', (_name, message) => {
    expect(parse(message, context())).toMatchObject({ ok: false, code: 'not-one-json-object' });
  });

  it.each<[string, Record<string, unknown>]>([
    ['an unknown key', { extra: 1 }],
    ['an unknown key in a finding', { result: 'reject', findings: [finding({ ...blocking, extra: 1 })] }],
    ['a missing key', { answers: undefined }],
    ['a wrong type', { round: '1' }],
    ['an unknown result', { result: 'maybe' }],
    ['a reviewer name with an upper-case letter', { reviewer: 'Astra' }],
    ['a blank field', { result: 'reject', findings: [finding({ ...blocking, id: ' ' })] }],
    ['a repeated finding ID', { result: 'reject', findings: [finding(blocking), finding(other)] }],
    ['a late reason of 501 characters', { result: 'reject', findings: [finding({ ...blocking, late_reason: 'x'.repeat(501) })] }],
  ])('rejects %s', (_name, overrides) => {
    expect(parse(verdict(overrides), context())).toMatchObject({ ok: false, code: 'schema' });
  });

  it.each<[string, Record<string, unknown>]>([
    ['reviewer', { reviewer: 'neon-4' }],
    ['round', { round: 2 }],
    ['type', { type: 'tasks' }],
  ])('rejects another %s than the one of the open round', (key, overrides) => {
    const outcome = parse(verdict(overrides), context());
    // A code verdict with a spec type has the same keys, so the binding check finds it.
    expect(outcome).toMatchObject({ ok: false, code: 'other-subject', detail: expect.stringContaining(key) });
  });

  it('needs one answer for each open finding of the reviewer, and no other answer', () => {
    const withOpen = context({ openFindings: ['F1', 'F2'], hasEarlierVerdict: true });
    const answers = (...entries: Array<[string, string]>) => verdict({ answers: entries.map(([id, answer]) => ({ finding: id, answer })) });
    expect(parse(answers(['F1', 'resolved'], ['F2', 'withdrawn']), withOpen)).toMatchObject({ ok: true });
    for (const wrong of [answers(['F1', 'resolved']), answers(['F1', 'resolved'], ['F2', 'resolved'], ['F3', 'resolved']), answers(['F1', 'resolved'], ['F2', 'resolved'], ['F2', 'resolved'])]) {
      expect(parse(wrong, withOpen)).toMatchObject({ ok: false, code: 'answers' });
    }
    expect(parse(answers(['F1', 'resolved']), context())).toMatchObject({ ok: false, code: 'answers' });
  });

  it('needs a result that agrees with the findings and the answers', () => {
    const withOpen = context({ openFindings: ['F1'], hasEarlierVerdict: true });
    const maintained = { answers: [{ finding: 'F1', answer: 'maintained' }] };
    expect(parse(verdict({ findings: [finding(blocking)] }), context())).toMatchObject({ ok: false, code: 'result-disagrees' });
    expect(parse(verdict(maintained), withOpen)).toMatchObject({ ok: false, code: 'result-disagrees' });
    expect(parse(verdict({ ...maintained, result: 'reject' }), withOpen)).toMatchObject({ ok: true });
    expect(parse(verdict({ result: 'reject', findings: [finding(other)] }), context())).toMatchObject({ ok: false, code: 'result-disagrees' });
    expect(parse(verdict({ result: 'reject' }), context())).toMatchObject({ ok: false, code: 'result-disagrees' });
  });

  it('accepts 12 blocking and 12 other findings and rejects one more of each', () => {
    const tiny = (count: number, kind: Record<string, unknown>, prefix: string) => Array.from({ length: count }, (_, index) => finding({ ...kind, id: `${prefix}${index}` }));
    expect(parse(verdict({ result: 'reject', findings: [...tiny(12, blocking, 'b'), ...tiny(12, other, 'o')] }), context())).toMatchObject({ ok: true });
    expect(parse(verdict({ result: 'reject', findings: tiny(13, blocking, 'b') }), context())).toMatchObject({ ok: false, code: 'too-many-findings' });
    expect(parse(verdict({ findings: tiny(13, other, 'o') }), context())).toMatchObject({ ok: false, code: 'too-many-findings' });
  });
});

describe('parseVerdict: subject', () => {
  it('rejects a stale subject of each type', () => {
    expect(parse(specVerdict({ subject: { revision: 2, artifact_sha256: sha } }), specContext())).toMatchObject({ ok: false, code: 'other-subject' });
    expect(parse(specVerdict({ subject: { revision: 3, artifact_sha256: 'c'.repeat(64) } }), specContext())).toMatchObject({ ok: false, code: 'other-subject' });
    expect(parse(codeVerdict({ subject: { change_identity: 'c'.repeat(64) } }), codeContext())).toMatchObject({ ok: false, code: 'other-subject' });
    expect(parse(codeVerdict({ subject: { revision: 3, artifact_sha256: sha } }), codeContext())).toMatchObject({ ok: false, code: 'schema' });
  });
});

describe('parseVerdict: code findings', () => {
  const reject = (overrides: Record<string, unknown>, context = codeContext()) => parse(codeVerdict({ result: 'reject', findings: [codeFinding(overrides)] }), context);

  it('needs a reproduction or the unconfirmed mark for a behavioral finding', () => {
    expect(reject({ behavioral: true })).toMatchObject({ ok: false, code: 'missing-reproduction' });
    expect(reject({ behavioral: true, reproduction: '  ' })).toMatchObject({ ok: false, code: 'missing-reproduction' });
    expect(reject({ behavioral: true, unconfirmed: false })).toMatchObject({ ok: false, code: 'missing-reproduction' });
    expect(reject({ behavioral: true, reproduction: 'npx jest a.test.ts' })).toMatchObject({ ok: true });
    expect(reject({ behavioral: true, unconfirmed: true })).toMatchObject({ ok: true });
  });

  it.each(['/etc/passwd', '../x.ts', 'src/../../x.ts', 'C:\\x.ts', 'src/a\u0000.ts', '\\\\host\\x', ' src/a.ts'])('rejects the path %j', (path) => {
    expect(reject({ path })).toMatchObject({ ok: false, code: 'unknown-location' });
  });

  it('needs a late reason for a new blocking finding in a path that did not change', () => {
    const later = codeContext({ hasEarlierVerdict: true });
    expect(reject({ path: 'src/changed.ts' }, later)).toMatchObject({ ok: true });
    expect(reject({}, later)).toMatchObject({ ok: false, code: 'missing-late-reason' });
    expect(reject({ late_reason: 'Found with a new test.' }, later)).toMatchObject({ ok: true });
    expect(parse(codeVerdict({ findings: [codeFinding({ severity: 'minor' })] }), later)).toMatchObject({ ok: true });
  });
});

describe('parseVerdict: spec findings', () => {
  const reject = (overrides: Record<string, unknown>, context = specContext()) => parse(specVerdict({ result: 'reject', findings: [specFinding(overrides)] }), context);

  it('needs a location in the subject', () => {
    for (const location of ['FR-1', 'line:1', 'line:19']) expect(reject({ location })).toMatchObject({ ok: true });
    for (const location of ['FR-9', 'line:0', 'line:20', 'line:x']) expect(reject({ location })).toMatchObject({ ok: false, code: 'unknown-location' });
  });

  it('needs a late reason outside a proven change, only after the first valid verdict', () => {
    const later = specContext({ hasEarlierVerdict: true });
    const nothingProven = specContext({ hasEarlierVerdict: true, isProvenChange: () => false });
    for (const location of ['FR-2', 'line:10']) {
      expect(reject({ location }, later)).toMatchObject({ ok: true });
      expect(reject({ location }, nothingProven)).toMatchObject({ ok: false, code: 'missing-late-reason' });
      expect(reject({ location, late_reason: 'Seen late.' }, nothingProven)).toMatchObject({ ok: true });
    }
    for (const location of ['FR-1', 'line:9']) {
      expect(reject({ location }, later)).toMatchObject({ ok: false, code: 'missing-late-reason' });
      expect(reject({ location }, specContext())).toMatchObject({ ok: true });
    }
  });
});

describe('parseVerdict: problems', () => {
  it('reports the first problem in the order of the contract, with a detail of at most 300 characters', () => {
    const wrongEverywhere = codeVerdict({ round: 7, findings: many(13, codeFinding, { path: '/abs', behavioral: true }) });
    expect(parse(wrongEverywhere, codeContext({ openFindings: ['F1'] }))).toMatchObject({ code: 'other-subject' });
    expect(parse({ ...wrongEverywhere, round: 1 }, codeContext({ openFindings: ['F1'] }))).toMatchObject({ code: 'answers' });
    expect(parse({ ...wrongEverywhere, round: 1 }, codeContext())).toMatchObject({ code: 'missing-reproduction' });
    const long = parse(specVerdict({ result: 'reject', findings: [specFinding({ id: 'x'.repeat(2_000), location: 'FR-9' })] }), specContext());
    expect(long).toMatchObject({ ok: false, code: 'unknown-location' });
    expect((long as { detail: string }).detail.length).toBeLessThanOrEqual(300);
    expect(long).not.toHaveProperty('verdict');
  });
});
