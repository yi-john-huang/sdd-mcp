import { execFileSync, spawn } from 'child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'path';
import { pathToFileURL } from 'node:url';

import { SDD_TOOL_NAMES } from '../../../infrastructure/mcp/sddToolDefinitions';

const repositoryRoot = process.cwd();
const requests = [
  {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'runtime-contract-test', version: '1.0.0' },
    },
  },
  { jsonrpc: '2.0', method: 'notifications/initialized' },
  { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
];

interface JsonRpcResponse {
  id?: number;
  result?: {
    capabilities?: Record<string, unknown>;
    tools?: Array<{ name: string; inputSchema: Record<string, unknown> }>;
    content?: Array<{ type: string; text: string }>;
    isError?: boolean;
  };
  error?: unknown;
}

/** A healthy server exits well under a second after stdin EOF. */
const EXIT_TIMEOUT_MS = 10_000;

/**
 * Starts the server, sends initialize and tools/list, and closes stdin. Reads stdout until the server exits,
 * so log output after tools/list or without a final newline also fails, and so does a server that never exits.
 */
async function startupResponses(
  entrypoint: string,
  options: { cwd?: string; env?: Record<string, string> } = {},
): Promise<JsonRpcResponse[]> {
  return collectStdioResponses(process.execPath, [path.join(repositoryRoot, entrypoint)], entrypoint, options);
}

async function collectStdioResponses(
  command: string,
  args: string[],
  label: string,
  options: { cwd?: string; env?: Record<string, string> } = {},
): Promise<JsonRpcResponse[]> {
  const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: '0' };
  delete env.MCP_MODE;
  delete env.SDD_JEV_ENABLED;
  delete env.CLAUDE_PROJECT_DIR;
  const child = spawn(command, args, {
    cwd: options.cwd ?? repositoryRoot,
    env: { ...env, ...options.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buffer = '';
  let stderr = '';
  const responses: JsonRpcResponse[] = [];
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => {
    stderr += chunk;
  });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  let timedOut = false;
  const safety = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, EXIT_TIMEOUT_MS);
  child.stdin.end(`${requests.map(request => JSON.stringify(request)).join('\n')}\n`);

  try {
    for await (const chunk of child.stdout) {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim().length === 0) continue;
        let parsed: JsonRpcResponse;
        try {
          parsed = JSON.parse(line) as JsonRpcResponse;
        } catch (error) {
          throw new Error(`Non-JSON stdout from ${label}: ${line} (${error instanceof Error ? error.message : String(error)})`);
        }
        responses.push(parsed);
      }
    }
    const { code, signal } = await closed;
    if (timedOut) throw new Error(`${label} did not exit within ${EXIT_TIMEOUT_MS} ms after stdin EOF: ${stderr}`);
    if (buffer.trim().length > 0) {
      throw new Error(`Incomplete or non-JSON trailing stdout from ${label}: ${buffer}`);
    }
    if (code !== 0) throw new Error(`${label} exited with code ${code}, signal ${signal}: ${stderr}`);
  } finally {
    clearTimeout(safety);
    child.kill();
  }
  const ids = responses.map(({ id }) => id);
  if (ids.length !== 2 || ids[0] !== 1 || ids[1] !== 2) {
    throw new Error(`Unexpected stdout responses from ${label}: expected ids [1, 2], got ${JSON.stringify(ids)} (${stderr || JSON.stringify(responses)})`);
  }
  return responses;
}

async function listTools(
  entrypoint: string,
  options: { cwd?: string; env?: Record<string, string> } = {},
): Promise<Array<{ name: string; inputSchema: Record<string, unknown> }>> {
  const response = (await startupResponses(entrypoint, options)).find(({ id }) => id === 2);
  if (response?.result?.tools) return response.result.tools;
  throw new Error(`tools/list failed for ${entrypoint}: ${JSON.stringify(response?.error)}`);
}

