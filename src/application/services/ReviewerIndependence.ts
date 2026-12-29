import { REVIEWER_NAME_PATTERN } from './ReviewGateState.js';
import { GovernanceError } from './WorkflowErrors.js';

/**
 * Independence of a reviewer: its model is known and differs from the model of every author of the cycle.
 * The provider does not count, because the same model on another provider is still the same model.
 * The runtime cannot prove a stated model; it only compares what the session states.
 */

export const AUTHOR_SOURCES = ['session', 'orchestrator', 'configured', 'human'] as const;
export type AuthorSource = (typeof AUTHOR_SOURCES)[number];

export interface AuthorEntry { readonly model: string; readonly source: AuthorSource }
export interface NormalizedAuthor extends AuthorEntry { readonly normalized: string }

export interface ReviewerCandidate {
  readonly name: string;
  readonly provider?: string;
  /** Absent when the route names no model. Such a candidate is never independent. */
  readonly model?: string;
}
export type KnownReviewer = ReviewerCandidate & { readonly model: string };

export interface ExcludedReviewer {
  readonly name: string;
  readonly model?: string;
  readonly reason: 'not independent';
  readonly detail: string;
}

const EFFORT_SUFFIX = /:(?:none|minimal|low|medium|high|xhigh|max)$/i;

/** The text after the last `/`, without a trailing `:<effort>`, in lower case. */
export function normalizeModel(identifier: string): string {
  const trimmed = identifier.trim();
  return trimmed.slice(trimmed.lastIndexOf('/') + 1).replace(EFFORT_SUFFIX, '').toLowerCase();
}

/** The author models of one `open` call. Two sources that disagree both count. */
export function normalizeAuthors(authors: readonly AuthorEntry[]): NormalizedAuthor[] {
  if (authors.length === 0) {
    throw new GovernanceError('InvalidParams', 'authors needs one or more entries with the model of this session and its source.');
  }
  return authors.map(({ model, source }) => {
    const normalized = normalizeModel(model);
    if (normalized === '' || !AUTHOR_SOURCES.includes(source)) {
      throw new GovernanceError('InvalidParams', 'Each authors entry needs a model name and a source: session, orchestrator, configured, or human.');
    }
    return { model, source, normalized };
  });
}

export function isIndependent(model: string | undefined, authorModels: readonly string[]): boolean {
  const normalized = model === undefined ? '' : normalizeModel(model);
  return normalized !== '' && !authorModels.includes(normalized);
}

function excluded({ name, model }: ReviewerCandidate): ExcludedReviewer {
  return model === undefined || normalizeModel(model) === ''
    ? { name, reason: 'not independent', detail: 'its model is not known' }
    : { name, model, reason: 'not independent', detail: 'it has the model of an author' };
}

export interface ReviewerSelection {
  readonly independent: readonly KnownReviewer[];
  readonly excluded: readonly ExcludedReviewer[];
}

/** The reviewers of round 1. With no independent candidate, the human reviews. */
export function selectReviewers(candidates: readonly ReviewerCandidate[], authorModels: readonly string[]): ReviewerSelection {
  const names = candidates.map(({ name }) => name);
  if (names.some((name) => !REVIEWER_NAME_PATTERN.test(name)) || new Set(names).size !== names.length) {
    throw new GovernanceError('InvalidParams', 'Each reviewer needs its own name of 1 to 40 characters from a-z, 0-9, dot, underscore, and hyphen.');
  }
  const independent = candidates.filter((candidate): candidate is KnownReviewer => isIndependent(candidate.model, authorModels));
  const others = candidates.filter((candidate) => !isIndependent(candidate.model, authorModels)).map(excluded);
  if (independent.length === 0) {
    throw new GovernanceError('NoIndependentReviewer', 'No reviewer is independent of the author, so no review round starts. Ask the human to review.', { excluded: others });
  }
  return { independent, excluded: others };
}

/** The active reviewers that lost their independence, because their model became an author model. */
export function lostIndependence(active: readonly KnownReviewer[], authorModels: readonly string[]): string[] {
  return active.filter(({ model }) => !isIndependent(model, authorModels)).map(({ name }) => name);
}
