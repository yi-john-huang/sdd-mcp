import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { acceptanceCriteria, acceptanceCriterionIds, criterionRanges } from '../../../application/services/AcceptanceCriteria';
import { WorkflowValidationService } from '../../../application/services/WorkflowValidationService';
import { NodeFileSystemAdapter } from '../../../infrastructure/adapters/NodeFileSystemAdapter';
import { createEngine, initializeUngated } from '../workflow/evidence-harness';

const section = (id: string, ...criteria: string[]): string => [
  `### ${id}: Checkout`, '**Objective:** Complete checkout', '**EARS Specification:** WHEN a cart is valid, THE system SHALL create an order.', ...criteria,
].join('\n');
const label = '**Acceptance Criteria:**';
const idsOf = (...criteria: string[]): string[] => acceptanceCriterionIds(['# Requirements', section('FR-1', ...criteria)].join('\n'));

describe('acceptanceCriterionIds', () => {
  it('names item 2 under FR-3 and item 1 under NFR-2', () => {
    const content = ['# Requirements', section('FR-3', label, '1. a', '2. b'), section('NFR-2', label, '1. c')].join('\n');
    expect(acceptanceCriterionIds(content)).toEqual(['FR-3.1', 'FR-3.2', 'NFR-2.1']);
    expect(acceptanceCriterionIds(`${content}`)).toEqual(acceptanceCriterionIds(content));
  });

  it.each<[string, string[], string[]]>([
    ['an inline first item', [`${label} 1. a`, '2. b'], ['FR-1.1', 'FR-1.2']],
    ['a nested item with 2 spaces', [label, '1. a', '  1. x', '2. b'], ['FR-1.1', 'FR-1.2']],
    ['a nested item with 3 spaces', [label, '1. a', '   1. x', '2. b'], ['FR-1.1', 'FR-1.2']],
    ['a nested item with 4 spaces', [label, '1. a', '    1. x', '2. b'], ['FR-1.1', 'FR-1.2']],
    ['a nested item with a tab', [label, '1. a', '\t1. x', '2. b'], ['FR-1.1', 'FR-1.2']],
    ['a list with an indent of 2', [label, '  1. a', '    1. x', '  2. b'], ['FR-1.1', 'FR-1.2']],
    ['a tab that equals 4 spaces', [label, '    1. a', '\t2. b', ' \t3. c'], ['FR-1.1', 'FR-1.2', 'FR-1.3']],
    ['a nested item below an inline first item', [`${label} 1. a`, '  1. x', '2. b'], ['FR-1.1', 'FR-1.2']],
    ['a continuation line', [label, '1. a', '   goes on in 2. parts', '2. b'], ['FR-1.1', 'FR-1.2']],
    ['a fenced code block', [label, '1. a', '```', '2. not an item', '```', '2. b'], ['FR-1.1', 'FR-1.2']],
    ['a number with no space', [label, '1. a', '2.5 is a number', '2. b'], ['FR-1.1', 'FR-1.2']],
    ['a list under another label', [label, '1. a', '**Notes:**', '1. n', '2. m'], ['FR-1.1']],
    ['no numbered item', [`${label} none`], []],
  ])('reads %s', (_name, criteria, expected) => {
    expect(idsOf(...criteria)).toEqual(expected);
  });

  it('reports a section whose numbers are not 1 to n in order', () => {
    const bad = (...criteria: string[]) => acceptanceCriteria(['# Requirements', section('FR-1', label, '1. a'), section('FR-2', label, ...criteria)].join('\n')).misnumbered;
    expect([bad('1. a', '3. b'), bad('1. a', '1. b'), bad('2. a'), bad('2. a', '1. b')]).toEqual([['FR-2'], ['FR-2'], ['FR-2'], ['FR-2']]);
    expect(bad('1. a', '  7. nested', '2. b')).toEqual([]);
  });

  it('gives 149 identifiers for the requirements of this feature', async () => {
    const content = await readFile(path.resolve('.spec/specs/review-rounds-e2e-acceptance/requirements.md'), 'utf8');
    expect(acceptanceCriteria(content)).toMatchObject({ misnumbered: [] });
    expect(acceptanceCriterionIds(content)).toHaveLength(149);
  });
});

