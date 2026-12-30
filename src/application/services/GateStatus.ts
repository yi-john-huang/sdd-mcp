import type { PhaseRecord, TreeBinding, TreeUnavailableReason } from '../../domain/types.js';
import { acceptanceCriterionIds, criterionRanges } from './AcceptanceCriteria.js';
import { isFollowUpCondition, observeView, openConditions, type GateView } from './GateCompletion.js';
import { cycleGuide, guide, type GuideKey } from './GuideCatalog.js';
import { fallbackState, isRules2, newCycle, openFindings, owingReviewers, replacements, requiredFixes, ROUND_LIMIT, settle, waitingReviewers, type FallbackState, type Replacement } from './ReviewCycle.js';
import { currentCycle, type ReviewCycleRecord, type ReviewGates } from './ReviewGateState.js';
import { taskE2EStatus, type TaskE2EStatus } from './TaskE2ECheck.js';

/** What status shows for the review cycles and gates of a gated feature. It reads the stored state and writes nothing. */

export const SPEC_PHASES = ['requirements', 'design', 'tasks'] as const;
export type SpecPhase = (typeof SPEC_PHASES)[number];

export interface CycleStatus {
  readonly cycle: number;
  readonly round: number;
  readonly limit: number;
  readonly state: ReviewCycleRecord['state'];
  readonly roundOpen: boolean;
  readonly openFindings: number;
  readonly requiredFixes: number;
  /** Rules 2, while a round is open: the deadline of each run that still owes its verdict. */
  readonly deadlines?: Readonly<Record<string, string>>;
  readonly owing?: readonly string[];
  /** Rules 2: the reviewers for which the human must make a choice, and why the fallback cannot replace each one. */
  readonly waiting?: ReturnType<typeof waitingReviewers>;
  readonly fallback?: FallbackState;
  readonly replacements?: readonly Replacement[];
  /** The follow-ups of all cycles of the review type, when one of them has the rules 2. */
  readonly followUps?: number;
  readonly acceptedFollowUps?: number;
}

export type GatesStatus = Readonly<Record<SpecPhase, CycleStatus>> & {
  readonly gateRevision: number;
  /** The complete regression command; absent when the project has no valid one. */
  readonly regressionCommand?: readonly string[];
  /** The e2e runs of the owner tasks and the deferred cases, for a feature with this check. */
  readonly taskE2e?: TaskE2EStatus;
} & Partial<GateProgress>;

/** The two texts that the tasks Skill and the implementation need in full. They are never cut. */
export interface GateDetails {
  /** Every acceptance criterion in the range form, for example `FR-1.1-10, FR-2.1-6`. */
  readonly criteria: string;
  /** The argv as a JSON array. */
  readonly regressionCommand: string;
}

export const gateDetails = (requirements: string, command: readonly string[] | undefined): GateDetails => ({
  criteria: criterionRanges(acceptanceCriterionIds(requirements)),
  regressionCommand: command ? JSON.stringify(command) : 'not configured',
});

/** A runtime of version 7.1.0 stores the completed phase with the last task and knows no gates. */
export const COMPLETED_BY_OLDER_RUNTIME = 'completed without gates by an older runtime';

/** After this many failed runs in sequence, the regression command runs again only after a human answer. */
export const MAX_FAILED_RUNS = 3;

/** What stops the gates until a human answers. */
export function gateBlockers(gates: ReviewGates): string[] {
  if (gates.completed || (gates.regression?.failed_runs ?? 0) < MAX_FAILED_RUNS) return [];
  return [`the regression command failed ${MAX_FAILED_RUNS} times in sequence; a human decides whether it runs again`];
}

export type RegressionState = 'not-applicable' | 'pending' | 'passed' | 'failed' | 'stale' | 'blocked';

/** The code review and the regression gate as they stand for the current content. */
export interface GateProgress {
  /** `stale` means that a consensus or a confirmation exists but does not count for the current content. */
  readonly code: CycleStatus & { readonly gate: 'open' | 'satisfied' | 'stale' };
  readonly regression: RegressionState;
  readonly missingTestFiles?: readonly string[];
  /** Why the current content has no identity, for example because there is no git repository. */
  readonly identityUnavailable?: TreeUnavailableReason;
  /** The final record; no gate is computed after it exists. */
  readonly completed?: ReviewGates['completed'];
}

