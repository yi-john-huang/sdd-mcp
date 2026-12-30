import type { CycleFinding, CycleReviewer, FixRun, ReviewCycleRecord, ReviewType } from './ReviewGateState.js';
import { MAX_TIME_LIMIT_MINUTES, MIN_TIME_LIMIT_MINUTES, REVIEWER_NAME_PATTERN, type UnavailableReason } from './ReviewGateState.js';
import { classifyRound, isBlockingKind, type RoundOutcome, type RoundVerdict } from './ReviewLateRule.js';
import { isIndependent, lostIndependence, normalizeModel, type KnownReviewer, type ReviewerCandidate } from './ReviewerIndependence.js';
import { GovernanceError } from './WorkflowErrors.js';

/**
 * The rules of a review cycle. `applyCycleEvent` is pure: it returns the next cycle or throws a named error, and a
 * rejected event changes nothing. The transition numbers T1 to T18 are those of the design.
 *
 * A subject key binds each approval. For a spec phase it is `<revision>:<artifact SHA-256>`; for code it is
 * `<change identity>#<epoch>`, and an epoch never returns after an observed change.
 *
 * A cycle with the marker `rules: 2` has reviewer lines, review modes, a fallback, and follow-ups. A cycle with no
 * marker keeps the rules of version 7.2.1.
 */

export const ROUND_LIMIT = 5;
export const MAX_ACTIVE_REVIEWERS = 4;
export const UNAVAILABLE = 'unavailable';
const MAX_REASON = 1_000;
const DEFAULT_TIME_LIMIT_MINUTES = { spec: 30, code: 45 } as const;

export interface CycleContext {
  readonly type: ReviewType;
  /** The order number of this write, `review_gates.revision` after it. */
  readonly order: number;
  /** The current subject key. */
  readonly subject: string;
  /** The current content: the revision of a spec phase, a change identity, or `unavailable`. */
  readonly content: string;
  /** The human approved this spec phase, or the feature is complete. */
  readonly closed?: boolean;
  /** For `confirm`: the revision of the task records that the human confirms. */
  readonly implementationRevision?: number;
  /** For `confirm`: a condition outside the cycle that is not satisfied. */
  readonly confirmProblem?: string;
  /** For `start-cycle`: a stored record of the cycle is damaged, so an open round cannot finish. */
  readonly damaged?: boolean;
  /** The time of this event, for the runs of a rules-2 cycle. */
  readonly now?: string;
}

export type ResponseKind = NonNullable<CycleFinding['response']>;
export interface AuthorResponse { readonly finding: string; readonly response: ResponseKind; readonly reason?: string; readonly cites?: string }
export type DecisionKind = 'overruled' | 'must-change' | 'must-fix' | 'accept-risk' | 'false-positive';
export interface HumanDecision { readonly finding: string; readonly decision: DecisionKind; readonly reason?: string }

export type RecordedOutcome =
  | 'unavailable'
  | {
    readonly result: 'approve' | 'reject';
    readonly answers: ReadonlyArray<{ readonly finding: string; readonly answer: 'resolved' | 'maintained' | 'withdrawn' }>;
    readonly findings: ReadonlyArray<{ readonly kind: CycleFinding['kind']; readonly behavioral?: boolean }>;
  };
/** A valid verdict that the open round holds. The cycle adds its line. */
export type HeldVerdict = Omit<RoundVerdict, 'line'>;
/** One entry of a `record` call in a rules-2 cycle. The verdict itself is in the list of the held verdicts. */
export interface PartEntry { readonly reviewer: string; readonly outcome: 'valid' | { readonly unavailable: UnavailableReason } }
export interface ChoiceEntry {
  readonly reviewer: string;
  readonly action: 'keep' | 'replace' | 'drop';
  readonly replacement?: KnownReviewer;
  readonly decisions?: readonly HumanDecision[];
}

export type CycleEvent =
  | { readonly kind: 'open'; readonly authorModels: readonly string[]; readonly reviewers?: readonly KnownReviewer[]; readonly responses: readonly AuthorResponse[]; readonly rules?: 2; readonly fallback?: ReviewerCandidate; readonly timeLimitMinutes?: number }
  | { readonly kind: 'record'; readonly entries: ReadonlyArray<{ readonly reviewer: string; readonly outcome: RecordedOutcome }> }
  /** Rules 2: one or more entries, and each verdict that the round then holds. */
  | { readonly kind: 'record'; readonly entries: readonly PartEntry[]; readonly verdicts: readonly HeldVerdict[] }
  | { readonly kind: 'choose'; readonly choice: 'continue'; readonly entries: readonly ChoiceEntry[] }
  | { readonly kind: 'choose'; readonly choice: 'decide' }
  /** Rules 2: `verdicts` has each verdict that the open round holds. */
  | { readonly kind: 'stop'; readonly verdicts?: readonly HeldVerdict[] }
  | { readonly kind: 'decide'; readonly decisions: readonly HumanDecision[]; readonly directed: readonly string[]; readonly humanReview?: boolean; readonly confirm?: { readonly identity?: string } }
  | { readonly kind: 'respond'; readonly responses: readonly AuthorResponse[] }
  | { readonly kind: 'confirm'; readonly identity?: string }
  | { readonly kind: 'advise-open'; readonly model: string }
  | { readonly kind: 'advise-record'; readonly status: 'recorded' | 'failed' }
  | { readonly kind: 'approve' }
  | { readonly kind: 'start-cycle'; readonly rules?: 2 };

/** `finding` is an ID of the current cycle, or `c<cycle>:<ID>`. */
export interface FollowUpDecision { readonly finding: string; readonly decision: 'accepted' | 'must-change' | 'must-fix' }
/** An event for all cycles of a review type. The follow-ups of an earlier cycle stay in that cycle. */
export type ReviewEvent = CycleEvent | { readonly kind: 'follow-up'; readonly decisions: readonly FollowUpDecision[] };

/** Whether the fallback can replace a reviewer now. */
export interface FallbackState {
  readonly name: string;
  readonly state: 'ready' | 'used' | 'not usable';
  readonly reason?: string;
  /** The reviewers that it can replace, when it cannot replace each active one. */
  readonly replaces?: readonly string[];
}

export interface CycleResult {
  readonly cycle: ReviewCycleRecord;
  /** `open` of a cycle with a fallback. */
  readonly fallback?: FallbackState;
  /** The fallback took the place of a reviewer and needs a run. */
  readonly replacement?: { readonly replaced: string; readonly reviewer: string; readonly reason: UnavailableReason };
  /** `record` of a rules-2 cycle: no reviewer owes an entry any more. */
  readonly closed?: boolean;
  /** The data of the `outcome` record of a rules-2 round that this event closed. */
  readonly outcome?: RoundOutcome;
  /** `record`: the cycle IDs of the new findings of each reviewer, in the order of the verdict. */
  readonly newFindings?: Readonly<Record<string, readonly string[]>>;
  /** `decide`: the IDs of the directed changes, in order. */
  readonly directed?: readonly string[];
  /** `start-cycle`: the earlier cycle, when it changed. */
  readonly abandoned?: ReviewCycleRecord;
}

// ---- Facts about a cycle ------------------------------------------------------------------------------------------

export const newCycle = (cycle: number): ReviewCycleRecord => ({
  cycle, state: 'not-started', rounds: 0, round_open: false, author_models: [], reviewers: [], approvals: {}, findings: {}, fixes: {}, advice: 'none', events: [],
});

const idsIn = (cycle: ReviewCycleRecord, state: CycleFinding['state']): string[] =>
  Object.keys(cycle.findings).filter((id) => (cycle.findings[id] as CycleFinding).state === state);
