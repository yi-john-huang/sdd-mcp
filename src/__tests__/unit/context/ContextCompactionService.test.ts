import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, mkdir, writeFile, readdir, stat, realpath, unlink, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ContextBudgetExceededError,
  ContextBudgetTooSmallError,
  ContextCompactionService,
  PhaseNotApprovedError,
} from '../../../application/services/ContextCompactionService';
import { SpecPathEscapeError } from '../../../application/services/SpecPathResolver';
import { FileSystemPort, LoggerPort } from '../../../domain/ports';
import { atomicWriteFile } from '../../../utils/atomicWrite';

class NodeTestFileSystem implements FileSystemPort {
  readFile(filePath: string): Promise<string> { return readFile(filePath, 'utf8'); }
  writeFile(filePath: string, content: string): Promise<void> { return writeFile(filePath, content, 'utf8'); }
  writeFileAtomic(filePath: string, content: string): Promise<void> { return atomicWriteFile(filePath, content); }
  async exists(filePath: string): Promise<boolean> { try { await stat(filePath); return true; } catch { return false; } }
  mkdir(dirPath: string): Promise<void> { return mkdir(dirPath, { recursive: true }).then(() => undefined); }
  readdir(dirPath: string): Promise<string[]> { return readdir(dirPath); }
  stat(filePath: string): Promise<{ isFile(): boolean; isDirectory(): boolean }> { return stat(filePath); }
  realpath(filePath: string): Promise<string> { return realpath(filePath); }
  unlink(filePath: string): Promise<void> { return unlink(filePath); }
}

const logger: LoggerPort = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
const featureName = 'auth-flow';

