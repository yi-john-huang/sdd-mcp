import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeLegacy, type LegacyKey } from './legacy-project';
import { packedRuntime, RuntimeSession, type PackedRuntime, type ToolResult } from './packed-runtime';

/** Spec review rounds through the packed runtime over stdio. Each reviewer is a stub: the test sends its verdict text. */

const AUTHORS = [{ model: 'claude-opus-5-6', source: 'session' }];
const astra = { name: 'astra-6-3', provider: 'codex', model: 'gpt-6.3-astra' };
const neon = { name: 'neon-4', provider: 'antigravity', model: 'gemini-4-neon' };
const description = [
  'The goal is to let a shopper complete checkout for developers and users.',
  'This feature provides an order transaction and supports a latency measurement.',
  'Success criteria measure that 100% of valid carts create exactly one persisted order.',
].join(' ');
const requirement = (number: number, text = 'A persisted order is returned.'): string => [
  `### FR-${number}: Checkout ${number}`, '**Objective:** Complete checkout', '**EARS Specification:** WHEN a cart is valid, THE system SHALL create an order.', `**Acceptance Criteria:** 1. ${text}`,
].join('\n');
const requirements = ['# Requirements', requirement(1), requirement(2)].join('\n');
type Json = Record<string, any>;

let runtime: PackedRuntime;
let root: string;
let session: RuntimeSession;
let count = 0;

/** One feature of the shared project, driven through the tools. */
class Feature {
  readonly name: string;
  revision = 0;
  sha: string | null = null;
  constructor(readonly phase = 'requirements', name?: string) {
    count += 1;
    this.name = name ?? `feature-${count}`;
  }
  get folder(): string { return path.join(root, '.spec', 'specs', this.name); }
  bytes(): string { return readFileSync(path.join(this.folder, 'spec.json'), 'utf8'); }
  spec(): Json { return JSON.parse(this.bytes()); }
  cycle(): Json { return this.spec().review_gates.cycles[this.phase].at(-1); }
  files(): string[] { const rounds = path.join(this.folder, 'review', 'rounds'); return existsSync(rounds) ? readdirSync(rounds).sort() : []; }
  event(kind: string, position = -1): Json {
    const { file } = this.cycle().events.filter((entry: Json) => entry.kind === kind).at(position);
    return JSON.parse(readFileSync(path.join(this.folder, file), 'utf8'));
  }
  async submit(content = requirements): Promise<this> {
    const result: Json = await session.call(`sdd-${this.phase}`, { featureName: this.name, content, expectedRevision: this.revision, expectedArtifactSha256: this.sha });
    expect(result.validation).toMatchObject({ status: 'passed' });
    this.revision = result.revision;
    this.sha = result.artifact.sha256;
    return this;
  }
  round(action: string, fields: Json = {}): Promise<ToolResult> {
    return session.call('sdd-review-round', { featureName: this.name, type: this.phase, action, expectedGateRevision: this.spec().review_gates?.revision ?? 0, ...fields });
  }
  open(fields: Json = {}): Promise<Json> { return this.round('open', { authors: AUTHORS, ...(this.spec().review_gates?.cycles[this.phase] ? {} : { reviewers: [astra, neon] }), ...fields }); }
  verdict(reviewer: string, overrides: Json = {}): string {
    return JSON.stringify({
      reviewer, type: this.phase, round: this.cycle().rounds, subject: { revision: this.revision, artifact_sha256: this.sha }, result: 'approve', complete: true, findings: [], answers: [], ...overrides,
    });
  }
  record(verdicts: Json): Promise<Json> {
    return this.round('record', { verdicts: Object.entries(verdicts).map(([reviewer, verdict]) => ({ reviewer, ...(typeof verdict === 'string' ? { verdict } : { reason: 'run-failed', ...verdict }) })) });
  }
  /** The result of a call that must not change `spec.json`. */
  async unchanged(run: () => Promise<Json>): Promise<Json> {
    const before = this.bytes();
    const result = await run();
    expect(this.bytes()).toBe(before);
    return result;
  }
}
async function start(content = requirements): Promise<Feature> {
  const feature = new Feature();
  expect(await session.call('sdd-init', { featureName: feature.name, description, language: 'en' })).toMatchObject({ status: 'initialized' });
  return feature.submit(content);
}
/** A feature whose review cycle started with version 7.2.1, so it keeps the rules of that version. */
function legacy(key: LegacyKey): Feature {
  const feature = new Feature('requirements', writeLegacy(root, key));
  const { revision, artifact_sha256: sha } = feature.spec().approvals.requirements;
  return Object.assign(feature, { revision, sha });
}
/** No verdict of a cycle of version 7.2.1 has this key. */
const old = { complete: undefined };
const blocking = (id = 'A-1', overrides: Json = {}): Json => ({ id, class: 'blocking', location: 'FR-1', statement: 'The limit is missing.', proposed_change: 'State the limit.', ...overrides });

const openSession = (): RuntimeSession => new RuntimeSession({ entrypoint: runtime.entrypoint, cwd: root, projectRoot: root });

