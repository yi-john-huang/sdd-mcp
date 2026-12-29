import { rmSync } from 'node:fs';
import path from 'node:path';
import { completed, E2E_FILE, type Feature, git, GUARD_TEST, IMPORTANT, initRepositoryWith, type Json, loseGit, restart, restoreGit, stub, useGatedRuntime, world, write } from './gated-runtime';

/** The code review gate through the packed runtime over stdio. Each reviewer is a stub: the test sends its verdict text. */

useGatedRuntime();

/** Git ignores the mapped test file, so its removal changes no content and only stops the completion. */
const ignoreTestFile = (): void => initRepositoryWith('.gitignore', `${E2E_FILE}\n`);
const removeTestFile = (): void => rmSync(path.join(world.root, E2E_FILE));
const passRegression = async (feature: Feature): Promise<void> => { expect(await feature.gate('regression')).toMatchObject({ regression: 'passed' }); };

/** A consensus in the given round, in a feature that waits only for its deleted test file. */
async function waitingConsensus(round: number): Promise<Feature> {
  const feature = await completed();
  await passRegression(feature);
  await feature.openRound(round);
  removeTestFile();
  expect(await feature.approveRound()).toMatchObject({ state: 'consensus', round });
  write(E2E_FILE, 'test');
  expect(feature.spec().phase).toBe('implementation');
  return feature;
}