describe('criterionRanges', () => {
  /** Reads the range form back, so that the short form is proven to be complete. */
  const expand = (text: string): string[] => text.split(', ').filter(Boolean).flatMap((part) => {
    const match = /^(.+)\.(\d+)(?:-(\d+))?$/.exec(part) as RegExpExecArray;
    const [from, to] = [Number(match[2]), Number(match[3] ?? match[2])];
    return Array.from({ length: to - from + 1 }, (_, index) => `${match[1]}.${from + index}`);
  });

  it.each([1, 10, 120, 1_000])('is complete for %i sections', (count) => {
    const ids = Array.from({ length: count }, (_, index) => Array.from({ length: (index % 7) + 1 }, (_item, number) => `${index % 3 === 0 ? 'NFR' : 'FR'}-${index + 1}.${number + 1}`)).flat();
    expect(expand(criterionRanges(ids))).toEqual(ids);
  });

  it('writes a range for each section', () => {
    expect(criterionRanges(['FR-1.1', 'FR-1.2', 'FR-1.3', 'FR-2.1', 'NFR-1.1', 'NFR-1.2'])).toBe('FR-1.1-3, FR-2.1, NFR-1.1-2');
    expect(criterionRanges([])).toBe('');
  });
});

describe('AcceptanceCriteriaMissing for a gated feature', () => {
  it('should need a numbered line that gives an identifier in each section', () => {
    const service = new WorkflowValidationService();
    const content = (...criteria: string[]) => ['# Requirements', section('FR-1', label, '1. a'), section('FR-2', ...criteria)].join('\n');
    const inText = content(`${label} See 1. The order is created.`);
    expect(service.validateRequirements(inText)).toMatchObject({ status: 'passed' });
    expect(service.validateRequirements(inText, { gated: true })).toMatchObject({ status: 'failed', blockers: [{ code: 'AcceptanceCriteriaMissing', reference: 'FR-2' }] });
    expect(service.validateRequirements(content(`${label} none`), { gated: true }).blockers).toHaveLength(1);
    expect(service.validateRequirements(content(), { gated: true }).blockers.map(({ code }) => code)).not.toContain('AcceptanceCriteriaMissing');
    expect(service.validateRequirements(content(`${label} 1. a`), { gated: true })).toMatchObject({ status: 'passed' });
  });
});

describe('AcceptanceNumberingInvalid', () => {
  const irregular = ['# Requirements', section('FR-1', label, '1. a'), section('FR-2', label, '1. a', '3. b')].join('\n');

  it('is a blocker only when the caller asks for the check', () => {
    const service = new WorkflowValidationService();
    expect(service.validateRequirements(irregular)).toMatchObject({ status: 'passed', blockers: [] });
    expect(service.validateRequirements(irregular, { gated: true })).toMatchObject({ status: 'failed', blockers: [{ code: 'AcceptanceNumberingInvalid', reference: 'FR-2' }] });
  });

  it('applies to a gated feature at the submission and at the approval, and to no other feature', async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'sdd-numbering-'));
    try {
      const engine = createEngine(new NodeFileSystemAdapter());
      await engine.initializeFeature({ projectRoot, featureName: 'gated', description: 'x', language: 'en' });
      await initializeUngated(engine, { projectRoot, featureName: 'older' });
      const submit = (featureName: string) => engine.submitPhaseArtifact({ projectRoot, featureName, phase: 'requirements', content: irregular, expectedRevision: 0, expectedArtifactSha256: null });
      expect((await submit('gated')).validation).toMatchObject({ status: 'failed', blockers: [{ code: 'AcceptanceNumberingInvalid', reference: 'FR-2' }] });
      const older = await submit('older');
      expect(older.validation.status).toBe('passed');
      await expect(engine.approve({ projectRoot, featureName: 'older', phase: 'requirements', expectedRevision: 1, expectedArtifactSha256: older.artifact.sha256 })).resolves.toMatchObject({ approved: true });
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  });
});
