import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveApprovalSettings } from '../../../application/services/ApprovalSettings';
import { ReviewRoundService, type ReviewRoundRequest } from '../../../application/services/ReviewRoundService';
import type { WorkflowEngineService } from '../../../application/services/WorkflowEngineService';
import type { GovernanceError } from '../../../application/services/WorkflowErrors';
import { NodeFileSystemAdapter } from '../../../infrastructure/adapters/NodeFileSystemAdapter';
import { createEngine, requirements, specBytes, specPathOf } from '../workflow/evidence-harness';

const FEATURE = 'payments';
const authors = [{ model: 'claude-opus-5-6', source: 'session' as const }];
const astra = { name: 'astra-6-3', provider: 'codex', model: 'gpt-6.3-astra' };
const neon = { name: 'neon-4', provider: 'antigravity', model: 'gemini-4-neon' };
const blocking = { id: 'A', class: 'blocking', location: 'FR-1', statement: 'No limit.', proposed_change: 'State one.' };
const revised = `${requirements}\n`;

describe('approval of a gated phase', () => {
  let projectRoot: string;
  let engine: WorkflowEngineService;
  let service: ReviewRoundService;
  let current: { revision: number; sha: string | null };
  const fileSystem = new NodeFileSystemAdapter();
  const folder = () => path.dirname(specPathOf(projectRoot, FEATURE));
  const spec = async () => JSON.parse(await specBytes(projectRoot, FEATURE));
  const cycle = async () => (await spec()).review_gates.cycles.requirements.at(-1);

  async function submit(content: string, using = engine): Promise<void> {
    const result = await using.submitPhaseArtifact({ projectRoot, featureName: FEATURE, phase: 'requirements', content, expectedRevision: current.revision, expectedArtifactSha256: current.sha });
    current = { revision: result.revision, sha: result.artifact.sha256 };
  }
  const call = async (action: string, fields: Partial<ReviewRoundRequest> = {}) => service.execute({
    projectRoot, featureName: FEATURE, type: 'requirements', action, expectedGateRevision: (await spec()).review_gates.revision, ...fields,
  });
  const open = (fields: Partial<ReviewRoundRequest> = {}) => call('open', { authors, ...fields });
  async function record(verdicts: Record<string, Record<string, unknown> | string>) {
    const { rounds } = await cycle();
    return call('record', {
      verdicts: Object.entries(verdicts).map(([reviewer, value]) => (typeof value === 'string' ? { reviewer, unavailable: value, reason: 'run-failed' } : {
        reviewer, verdict: JSON.stringify({ reviewer, type: 'requirements', round: rounds, subject: { revision: current.revision, artifact_sha256: current.sha }, result: 'approve', complete: true, findings: [], answers: [], ...value }),
      })),
    });
  }
  const consensus = async () => { await open({ reviewers: [astra, neon] }); await record({ 'astra-6-3': {}, 'neon-4': {} }); };
  const approve = (extra: Record<string, string> = {}) => engine.approve({ projectRoot, featureName: FEATURE, phase: 'requirements', expectedRevision: current.revision, expectedArtifactSha256: current.sha as string, ...extra });
  const delegate = (name = 'astra-6-3') => approve({ approvedBy: name, reviewSidecar: `review/${name}-requirements-r${current.revision}.json` });
  const configure = (approval: unknown) => writeFile(path.join(projectRoot, '.spec', 'sdd-config.json'), JSON.stringify({ approval }));
  const both = { mode: 'delegated-reviewer', reviewers: ['astra-6-3', 'neon-4'] };
  const sidecars = async () => (await readdir(path.join(folder(), 'review'))).filter((name) => name.endsWith('.json')).sort();

  async function refused(run: () => Promise<unknown>): Promise<GovernanceError> {
    const before = await specBytes(projectRoot, FEATURE);
    let error: unknown;
    try { await run(); } catch (caught) { error = caught; }
    expect(await specBytes(projectRoot, FEATURE)).toBe(before);
    expect(error).toBeInstanceOf(Error);
    return error as GovernanceError;
  }

  beforeEach(async () => {
    projectRoot = await mkdtemp(path.join(os.tmpdir(), 'sdd-approval-'));
    engine = createEngine(fileSystem);
    service = new ReviewRoundService(engine, fileSystem);
    current = { revision: 0, sha: null };
    await engine.initializeFeature({ projectRoot, featureName: FEATURE, description: 'Govern checkout', language: 'en' });
    await submit(requirements);
  });
  afterEach(async () => rm(projectRoot, { recursive: true, force: true }));

  it('overrules the open work when the human approves, and stores one decision', async () => {
    await open({ reviewers: [astra, neon] });
    await record({ 'astra-6-3': { result: 'reject', findings: [blocking] }, 'neon-4': {} });
    await open({ responses: [{ finding: 'F1', response: 'disputed', reason: 'It is there.' }] });
    await expect(approve()).resolves.toMatchObject({ approved: true });
    const after = await cycle();
    expect(after).toMatchObject({ state: 'human-decided', round_open: false, findings: { F1: { state: 'overruled' } } });
    expect(after.events.at(-1)).toMatchObject({ n: 7, kind: 'decision' });
    const event = JSON.parse(await readFile(path.join(folder(), after.events.at(-1).file), 'utf8'));
    expect(event.data).toEqual({ decider: 'human', source: 'approval', subject: `1:${current.sha}`, decisions: [{ finding: 'F1', decision: 'overruled' }], directed: [] });
    expect((await spec()).review_gates).toMatchObject({ revision: 4, last_action: 4 });
  });

  it('keeps a consensus and stores no decision for it', async () => {
    await consensus();
    const before = (await spec()).review_gates;
    await approve();
    expect((await spec()).review_gates).toEqual(before);
    expect((await spec()).approvals.requirements).not.toHaveProperty('approved_by');
  });

  it('ends a consensus that a later revision made old', async () => {
    await consensus();
    await submit(revised);
    await approve();
    expect(await cycle()).toMatchObject({ state: 'human-decided' });
  });

  it('changes nothing in a phase with no cycle', async () => {
    const before = (await spec()).review_gates;
    await approve();
    expect((await spec()).review_gates).toEqual(before);
    expect(existsSync(path.join(folder(), 'review'))).toBe(false);
  });

  it('is possible with a damaged record', async () => {
    await open({ reviewers: [astra] });
    await writeFile(path.join(folder(), (await cycle()).events[0].file), '{}');
    await expect(approve()).resolves.toMatchObject({ approved: true });
    expect(await cycle()).toMatchObject({ state: 'human-decided' });
  });

  it('writes one sidecar for each active reviewer and approves by delegation', async () => {
    await configure(both);
    await consensus();
    await expect(delegate()).resolves.toMatchObject({ approved: true, approvedBy: 'astra-6-3', reviewSidecar: 'review/astra-6-3-requirements-r1.json' });
    expect(await sidecars()).toEqual(['astra-6-3-requirements-r1.json', 'neon-4-requirements-r1.json']);
    expect(JSON.parse(await readFile(path.join(folder(), 'review', 'neon-4-requirements-r1.json'), 'utf8'))).toEqual({
      reviewer: 'neon-4', phase: 'requirements', revision: 1, artifact_sha256: current.sha, verdict: 'approve', blockingFindings: [],
    });
    expect((await cycle()).state).toBe('consensus');
  });

  it.each<[string, string, unknown, () => Promise<void>]>([
    ['a state other than consensus', 'state', both, async () => { await open({ reviewers: [astra, neon] }); }],
    ['a consensus for an earlier revision', 'state', both, async () => { await consensus(); await submit(revised); }],
    ['a dropped reviewer', 'dropped-reviewer', both, async () => {
      await open({ reviewers: [astra, neon] });
      await record({ 'astra-6-3': {}, 'neon-4': 'quota' });
      await call('choose', { choice: 'continue', entries: [{ reviewer: 'neon-4', action: 'drop' }] });
    }],
    ['the human mode', 'approval.mode', { reviewers: ['astra-6-3', 'neon-4'] }, async () => consensus()],
    ['no explicit reviewer list', 'approval.reviewers', { mode: 'delegated-reviewer' }, async () => consensus()],
    ['an invalid reviewer list', 'approval.reviewers', { mode: 'delegated-reviewer', reviewers: ['Bad Name'] }, async () => consensus()],
    ['a reviewer that is not in the list', 'approval.reviewers', { mode: 'delegated-reviewer', reviewers: ['astra-6-3'] }, async () => consensus()],
    ['an approver that is not an active reviewer', 'approvedBy', { mode: 'delegated-reviewer', reviewers: ['astra-6-3', 'neon-4', 'agy'] }, async () => consensus()],
  ])('refuses a delegated approval with %s, and writes no sidecar', async (_name, condition, config, prepare) => {
    await configure(config);
    await prepare();
    expect(await refused(() => delegate(condition === 'approvedBy' ? 'agy' : 'astra-6-3'))).toMatchObject({ code: 'ReviewConsensusMissing', details: { condition } });
    expect(await sidecars()).toEqual([]);
  });

  it('writes no sidecar outside the feature, and refuses a damaged record', async () => {
    await configure(both);
    await consensus();
    const outside = path.join(projectRoot, 'outside.json');
    await writeFile(outside, 'keep');
    await symlink(outside, path.join(folder(), 'review', 'neon-4-requirements-r1.json'));
    expect(await refused(() => delegate())).toMatchObject({ code: 'SpecPathEscape' });
    expect(await readFile(outside, 'utf8')).toBe('keep');
    await rm(path.join(folder(), 'review', 'neon-4-requirements-r1.json'));
    await writeFile(path.join(folder(), (await cycle()).events[0].file), '{}');
    expect(await refused(() => delegate())).toMatchObject({ code: 'ReviewRoundConflict' });
  });

  it.each([['5-key', {}], ['6-key', { blockingFindings: [] }]])('keeps the 7.1.0 rules for a phase with no cycle and a %s sidecar', async (_name, extra) => {
    await configure({ mode: 'delegated-reviewer' });
    await mkdir(path.join(folder(), 'review'));
    await writeFile(path.join(folder(), 'review', 'agy-requirements-r1.json'), JSON.stringify({ reviewer: 'agy', phase: 'requirements', revision: 1, artifact_sha256: current.sha, verdict: 'approve', ...extra }));
    await expect(delegate('agy')).resolves.toMatchObject({ approved: true, approvedBy: 'agy' });
  });

  it('recovers a submission that stopped at any step after a consensus, with unchanged gates', async () => {
    await consensus();
    const { review_gates: gates } = await spec();
    const snapshots: string[] = [];
    const revisions: number[] = [];
    class Recording extends NodeFileSystemAdapter {
      async writeFileAtomic(file: string, content: string): Promise<void> {
        await super.writeFileAtomic(file, content);
        const copy = path.join(projectRoot, `snapshot-${snapshots.length}`);
        await cp(folder(), copy, { recursive: true, filter: (source) => !source.endsWith('.lock') });
        snapshots.push(copy);
      }
    }
    await submit(revised, createEngine(new Recording()));
    // The journal, the artifact, and spec.json; the last step removes the journal.
    expect(snapshots).toHaveLength(3);
    for (const snapshot of snapshots) {
      await rm(folder(), { recursive: true });
      await cp(snapshot, folder(), { recursive: true });
      expect(existsSync(path.join(folder(), '.phase-submit.json'))).toBe(true);
      const status = await createEngine(fileSystem).getFeatureStatus({ projectRoot, featureName: FEATURE });
      revisions.push(status.phases.requirements.revision);
      expect((await spec()).review_gates).toEqual(gates);
      expect(existsSync(path.join(folder(), '.phase-submit.json'))).toBe(false);
      expect(await call('summary')).toMatchObject({ state: status.phases.requirements.revision === 2 ? 'in-review' : 'consensus', round: 1 });
    }
    // The recovery of 7.1.0 undoes a submission until spec.json has the new revision.
    expect(revisions).toEqual([1, 1, 2]);
  });
});

it('says whether approval.reviewers was set explicitly', () => {
  const explicit = (reviewers?: unknown) => resolveApprovalSettings({ approval: { mode: 'delegated-reviewer', ...(reviewers === undefined ? {} : { reviewers }) } }).reviewersExplicit;
  expect([explicit(), explicit(['agy']), explicit([]), explicit(['Bad Name']), explicit('agy')]).toEqual([false, true, false, false, false]);
  expect(resolveApprovalSettings(undefined).reviewersExplicit).toBe(false);
});