describe('code review rounds', () => {
  it('E2E-33: completes the feature by consensus', async () => {
    initRepositoryWith('README.md');
    const feature = await completed(stub('pass'), {
      started: async (reporting, { name }) => {
        const evidence = { command: 'jest order', exitCode: 0, summary: 'pass' };
        expect(await reporting.call('sdd-spec-impl', { featureName: name, taskNumber: '1.1', action: 'complete', expectedRevision: 1, evidence, affectedArtifacts: ['src/order.ts'] })).toMatchObject({ code: 'TaskTransitionInvalid' });
        write(E2E_FILE, 'a longer test');
      },
    });
    expect(await feature.status()).toMatchObject({ phase: 'implementation', nextAction: { kind: 'regression-gate' }, gates: { code: { state: 'not-started', round: 0 }, regression: 'pending' } });
    expect(await feature.open()).toMatchObject({ code: 'RegressionGateRequired' });
    await passRegression(feature);
    expect(await feature.status()).toMatchObject({ nextAction: { kind: 'code-review', round: 1 } });

    expect(await feature.open()).toMatchObject({ round: 1, handoffs: [{ reviewer: 'astra-6-3' }, { reviewer: 'neon-4' }] });
    expect(feature.event('changes').data.paths).toEqual(expect.arrayContaining(['src/order.ts', E2E_FILE]));
    expect(await feature.record()).toMatchObject({ state: 'consensus', completed: true });
    expect(await feature.status()).toMatchObject({ phase: 'implementation-completed', nextAction: { kind: 'complete' }, gates: { code: { state: 'consensus' }, completed: { code_review: 'consensus', regression: 'passed' } } });
  });

  it('E2E-34: keeps a consensus for the same content only', async () => {
    ignoreTestFile();
    const x = await waitingConsensus(1);
    const code = async (): Promise<Json> => (await x.status()).gates.code;
    git('add', '-A');
    git('commit', '-q', '-m', 'same content');
    expect(await code()).toMatchObject({ state: 'consensus', gate: 'satisfied' });
    write('.spec/specs/notes/idea.md', 'x');
    expect(await code()).toMatchObject({ state: 'consensus', gate: 'satisfied' });
    write('.spec/steering/tech.md', 'x');
    expect(await code()).toMatchObject({ state: 'in-review', gate: 'open' });
    rmSync(path.join(world.root, '.spec/steering'), { recursive: true });
    await restart();
    expect(await code()).toMatchObject({ state: 'in-review', gate: 'open' });
    await passRegression(x);
    expect(await x.status()).toMatchObject({ nextAction: { kind: 'code-review', round: 2 } });
    expect(await x.open()).toMatchObject({ round: 2 });
  });

  it('E2E-34: escalates a consensus of round 5 after a change', async () => {
    ignoreTestFile();
    const y = await waitingConsensus(5);
    write('src/order.ts', 'edited');
    expect((await y.status()).gates.code).toMatchObject({ state: 'escalated', round: 5 });
  });

  it('E2E-35: gives a complete handoff and checks each code finding', async () => {
    initRepositoryWith('README.md');
    const { behavioral: _behavioral, ...finding } = IMPORTANT;
    const minor = { ...IMPORTANT, severity: 'minor' };
    const cases: Array<[Json, Json]> = [
      [{ result: 'reject', findings: [{ ...finding, behavioral: true }] }, { state: 'awaiting-choice', verdicts: [{ status: 'approve' }, { status: 'unavailable', detail: expect.stringContaining('reproduction') }] }],
      [{ result: 'reject', findings: [{ ...IMPORTANT, path: '/etc/passwd' }] }, { state: 'awaiting-choice', verdicts: [{ status: 'approve' }, { status: 'unavailable', detail: expect.stringContaining('not in the subject') }] }],
      [{ result: 'reject', findings: [IMPORTANT] }, { state: 'in-review', openFindings: 1, verdicts: [{ status: 'approve' }, { status: 'reject' }] }],
      [{}, { state: 'consensus', openFindings: 0, completed: true }],
    ];
    for (const [ofB, expected] of cases) {
      const feature = await completed();
      await passRegression(feature);
      const { handoffs } = await feature.open();
      for (const { text } of handoffs) {
        for (const part of ['Work read-only', 'Do not call an `sdd-mcp` tool', 'specialistDepth: 1', 'each mapped e2e test asserts its acceptance criteria']) expect(text).toContain(part);
      }
      expect(await feature.record({ 'astra-6-3': { findings: [minor] }, 'neon-4': ofB })).toMatchObject(expected);
      expect(await feature.round('summary')).toMatchObject({ suggestions: [{ reviewer: 'astra-6-3', kind: 'minor' }] });
    }
  }, 60_000);

  it('E2E-52: ends a code consensus when another command is set', async () => {
    ignoreTestFile();
    const feature = await waitingConsensus(1);
    removeTestFile();
    const before = feature.bytes();
    expect(await feature.gate('set-command', { command: stub('pass') })).toMatchObject({ changed: false });
    expect(feature.bytes()).toBe(before);
    expect(await feature.gate('set-command', { command: stub('other') })).toMatchObject({ changed: true });
    const { cycles, regression } = feature.spec().review_gates;
    expect(cycles.code.at(-1).state).toBe('in-review');
    expect(regression).not.toHaveProperty('pass');
    write(E2E_FILE, 'test');
    expect(await feature.gate('finish')).toMatchObject({ code: 'GateNotSatisfied', details: { conditions: [{ gate: 'regression' }, { gate: 'code-review' }] } });
  });

  it('E2E-56: does not count verdicts for old content, and needs every task complete', async () => {
    initRepositoryWith('README.md');
    for (const [round, state] of [[1, 'in-review'], [5, 'escalated']] as const) {
      const feature = await completed();
      await passRegression(feature);
      await feature.openRound(round);
      write('src/order.ts', `edited in round ${round}`);
      expect(await feature.approveRound()).toMatchObject({ state, verdicts: [{ status: 'approve' }, ...(round === 1 ? [{ status: 'approve' }] : [])] });
      expect(feature.spec().phase).toBe('implementation');
    }
    const z = await completed(stub('pass'), { finish: false });
    const before = z.bytes();
    expect(await z.open()).toMatchObject({ code: 'TaskDependencyIncomplete' });
    expect(z.bytes()).toBe(before);
  }, 60_000);
});