beforeAll(async () => {
  runtime = await packedRuntime();
  root = mkdtempSync(path.join(os.tmpdir(), 'sdd-rounds-e2e-'));
  session = openSession();
}, 120_000);
afterAll(async () => {
  await session?.close();
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('spec review rounds: open and record', () => {
  it('E2E-1: reaches consensus in round 1 and stores the round record', async () => {
    const feature = await start();
    const opened = await feature.open();
    expect(opened).toMatchObject({ state: 'in-review', round: 1, limit: 5, handoffs: [{ reviewer: 'astra-6-3' }, { reviewer: 'neon-4' }] });
    const sent = { 'astra-6-3': feature.verdict('astra-6-3'), 'neon-4': feature.verdict('neon-4') };
    expect(await feature.record(sent)).toMatchObject({ state: 'consensus', openFindings: 0, verdicts: [{ status: 'approve' }, { status: 'approve' }] });

    expect(feature.files()).toEqual(['requirements-c1-001-input.json', 'requirements-c1-002-verdicts.json', 'requirements-c1-003-outcome.json']);
    expect(readdirSync(path.join(feature.folder, 'review'))).toEqual(['rounds']);
    expect(feature.event('input')).toMatchObject({
      cycle: 1, at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/),
      data: { round: 1, subject: `1:${feature.sha}`, authors: [{ normalized: 'claude-opus-5-6' }], reviewers: [astra, neon] },
    });
    expect(feature.event('verdicts').data.entries.map(({ verdict }: Json) => JSON.stringify(verdict))).toEqual(Object.values(sent));
    expect(await feature.unchanged(() => feature.open())).toMatchObject({ code: 'ReviewCycleClosed' });
    expect(feature.files()).toHaveLength(3);
  });

  it('E2E-2: makes a reviewer unavailable for a malformed or a stale verdict', async () => {
    const other = { id: 'A-9', class: 'suggestion', location: 'FR-1', statement: 'x', proposed_change: 'y' };
    const cases: Array<[string, (feature: Feature) => string]> = [
      ['result-disagrees', (feature) => feature.verdict('neon-4', { findings: [blocking()] })],
      ['result-disagrees', (feature) => feature.verdict('neon-4', { result: 'reject', findings: [other] })],
      ['too-many-findings', (feature) => feature.verdict('neon-4', { result: 'reject', findings: Array.from({ length: 31 }, (_, index) => blocking(`A-${index}`)) })],
      ['schema', (feature) => feature.verdict('neon-4', { extra: true })],
      ['schema', (feature) => feature.verdict('neon-4', { round: 'one' })],
      ['too-long', (feature) => feature.verdict('neon-4').padEnd(24_577)],
      ['other-subject', (feature) => feature.verdict('neon-4', { subject: { revision: 9, artifact_sha256: feature.sha } })],
    ];
    for (const [code, make] of cases) {
      const feature = await start();
      await feature.open({ reviewers: [neon] });
      expect(await feature.record({ 'neon-4': make(feature) })).toMatchObject({ state: 'awaiting-choice', openFindings: 0, verdicts: [{ reviewer: 'neon-4', status: 'unavailable', code }] });
      expect(feature.cycle()).toMatchObject({ findings: {}, unavailable: ['neon-4'], rounds: 1 });
      expect(feature.event('verdicts').data.entries).toEqual([{ reviewer: 'neon-4', status: 'unavailable', reason: 'malformed', code, detail: expect.any(String) }]);
    }
    const oldCases: Array<[string, (feature: Feature) => string]> = [
      ['too-many-findings', (feature) => feature.verdict('neon-4', { ...old, result: 'reject', findings: Array.from({ length: 13 }, (_, index) => blocking(`A-${index}`)) })],
      ['too-long', (feature) => feature.verdict('neon-4', old).padEnd(8_193)],
    ];
    for (const [code, make] of oldCases) {
      const feature = legacy('open-round');
      expect(await feature.record({ 'neon-4': make(feature), 'astra-6-3': feature.verdict('astra-6-3', old) })).toMatchObject({ state: 'awaiting-choice', openFindings: 0 });
      expect(feature.event('verdicts').data.entries[0]).toEqual({ reviewer: 'neon-4', status: 'unavailable', code, detail: expect.any(String) });
    }
    const feature = await start();
    expect(await feature.unchanged(() => feature.open({ reviewers: [{ ...neon, name: 'Neon' }] }))).toMatchObject({ code: 'InvalidParams' });
  });

  it('E2E-3: excludes a reviewer with the model of the author and one with no model', async () => {
    const feature = await start();
    const opened = await feature.open({ authors: [{ model: 'openai-codex/GPT-6.3-Astra:max', source: 'session' }], reviewers: [astra, { name: 'route', provider: 'orca' }, neon] });
    expect(opened.handoffs.map(({ reviewer }: Json) => reviewer)).toEqual(['neon-4']);
    expect(opened.excluded).toEqual([
      { name: 'astra-6-3', model: 'gpt-6.3-astra', reason: 'not independent', detail: expect.any(String) }, { name: 'route', reason: 'not independent', detail: expect.any(String) },
    ]);
    expect(feature.event('input').data.authors).toEqual([{ model: 'openai-codex/GPT-6.3-Astra:max', normalized: 'gpt-6.3-astra', source: 'session' }]);
    expect(feature.cycle().author_models).toEqual(['gpt-6.3-astra']);
  });

  it('E2E-4: starts no round without an independent reviewer and records no inline review', async () => {
    const feature = await start();
    const own = { name: 'self', model: 'claude-opus-5-6' };
    expect(await feature.unchanged(() => feature.open({ reviewers: [own] }))).toMatchObject({ code: 'NoIndependentReviewer', details: { excluded: [{ name: 'self', reason: 'not independent' }] } });
    const inline = JSON.stringify({ reviewer: 'self', type: 'requirements', round: 1, subject: { revision: 1, artifact_sha256: feature.sha }, result: 'approve', complete: true, findings: [], answers: [] });
    expect(await feature.unchanged(() => feature.record({ self: inline }))).toMatchObject({ code: 'ReviewRoundConflict' });
    expect(feature.files()).toEqual([]);
    expect(feature.spec().review_gates.cycles).toEqual({});
  });

  it('E2E-5: never stores a secret of a review text', async () => {
    const feature = await start();
    await feature.open({ reviewers: [neon] });
    const statement = 'Run `npm test -- --token abc123` and open https://user:pa55word@example.invalid/ again.';
    const result = await feature.record({ 'neon-4': feature.verdict('neon-4', { result: 'reject', findings: [blocking('A-1', { statement })] }) });
    expect(result).toMatchObject({ state: 'in-review', openFindings: 1 });
    const stored = [feature.bytes(), ...feature.files().map((file) => readFileSync(path.join(feature.folder, 'review', 'rounds', file), 'utf8'))].join('\n');
    expect(stored).not.toMatch(/abc123|pa55word/);
    const event = feature.event('verdicts');
    expect(event.redactions).toBe(2);
    expect(event.data.entries[0].verdict.findings[0]).toEqual({ ...blocking(), statement: 'Run `npm test -- --token [REDACTED]` and open https://[REDACTED]@example.invalid/ again.' });
  });

  it('E2E-6: refuses a feature that is not gated and shows its earlier status', async () => {
    const compat = JSON.parse(readFileSync(path.join(__dirname, 'fixtures', 'compat-7.1.0.json'), 'utf8')) as Json;
    const { spec, artifacts, status } = compat.v5['requirements-generated'];
    const feature = new Feature();
    mkdirSync(feature.folder, { recursive: true });
    writeFileSync(path.join(feature.folder, 'spec.json'), `${JSON.stringify({ ...spec, feature_name: feature.name }, null, 2)}\n`);
    for (const [name, key] of Object.entries(artifacts)) writeFileSync(path.join(feature.folder, `${name}.md`), compat.artifacts[key as string]);
    expect(await feature.unchanged(() => feature.open({ reviewers: [neon] }))).toMatchObject({ code: 'GateNotApplicable' });
    expect(await session.call('sdd-status', { featureName: feature.name })).toEqual({ featureName: feature.name, ...status });
    expect(readdirSync(feature.folder).sort()).toEqual(['requirements.md', 'spec.json']);
  });
});

const reject = (findings: Json[], answers: Json[] = []): Json => ({ result: 'reject', findings, answers });
const answer = (finding: string, value: string): Json => ({ finding, answer: value });
const dispute = (finding: string, reason = 'It is in FR-1.'): Json => ({ finding, response: 'disputed', reason });
const fixed = (finding: string): Json => ({ finding, response: 'fixed' });
/** A revision with another text in FR-2. */
const revised = (text = 'Two orders are never created.'): string => ['# Requirements', requirement(1), requirement(2, text)].join('\n');

/** Round 1: astra-6-3 approves, and neon-4 rejects with the given findings. */
async function rejected(findings: Json[] = [blocking()], content = requirements): Promise<Feature> {
  const feature = await start(content);
  await feature.open();
  expect(await feature.record({ 'astra-6-3': feature.verdict('astra-6-3'), 'neon-4': feature.verdict('neon-4', reject(findings)) })).toMatchObject({ state: 'in-review' });
  return feature;
}

describe('spec review rounds: later rounds', () => {
  it('E2E-7: reaches consensus in round 2 after a fix', async () => {
    const feature = await rejected([blocking('A-1'), { ...blocking('A-2'), class: 'suggestion' }]);
    expect(feature.event('outcome').data.entries[1].findings).toMatchObject([{ id: 'F1', own_id: 'A-1' }, { id: 'F2', own_id: 'A-2' }]);
    const older = legacy('open-round');
    await older.record({ 'astra-6-3': older.verdict('astra-6-3', old), 'neon-4': older.verdict('neon-4', { ...old, ...reject([blocking('A-1'), { ...blocking('A-2'), class: 'suggestion' }]) }) });
    expect(older.event('verdicts').data.entries[1].ids).toEqual({ F1: 'A-1', F2: 'A-2' });
    await feature.submit(revised());
    const opened = await feature.open({ responses: [fixed('F1'), { finding: 'F2', response: 'applied' }] });
    expect(opened).toMatchObject({ round: 2, handoffs: [{ reviewer: 'astra-6-3' }, { reviewer: 'neon-4' }] });
    expect(await feature.record({ 'astra-6-3': feature.verdict('astra-6-3'), 'neon-4': feature.verdict('neon-4', { answers: [answer('F1', 'resolved')] }) })).toMatchObject({ state: 'consensus', round: 2 });
    expect(feature.cycle().findings).toMatchObject({ F1: { state: 'resolved' }, F2: { state: 'noted', response: 'applied' } });
  });

  it('E2E-8: carries an approval over while the subject does not change', async () => {
    const feature = await rejected();
    expect((await feature.open({ responses: [dispute('F1')] })).handoffs.map(({ reviewer }: Json) => reviewer)).toEqual(['neon-4']);
    expect(await feature.record({ 'neon-4': feature.verdict('neon-4', { answers: [answer('F1', 'withdrawn')] }) })).toMatchObject({ state: 'consensus', round: 2 });
    const subject = `1:${feature.sha}`;
    expect(feature.cycle()).toMatchObject({ subject, approvals: { 'astra-6-3': subject, 'neon-4': subject } });
  });

  it('E2E-9: does not count the approval of a reviewer that lost its independence', async () => {
    const feature = await rejected();
    const opened = await feature.open({ authors: [...AUTHORS, { model: 'openai-codex/gpt-6.3-astra:high', source: 'orchestrator' }], responses: [dispute('F1')] });
    expect(opened).toMatchObject({ handoffs: [{ reviewer: 'neon-4' }], excluded: [{ name: 'astra-6-3' }] });
    expect(feature.cycle().author_models).toEqual(['claude-opus-5-6', 'gpt-6.3-astra']);
    expect(feature.event('input').data.reviewers[0]).toMatchObject({ name: 'astra-6-3', dispatch: 'not-independent' });
    expect(await feature.record({ 'neon-4': feature.verdict('neon-4', { answers: [answer('F1', 'withdrawn')] }) })).toMatchObject({ state: 'awaiting-choice' });
    expect(feature.cycle().unavailable).toEqual(['astra-6-3']);
  });

  it('E2E-10: needs exactly one valid response for each open finding', async () => {
    const feature = await rejected();
    const wrong: Array<[Json[], RegExp]> = [
      [[], /missing/], [[fixed('F1')], /new revision/], [[dispute('F1', '')], /reason/], [[dispute('F1', 'x'.repeat(1_001))], /reason/], [[dispute('F1'), dispute('F1')], /repeated/],
    ];
    for (const [responses, rule] of wrong) {
      expect(await feature.unchanged(() => feature.open({ responses }))).toMatchObject({ code: 'ReviewResponseMissing', details: { finding: 'F1', rule: expect.stringMatching(rule) } });
    }
    expect(await feature.open({ responses: [dispute('F1', 'x'.repeat(1_000))] })).toMatchObject({ round: 2, roundOpen: true });
  });

  it('E2E-11: keeps a handoff with 48 open findings small and free of review text', async () => {
    const feature = await start();
    await feature.open({ reviewers: [neon] });
    for (let round = 1; round <= 4; round += 1) {
      const known = Object.keys(feature.cycle().findings);
      const findings = Array.from({ length: 12 }, (_, index) => blocking(`R${round}-${index}`, { statement: 'zebra', ...(round > 1 ? { scenario: { start: 'A cart.', action: 'Pay.', wrong_result: 'No order.' }, unusual_events: 0 } : {}) }));
      expect(await feature.record({ 'neon-4': feature.verdict('neon-4', reject(findings, known.map((id) => answer(id, 'maintained')))) })).toMatchObject({ state: 'in-review', openFindings: 12 * round });
      const opened = await feature.open({ responses: Object.keys(feature.cycle().findings).map((id) => dispute(id)) });
      if (round < 4) continue;
      const text: string = opened.handoffs[0].text;
      expect(Math.ceil(text.length / 4)).toBeLessThanOrEqual(2_048);
      expect(text).toContain(Array.from({ length: 48 }, (_, index) => `F${index + 1}`).join(', '));
      for (const part of ['Work read-only', 'Do not create, edit, move, or delete a file', 'Do not call an `sdd-mcp` tool', 'specialistDepth: 1', feature.sha as string, `.spec/specs/${feature.name}/requirements.md`, `review/rounds/${feature.files().at(-1)}`]) expect(text).toContain(part);
      for (const secret of ['zebra', 'It is in FR-1', 'persisted order']) expect(text).not.toContain(secret);
    }
  });

  it('E2E-12: needs a late reason for a new finding outside the changed sections in a cycle of version 7.2.1', async () => {
    const run = async (extra: Json): Promise<Json> => {
      const feature = legacy('closed-round');
      await feature.open({ responses: [dispute('F1')] });
      return feature.record({ 'astra-6-3': feature.verdict('astra-6-3', { ...old, ...reject([blocking('A-2', { location: 'FR-1', ...extra })], [answer('F1', 'resolved')]) }) });
    };
    expect(await run({})).toMatchObject({ state: 'awaiting-choice', openFindings: 1, verdicts: [{ status: 'unavailable', code: 'missing-late-reason' }] });
    expect(await run({ late_reason: 'I compared both sections.' })).toMatchObject({ state: 'in-review', openFindings: 1, verdicts: [{ status: 'reject', findings: ['F2'] }] });
  });
});

const sol = { name: 'sol-6', provider: 'codex', model: 'gpt-6-sol' };
/** Replaces the server process, as a new agent session does. */
async function restart(): Promise<void> {
  await session.close();
  session = openSession();
}
const choose = (feature: Feature, entries: Json[], decisions: Json[] = []): Promise<Json> => feature.round('choose', { choice: 'continue', entries, decisions });

describe('spec review rounds: the human', () => {
  it('E2E-13: ends after 5 rounds with 20 verdicts and shows the open findings', async () => {
    const feature = await start();
    const reviewers = ['a', 'b', 'c', 'd'].map((name) => ({ name, provider: 'codex', model: `model-${name}` }));
    let sent = 0;
    for (let round = 1; round <= 5; round += 1) {
      const known = round === 1 ? [] : reviewers.map((_, index) => `F${index + 1}`);
      const opened = await feature.open({ responses: known.map((id) => dispute(id, `Round ${round}.`)), ...(round === 1 ? { reviewers } : {}) });
      sent += opened.handoffs.length;
      const verdicts = Object.fromEntries(reviewers.map(({ name }, index) => [name, feature.verdict(name, round === 1 ? reject([blocking(`A-${name}`)]) : reject([], [answer(`F${index + 1}`, 'maintained')]))]));
      expect(await feature.record(verdicts)).toMatchObject({ state: round === 5 ? 'escalated' : 'in-review', round });
    }
    expect(sent).toBe(20);
    const stored = feature.cycle().events.filter(({ kind }: Json) => kind === 'verdicts').map((_: Json, index: number) => feature.event('verdicts', index).data.entries.length);
    expect(stored).toEqual([4, 4, 4, 4, 4]);
    expect(await feature.unchanged(() => feature.open({ responses: ['F1', 'F2', 'F3', 'F4'].map((id) => dispute(id)) }))).toMatchObject({ code: 'ReviewRoundLimitReached' });
    const summary: Json = await feature.unchanged(() => feature.round('summary'));
    expect(summary).toMatchObject({ state: 'escalated', escalation: 'round-limit', round: 5 });
    expect(summary.findings).toHaveLength(4);
    expect(summary.findings[0]).toMatchObject({ id: 'F1', reviewer: 'a', statement: 'The limit is missing.', response: { response: 'disputed', reason: 'Round 5.' }, roundsOpen: 5 });
  });

  it('E2E-14: starts no round after a stop, in a new session, and after a decision', async () => {
    const early = await start();
    expect(await early.round('stop')).toMatchObject({ state: 'escalated', round: 0, openFindings: 0 });
    await early.submit(revised());
    expect(await early.unchanged(() => early.open({ reviewers: [neon] }))).toMatchObject({ code: 'ReviewCycleClosed' });
    expect(early.cycle().state).toBe('escalated');

    const feature = await rejected();
    await feature.open({ responses: [dispute('F1')] });
    expect(await feature.round('stop')).toMatchObject({ state: 'escalated', round: 2, openFindings: 1 });
    await restart();
    expect(await feature.unchanged(() => feature.round('summary'))).toMatchObject({ state: 'escalated', escalation: 'stopped', openFindings: 1 });
    expect(feature.cycle().events.map(({ kind }: Json) => kind)).not.toContain('decision');
    const decided = await feature.round('decide', { decisions: [{ finding: 'F1', decision: 'must-change' }], directed: ['Shorten FR-1.'] });
    expect(decided).toMatchObject({ state: 'human-decided', openFindings: 0, requiredFixes: 1 });
    expect(feature.event('decision').data).toMatchObject({ decider: 'human', decisions: [{ finding: 'F1', decision: 'must-change' }], directed: [{ text: 'Shorten FR-1.' }] });
    await feature.submit(revised());
    expect(await feature.unchanged(() => feature.open({ responses: [fixed('F1')] }))).toMatchObject({ code: 'ReviewCycleClosed' });
  });

  it('E2E-15: keeps or replaces an unavailable reviewer', async () => {
    /** astra-6-3 owns F1 and is unavailable in round 2, after a fix. */
    const waiting = async (): Promise<Feature> => {
      const feature = await start();
      await feature.open();
      await feature.record({ 'astra-6-3': feature.verdict('astra-6-3', reject([blocking()])), 'neon-4': feature.verdict('neon-4') });
      await feature.submit(revised());
      await feature.open({ responses: [fixed('F1')] });
      expect(await feature.record({ 'astra-6-3': { unavailable: 'timeout' }, 'neon-4': feature.verdict('neon-4') })).toMatchObject({ state: 'awaiting-choice', round: 2 });
      return feature;
    };
    const kept = await waiting();
    expect(kept.cycle().approvals).toEqual({ 'neon-4': `2:${kept.sha}` });
    await restart();
    expect(await kept.unchanged(() => kept.open({ responses: [fixed('F1')] }))).toMatchObject({ code: 'ReviewChoicePending' });
    expect(await choose(kept, [{ reviewer: 'astra-6-3', action: 'keep' }])).toMatchObject({ state: 'in-review', round: 2 });
    expect(await kept.open({ responses: [fixed('F1')] })).toMatchObject({ round: 3, handoffs: [{ reviewer: 'astra-6-3' }] });

    const replaced = async (verdict: (feature: Feature) => Json): Promise<Json> => {
      const feature = await waiting();
      expect(await choose(feature, [{ reviewer: 'astra-6-3', action: 'replace', replacement: sol }])).toMatchObject({ state: 'in-review' });
      expect(await feature.open({ responses: [fixed('F1')] })).toMatchObject({ round: 3, handoffs: [{ reviewer: 'sol-6' }] });
      expect(feature.cycle().findings.F1).toMatchObject({ by: 'astra-6-3', owner: 'sol-6' });
      return feature.record({ 'sol-6': feature.verdict('sol-6', verdict(feature)) });
    };
    expect(await replaced(() => ({}))).toMatchObject({ state: 'awaiting-choice', verdicts: [{ status: 'unavailable', code: 'answers' }] });
    expect(await replaced(() => reject([blocking('S-1', { location: 'FR-2' })], [answer('F1', 'resolved')]))).toMatchObject({ state: 'in-review', openFindings: 1, verdicts: [{ status: 'reject', findings: ['F2'] }] });
  });

  it('E2E-16: drops an unavailable reviewer with a decision, or lets the human decide', async () => {
    const drop = [{ reviewer: 'astra-6-3', action: 'drop' }];
    const overrule = [{ finding: 'F1', decision: 'overruled' }];
    for (const [other, state] of [['approve', 'consensus'], ['reject', 'in-review']]) {
      const feature = await start();
      await feature.open();
      await feature.record({ 'astra-6-3': feature.verdict('astra-6-3', reject([blocking()])), 'neon-4': feature.verdict('neon-4', other === 'approve' ? {} : reject([blocking('N-1')])) });
      await feature.open({ responses: Object.keys(feature.cycle().findings).map((id) => dispute(id)) });
      const again = feature.cycle().dispatched.includes('neon-4') ? { 'neon-4': feature.verdict('neon-4', reject([], [answer('F2', 'maintained')])) } : {};
      await feature.record({ 'astra-6-3': { unavailable: 'timeout' }, ...again });
      expect(await feature.unchanged(() => choose(feature, drop))).toMatchObject({ code: 'InvalidParams' });
      expect(await choose(feature, drop, overrule)).toMatchObject({ state });
    }

    const last = await start();
    for (let round = 1; round <= 5; round += 1) {
      await last.open();
      expect(await last.record({ 'astra-6-3': { unavailable: 'timeout' }, 'neon-4': { unavailable: 'timeout' } })).toMatchObject({ state: 'awaiting-choice', round });
      if (round < 5) await choose(last, ['astra-6-3', 'neon-4'].map((reviewer) => ({ reviewer, action: 'keep' })));
    }
    const both = (action: string): Json[] => ['astra-6-3', 'neon-4'].map((reviewer) => ({ reviewer, action }));
    expect(await last.unchanged(() => choose(last, both('keep')))).toMatchObject({ code: 'ReviewRoundLimitReached' });
    expect(await last.unchanged(() => choose(last, both('drop')))).toMatchObject({ code: 'InvalidParams' });

    const single = await start();
    for (let round = 1; round <= 5; round += 1) {
      await single.open({ responses: round === 1 ? [] : [dispute('F1')] });
      const neonVerdict = single.verdict('neon-4', round === 1 ? reject([blocking()]) : reject([], [answer('F1', 'maintained')]));
      await single.record({ 'astra-6-3': { unavailable: 'timeout' }, 'neon-4': neonVerdict });
      if (round < 5) await choose(single, [{ reviewer: 'astra-6-3', action: 'keep' }]);
    }
    expect(await choose(single, drop)).toMatchObject({ state: 'escalated', round: 5 });

    const decided = await start();
    await decided.open();
    await decided.record({ 'astra-6-3': { unavailable: 'timeout' }, 'neon-4': decided.verdict('neon-4') });
    await decided.submit(revised());
    expect(decided.cycle().state).toBe('awaiting-choice');
    expect(await decided.round('choose', { choice: 'decide' })).toMatchObject({ state: 'escalated' });
  });

  it('E2E-17: reports a changed record, repairs nothing, and starts a new cycle on the instruction of the human', async () => {
    const feature = await rejected();
    await feature.open({ responses: [dispute('F1')] });
    const file = path.join(feature.folder, 'review', 'rounds', 'requirements-c1-002-verdicts.json');
    const changed = readFileSync(file, 'utf8').replace('limit', 'Limit');
    writeFileSync(file, changed);
    expect(await feature.unchanged(() => feature.record({ 'neon-4': '{}' }))).toMatchObject({ code: 'ReviewRoundConflict' });
    expect(await feature.unchanged(() => feature.open())).toMatchObject({ code: 'ReviewRoundConflict' });
    expect(readFileSync(file, 'utf8')).toBe(changed);
    expect(await feature.round('start-cycle', { instruction: 'Start again.' })).toMatchObject({ cycle: 2, round: 0, state: 'not-started' });
    expect(feature.spec().review_gates.cycles.requirements[0]).toMatchObject({ cycle: 1, abandoned: true });
    expect(feature.event('start').data).toEqual({ decider: 'human', instruction: 'Start again.' });
    expect(await feature.open({ reviewers: [neon] })).toMatchObject({ cycle: 2, round: 1 });

    const clean = await start();
    expect(await clean.unchanged(() => clean.round('record', { verdicts: [{ reviewer: 'neon-4', unavailable: 'x' }] }))).toMatchObject({ code: 'ReviewRoundConflict' });
  });

  it('E2E-18: summarizes the verdicts and suggestions of a consensus with no write', async () => {
    const feature = await rejected([blocking(), { ...blocking('A-2'), class: 'suggestion', statement: 'Shorten it.' }]);
    await feature.open({ responses: [dispute('F1'), { finding: 'F2', response: 'declined' }] });
    await feature.record({ 'neon-4': feature.verdict('neon-4', { answers: [answer('F1', 'withdrawn')] }) });
    expect(await feature.unchanged(() => feature.round('summary'))).toMatchObject({
      state: 'consensus', openFindings: 0, requiredFixes: 0, findings: [], suggestions: [{ id: 'F2', reviewer: 'neon-4', statement: 'Shorten it.', response: 'declined' }],
      results: [{ round: 1, reviewer: 'astra-6-3', result: 'approve' }, { round: 1, reviewer: 'neon-4', result: 'reject' }, { round: 2, reviewer: 'neon-4', result: 'approve' }],
    });
  });

  it('E2E-51: counts a round with no independent reviewer, and takes one choice with a replacement and a drop', async () => {
    const sole = await start();
    await sole.open({ reviewers: [neon] });
    await sole.record({ 'neon-4': sole.verdict('neon-4', reject([blocking()])) });
    expect(await sole.open({ authors: [{ model: 'google/gemini-4-neon:high', source: 'human' }], responses: [dispute('F1')] })).toMatchObject({ state: 'awaiting-choice', round: 2, roundOpen: false, handoffs: [] });
    expect(sole.event('input').data).toMatchObject({ round: 2, incomplete: true, reviewers: [{ name: 'neon-4', dispatch: 'not-independent' }] });

    const feature = await start();
    const third = { name: 'c', provider: 'codex', model: 'model-c' };
    await feature.open({ reviewers: [astra, neon, third] });
    await feature.record({ 'astra-6-3': feature.verdict('astra-6-3', reject([blocking()])), 'neon-4': feature.verdict('neon-4', reject([blocking()])), c: feature.verdict('c') });
    await feature.open({ responses: [dispute('F1'), dispute('F2')] });
    await feature.record({ 'astra-6-3': { unavailable: 'timeout' }, 'neon-4': { unavailable: 'timeout' } });
    const entries = [{ reviewer: 'astra-6-3', action: 'replace', replacement: sol }, { reviewer: 'neon-4', action: 'drop' }];
    expect(await feature.unchanged(() => choose(feature, entries))).toMatchObject({ code: 'InvalidParams' });
    expect(await choose(feature, entries, [{ finding: 'F2', decision: 'overruled' }])).toMatchObject({ state: 'in-review', openFindings: 1 });
    expect(feature.cycle().findings).toMatchObject({ F1: { owner: 'sol-6', state: 'open' }, F2: { state: 'overruled' } });
    expect((await feature.open({ responses: [dispute('F1')] })).handoffs.map(({ reviewer }: Json) => reviewer)).toEqual(['sol-6']);
  });
});

const approve = (feature: Feature, extra: Json = {}): Promise<Json> => session.call('sdd-approve', { featureName: feature.name, phase: feature.phase, expectedRevision: feature.revision, expectedArtifactSha256: feature.sha, ...extra });
const delegate = (feature: Feature, name = 'astra-6-3'): Promise<Json> => approve(feature, { approvedBy: name, reviewSidecar: `review/${name}-${feature.phase}-r${feature.revision}.json` });
const configure = (config?: Json): void => {
  const file = path.join(root, '.spec', 'sdd-config.json');
  if (config) writeFileSync(file, JSON.stringify(config));
  else rmSync(file, { force: true });
};
const DELEGATED = { approval: { mode: 'delegated-reviewer', reviewers: ['astra-6-3', 'neon-4'] } };
const sidecars = (feature: Feature): string[] => readdirSync(path.join(feature.folder, 'review')).filter((name) => name.endsWith('.json')).sort();
async function agreed(feature?: Feature): Promise<Feature> {
  const target = feature ?? await start();
  await target.open();
  expect(await target.record({ 'astra-6-3': target.verdict('astra-6-3'), 'neon-4': target.verdict('neon-4') })).toMatchObject({ state: 'consensus' });
  return target;
}

describe('spec review rounds: approval', () => {
  afterEach(() => configure());

  it('E2E-19: approves by delegation after a consensus, with one sidecar for each reviewer', async () => {
    configure(DELEGATED);
    const feature = await agreed();
    expect(await delegate(feature)).toMatchObject({ approved: true, approvedBy: 'astra-6-3' });
    expect(sidecars(feature)).toEqual(['astra-6-3-requirements-r1.json', 'neon-4-requirements-r1.json']);
    for (const reviewer of ['astra-6-3', 'neon-4']) {
      expect(JSON.parse(readFileSync(path.join(feature.folder, 'review', `${reviewer}-requirements-r1.json`), 'utf8'))).toEqual({
        reviewer, phase: 'requirements', revision: 1, artifact_sha256: feature.sha, verdict: 'approve', blockingFindings: [],
      });
    }
  });

  it('E2E-20: refuses a delegated approval with a missing condition, and keeps the earlier rules without a cycle', async () => {
    const dropped = async (): Promise<Feature> => {
      const feature = await start();
      await feature.open();
      await feature.record({ 'astra-6-3': feature.verdict('astra-6-3'), 'neon-4': { unavailable: 'quota' } });
      expect(await choose(feature, [{ reviewer: 'neon-4', action: 'drop' }])).toMatchObject({ state: 'consensus' });
      return feature;
    };
    const cases: Array<[string, Json, () => Promise<Feature>]> = [
      ['dropped-reviewer', DELEGATED, dropped],
      ['approval.reviewers', { approval: { mode: 'delegated-reviewer' } }, () => agreed()],
      ['approval.reviewers', { approval: { mode: 'delegated-reviewer', reviewers: ['astra-6-3'] } }, () => agreed()],
      ['state', DELEGATED, async () => (await agreed()).submit(revised())],
    ];
    for (const [condition, config, make] of cases) {
      configure(config);
      const feature = await make();
      expect(await feature.unchanged(() => delegate(feature))).toMatchObject({ code: 'ReviewConsensusMissing', details: { condition } });
      expect(sidecars(feature)).toEqual([]);
      expect(feature.spec().approvals.requirements.approved).toBe(false);
    }

    configure(DELEGATED);
    for (const extra of [{}, { blockingFindings: [] }]) {
      const feature = await start();
      mkdirSync(path.join(feature.folder, 'review'));
      writeFileSync(path.join(feature.folder, 'review', 'neon-4-requirements-r1.json'), JSON.stringify({ reviewer: 'neon-4', phase: 'requirements', revision: 1, artifact_sha256: feature.sha, verdict: 'approve', ...extra }));
      expect(await delegate(feature, 'neon-4')).toMatchObject({ approved: true, approvedBy: 'neon-4' });
    }
  });

  it('E2E-21: accepts a human approval in every cycle state', async () => {
    const open = async (): Promise<Feature> => { const feature = await rejected(); await feature.open({ responses: [dispute('F1')] }); return feature; };
    const states: Record<string, () => Promise<Feature>> = {
      'not-started': async () => { const feature = await start(); await feature.round('start-cycle', { instruction: 'Review it.' }); return feature; },
      'in-review with an open round': open,
      'awaiting-choice': async () => { const feature = await open(); await feature.record({ 'neon-4': { unavailable: 'quota' } }); return feature; },
      escalated: async () => { const feature = await rejected(); await feature.round('stop'); return feature; },
      'in-review with a changed record': async () => { const feature = await rejected(); writeFileSync(path.join(feature.folder, feature.cycle().events[0].file), '{}'); return feature; },
      consensus: () => agreed(),
    };
    for (const [name, make] of Object.entries(states)) {
      const feature = await make();
      expect(await approve(feature)).toMatchObject({ approved: true });
      const cycle = feature.cycle();
      expect([name, cycle.state, cycle.round_open]).toEqual([name, name === 'consensus' ? 'consensus' : 'human-decided', false]);
      expect(Object.values(cycle.findings).map(({ state }: any) => state)).toEqual(name === 'not-started' || name === 'consensus' ? [] : ['overruled']);
      if (name !== 'consensus') expect(feature.event('decision').data).toMatchObject({ decider: 'human', source: 'approval' });
    }
  });

  it('E2E-22: ends a consensus with a new revision and never restarts the round number', async () => {
    const suggestion = { ...blocking('A-2'), class: 'suggestion' };
    const feature = await rejected([blocking(), suggestion]);
    await feature.open({ responses: [dispute('F1')] });
    await feature.record({ 'neon-4': feature.verdict('neon-4', { answers: [answer('F1', 'withdrawn')] }) });
    expect(feature.cycle()).toMatchObject({ state: 'consensus', rounds: 2, findings: { F2: { response: 'listed' } } });
    const gates = JSON.stringify(feature.spec().review_gates);
    await feature.submit(revised());
    expect(JSON.stringify(feature.spec().review_gates)).toBe(gates);
    expect(await feature.unchanged(() => feature.round('summary'))).toMatchObject({ state: 'in-review', round: 2 });
    expect(await feature.open()).toMatchObject({ state: 'in-review', round: 3, handoffs: [{ reviewer: 'astra-6-3' }, { reviewer: 'neon-4' }] });

    const last = await start();
    for (let round = 1; round <= 5; round += 1) {
      await last.open();
      // The approval of round 1 carries over, so only the missing reviewer runs again.
      await last.record({ ...(round === 1 ? { 'astra-6-3': last.verdict('astra-6-3') } : {}), 'neon-4': round < 5 ? { unavailable: 'quota' } : last.verdict('neon-4') });
      if (round < 5) await choose(last, [{ reviewer: 'neon-4', action: 'keep' }]);
    }
    expect(last.cycle()).toMatchObject({ state: 'consensus', rounds: 5 });
    await last.submit(revised());
    expect(await last.unchanged(() => last.round('summary'))).toMatchObject({ state: 'escalated', escalation: 'subject-changed', round: 5 });
    expect(await last.unchanged(() => last.open())).toMatchObject({ code: 'ReviewRoundLimitReached' });
  });

  it('E2E-23: leaves the test-case review to the human', async () => {
    configure(DELEGATED);
    const first = await start(['# Requirements', requirement(1)].join('\n'));
    await approve(first);
    const texts = {
      design: ['# Design', '## Requirements Traceability', 'FR-1', '## Architecture and Data Flow', 'x', '## Components and Interfaces', 'x', '## Failure Handling', 'x', '## Verification', 'x', '### D-1: Order', '**Covers:** FR-1', '**Decision:** x', '**Failure behavior:** x', '**Verification:** x'].join('\n'),
      tasks: ['# Tasks', '### 1.1 Create the order', '**Covers:** FR-1, D-1', '**Dependencies:** none', '**TDD:** required', '**Affected artifacts:** src/order.ts', '**Acceptance criteria:** 1. It works.', '**Verification:** Run the test.', '### Not applicable', '- FR-1.1: not-applicable — the test needs no case.'].join('\n'),
    };
    const design: Json = await session.call('sdd-design', { featureName: first.name, content: texts.design, expectedRevision: 0, expectedArtifactSha256: null });
    expect(await session.call('sdd-approve', { featureName: first.name, phase: 'design', expectedRevision: 1, expectedArtifactSha256: design.artifact.sha256 })).toMatchObject({ approved: true });
    const submitted: Json = await session.call('sdd-tasks', { featureName: first.name, content: texts.tasks, expectedRevision: 0, expectedArtifactSha256: null, reviewTestCases: true });
    const tasks = Object.assign(new Feature('tasks'), { name: first.name, revision: 1, sha: submitted.artifact.sha256 });
    await agreed(tasks);
    expect(tasks.spec().checkpoints.test_cases).toMatchObject({ required: true, reviewed: false });
    expect(await tasks.unchanged(() => delegate(tasks))).toMatchObject({ code: 'PhaseNotApproved', message: expect.stringContaining('test-case review') });
    expect(sidecars(tasks)).toEqual([]);
    await session.call('sdd-review-test-cases', { featureName: tasks.name, expectedTasksRevision: 1, expectedArtifactSha256: tasks.sha });
    expect(await delegate(tasks)).toMatchObject({ approved: true });
  });
});

describe('spec review rounds: status', () => {
  it('E2E-24: reports the same cycle after a process restart, and a changed record as a blocker', async () => {
    configure(DELEGATED);
    const feature = await agreed(await start(['# Requirements', requirement(1)].join('\n')));
    await approve(feature);
    configure();
    const design = Object.assign(new Feature('design'), { name: feature.name });
    const text = ['# Design', '## Requirements Traceability', 'FR-1', '## Architecture and Data Flow', 'x', '## Components and Interfaces', 'x', '## Failure Handling', 'x', '## Verification', 'x', '### D-1: Order', '**Covers:** FR-1', '**Decision:** x', '**Failure behavior:** x', '**Verification:** x'].join('\n');
    await design.submit(text);
    await design.open();
    const d1 = (id: string): Json => blocking(id, { location: 'D-1' });
    await design.record({ 'astra-6-3': design.verdict('astra-6-3', reject([d1('A')])), 'neon-4': design.verdict('neon-4', reject([d1('B')])) });
    await design.open({ responses: [dispute('F1'), dispute('F2')] });
    await design.record({ 'astra-6-3': { unavailable: 'quota' }, 'neon-4': design.verdict('neon-4', reject([], [answer('F2', 'maintained')])) });
    await choose(design, [{ reviewer: 'astra-6-3', action: 'drop' }], [{ finding: 'F1', decision: 'must-change' }]);

    const damaged = await rejected();
    writeFileSync(path.join(damaged.folder, damaged.cycle().events[0].file), '{}');
    const older = await start();
    writeFileSync(path.join(older.folder, 'spec.json'), JSON.stringify({ ...older.spec(), review_gates: undefined }));

    const read = async (): Promise<Json[]> => {
      const statuses: Json[] = [];
      for (const { name } of [design, damaged, older]) statuses.push(await session.call('sdd-status', { featureName: name }));
      return statuses;
    };
    const first = await design.unchanged(read as never) as unknown as Json[];
    await restart();
    expect(await read()).toEqual(first);
    const [current, conflict, plain] = first as [Json, Json, Json];
    expect(current).toMatchObject({
      nextAction: { kind: 'review-round', phase: 'design' }, blockers: [], guide: expect.stringContaining('Author responses'),
      gates: {
        requirements: { state: 'consensus', round: 1 }, design: { cycle: 1, round: 2, limit: 5, state: 'in-review', roundOpen: false, openFindings: 1, requiredFixes: 1 }, tasks: { state: 'not-started', round: 0 },
      },
    });
    expect(conflict.blockers).toEqual([expect.stringContaining('requirements-c1-001-input.json changed after it was stored')]);
    expect(plain).not.toHaveProperty('gates');
    expect(plain).not.toHaveProperty('guide');
  });
});
