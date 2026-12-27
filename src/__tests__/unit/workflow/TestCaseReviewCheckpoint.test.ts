import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ContextCompactionService } from '../../../application/services/ContextCompactionService';
import { WorkflowEngineService } from '../../../application/services/WorkflowEngineService';
import { NodeFileSystemAdapter } from '../../../infrastructure/adapters/NodeFileSystemAdapter';

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

const REQUIREMENTS = [
  '# Requirements',
  '### FR-1: Review checkpoint',
  '**Objective:** Enforce test-case review before task approval.',
  '**EARS Specification:** WHEN review is required, THE system SHALL block task approval until reviewed.',
  '**Acceptance Criteria:** 1. Task approval waits for review.',
].join('\n');

const DESIGN = [
  '# Design',
  '## Requirements Traceability', 'FR-1',
  '## Architecture and Data Flow', 'Checks checkpoint state in spec.json.',
  '## Components and Interfaces', 'WorkflowEngineService enforces the gate.',
  '## Failure Handling', 'Rejects approval with PhaseNotApproved.',
  '## Verification', 'Run TestCaseReviewCheckpoint.test.ts.',
  '### D-1: Checkpoint enforcement',
  '**Covers:** FR-1',
  '**Decision:** Check reviewed revision and artifact hash.',
  '**Failure behavior:** Throw PhaseNotApproved.',
  '**Verification:** Exercise approve() directly.',
].join('\n');

const TASKS = [
  '# Tasks',
  '### 1.1 Enforce review gate before tasks approval',
  '**Covers:** FR-1, D-1',
  '**Dependencies:** none',
  '**TDD:** required',
  '**Affected artifacts:** src/application/services/WorkflowEngineService.ts',
  '**Acceptance criteria:** 1. Rejects unreviewed tasks and accepts reviewed tasks.',
  '**Verification:** npx jest src/__tests__/unit/workflow/TestCaseReviewCheckpoint.test.ts',
].join('\n');

interface Fixture {
  projectRoot: string;
  featureName: string;
  tasksSha: string;
  engine: WorkflowEngineService;
}

async function createFixture(options: { reviewRequired: boolean; reviewed: boolean }): Promise<Fixture> {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'sdd-checkpoint-'));
  const featureName = 'checkout-flow';
  const featureRoot = path.join(projectRoot, '.spec', 'specs', featureName);
  const stamp = '2026-06-21T00:00:00.000Z';
  const reqSha = sha256(REQUIREMENTS);
  const designSha = sha256(DESIGN);
  const tasksSha = sha256(TASKS);

  await mkdir(featureRoot, { recursive: true });
  await Promise.all([
    writeFile(path.join(featureRoot, 'requirements.md'), REQUIREMENTS, 'utf8'),
    writeFile(path.join(featureRoot, 'design.md'), DESIGN, 'utf8'),
    writeFile(path.join(featureRoot, 'tasks.md'), TASKS, 'utf8'),
    writeFile(path.join(featureRoot, 'spec.json'), JSON.stringify({
      schema_version: 5,
      feature_name: featureName,
      description: 'Verify checkpoint enforcement',
      created_at: stamp,
      updated_at: stamp,
      language: 'en',
      phase: 'tasks',
      approvals: {
        requirements: { generated: true, approved: true, revision: 1, artifact_sha256: reqSha, validation: { status: 'passed', blockers: [] } },
        design: { generated: true, approved: true, revision: 1, artifact_sha256: designSha, validation: { status: 'passed', blockers: [] } },
        tasks: { generated: true, approved: false, revision: 1, artifact_sha256: tasksSha, validation: { status: 'passed', blockers: [] } },
      },
      workflow_options: { review_test_cases: options.reviewRequired },
      checkpoints: {
        test_cases: options.reviewed
          ? { required: options.reviewRequired, reviewed: true, reviewed_at: stamp, reviewed_revision: 1, reviewed_artifact_sha256: tasksSha }
          : { required: options.reviewRequired, reviewed: false },
      },
    }), 'utf8'),
  ]);

  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  const fileSystem = new NodeFileSystemAdapter();
  const engine = new WorkflowEngineService(new ContextCompactionService(fileSystem, logger), logger, fileSystem);
  return { projectRoot, featureName, tasksSha, engine };
}

describe('TDD test-case review checkpoint', () => {
  const roots: string[] = [];

  afterEach(async () => {
    while (roots.length > 0) {
      await rm(roots.pop()!, { recursive: true, force: true });
    }
  });

  it('blocks tasks approval when review is required but not completed', async () => {
    const fixture = await createFixture({ reviewRequired: true, reviewed: false });
    roots.push(fixture.projectRoot);

    await expect(fixture.engine.approve({
      projectRoot: fixture.projectRoot,
      featureName: fixture.featureName,
      phase: 'tasks',
      expectedRevision: 1,
      expectedArtifactSha256: fixture.tasksSha,
    })).rejects.toThrow(/explicit test-case review/i);
  });

  it('allows tasks approval when the review checkpoint is disabled', async () => {
    const fixture = await createFixture({ reviewRequired: false, reviewed: false });
    roots.push(fixture.projectRoot);

    await expect(fixture.engine.approve({
      projectRoot: fixture.projectRoot,
      featureName: fixture.featureName,
      phase: 'tasks',
      expectedRevision: 1,
      expectedArtifactSha256: fixture.tasksSha,
    })).resolves.toMatchObject({ approved: true, phase: 'tasks' });
  });

  it('allows tasks approval and hydrates checkpoint dates when review is completed', async () => {
    const fixture = await createFixture({ reviewRequired: true, reviewed: true });
    roots.push(fixture.projectRoot);

    const loaded = await fixture.engine.loadProject({ projectRoot: fixture.projectRoot, featureName: fixture.featureName });
    expect(loaded.metadata.createdAt).toBeInstanceOf(Date);
    expect(loaded.metadata.updatedAt).toBeInstanceOf(Date);
    expect(loaded.metadata.checkpoints?.testCases.reviewedAt).toBeInstanceOf(Date);
    expect(loaded.metadata.checkpoints?.testCases.reviewedAt?.toISOString()).toBe('2026-06-21T00:00:00.000Z');

    await expect(fixture.engine.approve({
      projectRoot: fixture.projectRoot,
      featureName: fixture.featureName,
      phase: 'tasks',
      expectedRevision: 1,
      expectedArtifactSha256: fixture.tasksSha,
    })).resolves.toMatchObject({ approved: true, phase: 'tasks' });
  });
});