/** The server uses `cwd` as its project, also when the shell that runs the tests sets CLAUDE_PROJECT_DIR. */
async function callTool(
  entrypoint: string,
  cwd: string,
  name: string,
  args: Record<string, unknown>,
  claudeProjectDir: string | null = null,
): Promise<JsonRpcResponse> {
  const environment: NodeJS.ProcessEnv = { ...process.env, MCP_MODE: '1', FORCE_COLOR: '0' };
  if (claudeProjectDir === null) delete environment.CLAUDE_PROJECT_DIR;
  else environment.CLAUDE_PROJECT_DIR = claudeProjectDir;
  const child = spawn(process.execPath, [path.join(repositoryRoot, entrypoint)], {
    cwd,
    env: environment,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const callRequests = [
    requests[0],
    requests[1],
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } },
  ];
  let stdout = '';
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdin.end(`${callRequests.map(request => JSON.stringify(request)).join('\n')}\n`);

  try {
    for await (const chunk of child.stdout) {
      stdout += chunk.toString();
      for (const line of stdout.split('\n').filter(candidate => candidate.trim().length > 0)) {
        try {
          const response = JSON.parse(line) as JsonRpcResponse;
          if (response.id === 2) return response;
        } catch {
          // Wait for a complete JSON-RPC line.
        }
      }
    }
  } finally {
    child.kill();
  }
  throw new Error(`tools/call failed for ${entrypoint}: ${stderr || stdout}`);
}

describe.each(['sdd-entry.js', 'mcp-server.js', 'dist/index.js'])('%s stdio runtime', (entrypoint) => {
  it('publishes the exact canonical inventory and slim schemas, with the JEV tool only when enabled', async () => {
    const tools = await listTools(entrypoint, { env: { SDD_JEV_ENABLED: '0' } });
    expect(tools.map(({ name }) => name)).toEqual(SDD_TOOL_NAMES.filter((name) => name !== 'sdd-jev-check'));
    expect(Buffer.byteLength(JSON.stringify(tools), 'utf8')).toBeLessThanOrEqual(7_200);
    const withJev = await listTools(entrypoint, { env: { SDD_JEV_ENABLED: '1' } });
    expect(withJev.map(({ name }) => name)).toEqual(SDD_TOOL_NAMES);
    expect(Buffer.byteLength(JSON.stringify(withJev), 'utf8')).toBeLessThanOrEqual(8_900);
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool.inputSchema]));
    expect(byName['sdd-approve']).toMatchObject({
      required: ['featureName', 'phase', 'expectedRevision', 'expectedArtifactSha256'],
    });
    expect(byName['sdd-context-load']).toMatchObject({
      required: ['featureName'],
      properties: {
        featureName: { type: 'string' },
        mode: { enum: ['compact', 'standard', 'full'] },
        phase: { enum: ['requirements', 'design', 'tasks', 'implementation'] },
        maxEstimatedTokens: { type: 'integer' },
        ifNoneMatch: { type: 'string' },
        includeUnapproved: { type: 'boolean' },
      },
    });
    expect(JSON.stringify(tools)).not.toMatch(/"(?:pattern|minLength|maxLength|minItems|maxItems|uniqueItems|minimum|additionalProperties|allOf|if|then)":/);
  });

  it('advertises only tools and logging, and startup writes nothing into its cwd', async () => {
    const serverCwd = await mkdtemp(path.join(os.tmpdir(), 'sdd-stdio-startup-'));
    try {
      // An empty CLAUDE_PROJECT_DIR makes the server cwd the project root too.
      const responses = await startupResponses(entrypoint, { cwd: serverCwd, env: { CLAUDE_PROJECT_DIR: '' } });
      const capabilities = responses.find(({ id }) => id === 1)?.result?.capabilities;
      expect(capabilities).toEqual({ tools: { listChanged: true }, logging: {} });
      expect(capabilities).not.toHaveProperty('prompts');
      expect(capabilities).not.toHaveProperty('resources');
      await expect(readdir(serverCwd)).resolves.toEqual([]);
    } finally {
      await rm(serverCwd, { recursive: true, force: true });
    }
  });
});