/** The next actions of a feature with every task complete and no completion record. */
export type GateNextAction = { readonly kind: 'regression-gate' | 'finish-gates' | 'review-follow-ups' } | { readonly kind: 'code-review'; readonly round: number };

const codeCycle = (gates: ReviewGates): ReviewCycleRecord => currentCycle(gates, 'code') ?? newCycle(1);

function regressionState(gates: ReviewGates, hasCases: boolean, passes: boolean): RegressionState {
  const { pass, failed_runs: failed = 0 } = gates.regression ?? {};
  if (!hasCases) return 'not-applicable';
  if (failed >= MAX_FAILED_RUNS) return 'blocked';
  if (failed > 0) return 'failed';
  if (!pass) return 'pending';
  return passes ? 'passed' : 'stale';
}

/** Both gates for the content of `view`, with the rules of the completion. A review with a damaged record satisfies no gate. */
export function gateProgress(gates: ReviewGates, view: GateView, damaged = false): GateProgress {
  const cycle = codeCycle(gates);
  const conditions = openConditions(gates, view, observeView(gates, view).subject);
  const open = conditions.map(({ gate }) => gate);
  const settled = (cycle.state === 'consensus' && !conditions.some(isFollowUpCondition)) || cycle.confirmation !== undefined;
  const unsatisfied = settled ? 'stale' : 'open';
  return {
    code: { ...describeCycle(cycle, gates.cycles.code), gate: damaged || open.includes('code-review') ? unsatisfied : 'satisfied' },
    regression: regressionState(gates, view.hasCases, !open.includes('regression')),
    ...(view.missing.length > 0 ? { missingTestFiles: view.missing } : {}),
    ...(view.tree.status === 'unavailable' ? { identityUnavailable: view.tree.reason } : {}),
  };
}

/** The gates before the last task, or after the completion: nothing is computed. */
export function storedGateProgress(gates: ReviewGates, hasCases: boolean): GateProgress {
  const { completed } = gates;
  const code = { ...describeCycle(codeCycle(gates), gates.cycles.code), gate: completed ? 'satisfied' as const : 'open' as const };
  if (completed) return { code, regression: completed.regression, completed };
  return { code, regression: regressionState(gates, hasCases, false) };
}

export function gateNextAction(gates: ReviewGates, view: GateView, damaged = false): GateNextAction {
  const [first] = openConditions(gates, view, observeView(gates, view).subject);
  if (!first && !damaged) return { kind: 'finish-gates' };
  // The regression gate refuses to run while a record is damaged.
  if (first?.gate === 'regression' && !damaged) return { kind: 'regression-gate' };
  if (first && isFollowUpCondition(first) && !damaged) return { kind: 'review-follow-ups' };
  const { state, rounds, round_open: roundOpen } = codeCycle(gates);
  const opensNext = (state === 'not-started' || state === 'in-review') && !roundOpen;
  return { kind: 'code-review', round: opensNext ? rounds + 1 : rounds };
}

/** The content that the last saved observation saw, for a view that makes no tree observation. */
export function savedTree({ observed }: ReviewGates): TreeBinding {
  if (!observed || observed.identity === 'unavailable') return { status: 'unavailable', reason: 'git-unavailable' };
  return { status: 'bound', sha256: observed.identity, head: null, prefix: '' };
}

/** The next actions that only a review cycle has. */
export type ReviewNextAction = { readonly kind: 'review-round' | 'review-choice' | 'review-decision'; readonly phase: SpecPhase };

/** The shape of the next action of the engine that this module needs. */
interface BaseAction { readonly kind: string; readonly phase?: SpecPhase }

/** The current cycle as it reads for the current revision; T18 for a spec phase is derived and never stored by a submission. */
function specCycle(gates: ReviewGates, phase: SpecPhase, { revision, artifactSha256 }: PhaseRecord): ReviewCycleRecord {
  return settle(currentCycle(gates, phase) ?? newCycle(1), { type: phase, subject: `${revision}:${artifactSha256}` });
}

const describeCycle = (cycle: ReviewCycleRecord, all: readonly ReviewCycleRecord[] = []): CycleStatus => ({
  cycle: cycle.cycle, round: cycle.rounds, limit: ROUND_LIMIT, state: cycle.state, roundOpen: cycle.round_open,
  openFindings: openFindings(cycle).length, requiredFixes: requiredFixes(cycle).length, ...(isRules2(cycle) && cycle.rounds > 0 ? describeRound(cycle) : {}), ...(all.some(isRules2) ? countFollowUps(all) : {}),
});

