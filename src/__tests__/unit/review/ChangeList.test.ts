import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { featureChanges } from '../../../application/services/ChangeIdentity';
import { prepareEvent } from '../../../application/services/ReviewEventStore';
import { initialReviewGates, type ReviewGates } from '../../../application/services/ReviewGateState';
import { serializeTreeBinding } from '../../../application/services/TreeBindingCodec';
import { observeTree } from '../../../application/services/WorkingTreeFingerprint';
import type { GitPort, GitResult } from '../../../domain/ports';
import { NodeGitAdapter } from '../../../infrastructure/adapters/NodeGitAdapter';

const BLOB = 'c'.repeat(40);
const HEAD = 'b'.repeat(40);

describe('the feature change list', () => {
  const adapter = new NodeGitAdapter();
  let repo: string;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
  const write = (file: string, content = 'x') => {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), content);
  };
  const commit = () => { git('add', '-A'); git('commit', '-q', '-m', 'step'); };
  const names = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}/${String(index).padStart(4, '0')}.txt`);
  /** The gates of a feature that starts now. */
  const start = async (): Promise<ReviewGates> => ({ ...initialReviewGates(), feature_start: serializeTreeBinding(await observeTree(adapter, repo, undefined, { strict: true })) });
  const list = (gates: ReviewGates, port: GitPort | undefined = adapter, deadlineMs = 10_000) => featureChanges({ git: port, projectRoot: repo, deadlineMs }, gates);
  const failure = (run: Promise<unknown>) => run.then((value) => ({ value }), ({ code, message, details }) => ({ code, message, details }));

  beforeEach(() => {
    repo = mkdtempSync(path.join(os.tmpdir(), 'sdd-changes-'));
    git('init', '-q');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 'T');
    git('config', 'commit.gpgsign', 'false');
    write('src/a.ts', 'one');
    write('src/gone.ts');
    commit();
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it('should hold committed, uncommitted, new, and deleted files, and no workflow record', async () => {
    const gates = await start();
    write('src/a.ts', 'two');
    commit();
    write('src/b.ts');
    write('src/ünïcode name.ts');
    write('.spec/specs/one/spec.json');
    rmSync(path.join(repo, 'src/gone.ts'));
    const result = await list(gates);
    expect(result).toMatchObject({ tree: { status: 'bound' }, paths: ['src/a.ts', 'src/b.ts', 'src/gone.ts', 'src/ünïcode name.ts'] });
  });

  it('should hold a file that was uncommitted at the start and is now reverted', async () => {
    const files = names('early', 200);
    files.forEach((file) => write(file));
    const gates = await start();
    expect(gates.feature_start).toMatchObject({ dirty_truncated: false });
    rmSync(path.join(repo, files[7] as string));
    expect(await list(gates)).toMatchObject({ paths: [files[7]] });
  });

  it('should be complete for a clean start and 500 uncommitted files now', async () => {
    const gates = await start();
    const files = names('late', 500);
    files.forEach((file) => write(file));
    expect(await list(gates)).toMatchObject({ paths: files });
  });

  it('should fail when the starting commit no longer exists, and name it', async () => {
    const gates = { ...await start(), feature_start: { status: 'bound', sha256: 'a'.repeat(64), head: HEAD, prefix: '', dirty: [], dirty_truncated: false } };
    expect(await failure(list(gates))).toMatchObject({ code: 'ChangeCoverageUnavailable', message: expect.stringContaining('human review'), details: { startCommit: HEAD } });
  });

  it.each<[string, Record<string, unknown> | undefined]>([
    ['is missing', undefined],
    ['had no tree', { status: 'unavailable', reason: 'timeout' }],
    ['did not fit the format', { status: 'bound', sha256: 'a'.repeat(64), head: HEAD, prefix: '', dirty: [], dirty_truncated: true }],
  ])('should fail when the starting point %s, also for unchanged content', async (_name, feature_start) => {
    const gates = { ...initialReviewGates(), ...(feature_start ? { feature_start } : {}) };
    expect(await failure(list(gates))).toMatchObject({ code: 'ChangeCoverageUnavailable' });
  });

  it.each<[string, () => GitPort | undefined, number, string]>([
    ['no git port', () => undefined, 10_000, 'git-unavailable'],
    ['no repository', () => ({ run: async (): Promise<GitResult> => ({ ok: false }) }), 10_000, 'not-a-git-repo'],
    ['a git failure', () => ({ run: (args, cwd, input) => (args[0] === 'ls-tree' ? Promise.resolve({ ok: false }) : adapter.run(args, cwd, input)) }), 10_000, 'git-failed'],
    ['the deadline', () => ({ run: () => new Promise<GitResult>(() => undefined) }), 50, 'timeout'],
    ['more than 2,000 uncommitted files', () => { names('many', 2_001).forEach((file) => write(file)); return adapter; }, 10_000, 'too-many-changes'],
  ])('should give the reason when the current tree is unavailable: %s', async (_name, port, deadlineMs, reason) => {
    const gates = await start();
    const source = port();
    expect(await failure(featureChanges({ git: source, projectRoot: repo, deadlineMs }, gates))).toMatchObject({ code: 'ChangeIdentityUnavailable', message: expect.stringContaining(reason), details: { reason } });
  });

  /** Git answers with these files at HEAD and a clean tree, so that a long list needs no real files. */
  const headWith = (files: readonly string[]): GitPort => ({
    run: (args, cwd, input) => (args[0] === 'ls-tree' && args.includes(git('rev-parse', 'HEAD').trim())
      ? Promise.resolve({ ok: true, stdout: Buffer.from(files.map((file) => `100644 blob ${BLOB}\t${file}\0`).join('')) } as GitResult)
      : adapter.run(args, cwd, input)),
  });
  /** A start with no commit, so every file at HEAD is a change. */
  const emptyStart = (): ReviewGates => ({ ...initialReviewGates(), feature_start: { status: 'bound', sha256: 'a'.repeat(64), head: null, prefix: '', dirty: [], dirty_truncated: false } });

  it('should accept 5,000 files and refuse 5,001', async () => {
    expect((await list(emptyStart(), headWith(names('n', 5_000))))?.paths).toHaveLength(5_000);
    const refused = await failure(list(emptyStart(), headWith(names('n', 5_001))));
    expect(refused).toMatchObject({ code: 'ChangeCoverageUnavailable', message: expect.stringContaining('5000') });
  });

  it('should refuse a list above 4 MiB, and each accepted list should fit one event file', async () => {
    const long = (count: number) => Array.from({ length: count }, (_, index) => `${String(index).padStart(4, '0')}/${'p'.repeat(1_990)}`);
    const { paths } = await list(emptyStart(), headWith(long(2_090))) ?? { paths: [] };
    expect(paths).toHaveLength(2_090);
    expect(() => prepareEvent({ type: 'code', cycle: 1, n: 1, at: new Date().toISOString() }, 'changes', { scope: 'feature', round: 1, paths: [...paths] })).not.toThrow();
    expect(await failure(list(emptyStart(), headWith(long(2_110))))).toMatchObject({ code: 'ChangeCoverageUnavailable', message: expect.stringContaining('4 MiB') });
  });
});
