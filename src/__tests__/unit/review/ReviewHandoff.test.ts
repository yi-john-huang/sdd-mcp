import {
  adviserHandoff, compareSections, isProvenChange, locator, MAX_HANDOFF_CHARACTERS, partLabels, reviewerHandoff, sectionIndex, type ReviewerHandoff,
} from '../../../application/services/ReviewHandoff';
import type { GovernanceError } from '../../../application/services/WorkflowErrors';

const artifact = [
  'Text before the first heading.', '# Requirements: secret plan', 'Intro.', '## Scope of work', '- one', '### FR-6: Round limit', 'Five rounds.',
  '```md', '### FR-7: not a heading in a fence', '```', '#### Detail', 'More.', '### 2.1 A task', 'x', '### E2E-4: A case', 'y', '### D-3: State', 'z', '',
].join('\n');

const input = (overrides: Partial<ReviewerHandoff> = {}): ReviewerHandoff => ({
  featureName: 'payments', reviewer: 'astra-6-3', type: 'design', round: 2, subject: { revision: 3, artifact_sha256: 'a'.repeat(64) },
  subjectPath: '.spec/specs/payments/design.md', inputPath: '.spec/specs/payments/review/rounds/design-c1-003-input.json',
  findings: ['F1', 'F4'], comparison: { status: 'available', parts: ['FR-6'] }, changedLabels: ['FR-6'], ...overrides,
});
const code = (overrides: Partial<ReviewerHandoff> = {}): ReviewerHandoff => input({
  type: 'code', subject: { change_identity: 'b'.repeat(64) }, subjectPath: '.spec/specs/payments/review/rounds/code-c1-001-changes.json',
  requirementsPath: '.spec/specs/payments/requirements.md', tasksPath: '.spec/specs/payments/tasks.md', ...overrides,
});
const RULES = ['Work read-only. Do not create, edit, move, or delete a file.', 'Do not call an `sdd-mcp` tool.', 'Do not start another agent (specialistDepth: 1).'];

describe('sectionIndex', () => {
  it('splits at each heading of level 1 to 3 outside a fence, with IDs as keys', () => {
    const index = sectionIndex(artifact);
    expect(index?.map(({ key, start, end }) => [key, start, end])).toEqual([
      ['(before the first heading)', 1, 1], ['Requirements: secret plan', 2, 3], ['Scope of work', 4, 5], ['FR-6', 6, 12], ['2.1', 13, 14], ['E2E-4', 15, 16], ['D-3', 17, 19],
    ]);
    expect(new Set(index?.map(({ sha256 }) => sha256)).size).toBe(7);
    expect(sectionIndex(`# ${'x'.repeat(300)}`)?.[0]?.key).toHaveLength(100);
    expect(sectionIndex(artifact.replace(/\n/g, '\r\n'))).toEqual(index);
  });

  it('gives no index above 5,000 sections or 1 MiB, also for 100,000 headings', () => {
    const headings = (count: number, text = 'h') => Array.from({ length: count }, (_, number) => `# ${text}${number}`).join('\n');
    expect(sectionIndex(headings(5_000))).toHaveLength(5_000);
    expect(sectionIndex(headings(5_001))).toBeUndefined();
    expect(sectionIndex(headings(100_000))).toBeUndefined();
    expect(sectionIndex(headings(4_999, '\u{1F600}'.repeat(45)))).toBeUndefined();
  });
});

describe('locator', () => {
  it('reads a section key and a line, and rejects a place that does not exist', () => {
    const locate = locator(artifact, sectionIndex(artifact));
    expect(['FR-6', 'Scope of work', 'line:1', 'line:9', 'line:19'].map(locate)).toEqual(['FR-6', 'Scope of work', '(before the first heading)', 'FR-6', 'D-3']);
    expect(['FR-7', 'line:0', 'line:20', 'line:x', ''].map(locate)).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });

  it('accepts only a line when the artifact has no index', () => {
    const locate = locator('a\nb', undefined);
    expect(['line:2', 'line:3', 'FR-6'].map(locate)).toEqual(['line:2', undefined, undefined]);
  });
});

describe('compareSections', () => {
  const index = (text: string) => sectionIndex(text);

  it('finds added, removed, and changed sections and ignores a moved one', () => {
    const before = index('# T\n### FR-1: a\nx\n### FR-2: b\ny\n### FR-3: c\nz');
    const after = index('# T\n### FR-3: c\nz\n### FR-1: a\nchanged\n### FR-4: d\nw');
    const comparison = compareSections(before, after);
    expect(comparison).toEqual({ status: 'available', parts: ['FR-1', 'FR-4', 'FR-2'] });
    expect(['FR-1', 'FR-4', 'FR-3'].map((part) => isProvenChange(comparison, part))).toEqual([true, true, false]);
    expect(compareSections(before, before)).toEqual({ status: 'available', parts: [] });
  });

  it('proves nothing without both indexes', () => {
    for (const comparison of [compareSections(undefined, index('# a')), compareSections(index('# a'), undefined), { status: 'none' as const }]) {
      expect(isProvenChange(comparison, 'a')).toBe(false);
    }
  });

  it('names a section with no ID by its lines, because a heading is artifact text', () => {
    expect(partLabels(['FR-6', 'Scope of work', 'Gone'], sectionIndex(artifact))).toEqual(['FR-6', 'lines 4-5', 'a removed section']);
  });
});

