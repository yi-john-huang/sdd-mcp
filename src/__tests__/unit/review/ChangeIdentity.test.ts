import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { observationOf, observationToSave, observeChange, type ChangeObservation, type SavedObservation } from '../../../application/services/ChangeIdentity';
import { regressionCommandSha256, resolveEvidenceSettings } from '../../../application/services/EvidenceSettings';
import { initialReviewGates, type ReviewGates } from '../../../application/services/ReviewGateState';
import type { GitPort, GitResult } from '../../../domain/ports';
import type { TreeBinding } from '../../../domain/types';
import { observeTree } from '../../../application/services/WorkingTreeFingerprint';
import { NodeGitAdapter } from '../../../infrastructure/adapters/NodeGitAdapter';

const [A, B] = ['a'.repeat(64), 'b'.repeat(64)];
const [C1, C2] = ['1'.repeat(64), '2'.repeat(64)];
const bound = (sha256: string): TreeBinding => ({ status: 'bound', sha256, head: null, prefix: '' });
const lost: TreeBinding = { status: 'unavailable', reason: 'git-failed' };

describe('the epoch and the subject key', () => {
  /** Each step looks at a tree and a command, and saves the result as status does. */
  const keys = (...steps: Array<[TreeBinding, string?]>): string[] => {
    let saved: SavedObservation | undefined;
    return steps.map(([tree, command = C1]) => {
      const observation = observationOf(saved, tree, command);
      saved = observation?.observed;
      return observation?.subject;
    });
  };

  it.each<[string, Array<[TreeBinding, string?]>, string[]]>([
    ['an edit from A to B and back to A', [[bound(A)], [bound(B)], [bound(A)]], [`${A}#1`, `${B}#2`, `${A}#3`]],
    ['the same content', [[bound(A)], [bound(A)]], [`${A}#1`, `${A}#1`]],
    ['a git failure of one call', [[bound(A)], [lost], [bound(A)]], [`${A}#1`, 'unavailable#1', `${A}#1`]],
    ['a change during a git failure', [[bound(A)], [lost], [bound(B)]], [`${A}#1`, 'unavailable#1', `${B}#2`]],
    ['a command that is changed and restored', [[bound(A)], [bound(A), C2], [bound(A), C1]], [`${A}#1`, `${A}#2`, `${A}#3`]],
    ['a changed command with no tree', [[lost], [lost, C2], [lost, C1]], ['unavailable#1', 'unavailable#2', 'unavailable#3']],
    ['a changed tree and command together', [[bound(A)], [bound(B), C2]], [`${A}#1`, `${B}#2`]],
    ['a first tree after no tree', [[lost], [bound(A)]], ['unavailable#1', `${A}#2`]],
  ])('should follow %s', (_name, steps, expected) => {
    expect(keys(...steps)).toEqual(expected);
  });

  it('should keep the saved identity while there is no tree', () => {
    expect(observationOf({ identity: A, command_sha256: C1, epoch: 4 }, lost, C2)).toEqual({ tree: lost, subject: 'unavailable#5', observed: { identity: A, command_sha256: C2, epoch: 5 }, changed: true });
  });

  it('should save only a changed observation, after every task and before the completion', () => {
    const gates = initialReviewGates();
    const completed: ReviewGates = { ...gates, completed: { identity: A, regression: 'passed', code_review: 'consensus' } };
    const first = observationOf(undefined, bound(A), C1);
    const observed = { identity: A, command_sha256: C1, epoch: 1 };
    expect(observationToSave(gates, true, first)).toEqual(observed);
    expect(observationToSave(gates, false, first)).toBeUndefined();
    expect(observationToSave(completed, true, first)).toBeUndefined();
    expect(observationToSave({ ...gates, observed }, true, observationOf(observed, bound(A), C1))).toBeUndefined();
    expect(gates).toEqual(initialReviewGates());
  });
});

