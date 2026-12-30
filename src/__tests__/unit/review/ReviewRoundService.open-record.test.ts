import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cycleGuide, GUIDE_KEYS, guide } from '../../../application/services/GuideCatalog';
import { CYCLE_STATES } from '../../../application/services/ReviewGateState';
import { ReviewRoundService, type ReviewRoundRequest, type ReviewRoundResult } from '../../../application/services/ReviewRoundService';
import type { WorkflowEngineService } from '../../../application/services/WorkflowEngineService';
import type { GovernanceError } from '../../../application/services/WorkflowErrors';
import { NodeFileSystemAdapter } from '../../../infrastructure/adapters/NodeFileSystemAdapter';
import { checkClarity } from '../../helpers/message-clarity';
import { extractMessagesFromSource } from '../../helpers/message-extractor';
import { createEngine, design, initializeUngated, requirements, specBytes, specPathOf } from '../workflow/evidence-harness';
import { makeLegacy } from './gated-project';

const FEATURE = 'payments';
const authors = [{ model: 'claude-opus-5-6', source: 'session' as const }];
const astra = { name: 'astra-6-3', provider: 'codex', model: 'gpt-6.3-astra' };
const neon = { name: 'neon-4', provider: 'antigravity', model: 'gemini-4-neon' };

describe('ReviewRoundService: open and record', () => {
  let projectRoot: string;
  let engine: WorkflowEngineService;
  let service: ReviewRoundService;
  let submitted: { revision: number; sha: string };
  const fileSystem = new NodeFileSystemAdapter();
  const spec = async () => JSON.parse(await specBytes(projectRoot, FEATURE));
  const eventFile = (name: string): string => path.join(path.dirname(specPathOf(projectRoot, FEATURE)), 'review', 'rounds', name);
  const readEvent = async (name: string) => JSON.parse(await readFile(eventFile(name), 'utf8'));

  async function submit(content = requirements, revision = 0, hash: string | null = null, phase: 'requirements' | 'design' = 'requirements') {
    const result = await engine.submitPhaseArtifact({ projectRoot, featureName: FEATURE, phase, content, expectedRevision: revision, expectedArtifactSha256: hash });
    submitted = { revision: result.revision, sha: result.artifact.sha256 };
    return result;
  }
  const call = async (action: string, fields: Partial<ReviewRoundRequest> = {}): Promise<ReviewRoundResult> => service.execute({
    projectRoot, featureName: FEATURE, type: 'requirements', action, expectedGateRevision: (await spec()).review_gates?.revision ?? 0, ...fields,
  });
  const open = (fields: Partial<ReviewRoundRequest> = {}) => call('open', { authors, reviewers: [astra, neon], ...fields });
  const verdict = (reviewer: string, overrides: Record<string, unknown> = {}): string => JSON.stringify({
    reviewer, type: 'requirements', round: 1, subject: { revision: submitted.revision, artifact_sha256: submitted.sha }, result: 'approve', complete: true, findings: [], answers: [], ...overrides,
  });
  /** Opens round 1 of a cycle that keeps the rules of version 7.2.1; its verdicts have no `complete`. */
  const openLegacy = async () => { await open(); await makeLegacy(specPathOf(projectRoot, FEATURE), 'requirements'); };
  const legacy = { complete: undefined };
  const blocking = { id: 'A-1', class: 'blocking', location: 'FR-1', statement: 'No limit.', proposed_change: 'State one.' };

  /** The error of a call, after a check that `spec.json` did not change. */
  async function refused(run: () => Promise<unknown>): Promise<GovernanceError> {
    const before = await specBytes(projectRoot, FEATURE);
    let error: unknown;
    try { await run(); } catch (caught) { error = caught; }
    expect(await specBytes(projectRoot, FEATURE)).toBe(before);
    expect(error).toBeInstanceOf(Error);
    return error as GovernanceError;
  }

  beforeEach(async () => {
    projectRoot = await mkdtemp(path.join(os.tmpdir(), 'sdd-round-'));
    engine = createEngine(fileSystem);
    service = new ReviewRoundService(engine, fileSystem);
    await engine.initializeFeature({ projectRoot, featureName: FEATURE, description: 'Govern checkout', language: 'en' });
    await submit();
  });
  afterEach(async () => rm(projectRoot, { recursive: true, force: true }));

  it('stores the attempt before any reviewer runs, and returns one handoff for each reviewer', async () => {
    const result = await open();
    expect(result).toMatchObject({
      featureName: FEATURE, type: 'requirements', cycle: 1, round: 1, limit: 5, state: 'in-review', roundOpen: true, openFindings: 0, requiredFixes: 0, gateRevision: 1, excluded: [],
      guide: guide('dispatch'), handoffs: [{ reviewer: 'astra-6-3', provider: 'codex', model: 'gpt-6.3-astra' }, { reviewer: 'neon-4', provider: 'antigravity', model: 'gemini-4-neon' }],
    });
    const { review_gates: gates } = await spec();
    expect(gates).toMatchObject({ revision: 1, last_action: 1, cycles: { requirements: [{ state: 'in-review', rounds: 1, round_open: true, dispatched: ['astra-6-3', 'neon-4'] }] } });
    const event = await readEvent('requirements-c1-001-input.json');
    expect(event).toMatchObject({
      kind: 'input', at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/), data: {
        round: 1, subject: `1:${submitted.sha}`, artifact: { path: '.spec/specs/payments/requirements.md', revision: 1, sha256: submitted.sha },
        authors: [{ model: 'claude-opus-5-6', normalized: 'claude-opus-5-6', source: 'session' }],
        reviewers: [{ ...astra, dispatch: 'sent', first: true, comparison: 'none', findings: [] }, { ...neon, dispatch: 'sent' }], responses: [],
      },
    });
    expect(event.data.section_index.map(({ key }: { key: string }) => key)).toEqual(['Requirements', 'FR-1']);
    const text = result.handoffs?.[0]?.text as string;
    for (const part of ['`astra-6-3`', '.spec/specs/payments/requirements.md', '.spec/specs/payments/review/rounds/requirements-c1-001-input.json', submitted.sha]) expect(text).toContain(part);
  });

  it('makes each new cycle a rules-2 cycle, and an older cycle with a round stays as it is', async () => {
    const cycles = async () => (await spec()).review_gates;
    await open();
    expect(await cycles()).toMatchObject({ version: 2, cycles: { requirements: [{ rules: 2, time_limit_minutes: 30, reviewers: [{ line: 1, owes_full: true }, { line: 2 }] }] } });
    await makeLegacy(specPathOf(projectRoot, FEATURE), 'requirements');
    expect(await cycles()).toMatchObject({ version: 1 });
    await call('record', { verdicts: ['astra-6-3', 'neon-4'].map((reviewer) => ({ reviewer, verdict: verdict(reviewer, reviewer === 'neon-4' ? { ...legacy, result: 'reject', findings: [blocking] } : legacy) })) });
    await open({ reviewers: undefined, responses: [{ finding: 'F1', response: 'disputed', reason: 'It is in FR-1.' }] });
    expect((await cycles()).cycles.requirements[0]).not.toHaveProperty('rules');
    expect(await cycles()).toMatchObject({ version: 1 });
    await call('stop');
    await call('start-cycle', { instruction: 'Start again.' });
    expect(await cycles()).toMatchObject({ version: 2, cycles: { requirements: [{ cycle: 1 }, { cycle: 2, rules: 2, state: 'not-started' }] } });
  });

  it('records verdicts of a cycle of version 7.2.1, gives cycle IDs, and keeps each verdict as it was sent', async () => {
    await openLegacy();
    const sent = verdict('astra-6-3', { ...legacy, result: 'reject', findings: [blocking, { ...blocking, id: 'A-2', class: 'suggestion' }] });
    const result = await call('record', { verdicts: [{ reviewer: 'astra-6-3', verdict: sent }, { reviewer: 'neon-4', verdict: verdict('neon-4', legacy) }] });
    expect(result).toMatchObject({
      state: 'in-review', round: 1, roundOpen: false, openFindings: 1, gateRevision: 2, guide: guide('respond'),
      verdicts: [{ reviewer: 'astra-6-3', status: 'reject', findings: ['F1', 'F2'] }, { reviewer: 'neon-4', status: 'approve', findings: [] }],
    });
    const event = await readEvent('requirements-c1-002-verdicts.json');
    expect(JSON.stringify(event.data.entries[0].verdict)).toBe(sent);
    expect(event.data.entries[0].ids).toEqual({ F1: 'A-1', F2: 'A-2' });
    const cycle = (await spec()).review_gates.cycles.requirements[0];
    expect(cycle).toMatchObject({ findings: { F1: { state: 'open', by: 'astra-6-3' }, F2: { state: 'noted' } }, approvals: { 'neon-4': `1:${submitted.sha}` } });
    expect(cycle.events.map(({ n, kind }: { n: number; kind: string }) => [n, kind])).toEqual([[1, 'input'], [2, 'verdicts']]);
  });

  it('reaches consensus and then refuses another round on the same revision', async () => {
    await open();
    const result = await call('record', { verdicts: ['astra-6-3', 'neon-4'].map((reviewer) => ({ reviewer, verdict: verdict(reviewer) })) });
    expect(result).toMatchObject({ state: 'consensus', guide: guide('approval') });
    expect(await refused(() => open({ reviewers: undefined }))).toMatchObject({ code: 'ReviewCycleClosed' });
  });

  it('makes a reviewer of a cycle of version 7.2.1 unavailable for a bad verdict or no verdict, with the reason', async () => {
    await openLegacy();
    const result = await call('record', { verdicts: [{ reviewer: 'astra-6-3', verdict: verdict('astra-6-3', { ...legacy, round: 2 }) }, { reviewer: 'neon-4', unavailable: 'quota is used up' }] });
    expect(result).toMatchObject({
      state: 'awaiting-choice', guide: guide('choice'),
      verdicts: [{ reviewer: 'astra-6-3', status: 'unavailable', code: 'other-subject' }, { reviewer: 'neon-4', status: 'unavailable', code: 'no-verdict', detail: 'quota is used up' }],
    });
    expect((await readEvent('requirements-c1-002-verdicts.json')).data.entries).toEqual([
      { reviewer: 'astra-6-3', status: 'unavailable', code: 'other-subject', detail: expect.any(String) }, { reviewer: 'neon-4', status: 'unavailable', code: 'no-verdict', detail: 'quota is used up' },
    ]);
  });

  it('refuses a missing, an extra, and an ambiguous entry in a cycle of version 7.2.1', async () => {
    await openLegacy();
    const good = { reviewer: 'neon-4', verdict: verdict('neon-4', legacy) };
    for (const verdicts of [undefined, [good], [good, { reviewer: 'other', unavailable: 'x' }], [good, { reviewer: 'astra-6-3' }], [good, { reviewer: 'astra-6-3', verdict: '{}', unavailable: 'x' }]]) {
      expect(await refused(() => call('record', { verdicts }))).toMatchObject({ code: 'InvalidParams' });
    }
  });

  it('gives RevisionConflict to the second of two calls, and keeps the round open after a stop', async () => {
    const results = await Promise.allSettled([open({ expectedGateRevision: 0 }), open({ expectedGateRevision: 0 })]);
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find(({ status }) => status === 'rejected')).toMatchObject({ reason: { code: 'RevisionConflict' } });
    service = new ReviewRoundService(createEngine(fileSystem), fileSystem);
    expect(await refused(() => open({ reviewers: undefined }))).toMatchObject({ code: 'ReviewRoundConflict' });
    expect(await refused(() => call('open', { authors, expectedGateRevision: undefined }))).toMatchObject({ code: 'InvalidParams' });
  });

  it('starts no round without an independent reviewer, and stores nothing', async () => {
    const same = { ...astra, model: 'anthropic/Claude-Opus-5-6:high' };
    expect(await refused(() => open({ reviewers: [same] }))).toMatchObject({ code: 'NoIndependentReviewer', details: { excluded: [{ name: 'astra-6-3', reason: 'not independent' }] } });
    expect(existsSync(eventFile('.'))).toBe(false);
    expect((await open({ reviewers: [same, neon] })).excluded).toEqual([{ name: 'astra-6-3', model: same.model, reason: 'not independent', detail: 'it has the model of an author' }]);
    expect(await refused(() => call('record', { verdicts: [] }))).toMatchObject({ code: 'InvalidParams' });
  });

  it('needs authors, reviewers in round 1, and a known action', async () => {
    expect(await refused(() => open({ authors: undefined }))).toMatchObject({ code: 'InvalidParams' });
    expect(await refused(() => open({ reviewers: undefined }))).toMatchObject({ code: 'InvalidParams' });
    for (const action of ['close', 'toString', 'constructor']) expect(await refused(() => call(action))).toMatchObject({ code: 'InvalidParams' });
    expect(await refused(() => call('record', { verdicts: [] }))).toMatchObject({ code: 'ReviewRoundConflict' });
  });

  it('needs a submitted, valid, and unapproved revision', async () => {
    expect(await refused(() => open({ type: 'design' }))).toMatchObject({ code: 'PhaseNotApproved' });
    await submit('# Requirements\n', submitted.revision, submitted.sha);
    expect(await refused(() => open())).toMatchObject({ code: 'PhaseValidationFailed' });
    await submit(requirements, submitted.revision, submitted.sha);
    await engine.approve({ projectRoot, featureName: FEATURE, phase: 'requirements', expectedRevision: submitted.revision, expectedArtifactSha256: submitted.sha });
    expect(await refused(() => open())).toMatchObject({ code: 'PhaseNotApproved', message: expect.stringContaining('already approved') });
  });

  it('refuses a changed artifact and a changed record', async () => {
    await open();
    await writeFile(eventFile('requirements-c1-001-input.json'), '{}');
    expect(await refused(() => call('record', { verdicts: [] }))).toMatchObject({ code: 'ReviewRoundConflict' });
    await writeFile(path.join(path.dirname(specPathOf(projectRoot, FEATURE)), 'requirements.md'), 'changed');
    expect(await refused(() => open())).toMatchObject({ code: 'ArtifactDrift' });
  });

  it('checks a verdict against the revision of the round when a newer one exists', async () => {
    await open({ reviewers: [neon] });
    const round = verdict('neon-4', { result: 'reject', findings: [{ ...blocking, location: 'line:5' }] });
    await submit(`${requirements}\n### FR-2: More\n**Objective:** x\n**EARS Specification:** WHEN x, THE system SHALL y.\n**Acceptance Criteria:** 1. z`, submitted.revision, submitted.sha);
    expect((await call('record', { verdicts: [{ reviewer: 'neon-4', verdict: round }] })).verdicts).toEqual([{ reviewer: 'neon-4', status: 'reject', counted: 'reject', marks: [], findings: ['F1'] }]);
  });

  it('gives GateNotApplicable for a feature that is not gated, with no write', async () => {
    await initializeUngated(engine, { projectRoot, featureName: 'older' });
    const before = await specBytes(projectRoot, 'older');
    await expect(open({ featureName: 'older', expectedGateRevision: 0 })).rejects.toMatchObject({ code: 'GateNotApplicable' });
    expect(await specBytes(projectRoot, 'older')).toBe(before);
    expect(await readdir(path.dirname(specPathOf(projectRoot, 'older')))).toEqual(['spec.json']);
  });
});

