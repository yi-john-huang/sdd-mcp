import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { acceptanceMapBlockers, acceptanceSummary, parseAcceptanceMap } from '../../../application/services/AcceptanceMap';
import { WorkflowValidationService } from '../../../application/services/WorkflowValidationService';
import { NodeFileSystemAdapter } from '../../../infrastructure/adapters/NodeFileSystemAdapter';
import { createEngine, design, initializeUngated, requirements as oneCriterion } from '../workflow/evidence-harness';

const requirements = [
  '# Requirements', '### FR-1: Checkout', '**Objective:** x', '**EARS Specification:** WHEN x, THE system SHALL y.', '**Acceptance Criteria:**', '1. a', '2. b', '3. c',
  '### NFR-1: Speed', '**Objective:** x', '**EARS Specification:** THE system SHALL y.', '**Acceptance Criteria:**', '1. d',
].join('\n');
const FILE = 'src/checkout.e2e.test.ts';
const task = [
  '### 1.1 Create the order', '**Covers:** FR-1, NFR-1, D-1', '**Dependencies:** none', '**TDD:** required', `**Affected artifacts:** src/order.ts, ${FILE}`, '**Acceptance criteria:** 1. x', '**Verification:** Run the test.',
].join('\n');
const e2e = (overrides: Record<string, string | undefined> = {}, heading = '### E2E-1: Order') => [heading, ...Object.entries({
  Covers: 'FR-1.1, FR-1.2, FR-1.3', 'Owner task': '1.1', 'Test file': FILE, Given: 'A cart.', When: 'The shopper pays.', Then: 'One order exists.', ...overrides,
}).filter(([, value]) => value !== undefined).map(([label, value]) => `**${label}:** ${value}`)].join('\n');
const excluded = (...lines: string[]) => ['### Not applicable', '', ...lines].join('\n');
const reason = '- NFR-1.1: not-applicable — a unit test measures it.';
const artifact = (...parts: string[]) => ['# Tasks', '## Tasks', task, '## Acceptance regression map', ...parts].join('\n');
const good = artifact(e2e(), excluded(reason));

const blockersOf = (content: string) => acceptanceMapBlockers(content, requirements, new WorkflowValidationService().parseTasks(content).tasks).map(({ code, reference }) => [code, reference]);