describe('the change identity of a repository', () => {
  const adapter = new NodeGitAdapter();
  const settings = resolveEvidenceSettings({}, { evidence: { regressionCommand: ['npm', 'test'], regressionCommandChanges: 1 } });
  let repo: string;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
  const write = (file: string, content: string) => {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), content);
  };
  const look = (gates: ReviewGates = initialReviewGates(), port: GitPort | undefined = adapter, deadlineMs = 10_000): Promise<ChangeObservation> =>
    observeChange({ git: port, projectRoot: repo, deadlineMs }, gates, settings);

  beforeEach(() => {
    repo = mkdtempSync(path.join(os.tmpdir(), 'sdd-identity-'));
    git('init', '-q');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 'T');
    git('config', 'commit.gpgsign', 'false');
    write('src/a.ts', 'one');
    write('.gitignore', 'ignored/\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it.each<[string, () => void, boolean]>([
    ['an edit', () => write('src/a.ts', 'two'), true],
    ['an edit in .spec/steering', () => write('.spec/steering/tech.md', 'x'), true],
    ['an edit of the project config', () => write('.spec/sdd-config.json', '{}'), true],
    ['an untracked file', () => write('src/new.ts', 'x'), true],
    ['an edit in .spec/specs', () => write('.spec/specs/one/spec.json', '{}'), false],
    ['an edit in .spec/reviews', () => write('.spec/reviews/one.json', '{}'), false],
    ['an ignored file', () => write('ignored/a', 'x'), false],
    ['an edit and its undo between two looks', () => { write('src/a.ts', 'two'); write('src/a.ts', 'one'); }, false],
  ])('should treat %s correctly', async (_name, change, differs) => {
    const first = await look();
    expect(first).toMatchObject({ subject: expect.stringMatching(/^[a-f0-9]{64}#1$/), observed: { command_sha256: regressionCommandSha256(settings), epoch: 1 }, changed: true });
    change();
    const second = await look({ ...initialReviewGates(), observed: first.observed });
    expect(second.changed).toBe(differs);
    expect(second.observed.epoch).toBe(differs ? 2 : 1);
    expect(second.subject === first.subject).toBe(!differs);
  });

  it.each([' space', ':colon', ':(top)', 'a[b]*', 'tail '])('should see each edit in a project folder with the name %j', async (folder) => {
    write(`${folder}/src/b.ts`, 'one');
    git('add', '-A');
    git('commit', '-q', '-m', 'folder');
    const inside = (gates: ReviewGates) => observeChange({ git: adapter, projectRoot: path.join(repo, folder), deadlineMs: 10_000 }, gates, settings);
    const first = await inside(initialReviewGates());
    write('src/a.ts', 'outside the project');
    expect(await inside({ ...initialReviewGates(), observed: first.observed })).toMatchObject({ changed: false });
    write(`${folder}/src/b.ts`, 'two');
    const second = await inside({ ...initialReviewGates(), observed: first.observed });
    expect(second.changed).toBe(true);
    git('commit', '-qam', 'two');
    expect(await inside({ ...initialReviewGates(), observed: second.observed })).toMatchObject({ changed: false });
  });

  it.each(['GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS'])('should never read a project folder as empty when %s is set', async (name) => {
    write('app/src/b.ts', 'one');
    git('add', '-A');
    git('commit', '-q', '-m', 'app');
    // Jest gives a test its own `process.env`, so the variable goes to git directly.
    const port: GitPort = {
      run: (args, cwd, input) => new Promise((resolve) => {
        const child = execFile('git', [...args], { cwd, encoding: 'buffer', env: { ...process.env, [name]: '1' } }, (error, stdout) => resolve(error ? { ok: false } : { ok: true, stdout }));
        child.stdin?.end(input);
      }),
    };
    const inside = async (from: GitPort) => (await observeChange({ git: from, projectRoot: path.join(repo, 'app'), deadlineMs: 10_000 }, initialReviewGates(), settings)).tree;
    for (const content of ['one', 'two']) {
      write('app/src/b.ts', content);
      const seen = await inside(port);
      if (name.includes('LITERAL') || name.includes('NOGLOB')) expect(seen).toEqual(await inside(adapter));
      else expect(seen).toEqual({ status: 'unavailable', reason: 'git-failed' });
    }
  });

  const latin = (folder: string): Buffer => Buffer.concat([Buffer.from(`${folder}/`), Buffer.from([0xe9]), Buffer.from('order.ts')]);
  (process.platform === 'linux' ? it : it.skip).each([false, true])('should have no identity with a file name that is not UTF-8 (committed: %s)', async (committed) => {
    writeFileSync(latin(repo), 'one');
    if (committed) { git('add', '-A'); git('commit', '-q', '-m', 'latin'); }
    expect((await look()).tree).toEqual({ status: 'unavailable', reason: 'git-failed' });
    // A feature that is not gated keeps the earlier result.
    expect(await observeTree(adapter, repo)).toMatchObject({ status: 'bound' });
  });

  (process.platform === 'linux' ? it : it.skip)('should have no identity in a folder with a name that is not UTF-8', async () => {
    const folder = Buffer.concat([Buffer.from(`${repo}/caf`), Buffer.from([0xe9])]);
    mkdirSync(folder);
    writeFileSync(Buffer.concat([folder, Buffer.from('/order.ts')]), 'one');
    symlinkSync(folder, path.join(repo, 'cafe'));
    expect(await observeTree(adapter, path.join(repo, 'cafe'), 10_000, { strict: true })).toEqual({ status: 'unavailable', reason: 'git-failed' });
    git('init', '-q', 'cafe');
    expect(await observeTree(adapter, path.join(repo, 'cafe'), 10_000, { strict: true })).toEqual({ status: 'unavailable', reason: 'git-failed' });
  });

  it('should not change when the same content is committed', async () => {
    write('src/a.ts', 'two');
    const first = await look();
    expect(first).toMatchObject({ changed: true });
    git('commit', '-qam', 'two');
    expect(await look({ ...initialReviewGates(), observed: first.observed })).toMatchObject({ subject: first.subject, changed: false });
  });

  it.each<[string, () => GitPort | undefined, number, string]>([
    ['no git port', () => undefined, 10_000, 'git-unavailable'],
    ['no repository', () => ({ run: async (): Promise<GitResult> => ({ ok: false }) }), 10_000, 'not-a-git-repo'],
    ['a failed HEAD lookup', () => ({ run: (args, cwd, input) => (args.includes('HEAD') ? Promise.resolve({ ok: false }) : adapter.run(args, cwd, input)) }), 10_000, 'git-failed'],
    ['the deadline', () => ({ run: () => new Promise<GitResult>(() => undefined) }), 50, 'timeout'],
    ['too many files', () => { for (let index = 0; index < 2_001; index += 1) write(`many/${index}`, 'x'); return adapter; }, 10_000, 'too-many-changes'],
  ])('should change neither the identity nor the epoch with %s', async (_name, port, deadlineMs, reason) => {
    const observed = { identity: A, command_sha256: regressionCommandSha256(settings), epoch: 3 };
    const gates = { ...initialReviewGates(), observed };
    const git_ = port();
    const result = await observeChange({ git: git_, projectRoot: repo, deadlineMs }, gates, settings);
    expect(result).toEqual({ tree: { status: 'unavailable', reason }, subject: 'unavailable#3', observed, changed: false });
    expect(gates).toEqual({ ...initialReviewGates(), observed });
  });
});
