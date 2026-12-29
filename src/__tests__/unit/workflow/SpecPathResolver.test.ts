import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SpecPathEscapeError, SpecPathResolver } from '../../../application/services/SpecPathResolver';
import { NodeFileSystemAdapter } from '../../../infrastructure/adapters/NodeFileSystemAdapter';

describe('SpecPathResolver', () => {
  let projectRoot: string;
  let specsRoot: string;
  let featureRoot: string;
  let fileSystem: NodeFileSystemAdapter;
  let resolver: SpecPathResolver;

  /** Another process removes the path after the existence check and before the real path is resolved. */
  function removeAfterExistenceCheck(target: string): void {
    const exists = fileSystem.exists.bind(fileSystem);
    jest.spyOn(fileSystem, 'exists').mockImplementation(async candidate => {
      const found = await exists(candidate);
      if (candidate === target) await rm(target, { recursive: true });
      return found;
    });
  }

  beforeEach(async () => {
    projectRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'sdd-spec-path-')));
    specsRoot = path.join(projectRoot, '.spec', 'specs');
    featureRoot = path.join(specsRoot, 'payments');
    await mkdir(featureRoot, { recursive: true });
    fileSystem = new NodeFileSystemAdapter();
    resolver = new SpecPathResolver(fileSystem);
  });

  afterEach(async () => { await rm(projectRoot, { recursive: true, force: true }); });

  it('treats a file that disappears during the check as an absent file', async () => {
    const lock = path.join(featureRoot, '.workflow.lock');
    await writeFile(lock, 'other process');
    removeAfterExistenceCheck(lock);

    await expect(resolver.assertContained(featureRoot, lock)).resolves.toBeUndefined();
  });

  it('treats a feature directory that disappears during the check as an absent directory', async () => {
    removeAfterExistenceCheck(featureRoot);

    await expect(resolver.resolve(projectRoot, 'payments')).resolves.toEqual({ projectRoot, specsRoot, featureRoot });
  });

  it('still rejects a symlink that leaves the root', async () => {
    const outside = path.join(projectRoot, 'outside');
    await mkdir(outside);
    const link = path.join(featureRoot, 'context');
    await symlink(outside, link);
    await symlink(outside, path.join(specsRoot, 'escaped'));

    await expect(resolver.assertContained(featureRoot, link)).rejects.toBeInstanceOf(SpecPathEscapeError);
    await expect(resolver.resolve(projectRoot, 'escaped')).rejects.toBeInstanceOf(SpecPathEscapeError);
  });

  it('still reports a missing root and a real path that cannot be read', async () => {
    const file = path.join(featureRoot, 'spec.json');
    await writeFile(file, '{}');
    const missingRoot = Object.assign(new Error('root is gone'), { code: 'ENOENT' });
    const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
    const resolveReal = jest.spyOn(fileSystem, 'realpath');

    resolveReal.mockImplementation(async candidate => { if (candidate === featureRoot) throw missingRoot; return candidate; });
    await expect(resolver.assertContained(featureRoot, file)).rejects.toBe(missingRoot);

    resolveReal.mockImplementation(async candidate => { if (candidate === file) throw denied; return candidate; });
    await expect(resolver.assertContained(featureRoot, file)).rejects.toBe(denied);
  });
});
