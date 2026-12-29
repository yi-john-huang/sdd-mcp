import type { CycleFinding, CycleReviewer, FixRun, ReviewCycleRecord, ReviewType } from './ReviewGateState.js';
import { REVIEWER_NAME_PATTERN } from './ReviewGateState.js';
import { isIndependent, lostIndependence, normalizeModel, type KnownReviewer } from './ReviewerIndependence.js';
import { GovernanceError } from './WorkflowErrors.js';

/**
 * The rules of a review cycle. `applyCycleEvent` is pure: it returns the next cycle or throws a named error, and a
 * rejected event changes nothing. The transition numbers T1 to T18 are those of the design.
 *
 * A subject key binds each approval. For a spec phase it is `<revision>:<artifact SHA-256>`; for code it is
 * `<change identity>#<epoch>`, and an epoch never returns after an observed change.
 */

export const ROUND_LIMIT = 5;
export const MAX_ACTIVE_REVIEWERS = 4;
export const UNAVAILABLE = 'unavailable';
const MAX_REASON = 1_000;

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
export interface ChoiceEntry {
  readonly reviewer: string;
  readonly action: 'keep' | 'replace' | 'drop';
  readonly replacement?: KnownReviewer;
  readonly decisions?: readonly HumanDecision[];
}

export type CycleEvent =
  | { readonly kind: 'open'; readonly authorModels: readonly string[]; readonly reviewers?: readonly KnownReviewer[]; readonly responses: readonly AuthorResponse[] }
  | { readonly kind: 'record'; readonly entries: ReadonlyArray<{ readonly reviewer: string; readonly outcome: RecordedOutcome }> }
  | { readonly kind: 'choose'; readonly choice: 'continue'; readonly entries: readonly ChoiceEntry[] }
  | { readonly kind: 'choose'; readonly choice: 'decide' }
  | { readonly kind: 'stop' }
  | { readonly kind: 'decide'; readonly decisions: readonly HumanDecision[]; readonly directed: readonly string[]; readonly humanReview?: boolean; readonly confirm?: { readonly identity?: string } }
  | { readonly kind: 'respond'; readonly responses: readonly AuthorResponse[] }
  | { readonly kind: 'confirm'; readonly identity?: string }
  | { readonly kind: 'advise-open'; readonly model: string }
  | { readonly kind: 'advise-record'; readonly status: 'recorded' | 'failed' }
  | { readonly kind: 'approve' }
  | { readonly kind: 'start-cycle' };

export interface CycleResult {
  readonly cycle: ReviewCycleRecord;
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

const isBlockingKind = (kind: CycleFinding['kind']): boolean => kind === 'blocking' || kind === 'critical' || kind === 'important';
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

/** Each active reviewer with an open finding, with no valid approval for the subject, or with a lost independence. */
export function dueReviewers(cycle: ReviewCycleRecord, subject: string): string[] {
  const lost = lostReviewers(cycle);
  return activeReviewers(cycle).map(({ name }) => name).filter((name) => lost.includes(name) || cycle.approvals[name] !== subject || ownedOpenFindings(cycle, name).length > 0);
}

/** Consensus reads the subject of the round and never the tree, so a lost git repository cannot change it. */
export function hasConsensus(cycle: ReviewCycleRecord): boolean {
  const active = activeReviewers(cycle);
  return active.length > 0
    && lostReviewers(cycle).length === 0
    && active.every(({ name }) => cycle.subject !== undefined && cycle.approvals[name] === cycle.subject)
    && openFindings(cycle).length === 0
    && requiredFixes(cycle).length === 0;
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

function open(draft: ReviewCycleRecord, event: Extract<CycleEvent, { kind: 'open' }>, context: CycleContext): CycleResult {
  assertCanOpen(draft, context);
  if (draft.rounds > 0 && event.reviewers) throw invalid('Only round 1 names the reviewers. A human choice changes them later.');
  applyOpenResponses(draft, event.responses, context);
  if (draft.rounds === 0) draft.reviewers = firstReviewers(event.reviewers);
  draft.author_models = [...new Set([...draft.author_models, ...event.authorModels])];
  const lost = lostReviewers(draft);
  const dispatched = dueReviewers(draft, context.subject).filter((name) => !lost.includes(name));
  if (draft.rounds === 0 && lost.length > 0) throw invalid('Round 1 needs reviewers that are independent of the author.', { reviewers: lost });
  draft.rounds += 1;
  draft.subject = context.subject;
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

function applyVerdict(draft: ReviewCycleRecord, reviewer: string, outcome: Exclude<RecordedOutcome, 'unavailable'>, context: CycleContext): string[] {
  const subject = draft.subject as string;
  (draft.reviewers.find(({ name }) => name === reviewer) as CycleReviewer).last_verdict_round = draft.rounds;
  for (const { finding: id, answer } of outcome.answers) {
    const finding = draft.findings[id] as CycleFinding;
    delete finding.response;
    if (answer === 'maintained') Object.assign(finding, { since: context.order, base: contentOf(subject) });
    else finding.state = answer;
  }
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
}

function record(draft: ReviewCycleRecord, event: Extract<CycleEvent, { kind: 'record' }>, context: CycleContext): CycleResult {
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
    const reviewer = draft.reviewers.find((candidate) => candidate.name === name) as CycleReviewer;
    delete draft.approvals[name];
    reviewer.status = action === 'drop' ? 'dropped' : 'replaced';
    if (action === 'drop') {
      applyDecisions(draft, decisions ?? [], context);
      continue;
    }
    const { name: newName, provider, model } = replacement as KnownReviewer;
    for (const id of ownedOpenFindings(draft, name)) (draft.findings[id] as CycleFinding).owner = newName;
    draft.reviewers.push({ name: newName, ...(provider ? { provider } : {}), model, status: 'active', last_verdict_round: 0 });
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
  endRound(draft);
  delete draft.unavailable;
  for (const id of [...openFindings(draft), ...requiredFixes(draft)]) (draft.findings[id] as CycleFinding).state = 'overruled';
  draft.state = 'human-decided';
  return { cycle: draft };
}

function startCycle(draft: ReviewCycleRecord, isFirst: boolean, context: CycleContext): CycleResult {
  if (isFirst) return { cycle: draft };
  if (draft.round_open && !context.damaged) throw roundConflict(`Round ${draft.rounds} is open. Record its verdicts or stop the rounds first.`);
  const next = newCycle(draft.cycle + 1);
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
    case 'record': return record(draft, event, context);
    case 'choose': return choose(draft, event, context);
    case 'stop': stopRounds(draft); return { cycle: draft };
    // <decisions>
    case 'decide': return decide(draft, event, context);
    case 'respond': return respond(draft, event, context);
    case 'confirm': confirmGate(draft, event.identity, context); return { cycle: draft };
    case 'advise-open': return adviseOpen(draft, event, context);
    case 'advise-record': return adviseRecord(draft, event);
    case 'approve': return approve(draft);
    case 'start-cycle': return startCycle(draft, isFirst, context);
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
