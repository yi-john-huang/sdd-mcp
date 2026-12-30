import * as taskE2ECheck from '../../../application/services/TaskE2ECheck';
import type { CoveringRun } from '../../../application/services/ReviewGateState';

const { addRun, argvOfText, checkCompletion, coveredFiles, requiredTestFiles, taskTestFiles } = taskE2ECheck as any;
type Json = Record<string, any>;
const COMMAND = ['npm', 'run', 'test:e2e'];
const [A, B] = ['src/a.e2e.test.ts', 'src/b.e2e.test.ts'];
const sha = (character: string): string => character.repeat(64);
const run = (files: Json, fields: Json = {}): CoveringRun => ({
  order: 1, at: '2026-12-30T00:00:00.000Z', argv: COMMAND, source: 'engine', files, tree: sha('c'), task_state: 'green-observed', ...fields,
}) as CoveringRun;

describe('coveredFiles', () => {
  it.each<[string, string[], string[]]>([
    ['the command alone', COMMAND, [A, B]],
    ['one path', [...COMMAND, A], [A]],
    ['a path after --', [...COMMAND, '--', B], [B]],
    ['two paths, and one of them two times', [...COMMAND, '--', B, A, B], [B, A]],
    ['-- with no path', [...COMMAND, '--'], []],
    ['a path of another task', [...COMMAND, 'src/other.e2e.test.ts'], []],
    ['one known and one unknown path', [...COMMAND, A, 'src/other.e2e.test.ts'], []],
    ['an extra option', [...COMMAND, '--bail', A], []],
    ['a second --', [...COMMAND, '--', '--', A], []],
    ['a part of the command', ['npm', 'run'], []],
    ['another command with a mapped file', ['node', '--version', A], []],
    ['no command', [], []],
  ])('reads %s', (_name, argv, expected) => {
    expect(coveredFiles(argv, COMMAND, [A, B])).toEqual(expected);
  });

  it('covers a path that looks like an option with the command alone only', () => {
    const option = '-x.e2e.test.ts';
    expect(coveredFiles(COMMAND, COMMAND, [option, A])).toEqual([option, A]);
    expect(coveredFiles([...COMMAND, option], COMMAND, [option, A])).toEqual([]);
    expect(coveredFiles([...COMMAND, '--', option], COMMAND, [option, A])).toEqual([]);
    expect(coveredFiles([...COMMAND, '_x.test.ts', './y.test.ts'], COMMAND, ['_x.test.ts', './y.test.ts'])).toEqual(['_x.test.ts', './y.test.ts']);
  });

  it('reads a command text that is joined with single spaces', () => {
    const spaced = 'src/my case.e2e.test.ts';
    const files = (text: string): string[] => coveredFiles(argvOfText(text, COMMAND, [A, B, spaced]), COMMAND, [A, B, spaced]);
    expect(files('npm run test:e2e')).toEqual([A, B, spaced]);
    expect(files(`npm run test:e2e -- ${A} ${spaced} ${B}`)).toEqual([A, spaced, B]);
    expect(files(`npm run test:e2e ${B}`)).toEqual([B]);
    for (const text of ['npm run test:e2e ', `npm run  test:e2e ${A}`, `npm run test:e2e -- `, `npm run test:e2e ${A} && true`, `npm run test:e2e${A}`, `node --version ${A}`]) expect(files(text)).toEqual([]);
  });
});

describe('the mapped test files of a task', () => {
  const cases = [
    { id: 'E2E-1', ownerTask: '1.1', testFile: A }, { id: 'E2E-2', ownerTask: '1.1', testFile: A }, { id: 'E2E-3', ownerTask: '1.1', testFile: B }, { id: 'E2E-4', ownerTask: '1.2', testFile: 'src/other.e2e.test.ts' }, { id: 'E2E-5', ownerTask: '1.1' },
  ].map((entry) => ({ title: 'x', covers: [], ...entry }));

  it('leaves out a file with only deferred cases', () => {
    expect(taskTestFiles(cases, '1.1')).toEqual([A, B]);
    expect(requiredTestFiles(cases, '1.1', {})).toEqual([A, B]);
    expect(requiredTestFiles(cases, '1.1', { 'E2E-1': {}, 'E2E-3': {} })).toEqual([A]);
    expect(requiredTestFiles(cases, '1.1', { 'E2E-1': {}, 'E2E-2': {}, 'E2E-3': {} })).toEqual([]);
    expect(requiredTestFiles(cases, '1.3', {})).toEqual([]);
  });
});

