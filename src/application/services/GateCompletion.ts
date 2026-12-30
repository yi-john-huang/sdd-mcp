import path from 'node:path';
import type { FileSystemPort } from '../../domain/ports.js';
import type { TreeBinding } from '../../domain/types.js';
import { withFilesystemLock, type FilesystemLockLease } from '../../utils/withFilesystemLock.js';
import { parseAcceptanceMap } from './AcceptanceMap.js';
import { lookAtTree, observationOf, type ChangeObservation, type ChangeSource } from './ChangeIdentity.js';
import { regressionCommandSha256 } from './EvidenceSettings.js';
import { cycleGuide, guide } from './GuideCatalog.js';
import { isGateRecordValid, type GateContext } from './GateValidity.js';
import { hasPendingFollowUp, settle } from './ReviewCycle.js';
import { ReviewEventStore, type PreparedEvent } from './ReviewEventStore.js';
import { currentCycle, mutateGates, type ReviewGates } from './ReviewGateState.js';
import { SpecPathResolver } from './SpecPathResolver.js';
import type { GatedFeature } from './WorkflowEngineService.js';
import { GovernanceError } from './WorkflowErrors.js';

/**
 * The completion of a gated feature. One function decides it: every task is complete, every mapped test file exists,
 * and the regression gate and the code review gate are satisfied for the same current subject key. Each gate write
 * after the last task goes through `applyGateChange`, so an observed change and the completion are never missed.
 */

/** In the folder that the content of a feature leaves out, so a held lock is not a change of the project. */
const COMMAND_LOCK = '.spec/specs/.sdd-config.lock';
/** The holder can look at the tree of a large project. */
const COMMAND_LOCK_TIMEOUT_MS = 15_000;

/** The regression command belongs to the project, and two features hold different feature locks. The order is: feature lock, then this lock. */
export const withCommandLock = <T>(projectRoot: string, action: (lease: FilesystemLockLease) => Promise<T>): Promise<T> =>
  withFilesystemLock(path.join(projectRoot, COMMAND_LOCK), action, { timeoutMs: COMMAND_LOCK_TIMEOUT_MS });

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

/** A consensus alone does not satisfy the gate while the human must decide about a follow-up. */
const FOLLOW_UPS_OPEN = 'a follow-up of the code review is not accepted';
export const isFollowUpCondition = ({ reason }: GateCondition): boolean => reason === FOLLOW_UPS_OPEN;

/** The test files of the map, each one time. */
export const mappedTestFiles = (tasks: string): string[] => [...new Set(parseAcceptanceMap(tasks).cases.flatMap(({ testFile }) => testFile ?? []))];

/** A file that is a link to a place outside the project counts as missing, because its content is not in the change. */
export async function missingTestFiles(fileSystem: FileSystemPort, projectRoot: string, testFiles: readonly string[]): Promise<string[]> {
  const resolver = new SpecPathResolver(fileSystem);
  const isProjectFile = async (file: string): Promise<boolean> => {
    await resolver.assertContained(projectRoot, file);
    return (await fileSystem.stat(file)).isFile();
  };
  const found = await Promise.all(testFiles.map((file) => isProjectFile(path.join(projectRoot, file)).catch(() => false)));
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
  const review = satisfiedReview(context);
  if (review === 'consensus' && hasPendingFollowUp(gates.cycles.code ?? [])) conditions.push({ gate: 'code-review', reason: FOLLOW_UPS_OPEN });
  if (!review) conditions.push({ gate: 'code-review', reason: 'no code review consensus or human confirmation is valid for the current content' });
  return conditions;
}

/** The guide for the first open condition of a feature with every task complete. */
export function gateGuide(gates: ReviewGates, view: GateView): string {
  const [first] = gates.completed ? [] : openConditions(gates, view, observeView(gates, view).subject);
  if (!first) return guide('finish');
  if (first.gate === 'regression') return guide('regression');
  if (isFollowUpCondition(first)) return guide('follow-ups');
  const cycle = currentCycle(gates, 'code');
  return cycleGuide('code', cycle?.state ?? 'not-started', cycle?.round_open ?? false);
}

