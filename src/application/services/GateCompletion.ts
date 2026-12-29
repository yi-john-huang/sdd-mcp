import path from 'node:path';
import type { FileSystemPort } from '../../domain/ports.js';
import type { TreeBinding } from '../../domain/types.js';
import { parseAcceptanceMap } from './AcceptanceMap.js';
import { observationOf, type ChangeObservation } from './ChangeIdentity.js';
import { regressionCommandSha256 } from './EvidenceSettings.js';
import { cycleGuide, guide } from './GuideCatalog.js';
import { isGateRecordValid, type GateContext } from './GateValidity.js';
import { settle } from './ReviewCycle.js';
import { currentCycle, mutateGates, type ReviewGates } from './ReviewGateState.js';
import type { GatedFeature } from './WorkflowEngineService.js';
import { GovernanceError } from './WorkflowErrors.js';

/**
 * The completion of a gated feature. One function decides it: every task is complete, every mapped test file exists,
 * and the regression gate and the code review gate are satisfied for the same current subject key. Each gate write
 * after the last task goes through `applyGateChange`, so an observed change and the completion are never missed.
 */

/** What the gates are compared with at one moment. */
export interface GateView {
  readonly tree: TreeBinding;
  readonly commandSha256: string;
  readonly command: readonly string[] | undefined;
  readonly hasCases: boolean;
  /** Each mapped test file that does not exist now. */
  readonly missing: readonly string[];
  readonly implementationRevision: number;
}

export interface GateCondition {
  readonly gate: 'regression' | 'code-review';
  readonly reason: string;
  readonly missing?: readonly string[];
}

/** The test files of the map, each one time. */
export const mappedTestFiles = (tasks: string): string[] => [...new Set(parseAcceptanceMap(tasks).cases.flatMap(({ testFile }) => testFile ?? []))];

export async function missingTestFiles(fileSystem: FileSystemPort, projectRoot: string, testFiles: readonly string[]): Promise<string[]> {
  const found = await Promise.all(testFiles.map((file) => fileSystem.stat(path.join(projectRoot, file)).then((stats) => stats.isFile(), () => false)));
  return testFiles.filter((_, index) => !found[index]);
}

/** The gates apply after the last task and until the completion. */
export function assertGatePhase({ gates, implementation }: GatedFeature): { readonly revision: number } {
  if (gates.completed) throw new GovernanceError('FeatureCompleted', 'The feature is complete, and its gate results are final. Start a new feature for a later change.');
  if (!implementation?.complete) throw new GovernanceError('TaskDependencyIncomplete', 'The gates need every task complete. Complete the tasks that status names first.');
  return implementation;
}

/** Reads the command and the test files inside the feature lock, directly before the write that uses them. */
export async function gateView(feature: GatedFeature, fileSystem: FileSystemPort, tree: TreeBinding): Promise<GateView> {
  const testFiles = mappedTestFiles(await feature.readArtifact('tasks'));
  const settings = await feature.evidenceSettings();
  return {
    tree, commandSha256: regressionCommandSha256(settings), command: settings.regressionCommand, hasCases: testFiles.length > 0,
    missing: await missingTestFiles(fileSystem, feature.projectRoot, testFiles), implementationRevision: feature.implementation?.revision ?? 0,
  };
}

export const observeView = (gates: ReviewGates, { tree, commandSha256 }: GateView): ChangeObservation => observationOf(gates.observed, tree, commandSha256);

/** The kind of code review that satisfies the gate, or undefined. The cycle must already be settled for the subject. */
export function satisfiedReview(context: GateContext): 'consensus' | 'human' | undefined {
  const cycle = currentCycle(context.gates, 'code');
  if (cycle?.state === 'consensus') return !context.subject.startsWith('unavailable#') && cycle.subject === context.subject ? 'consensus' : undefined;
  return cycle?.state === 'human-decided' && isGateRecordValid('confirmation', context) ? 'human' : undefined;
}

const contextOf = (gates: ReviewGates, view: GateView, subject: string): GateContext =>
  ({ gates, subject, implementationRevision: view.implementationRevision, command: view.command, hasCases: view.hasCases });

/** Every condition that still stops the completion; none means that the feature is complete. */
export function openConditions(gates: ReviewGates, view: GateView, subject: string): GateCondition[] {
  const context = contextOf(gates, view, subject);
  const conditions: GateCondition[] = [];
  if (view.missing.length > 0) conditions.push({ gate: 'regression', reason: 'a mapped test file is missing', missing: view.missing });
  if (view.hasCases && !isGateRecordValid('regression', context)) conditions.push({ gate: 'regression', reason: 'no regression pass is valid for the current content' });
  if (!satisfiedReview(context)) conditions.push({ gate: 'code-review', reason: 'no code review consensus or human confirmation is valid for the current content' });
  return conditions;
}

/** The guide for the first open condition of a feature with every task complete. */
export function gateGuide(gates: ReviewGates, view: GateView): string {
  const [first] = gates.completed ? [] : openConditions(gates, view, observeView(gates, view).subject);
  if (!first) return guide('finish');
  if (first.gate === 'regression') return guide('regression');
  const cycle = currentCycle(gates, 'code');
  return cycleGuide('code', cycle?.state ?? 'not-started', cycle?.round_open ?? false);
}

/** T18 for the code cycle: an observed change ends a consensus. */
function settleCode(draft: ReviewGates, subject: string): void {
  const cycles = draft.cycles.code;
  const current = cycles?.at(-1);
  if (cycles && current) cycles[cycles.length - 1] = settle(current, { type: 'code', subject });
}

export interface GateChangeOptions {
  /** Status only saves the observation: it completes nothing and does not count as an action. */
  readonly observationOnly?: boolean;
}

/**
 * The next gates after one accepted call: the change itself, the observation of now, T18, and the completion record
 * when no condition is open. The caller writes the result in one step.
 */
export function applyGateChange(gates: ReviewGates, view: GateView, change: (draft: ReviewGates, order: number, subject: string) => void, { observationOnly = false }: GateChangeOptions = {}): ReviewGates {
  const { observed, subject } = observeView(gates, view);
  return mutateGates(gates, (draft, order) => {
    change(draft, order, subject);
    draft.observed = observed;
    settleCode(draft, subject);
    if (observationOnly || openConditions(draft, view, subject).length > 0) return;
    draft.completed = {
      identity: view.tree.status === 'bound' ? view.tree.sha256 : 'unavailable', regression: view.hasCases ? 'passed' : 'not-applicable',
      code_review: satisfiedReview(contextOf(draft, view, subject)) as 'consensus' | 'human', at: new Date().toISOString(),
    };
  }, { observationOnly });
}