describe('human review and confirmation', () => {
  const NONE = 'identity unavailable';

  it('E2E-36: completes with a human review, with git and with no git repository', async () => {
    for (const [cases, state] of [[true, 'pending'], [false, 'not-applicable']] as const) {
      const feature = await completed(stub('pass'), { cases });
      expect(await feature.open()).toMatchObject({ code: 'ChangeIdentityUnavailable' });
      expect(await feature.status()).toMatchObject({ gates: { identityUnavailable: 'not-a-git-repo', regression: state } });
      const decide = (): Promise<Json> => feature.round('decide', { humanReview: true, confirm: NONE });
      if (cases) {
        const before = feature.bytes();
        expect(await decide()).toMatchObject({ code: 'GateConfirmationInvalid' });
        expect(feature.bytes()).toBe(before);
        await passRegression(feature);
      }
      expect(await decide()).toMatchObject({ state: 'human-decided', completed: true });
      expect(feature.event('confirm').data).toMatchObject({ decider: 'human', identity: NONE });
    }
    initRepositoryWith('README.md');
    const x = await completed();
    expect(await x.open()).toMatchObject({ code: 'RegressionGateRequired' });
    expect(await x.round('decide', { humanReview: true, confirm: await x.identity() })).toMatchObject({ state: 'human-decided' });
    expect(x.spec().phase).toBe('implementation');
    expect(await x.gate('regression')).toMatchObject({ regression: 'passed', completed: true });
  });

  it('E2E-37: decides open findings, and zero open findings, after an escalation', async () => {
    initRepositoryWith('README.md');
    const first = await completed();
    await first.escalate([IMPORTANT, { ...IMPORTANT, id: 'A-2' }]);
    await restart();
    expect(await first.status()).toMatchObject({ gates: { code: { state: 'escalated', openFindings: 2 } } });
    expect(first.cycle().events.map(({ kind }: Json) => kind)).not.toContain('decision');
    const confirm = await first.identity();
    expect(await first.round('decide', { decisions: [{ finding: 'F1', decision: 'accept-risk' }, { finding: 'F2', decision: 'false-positive', reason: 'x' }], confirm })).toMatchObject({ code: 'InvalidParams' });
    const decisions = [{ finding: 'F1', decision: 'accept-risk', reason: 'Traffic is low.' }, { finding: 'F2', decision: 'false-positive', reason: 'The caller locks.' }];
    expect(await first.round('decide', { decisions, confirm })).toMatchObject({ state: 'human-decided', completed: true });
    const at = expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/);
    expect(first.event('decision')).toMatchObject({ at, data: { decider: 'human', decisions, subject: expect.stringContaining(confirm) } });
    expect(first.event('confirm')).toMatchObject({ at, data: { decider: 'human', identity: confirm, findings: ['F1', 'F2'] } });

    const second = await completed();
    await second.escalate([]);
    expect(await second.round('decide', { confirm: await second.identity() })).toMatchObject({ state: 'human-decided', completed: true });
    expect(second.spec().phase).toBe('implementation-completed');
  });

  it('E2E-38: needs a new confirmation after an observed change', async () => {
    initRepositoryWith('README.md');
    const feature = await completed();
    const confirm = await feature.identity();
    await feature.round('decide', { humanReview: true, confirm });
    write('src/order.ts', 'edited');
    expect(await feature.status()).toMatchObject({ gates: { code: { state: 'human-decided', gate: 'stale' } } });
    expect(await feature.open()).toMatchObject({ code: 'ReviewCycleClosed' });
    write('src/order.ts', `two of ${feature.name}`);
    await restart();
    expect(await feature.identity()).toBe(confirm);
    await passRegression(feature);
    expect(await feature.status()).toMatchObject({ phase: 'implementation', nextAction: { kind: 'code-review' }, gates: { regression: 'passed', code: { gate: 'stale' } } });
    expect(await feature.round('confirm', { confirm })).toMatchObject({ completed: true });
  });

  it('E2E-39: completes with finish after git returns, and never changes after that', async () => {
    initRepositoryWith('README.md');
    const feature = await completed(stub('pass'), { cases: false });
    await feature.open();
    loseGit();
    expect(await feature.approveRound()).toMatchObject({ state: 'consensus' });
    expect(await feature.gate('finish')).toMatchObject({ code: 'GateNotSatisfied', details: { conditions: [{ gate: 'code-review' }] } });
    restoreGit();
    expect(await feature.gate('finish')).toMatchObject({ completed: true });

    write('src/order.ts', 'after completion');
    const before = feature.bytes();
    expect(await feature.status()).toMatchObject({ phase: 'implementation-completed', nextAction: { kind: 'complete' }, gates: { completed: { code_review: 'consensus' } } });
    for (const call of [() => feature.open(), () => feature.gate('regression'), () => feature.round('confirm', { confirm: NONE })]) expect(await call()).toMatchObject({ code: 'FeatureCompleted' });
    expect(feature.bytes()).toBe(before);
  });

  it('E2E-53: lets the human decide from a consensus after git is lost', async () => {
    ignoreTestFile();
    const feature = await waitingConsensus(1);
    loseGit();
    expect(await feature.gate('finish')).toMatchObject({ code: 'GateNotSatisfied' });
    await passRegression(feature);
    expect(await feature.round('decide', { confirm: NONE })).toMatchObject({ cycle: 1, state: 'human-decided', completed: true });
    expect(feature.event('confirm').data.identity).toBe(NONE);
    expect(feature.spec().review_gates.cycles.code).toHaveLength(1);
  });
});

