import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { AUTHORS, useGatedRuntime, world, write, type Json } from './gated-runtime';
import { compat721, legacyFolder, normalized, writeLegacy, type LegacyKey } from './legacy-project';
import { HOST_SKILLS, packedRuntime, runCli, RuntimeSession, type PackedRuntime } from './packed-runtime';

/**
 * The behavior of version 7.1.0 for features that are not gated. `fixtures/compat-7.1.0.json` holds the
 * inputs and the results that the packed 7.1.0 runtime gave. No entry has a `review_gates` key.
 */

interface FeatureFixture {
  readonly spec: Record<string, unknown>;
  /** Artifact file name to the key of its text in `artifacts`. */
  readonly artifacts: Readonly<Record<string, string>>;
  readonly status: Record<string, unknown>;
}

interface CompatFixture {
  readonly version: string;
  readonly artifacts: Readonly<Record<string, string>>;
  /** Schema versions 1 to 4; every version gives the same status. */
  readonly legacy: Readonly<Record<string, FeatureFixture>>;
  readonly v5: Readonly<Record<string, FeatureFixture>>;
  readonly modelRoles: Readonly<Record<string, { readonly yaml: string; readonly stdout: string }>>;
  readonly consensus: Readonly<Record<string, { readonly note: string; readonly question: string }>>;
}

const compat = JSON.parse(readFileSync(path.join(__dirname, 'fixtures', 'compat-7.1.0.json'), 'utf8')) as CompatFixture;
const LEGACY_VERSIONS = [1, 2, 3, 4] as const;

const sameModel = (host: string, author: string, reviewer = 'reviewer'): string => `Notice: ${host}: ${author} and ${reviewer} use the same model, so the review is not independent. Set another model for one of them.\n`;
/** The same-model warnings that this version prints after the stored 7.1.0 output, for each example with an equal pair. */
const SAME_MODEL_WARNINGS: Readonly<Record<string, string>> = {
  'official-harness': ['Codex', 'OMP'].flatMap((host) => ['planner', 'architect'].map((author) => sameModel(host, author))).join(''),
  't3-code-consensus-on': sameModel('T3 Code', 'architect', 'the consensus reviewer fable-5-2'),
  'consensus-off': sameModel('Claude Code', 'planner') + sameModel('T3 Code', 'planner', 'the consensus reviewer fable-5-2'),
};

const isTimeKey = (key: string): boolean => /(?:_at|At)$/.test(key);

/** Replaces each time field, so that only the workflow facts are compared. */
function withoutTimes(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutTimes);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, isTimeKey(key) ? '<time>' : withoutTimes(child)]));
}

