import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gatesStatus, reviewNextAction, statusGuide } from '../../../application/services/GateStatus';
import { guide } from '../../../application/services/GuideCatalog';
import { newCycle } from '../../../application/services/ReviewCycle';
import { initialReviewGates, type CycleFinding, type ReviewCycleRecord, type ReviewGates } from '../../../application/services/ReviewGateState';
import { ReviewRoundService } from '../../../application/services/ReviewRoundService';
import { NodeFileSystemAdapter } from '../../../infrastructure/adapters/NodeFileSystemAdapter';
import { createEngine, exited, prepareImplementation, requirements, ScriptedProcessPort, specBytes, specPathOf } from '../workflow/evidence-harness';

const sha = 'a'.repeat(64);
const record = (revision: number) => ({ generated: revision > 0, approved: false, revision, artifactSha256: revision > 0 ? sha : undefined, validation: { status: 'passed' as const, blockers: [] } });
const approvals = { requirements: record(2), design: record(0), tasks: record(0) };
const gatesWith = (cycle: Partial<ReviewCycleRecord>): ReviewGates => ({ ...initialReviewGates(), revision: 9, cycles: { requirements: [{ ...newCycle(1), rounds: 2, subject: `2:${sha}`, ...cycle }] } });
const finding = (state: CycleFinding['state'], base = '2'): CycleFinding => ({ by: 'a', owner: 'a', kind: 'blocking', state, round: 1, since: 1, base });
const ask = { kind: 'request-approval' as const, phase: 'requirements' as const };

describe('GateStatus for a spec phase', () => {
  it.each<[string, Partial<ReviewCycleRecord>, string, Parameters<typeof guide>[0]]>([
    ['not-started', { state: 'not-started', rounds: 0 }, 'request-approval', 'round'],
    ['in-review', { state: 'in-review' }, 'review-round', 'respond'],
    ['in-review with an open round', { state: 'in-review', round_open: true }, 'review-round', 'dispatch'],
    ['awaiting-choice', { state: 'awaiting-choice', unavailable: ['a'] }, 'review-choice', 'choice'],
    ['consensus', { state: 'consensus' }, 'request-approval', 'approval'],
    ['consensus of an earlier revision', { state: 'consensus', subject: `1:${sha}` }, 'review-round', 'respond'],
    ['consensus of an earlier revision after round 5', { state: 'consensus', rounds: 5, subject: `1:${sha}` }, 'review-decision', 'decision'],
    ['escalated', { state: 'escalated' }, 'review-decision', 'decision'],
    ['human-decided', { state: 'human-decided' }, 'request-approval', 'approval'],
    ['human-decided with a fix that is not made', { state: 'human-decided', findings: { F1: finding('required') } }, 'revise-phase', 'revise'],
    ['human-decided with a later revision', { state: 'human-decided', findings: { F1: finding('required', '1') } }, 'request-approval', 'approval'],
  ])('gives the next action and the guide for %s', (_name, cycle, kind, key) => {
    const gates = gatesWith(cycle);
    const action = reviewNextAction(ask, gates, approvals);
    expect(action).toEqual({ kind, phase: 'requirements' });
    expect(statusGuide(action, gates, approvals)).toBe(guide(key));
  });

  it('puts the review before the test-case review, and keeps every other action', () => {
    const tasks = { kind: 'review-test-cases' as const, phase: 'tasks' as const };
    const withTasks = { ...approvals, tasks: record(1) };
    const cycles = (state: ReviewCycleRecord['state']): ReviewGates => ({ ...initialReviewGates(), cycles: { tasks: [{ ...newCycle(1), state, rounds: 1, subject: `1:${sha}` }] } });
    expect(reviewNextAction(tasks, cycles('in-review'), withTasks)).toEqual({ kind: 'review-round', phase: 'tasks' });
    expect(reviewNextAction(tasks, cycles('consensus'), withTasks)).toBe(tasks);
    for (const action of [{ kind: 'submit-phase', phase: 'design' as const }, { kind: 'revise-phase', phase: 'requirements' as const }, { kind: 'start-implementation' }, { kind: 'complete' }]) {
      expect(reviewNextAction(action, gatesWith({ state: 'escalated' }), approvals)).toBe(action);
    }
    expect(statusGuide({ kind: 'submit-phase', phase: 'tasks' }, initialReviewGates(), approvals)).toBe(guide('tasks'));
    expect(statusGuide({ kind: 'submit-phase', phase: 'design' }, initialReviewGates(), approvals)).toBe(guide('round'));
    expect(statusGuide({ kind: 'select-task' }, initialReviewGates(), approvals)).toBe(guide('implement'));
  });

  it('counts the open work of the current cycle of each phase', () => {
    const gates = gatesWith({ state: 'in-review', findings: { F1: finding('open'), F2: finding('required'), F3: finding('noted'), F4: finding('resolved') } });
    gates.cycles.requirements = [{ ...newCycle(1), abandoned: true }, { ...(gates.cycles.requirements?.[0] as ReviewCycleRecord), cycle: 2 }];
    expect(gatesStatus(gates, approvals)).toEqual({
      requirements: { cycle: 2, round: 2, limit: 5, state: 'in-review', roundOpen: false, openFindings: 1, requiredFixes: 1 },
      design: { cycle: 1, round: 0, limit: 5, state: 'not-started', roundOpen: false, openFindings: 0, requiredFixes: 0 },
      tasks: { cycle: 1, round: 0, limit: 5, state: 'not-started', roundOpen: false, openFindings: 0, requiredFixes: 0 },
      gateRevision: 9,
    });
  });
});