describe('fix evidence', () => {
  const NONE = 'identity unavailable';
  const behavioral = { ...IMPORTANT, behavioral: true, reproduction: 'node stub.mjs guard' };
  const fixed = (finding: string): Json => ({ finding, response: 'fixed' });
  const check = (feature: Feature, finding: string): Promise<Json> => feature.gate('fix-check', { findings: [finding], command: stub('pass'), reason: 'Only a name changed.' });

  it('E2E-40: closes a behavioral finding with evidence and a dispute with a citation', async () => {
    initRepositoryWith('README.md');
    const feature = await completed();
    await passRegression(feature);
    await feature.open();
    await feature.record({ 'astra-6-3': { result: 'reject', findings: [behavioral, { ...IMPORTANT, id: 'A-2' }] } });
    const { implementation } = feature.spec();
    const dispute = { finding: 'F2', response: 'disputed', reason: 'The caller holds a lock.' };
    const cited = { ...dispute, cites: 'src/order.ts' };

    expect(await feature.gate('fix-red', { findings: ['F1'], command: GUARD_TEST })).toMatchObject({ observed: { exitCode: 1 } });
    write('src/order.ts', 'with a guard');
    await passRegression(feature);
    expect(await feature.open({ responses: [fixed('F1'), cited] })).toMatchObject({ code: 'ReviewResponseMissing', message: expect.stringContaining('F1'), details: { rule: expect.stringContaining('passing test run') } });
    expect(await feature.gate('fix-green', { findings: ['F1'], command: GUARD_TEST })).toMatchObject({ observed: { exitCode: 0 } });
    await passRegression(feature);
    expect(await feature.open({ responses: [fixed('F1'), dispute] })).toMatchObject({ code: 'ReviewResponseMissing', message: expect.stringContaining('F2'), details: { rule: expect.stringContaining('cited') } });
    expect([feature.event('fix', -2).data, feature.event('fix').data]).toMatchObject([{ run: 'red', source: 'engine', exit_code: 1, argv: GUARD_TEST }, { run: 'green', source: 'engine', exit_code: 0, argv: GUARD_TEST }]);

    expect(await feature.open({ responses: [fixed('F1'), cited] })).toMatchObject({ round: 2 });
    expect(await feature.record({ 'astra-6-3': { answers: [{ finding: 'F1', answer: 'resolved' }, { finding: 'F2', answer: 'withdrawn' }] } })).toMatchObject({ state: 'consensus', round: 2, completed: true });
    expect(feature.spec().implementation).toEqual(implementation);
  });

  it('E2E-41: completes after a human must-fix, with git and with no git repository', async () => {
    const y = await completed();
    await passRegression(y);
    expect(await y.round('decide', { humanReview: true, directed: ['Rename the port.'] })).toMatchObject({ state: 'human-decided', requiredFixes: 1 });
    write('src/order.ts', 'renamed');
    await check(y, 'H1');
    expect(await y.round('respond', { responses: [fixed('H1')] })).toMatchObject({ requiredFixes: 0 });
    expect(await y.round('summary')).toMatchObject({ changeNotProven: [{ id: 'H1', statement: 'Rename the port.' }] });
    expect(await y.round('confirm', { confirm: NONE })).toMatchObject({ code: 'GateConfirmationInvalid' });
    await passRegression(y);
    expect(await y.round('confirm', { confirm: NONE })).toMatchObject({ completed: true });

    initRepositoryWith('README.md');
    const x = await completed();
    await x.escalate([IMPORTANT]);
    expect(await x.round('decide', { decisions: [{ finding: 'F1', decision: 'must-fix' }] })).toMatchObject({ state: 'human-decided', requiredFixes: 1 });
    await check(x, 'F1');
    expect(await x.round('respond', { responses: [fixed('F1')] })).toMatchObject({ code: 'ReviewResponseMissing', details: { rule: 'fixed needs changed content' } });
    write('src/order.ts', 'with a guard');
    await check(x, 'F1');
    expect(await x.round('respond', { responses: [fixed('F1')] })).toMatchObject({ state: 'human-decided', round: 1, requiredFixes: 0 });
    expect(await x.round('confirm', { confirm: await x.identity() })).not.toHaveProperty('completed');
    expect(await x.gate('regression')).toMatchObject({ regression: 'passed', completed: true });
  });

  it('E2E-54: makes a directed change after an escalation with zero open findings', async () => {
    initRepositoryWith('README.md');
    const feature = await completed();
    await feature.escalate([]);
    const directed = ['Rename the port.'];
    const before = feature.bytes();
    expect(await feature.round('decide', { directed, confirm: await feature.identity() })).toMatchObject({ code: 'GateConfirmationInvalid' });
    expect(feature.bytes()).toBe(before);
    expect(await feature.round('decide', { directed })).toMatchObject({ state: 'human-decided', requiredFixes: 1 });
    expect(feature.cycle().findings).toMatchObject({ H1: { state: 'required', kind: 'directed' } });
    write('src/order.ts', 'renamed');
    await check(feature, 'H1');
    expect(await feature.round('respond', { responses: [fixed('H1')] })).toMatchObject({ round: 1, roundOpen: false });
    await passRegression(feature);
    expect(await feature.round('confirm', { confirm: await feature.identity() })).toMatchObject({ completed: true });
  });

  it('E2E-57: closes a behavioral must-fix after git is lost', async () => {
    initRepositoryWith('README.md');
    const feature = await completed();
    await feature.escalate([behavioral]);
    loseGit();
    expect(await feature.round('decide', { decisions: [{ finding: 'F1', decision: 'must-fix' }] })).toMatchObject({ state: 'human-decided', requiredFixes: 1 });
    await feature.gate('fix-red', { findings: ['F1'], command: GUARD_TEST });
    write('src/order.ts', 'with a guard');
    await feature.gate('fix-green', { findings: ['F1'], command: GUARD_TEST });
    expect(await feature.round('respond', { responses: [fixed('F1')] })).toMatchObject({ round: 1, roundOpen: false, requiredFixes: 0 });
    expect(await feature.round('summary')).toMatchObject({ changeNotProven: [{ id: 'F1' }] });
    expect(await feature.round('confirm', { confirm: NONE })).toMatchObject({ code: 'GateConfirmationInvalid' });
    await passRegression(feature);
    expect(await feature.round('confirm', { confirm: NONE })).toMatchObject({ completed: true });
    expect(feature.event('confirm').data.identity).toBe(NONE);
  });
});