describe('reviewerHandoff', () => {
  it.each([['spec', input()], ['code', code()]])('gives the %s reviewer the rules, the subject, the paths, and the findings', (_type, value) => {
    const text = reviewerHandoff(value);
    for (const rule of RULES) expect(text).toContain(rule);
    for (const part of [value.reviewer, 'round 2 of 5', value.subjectPath, value.inputPath, 'F1, F4', JSON.stringify(value.subject), '"result":"approve"', 'late_reason', '- FR-6']) expect(text).toContain(part);
    const skeleton = text.split('\n').find((line) => line.startsWith('{"reviewer"')) as string;
    expect(JSON.parse(skeleton)).toEqual({ reviewer: value.reviewer, type: value.type, round: 2, subject: value.subject, result: 'approve', findings: [], answers: [] });
  });

  it('defines a blocking finding for each type, and asks for the e2e check only for code', () => {
    expect(reviewerHandoff(input())).toContain('A `blocking` finding is a defect');
    expect(reviewerHandoff(code())).toContain('A `critical` or `important` finding blocks');
    expect(reviewerHandoff(code())).toContain('Check that each mapped e2e test asserts its acceptance criteria.');
    expect(reviewerHandoff(input())).not.toContain('e2e');
  });

  it('explains what the reviewer must read for each comparison', () => {
    expect(reviewerHandoff(input({ findings: [], comparison: { status: 'none' } }))).toContain('This is your first verdict in the cycle');
    expect(reviewerHandoff(input({ findings: [], comparison: { status: 'none' } }))).toContain('`answers` is empty');
    expect(reviewerHandoff(input({ comparison: { status: 'unavailable' } }))).toContain('cannot be proven, so each new blocking finding needs a late reason');
    expect(reviewerHandoff(input({ comparison: { status: 'available', parts: [] }, changedLabels: [] }))).toContain('Nothing changed since your last verdict');
  });

  it('contains no text of the artifact', () => {
    const index = sectionIndex(artifact);
    const parts = index?.map(({ key }) => key) as string[];
    const text = reviewerHandoff(input({ comparison: { status: 'available', parts }, changedLabels: partLabels(parts, index) }));
    for (const secret of ['secret plan', 'Scope of work', 'Five rounds', 'before the first heading']) expect(text).not.toContain(secret);
    expect(text).toContain('- lines 4-5');
  });

  it('stays at or below 2,048 estimated tokens with the largest input, and counts the omitted parts', () => {
    const parts = Array.from({ length: 5_000 }, (_, number) => `${String(number).padStart(4, '0')}${'p'.repeat(496)}`);
    const folder = `.spec/specs/${'f'.repeat(80)}`;
    const text = reviewerHandoff(code({
      featureName: 'f'.repeat(80), reviewer: 'r'.repeat(40), findings: Array.from({ length: 48 }, (_, number) => `F${999_900 + number}`),
      subjectPath: `${folder}/review/rounds/code-c999-999-changes.json`, inputPath: `${folder}/review/rounds/code-c999-999-input.json`, changesPath: `${folder}/review/rounds/code-c999-998-changes.json`,
      requirementsPath: `${folder}/requirements.md`, tasksPath: `${folder}/tasks.md`, comparison: { status: 'available', parts }, changedLabels: parts,
    }));
    expect(Math.ceil(text.length / 4)).toBeLessThanOrEqual(2_048);
    const listed = parts.filter((part) => text.includes(part)).length;
    expect(listed).toBeGreaterThan(0);
    expect(text).toContain(`${5_000 - listed} more changed parts are not in this text. The complete list is in \`${folder}/review/rounds/code-c999-998-changes.json\`.`);
  });

  it('gives InternalError for a text above its limit', () => {
    let error: unknown;
    try { reviewerHandoff(input({ subjectPath: 'x'.repeat(MAX_HANDOFF_CHARACTERS) })); } catch (caught) { error = caught; }
    expect((error as GovernanceError).code).toBe('InternalError');
  });
});

describe('adviserHandoff', () => {
  it('has the same rules and names only the open findings', () => {
    const text = adviserHandoff({ featureName: 'payments', adviser: 'neon-4', inputPath: 'review/rounds/code-c1-009-advice-input.json', changesPath: 'review/rounds/code-c1-001-changes.json', findings: ['F2', 'F3'] });
    for (const rule of RULES) expect(text).toContain(rule);
    for (const part of ['neon-4', 'F2, F3', 'code-c1-009-advice-input.json', 'agree-with-reviewer|agree-with-author|other', 'The human decides']) expect(text).toContain(part);
    expect(text.length).toBeLessThan(MAX_HANDOFF_CHARACTERS);
  });
});
