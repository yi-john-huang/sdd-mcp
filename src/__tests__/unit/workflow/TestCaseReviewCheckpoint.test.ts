import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ContextCompactionService } from '../../../application/services/ContextCompactionService';
import { WorkflowEngineService } from '../../../application/services/WorkflowEngineService';
import { WorkflowDomainService } from '../../../domain/services/DomainService';
import { WorkflowPhase, Project } from '../../../domain/types';
import { NodeFileSystemAdapter } from '../../../infrastructure/adapters/NodeFileSystemAdapter';

function createReadyProject(checkpoint: { required: boolean; reviewed: boolean }): Project {
  return {
    id: 'project-1',
    name: 'checkout-flow',
    path: '/tmp/checkout-flow',
    phase: WorkflowPhase.TASKS,
    metadata: {
      createdAt: new Date('2026-06-21T00:00:00.000Z'),
      updatedAt: new Date('2026-06-21T00:00:00.000Z'),
      language: 'en',
      approvals: {
        requirements: { generated: true, approved: true, revision: 1, validation: { status: 'passed', blockers: [] } },
        design: { generated: true, approved: true, revision: 1, validation: { status: 'passed', blockers: [] } },
        tasks: { generated: true, approved: true, revision: 1, validation: { status: 'passed', blockers: [] } }
      },
      workflowOptions: {
        reviewTestCases: checkpoint.required
      },
      checkpoints: {
        testCases: checkpoint
      }
    }
  };
}

describe('TDD test-case review checkpoint', () => {
  it('blocks implementation readiness when review is required but not completed', () => {
    const project = createReadyProject({ required: true, reviewed: false });

    expect(WorkflowDomainService.isReadyForImplementation(project)).toBe(false);
    expect(
      WorkflowDomainService.canTransitionToPhase(project, WorkflowPhase.IMPLEMENTATION)
    ).toBe(false);
    expect(
      WorkflowDomainService.getRequiredApprovals(project, WorkflowPhase.IMPLEMENTATION)
    ).toContain('test-cases');
  });

  it('does not block implementation when the review checkpoint is disabled', () => {
    const project = createReadyProject({ required: false, reviewed: true });

    expect(WorkflowDomainService.isReadyForImplementation(project)).toBe(true);
  });

  it('allows implementation when required review is completed', () => {
    const project = createReadyProject({ required: true, reviewed: true });

    expect(WorkflowDomainService.isReadyForImplementation(project)).toBe(true);
  });

  it('hydrates checkpoint metadata dates through WorkflowEngineService.loadProject()', async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'sdd-checkpoint-'));
    try {
      const featureName = 'checkout-flow';
      const featureRoot = path.join(projectRoot, '.spec', 'specs', featureName);
      const stamp = '2026-06-21T00:00:00.000Z';
      const sha = 'a'.repeat(64);
      const phase = { generated: true, approved: true, revision: 1, artifact_sha256: sha, validation: { status: 'passed', blockers: [] } };
      await mkdir(featureRoot, { recursive: true });
      await writeFile(path.join(featureRoot, 'spec.json'), JSON.stringify({
        schema_version: 5,
        feature_name: featureName,
        description: 'Verify checkpoint hydration',
        created_at: stamp,
        updated_at: stamp,
        language: 'en',
        phase: 'tasks',
        approvals: { requirements: phase, design: phase, tasks: phase },
        workflow_options: { review_test_cases: true },
        checkpoints: { test_cases: { required: true, reviewed: true, reviewed_at: stamp, reviewed_revision: 1, reviewed_artifact_sha256: sha } },
      }), 'utf8');

      const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
      const fileSystem = new NodeFileSystemAdapter();
      const engine = new WorkflowEngineService(new ContextCompactionService(fileSystem, logger), logger, fileSystem);
      const loaded = await engine.loadProject({ projectRoot, featureName });

      expect(loaded.metadata.createdAt).toBeInstanceOf(Date);
      expect(loaded.metadata.updatedAt).toBeInstanceOf(Date);
      expect(loaded.metadata.checkpoints.testCases.reviewedAt).toBeInstanceOf(Date);
      expect(loaded.metadata.createdAt.toISOString()).toBe(stamp);
      expect(loaded.metadata.updatedAt.toISOString()).toBe(stamp);
      expect(loaded.metadata.checkpoints.testCases.reviewedAt?.toISOString()).toBe(stamp);
      expect(WorkflowDomainService.isReadyForImplementation(loaded)).toBe(true);
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  });
});