describe('third-model advice', () => {
  const adviser = { name: 'sol-9', provider: 'grok', model: 'grok-5-sol' };
  const adviseOpen = (feature: Feature, model = adviser.model): Promise<Json> => feature.round('advise-open', { reviewers: [{ ...adviser, model }] });

  it('E2E-42: gives a position for each open finding one time and changes no finding', async () => {
    initRepositoryWith('README.md');
    const feature = await completed();
    await feature.escalate([IMPORTANT, { ...IMPORTANT, id: 'A-2' }]);
    expect(await adviseOpen(feature, 'gemini-4-neon')).toMatchObject({ code: 'NoIndependentReviewer' });
    const { handoffs: [{ text }] } = await adviseOpen(feature);
    for (const part of ['F1, F2', 'Work read-only', 'Do not call an `sdd-mcp` tool']) expect(text).toContain(part);
    expect(text).not.toContain(IMPORTANT.trigger);
    const positions = [{ finding: 'F1', position: 'agree-with-author', reason: 'A lock exists.' }, { finding: 'F2', position: 'other', reason: 'Use a queue.' }];
    expect(await feature.round('advise-record', { verdicts: [{ reviewer: 'sol-9', verdict: JSON.stringify({ positions }) }] })).toMatchObject({ state: 'escalated', openFindings: 2 });
    expect(await feature.round('summary')).toMatchObject({ advice: 'recorded', positions, findings: [{ id: 'F1', state: 'open' }, { id: 'F2', state: 'open' }] });
    expect(await adviseOpen(feature)).toMatchObject({ code: 'ReviewCycleClosed' });

    const second = await completed();
    await second.escalate([IMPORTANT]);
    await adviseOpen(second);
    expect(await second.round('advise-record', { verdicts: [{ reviewer: 'sol-9', unavailable: 'The run failed.' }] })).toMatchObject({ advice: 'failed', openFindings: 1 });
    expect(await adviseOpen(second)).toMatchObject({ code: 'ReviewCycleClosed' });
  });

  it('E2E-55: keeps an interrupted attempt used, and the human decides without advice', async () => {
    initRepositoryWith('README.md');
    const feature = await completed();
    await feature.escalate([IMPORTANT]);
    await adviseOpen(feature);
    await restart();
    expect(await adviseOpen(feature)).toMatchObject({ code: 'ReviewCycleClosed' });
    const confirm = await feature.identity();
    expect(await feature.round('decide', { decisions: [{ finding: 'F1', decision: 'accept-risk', reason: 'Low traffic.' }], confirm })).toMatchObject({ state: 'human-decided', completed: true });
    expect(await feature.round('summary')).toMatchObject({ state: 'human-decided', advice: 'interrupted' });
  });
});
