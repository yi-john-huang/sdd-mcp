import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertGateRevision, currentCycle, initialReviewGates, mutateGates, parseReviewGates, requireReviewGates, type ReviewGates,
} from '../../../application/services/ReviewGateState';
import { GovernanceError, serializeToolError } from '../../../application/services/WorkflowErrors';
import { NodeFileSystemAdapter } from '../../../infrastructure/adapters/NodeFileSystemAdapter';
import { checkClarity } from '../../helpers/message-clarity';
import { extractMessagesFromSource } from '../../helpers/message-extractor';
import { createEngine, initializeUngated, requirements, specBytes, specPathOf } from '../workflow/evidence-harness';

const hex = (digit: string): string => digit.repeat(64);

/** The example of the design, with each optional part present. */
const full = {
  version: 1, revision: 12, last_action: 12,
  cycles: {
    code: [{
      cycle: 1, state: 'in-review', rounds: 2, round_open: false, subject: `${hex('a')}#4`, author_models: ['claude-opus-5-6'],
      reviewers: [{ name: 'astra-6-3', provider: 'codex', model: 'gpt-6.3-astra', status: 'active', last_verdict_round: 2 }],
      approvals: { 'neon-4': `${hex('a')}#3` },
      findings: { F1: { by: 'astra-6-3', owner: 'astra-6-3', kind: 'important', state: 'open', round: 1, since: 9, base: hex('b') } },
      fixes: { F1: { red: { order: 10, identity: hex('c'), argv_sha256: hex('d') }, green: { order: 11, identity: hex('e'), argv_sha256: hex('d') } } },
      advice: 'none',
      events: [{ n: 1, kind: 'input', file: 'review/rounds/code-c1-001-input.json', sha256: hex('f') }],
    }],
  },
  feature_start: { status: 'bound', sha256: hex('1'), head: '2'.repeat(40), prefix: '', dirty: [] },
  observed: { identity: hex('a'), command_sha256: hex('3'), epoch: 4 },
  regression: { pass: { argv: ['npm', 'run', 'test:e2e'], subject: `${hex('a')}#4`, order: 12, implementation_revision: 31 }, failed_runs: 0 },
  completed: { identity: hex('a'), regression: 'passed', code_review: 'consensus' },
};

function codeOf(action: () => unknown): string | undefined {
  try {
    action();
    return undefined;
  } catch (error) {
    return (error as GovernanceError).code;
  }
}

describe('ReviewGateState', () => {
  it('reads the complete state and writes it back with a fixed key order', () => {
    const parsed = parseReviewGates(full);
    expect(parsed).toEqual(full);
    const shuffled = Object.fromEntries(Object.entries(full).reverse());
    expect(JSON.stringify(parseReviewGates(shuffled))).toBe(JSON.stringify(parsed));
    expect(currentCycle(parsed, 'code')).toMatchObject({ cycle: 1, rounds: 2 });
    expect(currentCycle(parsed, 'design')).toBeUndefined();
  });

  it.each<[string, (state: any) => void]>([
    ['an unknown version', (state) => { state.version = 2; }],
    ['a missing version', (state) => { delete state.version; }],
    ['an unknown key', (state) => { state.extra = true; }],
    ['an unknown key in a cycle', (state) => { state.cycles.code[0].extra = 1; }],
    ['an unknown review type', (state) => { state.cycles.security = []; }],
    ['a sixth round', (state) => { state.cycles.code[0].rounds = 6; }],
    ['a reviewer name with an upper-case letter', (state) => { state.cycles.code[0].reviewers[0].name = 'Astra'; }],
    ['an event path outside the rounds folder', (state) => { state.cycles.code[0].events[0].file = 'review/rounds/../../x.json'; }],
    ['a starting tree that does not fit the binding format', (state) => { state.feature_start.dirty = [{ path: 'a\\b', token: '2'.repeat(40) }]; }],
    ['a last action above the revision', (state) => { state.last_action = 13; }],
  ])('rejects %s with StateInvariantViolation', (_name, change) => {
    const state = structuredClone(full);
    change(state);
    expect(codeOf(() => parseReviewGates(state))).toBe('StateInvariantViolation');
  });

  it('adds 1 to the revision for each mutation and moves last_action only for an action', () => {
    const start = initialReviewGates();
    expect(start).toEqual({ version: 1, revision: 0, last_action: 0, cycles: {} });
    const orders: number[] = [];
    const action = mutateGates(start, (draft, order) => { orders.push(order); draft.regression = { failed_runs: 1 }; });
    expect(action).toMatchObject({ revision: 1, last_action: 1, regression: { failed_runs: 1 } });
    const observed = mutateGates(action, (draft, order) => { orders.push(order); draft.observed = { identity: hex('a'), epoch: 1 }; }, { observationOnly: true });
    expect(observed).toMatchObject({ revision: 2, last_action: 1 });
    expect(orders).toEqual([1, 2]);
    expect(start).toEqual(initialReviewGates());
  });

  it('accepts an expected revision from last_action to revision, so a repeated call fails', () => {
    const gates: ReviewGates = { ...initialReviewGates(), revision: 7, last_action: 5 };
    for (const expected of [5, 6, 7]) expect(() => assertGateRevision(gates, expected)).not.toThrow();
    for (const expected of [4, 8, 5.5, Number.NaN]) expect(codeOf(() => assertGateRevision(gates, expected))).toBe('RevisionConflict');
    const repeated = mutateGates(gates, () => undefined);
    expect(codeOf(() => assertGateRevision(repeated, 7))).toBe('RevisionConflict');
  });

  it('gives GateNotApplicable for a feature without the key', () => {
    expect(codeOf(() => requireReviewGates({}))).toBe('GateNotApplicable');
    const gates = initialReviewGates();
    expect(requireReviewGates({ review_gates: gates })).toBe(gates);
  });

  it('passes each new error code through to the tool result', () => {
    for (const code of [
      'GateNotApplicable', 'ReviewRoundConflict', 'ReviewRoundLimitReached', 'ReviewChoicePending', 'ReviewCycleClosed', 'ReviewResponseMissing',
      'NoIndependentReviewer', 'ReviewConsensusMissing', 'RegressionCommandMissing', 'RegressionGateFailed', 'RegressionGateBlocked',
      'RegressionGateRequired', 'ChangeIdentityUnavailable', 'ChangeCoverageUnavailable', 'GateConfirmationInvalid', 'GateNotSatisfied', 'FeatureCompleted',
    ]) {
      expect(serializeToolError(Object.assign(new Error('why'), { code }))).toEqual({ code, message: 'why' });
    }
  });

  it('has clear messages', () => {
    const file = 'src/application/services/ReviewGateState.ts';
    const messages = extractMessagesFromSource(file, readFileSync(path.resolve(file), 'utf8'));
    expect(messages.filter(({ message }) => !checkClarity(message, { maxSentences: 2, maxWords: 25 }).ok)).toEqual([]);
  });
});

