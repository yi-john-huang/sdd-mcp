import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AuthorResponse } from '../../../application/services/ReviewCycle';
import { ReviewRoundService, type ReviewRoundRequest, type ReviewRoundResult } from '../../../application/services/ReviewRoundService';
import type { WorkflowEngineService } from '../../../application/services/WorkflowEngineService';
import type { GovernanceError } from '../../../application/services/WorkflowErrors';
import { NodeFileSystemAdapter } from '../../../infrastructure/adapters/NodeFileSystemAdapter';
import { createEngine, requirements, specBytes, specPathOf } from '../workflow/evidence-harness';

const FEATURE = 'payments';
const authors = [{ model: 'claude-opus-5-6', source: 'session' as const }];
const astra = { name: 'astra-6-3', provider: 'codex', model: 'gpt-6.3-astra' };
const neon = { name: 'neon-4', provider: 'antigravity', model: 'gemini-4-neon' };
const sol = { name: 'sol-6', provider: 'codex', model: 'gpt-6-sol' };
const blocking = (id: string, overrides: Record<string, unknown> = {}) => ({ id, class: 'blocking', location: 'FR-1', statement: `Statement of ${id}.`, proposed_change: 'Change it.', ...overrides });
const dispute = (finding: string, reason = 'It is in FR-1.'): AuthorResponse => ({ finding, response: 'disputed', reason });

