import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AuthorResponse } from '../../../application/services/ReviewCycle';
import { ReviewRoundService, type ReviewRoundRequest, type ReviewRoundResult } from '../../../application/services/ReviewRoundService';
import type { WorkflowEngineService } from '../../../application/services/WorkflowEngineService';
import type { GovernanceError } from '../../../application/services/WorkflowErrors';
import { NodeFileSystemAdapter } from '../../../infrastructure/adapters/NodeFileSystemAdapter';
import { createEngine, specBytes, specPathOf } from '../workflow/evidence-harness';
import { makeLegacy } from './gated-project';

const FEATURE = 'payments';
const AUTHOR = { model: 'claude-opus-5-6', source: 'session' as const };
const astra = { name: 'astra-6-3', provider: 'codex', model: 'gpt-6.3-astra' };
const neon = { name: 'neon-4', provider: 'antigravity', model: 'gemini-4-neon' };
const section = (number: number, text: string): string => [
  `### FR-${number}: Checkout`, `**Objective:** ${text}`, '**EARS Specification:** WHEN a cart is valid, THE system SHALL create an order.', '**Acceptance Criteria:** 1. A persisted order is returned.',
].join('\n');
/** Three sections; the text of each one can change. */
const artifact = (one = 'a', two = 'b', three = 'c'): string => ['# Requirements', section(1, one), section(2, two), section(3, three)].join('\n');

const blocking = (id: string, overrides: Record<string, unknown> = {}) => ({ id, class: 'blocking', location: 'FR-2', statement: `Statement of ${id}.`, proposed_change: `Change for ${id}.`, ...overrides });
const dispute = (finding: string, reason = 'It is in FR-1.'): AuthorResponse => ({ finding, response: 'disputed', reason });
const fixed = (finding: string): AuthorResponse => ({ finding, response: 'fixed' });