describe('the gated marker in spec.json', () => {
  let projectRoot: string;
  const fileSystem = new NodeFileSystemAdapter();
  const read = async (feature: string): Promise<any> => JSON.parse(await specBytes(projectRoot, feature));

  beforeEach(async () => { projectRoot = await mkdtemp(path.join(os.tmpdir(), 'sdd-gated-')); });
  afterEach(async () => rm(projectRoot, { recursive: true, force: true }));

  const submit = (feature: string) => createEngine(fileSystem).submitPhaseArtifact({
    projectRoot, featureName: feature, phase: 'requirements', content: requirements, expectedRevision: 0, expectedArtifactSha256: null,
  });

  it('marks a new feature as gated and keeps the key through a submission and an approval', async () => {
    const engine = createEngine(fileSystem);
    await engine.initializeFeature({ projectRoot, featureName: 'payments', description: 'Govern checkout', language: 'en' });
    expect(await read('payments')).toMatchObject({ schema_version: 5, review_gates: { version: 1, revision: 0, last_action: 0, cycles: {} } });
    const submitted = await submit('payments');
    await engine.approve({ projectRoot, featureName: 'payments', phase: 'requirements', expectedRevision: submitted.revision, expectedArtifactSha256: submitted.artifact.sha256 });
    expect((await read('payments')).review_gates).toEqual(initialReviewGates());
  });

  it('keeps the key when the 7.1.0 copy rule rewrites the file', async () => {
    await createEngine(fileSystem).initializeFeature({ projectRoot, featureName: 'payments', description: 'Govern checkout', language: 'en' });
    const raw = await read('payments');
    // This feature has no tasks yet, so it cannot have a completion record.
    const { completed: _completed, ...stored } = full;
    raw.review_gates = stored;
    // Version 7.1.0 copies unknown top-level keys and rebuilds the objects that it knows.
    const rewritten = {
      ...structuredClone(raw), schema_version: 5, phase: raw.phase, approvals: raw.approvals,
      workflow_options: { review_test_cases: raw.workflow_options.review_test_cases },
      checkpoints: { test_cases: { required: false, reviewed: false } },
    };
    await writeFile(specPathOf(projectRoot, 'payments'), `${JSON.stringify(rewritten, null, 2)}\n`);
    await submit('payments');
    expect((await read('payments')).review_gates).toEqual(stored);
  });

  it('refuses an unknown version on a read and on a write, with no change to the file', async () => {
    const engine = createEngine(fileSystem);
    await engine.initializeFeature({ projectRoot, featureName: 'payments', description: 'Govern checkout', language: 'en' });
    const raw = await read('payments');
    raw.review_gates.version = 2;
    const bytes = `${JSON.stringify(raw, null, 2)}\n`;
    await writeFile(specPathOf(projectRoot, 'payments'), bytes);
    await expect(engine.getFeatureStatus({ projectRoot, featureName: 'payments' })).rejects.toMatchObject({ code: 'StateInvariantViolation' });
    await expect(submit('payments')).rejects.toMatchObject({ code: 'StateInvariantViolation' });
    expect(await readFile(specPathOf(projectRoot, 'payments'), 'utf8')).toBe(bytes);
  });

  it('never adds the key to a feature that does not have it', async () => {
    const engine = createEngine(fileSystem);
    await initializeUngated(engine, { projectRoot, featureName: 'payments' });
    expect(await read('payments')).not.toHaveProperty('review_gates');
    await submit('payments');
    expect(await read('payments')).not.toHaveProperty('review_gates');
    expect(await engine.getFeatureStatus({ projectRoot, featureName: 'payments' })).not.toHaveProperty('gates');
  });
});