describe('ReviewRoundService: human actions', () => {
  let projectRoot: string;
  let engine: WorkflowEngineService;
  let service: ReviewRoundService;
  let current: { revision: number; sha: string | null };
  const fileSystem = new NodeFileSystemAdapter();
  const folder = () => path.dirname(specPathOf(projectRoot, FEATURE));
  const spec = async () => JSON.parse(await specBytes(projectRoot, FEATURE));
  const cycles = async () => (await spec()).review_gates.cycles.requirements;
  const cycle = async () => (await cycles()).at(-1);
  const lastEvent = async () => JSON.parse(await readFile(path.join(folder(), (await cycle()).events.at(-1).file), 'utf8'));

  async function submit(content: string): Promise<string | undefined> {
    const result = await engine.submitPhaseArtifact({ projectRoot, featureName: FEATURE, phase: 'requirements', content, expectedRevision: current.revision, expectedArtifactSha256: current.sha });
    current = { revision: result.revision, sha: result.artifact.sha256 };
    return result.guide;
  }
  const call = async (action: string, fields: Partial<ReviewRoundRequest> = {}): Promise<ReviewRoundResult> => service.execute({
    projectRoot, featureName: FEATURE, type: 'requirements', action, expectedGateRevision: (await spec()).review_gates.revision, ...fields,
  });
  const open = (responses: AuthorResponse[] = [], reviewers?: ReviewRoundRequest['reviewers']) => call('open', { authors, responses, ...(reviewers ? { reviewers } : {}) });
  async function record(verdicts: Record<string, Record<string, unknown> | string>): Promise<ReviewRoundResult> {
    const { rounds } = await cycle();
    return call('record', {
      verdicts: Object.entries(verdicts).map(([reviewer, value]) => (typeof value === 'string' ? { reviewer, unavailable: value, reason: 'run-failed' } : {
        reviewer, verdict: JSON.stringify({ reviewer, type: 'requirements', round: rounds, subject: { revision: current.revision, artifact_sha256: current.sha }, result: 'approve', complete: true, findings: [], answers: [], ...value }),
      })),
    });
  }
  const reject = (...findings: unknown[]) => ({ result: 'reject', findings });
  async function refused(run: () => Promise<unknown>): Promise<GovernanceError> {
    const before = [await specBytes(projectRoot, FEATURE), await readdir(path.join(folder(), 'review', 'rounds')).catch(() => [])];
    let error: unknown;
    try { await run(); } catch (caught) { error = caught; }
    expect([await specBytes(projectRoot, FEATURE), await readdir(path.join(folder(), 'review', 'rounds')).catch(() => [])]).toEqual(before);
    expect(error).toBeInstanceOf(Error);
    return error as GovernanceError;
  }
  /** astra-6-3 rejects in round 1 with one finding, and is unavailable in round 2. */
  async function waiting(): Promise<void> {
    await open([], [astra, neon]);
    await record({ 'astra-6-3': reject(blocking('A')), 'neon-4': {} });
    await open([dispute('F1')]);
    await record({ 'astra-6-3': 'quota' });
  }

  beforeEach(async () => {
    projectRoot = await mkdtemp(path.join(os.tmpdir(), 'sdd-human-'));
    engine = createEngine(fileSystem);
    service = new ReviewRoundService(engine, fileSystem);
    current = { revision: 0, sha: null };
    await engine.initializeFeature({ projectRoot, featureName: FEATURE, description: 'Govern checkout', language: 'en' });
    await submit(requirements);
  });
  afterEach(async () => rm(projectRoot, { recursive: true, force: true }));

  it('names every action that a round needs', async () => {
    const error = await refused(() => call('close'));
    expect(error.message).toBe('The action close is not known. Use one of open, record, choose, stop, decide, follow-up, respond, confirm, advise-open, advise-record, start-cycle, summary.');
  });

  it.each<[string, Record<string, unknown>]>([
    ['an unknown key', { decisions: [{ finding: 'F1', decision: 'overruled', extra: 1 }] }],
    ['a wrong type', { decisions: [{ finding: 1, decision: 'overruled' }] }],
    ['an unknown decision', { decisions: [{ finding: 'F1', decision: 'maybe' }] }],
    ['a replacement with no model', { entries: [{ reviewer: 'astra-6-3', action: 'replace', replacement: { name: 'sol-6' } }] }],
    ['a list that is not a list', { responses: 'F1' }],
  ])('rejects %s in a list', async (_name, fields) => {
    expect(await refused(() => call('decide', fields as never))).toMatchObject({ code: 'InvalidParams', message: expect.stringMatching(/^The field (?:decisions|entries|responses)/) });
  });

  it('names the same next step in the submission as in the status, in each state of the cycle', async () => {
    const status = async () => (await engine.getFeatureStatus({ projectRoot, featureName: FEATURE })).guide;
    let text = requirements;
    const resubmit = async (section: string) => {
      expect(await submit(text = `${text}\n`)).toContain(`"${section}"`);
      expect(await status()).toContain(`"${section}"`);
    };
    await resubmit('Spec review round');
    await open([], [astra]);
    await record({ 'astra-6-3': reject(blocking('A')) });
    await resubmit('Author responses');
    await call('stop');
    await resubmit('Human decision');
    await call('decide', { decisions: [{ finding: 'F1', decision: 'must-change' }] });
    await resubmit('Approval question');
    expect(await submit('# Draft')).toContain('"Revise a draft"');
  });

  it('stores a choice to keep, to replace, and to drop a reviewer', async () => {
    await waiting();
    expect(await call('choose', { choice: 'continue', entries: [{ reviewer: 'astra-6-3', action: 'keep' }] })).toMatchObject({ state: 'in-review', round: 2 });
    expect(await lastEvent()).toMatchObject({ kind: 'choice', at: expect.any(String), data: { decider: 'human', choice: 'continue', subject: `1:${current.sha}`, entries: [{ reviewer: 'astra-6-3', action: 'keep' }] } });

    await open([dispute('F1')]);
    await record({ 'astra-6-3': 'quota' });
    expect(await call('choose', { choice: 'continue', entries: [{ reviewer: 'astra-6-3', action: 'replace', ...{ replacement: sol } }] })).toMatchObject({ state: 'in-review', openFindings: 1 });
    expect((await lastEvent()).data.entries).toEqual([{ reviewer: 'astra-6-3', action: 'replace', replacement: sol }]);
    const opened = await open([dispute('F1')]);
    expect(opened.handoffs?.map(({ reviewer }) => reviewer)).toEqual(['sol-6']);

    await record({ 'sol-6': 'quota' });
    const drop = { choice: 'continue' as const, entries: [{ reviewer: 'sol-6', action: 'drop' as const }] };
    expect(await refused(() => call('choose', drop))).toMatchObject({ code: 'InvalidParams', details: { finding: 'F1' } });
    expect(await refused(() => call('choose', { ...drop, decisions: [{ finding: 'F1', decision: 'overruled' }, { finding: 'F9', decision: 'overruled' }] }))).toMatchObject({ code: 'InvalidParams' });
    expect(await call('choose', { ...drop, decisions: [{ finding: 'F1', decision: 'overruled', reason: 'Not needed.' }] })).toMatchObject({ state: 'consensus' });
    expect((await lastEvent()).data.entries).toEqual([{ reviewer: 'sol-6', action: 'drop', decisions: [{ finding: 'F1', decision: 'overruled', reason: 'Not needed.' }] }]);
  });

  it('stores a choice to decide, a stop, and a decision with its reason, subject, and content', async () => {
    await waiting();
    expect(await refused(() => call('choose', {}))).toMatchObject({ code: 'InvalidParams' });
    expect(await call('choose', { choice: 'decide' })).toMatchObject({ state: 'escalated' });
    expect(await refused(() => call('decide', { decisions: [] }))).toMatchObject({ code: 'InvalidParams', details: { finding: 'F1' } });
    expect(await call('decide', { decisions: [{ finding: 'F1', decision: 'must-change', reason: 'Add the limit.' }], directed: ['Shorten FR-1.'] })).toMatchObject({ state: 'human-decided', openFindings: 0, requiredFixes: 1 });
    expect(await lastEvent()).toMatchObject({
      kind: 'decision', data: { decider: 'human', source: 'decide', subject: `1:${current.sha}`, decisions: [{ finding: 'F1', decision: 'must-change', reason: 'Add the limit.', base: '1' }], directed: [{ text: 'Shorten FR-1.' }] },
    });
    expect((await lastEvent()).data.directed[0]).not.toHaveProperty('id');
  });

  it('stops before round 1, also when the revision is not valid', async () => {
    await submit('# Draft');
    expect(await call('stop')).toMatchObject({ cycle: 1, round: 0, state: 'escalated' });
    expect((await lastEvent()).data).toMatchObject({ choice: 'stop', decider: 'human' });
    expect(await refused(() => call('stop'))).toMatchObject({ code: 'ReviewCycleClosed' });
  });

  it('stores responses outside a round', async () => {
    await open([], [astra]);
    await record({ 'astra-6-3': reject(blocking('A'), blocking('B', { class: 'suggestion' })) });
    await call('respond', { responses: [{ finding: 'F2', response: 'declined', reason: 'Later.' }] });
    const { response_files: [file] } = (await lastEvent()).data;
    expect(JSON.parse(await readFile(path.join(folder(), file), 'utf8')).data.responses).toEqual([{ finding: 'F2', response: 'declined', reason: 'Later.' }]);
    await call('stop');
    await call('decide', { decisions: [{ finding: 'F1', decision: 'must-change' }] });
    expect(await refused(() => call('respond', { responses: [{ finding: 'F1', response: 'fixed' }] }))).toMatchObject({ code: 'ReviewResponseMissing' });
    await submit(`${requirements}\n`);
    expect(await call('respond', { responses: [{ finding: 'F1', response: 'fixed' }] })).toMatchObject({ state: 'human-decided', requiredFixes: 0 });
  });

  it('starts a new cycle with the instruction of the human', async () => {
    await open([], [astra]);
    await record({ 'astra-6-3': {} });
    expect(await refused(() => call('start-cycle'))).toMatchObject({ code: 'InvalidParams' });
    expect(await call('start-cycle', { instruction: 'Review again with a new model.' })).toMatchObject({ cycle: 2, round: 0, state: 'not-started' });
    expect(await lastEvent()).toMatchObject({ kind: 'start', cycle: 2, n: 1, data: { decider: 'human', instruction: 'Review again with a new model.' } });
    expect((await cycles())[0]).toMatchObject({ cycle: 1, state: 'consensus' });
    expect(await open([], [neon])).toMatchObject({ cycle: 2, round: 1 });
  });

  it('permits only a new cycle when a record is damaged, also with an open round', async () => {
    await waiting();
    await call('choose', { choice: 'continue', entries: [{ reviewer: 'astra-6-3', action: 'keep' }] });
    await open([dispute('F1')]);
    const damaged = path.join(folder(), 'review', 'rounds', 'requirements-c1-002-verdicts.json');
    await writeFile(damaged, `${await readFile(damaged, 'utf8')} `);
    const bytes = await readFile(damaged, 'utf8');
    for (const [action, fields] of [['open', { authors }], ['record', { verdicts: [] }], ['choose', { choice: 'decide' }], ['stop', {}], ['decide', { decisions: [] }], ['respond', { responses: [] }], ['summary', {}]] as const) {
      expect(await refused(() => call(action, fields as never))).toMatchObject({ code: 'ReviewRoundConflict' });
    }
    expect(await call('start-cycle', { instruction: 'Start again.' })).toMatchObject({ cycle: 2, state: 'not-started' });
    expect((await cycles()).map(({ cycle: number, abandoned }: { cycle: number; abandoned?: boolean }) => [number, abandoned])).toEqual([[1, true], [2, undefined]]);
    expect(await readFile(damaged, 'utf8')).toBe(bytes);
    expect(await open([], [neon])).toMatchObject({ cycle: 2, round: 1 });
  });

  it('refuses an event file above 4 MiB', async () => {
    await call('stop');
    const directed = Array.from({ length: 4_300 }, () => 'x'.repeat(1_000));
    expect(await refused(() => call('decide', { decisions: [], directed }))).toMatchObject({ code: 'InvalidParams', message: expect.stringContaining('4 MiB') });
  });

  it('summarizes the open work, the verdicts, and the suggestions with no write', async () => {
    const long = 'z'.repeat(400);
    await open([], [astra, neon]);
    await record({ 'astra-6-3': reject(blocking('A', { statement: long })), 'neon-4': { findings: [blocking('B', { class: 'suggestion' })] } });
    await open([dispute('F1', 'First.')]);
    await record({ 'astra-6-3': { result: 'reject', answers: [{ finding: 'F1', answer: 'maintained' }] } });
    await open([dispute('F1', 'Second.')]);
    await record({ 'astra-6-3': 'quota' });
    await call('choose', { choice: 'decide' });
    const before = await specBytes(projectRoot, FEATURE);
    const summary = await call('summary', { expectedGateRevision: undefined });
    expect(await specBytes(projectRoot, FEATURE)).toBe(before);
    expect(summary).toMatchObject({
      state: 'escalated', round: 3, escalation: 'human-choice', openFindings: 1,
      findings: [{
        id: 'F1', reviewer: 'astra-6-3', kind: 'blocking', state: 'open', roundsOpen: 3, response: { response: 'disputed', reason: 'Second.' },
        path: '.spec/specs/payments/review/rounds/requirements-c1-002-verdicts.json',
      }],
      suggestions: [{ id: 'F2', reviewer: 'neon-4', kind: 'suggestion', statement: 'Statement of B.', response: 'listed' }],
      results: [
        { round: 1, reviewer: 'astra-6-3', model: 'gpt-6.3-astra', result: 'reject' }, { round: 1, reviewer: 'neon-4', model: 'gemini-4-neon', result: 'approve' },
        { round: 2, reviewer: 'astra-6-3', result: 'reject' }, { round: 3, reviewer: 'astra-6-3', result: 'unavailable', detail: 'quota' },
      ],
    });
    expect(summary.findings?.[0]?.statement).toBe('z'.repeat(300));
  });

  it('summarizes a phase with no cycle, and a consensus that a new revision ended', async () => {
    expect(await call('summary')).toMatchObject({ cycle: 1, round: 0, state: 'not-started', findings: [], suggestions: [], results: [] });
    await open([], [astra]);
    await record({ 'astra-6-3': {} });
    await submit(`${requirements}\n`);
    expect(await call('summary')).toMatchObject({ state: 'in-review', openFindings: 0 });
    expect((await cycle()).state).toBe('consensus');
  });
});
