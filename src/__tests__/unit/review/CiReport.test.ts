import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ciReport } from '../../../application/services/CiReport';
import { NodeFileSystemAdapter } from '../../../infrastructure/adapters/NodeFileSystemAdapter';
import { createEngine, design, initializeUngated, requirements, ScriptedProcessPort } from '../workflow/evidence-harness';

const ROOT = '/project';
const COMMAND = ['npm', 'run', 'test:e2e'];
const LINE = 'npm run test:e2e';
const KIB_256 = 256 * 1024;

/** A file system that holds the given files; an Error as the content makes the read of that file fail. */
function stub(files: Record<string, string | Error>) {
  const reads: string[] = [];
  const relative = (file: string) => path.relative(ROOT, file);
  return {
    reads,
    exists: async (file: string) => Object.keys(files).some((name) => name === relative(file) || name.startsWith(`${relative(file)}/`)),
    realpath: async (file: string) => file,
    readdir: async (directory: string) => {
      const names = Object.keys(files).filter((name) => path.dirname(name) === relative(directory)).map((name) => path.basename(name));
      if (names.length === 0) throw new Error('ENOENT');
      return names;
    },
    stat: async (file: string) => {
      if (!(relative(file) in files)) throw new Error('ENOENT');
      return { isFile: () => true, isDirectory: () => false };
    },
    readFileStart: async (file: string, maxBytes: number) => {
      reads.push(relative(file));
      const content = files[relative(file)];
      if (content instanceof Error) throw content;
      return Buffer.from(content as string).subarray(0, maxBytes).toString('utf8');
    },
  };
}
const report = (files: Record<string, string | Error>, command: readonly string[] | undefined = COMMAND) => ciReport(ROOT, command, stub(files));

describe('CI report', () => {
  it.each([
    '.github/workflows/ci.yml', '.github/workflows/ci.yaml', '.gitlab-ci.yml', '.circleci/config.yml', 'azure-pipelines.yml', 'bitbucket-pipelines.yml', 'Jenkinsfile',
  ])('should find the command in %s', async (file) => {
    expect(await report({ [file]: `steps:\n  - run: ${LINE}\n` })).toEqual({ status: 'found', path: file });
  });

  it('should find the command as an item of a YAML list', async () => {
    expect(await report({ '.gitlab-ci.yml': `e2e:\n  script:\n    - npm ci\n    - ${LINE}\n` })).toEqual({ status: 'found', path: '.gitlab-ci.yml' });
  });

  it('should give the first path when two files contain the command', async () => {
    expect(await report({ Jenkinsfile: LINE, '.github/workflows/b.yml': LINE, '.github/workflows/a.yml': LINE })).toEqual({ status: 'found', path: '.github/workflows/a.yml' });
  });

  it('should give not-found when no configuration contains the command or no command is configured', async () => {
    expect(await report({ '.github/workflows/ci.yml': 'run: npm test' })).toEqual({ status: 'not-found' });
    expect(await ciReport(ROOT, undefined, stub({ '.github/workflows/ci.yml': 'run: npm test' }))).toEqual({ status: 'not-found' });
  });

  it('should give no-ci-config when no known file exists', async () => {
    expect(await report({})).toEqual({ status: 'no-ci-config' });
    expect(await report({ '.github/workflows/notes.md': LINE, 'ci.yml': LINE })).toEqual({ status: 'no-ci-config' });
  });

  it('should search only the first 256 KiB of a large file', async () => {
    const before = 'x'.repeat(KIB_256 - LINE.length);
    expect(await report({ Jenkinsfile: `${before}${LINE}${'x'.repeat(KIB_256)}` })).toEqual({ status: 'found', path: 'Jenkinsfile' });
    expect(await report({ Jenkinsfile: `${before}x${LINE}` })).toEqual({ status: 'not-found' });
  });

  it('should read at most 50 files', async () => {
    const files = Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`.github/workflows/${String(index).padStart(2, '0')}.yml`, 'run: npm test']));
    const fileSystem = stub({ ...files, '.github/workflows/50.yml': LINE });
    expect(await ciReport(ROOT, COMMAND, fileSystem)).toEqual({ status: 'not-found' });
    expect(fileSystem.reads).toHaveLength(50);
  });

  it('should treat a file with a read error as a file with no match', async () => {
    expect(await report({ '.gitlab-ci.yml': new Error('EACCES') })).toEqual({ status: 'not-found' });
    expect(await report({ '.gitlab-ci.yml': new Error('EACCES'), Jenkinsfile: LINE })).toEqual({ status: 'found', path: 'Jenkinsfile' });
  });
});