describe('guides', () => {
  it('has at most 17 entries of at most 200 bytes, and one for each cycle state', () => {
    expect(GUIDE_KEYS.length).toBeLessThanOrEqual(17);
    for (const key of GUIDE_KEYS) {
      expect(Buffer.byteLength(guide(key))).toBeLessThanOrEqual(200);
      expect(guide(key)).toContain('review-rounds.md');
    }
    for (const state of CYCLE_STATES) for (const type of ['design', 'code'] as const) expect(GUIDE_KEYS.map(guide)).toContain(cycleGuide(type, state, false));
    expect(cycleGuide('design', 'in-review', true)).toBe(guide('dispatch'));
  });

  it('comes with each submission of a gated feature: the round protocol after a pass, a revision after a failure', async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'sdd-guide-'));
    const fileSystem = new NodeFileSystemAdapter();
    const engine = createEngine(fileSystem);
    try {
      const contents = { requirements, design, tasks: `${(await import('../workflow/evidence-harness')).tasks}\n### Not applicable\n- FR-1.1: not-applicable — sample data.` };
      for (const gated of [true, false]) {
        const featureName = gated ? 'gated' : 'older';
        if (gated) await engine.initializeFeature({ projectRoot, featureName, description: 'Govern checkout', language: 'en' });
        else await initializeUngated(engine, { projectRoot, featureName });
        for (const phase of ['requirements', 'design', 'tasks'] as const) {
          const submit = (content: string, expectedRevision: number, expectedArtifactSha256: string | null) => engine.submitPhaseArtifact({
            projectRoot, featureName, phase, content, expectedRevision, expectedArtifactSha256, ...(phase === 'tasks' ? { reviewTestCases: false } : {}),
          });
          const failed = await submit('# Draft', 0, null);
          const passed = await submit(contents[phase], 1, failed.artifact.sha256);
          expect([failed.validation.status, passed.validation.status]).toEqual(['failed', 'passed']);
          expect([failed.guide, passed.guide]).toEqual(gated ? [guide('revise'), guide('round')] : [undefined, undefined]);
          await engine.approve({ projectRoot, featureName, phase, expectedRevision: 2, expectedArtifactSha256: passed.artifact.sha256 });
        }
      }
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  });
});

it('has clear messages', () => {
  const file = 'src/application/services/ReviewRoundService.ts';
  const messages = extractMessagesFromSource(file, readFileSync(path.resolve(file), 'utf8'));
  expect(messages.filter(({ literal, message }) => literal && !checkClarity(message, { maxSentences: 2, maxWords: 25 }).ok)).toEqual([]);
});
