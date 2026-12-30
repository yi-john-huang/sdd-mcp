import { createHash } from 'node:crypto';
import * as reviewHandoff from '../../../application/services/ReviewHandoff';
import { storedKey } from '../../../application/services/ReviewSections';

const { adviserHandoff, reviewerHandoff, sectionIndex } = reviewHandoff as any;
type Json = Record<string, any>;
const hash = (text: string): string => createHash('sha256').update(text).digest('hex');
const folder = (name: string): string => `.spec/specs/${name}`;

const spec = (rules2: Json | undefined, overrides: Json = {}): Json => ({
  featureName: 'payments', reviewer: 'astra-6-3', type: 'design', round: 2, subject: { revision: 3, artifact_sha256: 'a'.repeat(64) },
  subjectPath: `${folder('payments')}/design.md`, inputPath: `${folder('payments')}/review/rounds/design-c1-003-input.json`,
  findings: ['F1', 'F4'], comparison: { status: 'available', parts: ['FR-6'] }, changedLabels: ['FR-6'],
  ...(rules2 ? { rules2: { mode: 'fix', followUps: false, matches: [], ...rules2 } } : {}), ...overrides,
});
const code = (rules2: Json | undefined, overrides: Json = {}): Json => spec(rules2, {
  type: 'code', subject: { change_identity: 'b'.repeat(64) }, subjectPath: `${folder('payments')}/review/rounds/code-c1-001-changes.json`,
  requirementsPath: `${folder('payments')}/requirements.md`, tasksPath: `${folder('payments')}/tasks.md`, ...overrides,
});
const types = [{ type: 'spec', make: spec }, { type: 'code', make: code }];
const skeletonOf = (text: string): Json => JSON.parse(text.split('\n').find((line) => line.startsWith('{"reviewer"')) as string);