describe('isDirectExecution and tsx dev entrypoint', () => {
  it('matches dist/index.js and src/index.ts directly, and rejects launchers or missing paths', () => {
    const distIndex = path.join(repositoryRoot, 'dist/index.js');
    const srcIndex = path.join(repositoryRoot, 'src/index.ts');
    const script = [
      `import { isDirectExecution } from ${JSON.stringify(pathToFileURL(distIndex).href)};`,
      'const cases = JSON.parse(process.env.CASES);',
      'process.stdout.write(JSON.stringify(cases.map(([argv1, url]) => isDirectExecution(argv1 ?? undefined, url))));',
    ].join('\n');
    const cases: Array<[string | null, string]> = [
      [distIndex, pathToFileURL(distIndex).href],
      [srcIndex, pathToFileURL(srcIndex).href],
      [path.join(repositoryRoot, 'sdd-entry.js'), pathToFileURL(distIndex).href],
      [path.join(repositoryRoot, 'mcp-server.js'), pathToFileURL(distIndex).href],
      [path.join(repositoryRoot, 'missing.js'), pathToFileURL(distIndex).href],
      [null, pathToFileURL(distIndex).href],
    ];
    const result = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
      cwd: repositoryRoot,
      env: { ...process.env, CASES: JSON.stringify(cases) },
      encoding: 'utf8',
    })) as boolean[];
    expect(result).toEqual([true, true, false, false, false, false]);
  });

  it('starts cleanly via npm run --silent dev and exits 0 on stdin EOF', async () => {
    const pkg = JSON.parse(await readFile(path.join(repositoryRoot, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts.dev).toBe('tsx src/index.ts');
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const responses = await collectStdioResponses(npm, ['run', '--silent', 'dev'], 'npm run dev', {
      env: { SDD_JEV_ENABLED: '0' },
    });
    expect(responses.find(({ id }) => id === 1)?.result?.capabilities).toEqual({
      tools: { listChanged: true },
      logging: {},
    });
    expect(responses.find(({ id }) => id === 2)?.result?.tools?.map(({ name }) => name))
      .toEqual(SDD_TOOL_NAMES.filter((name) => name !== 'sdd-jev-check'));
  });
});

describe('compiled stdio JEV advisory tool', () => {
  const jevVariables = ['SDD_JEV_ENABLED', 'SDD_JEV_API_KEY', 'SDD_JEV_ALLOW_CODE', 'SDD_JEV_TIMEOUT_MS'] as const;
  const saved = Object.fromEntries(jevVariables.map((name) => [name, process.env[name]]));
  let projectRoot: string;
  let serverCwd: string;

  beforeEach(async () => {
    for (const name of jevVariables) delete process.env[name];
    // Keep the project root separate from the server cwd to prove CLAUDE_PROJECT_DIR selects the project.
    const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'sdd-stdio-jev-'));
    projectRoot = path.join(temporaryRoot, 'project');
    serverCwd = path.join(temporaryRoot, 'server');
    await Promise.all([mkdir(projectRoot, { recursive: true }), mkdir(serverCwd, { recursive: true })]);
  });
  afterEach(async () => {
    for (const name of jevVariables) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    await rm(path.dirname(projectRoot), { recursive: true, force: true });
  });

  const call = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const response = await callTool('sdd-entry.js', serverCwd, 'sdd-jev-check', args, projectRoot);
    return JSON.parse(response.result?.content?.[0]?.text ?? '{}') as Record<string, unknown>;
  };

  const isListed = async (env: Record<string, string> = {}): Promise<boolean> => {
    const tools = await listTools('sdd-entry.js', { cwd: serverCwd, env: { ...env, CLAUDE_PROJECT_DIR: projectRoot } });
    return tools.some(({ name }) => name === 'sdd-jev-check');
  };

  it('is not registered by default and creates nothing in the project', async () => {
    await expect(isListed()).resolves.toBe(false);
    const response = await callTool('sdd-entry.js', serverCwd, 'sdd-jev-check', { check: 'commit' }, projectRoot);
    expect(response.result).toMatchObject({ isError: true });
    expect(JSON.parse(response.result?.content?.[0]?.text ?? '{}')).toMatchObject({ code: 'InternalError' });
    await expect(readdir(projectRoot)).resolves.toEqual([]);
  });

  it('follows the project setting, lets a falsy environment override it, and survives an invalid config', async () => {
    const config = path.join(projectRoot, '.spec', 'sdd-config.json');
    await mkdir(path.dirname(config), { recursive: true });
    await writeFile(config, JSON.stringify({ jev: { enabled: true } }), 'utf8');
    await expect(isListed()).resolves.toBe(true);
    await expect(isListed({ SDD_JEV_ENABLED: 'false' })).resolves.toBe(false);
    await writeFile(config, '{ not json', 'utf8');
    await expect(isListed()).resolves.toBe(false);
  });

  it('reports no-key when enabled without a key and still creates nothing', async () => {
    process.env.SDD_JEV_ENABLED = '1';
    await expect(call({ check: 'security', findings: [{ id: 'F1', path: 'src/a.ts', line: 1, title: 't', severity: 'high' }] }))
      .resolves.toMatchObject({ check: 'security', status: 'unavailable', reason: 'no-key', line: 'JEV: unavailable (no-key)' });
    await expect(readdir(projectRoot)).resolves.toEqual([]);
  });

  it('rejects arguments that violate the strict schema before running anything', async () => {
    process.env.SDD_JEV_ENABLED = '1';
    const response = await callTool('sdd-entry.js', serverCwd, 'sdd-jev-check', { check: 'requirements' }, projectRoot);
    expect(JSON.parse(response.result?.content?.[0]?.text ?? '{}')).toMatchObject({
      code: 'InvalidParams', message: expect.stringContaining('featureName'),
    });
    await expect(readdir(projectRoot)).resolves.toEqual([]);
  });
});

