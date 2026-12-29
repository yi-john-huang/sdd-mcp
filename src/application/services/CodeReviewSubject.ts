import type { FileSystemPort, GitPort } from '../../domain/ports.js';
import { featureChanges, lookAtTree, type ChangeSource } from './ChangeIdentity.js';
import { gateView, observeView, openConditions, type GateView } from './GateCompletion.js';
import type { ReviewGates } from './ReviewGateState.js';
import type { Comparison } from './ReviewHandoff.js';
import { parseTreeBinding } from './TreeBindingCodec.js';
import { compareTree, type BoundTree } from './WorkingTreeFingerprint.js';
import type { GatedFeature } from './WorkflowEngineService.js';
import { GovernanceError } from './WorkflowErrors.js';

/** The subject of a code review: the complete change of the feature since its implementation started. */

export interface CodeSubject {
  readonly source: ChangeSource;
  readonly view: GateView;
  /** The current subject key, `<change identity>#<epoch>`. */
  readonly subject: string;
  /** The current change identity, or `unavailable`. */
  readonly content: string;
  /** Why a human cannot confirm the current content yet, or undefined. */
  readonly confirmProblem?: string;
}

/** What a human names when the change has no identity. */
export const NO_IDENTITY = 'identity unavailable';
export const changeIdentityOf = ({ content }: CodeSubject): string => (content === 'unavailable' ? NO_IDENTITY : content);

export async function codeSubject(source: ChangeSource, fileSystem: FileSystemPort, feature: GatedFeature): Promise<CodeSubject> {
  return subjectOf(source, feature.gates, await gateView(feature, fileSystem, await lookAtTree(source)));
}

export function subjectOf(source: ChangeSource, gates: ReviewGates, view: GateView): CodeSubject {
  const { subject } = observeView(gates, view);
  // Without a tree, only a pass that is older than the confirmation shows that the confirmed content passed.
  const needsPass = view.tree.status === 'unavailable' && openConditions(gates, view, subject).some(({ gate }) => gate === 'regression');
  return {
    source, view, subject, content: view.tree.status === 'bound' ? view.tree.sha256 : 'unavailable',
    ...(needsPass ? { confirmProblem: 'the change has no identity, so the regression gate must pass before the confirmation' } : {}),
  };
}

/** The start conditions of a round: a tree, a satisfied regression gate for it, and the complete list of changed files. */
export async function codeRoundStart({ source, view, subject }: CodeSubject, gates: ReviewGates): Promise<{ readonly tree: BoundTree; readonly paths: readonly string[] }> {
  if (view.tree.status === 'unavailable') {
    throw new GovernanceError('ChangeIdentityUnavailable', `The change of the feature has no identity (${view.tree.reason}). Continue with a human review.`, { reason: view.tree.reason });
  }
  const conditions = openConditions(gates, view, subject).filter(({ gate }) => gate === 'regression');
  if (conditions.length > 0) {
    throw new GovernanceError('RegressionGateRequired', `A code review round needs the regression gate first: ${conditions.map(({ reason }) => reason).join('; ')}. Run the regression action of sdd-gate.`, { conditions });
  }
  const changes = await featureChanges(source, gates);
  if (changes.tree.sha256 !== view.tree.sha256) throw new GovernanceError('ReviewRoundConflict', 'A file changed during the call. Retry when the working tree is stable.');
  return changes;
}

/** What changed since the tree that an earlier round stored. Without a complete comparison, no change is proven. */
export async function changedSinceRound({ source: { git, projectRoot, deadlineMs }, content }: CodeSubject, storedTree: unknown): Promise<Comparison> {
  if (storedTree === undefined) return { status: 'unavailable' };
  const { tree, changed } = await compareTree(git as GitPort, projectRoot, parseTreeBinding(storedTree, 'review round tree'), deadlineMs, { strict: true });
  const same = tree.status === 'bound' && tree.sha256 === content;
  return same && changed.status === 'ok' ? { status: 'available', parts: changed.paths } : { status: 'unavailable' };
}

/** A path is text of the repository. A handoff shows only a plain one; the list file has every path as git reports it. */
export const pathLabels = (paths: readonly string[]): string[] =>
  paths.map((file) => (/^[\p{L}\p{N}_@+=~.()[\]/ -]{1,500}$/u.test(file) ? file : 'a path that only the list shows'));