export const openFindings = (cycle: ReviewCycleRecord): string[] => idsIn(cycle, 'open');
export const requiredFixes = (cycle: ReviewCycleRecord): string[] => idsIn(cycle, 'required');
export const activeReviewers = (cycle: ReviewCycleRecord): CycleReviewer[] => cycle.reviewers.filter(({ status }) => status === 'active');
export const ownedOpenFindings = (cycle: ReviewCycleRecord, reviewer: string): string[] =>
  openFindings(cycle).filter((id) => (cycle.findings[id] as CycleFinding).owner === reviewer);

/** The active reviewers whose model became the model of an author. */
const lostReviewers = (cycle: ReviewCycleRecord): string[] => lostIndependence(activeReviewers(cycle) as KnownReviewer[], cycle.author_models);

/** The content part of a subject key: the revision, or the change identity. */
const contentOf = (subject: string): string => subject.split(/[:#]/, 1)[0] as string;
const epochOf = (subject: string): string => subject.slice(subject.lastIndexOf('#') + 1);

const lineOf = (cycle: ReviewCycleRecord, reviewer: string): number | undefined => cycle.reviewers.find(({ name }) => name === reviewer)?.line;

/** The follow-ups that another reviewer line raised, so this reviewer can confirm them. */
export const foreignFollowUps = (cycle: ReviewCycleRecord, reviewer: string): string[] =>
  idsIn(cycle, 'follow-up').filter((id) => lineOf(cycle, (cycle.findings[id] as CycleFinding).by) !== lineOf(cycle, reviewer));

/**
 * The follow-ups of other lines at the same place as one that this line raised with its last verdict. The reviewer
 * must decide about each one, and its next valid verdict ends this duty.
 */
export function matchesOwed(cycle: ReviewCycleRecord, reviewer: string): string[] {
  const { line, last_verdict_round: last } = cycle.reviewers.find(({ name }) => name === reviewer) as CycleReviewer;
  const own = idsIn(cycle, 'follow-up').map((id) => cycle.findings[id] as CycleFinding).filter(({ by, round }) => round === last && lineOf(cycle, by) === line);
  const matching = new Set(own.flatMap(({ match }) => match ?? []));
  return idsIn(cycle, 'follow-up').filter((id) => matching.has(id));
}

/** Each active reviewer with an open finding or a match decision, with no valid approval for the subject, or with a lost independence. */
export function dueReviewers(cycle: ReviewCycleRecord, subject: string): string[] {
  const lost = lostReviewers(cycle);
  return activeReviewers(cycle).map(({ name }) => name).filter((name) =>
    lost.includes(name) || cycle.approvals[name] !== subject || ownedOpenFindings(cycle, name).length > 0 || matchesOwed(cycle, name).length > 0);
}

/** Consensus reads the subject of the round and never the tree, so a lost git repository cannot change it. */
export function hasConsensus(cycle: ReviewCycleRecord): boolean {
  const active = activeReviewers(cycle);
  return active.length > 0
    && lostReviewers(cycle).length === 0
    && active.every(({ name }) => cycle.subject !== undefined && cycle.approvals[name] === cycle.subject)
    && (!isRules2(cycle) || active.every(({ owes_full }) => owes_full === false))
    && openFindings(cycle).length === 0
    && requiredFixes(cycle).length === 0;
}

/** The new rules apply to a cycle with the marker only. Every other module asks this function. */
export const isRules2 = (cycle: Pick<ReviewCycleRecord, 'rules'> | undefined): boolean => cycle?.rules === 2;

export type ReviewMode = 'full' | 'fix';
/** A line owes a full review until a complete one, and again when no comparison shows what changed since its last verdict. */
export const reviewMode = ({ owes_full }: Pick<CycleReviewer, 'owes_full'>, comparison: 'none' | 'available' | 'unavailable'): ReviewMode =>
  (owes_full === false && comparison === 'available' ? 'fix' : 'full');

/** The first reason why the fallback cannot replace this reviewer now, or undefined. Without a reviewer, it would be the only one. */
export function fallbackProblem({ fallback, author_models: authors, reviewers }: ReviewCycleRecord, replaced?: string): string | undefined {
  if (!fallback) return 'the cycle has no fallback';
  if (fallback.used) return 'the cycle used its fallback before';
  const model = normalizeModel(fallback.model ?? '');
  if (model === '') return 'its model is not known';
  if (authors.includes(model)) return 'it has the model of an author';
  if (reviewers.some(({ name, status, model: other }) => status === 'active' && name !== replaced && normalizeModel(other) === model)) return 'it has the model of another active reviewer';
  return reviewers.some(({ name }) => name === fallback.name) ? 'its name is in use in this cycle' : undefined;
}

export function fallbackState(cycle: ReviewCycleRecord): FallbackState | undefined {
  const { fallback } = cycle;
  if (!fallback) return undefined;
  if (fallback.used) return { name: fallback.name, state: 'used' };
  const active = activeReviewers(cycle).map(({ name }) => name);
  const replaces = active.filter((name) => fallbackProblem(cycle, name) === undefined);
  if (replaces.length === 0) return { name: fallback.name, state: 'not usable', reason: fallbackProblem(cycle, active[0]) as string };
  return { name: fallback.name, state: 'ready', ...(replaces.length < active.length ? { replaces } : {}) };
}

/** The reviewers that wait for the human choice, and why the fallback cannot replace each one. */
export const waitingReviewers = (cycle: ReviewCycleRecord): Array<{ readonly reviewer: string; readonly reason: string }> =>
  (cycle.unavailable ?? []).map((reviewer) => ({ reviewer, reason: fallbackProblem(cycle, reviewer) ?? 'the fallback was not usable at the time of the report' }));

export interface Replacement { readonly round: number; readonly replaced: string; readonly reviewer: string; readonly reason: string; readonly at: string }
/** A cycle uses its fallback one time, so it has at most one automatic replacement. */
export function replacements({ fallback }: ReviewCycleRecord): Replacement[] {
  if (!fallback?.used?.replaced) return [];
  const { round, replaced, reason, at } = fallback.used;
  return [{ round, replaced, reviewer: fallback.name, reason, at }];
}

// ---- Errors -------------------------------------------------------------------------------------------------------

const invalid = (message: string, details?: Record<string, unknown>): GovernanceError => new GovernanceError('InvalidParams', message, details);
const responseProblem = (finding: string, rule: string): GovernanceError =>
  new GovernanceError('ReviewResponseMissing', `The response to finding ${finding} is not valid: ${rule}. Correct it and send every response again.`, { finding, rule });

function assertNotClosed(context: CycleContext): void {
  if (!context.closed) return;
  if (context.type === 'code') throw new GovernanceError('FeatureCompleted', 'This feature is complete, so its reviews and gates do not change any more. Start a new feature for further work.');
  throw new GovernanceError('PhaseNotApproved', `${context.type} is already approved. Reload status and continue with the next phase.`);
}

const roundConflict = (message: string): GovernanceError => new GovernanceError('ReviewRoundConflict', message);
const cycleClosed = (state: string): GovernanceError =>
  new GovernanceError('ReviewCycleClosed', `The review cycle is in the state ${state}, which does not permit this action. Follow the next action of status.`, { state });

// ---- Responses of the author --------------------------------------------------------------------------------------

function blankReason(reason: string | undefined): boolean {
  return reason === undefined || reason.trim().length === 0 || reason.length > MAX_REASON;
}

function isProjectPath(value: string): boolean {
  return value.length <= 500 && value === value.trim() && !/^(?:[/\\]|[A-Za-z]:)/.test(value) && !value.includes('\0') && !value.split(/[\\/]/).includes('..');
}

/** Why the stored runs do not prove a fix of code, or undefined when they do. */
function evidenceProblem(id: string, cycle: ReviewCycleRecord, context: CycleContext): string | undefined {
  const finding = cycle.findings[id] as CycleFinding;
  const fix = cycle.fixes[id] ?? {};
  const recent = (run: FixRun | undefined): FixRun | undefined => (run && run.order > finding.since ? run : undefined);
  const [red, green, check] = [recent(fix.red), recent(fix.green), recent(fix.check)];
  const pair = red && green && green.order > red.order && green.argv_sha256 === red.argv_sha256;
  if (finding.behavioral && !pair) return red ? 'the passing test run is missing' : 'the failing and the passing test run are missing';
  if (!pair && !check) return 'the check run is missing';
  // A check proves no behavior, so only the passing test run counts for the content of a behavioral finding.
  const latest = [pair ? green : undefined, finding.behavioral ? undefined : check].filter((run): run is FixRun => run !== undefined).sort((a, b) => b.order - a.order)[0] as FixRun;
  if (context.content === UNAVAILABLE) return undefined;
  return latest.identity === context.content ? undefined : 'the latest test run is for other content';
}

/** Why the current content is not a change of the open work, or undefined when it is. */
function changeProblem(id: string, cycle: ReviewCycleRecord, context: CycleContext): string | undefined {
  const { base } = cycle.findings[id] as CycleFinding;
  if (context.type !== 'code') return Number(context.content) > Number(base) ? undefined : 'fixed needs a new revision';
  if (cycle.state === 'human-decided' && (context.content === UNAVAILABLE || base === UNAVAILABLE)) return undefined;
  if (context.content === UNAVAILABLE) return 'the current content is not available';
  return context.content === base ? 'fixed needs changed content' : undefined;
}

function fixedProblem(id: string, cycle: ReviewCycleRecord, context: CycleContext): string | undefined {
  return changeProblem(id, cycle, context) ?? (context.type === 'code' ? evidenceProblem(id, cycle, context) : undefined);
}

function disputeProblem({ reason, cites }: AuthorResponse, cycle: ReviewCycleRecord, context: CycleContext): string | undefined {
  if (blankReason(reason)) return `disputed needs a reason of 1 to ${MAX_REASON} characters`;
  if (context.type !== 'code') return undefined;
  const isRun = cycle.events.some(({ kind, file }) => kind === 'fix' && file === `review/rounds/${cites}.json`);
  return cites !== undefined && cites.trim() !== '' && (isRun || isProjectPath(cites)) ? undefined : 'disputed needs a cited path or a stored run';
}

const PERMITTED: Partial<Record<CycleFinding['state'], readonly ResponseKind[]>> = {
  open: ['fixed', 'disputed'], required: ['fixed'], noted: ['applied', 'declined', 'listed'],
};

function responseRule(entry: AuthorResponse, all: readonly AuthorResponse[], cycle: ReviewCycleRecord, context: CycleContext): string | undefined {
  const finding = cycle.findings[entry.finding];
  if (!finding) return 'the cycle has no such finding';
  if (all.filter(({ finding: id }) => id === entry.finding).length > 1) return 'it is repeated';
  const permitted = PERMITTED[finding.state];
  if (!permitted) return 'the finding is closed';
  if (!permitted.includes(entry.response)) return `it must be ${permitted.join(' or ')}`;
  if (entry.response === 'fixed') return fixedProblem(entry.finding, cycle, context);
  if (entry.response === 'disputed') return disputeProblem(entry, cycle, context);
  return entry.response === 'applied' && !all.some(({ response }) => response === 'fixed') ? 'applied needs a fixed response in the same call' : undefined;
}

/** Closes a required fix. A change that the runtime could not prove gets the mark for the human. */
function closeFix(draft: ReviewCycleRecord, id: string, context: CycleContext): void {
  const finding = draft.findings[id] as CycleFinding;
  if (context.type === 'code' && (context.content === UNAVAILABLE || finding.base === UNAVAILABLE)) finding.unproven = true;
  finding.state = 'fixed';
  finding.response = 'fixed';
}

/** One call carries exactly one response for each open finding and each required fix (T1). */
function applyOpenResponses(draft: ReviewCycleRecord, responses: readonly AuthorResponse[], context: CycleContext): void {
  for (const entry of responses) {
    const rule = responseRule(entry, responses, draft, context);
    if (rule) throw responseProblem(entry.finding, rule);
  }
  const missing = [...openFindings(draft), ...requiredFixes(draft)].find((id) => !responses.some(({ finding }) => finding === id));
  if (missing) throw responseProblem(missing, 'it is missing');
  for (const { finding: id, response } of responses) {
    const finding = draft.findings[id] as CycleFinding;
    if (finding.state === 'required') closeFix(draft, id, context);
    else finding.response = response;
  }
  for (const id of idsIn(draft, 'noted')) (draft.findings[id] as CycleFinding).response ??= 'listed';
}

// ---- Rounds: T1 to T6 ---------------------------------------------------------------------------------------------

/** The state part of the guard of `open`. A caller checks its own start conditions after this and before the responses. */
export function assertCanOpen(cycle: ReviewCycleRecord | undefined, context: CycleContext): void {
  assertNotClosed(context);
  const current = settle(cycle ?? newCycle(1), context);
  if (current.rounds >= ROUND_LIMIT) {
    throw new GovernanceError('ReviewRoundLimitReached', `This cycle used all ${ROUND_LIMIT} rounds, so no further round starts. Ask the human for the final decision.`, { limit: ROUND_LIMIT });
  }
  if (current.state === 'awaiting-choice') {
    throw new GovernanceError('ReviewChoicePending', 'A reviewer was not available in the last round. Ask the human to keep, replace, or drop the reviewer, or to decide.', { unavailable: current.unavailable });
  }
  if (['consensus', 'escalated', 'human-decided'].includes(current.state)) throw cycleClosed(current.state);
  if (current.round_open) throw roundConflict(`Round ${current.rounds} is still open. Record its verdicts first.`);
}

function firstReviewers(reviewers: readonly KnownReviewer[] | undefined): CycleReviewer[] {
  if (!reviewers || reviewers.length === 0 || reviewers.length > MAX_ACTIVE_REVIEWERS) throw invalid(`Round 1 needs 1 to ${MAX_ACTIVE_REVIEWERS} independent reviewers.`);
  return reviewers.map(({ name, provider, model }) => ({ name, ...(provider ? { provider } : {}), model, status: 'active', last_verdict_round: 0 }));
}

/** The marker, the time limit, the fallback, and the reviewer lines of a rules-2 cycle. */
function startRules2(draft: ReviewCycleRecord, { reviewers = [], fallback, timeLimitMinutes }: Extract<CycleEvent, { kind: 'open' }>, context: CycleContext): void {
  const minutes = timeLimitMinutes ?? DEFAULT_TIME_LIMIT_MINUTES[context.type === 'code' ? 'code' : 'spec'];
  if (!Number.isInteger(minutes) || minutes < MIN_TIME_LIMIT_MINUTES || minutes > MAX_TIME_LIMIT_MINUTES) {
    throw invalid(`timeLimitMinutes must be an integer from ${MIN_TIME_LIMIT_MINUTES} to ${MAX_TIME_LIMIT_MINUTES}.`);
  }
  draft.rules = 2;
  draft.time_limit_minutes = minutes;
  if (fallback) draft.fallback = { name: fallback.name, ...(fallback.provider ? { provider: fallback.provider } : {}), ...(fallback.model ? { model: fallback.model } : {}) };
  if (reviewers.length > 0) {
    draft.reviewers = firstReviewers(reviewers).map((reviewer, index) => ({ ...reviewer, line: index + 1, owes_full: true }));
    return;
  }
  const problem = fallbackProblem(draft);
  if (problem || !draft.fallback) {
    throw new GovernanceError('NoIndependentReviewer', `No reviewer is independent of the author, and the fallback cannot review: ${problem}. Ask the human to review.`);
  }
  draft.reviewers = firstReviewers([draft.fallback as KnownReviewer]).map((reviewer) => ({ ...reviewer, line: 1, owes_full: true }));
  draft.fallback.used = { round: 1, reason: 'no-independent-reviewer', at: timeOf(context) };
}

const timeOf = ({ now }: CycleContext): string => now ?? new Date().toISOString();

/** The start and the deadline of a run that begins with this event. */
function runOf(draft: ReviewCycleRecord, context: CycleContext): { started_at: string; deadline: string } {
  const started = timeOf(context);
  return { started_at: started, deadline: new Date(Date.parse(started) + (draft.time_limit_minutes as number) * 60_000).toISOString() };
}

function open(draft: ReviewCycleRecord, event: Extract<CycleEvent, { kind: 'open' }>, context: CycleContext): CycleResult {
  assertCanOpen(draft, context);
  const first = draft.rounds === 0;
  if (!first && event.reviewers) throw invalid('Only round 1 names the reviewers. A human choice changes them later.');
  if ((event.fallback || event.timeLimitMinutes !== undefined) && !(first && event.rules === 2)) throw invalid('Only the open call of round 1 names a fallback or a time limit.');
  applyOpenResponses(draft, event.responses, context);
  draft.author_models = [...new Set([...draft.author_models, ...event.authorModels])];
  if (first && event.rules === 2) startRules2(draft, event, context);
  else if (first) draft.reviewers = firstReviewers(event.reviewers);
  const lost = lostReviewers(draft);
  const dispatched = dueReviewers(draft, context.subject).filter((name) => !lost.includes(name));
  if (draft.rounds === 0 && lost.length > 0) throw invalid('Round 1 needs reviewers that are independent of the author.', { reviewers: lost });
  draft.rounds += 1;
  draft.subject = context.subject;
  if (isRules2(draft)) return openRules2(draft, lost, context);
  if (dispatched.length === 0) {
    // T2: every due reviewer has the model of an author, so the round counts and no reviewer runs.
    draft.state = 'awaiting-choice';
    draft.unavailable = lost;
    return { cycle: draft };
  }
  draft.state = 'in-review';
  draft.round_open = true;
  draft.dispatched = dispatched;
  draft.excluded = lost;
  return { cycle: draft };
}

/** The fallback replaces the first lost reviewer that it can replace. Each other one waits for the human choice. */
function openRules2(draft: ReviewCycleRecord, lost: readonly string[], context: CycleContext): CycleResult {
  const replaced = lost.find((name) => fallbackProblem(draft, name) === undefined);
  const replacement = replaced === undefined ? undefined : replaceByFallback(draft, replaced, 'not-independent', context);
  const waiting = lost.filter((name) => name !== replaced);
  const dispatched = dueReviewers(draft, context.subject).filter((name) => !waiting.includes(name));
  if (waiting.length > 0) draft.unavailable = waiting;
  if (dispatched.length === 0) {
    draft.state = 'awaiting-choice';
    return { cycle: draft };
  }
  Object.assign(draft, { state: 'in-review', round_open: true, dispatched, recorded: [], runs: Object.fromEntries(dispatched.map((name) => [name, runOf(draft, context)])) });
  const fallback = fallbackState(draft);
  return { cycle: draft, ...(fallback ? { fallback } : {}), ...(replacement ? { replacement } : {}) };
}

/** A new reviewer continues the line of another one: its duty to review in full, its last round, and its open findings. */
function continueLine(draft: ReviewCycleRecord, name: string, { name: newName, provider, model }: KnownReviewer): void {
  const reviewer = draft.reviewers.find((candidate) => candidate.name === name) as CycleReviewer;
  reviewer.status = 'replaced';
  delete draft.approvals[name];
  for (const id of ownedOpenFindings(draft, name)) (draft.findings[id] as CycleFinding).owner = newName;
  const line = isRules2(draft) ? { last_verdict_round: reviewer.last_verdict_round, line: reviewer.line, owes_full: reviewer.owes_full } : { last_verdict_round: 0 };
  draft.reviewers.push({ name: newName, ...(provider ? { provider } : {}), model, status: 'active', ...line });
}

function replaceByFallback(draft: ReviewCycleRecord, replaced: string, reason: UnavailableReason, context: CycleContext): NonNullable<CycleResult['replacement']> {
  const fallback = draft.fallback as NonNullable<ReviewCycleRecord['fallback']>;
  continueLine(draft, replaced, fallback as KnownReviewer);
  fallback.used = { round: draft.rounds, replaced, reason, at: timeOf(context) };
  return { replaced, reviewer: fallback.name, reason };
}

function applyVerdict(draft: ReviewCycleRecord, reviewer: string, outcome: Exclude<RecordedOutcome, 'unavailable'>, context: CycleContext): string[] {
  const subject = draft.subject as string;
  (draft.reviewers.find(({ name }) => name === reviewer) as CycleReviewer).last_verdict_round = draft.rounds;
  applyAnswers(draft, outcome.answers, context);
  if (outcome.result === 'approve') draft.approvals[reviewer] = subject;
  else delete draft.approvals[reviewer];
  let number = Object.keys(draft.findings).filter((id) => id.startsWith('F')).length;
  return outcome.findings.map(({ kind, behavioral }) => {
    number += 1;
    draft.findings[`F${number}`] = {
      by: reviewer, owner: reviewer, kind, state: isBlockingKind(kind) ? 'open' : 'noted', round: draft.rounds,
      since: context.order, base: contentOf(subject), ...(behavioral ? { behavioral: true as const } : {}),
    };
    return `F${number}`;
  });
}

/** The state after a round or a choice that needs no further human choice: T3 to T5, and T8. */
function conclude(draft: ReviewCycleRecord): void {
  delete draft.unavailable;
  if (hasConsensus(draft)) draft.state = 'consensus';
  else if (draft.rounds < ROUND_LIMIT) draft.state = 'in-review';
  else escalate(draft, 'round-limit');
}

function escalate(draft: ReviewCycleRecord, reason: NonNullable<ReviewCycleRecord['escalation']>): void {
  draft.state = 'escalated';
  draft.escalation = reason;
}

function endRound(draft: ReviewCycleRecord): void {
  draft.round_open = false;
  delete draft.dispatched;
  delete draft.excluded;
  delete draft.runs;
  delete draft.recorded;
}

function record(draft: ReviewCycleRecord, event: { readonly entries: ReadonlyArray<{ readonly reviewer: string; readonly outcome: RecordedOutcome }> }, context: CycleContext): CycleResult {
  if (!draft.round_open) throw roundConflict('No review round is open, so nothing can be recorded. Reload status.');
  const dispatched = draft.dispatched ?? [];
  const names = event.entries.map(({ reviewer }) => reviewer);
  if (names.length !== dispatched.length || dispatched.some((name) => !names.includes(name))) {
    throw invalid('record needs exactly one entry for each dispatched reviewer.', { dispatched });
  }
  const unavailable = [...(draft.excluded ?? [])];
  const newFindings: Record<string, string[]> = {};
  for (const name of dispatched) {
    const { outcome } = event.entries.find(({ reviewer }) => reviewer === name) as { outcome: RecordedOutcome };
    if (outcome === 'unavailable') unavailable.push(name);
    else newFindings[name] = applyVerdict(draft, name, outcome, context);
  }
  endRound(draft);
  if (unavailable.length > 0) {
    draft.state = 'awaiting-choice';
    draft.unavailable = unavailable;
  } else {
    conclude(draft);
  }
  return { cycle: draft, newFindings };
}

/** The dispatched reviewers of the open round with no held verdict that do not wait for the human choice. */
export const owingReviewers = ({ dispatched = [], recorded = [], unavailable = [] }: ReviewCycleRecord): string[] =>
  dispatched.filter((name) => !recorded.includes(name) && !unavailable.includes(name));

const inCycleOrder = ({ reviewers }: ReviewCycleRecord, names: readonly string[]): string[] => reviewers.map(({ name }) => name).filter((name) => names.includes(name));

/** `record` of a rules-2 cycle: it holds each verdict, and it replaces each unavailable reviewer or lets it wait. */
function recordPart(draft: ReviewCycleRecord, { entries, verdicts }: { readonly entries: readonly PartEntry[]; readonly verdicts: readonly HeldVerdict[] }, context: CycleContext): CycleResult {
  if (!draft.round_open) throw roundConflict('No review round is open, so nothing can be recorded. Reload status.');
  const owing = owingReviewers(draft);
  const names = entries.map(({ reviewer }) => reviewer);
  const wrong = names.find((name, index) => names.indexOf(name) !== index || !owing.includes(name));
  if (names.length === 0 || wrong !== undefined) {
    throw invalid(names.length === 0 ? 'record needs one or more entries.' : `${wrong} owes no entry in this round, or its entry is repeated. Send one entry for each run that ended.`, { owing });
  }
  let replacement: CycleResult['replacement'];
  for (const name of owing.filter((candidate) => names.includes(candidate))) {
    const { outcome } = entries.find(({ reviewer }) => reviewer === name) as PartEntry;
    if (outcome === 'valid') {
      draft.recorded = [...(draft.recorded ?? []), name];
      continue;
    }
    if (fallbackProblem(draft, name) === undefined) {
      replacement = replaceByFallback(draft, name, outcome.unavailable, context);
      const { reviewer } = replacement;
      draft.dispatched = (draft.dispatched ?? []).map((other) => (other === name ? reviewer : other));
      draft.runs = Object.fromEntries(draft.dispatched.map((other) => [other, draft.runs?.[other] ?? runOf(draft, context)]));
    } else {
      draft.unavailable = [...(draft.unavailable ?? []), name];
    }
  }
  assertHeld(draft, verdicts);
  const closed = owingReviewers(draft).length === 0;
  return { cycle: draft, ...(replacement ? { replacement } : {}), closed, ...(closed ? { outcome: closeRound(draft, verdicts, context) } : {}) };
}

/** The verdicts come from the records of the round, and the cycle knows which ones it must hold. */
function assertHeld({ recorded = [] }: ReviewCycleRecord, verdicts: readonly HeldVerdict[]): void {
  if (verdicts.length === recorded.length && recorded.every((name) => verdicts.some(({ reviewer }) => reviewer === name))) return;
  throw roundConflict('The stored verdicts do not agree with the open round. Reload status.');
}

function applyAnswers(draft: ReviewCycleRecord, answers: HeldVerdict['answers'], context: CycleContext): void {
  for (const { finding: id, answer } of answers) {
    const finding = draft.findings[id] as CycleFinding;
    delete finding.response;
    if (answer === 'maintained') Object.assign(finding, { since: context.order, base: contentOf(draft.subject as string) });
    else finding.state = answer;
  }
}

/** The close of a rules-2 round: the late rule gives each finding its state and each verdict its counted result. */
function closeRound(draft: ReviewCycleRecord, verdicts: readonly HeldVerdict[], context: CycleContext): RoundOutcome {
  const subject = draft.subject as string;
  const line = (name: string): number => lineOf(draft, name) as number;
  const { outcome, findings } = classifyRound({
    round: draft.rounds, firstNumber: Object.keys(draft.findings).filter((id) => id.startsWith('F')).length + 1,
    verdicts: verdicts.map((verdict) => ({ ...verdict, line: line(verdict.reviewer) })),
    followUps: idsIn(draft, 'follow-up').map((id) => ({ id, line: line((draft.findings[id] as CycleFinding).by) })),
    active: activeReviewers(draft).map(({ name }) => ({ reviewer: name, line: line(name) })), waiting: inCycleOrder(draft, draft.unavailable ?? []),
  });
  const work = { since: context.order, base: contentOf(subject) };
  for (const { reviewer: name, counted } of outcome.entries) {
    const { answers, mode, complete } = verdicts.find(({ reviewer }) => reviewer === name) as HeldVerdict;
    const reviewer = draft.reviewers.find((candidate) => candidate.name === name) as CycleReviewer;
    reviewer.last_verdict_round = draft.rounds;
    // The latest full review of the line decides, and a fix review changes nothing.
    if (mode === 'full') reviewer.owes_full = complete !== true;
    applyAnswers(draft, answers, context);
    if (counted === 'approve') draft.approvals[name] = subject;
    else delete draft.approvals[name];
  }
  for (const { finding, by, owner } of outcome.confirmations) Object.assign(draft.findings[finding] as CycleFinding, { state: 'open', confirmed_by: by, owner, ...work });
  for (const [id, finding] of Object.entries(findings)) draft.findings[id] = { ...finding, owner: finding.by, round: draft.rounds, ...work };
  endRound(draft);
  if (outcome.waiting.length === 0) conclude(draft);
  else Object.assign(draft, { state: 'awaiting-choice', unavailable: outcome.waiting });
  return outcome;
}

// ---- Choices and decisions of the human: T7 to T10 ----------------------------------------------------------------

const DECISIONS: Record<'spec' | 'code', { readonly fix: DecisionKind; readonly close: readonly DecisionKind[] }> = {
  spec: { fix: 'must-change', close: ['overruled'] },
  code: { fix: 'must-fix', close: ['accept-risk', 'false-positive'] },
};

/** Checks one decision for each expected finding, and permits a new decision for a required fix. */
function assertDecisions(cycle: ReviewCycleRecord, decisions: readonly HumanDecision[], expected: readonly string[], context: CycleContext): void {
  const { fix, close } = DECISIONS[context.type === 'code' ? 'code' : 'spec'];
  const ids = decisions.map(({ finding }) => finding);
  const missing = expected.find((id) => !ids.includes(id));
  if (missing) throw invalid(`Finding ${missing} needs a human decision.`, { finding: missing });
  const extra = ids.find((id, index) => ids.indexOf(id) !== index || (!expected.includes(id) && cycle.findings[id]?.state !== 'required'));
  if (extra) throw invalid(`The decision for ${extra} is repeated or does not belong to open work.`, { finding: extra });
  for (const { finding, decision, reason } of decisions) {
    if (decision !== fix && !close.includes(decision)) throw invalid(`The decision for ${finding} must be one of ${[fix, ...close].join(', ')}.`, { finding });
    const needsReason = context.type === 'code' && close.includes(decision);
    if (needsReason ? blankReason(reason) : reason !== undefined && blankReason(reason)) throw invalid(`The decision ${decision} for ${finding} needs a reason of 1 to ${MAX_REASON} characters.`, { finding });
  }
}

function applyDecisions(draft: ReviewCycleRecord, decisions: readonly HumanDecision[], context: CycleContext): void {
  for (const { finding: id, decision } of decisions) {
    const finding = draft.findings[id] as CycleFinding;
    delete finding.response;
    if (decision === 'must-change' || decision === 'must-fix') Object.assign(finding, { state: 'required', since: context.order, base: context.content });
    else finding.state = decision;
  }
}

function assertReplacement(draft: ReviewCycleRecord, { reviewer, replacement }: ChoiceEntry, all: readonly ChoiceEntry[]): void {
  if (!replacement || !REVIEWER_NAME_PATTERN.test(replacement.name)) throw invalid(`The replacement of ${reviewer} needs a name and a model.`, { reviewer });
  const taken = draft.reviewers.some(({ name }) => name === replacement.name) || all.filter((entry) => entry.replacement?.name === replacement.name).length > 1;
  if (taken) throw invalid(`The replacement of ${reviewer} needs a name that is new in this cycle.`, { reviewer });
  if (!isIndependent(replacement.model, draft.author_models)) {
    throw new GovernanceError('NoIndependentReviewer', `The replacement of ${reviewer} has the model of an author or no known model. Name another reviewer.`, { reviewer });
  }
}

/** Reviewers approve a fix after a drop with no human confirmation, so its base must be a known content. */
function assertProvableDrops(dropped: readonly ChoiceEntry[], context: CycleContext): void {
  if (context.type !== 'code' || context.content !== UNAVAILABLE) return;
  if (!dropped.some(({ decisions }) => decisions?.some(({ decision }) => decision === 'must-fix'))) return;
  throw invalid('must-fix with a drop needs a git tree, because reviewers approve this fix later. Choose another decision, or decide personally.');
}

function assertChoice(draft: ReviewCycleRecord, entries: readonly ChoiceEntry[], context: CycleContext): void {
  const pending = draft.unavailable ?? [];
  const names = entries.map(({ reviewer }) => reviewer);
  if (names.length !== pending.length || pending.some((name) => !names.includes(name))) throw invalid('The choice needs exactly one entry for each unavailable reviewer.', { unavailable: pending });
  if (draft.rounds >= ROUND_LIMIT && entries.some(({ action }) => action !== 'drop')) {
    throw new GovernanceError('ReviewRoundLimitReached', `After round ${ROUND_LIMIT}, a reviewer can only be dropped. The human can also decide personally.`, { limit: ROUND_LIMIT });
  }
  const dropped = entries.filter(({ action }) => action === 'drop');
  if (activeReviewers(draft).length === dropped.length) throw invalid('One or more reviewers must stay active. The human can decide personally instead.');
  for (const entry of entries) {
    if (entry.action === 'replace') assertReplacement(draft, entry, entries);
    if (entry.action === 'drop') assertDecisions(draft, entry.decisions ?? [], ownedOpenFindings(draft, entry.reviewer), context);
    else if (entry.decisions && entry.decisions.length > 0) throw invalid(`Only a drop carries decisions; ${entry.reviewer} stays or is replaced.`, { reviewer: entry.reviewer });
  }
  assertProvableDrops(dropped, context);
}

function continueCycle(draft: ReviewCycleRecord, entries: readonly ChoiceEntry[], context: CycleContext): void {
  assertChoice(draft, entries, context);
  for (const { reviewer: name, action, replacement, decisions } of entries) {
    if (action === 'keep') continue;
    if (action === 'replace') {
      continueLine(draft, name, replacement as KnownReviewer);
      continue;
    }
    delete draft.approvals[name];
    (draft.reviewers.find((candidate) => candidate.name === name) as CycleReviewer).status = 'dropped';
    applyDecisions(draft, decisions ?? [], context);
  }
  if (entries.every(({ action }) => action === 'drop')) {
    conclude(draft);
  } else {
    delete draft.unavailable;
    draft.state = 'in-review';
  }
}

function choose(draft: ReviewCycleRecord, event: Extract<CycleEvent, { kind: 'choose' }>, context: CycleContext): CycleResult {
  if (draft.state !== 'awaiting-choice') throw invalid('No reviewer choice is pending. Reload status and follow its next action.', { state: draft.state });
  if (event.choice === 'continue') {
    continueCycle(draft, event.entries, context);
  } else {
    delete draft.unavailable;
    escalate(draft, 'human-choice');
  }
  return { cycle: draft };
}

/** `stop` of a rules-2 cycle: the open round closes with the verdicts that it holds, so no finding is lost. */
function stop(draft: ReviewCycleRecord, verdicts: readonly HeldVerdict[], context: CycleContext): CycleResult {
  if (!isRules2(draft) || !draft.round_open || !draft.recorded?.length) {
    stopRounds(draft);
    return { cycle: draft };
  }
  assertHeld(draft, verdicts);
  const outcome = closeRound(draft, verdicts, context);
  delete draft.unavailable;
  escalate(draft, 'stopped');
  return { cycle: draft, outcome };
}

/** The human must see each finding with its ID before a decision, so a round with a held verdict closes first. */
function assertNothingHeld({ round_open: isOpen, recorded = [], rounds }: ReviewCycleRecord): void {
  if (isOpen && recorded.length > 0) throw roundConflict(`Round ${rounds} is open and holds the verdict of ${recorded.join(', ')}. Send stop, show the new summary, and ask the human again.`);
}

/** T10: no further round starts. An open round stays in the record as incomplete. */
function stopRounds(draft: ReviewCycleRecord): void {
  if (draft.state === 'escalated' || draft.state === 'human-decided') throw cycleClosed(draft.state);
  endRound(draft);
  delete draft.unavailable;
  escalate(draft, 'stopped');
}

// <decisions>
// ---- Decision, fixes, confirmation, advice, approval, and a new cycle: T11 to T17 ---------------------------------

function assertDecide(draft: ReviewCycleRecord, event: Extract<CycleEvent, { kind: 'decide' }>, context: CycleContext): void {
  const isReview = context.type === 'code' && draft.state === 'not-started';
  if (Boolean(event.humanReview) !== isReview) {
    throw invalid(isReview ? 'No reviewer round exists, so this decision must carry humanReview.' : 'humanReview is only for a code review that has no reviewer round.');
  }
  if (event.confirm && context.type !== 'code') throw invalid('Only a code review has a gate confirmation.');
  const badText = event.directed.find((text) => blankReason(text));
  if (badText !== undefined) throw invalid(`A directed change needs a text of 1 to ${MAX_REASON} characters.`);
}

function decide(draft: ReviewCycleRecord, event: Extract<CycleEvent, { kind: 'decide' }>, context: CycleContext): CycleResult {
  if (draft.state === 'human-decided') throw cycleClosed(draft.state);
  assertNothingHeld(draft);
  assertDecide(draft, event, context);
  assertDecisions(draft, event.decisions, openFindings(draft), context);
  if (draft.state !== 'escalated') stopRounds(draft);
  applyDecisions(draft, event.decisions, context);
  // For a spec phase the text is part of the decision record; only a must-change finding is a required fix.
  const directed = context.type === 'code' ? event.directed.map((_text, index) => `H${Object.keys(draft.findings).filter((id) => id.startsWith('H')).length + index + 1}`) : [];
  for (const id of directed) {
    draft.findings[id] = { by: 'human', owner: 'human', kind: 'directed', state: 'required', round: draft.rounds, since: context.order, base: context.content };
  }
  if (draft.advice === 'reserved') draft.advice = 'interrupted';
  draft.state = 'human-decided';
  if (event.confirm) confirmGate(draft, event.confirm.identity, context);
  return { cycle: draft, directed };
}

function confirmationProblem(draft: ReviewCycleRecord, identity: string | undefined, context: CycleContext): string | undefined {
  if (context.type !== 'code') return 'only a code review has a gate confirmation';
  if (draft.state !== 'human-decided') return `the cycle is in the state ${draft.state}`;
  if (openFindings(draft).length > 0) return 'a finding is open';
  if (requiredFixes(draft).length > 0) return 'a required fix is open';
  if (identity !== undefined && identity !== context.content) return 'it names another change identity';
  return context.confirmProblem;
}

function confirmGate(draft: ReviewCycleRecord, identity: string | undefined, context: CycleContext): void {
  const problem = confirmationProblem(draft, identity, context);
  if (problem) throw new GovernanceError('GateConfirmationInvalid', `The confirmation is not valid: ${problem}. Settle this condition and ask the human again.`, { condition: problem });
  draft.confirmation = { subject: context.subject, order: context.order, implementation_revision: context.implementationRevision ?? 0 };
}

function respond(draft: ReviewCycleRecord, { responses }: Extract<CycleEvent, { kind: 'respond' }>, context: CycleContext): CycleResult {
  if (draft.round_open) throw roundConflict(`Round ${draft.rounds} is open. Record its verdicts first.`);
  if (responses.length === 0) throw invalid('respond needs one or more responses.');
  for (const entry of responses) {
    const rule = responseRule(entry, responses, draft, context);
    if (rule) throw responseProblem(entry.finding, rule);
    const finding = draft.findings[entry.finding] as CycleFinding;
    const permitted = finding.state === 'required' ? draft.state === 'human-decided' : finding.state === 'noted' && entry.response !== 'applied';
    if (!permitted) throw responseProblem(entry.finding, 'send it with the open call of the next round');
  }
  for (const { finding: id, response } of responses) {
    if (response === 'fixed') closeFix(draft, id, context);
    else (draft.findings[id] as CycleFinding).response = response;
  }
  return { cycle: draft };
}

function adviseOpen(draft: ReviewCycleRecord, { model }: Extract<CycleEvent, { kind: 'advise-open' }>, context: CycleContext): CycleResult {
  if (context.type !== 'code') throw invalid('A third model gives advice only for a code review.');
  if (draft.state !== 'escalated' || openFindings(draft).length === 0 || draft.advice !== 'none') {
    throw new GovernanceError('ReviewCycleClosed', 'A third model runs one time for each cycle, for an escalated review with open findings. Ask the human to decide.', { state: draft.state, advice: draft.advice });
  }
  if (!isIndependent(model, [...draft.author_models, ...draft.reviewers.map((reviewer) => reviewer.model)].map(normalizeModel))) {
    throw new GovernanceError('NoIndependentReviewer', 'The third model has the model of an author or of a reviewer, or no known model. Ask the human to decide.');
  }
  draft.advice = 'reserved';
  return { cycle: draft };
}

function adviseRecord(draft: ReviewCycleRecord, { status }: Extract<CycleEvent, { kind: 'advise-record' }>): CycleResult {
  if (draft.advice !== 'reserved') throw roundConflict('No third-model run is open, so nothing can be recorded. Reload status.');
  draft.advice = status;
  return { cycle: draft };
}

/** T15: a human approval of a spec phase ends the cycle in every state. */
function approve(draft: ReviewCycleRecord): CycleResult {
  if (draft.state === 'consensus') return { cycle: draft };
  assertNothingHeld(draft);
  endRound(draft);
  delete draft.unavailable;
  for (const id of [...openFindings(draft), ...requiredFixes(draft)]) (draft.findings[id] as CycleFinding).state = 'overruled';
  draft.state = 'human-decided';
  return { cycle: draft };
}

function startCycle(draft: ReviewCycleRecord, isFirst: boolean, rules: 2 | undefined, context: CycleContext): CycleResult {
  const marker = rules === 2 || isRules2(draft) ? { rules: 2 as const } : {};
  if (isFirst) return { cycle: { ...draft, ...marker } };
  if (draft.round_open && !context.damaged) throw roundConflict(`Round ${draft.rounds} is open. Record its verdicts or stop the rounds first.`);
  const next = { ...newCycle(draft.cycle + 1), ...marker };
  return context.damaged ? { cycle: next, abandoned: { ...draft, abandoned: true } } : { cycle: next };
}
// </decisions>

// ---- T18 and the entry point --------------------------------------------------------------------------------------

/**
 * T18: a consensus ends when its subject is proven to differ from the current one. For code only the epochs count,
 * so an unavailable tree alone changes nothing, and an earlier observed change still counts without a tree.
 */
export function settle(cycle: ReviewCycleRecord, context: Pick<CycleContext, 'type' | 'subject'>): ReviewCycleRecord {
  // <settle>
  if (cycle.state !== 'consensus' || cycle.subject === undefined) return cycle;
  const same = context.type === 'code' ? epochOf(cycle.subject) === epochOf(context.subject) : cycle.subject === context.subject;
  if (same) return cycle;
  const draft = structuredClone(cycle);
  if (draft.rounds < ROUND_LIMIT) draft.state = 'in-review';
  else escalate(draft, 'subject-changed');
  return draft;
  // </settle>
}

function transition(draft: ReviewCycleRecord, event: CycleEvent, context: CycleContext, isFirst: boolean): CycleResult {
  switch (event.kind) {
    case 'open': return open(draft, event, context);
    case 'record': return 'verdicts' in event ? recordPart(draft, event, context) : record(draft, event, context);
    case 'choose': return choose(draft, event, context);
    case 'stop': return stop(draft, event.verdicts ?? [], context);
    // <decisions>
    case 'decide': return decide(draft, event, context);
    case 'respond': return respond(draft, event, context);
    case 'confirm': confirmGate(draft, event.identity, context); return { cycle: draft };
    case 'advise-open': return adviseOpen(draft, event, context);
    case 'advise-record': return adviseRecord(draft, event);
    case 'approve': return approve(draft);
    case 'start-cycle': return startCycle(draft, isFirst, event.rules, context);
    // </decisions>
  }
}

/** Applies one event to the current cycle; undefined means that the review type has no cycle yet. */
export function applyCycleEvent(cycle: ReviewCycleRecord | undefined, event: CycleEvent, context: CycleContext): CycleResult {
  assertNotClosed(context);
  const draft = structuredClone(settle(cycle ?? newCycle(1), context));
  const result = transition(draft, event, context, cycle === undefined);
  return { ...result, cycle: settle(result.cycle, context) };
}

// ---- Follow-ups of all cycles of a review type --------------------------------------------------------------------

export const MAX_FOLLOW_UP_DECISIONS = 1_000;
const MAX_DIRECTED_FOLLOW_UPS = 1_000;

/** A required fix that settles a follow-up. */
export interface DirectedFix { readonly id: string; readonly from: string }
export interface ReviewEventResult extends CycleResult {
  readonly cycles: ReviewCycleRecord[];
  /** `follow-up`: the required fix of each directed follow-up, in order. */
  readonly followUpFixes?: readonly DirectedFix[];
  /** The follow-ups that the human accepted with this event. */
  readonly accepted?: readonly string[];
  /** `start-cycle`: the required fixes that the new cycle takes over. */
  readonly carried?: readonly DirectedFix[];
}

export const referenceOf = (cycle: Pick<ReviewCycleRecord, 'cycle'>, id: string): string => `c${cycle.cycle}:${id}`;

/** The state of the newest required fix of each follow-up. It decides about the follow-up. */
function newestFixes(cycles: readonly ReviewCycleRecord[]): Map<string, CycleFinding['state']> {
  // A later cycle comes after an earlier one, and a new ID comes after each older one.
  return new Map(cycles.flatMap(({ findings }) => Object.values(findings).flatMap(({ from, state }): Array<[string, CycleFinding['state']]> => (from ? [[from, state]] : []))));
}

/** Each follow-up with no decision, and each directed one whose newest required fix is open. */
export function pendingFollowUps(cycles: readonly ReviewCycleRecord[]): string[] {
  const fixes = newestFixes(cycles);
  return cycles.flatMap((cycle) => Object.entries(cycle.findings)
    .filter(([id, { state }]) => state === 'follow-up' || (state === 'directed' && fixes.get(referenceOf(cycle, id)) === 'required'))
    .map(([id]) => referenceOf(cycle, id)));
}
export const hasPendingFollowUp = (cycles: readonly ReviewCycleRecord[]): boolean => pendingFollowUps(cycles).length > 0;

/** A human decision against the newest fix also accepts its follow-up. */
function syncFollowUps(cycles: readonly ReviewCycleRecord[]): void {
  const fixes = newestFixes(cycles);
  for (const cycle of cycles) {
    for (const id of idsIn(cycle, 'directed')) {
      const state = fixes.get(referenceOf(cycle, id));
      if (state !== undefined && state !== 'required' && state !== 'fixed') (cycle.findings[id] as CycleFinding).state = 'accepted';
    }
  }
}

function nextDirectedId({ findings }: ReviewCycleRecord): string {
  return `H${Object.keys(findings).filter((id) => id.startsWith('H')).length + 1}`;
}

function addDirectedFix(cycle: ReviewCycleRecord, from: string, base: string, context: CycleContext): DirectedFix {
  const id = nextDirectedId(cycle);
  cycle.findings[id] = { by: 'human', owner: 'human', kind: 'directed', state: 'required', round: cycle.rounds, since: context.order, base, from };
  return { id, from };
}

/** Finds each named follow-up; the first wrong or repeated reference rejects the call. */
function namedFollowUps(cycles: readonly ReviewCycleRecord[], decisions: readonly FollowUpDecision[], type: ReviewType): Array<FollowUpDecision & { readonly reference: string; readonly target: CycleFinding }> {
  const current = cycles.at(-1) as ReviewCycleRecord;
  const { fix } = DECISIONS[type === 'code' ? 'code' : 'spec'];
  const seen = new Set<string>();
  return decisions.map((entry) => {
    const reference = entry.finding.includes(':') ? entry.finding : referenceOf(current, entry.finding);
    const [, cycle, id] = /^c([1-9]\d{0,5}):(F[1-9]\d{0,5})$/.exec(reference) ?? [];
    const target = cycles.find(({ cycle: number }) => String(number) === cycle)?.findings[id ?? ''];
    if (target?.state !== 'follow-up' || seen.has(reference)) throw invalid(`${entry.finding} is repeated or is not a follow-up without a decision. Use the references of the summary.`, { finding: entry.finding });
    if (entry.decision !== 'accepted' && entry.decision !== fix) throw invalid(`The decision for ${entry.finding} must be accepted or ${fix}.`, { finding: entry.finding });
    seen.add(reference);
    return { ...entry, reference, target };
  });
}

/** Reviewers approve a fix in these states later, so the runtime must be able to prove it. */
const REVIEWED_STATES: ReadonlySet<string> = new Set(['not-started', 'in-review', 'awaiting-choice']);

function decideFollowUps(cycles: ReviewCycleRecord[], decisions: readonly FollowUpDecision[], context: CycleContext): Pick<ReviewEventResult, 'followUpFixes'> {
  const cycle = cycles.at(-1);
  if (cycle?.round_open) throw roundConflict(`Round ${cycle.rounds} is open. Record its verdicts or stop the rounds first.`);
  if (!cycle || decisions.length === 0 || decisions.length > MAX_FOLLOW_UP_DECISIONS) throw invalid(`follow-up needs 1 to ${MAX_FOLLOW_UP_DECISIONS} decisions for follow-ups of this review.`);
  const named = namedFollowUps(cycles, decisions, context.type);
  const directed = named.filter(({ decision }) => decision !== 'accepted');
  if (directed.length + Object.values(cycle.findings).filter(({ from }) => from).length > MAX_DIRECTED_FOLLOW_UPS) {
    throw invalid(`A cycle has at most ${MAX_DIRECTED_FOLLOW_UPS} required fixes for follow-ups. Fix the first ones, and then send the rest.`);
  }
  for (const { decision, target } of named) target.state = decision === 'accepted' ? 'accepted' : 'directed';
  if (directed.length === 0) return {};
  if (cycle.state === 'consensus') {
    if (cycle.rounds < ROUND_LIMIT) cycle.state = 'in-review';
    else escalate(cycle, 'round-limit');
  }
  if (context.type === 'code' && context.content === UNAVAILABLE && REVIEWED_STATES.has(cycle.state)) {
    throw invalid('must-fix needs a git tree, because reviewers approve this fix later. Accept the follow-up, or decide personally.');
  }
  delete cycle.confirmation;
  return { followUpFixes: directed.map(({ reference }) => addDirectedFix(cycle, reference, context.content, context)) };
}

function acceptFollowUps(cycles: readonly ReviewCycleRecord[]): void {
  for (const cycle of cycles) for (const id of idsIn(cycle, 'follow-up')) (cycle.findings[id] as CycleFinding).state = 'accepted';
}

/** The directed fixes of the old cycle that no author fixed. Every other open work of that cycle ends. */
function carryFixes(old: ReviewCycleRecord, next: ReviewCycleRecord, context: CycleContext): DirectedFix[] {
  return requiredFixes(old).flatMap((id) => {
    const { from, base } = old.findings[id] as CycleFinding;
    return from ? [addDirectedFix(next, from, base, context)] : [];
  });
}

/** Applies one event to the last cycle of a review type, and keeps the follow-ups of every cycle in step with it. */
export function applyReviewEvent(before: readonly ReviewCycleRecord[], event: ReviewEvent, context: CycleContext): ReviewEventResult {
  const cycles = structuredClone(before) as ReviewCycleRecord[];
  const pending = pendingFollowUps(cycles);
  let result: Omit<ReviewEventResult, 'cycles' | 'cycle'>;
  if (event.kind === 'follow-up') {
    assertNotClosed(context);
    const last = cycles.at(-1);
    if (last) cycles[cycles.length - 1] = settle(last, context);
    result = decideFollowUps(cycles, event.decisions, context);
  } else {
    const old = cycles.at(-1);
    const { cycle, ...rest } = applyCycleEvent(old, event, context);
    const isNew = event.kind === 'start-cycle' && old !== undefined;
    if (isNew) cycles.splice(-1, 1, rest.abandoned ?? old, cycle);
    else cycles.splice(Math.max(0, cycles.length - 1), 1, cycle);
    const carried = isNew ? carryFixes(old, cycle, context) : [];
    if (event.kind === 'approve' || event.kind === 'confirm' || (event.kind === 'decide' && event.confirm)) acceptFollowUps(cycles);
    result = { ...rest, ...(carried.length > 0 ? { carried } : {}) };
  }
  syncFollowUps(cycles);
  const accepted = pending.filter((reference) => {
    const [cycle, id] = reference.slice(1).split(':') as [string, string];
    return cycles.find(({ cycle: number }) => String(number) === cycle)?.findings[id]?.state === 'accepted';
  });
  return { ...result, cycles, cycle: cycles.at(-1) as ReviewCycleRecord, ...(accepted.length > 0 ? { accepted } : {}) };
}