describe('CI report on a real folder', () => {
  it('should not list a workflow folder outside the project', async () => {
    const folder = await mkdtemp(path.join(os.tmpdir(), 'sdd-ci-'));
    try {
      const root = path.join(folder, 'project');
      await mkdir(path.join(root, '.github'), { recursive: true });
      await mkdir(path.join(folder, 'outside'));
      await symlink('../../outside', path.join(root, '.github/workflows'));
      const fileSystem = new NodeFileSystemAdapter();
      const list = jest.spyOn(fileSystem, 'readdir');
      expect(await ciReport(root, COMMAND, fileSystem)).toEqual({ status: 'no-ci-config' });
      expect(list).not.toHaveBeenCalled();
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('should read no more than the limit, and nothing outside the project', async () => {
    const folder = await mkdtemp(path.join(os.tmpdir(), 'sdd-ci-'));
    try {
      const root = path.join(folder, 'project');
      await mkdir(root);
      const large = `${LINE}\n${'x'.repeat(1024 * 1024)}`;
      await writeFile(path.join(folder, 'outside.yml'), large);
      await symlink('../outside.yml', path.join(root, '.gitlab-ci.yml'));
      const fileSystem = new NodeFileSystemAdapter();
      const start = jest.spyOn(fileSystem, 'readFileStart');
      const whole = jest.spyOn(fileSystem, 'readFile');
      expect(await ciReport(root, COMMAND, fileSystem)).toEqual({ status: 'no-ci-config' });
      expect(start).not.toHaveBeenCalled();
      await writeFile(path.join(root, 'Jenkinsfile'), large);
      expect(await ciReport(root, COMMAND, fileSystem)).toEqual({ status: 'found', path: 'Jenkinsfile' });
      expect((await start.mock.results[0]?.value as string).length).toBe(KIB_256);
      expect(whole).not.toHaveBeenCalled();
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});

describe('CI report in a tasks submission', () => {
  const tasks = [
    '# Tasks', '## Tasks', '### 1.1 Create the order', '**Covers:** FR-1, D-1', '**Dependencies:** none', '**TDD:** required', '**Affected artifacts:** src/a.e2e.test.ts',
    '**Acceptance criteria:** 1. x', '**Verification:** Run the test.', '## Acceptance regression map', '### E2E-1: Order', '**Covers:** FR-1.1', '**Owner task:** 1.1',
    '**Test file:** src/a.e2e.test.ts', '**Given:** A cart.', '**When:** The shopper pays.', '**Then:** One order exists.',
  ].join('\n');

  it('should be in the result of a gated feature only, with no process call, and should not change the validation', async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'sdd-ci-'));
    try {
      const port = new ScriptedProcessPort([]);
      const engine = createEngine(new NodeFileSystemAdapter(), { port });
      await mkdir(path.join(projectRoot, '.spec'));
      await writeFile(path.join(projectRoot, '.spec/sdd-config.json'), JSON.stringify({ evidence: { regressionCommand: COMMAND } }));
      await writeFile(path.join(projectRoot, 'Jenkinsfile'), `sh '${LINE}'`);
      for (const featureName of ['gated', 'older']) {
        if (featureName === 'gated') await engine.initializeFeature({ projectRoot, featureName, description: 'x', language: 'en' });
        else await initializeUngated(engine, { projectRoot, featureName });
        for (const [phase, content] of [['requirements', requirements], ['design', design]] as const) {
          const result = await engine.submitPhaseArtifact({ projectRoot, featureName, phase, content, expectedRevision: 0, expectedArtifactSha256: null });
          expect(result).not.toHaveProperty('ciReport');
          await engine.approve({ projectRoot, featureName, phase, expectedRevision: 1, expectedArtifactSha256: result.artifact.sha256 });
        }
        const calls = port.requests.length;
        const result = await engine.submitPhaseArtifact({ projectRoot, featureName, phase: 'tasks', content: tasks, expectedRevision: 0, expectedArtifactSha256: null, reviewTestCases: false });
        expect(result).toMatchObject({ validation: { status: 'passed' }, approvalRequired: true });
        expect((result as { ciReport?: unknown }).ciReport).toEqual(featureName === 'gated' ? { status: 'found', path: 'Jenkinsfile' } : undefined);
        expect(port.requests).toHaveLength(calls);
      }
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  });
});
