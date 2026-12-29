import type { GitPort } from '../../domain/ports.js';
import type { TreeBinding } from '../../domain/types.js';
import { regressionCommandSha256, type EvidenceSettings } from './EvidenceSettings.js';
import { MAX_EVENT_BYTES } from './ReviewEventStore.js';
import type { ReviewGates } from './ReviewGateState.js';
import { parseTreeBinding } from './TreeBindingCodec.js';
import { compareTree, observeTree, type BoundTree } from './WorkingTreeFingerprint.js';
import { GovernanceError } from './WorkflowErrors.js';

/**
 * What a code review, a regression pass, and a confirmation are bound to. The subject key is
 * `<change identity>#<epoch>`: the identity is the hash of the working tree, and the epoch grows with each observed
 * change, so an edit and its later undo never give an old key again.
 */

const NO_TREE = 'unavailable';
const MAX_CHANGED_PATHS = 5_000;
/** Room for the fields around the path list in a `changes` event file. */
const EVENT_ENVELOPE_BYTES = 4_096;

export type SavedObservation = NonNullable<ReviewGates['observed']>;

export interface ChangeSource {
  readonly git: GitPort | undefined;
  readonly projectRoot: string;
  readonly deadlineMs: number;
}

export interface ChangeObservation {
  readonly tree: TreeBinding;
  /** The current subject key. */
  readonly subject: string;
  /** The observation as it reads after this look at the tree and the command. */
  readonly observed: SavedObservation;
  /** True when `observed` differs from the saved observation. */
  readonly changed: boolean;
}

/** An unavailable tree proves no change, so it keeps the saved identity; a changed command always counts. */
export function observationOf(saved: SavedObservation | undefined, tree: TreeBinding, commandSha256: string): ChangeObservation {
  const identity = tree.status === 'bound' ? tree.sha256 : saved?.identity ?? NO_TREE;
  const changed = saved === undefined || identity !== saved.identity || commandSha256 !== saved.command_sha256;
  const epoch = (saved?.epoch ?? 0) + (changed ? 1 : 0);
  const current = tree.status === 'bound' ? tree.sha256 : NO_TREE;
  return { tree, subject: `${current}#${epoch}`, observed: { identity, command_sha256: commandSha256, epoch }, changed };
}

/** The tree of a gated feature as it is now. */
export const lookAtTree = ({ git, projectRoot, deadlineMs }: ChangeSource): Promise<TreeBinding> => observeTree(git, projectRoot, deadlineMs, { strict: true });

/** Looks at the tree and the command now. It writes nothing. */
export async function observeChange(source: ChangeSource, gates: ReviewGates, settings: EvidenceSettings): Promise<ChangeObservation> {
  const tree = await lookAtTree(source);
  return observationOf(gates.observed, tree, regressionCommandSha256(settings));
}

/** The observation that a write must save, or undefined: before the last task and after the completion there is none. */
export function observationToSave(gates: ReviewGates, tasksComplete: boolean, { observed, changed }: ChangeObservation): SavedObservation | undefined {
  return tasksComplete && !gates.completed && changed ? observed : undefined;
}

/** Why the start of the implementation cannot be compared, or undefined. */
function startProblem(start: TreeBinding | undefined): string | undefined {
  if (!start) return 'the starting point was not stored';
  if (start.status === 'unavailable') return `the starting point has no tree (${start.reason})`;
  return start.dirtyTruncated || !start.dirty ? 'the list of uncommitted files at the start did not fit' : undefined;
}

/**
 * Every path that differs between the start of the implementation and now: the subject of a code review round.
 * The list is complete or the call fails, because a reviewer must not get a part of the change.
 */
export async function featureChanges({ git, projectRoot, deadlineMs }: ChangeSource, gates: ReviewGates): Promise<{ readonly tree: BoundTree; readonly paths: readonly string[] }> {
  const start = gates.feature_start === undefined ? undefined : parseTreeBinding(gates.feature_start, 'review_gates.feature_start');
  const { tree, changed } = await compareTree(git, projectRoot, start, deadlineMs, { strict: true });
  if (tree.status === 'unavailable') {
    throw new GovernanceError('ChangeIdentityUnavailable', `The change of the feature has no identity (${tree.reason}). Continue with a human review.`, { reason: tree.reason });
  }
  const startCommit = start?.status === 'bound' && start.head ? { startCommit: start.head } : {};
  const incomplete = (reason: string): GovernanceError =>
    new GovernanceError('ChangeCoverageUnavailable', `The list of changed files cannot be complete: ${reason}. Continue with a human review.`, { reason, ...startCommit });
  const problem = startProblem(start);
  if (problem) throw incomplete(problem);
  if (changed.status !== 'ok') throw incomplete('the starting point cannot be rebuilt');
  if (changed.paths.length > MAX_CHANGED_PATHS) throw incomplete(`more than ${MAX_CHANGED_PATHS} files changed`);
  if (Buffer.byteLength(JSON.stringify(changed.paths), 'utf8') > MAX_EVENT_BYTES - EVENT_ENVELOPE_BYTES) throw incomplete('the list is above 4 MiB');
  return { tree, paths: changed.paths };
}