describe('compatibility with version 7.1.0', () => {
  let runtime: PackedRuntime;
  let root: string;
  let projectRoot: string;

  beforeAll(async () => { runtime = await packedRuntime(); }, 120_000);

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'sdd-compat-'));
    projectRoot = path.join(root, 'project');
    mkdirSync(projectRoot);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const openSession = (): RuntimeSession => new RuntimeSession({ entrypoint: runtime.entrypoint, cwd: projectRoot, projectRoot });

  function writeFeature(featureName: string, fixture: FeatureFixture, overrides: Record<string, unknown> = {}): string {
    const directory = path.join(projectRoot, '.spec', 'specs', featureName);
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, 'spec.json'), `${JSON.stringify({ ...fixture.spec, ...overrides, feature_name: featureName }, null, 2)}\n`);
    for (const [name, key] of Object.entries(fixture.artifacts)) writeFileSync(path.join(directory, `${name}.md`), compat.artifacts[key] as string);
    return directory;
  }

  function writeProjectConfig(config: unknown): void {
    mkdirSync(path.join(projectRoot, '.spec'), { recursive: true });
    writeFileSync(path.join(projectRoot, '.spec', 'sdd-config.json'), JSON.stringify(config));
  }

  it('E2E-43: gives the stored status for each phase of schema versions 1 to 5', async () => {
    expect(compat.version).toBe('7.1.0');
    const expected: Record<string, unknown> = {};
    for (const [phase, fixture] of Object.entries(compat.legacy)) {
      for (const version of LEGACY_VERSIONS) {
        const name = `legacy-${phase}-v${version}`;
        writeFeature(name, fixture, { schema_version: version });
        expected[name] = { featureName: name, ...fixture.status };
      }
    }
    for (const [phase, fixture] of Object.entries(compat.v5)) {
      expect(fixture.spec).not.toHaveProperty('review_gates');
      writeFeature(`v5-${phase}`, fixture);
      expected[`v5-${phase}`] = { featureName: `v5-${phase}`, ...fixture.status };
    }
    expect(Object.keys(expected)).toHaveLength(11 * LEGACY_VERSIONS.length + 14);

    const session = openSession();
    try {
      const actual: Record<string, unknown> = {};
      for (const featureName of Object.keys(expected)) actual[featureName] = await session.call('sdd-status', { featureName });
      expect(withoutTimes(actual)).toEqual(withoutTimes(expected));
    } finally {
      await session.close();
    }
  });

  it.each([
    ['5-key', {}],
    ['6-key', { blockingFindings: [] }],
  ])('E2E-44: approves a phase with a delegated reviewer and a %s sidecar', async (_shape, extra) => {
    const fixture = compat.v5['requirements-generated'] as FeatureFixture;
    const directory = writeFeature('checkout', fixture);
    const { revision, artifactSha256 } = (fixture.status.phases as Record<string, { revision: number; artifactSha256: string }>).requirements;
    expect(artifactSha256).toBe(createHash('sha256').update(compat.artifacts.requirements as string).digest('hex'));
    writeProjectConfig({ approval: { mode: 'delegated-reviewer', reviewers: ['astra'] } });
    const reviewSidecar = `review/astra-requirements-r${revision}.json`;
    mkdirSync(path.join(directory, 'review'));
    writeFileSync(path.join(directory, reviewSidecar), JSON.stringify({
      reviewer: 'astra', phase: 'requirements', revision, artifact_sha256: artifactSha256, verdict: 'approve', ...extra,
    }));
    const session = openSession();
    try {
      const approved = await session.call('sdd-approve', {
        featureName: 'checkout', phase: 'requirements', expectedRevision: revision, expectedArtifactSha256: artifactSha256, approvedBy: 'astra', reviewSidecar,
      });
      expect(approved).toMatchObject({ phase: 'requirements', approved: true });
    } finally {
      await session.close();
    }
    const saved = JSON.parse(readFileSync(path.join(directory, 'spec.json'), 'utf8'));
    expect(saved.approvals.requirements).toMatchObject({ approved: true, approved_by: 'astra', review_sidecar: reviewSidecar });
  });

  it.each(Object.keys(compat.modelRoles))('E2E-44: accepts the %s model roles example with the stored messages', (name) => {
    const example = compat.modelRoles[name] as { yaml: string; stdout: string };
    const home = path.join(root, 'home');
    mkdirSync(home);
    const file = path.join(projectRoot, 'roles.yaml');
    writeFileSync(file, example.yaml);
    const checked = runCli(runtime.entrypoint, ['setup-global', '--check-model-roles', '--model-roles', file], { cwd: projectRoot, home });
    expect({ ...checked, stdout: checked.stdout.replaceAll(projectRoot, '<cwd>') }).toEqual({ status: 0, stdout: example.stdout + (SAME_MODEL_WARNINGS[name] ?? ''), stderr: '' });
  });

  it('E2E-44: loads a project config that sets each documented key with no warning', async () => {
    const verifyCommand = ['npm', 'test'];
    const config = {
      evidence: { mode: 'self-reported', timeoutMs: 60_000, allowedCommands: ['npm', 'npx'], passEnv: ['MY_TEST_TOKEN'], verifyCommand },
      approval: { mode: 'delegated-reviewer', reviewers: ['agy', 'astra'] },
      jev: { enabled: false },
    };
    writeProjectConfig(config);
    writeFeature('checkout', compat.v5.implementation as FeatureFixture);
    const session = openSession();
    try {
      expect(await session.call('sdd-status', { featureName: 'checkout' })).toMatchObject({ evidenceMode: 'self-reported', verifyCommand });
      expect(session.stderr).toBe('');
    } finally {
      await session.close();
    }

    // The server is silent on stdio, so the packed resolvers report their own warnings.
    const services = path.join(runtime.packageRoot, 'dist', 'application', 'services');
    const script = path.join(root, 'warnings.mjs');
    writeFileSync(script, [
      `import { resolveEvidenceSettings } from ${JSON.stringify(pathToFileURL(path.join(services, 'EvidenceSettings.js')).href)};`,
      `import { resolveApprovalSettings } from ${JSON.stringify(pathToFileURL(path.join(services, 'ApprovalSettings.js')).href)};`,
      `const config = ${JSON.stringify(config)};`,
      'console.log(JSON.stringify([...resolveEvidenceSettings({}, config).warnings, ...resolveApprovalSettings(config).warnings]));',
    ].join('\n'));
    expect(JSON.parse(execFileSync(process.execPath, [script], { encoding: 'utf8' }))).toEqual([]);
  });

  it('E2E-44: renders the consensus note and the approval questions of version 7.1.0', () => {
    const home = path.join(root, 'home');
    mkdirSync(home);
    const file = path.join(projectRoot, 'roles.yaml');
    writeFileSync(file, (compat.modelRoles['t3-code-consensus-on'] as { yaml: string }).yaml);
    const installed = runCli(runtime.entrypoint, ['setup-global', '--target', 'claude-code', '--model-roles', file], { cwd: projectRoot, home });
    expect({ status: installed.status, stderr: installed.stderr }).toEqual({ status: 0, stderr: '' });
    for (const [phase, { note, question }] of Object.entries(compat.consensus)) {
      const skill = readFileSync(path.join(home, HOST_SKILLS['claude-code'], `sdd-${phase}`, 'SKILL.md'), 'utf8');
      expect(skill.split('\n').filter((line) => line.startsWith('Consensus ('))).toEqual([note]);
      expect(skill).toContain(`**“${question}”**`);
    }
  });
});