describe('status and task progress of the engine', () => {
  let projectRoot: string;
  const fileSystem = new NodeFileSystemAdapter();
  beforeEach(async () => { projectRoot = await mkdtemp(path.join(os.tmpdir(), 'sdd-gate-status-')); });
  afterEach(async () => rm(projectRoot, { recursive: true, force: true }));

  it('shows the gates, the next action, and a damaged record of one feature, and writes nothing', async () => {
    const engine = createEngine(fileSystem);
    const service = new ReviewRoundService(engine, fileSystem);
    const featureName = 'payments';
    await engine.initializeFeature({ projectRoot, featureName, description: 'Govern checkout', language: 'en' });
    const status = () => engine.getFeatureStatus({ projectRoot, featureName });
    expect(await status()).toMatchObject({ nextAction: { kind: 'submit-phase', phase: 'requirements' }, guide: guide('round'), gates: { gateRevision: 0, requirements: { state: 'not-started' } } });
    await engine.submitPhaseArtifact({ projectRoot, featureName, phase: 'requirements', content: requirements, expectedRevision: 0, expectedArtifactSha256: null });
    await service.execute({ projectRoot, featureName, type: 'requirements', action: 'open', expectedGateRevision: 0, authors: [{ model: 'x', source: 'human' }], reviewers: [{ name: 'neon-4', model: 'y' }] });

    const before = await specBytes(projectRoot, featureName);
    expect(await status()).toMatchObject({ nextAction: { kind: 'review-round', phase: 'requirements' }, blockers: [], guide: guide('dispatch'), gates: { gateRevision: 1, requirements: { round: 1, roundOpen: true } } });
    const file = 'review/rounds/requirements-c1-001-input.json';
    await writeFile(path.join(path.dirname(specPathOf(projectRoot, featureName)), file), '{}');
    const damaged = await status();
    expect(damaged.blockers).toEqual([expect.stringContaining(file)]);
    expect(damaged.gates).toMatchObject({ requirements: { round: 1 } });
    // The list of all features shows the stored state and reads no record.
    expect((await engine.listFeatureStatuses({ projectRoot })).features[0]).toMatchObject({ blockers: [], gates: { requirements: { round: 1 } } });
    expect(await specBytes(projectRoot, featureName)).toBe(before);
  });

  it('gives a guide with task progress only for a gated feature', async () => {
    const engine = createEngine(fileSystem, { port: new ScriptedProcessPort([exited('Expected: 1\nReceived: 2', 1)]) });
    const start = (featureName: string) => engine.recordTaskProgress({ projectRoot, featureName, taskNumber: '1.1', action: 'start', expectedRevision: 0 });
    await prepareImplementation(engine, projectRoot, 'older');
    expect(await start('older')).not.toHaveProperty('guide');
    expect(await engine.getFeatureStatus({ projectRoot, featureName: 'older' })).not.toHaveProperty('gates');
    expect(await engine.getFeatureStatus({ projectRoot, featureName: 'older' })).not.toHaveProperty('guide');

    // The same feature with the gated marker.
    const raw = JSON.parse(await specBytes(projectRoot, 'older'));
    await writeFile(specPathOf(projectRoot, 'older'), JSON.stringify({ ...raw, review_gates: initialReviewGates() }));
    const red = await engine.recordTaskProgress({ projectRoot, featureName: 'older', taskNumber: '1.1', action: 'record-red', expectedRevision: 1, run: { argv: ['node', 'x.js'] } });
    expect(red).toMatchObject({ taskState: 'red-observed', guide: guide('implement') });
    expect(await engine.getFeatureStatus({ projectRoot, featureName: 'older' })).toMatchObject({ guide: guide('implement'), gates: { tasks: { state: 'not-started' } } });
  });
});