describe('addRun', () => {
  it('replaces the earlier run of a file and removes a record with no file', () => {
    const first = run({ [A]: sha('a'), [B]: sha('b') });
    const second = run({ [B]: sha('d') }, { order: 2 });
    expect(addRun([first], second)).toEqual([{ ...first, files: { [A]: sha('a') } }, second]);
    const third = run({ [A]: sha('e') }, { order: 3 });
    expect(addRun(addRun([first], second), third)).toEqual([second, third]);
    expect(first.files).toEqual({ [A]: sha('a'), [B]: sha('b') });
  });

  it('keeps 100 single runs of 100 files', () => {
    const files = Array.from({ length: 100 }, (_, id) => `src/${id}.e2e.test.ts`);
    const runs = files.reduce<CoveringRun[]>((all, file, order) => addRun(all, run({ [file]: sha('a') }, { order })), []);
    expect(runs).toHaveLength(100);
    expect(addRun(runs, run({ [files[7]!]: sha('b') }, { order: 200 }))).toHaveLength(100);
  });
});

describe('checkCompletion', () => {
  const TREE = sha('c');
  const check = (fields: Json = {}): Json => checkCompletion({
    command: COMMAND, testFiles: [A, B], files: { [A]: sha('a'), [B]: sha('b') }, runs: [run({ [A]: sha('a'), [B]: sha('b') })], mode: 'verified', hasVerifyCommand: false, tree: TREE, hasGreen: true, ...fields,
  });
  const open = (fields?: Json): string[] => check(fields).uncovered;

  it('accepts one or more stored runs of the present content', () => {
    expect(check()).toMatchObject({ missing: [], uncovered: [] });
    const single = [run({ [A]: sha('a') }, { argv: [...COMMAND, A] }), run({ [B]: sha('b') }, { argv: [...COMMAND, '--', B] })];
    expect(check({ runs: single })).toMatchObject({ uncovered: [], kept: single });
    expect(open({ runs: [single[0]] })).toEqual([B]);
    expect(open({ runs: [] })).toEqual([A, B]);
  });

  it('names each missing file, and does not name it as uncovered', () => {
    expect(check({ files: { [A]: sha('a'), [B]: undefined } })).toMatchObject({ missing: [B], uncovered: [] });
  });

  it('needs a run of the present file, command, and source', () => {
    expect(open({ files: { [A]: sha('a'), [B]: sha('d') } })).toEqual([B]);
    expect(open({ command: ['npm', 'test'] })).toEqual([A, B]);
    const caller = [run({ [A]: sha('a'), [B]: sha('b') }, { source: 'caller' })];
    expect(open({ runs: caller })).toEqual([A, B]);
    expect(open({ runs: caller, mode: 'self-reported' })).toEqual([]);
    expect(open({ mode: 'self-reported' })).toEqual([]);
  });

  it.each<[string, string, string, string, boolean, boolean]>([
    ['two equal trees', TREE, TREE, 'red-observed', true, true],
    ['two different trees', TREE, sha('d'), 'green-observed', true, false],
    ['no tree now, after GREEN', TREE, 'unavailable', 'green-observed', true, true],
    ['no tree now, before GREEN', TREE, 'unavailable', 'red-observed', true, false],
    ['no tree at the run, before GREEN', 'unavailable', TREE, 'in-progress', true, false],
    ['no tree in a task with no GREEN', 'unavailable', 'unavailable', 'in-progress', false, true],
  ])('compares the trees: %s', (_name, runTree, tree, state, hasGreen, covers) => {
    expect(open({ runs: [run({ [A]: sha('a'), [B]: sha('b') }, { tree: runTree, task_state: state })], tree, hasGreen })).toEqual(covers ? [] : [A, B]);
  });

  describe('with the completion run', () => {
    const before = { [A]: sha('a'), [B]: sha('b') };
    const completion = (fields: Json = {}): Json => ({ argv: COMMAND, before, ...fields });

    it('covers its files only when no verify command is configured', () => {
      expect(check({ runs: [], completion: completion() })).toMatchObject({ uncovered: [], kept: [], completionFiles: [A, B] });
      expect(open({ runs: [], completion: completion(), hasVerifyCommand: true })).toEqual([A, B]);
      expect(open({ runs: [], completion: completion({ argv: [...COMMAND, A] }) })).toEqual([B]);
      expect(open({ runs: [], completion: completion({ argv: ['node', '--version', A] }) })).toEqual([A, B]);
    });

    it('covers a file that existed before the run and did not change', () => {
      expect(open({ runs: [], completion: completion({ before: { [A]: sha('a') } }) })).toEqual([B]);
      expect(open({ runs: [], completion: completion({ before: { [A]: sha('a'), [B]: sha('d') } }) })).toEqual([B]);
    });

    it('gets only the files that no stored run covers, and drops a run that covers nothing', () => {
      const [kept, old] = [run({ [A]: sha('a') }), run({ [B]: sha('d') })];
      expect(check({ runs: [kept, old], completion: completion() })).toEqual({ missing: [], uncovered: [], kept: [kept], completionFiles: [B] });
    });
  });
});
