import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { regressionCommandSha256, resolveEvidenceSettings } from '../../../application/services/EvidenceSettings';
import { GateService } from '../../../application/services/GateService';
import type { WorkflowEngineService } from '../../../application/services/WorkflowEngineService';
import { NodeFileSystemAdapter } from '../../../infrastructure/adapters/NodeFileSystemAdapter';
import { createEngine, design, prepareImplementation, requirements, specBytes, specPathOf, tasks } from '../workflow/evidence-harness';

const FEATURE = 'payments';
const OLDER = 'completed without gates by an older runtime';
const COMPLETED = { identity: 'a'.repeat(64), regression: 'passed', code_review: 'consensus' };
const TASKS = `${tasks}\n## Acceptance regression map\n### Not applicable\n- FR-1.1: not-applicable — a unit test measures it.`;
const caller = (exitCode: number, summary: string) => ({ evidence: { command: 'jest order', exitCode, summary } });
type Json = Record<string, any>;

describe('the phase of a feature after the last task', () => {
  const fileSystem = new NodeFileSystemAdapter();
  let projectRoot: string;
  let engine: WorkflowEngineService;
  const spec = async (): Promise<Json> => JSON.parse(await specBytes(projectRoot, FEATURE));
  const status = () => engine.getFeatureStatus({ projectRoot, featureName: FEATURE });
  const store = (value: Json) => writeFile(specPathOf(projectRoot, FEATURE), `${JSON.stringify(value, null, 2)}\n`);

  async function start(gated: boolean): Promise<void> {
    if (!gated) return prepareImplementation(engine, projectRoot, FEATURE);
    await engine.initializeFeature({ projectRoot, featureName: FEATURE, description: 'x', language: 'en' });
    for (const [phase, content] of [['requirements', requirements], ['design', design], ['tasks', TASKS]] as const) {
      const { artifact } = await engine.submitPhaseArtifact({
        projectRoot, featureName: FEATURE, phase, content, expectedRevision: 0, expectedArtifactSha256: null, ...(phase === 'tasks' ? { reviewTestCases: false } : {}),
      });
      await engine.approve({ projectRoot, featureName: FEATURE, phase, expectedRevision: 1, expectedArtifactSha256: artifact.sha256 });
    }
    await engine.beginImplementation({ projectRoot, featureName: FEATURE });
  }
  const act = (taskNumber: string, action: 'start' | 'record-red' | 'record-green' | 'complete', expectedRevision: number, extra: object = {}) =>
    engine.recordTaskProgress({ projectRoot, featureName: FEATURE, taskNumber, action, expectedRevision, ...extra });
  /** Records both tasks and returns the stored spec before and after the last record. */
  async function finishTasks(): Promise<{ before: Json; after: Json }> {
    await act('1.1', 'start', 0);
    await act('1.1', 'record-red', 1, caller(1, 'Expected: 1 Received: 2'));
    await act('1.1', 'record-green', 2, caller(0, 'pass'));
    await act('1.1', 'complete', 3, { ...caller(0, 'pass'), affectedArtifacts: ['src/order.ts'] });
    await act('1.2', 'start', 4);
    const before = await spec();
    expect(await act('1.2', 'complete', 5, caller(0, 'measured'))).toMatchObject({ taskState: 'completed' });
    return { before, after: await spec() };
  }

  beforeEach(async () => {
    projectRoot = await mkdtemp(path.join(os.tmpdir(), 'sdd-phase-'));
    engine = createEngine(fileSystem, { env: { SDD_EVIDENCE_MODE: 'self-reported' } });
  });
  afterEach(() => rm(projectRoot, { recursive: true, force: true }));

  it.each([[true, 'implementation'], [false, 'implementation-completed']])('should be right after the last record (gated: %s): %s', async (gated, phase) => {
    await start(gated);
    const { before, after } = await finishTasks();
    expect(before.phase).toBe('implementation');
    expect(after.phase).toBe(phase);
    expect(Object.values(after.implementation.tasks as Record<string, Json>).map((task) => task.status)).toEqual(['completed', 'completed']);
    expect(await status()).toMatchObject({ phase, blockers: [], implementation: { completed: 2 } });
    expect(await engine.beginImplementation({ projectRoot, featureName: FEATURE })).toMatchObject({ phase });
  });

  /** Each combination of marker, tasks, completion record, and stored phase, with the phase that a read gives. */
  it.each<[string, { gated: boolean; tasksComplete: boolean; record: boolean; phase: string }, string | 'violation', string[]]>([
    ['gated, open task, implementation', { gated: true, tasksComplete: false, record: false, phase: 'implementation' }, 'implementation', []],
    ['gated, open task, completed phase', { gated: true, tasksComplete: false, record: false, phase: 'implementation-completed' }, 'violation', []],
    ['gated, open task, record, implementation', { gated: true, tasksComplete: false, record: true, phase: 'implementation' }, 'violation', []],
    ['gated, open task, record, completed phase', { gated: true, tasksComplete: false, record: true, phase: 'implementation-completed' }, 'violation', []],
    ['gated, all tasks, implementation', { gated: true, tasksComplete: true, record: false, phase: 'implementation' }, 'implementation', []],
    ['gated, all tasks, completed phase of 7.1.0', { gated: true, tasksComplete: true, record: false, phase: 'implementation-completed' }, 'implementation', [OLDER]],
    ['gated, all tasks, record, implementation', { gated: true, tasksComplete: true, record: true, phase: 'implementation' }, 'violation', []],
    ['gated, all tasks, record, completed phase', { gated: true, tasksComplete: true, record: true, phase: 'implementation-completed' }, 'implementation-completed', []],
    ['gated, all tasks, another phase', { gated: true, tasksComplete: true, record: false, phase: 'tasks-generated' }, 'violation', []],
    ['not gated, open task, implementation', { gated: false, tasksComplete: false, record: false, phase: 'implementation' }, 'implementation', []],
    ['not gated, open task, completed phase', { gated: false, tasksComplete: false, record: false, phase: 'implementation-completed' }, 'violation', []],
    ['not gated, all tasks, implementation', { gated: false, tasksComplete: true, record: false, phase: 'implementation' }, 'violation', []],
    ['not gated, all tasks, completed phase', { gated: false, tasksComplete: true, record: false, phase: 'implementation-completed' }, 'implementation-completed', []],
  ])('should read %s correctly and write nothing', async (_name, { gated, tasksComplete, record, phase }, expected, blockers) => {
    await start(gated);
    const { before, after } = await finishTasks();
    const value = tasksComplete ? after : before;
    // The observation is saved already, so that a read has nothing to write.
    const gates = { ...value.review_gates, observed: { identity: 'unavailable', command_sha256: regressionCommandSha256(resolveEvidenceSettings({}, undefined)), epoch: 1 } };
    await store({ ...value, phase, ...(gated ? { review_gates: { ...gates, ...(record ? { completed: COMPLETED } : {}) } } : {}) });
    const bytes = await specBytes(projectRoot, FEATURE);
    if (expected === 'violation') await expect(status()).rejects.toMatchObject({ code: 'StateInvariantViolation' });
    else expect(await status()).toMatchObject({ phase: expected, currentPhase: expected, blockers });
    expect(await specBytes(projectRoot, FEATURE)).toBe(bytes);
  });

  it('should store the corrected phase at the next gate write', async () => {
    await start(true);
    const { after } = await finishTasks();
    const pass = { argv: ['npm', 'test'], subject: 'unavailable#1', order: 1, implementation_revision: 6 };
    await store({ ...after, phase: 'implementation-completed', review_gates: { ...after.review_gates, regression: { pass, failed_runs: 0 } } });
    expect(await status()).toMatchObject({ blockers: [OLDER] });

    await new GateService(engine, fileSystem).execute({ projectRoot, featureName: FEATURE, action: 'set-command', command: ['npm', 'run', 'e2e'], expectedGateRevision: after.review_gates.revision });
    expect((await spec()).phase).toBe('implementation');
    expect(await status()).toMatchObject({ phase: 'implementation', blockers: [] });
  });
});
