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
import * as reader721 from './fixtures/review-gate-state-7.2.1';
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

const AT = '2026-12-30T00:00:00.000Z';
const run = { order: 3, at: AT, argv: ['npm', 'run', 'test:e2e'], source: 'engine', files: { 'src/order.e2e.test.ts': hex('4') }, tree: hex('5'), task_state: 'green-observed' };
/** The same example with each field that version 2 adds. */
function second(): any {
  const state: any = structuredClone(full);
  delete state.completed;
  state.version = 2;
  state.task_e2e = { runs: { '1.1': [{ ...run, completion: true, output_sha256: hex('6'), duration_ms: 12 }] }, deferred: { 'E2E-2': { task: '1.1', reason: 'It needs task 1.2.', at: AT } } };
  const [cycle] = state.cycles.code;
  Object.assign(cycle, {
    rules: 2, time_limit_minutes: 45, round_open: true, dispatched: ['neon-4'], runs: { 'neon-4': { started_at: AT, deadline: '2026-12-30T00:45:00.000Z' } }, recorded: [],
    fallback: { name: 'neon-4', provider: 'antigravity', model: 'gemini-4-neon', used: { round: 2, replaced: 'astra-6-3', reason: 'provider-refused', at: AT } },
    reviewers: [
      { name: 'astra-6-3', provider: 'codex', model: 'gpt-6.3-astra', status: 'replaced', last_verdict_round: 1, line: 1, owes_full: false },
      { name: 'neon-4', provider: 'antigravity', model: 'gemini-4-neon', status: 'active', last_verdict_round: 1, line: 1, owes_full: false },
    ],
  });
  cycle.events.push(...['findings', 'responses', 'sections', 'replacement', 'outcome'].map((kind, n) => ({ n: n + 2, kind, file: `review/rounds/code-c1-00${n + 2}-${kind}.json`, sha256: hex('7') })));
  const base = { by: 'astra-6-3', owner: 'astra-6-3', kind: 'important', round: 2, since: 9, base: hex('b') };
  Object.assign(cycle.findings, {
    F2: { ...base, state: 'follow-up', late: true, reason: 'not-reproduced', match: ['F3'] }, F3: { ...base, state: 'accepted', late: true, reason: 'unusual-events', match: ['F2'] },
    F4: { ...base, state: 'directed', late: true, reason: 'not-reproduced' }, F5: { ...base, state: 'open', late: true, confirmed_by: ['neon-4'] }, F6: { ...base, state: 'open', via: 'caused-by' },
    H1: { ...base, by: 'human', owner: 'human', kind: 'directed', state: 'required', from: 'c1:F4' },
  });
  return state;
}

describe('version 2 of the gate state', () => {
  it('reads each new field and writes it back byte-stable', () => {
    const parsed = parseReviewGates(second());
    expect(parsed).toEqual(second());
    expect(JSON.stringify(parseReviewGates(JSON.parse(JSON.stringify(parsed))))).toBe(JSON.stringify(parsed));
  });

  const cycleOf = (state: any): any => state.cycles.code[0];
  it.each<[string, (state: any) => void]>([
    ['version 1 with a cycle marker', (state) => { delete state.task_e2e; state.version = 1; }],
    ['version 1 with task_e2e', (state) => { state.version = 1; state.cycles = {}; }],
    ['version 2 with no new field', (state) => { delete state.task_e2e; Object.assign(state, structuredClone(full), { version: 2 }); }],
    ['a new cycle field with no marker', (state) => { delete cycleOf(state).rules; }],
    ['a new record kind with no marker', (state) => { Object.assign(state, structuredClone(full)); delete state.completed; delete state.task_e2e; cycleOf(state).events[0].kind = 'outcome'; }],
    ['another marker value', (state) => { cycleOf(state).rules = 3; }],
    ['a time limit of 9', (state) => { cycleOf(state).time_limit_minutes = 9; }],
    ['a time limit of 181', (state) => { cycleOf(state).time_limit_minutes = 181; }],
    ['an unknown key in the fallback', (state) => { cycleOf(state).fallback.effort = 'high'; }],
    ['an unknown reason of the replacement', (state) => { cycleOf(state).fallback.used.reason = 'slow'; }],
    ['a deadline that is no time', (state) => { cycleOf(state).runs['neon-4'].deadline = 'later'; }],
    ['an unknown key in a run', (state) => { cycleOf(state).runs['neon-4'].extra = 1; }],
    ['a recorded entry of a wrong type', (state) => { cycleOf(state).recorded = [1]; }],
    ['line 5', (state) => { cycleOf(state).reviewers[0].line = 5; }],
    ['owes_full as a text', (state) => { cycleOf(state).reviewers[0].owes_full = 'yes'; }],
    ['an unknown finding state', (state) => { cycleOf(state).findings.F2.state = 'parked'; }],
    ['an unknown finding reason', (state) => { cycleOf(state).findings.F2.reason = 'late'; }],
    ['late as false', (state) => { cycleOf(state).findings.F2.late = false; }],
    ['an unknown via', (state) => { cycleOf(state).findings.F6.via = 'other'; }],
    ['37 matches', (state) => { cycleOf(state).findings.F2.match = Array.from({ length: 37 }, (_, id) => `F${id + 1}`); }],
    ['a confirming reviewer of a wrong type', (state) => { cycleOf(state).findings.F5.confirmed_by = 'neon-4'; }],
    ['a reference with no cycle', (state) => { cycleOf(state).findings.H1.from = 'F4'; }],
    ['101 runs of a task', (state) => { state.task_e2e.runs['1.1'] = Array.from({ length: 101 }, () => run); }],
    ['a run with no file', (state) => { state.task_e2e.runs['1.1'][0].files = {}; }],
    ['an unknown key in a covering run', (state) => { state.task_e2e.runs['1.1'][0].exit = 0; }],
    ['a deferred reason of 501 characters', (state) => { state.task_e2e.deferred['E2E-2'].reason = 'x'.repeat(501); }],
    ['an unknown key in task_e2e', (state) => { state.task_e2e.extra = 1; }],
  ])('rejects %s', (_name, change) => {
    const state = second();
    change(state);
    expect(codeOf(() => parseReviewGates(state))).toBe('StateInvariantViolation');
  });

  it('sets version 2 with the first new field, and keeps version 1 without one', () => {
    const start = initialReviewGates();
    expect(mutateGates(start, (draft) => { draft.observed = { identity: hex('a'), epoch: 1 }; }).version).toBe(1);
    const marked = mutateGates(start, (draft: any) => { draft.task_e2e = { runs: {}, deferred: {} }; });
    expect(marked.version).toBe(2);
    expect(mutateGates(marked, () => undefined).version).toBe(2);
  });

  it('stops version 7.2.1 with an error, and keeps a state with no marker readable for it', () => {
    const { completed: _completed, ...plain } = full;
    const written = mutateGates(parseReviewGates(plain), () => undefined);
    expect(JSON.stringify(reader721.parseReviewGates(JSON.parse(JSON.stringify(written))))).toBe(JSON.stringify(written));
    const marked = mutateGates(initialReviewGates(), (draft: any) => { draft.task_e2e = { runs: {}, deferred: {} }; });
    expect(() => reader721.parseReviewGates(JSON.parse(JSON.stringify(marked)))).toThrow('review_gates version 2 is not supported');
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