describe('compatibility with version 7.2.1', () => {
  useGatedRuntime();
  const specOf = (key: LegacyKey): Json => JSON.parse(readFileSync(path.join(legacyFolder(world.root, key), 'spec.json'), 'utf8'));
  const round = (key: LegacyKey, action: string, fields: Json = {}): Promise<Json> => world.session.call('sdd-review-round', {
    featureName: compat721.features[key].name, type: 'requirements', action, expectedGateRevision: specOf(key).review_gates.revision, ...fields,
  });
  const verdict = (key: LegacyKey, overrides: Json = {}): string => {
    const { revision, artifact_sha256 } = specOf(key).approvals.requirements;
    return JSON.stringify({ reviewer: 'astra-6-3', type: 'requirements', round: 2, subject: { revision, artifact_sha256 }, result: 'reject', findings: [], answers: [{ finding: 'F1', answer: 'maintained' }], ...overrides });
  };
  const finding = (id: number, extra: Json = {}): Json => ({ id: `B-${id}`, class: 'blocking', location: 'FR-1', statement: 'A limit is missing.', proposed_change: 'State it.', ...extra });
  const NEW_FIELDS = ['rules', 'time_limit_minutes', 'fallback', 'runs', 'recorded'];
  const expectLegacy = (key: LegacyKey): void => {
    const gates = specOf(key).review_gates;
    expect(gates).toMatchObject({ version: 1 });
    expect(gates).not.toHaveProperty('task_e2e');
    for (const field of NEW_FIELDS) expect(gates.cycles.requirements[0]).not.toHaveProperty(field);
  };

  it.each<[string, () => Json, Json]>([
    ['13 blocking findings', () => ({ verdict: verdict('closed-round', { findings: Array.from({ length: 13 }, (_, id) => finding(id, { late_reason: 'Seen now.' })) }) }), { code: 'too-many-findings' }],
    ['a late finding with no late_reason', () => ({ verdict: verdict('closed-round', { findings: [finding(1)] }) }), { code: 'missing-late-reason' }],
    ['an unavailable reviewer', () => ({ unavailable: 'no quota' }), { code: 'no-verdict', detail: 'no quota' }],
  ])('E2E-1: keeps the rules of a legacy cycle for %s', async (_name, entry, outcome) => {
    writeLegacy(world.root, 'closed-round');
    expect(normalized(await world.session.call('sdd-status', { featureName: 'closed-round' }), world.root)).toEqual(compat721.features['closed-round'].status);
    expect(await round('closed-round', 'open', { authors: AUTHORS, responses: [{ finding: 'F1', response: 'disputed', reason: 'The limit is in NFR-1.' }] })).toMatchObject({ round: 2, roundOpen: true, handoffs: [{ reviewer: 'astra-6-3' }] });
    expect(await round('closed-round', 'record', { verdicts: [{ reviewer: 'astra-6-3', ...entry() }] })).toMatchObject({ state: 'awaiting-choice', openFindings: 1, verdicts: [{ reviewer: 'astra-6-3', status: 'unavailable', ...outcome }] });
    expectLegacy('closed-round');
  });

  it.each<LegacyKey>(['closed-round', 'open-round'])('E2E-1: gives the stored status and summary for the feature %s', async (key) => {
    const { status, summary } = compat721.features[key];
    writeLegacy(world.root, key);
    expect(normalized(await world.session.call('sdd-status', { featureName: key }), world.root)).toEqual(status);
    expect(normalized(await round(key, 'summary'), world.root)).toEqual(summary);
  });

  it('E2E-1: rejects a partial record of a legacy round', async () => {
    writeLegacy(world.root, 'open-round');
    const before = JSON.stringify(specOf('open-round'));
    expect(await round('open-round', 'record', { verdicts: [{ reviewer: 'astra-6-3', unavailable: 'no quota' }] })).toMatchObject({ code: 'InvalidParams' });
    expect(JSON.stringify(specOf('open-round'))).toBe(before);
    expectLegacy('open-round');
  });

  it('E2E-2: gives the stored results for a feature that is not gated', async () => {
    const stored = compat721.features['not-gated'];
    const featureName = writeLegacy(world.root, 'not-gated');
    const status = async (): Promise<unknown> => normalized(await world.session.call('sdd-status', { featureName }), world.root);
    expect(await status()).toEqual(stored.status);
    write('src/order.ts', 'two');
    const completed = await world.session.call('sdd-spec-impl', { featureName, taskNumber: '1.1', action: 'complete', expectedRevision: 1, run: { argv: ['node', '--version'] }, affectedArtifacts: ['src/order.ts'] });
    expect(normalized(completed, world.root)).toEqual(stored.completed);
    expect(await status()).toEqual(stored.statusAfter);
    expect(specOf('not-gated')).not.toHaveProperty('review_gates');
  });
});