/** A finding with a reason was a follow-up, also after a reviewer or the human changed its state. */
function countFollowUps(cycles: readonly ReviewCycleRecord[]): Pick<CycleStatus, 'followUps' | 'acceptedFollowUps'> {
  const followUps = cycles.flatMap(({ findings }) => Object.values(findings)).filter(({ reason }) => reason !== undefined);
  return { followUps: followUps.length, acceptedFollowUps: followUps.filter(({ state }) => state === 'accepted').length };
}

/** What only a cycle with a fallback, deadlines, and parts of a round has. */
function describeRound(cycle: ReviewCycleRecord): Partial<CycleStatus> {
  const owing = owingReviewers(cycle);
  const fallback = fallbackState(cycle);
  return {
    ...(cycle.round_open ? { deadlines: Object.fromEntries(owing.map((name) => [name, cycle.runs?.[name]?.deadline as string])), owing } : {}),
    ...(cycle.round_open || cycle.unavailable ? { waiting: waitingReviewers(cycle) } : {}), ...(fallback ? { fallback } : {}), replacements: replacements(cycle),
  };
}

export function gatesStatus(gates: ReviewGates, approvals: Readonly<Record<SpecPhase, PhaseRecord>>, regressionCommand?: readonly string[]): GatesStatus {
  const status = (phase: SpecPhase): CycleStatus => describeCycle(specCycle(gates, phase, approvals[phase]), gates.cycles[phase]);
  return { requirements: status('requirements'), design: status('design'), tasks: status('tasks'), gateRevision: gates.revision, ...(regressionCommand ? { regressionCommand } : {}), ...(gates.task_e2e ? { taskE2e: taskE2EStatus(gates.task_e2e) } : {}) };
}

/** A fix that the human required needs a revision after the decision, before the approval question. */
function needsRevision(cycle: ReviewCycleRecord, revision: number): boolean {
  return requiredFixes(cycle).some((id) => Number(cycle.findings[id]?.base) >= revision);
}

/**
 * The next action of a phase that waits for its approval. A phase with no cycle keeps the approval question,
 * because the review loop can be off; the guide tells the Skill how to start a round when it is on.
 */
export function reviewNextAction<T extends BaseAction>(action: T, gates: ReviewGates, approvals: Readonly<Record<SpecPhase, PhaseRecord>>): T | ReviewNextAction | { readonly kind: 'revise-phase'; readonly phase: SpecPhase } {
  const { kind, phase } = action;
  if (phase === undefined || (kind !== 'request-approval' && kind !== 'review-test-cases')) return action;
  const cycle = specCycle(gates, phase, approvals[phase]);
  switch (cycle.state) {
    case 'in-review': return { kind: 'review-round', phase };
    case 'awaiting-choice': return { kind: 'review-choice', phase };
    case 'escalated': return { kind: 'review-decision', phase };
    case 'human-decided': return needsRevision(cycle, approvals[phase].revision) ? { kind: 'revise-phase', phase } : action;
    default: return action;
  }
}

const ACTION_GUIDES: Readonly<Record<string, GuideKey>> = {
  'revise-phase': 'revise', blocked: 'revise', 'start-implementation': 'implement', 'continue-task': 'implement', 'select-task': 'implement', complete: 'finish',
};

/** The guide in the result of a submission: the same next step as in the status after it. */
export function submissionGuide(phase: SpecPhase, result: 'passed' | 'failed', gates: ReviewGates, approvals: Readonly<Record<SpecPhase, PhaseRecord>>): string {
  if (result === 'failed') return guide('revise');
  return statusGuide(reviewNextAction({ kind: 'request-approval', phase }, gates, approvals), gates, approvals);
}

/** The guide for the next action of status. */
export function statusGuide(action: BaseAction, gates: ReviewGates, approvals: Readonly<Record<SpecPhase, PhaseRecord>>): string {
  const key = ACTION_GUIDES[action.kind];
  if (key) return guide(key);
  if (action.kind === 'submit-phase' || action.phase === undefined) return guide(action.phase === 'tasks' ? 'tasks' : 'round');
  const cycle = specCycle(gates, action.phase, approvals[action.phase]);
  return cycleGuide(action.phase, cycle.state, cycle.round_open);
}