describe('compiled stdio workspace selection', () => {
  const completeDescription = [
    'The goal is to solve misplaced project workflow state for developers and users.',
    'This feature provides project-specific specification storage and supports context retrieval.',
    'Success criteria measure that 100% of state and context remain in the selected project.',
  ].join(' ');

  it('initializes, reports, and loads context from CLAUDE_PROJECT_DIR instead of cwd', async () => {
    const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'sdd-stdio-workspace-'));
    const configRoot = path.join(temporaryRoot, 'config');
    const projectRoot = path.join(temporaryRoot, 'project');
    await Promise.all([
      mkdir(configRoot, { recursive: true }),
      mkdir(projectRoot, { recursive: true }),
    ]);

    try {
      const initializedResponse = await callTool('sdd-entry.js', configRoot, 'sdd-init', {
        featureName: 'global-root-smoke',
        description: completeDescription,
      }, projectRoot);
      expect(JSON.parse(initializedResponse.result?.content?.[0]?.text ?? '{}')).toMatchObject({
        status: 'initialized',
        featureName: 'global-root-smoke',
      });

      const statusResponse = await callTool(
        'sdd-entry.js',
        configRoot,
        'sdd-status',
        { featureName: 'global-root-smoke' },
        projectRoot,
      );
      const statusText = statusResponse.result?.content?.[0]?.text ?? '{}';
      expect(JSON.parse(statusText)).toMatchObject({
        featureName: 'global-root-smoke',
        currentPhase: 'init',
      });
      expect(statusText).toBe(JSON.stringify(JSON.parse(statusText)));

      // A string result stays raw Markdown instead of becoming a quoted JSON string.
      const steeringResponse = await callTool('sdd-entry.js', configRoot, 'sdd-steering', { updateMode: 'create' }, projectRoot);
      const steeringText = steeringResponse.result?.content?.[0]?.text ?? '';
      expect(steeringText).toMatch(/^## Steering Documents Updated\n/);
      expect(() => JSON.parse(steeringText)).toThrow();

      const contextResponse = await callTool(
        'sdd-entry.js',
        configRoot,
        'sdd-context-load',
        { featureName: 'global-root-smoke' },
        projectRoot,
      );
      expect(JSON.parse(contextResponse.result?.content?.[0]?.text ?? '{}').content)
        .toContain('# SDD Context: global-root-smoke');
      await expect(readFile(
        path.join(projectRoot, '.spec', 'specs', 'global-root-smoke', 'spec.json'),
        'utf8',
      )).resolves.toContain(completeDescription);
      await expect(readFile(path.join(configRoot, '.spec', 'specs', 'global-root-smoke', 'spec.json'), 'utf8'))
        .rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it.each([
    ['absent', null],
    ['empty', ''],
  ])('uses the process cwd when CLAUDE_PROJECT_DIR is %s', async (_label, projectDirectory) => {
    const workingRoot = await mkdtemp(path.join(os.tmpdir(), 'sdd-stdio-cwd-'));
    const selectedFeature = `cwd-${_label}`;
    try {
      const response = await callTool('sdd-entry.js', workingRoot, 'sdd-init', {
        featureName: selectedFeature,
        description: completeDescription,
      }, projectDirectory);
      expect(JSON.parse(response.result?.content?.[0]?.text ?? '{}')).toMatchObject({
        status: 'initialized',
        featureName: selectedFeature,
      });
      await expect(readFile(
        path.join(workingRoot, '.spec', 'specs', selectedFeature, 'spec.json'),
        'utf8',
      )).resolves.toContain(completeDescription);
    } finally {
      await rm(workingRoot, { recursive: true, force: true });
    }
  });
});

describe('compiled workflow restart durability', () => {
  it('persists submit, approval, context, and next phase across fresh processes', async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'sdd-stdio-restart-'));
    const featureRoot = path.join(projectRoot, '.spec', 'specs', 'restart-flow');
    await mkdir(featureRoot, { recursive: true });
    const empty = { generated: false, approved: false, revision: 0, validation: { status: 'not-run', blockers: [] } };
    await writeFile(path.join(featureRoot, 'spec.json'), `${JSON.stringify({
      schema_version: 5,
      feature_name: 'restart-flow',
      description: 'Persist workflow governance across runtime restarts.',
      created_at: '2026-07-19T00:00:00.000Z',
      updated_at: '2026-07-19T00:00:00.000Z',
      language: 'en',
      phase: 'init',
      approvals: { requirements: empty, design: empty, tasks: empty },
      workflow_options: { review_test_cases: null },
      checkpoints: { test_cases: { required: false, reviewed: false } },
    }, null, 2)}\n`, 'utf8');
    const requirementsContent = [
      '# Requirements',
      '### FR-1: Restart durability',
      '**Objective:** Preserve workflow state',
      '**EARS Specification:** WHEN the runtime restarts, THE system SHALL preserve approved state.',
      '**Acceptance Criteria:** 1. A fresh process observes approval.',
    ].join('\n');
    const designContent = [
      '# Design',
      '## Requirements Traceability', 'FR-1',
      '## Architecture and Data Flow', 'Runtime reads canonical disk state.',
      '## Components and Interfaces', 'Workflow service and spec store.',
      '## Failure Handling', 'Invalid state is rejected.',
      '## Verification', 'Restart the process.',
      '### D-1: Disk authority',
      '**Covers:** FR-1',
      '**Decision:** Use spec.json as authority.',
      '**Failure behavior:** Reject inconsistent bytes.',
      '**Verification:** Read from a fresh process.',
    ].join('\n');

    const obsoletePayload = await callTool('sdd-entry.js', projectRoot, 'sdd-requirements', {
      featureName: 'restart-flow',
    });
    expect(JSON.parse(obsoletePayload.result?.content?.[0]?.text ?? '{}')).toMatchObject({
      code: 'InvalidParams',
    });
    await expect(readFile(path.join(featureRoot, 'requirements.md'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

    try {
      const submittedResponse = await callTool('sdd-entry.js', projectRoot, 'sdd-requirements', {
        featureName: 'restart-flow',
        content: requirementsContent,
        expectedRevision: 0,
        expectedArtifactSha256: null,
      });
      const submitted = JSON.parse(submittedResponse.result?.content?.[0]?.text ?? '{}');
      expect(submitted).toMatchObject({ revision: 1, validation: { status: 'passed' }, approvalRequired: true });

      const approvedResponse = await callTool('sdd-entry.js', projectRoot, 'sdd-approve', {
        featureName: 'restart-flow',
        phase: 'requirements',
        expectedRevision: submitted.revision,
        expectedArtifactSha256: submitted.artifact.sha256,
      });
      expect(JSON.parse(approvedResponse.result?.content?.[0]?.text ?? '{}')).toMatchObject({ approved: true });

      const statusResponse = await callTool('sdd-entry.js', projectRoot, 'sdd-status', { featureName: 'restart-flow' });
      expect(JSON.parse(statusResponse.result?.content?.[0]?.text ?? '{}')).toMatchObject({
        phases: { requirements: { approved: true, revision: 1, artifactSha256: submitted.artifact.sha256 } },
        nextAction: { kind: 'submit-phase', phase: 'design' },
      });
      const contextResponse = await callTool('sdd-entry.js', projectRoot, 'sdd-context-load', { featureName: 'restart-flow' });
      expect(JSON.parse(contextResponse.result?.content?.[0]?.text ?? '{}').content).toContain('Restart durability');

      const designResponse = await callTool('sdd-entry.js', projectRoot, 'sdd-design', {
        featureName: 'restart-flow',
        content: designContent,
        expectedRevision: 0,
        expectedArtifactSha256: null,
      });
      expect(JSON.parse(designResponse.result?.content?.[0]?.text ?? '{}')).toMatchObject({ revision: 1, validation: { status: 'passed' } });
      const persisted = JSON.parse(await readFile(path.join(featureRoot, 'spec.json'), 'utf8'));
      expect(persisted).toMatchObject({
        schema_version: 5,
        phase: 'design',
        approvals: { requirements: { approved: true, artifact_sha256: submitted.artifact.sha256 }, design: { revision: 1 } },
      });
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  });
});