describe('acceptance regression map', () => {
  it('accepts a case that covers three criteria and a reason for the fourth', () => {
    expect(blockersOf(good)).toEqual([]);
    expect(parseAcceptanceMap(good)).toEqual({
      cases: [{ id: 'E2E-1', title: 'Order', covers: ['FR-1.1', 'FR-1.2', 'FR-1.3'], ownerTask: '1.1', testFile: FILE }], notApplicable: [{ id: 'NFR-1.1', reason: 'a unit test measures it.' }],
    });
    expect(acceptanceSummary(good, requirements)).toEqual({ total: 4, notApplicable: [{ id: 'NFR-1.1', reason: 'a unit test measures it.' }], cases: [{ id: 'E2E-1', title: 'Order', covers: ['FR-1.1', 'FR-1.2', 'FR-1.3'] }] });
  });

  it('accepts a map with only not-applicable entries', () => {
    const lines = ['FR-1.1', 'FR-1.2', 'FR-1.3', 'NFR-1.1'].map((id) => `- ${id}: not-applicable — no public entry point.`);
    expect(blockersOf(artifact(excluded(...lines)))).toEqual([]);
  });

  it.each<[string, string, Array<[string, string]>]>([
    ['a criterion with no case and no entry', artifact(e2e()), [['AcceptanceCoverageMissing', 'NFR-1.1']]],
    ['no map', artifact(), [['AcceptanceCoverageMissing', 'FR-1.1'], ['AcceptanceCoverageMissing', 'FR-1.2'], ['AcceptanceCoverageMissing', 'FR-1.3'], ['AcceptanceCoverageMissing', 'NFR-1.1']]],
    ['an unknown criterion in a case', artifact(e2e({ Covers: 'FR-1.1, FR-1.2, FR-1.3, FR-1.4' }), excluded(reason)), [['UnknownAcceptanceId', 'FR-1.4']]],
    ['an unknown criterion in the list', artifact(e2e(), excluded(reason, '- FR-9.1: not-applicable — x')), [['UnknownAcceptanceId', 'FR-9.1']]],
    ['an unknown task', artifact(e2e({ 'Owner task': '9.9' }), excluded(reason)), [['UnknownTaskId', 'E2E-1']]],
    ['a task with the name of an object member', artifact(e2e({ 'Owner task': 'constructor' }), excluded(reason)), [['UnknownTaskId', 'E2E-1']]],
    ['a criterion with a case and an entry', artifact(e2e(), excluded(reason, '- FR-1.1: not-applicable — x')), [['AcceptanceMapConflict', 'FR-1.1']]],
    ['a missing label', artifact(e2e({ When: undefined }), excluded(reason)), [['AcceptanceCaseInvalid', 'E2E-1']]],
    ['a text of 501 characters', artifact(e2e({ Given: 'x'.repeat(501) }), excluded(reason)), [['AcceptanceCaseInvalid', 'E2E-1']]],
    ['a case that is declared twice', artifact(e2e(), e2e(), excluded(reason)), [['AcceptanceCaseInvalid', 'E2E-1']]],
    ['an absolute test file', artifact(e2e({ 'Test file': '/tmp/x.test.ts' }), excluded(reason)), [['InvalidTestFilePath', 'E2E-1']]],
    ['a test file above the project', artifact(e2e({ 'Test file': '../x.test.ts' }), excluded(reason)), [['InvalidTestFilePath', 'E2E-1']]],
    ['a test file that its task does not plan', artifact(e2e({ 'Test file': 'src/other.e2e.test.ts' }), excluded(reason)), [['TestFileNotPlanned', 'E2E-1']]],
    ['a reason of spaces only', artifact(e2e(), excluded('- NFR-1.1: not-applicable —   ')), [['NotApplicableReasonMissing', 'NFR-1.1']]],
    ['an entry with no dash and reason', artifact(e2e(), excluded('- NFR-1.1: not-applicable')), [['NotApplicableReasonMissing', 'NFR-1.1']]],
  ])('reports %s', (_name, content, expected) => {
    expect(blockersOf(content)).toEqual(expected);
  });

  it('accepts a text of 500 characters, and reads no case from a code fence', () => {
    expect(blockersOf(artifact(e2e({ Then: 'x'.repeat(500) }), excluded(reason)))).toEqual([]);
    expect(parseAcceptanceMap(artifact(`\`\`\`md\n${e2e()}\n\`\`\``)).cases).toEqual([]);
  });

  it('is part of the tasks validation only for a gated feature', () => {
    const service = new WorkflowValidationService();
    const noMap = artifact();
    const designText = design.replace('**Covers:** FR-1', '**Covers:** FR-1, NFR-1');
    expect(service.validateTasks(noMap, requirements, designText)).toMatchObject({ status: 'passed', blockers: [] });
    expect(service.validateTasks(noMap, requirements, designText, { gated: true })).toMatchObject({ status: 'failed' });
    expect(service.validateTasks(good, requirements, designText, { gated: true })).toMatchObject({ status: 'passed', blockers: [] });
    expect(Object.keys(service.validateTasks(good, requirements, designText, { gated: true }).tasks)).toEqual(['1.1']);
  });

  it('accepts the map of this feature', async () => {
    const read = (name: string) => readFile(path.resolve('.spec/specs/review-rounds-e2e-acceptance', `${name}.md`), 'utf8');
    const [content, approved] = [await read('tasks'), await read('requirements')];
    expect(acceptanceMapBlockers(content, approved, new WorkflowValidationService().parseTasks(content).tasks)).toEqual([]);
    const { total, cases, notApplicable } = acceptanceSummary(content, approved);
    expect([total, cases.length, notApplicable.length]).toEqual([149, 57, 9]);
  });

  it('gives the cases with the submission of a gated feature, and nothing new for another feature', async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'sdd-map-'));
    try {
      const engine = createEngine(new NodeFileSystemAdapter());
      const small = artifact(e2e({ Covers: 'FR-1.1' }), '').replace('FR-1, NFR-1, D-1', 'FR-1, D-1');
      for (const featureName of ['gated', 'older']) {
        if (featureName === 'gated') await engine.initializeFeature({ projectRoot, featureName, description: 'x', language: 'en' });
        else await initializeUngated(engine, { projectRoot, featureName });
        for (const [phase, content] of [['requirements', oneCriterion], ['design', design]] as const) {
          const result = await engine.submitPhaseArtifact({ projectRoot, featureName, phase, content, expectedRevision: 0, expectedArtifactSha256: null });
          expect(result).not.toHaveProperty('acceptance');
          await engine.approve({ projectRoot, featureName, phase, expectedRevision: 1, expectedArtifactSha256: result.artifact.sha256 });
        }
        const result = await engine.submitPhaseArtifact({ projectRoot, featureName, phase: 'tasks', content: small, expectedRevision: 0, expectedArtifactSha256: null, reviewTestCases: false });
        expect(result.validation.status).toBe('passed');
        expect(result.acceptance).toEqual(featureName === 'gated' ? { total: 1, notApplicable: [], cases: [{ id: 'E2E-1', title: 'Order', covers: ['FR-1.1'] }] } : undefined);
      }
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  });
});
