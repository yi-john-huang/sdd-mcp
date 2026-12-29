import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { callOnce, codeOf, packedRuntime, removeGatedMarker, runCli, RuntimeSession } from './packed-runtime';

describe('packed Skill-governed workflow distribution', () => {
  let sandbox: string;
  let packageRoot: string;
  let entrypoint: string;

  beforeAll(async () => {
    ({ sandbox, packageRoot, entrypoint } = await packedRuntime());
  }, 120_000);

  it.each([
    ['claude-code', 'claude/skills', 'claude/agents/planner.md', 'claude/.claude.json'],
    ['codex', '.agents/skills', 'codex/agents/planner.toml', 'codex/config.toml'],
    ['omp', 'omp/skills', 'omp/agents/planner.md', 'omp/mcp.json'],
    ['antigravity', '.gemini/config/skills', '.gemini/config/agents/planner.md', '.gemini/config/mcp_config.json'],
  ])('installs user-level %s Skills, agents, and runtime registration', (target, skillsPath, agentPath, runtimePath) => {
    const root = mkdtempSync(path.join(os.tmpdir(), `sdd-packed-${target}-`));
    const home = path.join(root, 'home');
    const project = path.join(root, 'project');
    mkdirSync(home);
    mkdirSync(project);
    try {
      const installed = runCli(entrypoint, ['setup-global', '--target', target], { cwd: project, home });
      expect({ status: installed.status, stderr: installed.stderr }).toEqual({ status: 0, stderr: '' });
      const skill = readFileSync(path.join(home, skillsPath, 'sdd-requirements/SKILL.md'), 'utf8');
      expect(skill).toContain('Internally read status');
      expect(skill).toContain('explicit');
      expect(readFileSync(path.join(home, agentPath), 'utf8')).toContain('planner');
      const packageVersion = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8')).version;
      expect(readFileSync(path.join(home, runtimePath), 'utf8')).toContain(`sdd-mcp-server@${packageVersion}`);
      expect(readdirSync(project)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('publishes the canonical governed schemas from packed stdio runtime', async () => {
    const session = new RuntimeSession({ entrypoint, cwd: sandbox });
    const tools = await session.listTools().finally(() => session.close());
    expect(tools).toHaveLength(11);
    expect(tools.map(({ name }) => name)).not.toContain('sdd-jev-check');
    const submit = tools.find(({ name }) => name === 'sdd-requirements')!;
    expect(submit.inputSchema.required).toEqual(['featureName', 'content', 'expectedRevision', 'expectedArtifactSha256']);
    const progress = tools.find(({ name }) => name === 'sdd-spec-impl')!;
    expect(progress.inputSchema).not.toHaveProperty('allOf');
    expect(progress.inputSchema.required).toEqual(['featureName', 'taskNumber', 'action', 'expectedRevision']);
  }, 30_000);

  describe('verified execution evidence through the packed stdio runtime', () => {
    const feature = 'checkout';
    const description = [
      'The goal is to let a shopper complete checkout for developers and users.',
      'This feature provides an order transaction and supports a latency measurement.',
      'Success criteria measure that 100% of valid carts create exactly one persisted order.',
    ].join(' ');
    const requirements = [
      '# Requirements', '### FR-1: Checkout', '**Objective:** Complete checkout',
      '**EARS Specification:** WHEN a cart is valid, THE system SHALL create an order.',
      '**Acceptance Criteria:** 1. A persisted order is returned.',
    ].join('\n');
    const design = [
      '# Design', '## Requirements Traceability', 'FR-1', '## Architecture and Data Flow', 'Request to service to store.',
      '## Components and Interfaces', 'Checkout service and order store.', '## Failure Handling', 'Failures do not leave partial writes.',
      '## Verification', 'Focused unit checks.', '### D-1: Atomic order creation', '**Covers:** FR-1',
      '**Decision:** Commit the order atomically.', '**Failure behavior:** Roll back the transaction.', '**Verification:** Exercise successful and failed commits.',
    ].join('\n');
    const tasks = [
      '# Tasks', '### 1.1 Create order transaction', '**Covers:** FR-1, D-1', '**Dependencies:** none', '**TDD:** required',
      '**Affected artifacts:** src/order.ts, src/order.test.ts', '**Acceptance criteria:** 1. The transaction is atomic.', '**Verification:** Run the focused order test.',
    ].join('\n');

    let projectRoot: string;
    let serverCwd: string;
    const specPath = (): string => path.join(projectRoot, '.spec', 'specs', feature, 'spec.json');
    const spec = (): { implementation: { revision: number; tasks: Record<string, { evidence: Record<string, Record<string, unknown>> }> } } => JSON.parse(readFileSync(specPath(), 'utf8'));

    /** One packed server per call; the spec on disk carries state between calls, as it does between agent turns. */
    const call = (name: string, args: Record<string, unknown>, extraEnv: Record<string, string> = {}): Promise<Record<string, unknown>> =>
      callOnce({ entrypoint, cwd: serverCwd, projectRoot, env: extraEnv }, name, args);

    async function approveAll(): Promise<number> {
      const init = await call('sdd-init', { featureName: feature, description, language: 'en' });
      expect(init.status).toBe('initialized');
      removeGatedMarker(projectRoot, feature);
      for (const [phase, content, extra] of [['requirements', requirements, {}], ['design', design, {}], ['tasks', tasks, { reviewTestCases: false }]] as const) {
        const submitted = await call(`sdd-${phase}`, { featureName: feature, content, expectedRevision: 0, expectedArtifactSha256: null, ...extra });
        expect(submitted.validation).toMatchObject({ status: 'passed' });
        const artifact = submitted.artifact as { sha256: string };
        const approved = await call('sdd-approve', { featureName: feature, phase, expectedRevision: submitted.revision, expectedArtifactSha256: artifact.sha256 });
        expect(approved.approved).toBe(true);
      }
      const begun = await call('sdd-implement', { featureName: feature });
      return begun.revision as number;
    }

    beforeEach(() => {
      const root = mkdtempSync(path.join(os.tmpdir(), 'sdd-packed-evidence-'));
      projectRoot = path.join(root, 'project');
      serverCwd = path.join(root, 'server');
      mkdirSync(projectRoot);
      mkdirSync(serverCwd);
    });
    afterEach(() => rmSync(path.dirname(projectRoot), { recursive: true, force: true }));

    /** A test that fails with an assertion until order.js exports 1; RED and GREEN run this same file. */
    const orderTest = (): string => {
      script('order.js', 'module.exports = 2;\n');
      return script('order.test.js', 'const actual = require("./order.js");\nif (actual !== 1) { process.stderr.write(`Expected: 1\\nReceived: ${actual}\\n`); process.exit(3); }\n');
    };
    /** Evidence runs a project file, never inline code, so each scenario writes its script into the project. */
    const script = (name: string, body: string): string => {
      writeFileSync(path.join(projectRoot, name), body);
      return name;
    };

    it('runs the command itself, rejects typed exit codes and shells, and keeps the 5.5.0 shape in self-reported mode', async () => {
      const node = 'node';
      let revision = await approveAll();
      revision = (await call('sdd-spec-impl', { featureName: feature, taskNumber: '1.1', action: 'start', expectedRevision: revision })).revision as number;

      const red = await call('sdd-spec-impl', { featureName: feature, taskNumber: '1.1', action: 'record-red', expectedRevision: revision, run: { argv: [node, orderTest()] } });
      expect(red).toMatchObject({ taskState: 'red-observed', evidenceMode: 'verified', observed: { exitCode: 3, classification: 'assertion' } });
      const redEntry = spec().implementation.tasks['1.1'].evidence.red;
      expect(redEntry).toMatchObject({ exit_code: 3, source: 'engine', red_classification: 'assertion' });
      expect(redEntry.output_sha256).toMatch(/^[a-f0-9]{64}$/);
      revision = red.revision as number;

      const before = readFileSync(specPath(), 'utf8');
      const typed = await call('sdd-spec-impl', { featureName: feature, taskNumber: '1.1', action: 'record-green', expectedRevision: revision, evidence: { command: 'jest order', exitCode: 0, summary: 'passes' } });
      expect(codeOf(typed)).toBe('SelfReportedEvidenceRejected');
      expect(readFileSync(specPath(), 'utf8')).toBe(before);

      script('order.js', 'module.exports = 1;\n');
      const green = await call('sdd-spec-impl', { featureName: feature, taskNumber: '1.1', action: 'record-green', expectedRevision: revision, run: { argv: [node, 'order.test.js'] } });
      expect(green).toMatchObject({ taskState: 'green-observed', observed: { exitCode: 0 } });
      revision = green.revision as number;

      const afterGreen = readFileSync(specPath(), 'utf8');
      const shell = await call('sdd-spec-impl', { featureName: feature, taskNumber: '1.1', action: 'complete', expectedRevision: revision, run: { argv: ['sh', '-c', 'exit 0'] }, affectedArtifacts: ['src/order.ts'] });
      expect(codeOf(shell)).toBe('EvidenceCommandNotAllowed');
      expect(readFileSync(specPath(), 'utf8')).toBe(afterGreen);

      const legacy = await call('sdd-spec-impl', { featureName: feature, taskNumber: '1.1', action: 'complete', expectedRevision: revision, evidence: { command: 'npm test', exitCode: 0, summary: 'verified' }, affectedArtifacts: ['src/order.ts'] }, { SDD_EVIDENCE_MODE: 'self-reported' });
      expect(legacy).toMatchObject({ taskState: 'completed', evidenceMode: 'self-reported' });
      expect(spec().implementation.tasks['1.1'].evidence.verification).toMatchObject({ source: 'caller', exit_code: 0 });

      const status = await call('sdd-status', { featureName: feature });
      expect(status).toMatchObject({ evidenceMode: 'verified', implementation: { tasks: { '1.1': { evidence: { red: 'engine', green: 'engine', verification: 'caller' } } } } });
    }, 120_000);

    it('closes the setup, continuity, verify-command, inline-eval, and drift bypasses in a real git project', async () => {
      const node = 'node';
      const gitIn = (...args: string[]) => execFileSync('git', args, { cwd: projectRoot, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
      gitIn('init', '-q');
      gitIn('config', 'user.email', 't@example.com');
      gitIn('config', 'user.name', 'T');
      gitIn('config', 'commit.gpgsign', 'false');
      writeFileSync(path.join(projectRoot, 'README.md'), '# fixture\n');
      gitIn('add', '-A');
      gitIn('commit', '-q', '-m', 'base');
      const testArgv = [node, '--test', 'order.test.js'];
      mkdirSync(path.join(projectRoot, '.spec'), { recursive: true });
      writeFileSync(path.join(projectRoot, '.spec', 'sdd-config.json'), JSON.stringify({ evidence: { verifyCommand: testArgv } }));
      const step = async (action: string, extra: Record<string, unknown>): Promise<Record<string, unknown>> =>
        call('sdd-spec-impl', { featureName: feature, taskNumber: '1.1', action, expectedRevision: revision, ...extra });

      let revision = await approveAll();
      revision = (await step('start', {})).revision as number;

      // The test file exists but the module it imports does not: a setup failure.
      writeFileSync(path.join(projectRoot, 'order.test.js'), readFileSync(path.join(__dirname, 'fixtures', 'verified-project', 'order.test.js')));
      const setupRed = await step('record-red', { run: { argv: testArgv } });
      expect(setupRed).toMatchObject({ taskState: 'red-observed', observed: { classification: 'setup' } });
      revision = setupRed.revision as number;
      expect(codeOf(await step('record-green', { run: { argv: testArgv } }))).toBe('RedSetupFailure');

      expect(codeOf(await step('record-red', { run: { argv: [node, '-e', 'process.exit(1)'] } }))).toBe('EvidenceCommandInlineEval');

      writeFileSync(path.join(projectRoot, 'order.js'), 'module.exports = 2;\n');
      const red = await step('record-red', { run: { argv: testArgv } });
      expect(red).toMatchObject({ taskState: 'red-observed', observed: { classification: 'assertion' } });
      revision = red.revision as number;

      const unchanged = await step('record-green', { run: { argv: testArgv } });
      expect(unchanged).toMatchObject({ code: 'EvidenceContinuityViolation', details: { reason: 'unchanged-tree' } });

      writeFileSync(path.join(projectRoot, 'order.js'), 'module.exports = 1;\n');
      const green = await step('record-green', { run: { argv: testArgv } });
      expect(green).toMatchObject({ taskState: 'green-observed', observed: { exitCode: 0 } });
      revision = green.revision as number;

      expect(codeOf(await step('complete', { run: { argv: [node, '--test'] }, affectedArtifacts: ['order.js'] }))).toBe('VerifyCommandMismatch');
      const completed = await step('complete', { affectedArtifacts: ['order.js', 'order.test.js'] });
      expect(completed).toMatchObject({ taskState: 'completed', observed: { exitCode: 0 } });
      expect(spec().implementation.tasks['1.1'].evidence.verification).toMatchObject({ source: 'engine', argv: testArgv });

      writeFileSync(path.join(projectRoot, 'order.js'), 'module.exports = 1; // edited after verification\n');
      const status = await call('sdd-status', { featureName: feature });
      expect(status).toMatchObject({ verifyCommand: testArgv, verificationDrift: { taskNumber: '1.1', changedPaths: ['order.js'] } });
    }, 180_000);

    it('caps a chatty command at 1 MiB and says so in the saved excerpt', async () => {
      let revision = await approveAll();
      revision = (await call('sdd-spec-impl', { featureName: feature, taskNumber: '1.1', action: 'start', expectedRevision: revision })).revision as number;
      const chatty = 'process.stdout.write(Buffer.alloc(2 * 1024 * 1024, 120)); process.stdout.write("\\nExpected: 1\\nReceived: 2\\n", () => process.exit(1));';
      const red = await call('sdd-spec-impl', { featureName: feature, taskNumber: '1.1', action: 'record-red', expectedRevision: revision, run: { argv: ['node', script('chatty.js', chatty)] } });
      expect(red).toMatchObject({ taskState: 'red-observed', observed: { exitCode: 1, truncated: true } });
      const observed = red.observed as { outputExcerpt: string };
      expect(observed.outputExcerpt).toMatch(/^\[output truncated: 1048576 of \d+ bytes captured\]\n/);
      expect(Buffer.byteLength(observed.outputExcerpt, 'utf8')).toBeLessThanOrEqual(8192);
      const entry = spec().implementation.tasks['1.1'].evidence.red;
      expect(entry).toMatchObject({ truncated: true, source: 'engine' });
      expect(String(entry.output_excerpt)).toMatch(/^\[output truncated: 1048576 of \d+ bytes captured\]\n/);
    }, 120_000);
  });
});
