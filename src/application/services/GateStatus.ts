import type { PhaseRecord } from '../../domain/types.js';
import { acceptanceCriterionIds, criterionRanges } from './AcceptanceCriteria.js';
import { cycleGuide, guide, type GuideKey } from './GuideCatalog.js';
import { newCycle, openFindings, requiredFixes, ROUND_LIMIT, settle } from './ReviewCycle.js';
import { currentCycle, type ReviewCycleRecord, type ReviewGates } from './ReviewGateState.js';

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
}

export type GatesStatus = Readonly<Record<SpecPhase, CycleStatus>> & {
  readonly gateRevision: number;
  /** The complete regression command; absent when the project has no valid one. */
  readonly regressionCommand?: readonly string[];
};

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

/** The next actions that only a review cycle has. */
export type ReviewNextAction = { readonly kind: 'review-round' | 'review-choice' | 'review-decision'; readonly phase: SpecPhase };

/** The shape of the next action of the engine that this module needs. */
interface BaseAction { readonly kind: string; readonly phase?: SpecPhase }

/** The current cycle as it reads for the current revision; T18 for a spec phase is derived and never stored by a submission. */
function specCycle(gates: ReviewGates, phase: SpecPhase, { revision, artifactSha256 }: PhaseRecord): ReviewCycleRecord {
  return settle(currentCycle(gates, phase) ?? newCycle(1), { type: phase, subject: `${revision}:${artifactSha256}` });
}

const describeCycle = (cycle: ReviewCycleRecord): CycleStatus => ({
  cycle: cycle.cycle, round: cycle.rounds, limit: ROUND_LIMIT, state: cycle.state, roundOpen: cycle.round_open,
  openFindings: openFindings(cycle).length, requiredFixes: requiredFixes(cycle).length,
});

export function gatesStatus(gates: ReviewGates, approvals: Readonly<Record<SpecPhase, PhaseRecord>>, regressionCommand?: readonly string[]): GatesStatus {
  const status = (phase: SpecPhase): CycleStatus => describeCycle(specCycle(gates, phase, approvals[phase]));
  return { requirements: status('requirements'), design: status('design'), tasks: status('tasks'), gateRevision: gates.revision, ...(regressionCommand ? { regressionCommand } : {}) };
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

/** The guide for the next action of status. */
export function statusGuide(action: BaseAction, gates: ReviewGates, approvals: Readonly<Record<SpecPhase, PhaseRecord>>): string {
  const key = ACTION_GUIDES[action.kind];
  if (key) return guide(key);
  if (action.kind === 'submit-phase' || action.phase === undefined) return guide(action.phase === 'tasks' ? 'tasks' : 'round');
  const cycle = specCycle(gates, action.phase, approvals[action.phase]);
  return cycleGuide(action.phase, cycle.state, cycle.round_open);
}
