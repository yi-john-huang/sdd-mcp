import { observationOf, type SavedObservation } from '../../../application/services/ChangeIdentity';
import { isGateRecordValid, type GateContext } from '../../../application/services/GateValidity';
import { newCycle } from '../../../application/services/ReviewCycle';
import { initialReviewGates, parseReviewGates, type RegressionPass, type ReviewCycleRecord, type ReviewGates } from '../../../application/services/ReviewGateState';
import type { TreeBinding } from '../../../domain/types';

const [A, B] = ['a'.repeat(64), 'b'.repeat(64)];
const [C1, C2] = ['1'.repeat(64), '2'.repeat(64)];
const COMMAND = ['npm', 'run', 'test:e2e'];
const bound = (sha256: string): TreeBinding => ({ status: 'bound', sha256, head: null, prefix: '' });
const lost: TreeBinding = { status: 'unavailable', reason: 'not-a-git-repo' };

const passAt = (subject: string, order: number, revision = 1): RegressionPass => ({ argv: COMMAND, subject, order, implementation_revision: revision });
const cycleWith = (fields: Partial<ReviewCycleRecord>): ReviewCycleRecord => ({ ...newCycle(1), state: 'human-decided', ...fields });
const confirmAt = (subject: string, order: number, revision = 1) => ({ confirmation: { subject, order, implementation_revision: revision } });
const gatesWith = (pass?: RegressionPass, ...code: ReviewCycleRecord[]): ReviewGates =>
  ({ ...initialReviewGates(), revision: 50, last_action: 50, cycles: { code }, ...(pass ? { regression: { pass, failed_runs: 0 } } : {}) });
const context = (gates: ReviewGates, fields: Partial<GateContext> = {}): GateContext => ({ gates, subject: `${A}#1`, implementationRevision: 1, command: COMMAND, hasCases: true, ...fields });
const both = (value: GateContext): [boolean, boolean] => [isGateRecordValid('regression', value), isGateRecordValid('confirmation', value)];

type Step = 'task' | 'fix' | 'pass' | 'confirm';
const permutations = (steps: Step[]): Step[][] => (steps.length < 2 ? [steps] : steps.flatMap((step) => permutations(steps.filter((other) => other !== step)).map((rest) => [step, ...rest])));

/** Plays the records in the given order and returns the state that they leave. */
function play(steps: readonly Step[], subject: string): Pick<GateContext, 'gates' | 'implementationRevision'> {
  let revision = 1;
  let pass: RegressionPass | undefined;
  const cycle = cycleWith({});
  steps.forEach((step, index) => {
    const order = index + 1;
    if (step === 'task') revision += 1;
    if (step === 'fix') cycle.fixes.F1 = { check: { order, identity: A, argv_sha256: C1 } };
    if (step === 'pass') pass = passAt(subject, order, revision);
    if (step === 'confirm') Object.assign(cycle, confirmAt(subject, order, revision));
  });
  return { gates: gatesWith(pass, cycle), implementationRevision: revision };
}

describe('the validity of a regression pass and a confirmation', () => {
  describe.each<[string, string, boolean]>([
    ['a bound tree', `${A}#1`, true],
    ['no git repository', 'unavailable#1', true],
    ['no git repository and zero e2e cases', 'unavailable#1', false],
  ])('with %s', (_name, subject, hasCases) => {
    it.each(permutations(['task', 'fix', 'pass', 'confirm']).map((steps) => [steps.join(', '), steps] as const))('should follow the order %s', (_order, steps) => {
      const after = (later: Step, earlier: Step): boolean => steps.indexOf(later) > steps.indexOf(earlier);
      const pass = after('pass', 'task') && after('pass', 'fix');
      const needsPass = subject.startsWith('unavailable') && hasCases;
      const confirmation = after('confirm', 'task') && after('confirm', 'fix') && (!needsPass || (pass && after('confirm', 'pass')));
      expect(both(context(play(steps, subject).gates, { ...play(steps, subject), subject, hasCases }))).toEqual([pass, confirmation]);
    });
  });

  it('should need a pass before a confirmation with no tree, only when the regression gate applies', () => {
    const subject = 'unavailable#1';
    const gates = gatesWith(undefined, cycleWith(confirmAt(subject, 3)));
    expect(both(context(gates, { subject }))).toEqual([false, false]);
    expect(both(context(gates, { subject, hasCases: false }))).toEqual([false, true]);
    expect(both(context(gatesWith(undefined, cycleWith(confirmAt(`${A}#1`, 3)))))).toEqual([false, true]);
  });

  it('should reject every record with no tree when the tree is available again', () => {
    const gates = gatesWith(passAt('unavailable#1', 2), cycleWith(confirmAt('unavailable#1', 3)));
    expect(both(context(gates, { subject: 'unavailable#1' }))).toEqual([true, true]);
    expect(both(context(gates))).toEqual([false, false]);
  });

  it.each<[string, readonly string[] | undefined]>([['no command', undefined], ['another command', ['npm', 'test']], ['a longer command', [...COMMAND, '--ci']]])('should reject a pass, and not a confirmation, with %s', (_name, command) => {
    expect(both(context(gatesWith(passAt(`${A}#1`, 2), cycleWith(confirmAt(`${A}#1`, 3))), { command }))).toEqual([false, true]);
  });

  it('should count each kind of fix run of each cycle, and use the confirmation of the current cycle', () => {
    const run = { order: 9, identity: A, argv_sha256: C1 };
    const abandoned = (fixes: ReviewCycleRecord['fixes']) => cycleWith({ abandoned: true, fixes, ...confirmAt(`${A}#1`, 20) });
    for (const kind of ['red', 'green', 'check'] as const) {
      const gates = gatesWith(passAt(`${A}#1`, 9), abandoned({ F1: { [kind]: run } }), { ...cycleWith(confirmAt(`${A}#1`, 10)), cycle: 2 });
      expect(both(context(gates))).toEqual([false, true]);
    }
    expect(isGateRecordValid('confirmation', context(gatesWith(undefined, abandoned({}), { ...newCycle(2) })))).toBe(false);
  });

  /** Looks at each tree and command in turn, as status does, with a restart after each look. */
  function subjectAfter(first: SavedObservation, ...looks: Array<[TreeBinding, string]>): string {
    let observed = first;
    let subject = '';
    for (const [tree, command] of looks) {
      const next = observationOf(observed, tree, command);
      observed = (parseReviewGates(JSON.parse(JSON.stringify({ ...initialReviewGates(), observed: next.observed }))).observed) as SavedObservation;
      subject = next.subject;
    }
    return subject;
  }

  it.each<[string, TreeBinding, Array<[TreeBinding, string]>, [boolean, boolean]]>([
    ['nothing', bound(A), [[bound(A), C1]], [true, true]],
    ['an edit, a status call, an undo, and a restart', bound(A), [[bound(B), C1], [bound(A), C1]], [false, false]],
    ['a command that is changed and restored', bound(A), [[bound(A), C2], [bound(A), C1]], [false, false]],
    ['a command that is changed and restored with no git repository', lost, [[lost, C2], [lost, C1]], [false, false]],
    ['a git failure that ends', bound(A), [[lost, C1], [bound(A), C1]], [true, true]],
  ])('should give the right result after %s', (_name, tree, looks, expected) => {
    const start = observationOf(undefined, tree, C1);
    const gates = gatesWith(passAt(start.subject, 2), cycleWith(confirmAt(start.subject, 3)));
    expect(both(context(gates, { subject: start.subject }))).toEqual([true, true]);
    expect(both(context(gates, { subject: subjectAfter(start.observed, ...looks) }))).toEqual(expected);
  });
});