/** The rules of version 7.2.1, which a cycle that started with that version keeps. */
describe('ReviewRoundService: later rounds of a cycle of version 7.2.1', () => {
  let projectRoot: string;
  let engine: WorkflowEngineService;
  let service: ReviewRoundService;
  let current: { revision: number; sha: string | null };
  const fileSystem = new NodeFileSystemAdapter();
  const spec = async () => JSON.parse(await specBytes(projectRoot, FEATURE));
  const cycle = async () => (await spec()).review_gates.cycles.requirements[0];

  async function submit(content: string): Promise<void> {
    const result = await engine.submitPhaseArtifact({ projectRoot, featureName: FEATURE, phase: 'requirements', content, expectedRevision: current.revision, expectedArtifactSha256: current.sha });
    expect(result.validation.status).toBe('passed');
    current = { revision: result.revision, sha: result.artifact.sha256 };
  }
  const call = async (action: string, fields: Partial<ReviewRoundRequest>): Promise<ReviewRoundResult> => service.execute({
    projectRoot, featureName: FEATURE, type: 'requirements', action, expectedGateRevision: (await spec()).review_gates.revision, ...fields,
  });
  const open = (responses: AuthorResponse[] = [], fields: Partial<ReviewRoundRequest> = {}) => call('open', { authors: [AUTHOR], responses, ...fields });
  const first = () => open([], { reviewers: [astra, neon] });
  async function record(verdicts: Record<string, Record<string, unknown> | string>): Promise<ReviewRoundResult> {
    const { rounds } = await cycle();
    return call('record', {
      verdicts: Object.entries(verdicts).map(([reviewer, value]) => (typeof value === 'string' ? { reviewer, unavailable: value } : {
        reviewer, verdict: JSON.stringify({ reviewer, type: 'requirements', round: rounds, subject: { revision: current.revision, artifact_sha256: current.sha }, result: 'approve', findings: [], answers: [], ...value }),
      })),
    });
  }
  const reject = (...findings: unknown[]) => ({ result: 'reject', findings });
  const answer = (finding: string, value: string, extra: Record<string, unknown> = {}) => ({ answers: [{ finding, answer: value }], ...(value === 'maintained' ? { result: 'reject' } : {}), ...extra });
  async function input(position = -1) {
    const { file } = (await cycle()).events.filter(({ kind }: { kind: string }) => kind === 'input').at(position);
    const { data } = JSON.parse(await readFile(path.join(path.dirname(specPathOf(projectRoot, FEATURE)), file), 'utf8'));
    return { ...data, of: (name: string) => data.reviewers.find((reviewer: { name: string }) => reviewer.name === name) };
  }
  async function refused(run: () => Promise<unknown>): Promise<GovernanceError> {
    const before = await specBytes(projectRoot, FEATURE);
    let error: unknown;
    try { await run(); } catch (caught) { error = caught; }
    expect(await specBytes(projectRoot, FEATURE)).toBe(before);
    expect(error).toBeInstanceOf(Error);
    return error as GovernanceError;
  }

  beforeEach(async () => {
    projectRoot = await mkdtemp(path.join(os.tmpdir(), 'sdd-later-'));
    engine = createEngine(fileSystem);
    service = new ReviewRoundService(engine, fileSystem);
    current = { revision: 0, sha: null };
    await engine.initializeFeature({ projectRoot, featureName: FEATURE, description: 'Govern checkout', language: 'en' });
    await submit(artifact());
    await first();
    await makeLegacy(specPathOf(projectRoot, FEATURE), 'requirements');
  });
  afterEach(async () => rm(projectRoot, { recursive: true, force: true }));

  it('stores the statement of each open finding with the response of the author', async () => {
    await record({ 'astra-6-3': {}, 'neon-4': reject(blocking('A'), blocking('B', { class: 'suggestion' })) });
    const result = await open([dispute('F1', 'It is in FR-1.')]);
    expect(result.handoffs?.map(({ reviewer }) => reviewer)).toEqual(['neon-4']);
    const round = await input();
    expect(round.of('neon-4').findings).toEqual([{
      id: 'F1', by: 'neon-4', kind: 'blocking', round: 1, place: 'FR-2', statement: 'Statement of A.', proposed_change: 'Change for A.', response: 'disputed', reason: 'It is in FR-1.',
    }]);
    expect(round.of('astra-6-3')).toMatchObject({ dispatch: 'carried-over', findings: [] });
    expect(result.handoffs?.[0]?.text).toContain('F1');
    expect(result.handoffs?.[0]?.text).not.toContain('Statement of A');
    expect((await cycle()).findings.F2).toMatchObject({ state: 'noted', response: 'listed' });
  });

  it('gives each reviewer the sections that changed since its own last valid verdict', async () => {
    await record({ 'astra-6-3': 'no answer', 'neon-4': reject(blocking('A')) });
    // The human keeps the reviewer; task 3.3 adds this action to the tool.
    const raw = await spec();
    const stored = raw.review_gates.cycles.requirements[0];
    stored.state = 'in-review';
    delete stored.unavailable;
    await fileSystem.writeFile(specPathOf(projectRoot, FEATURE), `${JSON.stringify(raw, null, 2)}\n`);

    await submit(artifact('a', 'changed'));
    const second = await open([fixed('F1')]);
    let round = await input();
    expect(round.of('neon-4')).toMatchObject({ first: false, comparison: 'available', changed: ['FR-2'] });
    expect(round.of('astra-6-3')).toMatchObject({ first: true, comparison: 'none' });
    expect(round.of('astra-6-3')).not.toHaveProperty('changed');
    expect(second.handoffs?.[1]?.text).toMatch(/Changed parts:\n- FR-2$/);
    await record({ 'astra-6-3': reject(blocking('C', { location: 'FR-3' })), 'neon-4': answer('F1', 'resolved') });

    await submit(artifact('a', 'changed', 'fixed'));
    await open([fixed('F2')]);
    round = await input();
    expect([round.of('neon-4').changed, round.of('astra-6-3').changed]).toEqual([['FR-3'], ['FR-3']]);
  });

  it('needs a late reason for a new blocking finding outside the changed sections', async () => {
    await record({ 'astra-6-3': {}, 'neon-4': reject(blocking('A')) });
    await submit(artifact('a', 'changed'));
    await open([fixed('F1')]);
    const late = (extra: Record<string, unknown> = {}) => ({ ...answer('F1', 'resolved'), ...reject(blocking('B', { location: 'FR-3', ...extra })) });
    const result = await record({ 'astra-6-3': reject(blocking('D', { location: 'line:7' })), 'neon-4': late() });
    expect(result).toMatchObject({ state: 'awaiting-choice', verdicts: [{ status: 'reject', findings: ['F2'] }, { status: 'unavailable', code: 'missing-late-reason' }] });
  });

  it('accepts a late finding with a reason', async () => {
    await record({ 'astra-6-3': {}, 'neon-4': reject(blocking('A')) });
    await submit(artifact('a', 'changed'));
    await open([fixed('F1')]);
    const result = await record({ 'astra-6-3': {}, 'neon-4': { ...answer('F1', 'resolved'), ...reject(blocking('B', { location: 'FR-3', late_reason: 'I read it again.' })) } });
    expect(result).toMatchObject({ state: 'in-review', openFindings: 1, verdicts: [{ status: 'approve' }, { status: 'reject', findings: ['F2'] }] });
  });

  it('proves no change when the artifact has no section index', async () => {
    await record({ 'astra-6-3': {}, 'neon-4': reject(blocking('A')) });
    const many = Array.from({ length: 5_001 }, (_, number) => `## Note ${number}`).join('\n');
    await submit(`${artifact('a', 'changed')}\n${many}`);
    const result = await open([fixed('F1')]);
    const round = await input();
    expect(round).not.toHaveProperty('section_index');
    expect(round.of('neon-4')).toMatchObject({ comparison: 'unavailable' });
    expect(result.handoffs?.[1]?.text).toContain('cannot be proven');
    const answers = answer('F1', 'resolved');
    const recorded = await record({ 'astra-6-3': reject(blocking('D', { location: 'line:7' })), 'neon-4': { ...answers, ...reject(blocking('B', { location: 'line:9', late_reason: 'Seen late.' })) } });
    expect(recorded.verdicts).toEqual([{ reviewer: 'astra-6-3', status: 'unavailable', code: 'missing-late-reason', detail: expect.any(String) }, { reviewer: 'neon-4', status: 'reject', findings: ['F2'] }]);
  });

  it('keeps the approval of a reviewer that lost its independence out of the consensus', async () => {
    await record({ 'astra-6-3': {}, 'neon-4': reject(blocking('A')) });
    const result = await open([dispute('F1')], { authors: [AUTHOR, { model: 'openai/gpt-6.3-astra', source: 'orchestrator' }] });
    expect(result).toMatchObject({ handoffs: [{ reviewer: 'neon-4' }], excluded: [{ name: 'astra-6-3', reason: 'not independent' }] });
    expect((await input()).of('astra-6-3')).toMatchObject({ dispatch: 'not-independent' });
    expect(await record({ 'neon-4': answer('F1', 'withdrawn') })).toMatchObject({ state: 'awaiting-choice' });
  });

  it('refuses a wrong response, new reviewers, and round 6, with no change', async () => {
    await record({ 'astra-6-3': {}, 'neon-4': reject(blocking('A')) });
    expect(await refused(() => open())).toMatchObject({ code: 'ReviewResponseMissing', details: { finding: 'F1' } });
    expect(await refused(() => open([fixed('F1')]))).toMatchObject({ code: 'ReviewResponseMissing', details: { finding: 'F1', rule: 'fixed needs a new revision' } });
    expect(await refused(() => open([dispute('F1')], { reviewers: [neon] }))).toMatchObject({ code: 'InvalidParams' });
    for (let round = 2; round <= 5; round += 1) {
      await open([dispute('F1')]);
      expect((await input()).of('neon-4').findings[0].round).toBe(1);
      await record({ 'neon-4': answer('F1', 'maintained') });
    }
    expect(await cycle()).toMatchObject({ state: 'escalated', rounds: 5 });
    expect(await refused(() => open([dispute('F1')]))).toMatchObject({ code: 'ReviewRoundLimitReached' });
    await submit(artifact('a', 'changed'));
    expect(await refused(() => open([fixed('F1')]))).toMatchObject({ code: 'ReviewRoundLimitReached' });
  });
});