describe('ContextCompactionService v4', () => {
  let projectRoot: string;
  let featureRoot: string;
  let service: ContextCompactionService;

  async function writeSpec(
    approvals: Record<string, { generated: boolean; approved: boolean; artifact_sha256?: string }>,
    review = { required: true, reviewed: false },
  ): Promise<void> {
    await writeFile(path.join(featureRoot, 'spec.json'), JSON.stringify({ feature_name: featureName, approvals, workflow_options: { review_test_cases: review.required }, checkpoints: { test_cases: review } }), 'utf8');
  }

  beforeEach(async () => {
    projectRoot = await mkdtemp(path.join(os.tmpdir(), 'sdd-context-v4-'));
    featureRoot = path.join(projectRoot, '.spec', 'specs', featureName);
    await mkdir(featureRoot, { recursive: true });
    await Promise.all([
      writeFile(path.join(featureRoot, 'requirements.md'), '# Requirements\n- The system MUST authenticate users.\n- Shared duplicate.\n', 'utf8'),
      writeFile(path.join(featureRoot, 'design.md'), '# Design\n- Shared duplicate.\n- Use an isolated AuthService.\n', 'utf8'),
      writeFile(path.join(featureRoot, 'tasks.md'), '# Tasks\n- Shared duplicate.\n- Write focused tests.\n'.repeat(100), 'utf8'),
    ]);
    await writeSpec({ requirements: { generated: false, approved: false }, design: { generated: false, approved: false }, tasks: { generated: false, approved: false } });
    service = new ContextCompactionService(new NodeTestFileSystem(), logger);
  });

  afterEach(async () => { await rm(projectRoot, { recursive: true, force: true }); });

  it('never loads the project correction log into feature context', async () => {
    const marker = 'CORRECTION_LOG_MARKER_DO_NOT_LOAD';
    await writeFile(path.join(projectRoot, '.spec', 'corrections.md'), `# Corrections\n- ${marker}\n`, 'utf8');
    await writeSpec({ requirements: { generated: true, approved: false }, design: { generated: false, approved: false }, tasks: { generated: false, approved: false } });
    const init = await service.loadContext({ projectRoot, featureName });
    const full = await service.loadContext({ projectRoot, featureName, mode: 'full', phase: 'requirements', includeUnapproved: true });
    expect(init.content).not.toContain(marker);
    expect(full.content).not.toContain(marker);
  });

  it('returns bounded init state and excludes generated unapproved drafts by default', async () => {
    const init = await service.loadContext({ projectRoot, featureName });
    expect(init.effectivePhase).toBe('init');
    expect(init.phaseStatus).toBe('init');
    expect(init.content).toContain('Generate requirements');
    expect(init.content).not.toContain('authenticate users');
    expect(init.payloadEstimatedTokens).toBeLessThanOrEqual(2048);

    await writeSpec({ requirements: { generated: true, approved: false }, design: { generated: false, approved: false }, tasks: { generated: false, approved: false } });
    const excluded = await service.loadContext({ projectRoot, featureName, mode: 'standard' });
    expect(excluded.effectivePhase).toBe('init');
    await expect(service.loadContext({ projectRoot, featureName, phase: 'requirements' })).rejects.toBeInstanceOf(PhaseNotApprovedError);
    const draft = await service.loadContext({ projectRoot, featureName, mode: 'full', phase: 'requirements', includeUnapproved: true });
    expect(draft.phaseStatus).toBe('unapproved');
    expect(draft.content).toContain('authenticate users');
    expect(draft.content).toContain('Continue the requirements Skill to revise, validate, and request approval');
    expect(draft.content).not.toContain('Continue with the design Skill');
  });

  it('rejects drift while reading an approved artifact', async () => {
    const approved = '# Requirements\n- Approved bytes.\n';
    await writeFile(path.join(featureRoot, 'requirements.md'), approved, 'utf8');
    await writeSpec({
      requirements: {
        generated: true,
        approved: true,
        artifact_sha256: createHash('sha256').update(approved).digest('hex'),
      },
      design: { generated: false, approved: false },
      tasks: { generated: false, approved: false },
    });
    await writeFile(path.join(featureRoot, 'requirements.md'), `${approved}- manual edit\n`, 'utf8');

    await expect(service.loadContext({ projectRoot, featureName }))
      .rejects.toMatchObject({ code: 'ArtifactDrift', phase: 'requirements' });
  });

  it('selects only approved documents through the effective phase and deduplicates globally', async () => {
    await writeSpec({ requirements: { generated: true, approved: true }, design: { generated: true, approved: true }, tasks: { generated: true, approved: false } });
    const standard = await service.loadContext({ projectRoot, featureName, mode: 'standard' });
    expect(standard.effectivePhase).toBe('design');
    expect(standard.content).toContain('AuthService');
    expect(standard.content).not.toContain('Write focused tests');
    expect(standard.content?.match(/Shared duplicate/g)).toHaveLength(1);
    expect(standard.payloadEstimatedTokens).toBeLessThanOrEqual(4096);
  });

  it('enforces request-specific underflow and full overflow without truncation', async () => {
    await writeSpec({ requirements: { generated: true, approved: true }, design: { generated: true, approved: true }, tasks: { generated: true, approved: true } }, { required: true, reviewed: true });
    await expect(service.loadContext({ projectRoot, featureName, maxEstimatedTokens: 1 })).rejects.toBeInstanceOf(ContextBudgetTooSmallError);
    await expect(service.loadContext({ projectRoot, featureName, mode: 'full', maxEstimatedTokens: 50 })).rejects.toBeInstanceOf(ContextBudgetExceededError);
    const compact = await service.loadContext({ projectRoot, featureName, maxEstimatedTokens: 180 });
    expect(compact.payloadEstimatedTokens).toBeLessThanOrEqual(180);
  });

  it('persists one canonical compact handoff, reuses it, and honors the exact ETag', async () => {
    await writeSpec({ requirements: { generated: true, approved: true }, design: { generated: false, approved: false }, tasks: { generated: false, approved: false } });
    const first = await service.loadContext({ projectRoot, featureName });
    expect(first.cacheStatus).toBe('regenerated');
    expect(Number(first.content?.match(/Payload estimated tokens: (\d+)/)?.[1])).toBe(first.payloadEstimatedTokens);
    const second = await service.loadContext({ projectRoot, featureName });
    expect(second.cacheStatus).toBe('hit');
    expect(second.content).toBe(first.content);
    await writeFile(
      path.join(featureRoot, 'context', 'handoff.md'),
      `${first.content}${'x'.repeat(8_193)}`,
      'utf8',
    );
    const repaired = await service.loadContext({ projectRoot, featureName });
    expect(repaired.cacheStatus).toBe('regenerated');
    expect(repaired.payloadEstimatedTokens).toBeLessThanOrEqual(2_048);
    expect(repaired.content).toBe(first.content);
    await writeFile(
      path.join(featureRoot, 'context', 'handoff.md'),
      `${first.content}\ntampered`,
      'utf8',
    );
    const tampered = await service.loadContext({ projectRoot, featureName });
    expect(tampered.cacheStatus).toBe('regenerated');
    expect(tampered.content).toBe(first.content);
    const unchanged = await service.loadContext({ projectRoot, featureName, ifNoneMatch: first.fingerprint });
    expect(unchanged.cacheStatus).toBe('not-modified');
    expect(unchanged.content).toBeUndefined();
    await writeFile(path.join(featureRoot, 'requirements.md'), '# Requirements\n- Changed source.\n', 'utf8');
    const stale = await service.loadContext({ projectRoot, featureName });
    expect(stale.cacheStatus).toBe('regenerated');
    expect(stale.fingerprint).not.toBe(first.fingerprint);
    expect(await readdir(path.join(featureRoot, 'context'))).toEqual(['handoff.md']);
  });

  it('rejects traversal and symlink escapes for feature and document reads', async () => {
    await expect(service.loadContext({ projectRoot, featureName: '../escape' })).rejects.toThrow('Invalid feature name');
    const outside = await mkdtemp(path.join(os.tmpdir(), 'sdd-outside-'));
    const escapedFeature = path.join(projectRoot, '.spec', 'specs', 'escaped');
    await symlink(outside, escapedFeature);
    await expect(service.loadContext({ projectRoot, featureName: 'escaped' })).rejects.toBeInstanceOf(SpecPathEscapeError);
    await rm(outside, { recursive: true, force: true });

    await writeSpec({ requirements: { generated: true, approved: true }, design: { generated: false, approved: false }, tasks: { generated: false, approved: false } });
    await unlink(path.join(featureRoot, 'requirements.md'));
    const outsideFile = path.join(projectRoot, 'outside.md');
    await writeFile(outsideFile, 'secret', 'utf8');
    await symlink(outsideFile, path.join(featureRoot, 'requirements.md'));
    await expect(service.loadContext({ projectRoot, featureName })).rejects.toBeInstanceOf(SpecPathEscapeError);
  });
  it('rejects a symlinked canonical handoff directory before writing cache bytes', async () => {
    await writeSpec({
      requirements: { generated: true, approved: true },
      design: { generated: false, approved: false },
      tasks: { generated: false, approved: false },
    });
    const outside = await mkdtemp(path.join(os.tmpdir(), 'sdd-handoff-outside-'));
    await symlink(outside, path.join(featureRoot, 'context'));
    try {
      await expect(service.loadContext({ projectRoot, featureName }))
        .rejects.toBeInstanceOf(SpecPathEscapeError);
      await expect(readFile(path.join(outside, 'handoff.md'), 'utf8'))
        .rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('rejects workflow metadata belonging to a different feature directory', async () => {
    await writeFile(path.join(featureRoot, 'spec.json'), JSON.stringify({
      feature_name: 'different-feature',
      approvals: {
        requirements: { generated: false, approved: false },
        design: { generated: false, approved: false },
        tasks: { generated: false, approved: false },
      },
    }), 'utf8');

    await expect(service.loadContext({ projectRoot, featureName })).rejects.toThrow(
      'Feature metadata name does not match directory',
    );
  });
  it('includes bounded durable implementation progress without draft bodies', async () => {
    await writeFile(path.join(featureRoot, 'spec.json'), JSON.stringify({
      feature_name: featureName,
      phase: 'implementation',
      approvals: {
        requirements: { generated: true, approved: true },
        design: { generated: true, approved: true },
        tasks: { generated: true, approved: true },
      },
      workflow_options: { review_test_cases: false },
      checkpoints: { test_cases: { required: false, reviewed: false } },
      implementation: {
        revision: 3,
        tasks: {
          '1.1': { status: 'completed' },
          '1.2': { status: 'red-observed' },
        },
      },
    }), 'utf8');
    const result = await service.loadContext({ projectRoot, featureName, phase: 'implementation' });
    expect(result.effectivePhase).toBe('implementation');
    expect(result.content).toContain('## Implementation Progress');
    expect(result.content).toContain('Completed: 1/2');
    expect(result.content).toContain('1.2: red-observed');
    expect(result.content).toContain('Continue task 1.2 from red-observed');
    expect(result.payloadEstimatedTokens).toBeLessThanOrEqual(2048);
  });
  it('labels completed tasks as verified or self-reported once any evidence is recorded', async () => {
    const entry = (source: 'engine' | 'caller' | undefined, exitCode: number) => ({
      command: 'npm test', exit_code: exitCode, summary: 'x', observed_at: '2026-11-21T10:00:00.000Z', ...(source ? { source } : {}),
    });
    const implementationSpec = (tasks: Record<string, unknown>) => JSON.stringify({
      feature_name: featureName,
      phase: 'implementation',
      approvals: {
        requirements: { generated: true, approved: true },
        design: { generated: true, approved: true },
        tasks: { generated: true, approved: true },
      },
      workflow_options: { review_test_cases: false },
      checkpoints: { test_cases: { required: false, reviewed: false } },
      implementation: { revision: 7, tasks },
    });
    await writeFile(path.join(featureRoot, 'spec.json'), implementationSpec({
      '1.1': { status: 'completed', evidence: { red: entry('engine', 1), green: entry('engine', 0), verification: entry('engine', 0) } },
      '1.2': { status: 'completed', evidence: { verification: entry('caller', 0) } },
      '1.3': { status: 'completed', evidence: { red: entry('engine', 1), green: entry(undefined, 0), verification: entry('engine', 0) } },
      '1.4': { status: 'red-observed', evidence: { red: entry('engine', 1) } },
    }), 'utf8');
    const labelled = await service.loadContext({ projectRoot, featureName, phase: 'implementation' });
    expect(labelled.content).toContain('- 1.1: completed (verified)');
    expect(labelled.content).toContain('- 1.2: completed (self-reported)');
    expect(labelled.content).toContain('- 1.3: completed (self-reported)');
    expect(labelled.content).toContain('- 1.4: red-observed');
    expect(labelled.content).not.toContain('1.4: red-observed (');
    expect(labelled.payloadEstimatedTokens).toBeLessThanOrEqual(2048);

    await writeFile(path.join(featureRoot, 'spec.json'), implementationSpec({
      '1.1': { status: 'completed' },
      '1.2': { status: 'completed' },
    }), 'utf8');
    const unlabelled = await service.loadContext({ projectRoot, featureName, phase: 'implementation' });
    expect(unlabelled.content).toContain('Completed: 2/2');
    expect(unlabelled.content).not.toContain('1.1: completed');
  });

  it('bounds persisted blocker text in compact implementation progress', async () => {
    await writeFile(path.join(featureRoot, 'spec.json'), JSON.stringify({
      feature_name: featureName,
      phase: 'implementation',
      approvals: {
        requirements: { generated: true, approved: true },
        design: { generated: true, approved: true },
        tasks: { generated: true, approved: true },
      },
      workflow_options: { review_test_cases: false },
      checkpoints: { test_cases: { required: false, reviewed: false } },
      implementation: {
        revision: 2,
        tasks: {
          '1.1': { status: 'blocked', blocker: 'x'.repeat(2_000), dependencies: [] },
        },
      },
    }), 'utf8');

    const result = await service.loadContext({ projectRoot, featureName, phase: 'implementation' });
    expect(result.content).toContain(`${'x'.repeat(159)}…`);
    expect(result.content).not.toContain('x'.repeat(160));
    expect(result.payloadEstimatedTokens).toBeLessThanOrEqual(2048);
  });

  it('selects only dependency-ready tasks in implementation context', async () => {
    await writeFile(path.join(featureRoot, 'spec.json'), JSON.stringify({
      feature_name: featureName,
      phase: 'implementation',
      approvals: {
        requirements: { generated: true, approved: true },
        design: { generated: true, approved: true },
        tasks: { generated: true, approved: true },
      },
      workflow_options: { review_test_cases: false },
      checkpoints: { test_cases: { required: false, reviewed: false } },
      implementation: {
        revision: 2,
        tasks: {
          '1.1': { status: 'pending', dependencies: ['1.2'] },
          '1.2': { status: 'pending', dependencies: [] },
        },
      },
    }), 'utf8');

    const result = await service.loadContext({ projectRoot, featureName, phase: 'implementation' });
    expect(result.content).toContain('Start task 1.2.');
    expect(result.content).not.toContain('Start task 1.1.');
  });

  it('bounds implementation candidates in compact context', async () => {
    const implementationTasks = Object.fromEntries(
      Array.from({ length: 25 }, (_, index) => [
        `2.${index + 1}`,
        { status: 'pending', dependencies: [] },
      ]),
    );
    await writeFile(path.join(featureRoot, 'spec.json'), JSON.stringify({
      feature_name: featureName,
      phase: 'implementation',
      approvals: {
        requirements: { generated: true, approved: true },
        design: { generated: true, approved: true },
        tasks: { generated: true, approved: true },
      },
      workflow_options: { review_test_cases: false },
      checkpoints: { test_cases: { required: false, reviewed: false } },
      implementation: { revision: 1, tasks: implementationTasks },
    }), 'utf8');

    const result = await service.loadContext({ projectRoot, featureName, phase: 'implementation' });
    expect(result.content).toContain('and 5 more');
    expect(result.content).not.toContain('2.21');
    expect(result.payloadEstimatedTokens).toBeLessThanOrEqual(2048);
  });


});

describe('ContextCompactionService gate details', () => {
  const COMMAND = ['npm', 'run', 'test:e2e'];
  const CONFIG_LIMIT = 16_384;
  const DEFAULT_CHARACTERS = 2_048 * 4;
  const service = new ContextCompactionService(new NodeTestFileSystem(), logger);
  const approved = { generated: true, approved: true };
  const pending = { generated: false, approved: false };
  let projectRoot: string;

  const featureFolder = (name: string) => path.join(projectRoot, '.spec', 'specs', name);
  const gatesFile = (name: string) => path.join(featureFolder(name), 'context', 'gates.md');
  const sections = (count: number, items: number) => Array.from({ length: count }, (_, index) => [
    `### FR-${index + 1}: Part ${index + 1}`, '**Acceptance Criteria:**', ...Array.from({ length: items }, (_item, item) => `${item + 1}. Rule`),
  ].join('\n')).join('\n');
  const ranges = (count: number, items: number) => Array.from({ length: count }, (_, index) => `FR-${index + 1}.1-${items}`).join(', ');

  /** One feature with an approved design; `gated` is the only difference between two features of a test. */
  async function feature(name: string, gated: boolean, extra: Record<string, unknown> = {}, requirements = sections(2, 3)): Promise<void> {
    await mkdir(featureFolder(name), { recursive: true });
    await Promise.all(Object.entries({ requirements, design: '# Design\n- Use one service.\n', tasks: '# Tasks\n- Write tests.\n' })
      .map(([phase, content]) => writeFile(path.join(featureFolder(name), `${phase}.md`), content)));
    await writeFile(path.join(featureFolder(name), 'spec.json'), JSON.stringify({
      feature_name: name, approvals: { requirements: approved, design: approved, tasks: pending }, ...(gated ? { review_gates: { version: 1, revision: 0, last_action: 0, cycles: {} } } : {}), ...extra,
    }));
  }
  const configure = (evidence: Record<string, unknown>) => writeFile(path.join(projectRoot, '.spec', 'sdd-config.json'), JSON.stringify({ evidence }));
  const load = (name: string, options: Record<string, unknown> = {}) => service.loadContext({ projectRoot, featureName: name, ...options });
  /** An argv that makes the config file exactly as large as the runtime accepts. */
  function largestCommand(key: string, others: Record<string, unknown> = {}): string[] {
    const argv = ['npm', ...'abcd'.split('').map((letter) => letter.repeat(3_900))];
    const size = Buffer.byteLength(JSON.stringify({ evidence: { ...others, [key]: argv } }));
    argv.push('e'.repeat(CONFIG_LIMIT - size - 3));
    expect(Buffer.byteLength(JSON.stringify({ evidence: { ...others, [key]: argv } }))).toBe(CONFIG_LIMIT);
    return argv;
  }
  const blockedTasks = {
    approvals: { requirements: approved, design: approved, tasks: approved },
    implementation: { revision: 1, tasks: Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`${index + 10}.`.padEnd(50, '1'), { status: 'blocked', blocker: 'b'.repeat(200), dependencies: [] }])) },
  };

  beforeEach(async () => {
    projectRoot = await mkdtemp(path.join(os.tmpdir(), 'sdd-gate-context-'));
    await mkdir(path.join(projectRoot, '.spec'), { recursive: true });
  });
  afterEach(() => rm(projectRoot, { recursive: true, force: true }));

  it('gives both complete texts when only requirements and design are approved', async () => {
    await configure({ regressionCommand: COMMAND });
    await feature('gated', true, {}, sections(120, 10));
    const result = await load('gated');
    expect(result.gateDetails).toEqual({ criteria: ranges(120, 10), regressionCommand: JSON.stringify(COMMAND) });
    expect(result.content).toContain(`\n- Acceptance criteria: ${ranges(120, 10)}\n- Regression command: ${JSON.stringify(COMMAND)}\n`);
    const file = await readFile(gatesFile('gated'), 'utf8');
    expect(file).toContain(ranges(120, 10));
    expect(file).toContain(JSON.stringify(COMMAND));
  });

  it('says that no command is configured, and gives no details before the design is approved', async () => {
    await feature('gated', true);
    expect((await load('gated')).gateDetails).toEqual({ criteria: 'FR-1.1-3, FR-2.1-3', regressionCommand: 'not configured' });
    await feature('early', true, { approvals: { requirements: approved, design: pending, tasks: pending } });
    expect(await load('early')).not.toHaveProperty('gateDetails');
    await expect(stat(gatesFile('early'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('gives a feature that is not gated no field, no line, and no file', async () => {
    await configure({ regressionCommand: COMMAND });
    await feature('older', false);
    const result = await load('older');
    expect(result).not.toHaveProperty('gateDetails');
    expect(result.content).not.toMatch(/Gate details|Acceptance criteria:|Regression command/);
    expect(await readdir(path.join(featureFolder('older'), 'context'))).toEqual(['handoff.md']);
  });

  it('writes the derived file again when it is missing or old, also for a cached handoff', async () => {
    await configure({ regressionCommand: COMMAND });
    await feature('gated', true);
    await load('gated');
    const expected = await readFile(gatesFile('gated'), 'utf8');
    for (const damage of [() => unlink(gatesFile('gated')), () => writeFile(gatesFile('gated'), 'old')]) {
      await damage();
      expect(await load('gated')).toMatchObject({ cacheStatus: 'hit', gateDetails: { criteria: 'FR-1.1-3, FR-2.1-3' } });
      expect(await readFile(gatesFile('gated'), 'utf8')).toBe(expected);
    }
    await configure({ regressionCommand: ['npm', 'test'] });
    expect(await load('gated')).toMatchObject({ cacheStatus: 'regenerated', gateDetails: { regressionCommand: '["npm","test"]' } });
    expect(await readFile(gatesFile('gated'), 'utf8')).toContain('["npm","test"]');
  });

  it('rejects a context directory that leads outside the feature', async () => {
    await feature('gated', true);
    const outside = path.join(projectRoot, 'outside');
    await mkdir(outside);
    await symlink(outside, path.join(featureFolder('gated'), 'context'));
    await expect(load('gated', { mode: 'standard' })).rejects.toBeInstanceOf(SpecPathEscapeError);
    expect(await readdir(outside)).toEqual([]);
  });

  it('uses the two lines, then the pointer line, then no line, and never needs more budget than before', async () => {
    await configure({ regressionCommand: [...COMMAND, 'x'.repeat(400)] });
    await feature('gated', true);
    await feature('older', false);
    const smallest = async (name: string) => load(name, { maxEstimatedTokens: 1 }).then(() => 0, (error: ContextBudgetTooSmallError) => error.minimumRequired);
    const minimum = await smallest('gated');
    expect(minimum).toBe(await smallest('older') + Math.ceil(('gated'.length - 'older'.length) / 4));

    const lines = async (maxEstimatedTokens: number) => {
      const { content, gateDetails } = await load('gated', { maxEstimatedTokens });
      expect(content!.length).toBeLessThanOrEqual(maxEstimatedTokens * 4);
      expect(gateDetails?.regressionCommand).toContain('x'.repeat(400));
      return [content!.includes('- Acceptance criteria: FR-1.1-3, FR-2.1-3\n- Regression command: ['), content!.includes('\n- Gate details: context/gates.md\n')];
    };
    expect(await lines(minimum)).toEqual([false, false]);
    expect(await lines(minimum + 10)).toEqual([false, true]);
    expect(await lines(minimum + 130)).toEqual([true, false]);
  });

  it('keeps both texts complete with 20 blocked tasks and a command above the budget', async () => {
    const command = ['npm', 'a'.repeat(4_096), 'b'.repeat(4_096)];
    await configure({ regressionCommand: command });
    await feature('gated', true, blockedTasks, sections(12, 10));
    const { content, gateDetails } = await load('gated');
    expect(gateDetails).toEqual({ criteria: ranges(12, 10), regressionCommand: JSON.stringify(command) });
    const file = await readFile(gatesFile('gated'), 'utf8');
    expect(file).toContain(JSON.stringify(command));
    expect(file).toContain(ranges(12, 10));
    expect(content).toContain('- Gate details: context/gates.md');
    expect(content!.length).toBeLessThanOrEqual(DEFAULT_CHARACTERS);
  });

  it.each<[string, () => Record<string, unknown>, boolean]>([
    ['the largest regression command', () => ({ regressionCommand: largestCommand('regressionCommand') }), true],
    ['the largest verify command', () => ({ verifyCommand: largestCommand('verifyCommand') }), false],
    ['a verify command and the largest regression command', () => {
      const verifyCommand = ['npm', 'v'.repeat(500)];
      const argv = largestCommand('regressionCommand').slice(0, 4);
      return { verifyCommand, regressionCommand: argv };
    }, true],
  ])('loads with %s exactly when version 7.1.0 loads', async (_name, evidence, loads) => {
    const value = evidence();
    await configure(value);
    await feature('gated', true, blockedTasks);
    await feature('older', false, blockedTasks);
    const outcome = (name: string) => load(name).then(() => 'loaded', (error: Error) => error.message);
    expect(await outcome('older')).toEqual(loads ? 'loaded' : expect.stringContaining('below the mandatory minimum'));
    expect(await outcome('gated')).toBe(await outcome('older'));
    if (loads) expect((await load('gated')).gateDetails?.regressionCommand).toBe(JSON.stringify(value.regressionCommand));
  });
});