/** T18 for the code cycle: an observed change ends a consensus. */
function settleCode(draft: ReviewGates, subject: string): void {
  const cycles = draft.cycles.code;
  const current = cycles?.at(-1);
  if (cycles && current) cycles[cycles.length - 1] = settle(current, { type: 'code', subject });
}

/** One look at the content and the command. */
export type GateLook = Pick<GateView, 'tree' | 'commandSha256'>;

export interface GateChangeOptions {
  /** What a run saw before its command. The observations count in their order, so an undo by the command is a change. */
  readonly before?: GateLook;
  /** The look directly before the write, when a result was built on an earlier one. The completion uses this look. */
  readonly recheck?: GateView;
  /** Status only saves the observation: it completes nothing and does not count as an action. */
  readonly observationOnly?: boolean;
}

/**
 * The next gates after one accepted call: each observation in its order with T18, the change itself, and the
 * completion record when no condition is open. The caller writes the result in one step.
 */
export function applyGateChange(gates: ReviewGates, view: GateView, change: (draft: ReviewGates, order: number, subject: string) => void, { observationOnly = false, before, recheck }: GateChangeOptions = {}): ReviewGates {
  const last = recheck ?? view;
  return mutateGates(gates, (draft, order) => {
    const observe = ({ tree, commandSha256 }: GateLook, onSubject?: (subject: string) => void): string => {
      const { observed, subject } = observationOf(draft.observed, tree, commandSha256);
      onSubject?.(subject);
      draft.observed = observed;
      settleCode(draft, subject);
      return subject;
    };
    // An unavailable tree proves no change, but the command still counts. Without a saved observation, no older record exists.
    if (before && (draft.observed || before.tree.status === 'bound')) observe(before);
    observe(view, (subject) => change(draft, order, subject));
    const subject = observe(last);
    if (observationOnly || openConditions(draft, last, subject).length > 0) return;
    draft.completed = {
      identity: last.tree.status === 'bound' ? last.tree.sha256 : 'unavailable', regression: last.hasCases ? 'passed' : 'not-applicable',
      code_review: satisfiedReview(contextOf(draft, last, subject)) as 'consensus' | 'human', at: new Date().toISOString(),
    };
  }, { observationOnly });
}

/** Rejects a gate call while a stored record of the current code cycle is missing or changed. */
export async function assertCodeRecords(gates: ReviewGates, fileSystem: FileSystemPort, featureRoot: string): Promise<void> {
  const cycle = currentCycle(gates, 'code');
  if (cycle) await new ReviewEventStore(fileSystem, featureRoot).check(cycle);
}

export interface GateStep {
  readonly feature: GatedFeature;
  readonly fileSystem: FileSystemPort;
  readonly source: ChangeSource;
  /** What the call saw; its change is bound to this view. */
  readonly view: GateView;
  readonly before?: GateLook;
  readonly change: (draft: ReviewGates, order: number, subject: string) => void;
  /** The event files of the call. */
  readonly events?: readonly PreparedEvent[];
  /** Rejects the result directly before the write. */
  readonly accept?: (gates: ReviewGates, view: GateView) => void;
}

/**
 * Writes one accepted call. The completion is final, so a call that would complete the feature looks again at the
 * tree, the command, the mapped test files, and the review records after its event files are written. It does this
 * under the lock of the command. With a difference, the call still counts, but the feature stays open.
 */
export async function commitGateStep({ feature, fileSystem, source, view, before, change, events = [], accept }: GateStep): Promise<{ readonly gates: ReviewGates; readonly view: GateView }> {
  const commit = async (gates: ReviewGates, last: GateView): Promise<{ gates: ReviewGates; view: GateView }> => {
    accept?.(gates, last);
    await feature.commitGates(gates);
    return { gates, view: last };
  };
  const planned = applyGateChange(feature.gates, view, change, { ...(before ? { before } : {}) });
  const store = new ReviewEventStore(fileSystem, feature.featureRoot);
  if (!planned.completed) return store.commit(events, () => commit(planned, view));
  return store.commit(events, () => withCommandLock(feature.projectRoot, async () => {
    const recheck = await gateView(feature, fileSystem, await lookAtTree(source));
    const gates = applyGateChange(feature.gates, view, change, { ...(before ? { before } : {}), recheck });
    await assertCodeRecords(gates, fileSystem, feature.featureRoot);
    return commit(gates, recheck);
  }));
}