describe.each(types)('the $type handoff of a rules-2 cycle', ({ type, make }) => {
  it('asks a full review for every blocking finding, the complete mark, and the full limits', () => {
    const text = reviewerHandoff(make({ mode: 'full' }, { comparison: { status: 'none' }, findings: [] }));
    for (const part of [
      'This is a full review. Read the complete subject', 'Report every blocking finding now, because later rounds check only the fixes',
      'Set `complete` to true only when you read the complete subject and left out no blocking finding', 'at most 30 blocking and 12 other findings', 'at most 24576 characters',
    ]) expect(text).toContain(part);
    for (const part of ['caused_by', 'unusual_events', 'follow-up list', 'late_reason', 'cannot show']) expect(text).not.toContain(part);
    expect(skeletonOf(text)).toHaveProperty('complete');
  });

  it('states that a full review is necessary because no comparison is available', () => {
    expect(reviewerHandoff(make({ mode: 'full' }, { comparison: { status: 'unavailable' } }))).toContain('The runtime cannot show what changed since your last verdict, so this review is full.');
  });

  it('asks a fix review for the open findings and the changed parts only', () => {
    const text = reviewerHandoff(make({ mode: 'fix' }));
    for (const part of [
      'This is a fix review. Check your open findings and the changed parts', 'Do not read the complete subject again', 'at most 12 blocking and 12 other findings', 'at most 8192 characters',
      'Every other new blocking finding goes to the follow-up list of the human', '`caused_by`', '`unusual_events` is 0 or 1', 'An unusual event is a failure, a crash, a race, or a user error that the finding needs and that normal use does not produce', 'Changed parts:\n- FR-6',
    ]) expect(text).toContain(part);
    for (const key of type === 'code' ? ['`reproduction`'] : ['`scenario`', '`conflicts_with`', '"start"', '"action"', '"wrong_result"', '<phase>:<section ID>']) expect(text).toContain(key);
    for (const part of ['complete`', 'late_reason', 'full review']) expect(text).not.toContain(part);
    expect(skeletonOf(text)).not.toHaveProperty('complete');
    expect(reviewerHandoff(make({ mode: 'fix' }, { comparison: { status: 'available', parts: [] }, changedLabels: [] }))).toContain('Nothing changed since your last verdict');
  });

  it('names the reviewer that a replacement replaces', () => {
    const text = reviewerHandoff(make({ mode: 'fix', replaces: 'fable-5-2' }));
    expect(text).toContain('You replace the reviewer `fable-5-2` in this round. You can read the complete subject for context.');
    expect(text).toContain('`data.reviewer`');
    expect(text).not.toContain('Do not read the complete subject again');
    expect(reviewerHandoff(make({ mode: 'fix' }))).not.toContain('You replace');
  });

  it('tells the reviewer where its lists are and how to use confirms', () => {
    const none = reviewerHandoff(make({}));
    for (const part of ['`open_files`', '`response_files`', '`source`']) expect(none).toContain(part);
    expect(none).not.toContain('confirms');
    const text = reviewerHandoff(make({ followUps: true }));
    for (const part of ['`follow_up_files`', 'Put an ID in `confirms` only for the same defect', 'use `reject` with it']) expect(text).toContain(part);
    expect(text).not.toContain('at the same place');
    expect(skeletonOf(text).confirms).toEqual([]);
    expect(reviewerHandoff(make({ followUps: true, matches: ['F7', 'F9'] }))).toContain('These follow-ups are at the same place as one of yours: F7, F9. Decide about each one: the same defect or not.');
  });

  it('keeps 36 matches, 150 open findings, and 10,000 changed parts in 8,192 characters', () => {
    const name = 'f'.repeat(80);
    const long = `${folder(name)}/review/rounds`;
    const open = Array.from({ length: 480 }, (_, number) => `F${1_000 + number}`);
    const matches = Array.from({ length: 36 }, (_, number) => `F${9_000 + number}`);
    const parts = Array.from({ length: 10_000 }, (_, number) => `part-${number}`);
    for (const mode of ['fix', 'full']) {
      const text = reviewerHandoff(make({ mode, replaces: 'r'.repeat(40), followUps: true, matches }, {
        featureName: name, reviewer: 'n'.repeat(40), findings: open, comparison: { status: 'available', parts }, changedLabels: parts,
        subjectPath: `${long}/code-c999-999-changes.json`, inputPath: `${long}/code-c999-999-input.json`, changesPath: `${long}/code-c999-998-changes.json`,
        ...(type === 'code' ? { requirementsPath: `${folder(name)}/requirements.md`, tasksPath: `${folder(name)}/tasks.md` } : {}),
      }));
      expect(text.length).toBeLessThanOrEqual(8_192);
      for (const id of [...matches, ...open.slice(0, 150)]) expect(text).toContain(id);
      expect(text).not.toContain('F1150');
      expect(text).toContain('330 more open findings are in the records of `open_files`');
      if (mode === 'fix') expect(text).toMatch(/- part-0\n[\s\S]*\d+ more changed parts are not in this text\. The complete list is in `/);
    }
  });
});

describe('the tasks handoff of a rules-2 cycle', () => {
  it.each(['full', 'fix'])('asks for a case that its owner task cannot run, in a %s review', (mode) => {
    const sentence = 'Report each e2e case that needs work of a task that is not its owner task and not a dependency of the owner task.';
    expect(reviewerHandoff(spec({ mode }, { type: 'tasks' }))).toContain(sentence);
    expect(reviewerHandoff(spec({ mode }))).not.toContain(sentence);
  });
});

describe('the adviser handoff of a rules-2 cycle', () => {
  it('states the larger limit, names the lists, and fits 600 IDs', () => {
    const name = 'f'.repeat(80);
    const text = adviserHandoff({ featureName: name, adviser: 'n'.repeat(40), inputPath: `${folder(name)}/review/rounds/code-c999-999-advice-input.json`, changesPath: `${folder(name)}/review/rounds/code-c999-998-changes.json`, findings: Array.from({ length: 600 }, (_, number) => `F${number + 1}`), rules2: true });
    for (const part of ['at most 131072 characters', '`open_files`', '`response_files`', 'F600']) expect(text).toContain(part);
    expect(text.length).toBeLessThanOrEqual(8_192);
  });
});

describe('sectionIndex with stored keys', () => {
  it('stores a long ID as its hash', () => {
    const id = `FR-${'9'.repeat(200)}`;
    expect(sectionIndex(`# T\n## ${id}: x\n`, storedKey).map(({ key }: Json) => key)).toEqual(['T', `sha256:${hash(id)}`]);
    expect(sectionIndex(`# T\n## ${id}: x\n`).map(({ key }: Json) => key)).toEqual(['T', id]);
  });
});

/** The SHA-256 of each text that version 7.2.1 made for the same input. */
describe('the handoff of a cycle of version 7.2.1', () => {
  it.each<[string, () => string, string]>([
    ['a first design review', () => reviewerHandoff(spec(undefined, { round: 1, findings: [], comparison: { status: 'none' }, changedLabels: undefined })), 'ed37feb066bf11bacbc6edf0a370eced07ea1c9eafd3c0ffaef6c4a6ecc67388'],
    ['a later tasks review', () => reviewerHandoff(spec(undefined, { type: 'tasks' })), '3895c2cd81cc53fa3f91161fbb1a6d84cdbe165eca9ecfa1456afde762ba65c5'],
    ['a review with no comparison', () => reviewerHandoff(spec(undefined, { comparison: { status: 'unavailable' }, changedLabels: undefined })), '162e91aa2284943b15dd78162e9f0b8f7662ba6746b0cca76220e7de654d51cf'],
    ['a review with no change', () => reviewerHandoff(spec(undefined, { comparison: { status: 'available', parts: [] }, changedLabels: [] })), 'ca1641d5433201e1076107a1d387a8b214a65c0f70254d0f621f779f50af24be'],
    ['a code review with 5,000 changed parts', () => reviewerHandoff(code(undefined, { comparison: { status: 'available', parts: ['x'] }, changedLabels: Array.from({ length: 5_000 }, (_, id) => `src/${id}.ts`) })), '05de9eab4bc8b137a3dab5cbd45051fb8dfc83b79ba5bcae1da62c5605c0b006'],
    ['the third model', () => adviserHandoff({ featureName: 'payments', adviser: 'neon-4', inputPath: 'review/rounds/code-c1-009-advice-input.json', changesPath: 'review/rounds/code-c1-001-changes.json', findings: ['F2', 'F3'] }), '77b90000839e172825d47dda9cd4c932e1aeb8edd9e3fe04ea3ee7da593df9b4'],
  ])('is byte-identical for %s', (_name, make, sha256) => {
    expect(hash(make())).toBe(sha256);
  });
});
