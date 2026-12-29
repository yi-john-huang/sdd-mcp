import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { acceptanceCriterionIds } from '../../../application/services/AcceptanceCriteria';
import { gateDetails, gatesStatus } from '../../../application/services/GateStatus';
import { initialReviewGates } from '../../../application/services/ReviewGateState';
import { NodeFileSystemAdapter } from '../../../infrastructure/adapters/NodeFileSystemAdapter';
import { createEngine, initializeUngated } from '../workflow/evidence-harness';

const COMMAND = ['npm', 'run', 'test:e2e'];
const sections = (count: number): string => Array.from({ length: count }, (_, index) => `### FR-${index + 1}: Part\n**Acceptance Criteria:**\n${'1. a\n2. b\n3. c'.split('\n').slice(0, (index % 3) + 1).join('\n')}`).join('\n');
/** The identifiers that a range text stands for. */
const expand = (text: string): string[] => text.split(', ').flatMap((range) => {
  const [, section, from, to] = /^(.+)\.(\d+)(?:-(\d+))?$/.exec(range) ?? [];
  return Array.from({ length: Number(to ?? from) - Number(from) + 1 }, (_, offset) => `${section}.${Number(from) + offset}`);
});

describe('gate details', () => {
  it.each([1, 10, 120, 1_000])('should stand for every identifier of %i sections', (count) => {
    const { criteria } = gateDetails(sections(count), COMMAND);
    expect(expand(criteria)).toEqual(acceptanceCriterionIds(sections(count)));
  });

  it('should give the command as a JSON array, complete for two arguments of 4,096 characters', () => {
    const command = ['npm', 'a "quoted" $& part', 'x'.repeat(4_096), 'y'.repeat(4_096)];
    expect(JSON.parse(gateDetails(sections(1), command).regressionCommand)).toEqual(command);
    expect(gateDetails(sections(1), undefined).regressionCommand).toBe('not configured');
  });

  it('should show the complete command in the gates of the status', () => {
    const none = { generated: false, approved: false, revision: 0, validation: { status: 'not-run' as const, blockers: [] } };
    const approvals = { requirements: none, design: none, tasks: none } as never;
    expect(gatesStatus(initialReviewGates(), approvals, COMMAND)).toMatchObject({ gateRevision: 0, regressionCommand: COMMAND });
    expect(gatesStatus(initialReviewGates(), approvals, undefined)).not.toHaveProperty('regressionCommand');
  });

  it('should come from the project config in the status of a gated feature only', async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'sdd-details-'));
    try {
      const engine = createEngine(new NodeFileSystemAdapter());
      await engine.initializeFeature({ projectRoot, featureName: 'gated', description: 'x', language: 'en' });
      await initializeUngated(engine, { projectRoot, featureName: 'older' });
      await mkdir(path.join(projectRoot, '.spec'), { recursive: true });
      const command = ['npm', 'x'.repeat(4_096)];
      await writeFile(path.join(projectRoot, '.spec/sdd-config.json'), JSON.stringify({ evidence: { regressionCommand: command } }));
      expect((await engine.getFeatureStatus({ projectRoot, featureName: 'gated' })).gates).toMatchObject({ regressionCommand: command });
      expect(await engine.getFeatureStatus({ projectRoot, featureName: 'older' })).not.toHaveProperty('gates');
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  });
});
