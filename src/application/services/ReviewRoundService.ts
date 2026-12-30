import path from 'node:path';
import { inject, injectable, optional } from 'inversify';
import { z } from 'zod';
import type { Clock, FileSystemPort } from '../../domain/ports.js';
import { TYPES } from '../../infrastructure/di/types.js';
import { changedSinceRound, changeIdentityOf, codeRoundStart, codeSubject, NO_IDENTITY, pathLabels, subjectOf, type CodeSubject } from './CodeReviewSubject.js';
import { assertGatePhase, commitGateStep, gateGuide } from './GateCompletion.js';
import { redactGateText, redactIdentifier } from './GateSecretRules.js';
import { cycleGuide } from './GuideCatalog.js';
import {
  activeReviewers, applyReviewEvent, assertCanOpen, foreignFollowUps, isRules2, matchesOwed, newCycle, openFindings, ownedOpenFindings, owingReviewers, pendingFollowUps, referenceOf, replacements, requiredFixes, reviewMode, ROUND_LIMIT, settle, waitingReviewers,
  type AuthorResponse, type ChoiceEntry, type CycleContext, type CycleEvent, type CycleResult, type FollowUpDecision, type HumanDecision, type FallbackState, type HeldVerdict, type PartEntry, type Replacement, type ReviewEvent, type ReviewEventResult, type RecordedOutcome, type ReviewMode,
} from './ReviewCycle.js';
import {
  copiedFinding, prepareEvent, ReviewEventStore, splitList, type PreparedEvent, type ReviewEventPayload, type StoredEvent,
} from './ReviewEventStore.js';
import {
  assertGateRevision, currentCycle, mutateGates, REPORTED_REASONS, REVIEWER_NAME_PATTERN, type CycleFinding, type ReportedReason, type ReviewCycleRecord, type ReviewEventEntry, type ReviewEventKind, type ReviewGates, type ReviewType,
} from './ReviewGateState.js';
import { compareSections, isProvenChange, locator, partLabels, adviserHandoff, reviewerHandoff, sectionIndex, type Comparison, type Rules2Handoff, type SectionEntry } from './ReviewHandoff.js';
import { countLines, sectionList, sectionResolver, storedKey, type SectionStart } from './ReviewSections.js';
import {
  AUTHOR_SOURCES, lostIndependence, normalizeAuthors, selectReviewers, type AuthorEntry, type ExcludedReviewer, type KnownReviewer, type ReviewerCandidate, type ReviewerSelection,
} from './ReviewerIndependence.js';
import { MAX_RULES2_ADVICE_CHARACTERS, parseAdvice, parseRules2Verdict, parseVerdict, RULES2_LIMITS, type FindingFacts, type Rules2VerdictContext, type SpecVerdictFinding, type Verdict, type VerdictFinding, type VerdictOutcome, type VerdictSubject } from './ReviewVerdict.js';
import { serializeTreeBinding } from './TreeBindingCodec.js';
import { WorkflowEngineService, type GatedFeature } from './WorkflowEngineService.js';
import { GovernanceError } from './WorkflowErrors.js';

/**
 * The `sdd-review-round` tool. Each call is one locked change: it checks the stored records, applies one event of
 * `ReviewCycle`, writes the event files, and then writes the index in `spec.json`.
 */

export interface VerdictEntry {
  readonly reviewer: string;
  readonly verdict?: string;
  readonly unavailable?: string;
  /** Rules 2: why the reviewer gave no verdict. */
  readonly reason?: ReportedReason;
}

export interface ReviewRoundRequest {
  readonly projectRoot: string;
  readonly featureName: string;
  readonly type: ReviewType;
  readonly action: string;
  readonly expectedGateRevision?: number;
  readonly authors?: readonly AuthorEntry[];
  readonly reviewers?: readonly ReviewerCandidate[];
  /** `open` of round 1: the reviewer that replaces an unavailable one, one time in the cycle. */
  readonly fallback?: ReviewerCandidate;
  /** `open` of round 1: the time limit of each reviewer run of the cycle. */
  readonly timeLimitMinutes?: number;
  readonly responses?: readonly AuthorResponse[];
  readonly verdicts?: readonly VerdictEntry[];
  /** `choose`: go on with one entry for each unavailable reviewer, or let the human decide. */
  readonly choice?: 'continue' | 'decide';
  readonly entries?: ReadonlyArray<Omit<ChoiceEntry, 'decisions'>>;
  /** Decisions for findings: of a dropped reviewer in `choose`, of every open finding in `decide`, of follow-ups in `follow-up`. */
  readonly decisions?: ReadonlyArray<HumanDecision | (FollowUpDecision & Pick<HumanDecision, 'reason'>)>;
  /** `decide`: the text of each change that the human directs. */
  readonly directed?: readonly string[];
  /** `decide` for code: the human reviews the change because no reviewer round exists. */
  readonly humanReview?: boolean;
  /** `confirm`, and `decide` for code: the change identity that the human confirms, or `identity unavailable`. */
  readonly confirm?: string;
  /** `start-cycle`: the instruction of the human. */
  readonly instruction?: string;
}

/** Open work as the human needs it for a decision. */
export interface SummaryFinding {
  readonly id: string;
  readonly reviewer: string;
  readonly kind: CycleFinding['kind'];
  readonly state: CycleFinding['state'];
  readonly roundsOpen: number;
  readonly response?: { readonly response: string; readonly reason?: string; readonly cites?: string };
  /** At most 300 characters; `path` holds the full text. */
  readonly statement: string;
  readonly path?: string;
  /** Rules 2: why a finding of a fix review blocks. */
  readonly via?: CycleFinding['via'];
  readonly late?: true;
}
/** A late finding that did not block. It stays in the cycle that raised it, also after the decision of the human. */
export interface SummaryFollowUp {
  /** `c<cycle>:<ID>`. */
  readonly reference: string;
  readonly reviewer: string;
  readonly kind: CycleFinding['kind'];
  readonly place?: string;
  readonly statement: string;
  readonly path?: string;
  readonly round: number;
  readonly reason: NonNullable<CycleFinding['reason']>;
  readonly state: CycleFinding['state'];
  /** The human must still decide, or the author must still fix it. */
  readonly pending: boolean;
  readonly possibleMatch?: readonly string[];
  readonly confirmedBy?: readonly string[];
}
/** Rules 2: how the runtime counts a verdict, and why this can differ from what the reviewer sent. */
interface CountedResult { readonly counted?: 'approve' | 'reject'; readonly marks?: readonly string[] }
export interface RoundSummary {
  readonly escalation?: ReviewCycleRecord['escalation'];
  readonly findings: readonly SummaryFinding[];
  readonly suggestions: ReadonlyArray<{ readonly id: string; readonly reviewer: string; readonly kind: CycleFinding['kind']; readonly statement: string; readonly response?: string }>;
  readonly results: ReadonlyArray<{ readonly round: number; readonly reviewer: string; readonly provider?: string; readonly model?: string; readonly result: 'approve' | 'reject' | 'unavailable'; readonly detail?: string; readonly mode?: ReviewMode } & CountedResult>;
  /** The follow-ups of all cycles of the review type, when one of them has the rules 2. */
  readonly followUps?: readonly SummaryFollowUp[];
  /** Rules 2: the automatic replacement of the cycle, when there was one. */
  readonly replacements?: readonly Replacement[];
  /** Rules 2: the verdicts that an open round holds. Their findings have no cycle ID yet. */
  readonly held?: ReadonlyArray<{ readonly reviewer: string; readonly findings: number }>;
  /** Rules 2: the active reviewers with no complete full review. */
  readonly notComplete?: readonly string[];
  /** Fixes whose change the runtime could not prove. The human reviews each one before the confirmation. */
  readonly changeNotProven?: ReadonlyArray<{ readonly id: string; readonly reviewer: string; readonly statement: string }>;
  /** The third-model run of the cycle, when there was one. */
  readonly advice?: Exclude<ReviewCycleRecord['advice'], 'none'>;
  readonly positions?: ReadonlyArray<{ readonly finding: string; readonly position: string; readonly reason: string }>;
}

export interface ReviewRoundResult extends Partial<RoundSummary> {
  readonly featureName: string;
  readonly type: ReviewType;
  readonly cycle: number;
  readonly round: number;
  readonly limit: number;
  readonly state: ReviewCycleRecord['state'];
  readonly roundOpen: boolean;
  readonly openFindings: number;
  readonly requiredFixes: number;
  readonly gateRevision: number;
  readonly guide: string;
  /** Only when the server runs with a moved clock, so that a use outside a test is visible. */
  readonly clockOffsetMs?: number;
  /** `code` only: what a human confirmation of the current content names. */
  readonly changeIdentity?: string;
  /** `code` only: this call completed the feature. */
  readonly completed?: true;
  readonly handoffs?: ReadonlyArray<{ readonly reviewer: string; readonly provider?: string; readonly model: string; readonly deadline?: string; readonly text: string }>;
  readonly excluded?: readonly ExcludedReviewer[];
  /** Rules 2: whether the fallback can replace a reviewer, and the replacement of this call. */
  readonly fallback?: FallbackState;
  readonly replacement?: CycleResult['replacement'];
  /** Rules 2: the reviewers that owe an entry, and the ones that wait for the human choice. */
  readonly owing?: readonly string[];
  readonly waiting?: ReturnType<typeof waitingReviewers>;
  readonly verdicts?: ReadonlyArray<{ readonly reviewer: string; readonly status: 'approve' | 'reject' | 'unavailable'; readonly code?: string; readonly detail?: string; readonly reason?: string; readonly findings?: readonly string[]; readonly held?: true } & CountedResult>;
}

/** What the records of an open rules-2 round say. */
interface RoundRecords { readonly input: ReviewEventPayload<'input'>; readonly reviewers: readonly InputReviewer[]; readonly held: readonly HeldVerdict[] }

/** The current revision of a spec phase. Revision 0 means that nothing was submitted; the human can still stop the rounds. */
interface SpecSubject { readonly revision: number; readonly sha256: string; readonly path: string }

/** What the reviewers of one round read, for a spec phase or for code. */
interface RoundMaterial {
  readonly verdictSubject: VerdictSubject;
  /** The fields of the input record that only this review type has. */
  readonly input: Partial<ReviewEventPayload<'input'>>;
  /** For code: every changed file of the feature. */
  readonly paths?: readonly string[];
  /** Rules 2: the text of a spec that has no section index. The round stores its complete section list. */
  readonly unindexed?: string;
  /** The artifact, or for code the list of changed files; relative to the folder of the feature. */
  subjectPath(changesFile: string | undefined): string;
  compare(previous: ReviewEventPayload<'input'>): Promise<Comparison>;
  labels(parts: readonly string[]): string[];
}

/** One locked call with everything that its action needs. */
interface Call {
  readonly request: ReviewRoundRequest;
  readonly feature: GatedFeature;
  readonly store: ReviewEventStore;
  readonly cycle: ReviewCycleRecord | undefined;
  readonly context: CycleContext;
  /** For a spec phase; `content` is the text that the reviewers read, for `open` only. */
  readonly spec?: SpecSubject & { readonly content: string };
  /** For the type `code`. */
  readonly code?: CodeSubject;
  /** A stored record of the current cycle is missing or changed. Only a new cycle can go on. */
  readonly damaged: boolean;
  /** The time of the stored records of this call. */
  readonly at: string;
}

/** The strict form of each list. The rules of the cycle own the limits of a reason, so that a rejection names the finding. */
const looseText = z.string().max(20_000);
const label = z.string().min(1).max(200);
const reviewerForm = z.object({ name: label, provider: label.optional(), model: label.optional() }).strict();
const LISTS = {
  authors: z.array(z.object({ model: label, source: z.enum(AUTHOR_SOURCES) }).strict()),
  reviewers: z.array(reviewerForm),
  fallback: reviewerForm.extend({ name: z.string().regex(REVIEWER_NAME_PATTERN) }),
  responses: z.array(z.object({ finding: label, response: z.enum(['fixed', 'disputed', 'applied', 'declined', 'listed']), reason: looseText.optional(), cites: looseText.optional() }).strict()),
  verdicts: z.array(z.object({ reviewer: label, verdict: z.string().optional(), unavailable: looseText.min(1).optional(), reason: z.enum(REPORTED_REASONS).optional() }).strict()),
  entries: z.array(z.object({ reviewer: label, action: z.enum(['keep', 'replace', 'drop']), replacement: reviewerForm.required({ model: true }).optional() }).strict()),
  decisions: z.array(z.object({ finding: label, decision: z.enum(['overruled', 'must-change', 'must-fix', 'accept-risk', 'false-positive', 'accepted']), reason: looseText.optional() }).strict()),
} as const;

/** Rejects an unknown key or a wrong type in a list or an entry, before anything is read or written. */
function assertLists(request: ReviewRoundRequest): void {
  for (const [name, form] of Object.entries(LISTS) as Array<[keyof typeof LISTS, z.ZodTypeAny]>) {
    const parsed = form.optional().safeParse(request[name]);
    if (parsed.success) continue;
    const issue = parsed.error.issues[0];
    throw new GovernanceError('InvalidParams', `The field ${[name, ...(issue?.path ?? [])].join('.')} is not valid. Use the form that the tool describes.`, { problem: issue?.message });
  }
}

/** The index and the results show a name, a provider, and a model as they are, so none of them can hold a secret. */
function assertNoCredential(request: ReviewRoundRequest): void {
  const people = { fallback: request.fallback && [request.fallback], authors: request.authors, reviewers: request.reviewers, entries: request.entries, verdicts: request.verdicts };
  for (const [list, items] of Object.entries(people)) {
    for (const [index, item] of (items ?? []).entries()) {
      const { replacement, ...own } = item as Readonly<Record<string, unknown>>;
      const fields = { ...own, ...Object.fromEntries(Object.entries(replacement ?? {}).map(([key, value]) => [`replacement.${key}`, value])) } as Record<string, unknown>;
      const field = Object.keys(fields).find((key) => IDENTIFIER_FIELD.test(key) && typeof fields[key] === 'string' && redactIdentifier(fields[key] as string).count > 0);
      if (field) throw invalid(`The field ${list}.${index}.${field} contains a credential. Remove it, then send the call again.`);
    }
  }
}
const IDENTIFIER_FIELD = /(?:^|\.)(?:name|provider|model|reviewer)$/;

type ApprovablePhase = Exclude<ReviewType, 'code'>;
type RecordedAnswers = Exclude<RecordedOutcome, 'unavailable'>['answers'];

const findingKind = (finding: VerdictFinding): Exclude<RecordedOutcome, 'unavailable'>['findings'][number] => ('severity' in finding
  ? { kind: finding.severity, behavioral: finding.behavioral }
  : { kind: (finding as SpecVerdictFinding).class });

const invalid = (message: string): GovernanceError => new GovernanceError('InvalidParams', message);
type Extra = Partial<Pick<ReviewRoundResult, 'handoffs' | 'excluded' | 'verdicts' | 'fallback' | 'replacement' | 'owing' | 'waiting'> & RoundSummary>;
/** The length of a statement in a summary; the record holds the rest. */
const SUMMARY_CHARACTERS = 300;
type InputReviewer = ReviewEventPayload<'input'>['reviewers'][number];
type OpenFinding = InputReviewer['findings'][number];
type Statement = Pick<OpenFinding, 'place' | 'statement' | 'proposed_change'>;
type StoredStatement = Statement & {
  /** Absent when the record is damaged. */
  readonly file?: string;
  /** Rules 2: who said it in the record, and with which ID. */
  readonly source?: { readonly file: string; readonly reviewer: string; readonly id: string };
};
/** Adds a record to a call and returns its file name. */
type AddRecord = <K extends ReviewEventKind>(kind: K, payload: ReviewEventPayload<K>) => string;
type Handoff = NonNullable<ReviewRoundResult['handoffs']>[number];
/** What the handoff of one reviewer needs next to its entry in the round record. */
interface Assignment { readonly entry: InputReviewer; readonly comparison: Comparison; readonly findings: readonly string[]; readonly rules2?: Rules2Handoff }

const eventsOf = <K extends ReviewEventKind>(cycle: ReviewCycleRecord, kind: K): Array<ReviewEventEntry & { kind: K }> =>
  cycle.events.filter((event): event is ReviewEventEntry & { kind: K } => event.kind === kind);

/** One form for the findings of both review types, so that a round record shows them in the same way. */
function statementOf(finding: VerdictFinding): Statement {
  if ('severity' in finding) {
    const { path: file, line, trigger, impact, evidence, reproduction, fix } = finding;
    // A late finding of a rules-2 cycle can have any JSON value here. Only a text is a reproduction.
    const steps = typeof reproduction === 'string' && reproduction !== '' ? [`Reproduction: ${reproduction}`] : [];
    return { place: `${file}:${line}`, statement: [`Trigger: ${trigger}`, `Impact: ${impact}`, `Evidence: ${evidence}`, ...steps].join('\n'), proposed_change: fix };
  }
  const { location, statement, proposed_change } = finding as SpecVerdictFinding;
  return { place: location, statement, proposed_change };
}

const SYSTEM_CLOCK: Clock = { offsetMs: 0, now: () => new Date() };

@injectable()
export class ReviewRoundService {
  constructor(
    @inject(TYPES.WorkflowEngineService) private readonly engine: WorkflowEngineService,
    @inject(TYPES.FileSystemPort) private readonly fileSystem: FileSystemPort,
    @inject(TYPES.Clock) @optional() private readonly clock: Clock = SYSTEM_CLOCK,
  ) {}

  async execute(request: ReviewRoundRequest): Promise<ReviewRoundResult> {
    const actions: Readonly<Record<string, (call: Call) => Promise<ReviewRoundResult>>> = {
      open: (call) => this.open(call),
      record: (call) => this.record(call),
      choose: (call) => this.choose(call),
      stop: (call) => this.stop(call),
      decide: (call) => this.decide(call),
      'follow-up': (call) => this.followUp(call),
      respond: (call) => this.respond(call),
      confirm: (call) => this.confirm(call),
      'advise-open': (call) => this.adviseOpen(call),
      'advise-record': (call) => this.adviseRecord(call),
      'start-cycle': (call) => this.startCycle(call),
      summary: (call) => this.summary(call),
    };
    const action = Object.hasOwn(actions, request.action) ? actions[request.action] : undefined;
    assertLists(request);
    assertNoCredential(request);
    if (!action) throw invalid(`The action ${request.action} is not known. Use one of ${Object.keys(actions).join(', ')}.`);
    return this.engine.withGatedFeature(request, async (feature) => action(await this.prepare(request, feature)));
  }

  /** Applies an event to the current cycle, and keeps the follow-ups of every cycle of this review type in step with it. */
  private apply({ feature, request: { type }, context }: Call, event: ReviewEvent): ReviewEventResult {
    return applyReviewEvent(feature.gates.cycles[type] ?? [], event, context);
  }

  /** Reads the current subject and checks the stored records of the current cycle, before any change. */
  private async prepare(request: ReviewRoundRequest, feature: GatedFeature): Promise<Call> {
    if (request.action !== 'summary') {
      assertGateRevision(feature.gates, request.expectedGateRevision);
      if (request.type === 'code') assertGatePhase(feature);
    }
    const content = request.action === 'open' && request.type !== 'code' ? await this.reviewableArtifact(request.type, feature) : '';
    const cycle = currentCycle(feature.gates, request.type);
    const store = new ReviewEventStore(this.fileSystem, feature.featureRoot);
    const damaged = await this.isDamaged(store, cycle, request.action === 'start-cycle');
    const shared = { request, feature, store, cycle, damaged, at: this.clock.now().toISOString() };
    const order = feature.gates.revision + 1;
    if (request.type === 'code') {
      const code = await codeSubject(this.engine.changeSource(feature.projectRoot), this.fileSystem, feature);
      const context: CycleContext = {
        type: 'code', order, now: shared.at, content: code.content, subject: code.subject, closed: feature.gates.completed !== undefined, damaged, implementationRevision: code.view.implementationRevision,
        ...(code.confirmProblem ? { confirmProblem: code.confirmProblem } : {}),
      };
      return { ...shared, code, context };
    }
    const record = feature.approvals[request.type];
    const spec = { revision: record.revision, sha256: record.artifactSha256 ?? 'none', path: this.projectPath(feature, `${request.type}.md`), content };
    return { ...shared, spec, context: { type: request.type, order, now: shared.at, content: String(spec.revision), subject: `${spec.revision}:${spec.sha256}`, closed: record.approved, damaged } };
  }

  /** A damaged record stops every action except a new cycle. */
  private async isDamaged(store: ReviewEventStore, cycle: ReviewCycleRecord | undefined, tolerate: boolean): Promise<boolean> {
    if (!cycle) return false;
    try {
      await store.check(cycle);
      return false;
    } catch (error) {
      if (tolerate && error instanceof GovernanceError && error.code === 'ReviewRoundConflict') return true;
      throw error;
    }
  }

  /** A reviewer reads only a submitted revision that passed validation and did not change since. */
  private async reviewableArtifact(phase: ApprovablePhase, feature: GatedFeature): Promise<string> {
    const record = feature.approvals[phase];
    if (!record.generated) throw new GovernanceError('PhaseNotApproved', `${phase} has not been submitted. Submit the phase artifact before its review.`);
    if (record.validation.status === 'failed') throw new GovernanceError('PhaseValidationFailed', `${phase} did not pass validation. Fix the listed blockers and submit the phase again.`, { blockers: record.validation.blockers });
    return feature.readArtifact(phase);
  }

  /** A path for an agent that works in the project folder. */
  private projectPath(feature: GatedFeature, file: string): string {
    return path.posix.join('.spec/specs', feature.featureName, file);
  }

  // ---- open -------------------------------------------------------------------------------------------------------

  private async open(call: Call): Promise<ReviewRoundResult> {
    const { request, cycle, context, feature } = call;
    assertCanOpen(cycle, context);
    const first = !cycle || cycle.rounds === 0;
    // A cycle with a round of an earlier version keeps the rules of that version.
    const rules2 = first || isRules2(cycle);
    const material = call.code ? await this.codeMaterial(call.code, feature) : this.specMaterial(call.spec as NonNullable<Call['spec']>, feature, rules2);
    const authors = normalizeAuthors(request.authors ?? []);
    const { event, excluded } = this.openEvent(request, first, authors.map(({ normalized }) => normalized));
    const result = this.apply(call, { ...event, ...(first && rules2 ? { rules: 2 as const } : {}) });
    const { events, handoffs } = await this.openRecords(call, result, material, authors);
    const lost = lostIndependence(activeReviewers(result.cycle) as KnownReviewer[], result.cycle.author_models);
    const lostNow = activeReviewers(result.cycle).filter(({ name }) => lost.includes(name)).map(({ name, model }): ExcludedReviewer => ({ name, model, reason: 'not independent', detail: 'it has the model of an author' }));
    return this.commit(call, result, events, { handoffs, excluded: [...excluded, ...lostNow], ...(rules2 ? this.roundExtra(result) : {}) });
  }

  /** What each result of an open rules-2 round shows, so that the parent needs no status call. */
  private roundExtra({ cycle, fallback, replacement }: CycleResult): Extra {
    return { ...(fallback ? { fallback } : {}), ...(replacement ? { replacement } : {}), owing: owingReviewers(cycle), waiting: waitingReviewers(cycle) };
  }

  /** Round 1 selects the independent reviewers. A later round must name none, and the cycle rejects them. */
  private openEvent({ reviewers, responses = [], fallback, timeLimitMinutes }: ReviewRoundRequest, first: boolean, authorModels: readonly string[]): { event: Extract<CycleEvent, { kind: 'open' }>; excluded: readonly ExcludedReviewer[] } {
    const event = { kind: 'open' as const, authorModels, responses, ...(fallback ? { fallback } : {}), ...(timeLimitMinutes === undefined ? {} : { timeLimitMinutes }) };
    if (!first) return { event: { ...event, ...(reviewers ? { reviewers: reviewers as KnownReviewer[] } : {}) }, excluded: [] };
    if (!reviewers) throw invalid('Round 1 needs reviewers with a name and a model.');
    const { independent, excluded } = this.select(reviewers, authorModels, fallback !== undefined);
    return { event: { ...event, reviewers: independent }, excluded };
  }

  /** With a fallback, round 1 can start with no independent candidate. The cycle then checks the fallback. */
  private select(candidates: readonly ReviewerCandidate[], authorModels: readonly string[], hasFallback: boolean): ReviewerSelection {
    try {
      return selectReviewers(candidates, authorModels);
    } catch (error) {
      if (!hasFallback || !(error instanceof GovernanceError) || error.code !== 'NoIndependentReviewer') throw error;
      return { independent: [], excluded: error.details?.excluded as ExcludedReviewer[] };
    }
  }

  /** The records of a new round, and the text for each reviewer that runs. */
  private async openRecords(call: Call, { cycle, replacement }: CycleResult, material: RoundMaterial, authors: ReviewEventPayload<'input'>['authors']): Promise<{ events: PreparedEvent[]; handoffs: Handoff[] }> {
    const events: PreparedEvent[] = [];
    const add: AddRecord = (kind, payload) => {
      const event = this.event(call, cycle, kind, payload, events.length);
      events.push(event);
      return event.entry.file;
    };
    const { rounds: round, round_open: isOpen } = cycle;
    const changesFile = material.paths ? add('changes', { scope: 'feature', round, paths: [...material.paths] }) : undefined;
    const { reviewers, lists } = isRules2(cycle)
      ? await this.rules2Lists(call, cycle, material, add)
      : { reviewers: await this.assignments(call, cycle, material, add), lists: { responses: [...call.request.responses ?? []] } };
    const inputFile = add('input', {
      round, subject: call.context.subject, authors, reviewers: reviewers.map(({ entry }) => entry), ...lists, ...material.input,
      ...(changesFile ? { changes_file: changesFile } : {}), ...(isOpen ? {} : { incomplete: true as const }),
    });
    const subjectPath = material.subjectPath(changesFile);
    const entry = reviewers.find((reviewer) => reviewer.entry.name === replacement?.reviewer)?.entry;
    const replacementFile = replacement && entry ? add('replacement', { round, replaced: replacement.replaced, reason: replacement.reason, at: call.at, reviewer: entry }) : undefined;
    const handoffOf = (reviewer: Assignment): Handoff => (replacementFile && reviewer.entry === entry
      ? this.handoff(call, round, material, { ...reviewer, rules2: { ...reviewer.rules2 as Rules2Handoff, replaces: (replacement as Replacement).replaced }, subjectPath, inputFile: replacementFile })
      : this.handoff(call, round, material, { ...reviewer, subjectPath, inputFile }));
    return { events, handoffs: reviewers.filter(({ entry: { dispatch } }) => dispatch === 'sent').map(handoffOf) };
  }

  private handoff({ request, feature, code }: Call, round: number, material: Pick<RoundMaterial, 'verdictSubject' | 'labels'>, { entry, comparison, findings, rules2, subjectPath, inputFile }: Assignment & { subjectPath: string; inputFile: string }): Handoff {
    const file = (name: string): string => this.projectPath(feature, name);
    return {
      reviewer: entry.name, ...(entry.provider ? { provider: entry.provider } : {}), model: entry.model, ...(entry.deadline ? { deadline: entry.deadline } : {}),
      text: reviewerHandoff({
        featureName: request.featureName, reviewer: entry.name, type: request.type, round, subject: material.verdictSubject, subjectPath: file(subjectPath), inputPath: file(inputFile),
        findings, comparison, ...(rules2 ? { rules2 } : {}), changedLabels: comparison.status === 'available' ? material.labels(comparison.parts) : [],
        ...(entry.changes_file ? { changesPath: file(entry.changes_file) } : {}), ...(code ? { requirementsPath: file('requirements.md'), tasksPath: file('tasks.md') } : {}),
      }),
    };
  }

  private specMaterial({ revision, sha256, path: artifactPath, content }: NonNullable<Call['spec']>, { approvals }: GatedFeature, rules2: boolean): RoundMaterial {
    const index = rules2 ? sectionIndex(content, storedKey) : sectionIndex(content);
    const earlier = Object.fromEntries((['requirements', 'design'] as const).flatMap((phase) => (approvals[phase].approved && approvals[phase].artifactSha256 ? [[phase, approvals[phase].artifactSha256]] : [])));
    return {
      ...(rules2 && !index ? { unindexed: content } : {}), verdictSubject: { revision, artifact_sha256: sha256 },
      input: { artifact: { path: artifactPath, revision, sha256 }, ...(index ? { section_index: index } : {}), ...(rules2 ? { lines: countLines(content), earlier } : {}) },
      subjectPath: () => path.posix.basename(artifactPath), compare: async (previous) => compareSections(previous.section_index as SectionEntry[] | undefined, index), labels: (parts) => partLabels(parts, index),
    };
  }

  private async codeMaterial(code: CodeSubject, { gates }: GatedFeature): Promise<RoundMaterial> {
    const { tree, paths } = await codeRoundStart(code, gates);
    return {
      verdictSubject: { change_identity: code.content }, input: { tree: serializeTreeBinding(tree) }, paths,
      subjectPath: (changesFile) => changesFile as string, compare: (previous) => changedSinceRound(code, previous.tree), labels: pathLabels,
    };
  }

  /**
   * What each active reviewer gets in this round: its open findings, and what changed since its last valid verdict.
   * For code, the changed files are in a file of their own, and reviewers with the same last round share it.
   */
  private async assignments(call: Call, cycle: ReviewCycleRecord, material: RoundMaterial, add: AddRecord): Promise<Assignment[]> {
    const statements = await this.statements(call.store, cycle);
    const responses = new Map((call.request.responses ?? []).map((response) => [response.finding, response]));
    const compared = new Map<number, { comparison: Comparison; fields: Pick<InputReviewer, 'changed' | 'changes_file'> }>();
    for (const last of new Set(activeReviewers(cycle).map(({ last_verdict_round: round }) => round))) {
      const comparison = await this.compareSince(call.store, cycle, last, material);
      const parts = comparison.status === 'available' ? comparison.parts : undefined;
      const fields = parts && call.code && parts.length > 0 ? { changes_file: add('changes', { scope: 'since-round', round: cycle.rounds, since_round: last, paths: [...parts] }) } : parts ? { changed: [...parts] } : {};
      compared.set(last, { comparison, fields });
    }
    return activeReviewers(cycle).map(({ name, provider, model, last_verdict_round: last }) => {
      const { comparison, fields } = compared.get(last) as { comparison: Comparison; fields: Pick<InputReviewer, 'changed' | 'changes_file'> };
      return {
        comparison, findings: ownedOpenFindings(cycle, name),
        entry: {
          name, ...(provider ? { provider } : {}), model, dispatch: this.dispatchOf(cycle, name), first: last === 0,
          findings: ownedOpenFindings(cycle, name).map((id): OpenFinding => {
            const { by, kind, round } = cycle.findings[id] as CycleFinding;
            const { response, reason, cites } = responses.get(id) as AuthorResponse;
            const { place, statement, proposed_change } = statements.get(id) as StoredStatement;
            return { id, by, kind, round, ...(place ? { place } : {}), statement, ...(proposed_change ? { proposed_change } : {}), response, ...(reason === undefined ? {} : { reason }), ...(cites === undefined ? {} : { cites }) };
          }),
          comparison: comparison.status, ...fields,
        },
      };
    });
  }

  private dispatchOf(cycle: ReviewCycleRecord, name: string): InputReviewer['dispatch'] {
    if (cycle.dispatched?.includes(name)) return 'sent';
    return [...(cycle.excluded ?? []), ...(cycle.unavailable ?? [])].includes(name) ? 'not-independent' : 'carried-over';
  }

  /** Adds one record for each part of a long list. An empty list has no record. */
  private addParts<T>(items: readonly T[], write: (part: number, items: T[]) => string): string[] {
    return splitList(items).map((part, index) => write(index + 1, part));
  }

  /**
   * The records of a rules-2 round. Each long list is in records of its own, and the entry of a reviewer names them.
   * Reviewers with the same last round share the record of the changed parts, and all of them share the responses.
   */
  private async rules2Lists(call: Call, cycle: ReviewCycleRecord, material: RoundMaterial, add: AddRecord): Promise<{ reviewers: Assignment[]; lists: Pick<ReviewEventPayload<'input'>, 'rules' | 'responses' | 'response_files' | 'section_files'> }> {
    const { rounds: round } = cycle;
    const sectionFiles = material.unindexed === undefined ? undefined : this.addParts(sectionList(material.unindexed), (part, sections) => add('sections', { round, part, sections }));
    const responseFiles = this.addParts(call.request.responses ?? [], (part, responses) => add('responses', { round, part, responses }));
    const statements = await this.statements(call.store, cycle);
    const compared = new Map<number, { readonly comparison: Comparison; readonly file?: string }>();
    for (const last of new Set(activeReviewers(cycle).map(({ last_verdict_round: since }) => since))) {
      const comparison = await this.compareSince(call.store, cycle, last, material);
      const parts = comparison.status === 'available' ? comparison.parts : [];
      compared.set(last, { comparison, ...(parts.length > 0 ? { file: add('changes', { scope: 'since-round', round, since_round: last, paths: [...parts] }) } : {}) });
    }
    const listFiles = (reviewer: string, list: 'open' | 'follow-ups', ids: readonly string[]): string[] =>
      this.addParts(ids.map((id) => this.copyOf(cycle, id, statements)), (part, findings) => add('findings', { round, reviewer, list, part, findings }));
    const reviewers = activeReviewers(cycle).map((reviewer): Assignment => {
      const { name, provider, model, last_verdict_round: last } = reviewer;
      const { comparison, file } = compared.get(last) as { comparison: Comparison; file?: string };
      const mode = reviewMode(reviewer, comparison.status);
      const dispatch = this.dispatchOf(cycle, name);
      const isSent = dispatch === 'sent';
      const [findings, followUps] = isSent ? [ownedOpenFindings(cycle, name), foreignFollowUps(cycle, name)] : [[], []];
      return {
        comparison, findings, rules2: { mode, followUps: followUps.length > 0, matches: matchesOwed(cycle, name) },
        entry: {
          name, ...(provider ? { provider } : {}), model, dispatch, first: last === 0, findings: [], comparison: comparison.status, ...(file ? { changes_file: file } : {}), line: reviewer.line as number, mode, limits: { ...RULES2_LIMITS[mode] },
          ...cycle.runs?.[name], open_files: listFiles(name, 'open', findings), follow_up_files: listFiles(name, 'follow-ups', followUps), response_files: isSent ? responseFiles : [],
        },
      };
    });
    return { reviewers, lists: { rules: 2, responses: [], response_files: responseFiles, ...(sectionFiles ? { section_files: sectionFiles } : {}) } };
  }

  private copyOf(cycle: ReviewCycleRecord, id: string, statements: ReadonlyMap<string, StoredStatement>): ReturnType<typeof copiedFinding> {
    const { by, kind, round } = cycle.findings[id] as CycleFinding;
    const { place, statement, proposed_change, source } = statements.get(id) as StoredStatement;
    return copiedFinding({ id, by, kind, round, ...(place === undefined ? {} : { place }), statement, ...(proposed_change === undefined ? {} : { proposed_change }) }, source as NonNullable<StoredStatement['source']>);
  }

  /** What each finding says and in which record it is, from the verdicts and the decisions of the cycle. */
  private async statements(store: ReviewEventStore, cycle: ReviewCycleRecord): Promise<Map<string, StoredStatement>> {
    const statements = new Map<string, StoredStatement>(isRules2(cycle) ? await this.classifiedStatements(store, cycle) : []);
    for (const entry of eventsOf(cycle, 'verdicts')) {
      for (const { verdict, ids } of (await store.read(entry)).data.entries) {
        const findings = (verdict?.findings ?? []) as VerdictFinding[];
        Object.keys(ids ?? {}).forEach((id, position) => statements.set(id, { ...statementOf(findings[position] as VerdictFinding), file: entry.file }));
      }
    }
    for (const entry of eventsOf(cycle, 'decision')) {
      for (const { id, text } of (await store.read(entry)).data.directed) if (id && text) statements.set(id, { statement: text, file: entry.file });
    }
    return statements;
  }

  /** A required fix of a follow-up says what the follow-up says. */
  private async fixStatements({ store, feature, request: { type } }: Call, cycle: ReviewCycleRecord): Promise<Array<[string, StoredStatement]>> {
    const fixes = Object.entries(cycle.findings).flatMap(([id, { from }]) => (from ? [{ id, from }] : []));
    if (fixes.length === 0) return [];
    const followUps = new Map((await this.followUps(store, feature.gates.cycles[type] ?? [])).map((followUp) => [followUp.reference, followUp.said]));
    return fixes.map(({ id, from }) => [id, followUps.get(from) ?? { statement: from }]);
  }

  /** Each follow-up of the cycles with its text. When its record is damaged, the text is the reference. */
  private async followUps(store: ReviewEventStore, cycles: readonly ReviewCycleRecord[]): Promise<Array<{ readonly reference: string; readonly cycle: ReviewCycleRecord; readonly finding: CycleFinding; readonly said: StoredStatement }>> {
    const all = await Promise.all(cycles.filter(isRules2).map(async (cycle) => {
      const statements = new Map(await this.classifiedStatements(store, cycle).catch(() => []));
      return Object.entries(cycle.findings).filter(([, { reason }]) => reason !== undefined).map(([id, finding]) => {
        const reference = referenceOf(cycle, id);
        return { reference, cycle, finding, said: statements.get(id) ?? { statement: reference } };
      });
    }));
    return all.flat();
  }

  /** Rules 2: the `outcome` record of a round has the cycle IDs, and the `verdicts` record that it names has the text. */
  private async classifiedStatements(store: ReviewEventStore, cycle: ReviewCycleRecord): Promise<Array<[string, StoredStatement]>> {
    const statements: Array<[string, StoredStatement]> = [];
    const stored = new Map<string, ReviewEventPayload<'verdicts'>['entries']>();
    for (const entry of eventsOf(cycle, 'verdicts')) stored.set(entry.file, (await store.read(entry)).data.entries);
    for (const entry of eventsOf(cycle, 'outcome')) {
      for (const { reviewer, file, findings } of (await store.read(entry)).data.entries) {
        const said = stored.get(file)?.find((candidate) => candidate.reviewer === reviewer)?.verdict?.findings as VerdictFinding[];
        for (const { id, position } of findings) {
          const finding = said[position] as VerdictFinding;
          const { place, ...texts } = statementOf(finding);
          statements.push([id, { ...texts, place: 'severity' in finding ? place : storedKey(place as string), file, source: { file, reviewer, id: String(finding.id) } }]);
        }
      }
    }
    return statements;
  }

  private async compareSince(store: ReviewEventStore, cycle: ReviewCycleRecord, round: number, material: RoundMaterial): Promise<Comparison> {
    if (round === 0) return { status: 'none' };
    // Each round has one input record, so the record of round n is the nth one.
    const { data } = await store.read(eventsOf(cycle, 'input')[round - 1] as ReviewEventEntry & { kind: 'input' });
    // The same subject has no change, also when a spec is above the limits of the section index.
    return isRules2(cycle) && data.subject === cycle.subject ? { status: 'available', parts: [] } : material.compare(data);
  }

  /** The comparison that the round stored for a reviewer; a long list is in its own record. */
  private async storedComparison(store: ReviewEventStore, cycle: ReviewCycleRecord, { comparison, changed, changes_file: file }: InputReviewer): Promise<Comparison> {
    if (comparison !== 'available') return { status: comparison };
    const entry = file === undefined ? undefined : eventsOf(cycle, 'changes').find((event) => event.file === file);
    return { status: 'available', parts: entry ? (await store.read(entry)).data.paths : changed ?? [] };
  }

  // ---- record -----------------------------------------------------------------------------------------------------

  private async record(call: Call): Promise<ReviewRoundResult> {
    const { request, cycle } = call;
    const entries = request.verdicts ?? [];
    if (entries.some(({ verdict, unavailable }) => (verdict === undefined) === (unavailable === undefined))) {
      throw invalid('Each verdicts entry needs a reviewer and either its verdict text or the reason that it is unavailable.');
    }
    if (isRules2(cycle)) return this.recordRules2(call, cycle as ReviewCycleRecord, entries);
    if (entries.some(({ reason }) => reason !== undefined)) throw invalid('This cycle started with earlier rules, so a verdicts entry has no reason field. Send the text in unavailable only.');
    const outcomes = cycle?.round_open ? await this.readVerdicts(call, cycle, entries) : new Map<string, VerdictOutcome>();
    const result = this.apply(call, {
      kind: 'record', entries: entries.map(({ reviewer }) => ({ reviewer, outcome: this.outcomeOf(outcomes.get(reviewer)) })),
    });

    const stored = entries.map(({ reviewer, unavailable }): ReviewEventPayload<'verdicts'>['entries'][number] => {
      const outcome = outcomes.get(reviewer);
      if (outcome?.ok === true) {
        const ids = result.newFindings?.[reviewer] ?? [];
        return { reviewer, status: 'valid', verdict: outcome.verdict.raw, ids: Object.fromEntries(ids.map((id, position) => [id, redactGateText((outcome.verdict.findings[position] as { id: string }).id).text.slice(0, 100)])) };
      }
      if (outcome?.ok === false) return { reviewer, status: 'unavailable', code: outcome.code, detail: outcome.detail };
      return { reviewer, status: 'unavailable', code: 'no-verdict', detail: unavailable ?? '' };
    });
    const event = this.event(call, result.cycle, 'verdicts', { round: result.cycle.rounds, entries: stored });
    return this.commit(call, result, [event], {
      verdicts: event.data.entries.map(({ reviewer, status, code, detail, ids }) => ({
        reviewer, status: status === 'valid' ? (outcomes.get(reviewer) as { verdict: Verdict }).verdict.result : 'unavailable',
        ...(code ? { code, detail } : { findings: Object.keys(ids ?? {}) }),
      })),
    });
  }

  // ---- record of a rules-2 cycle ----------------------------------------------------------------------------------

  /** Holds the verdicts of this call. The call after which no reviewer owes an entry also closes the round. */
  private async recordRules2(call: Call, cycle: ReviewCycleRecord, entries: readonly VerdictEntry[]): Promise<ReviewRoundResult> {
    for (const { reviewer, unavailable, reason } of entries) this.assertReason(reviewer, unavailable !== undefined, reason);
    this.assertDeadlines(call, cycle, entries);
    const round = cycle.round_open ? await this.roundRecords(call.store, cycle) : undefined;
    const stored: ReviewEventPayload<'verdicts'>['entries'] = [];
    for (const entry of entries) stored.push(await this.storedVerdict(call, cycle, round, entry));
    const parts = stored.map(({ reviewer, status, reason }): PartEntry => ({ reviewer, outcome: status === 'valid' ? 'valid' : { unavailable: reason as NonNullable<typeof reason> } }));
    const event = this.event(call, cycle, 'verdicts', { round: cycle.rounds, entries: stored });
    const held = round ? [...round.held, ...this.heldVerdicts(round.reviewers, event)] : [];
    const result = this.apply(call, { kind: 'record', entries: parts, verdicts: held });
    const outcome = result.outcome ? this.event(call, result.cycle, 'outcome', result.outcome, 1) : undefined;
    const replaced = result.replacement ? await this.replace(call, result, round as RoundRecords, event.data.entries) : undefined;
    return this.commit(call, result, [event, ...(replaced ? [replaced.event] : []), ...(outcome ? [outcome] : [])], {
      verdicts: this.verdictResults(event.data.entries, outcome?.data), ...(replaced ? { handoffs: [replaced.handoff] } : {}), ...this.roundExtra(result),
    });
  }

  /** `time-limit` before the stored deadline is an error of the parent, so the run goes on. */
  private assertDeadlines({ at }: Call, { runs = {} }: ReviewCycleRecord, entries: readonly VerdictEntry[]): void {
    for (const { reviewer } of entries.filter(({ reason }) => reason === 'time-limit')) {
      const deadline = runs[reviewer]?.deadline;
      if (deadline === undefined || Date.parse(at) >= Date.parse(deadline)) continue;
      throw new GovernanceError('ReviewDeadlineNotReached', `The run of ${reviewer} has time until ${deadline}. Wait for its result, or report it after this time.`, { reviewer, deadline });
    }
  }

  /**
   * The fallback takes the entry of the replaced reviewer with its own name and times. The entry names the same
   * records, so no list is stored again.
   */
  private async replace(call: Call, { cycle, replacement }: CycleResult, { input, reviewers }: RoundRecords, entries: ReviewEventPayload<'verdicts'>['entries']): Promise<{ event: PreparedEvent; handoff: Handoff }> {
    const { replaced, reviewer: name, reason } = replacement as NonNullable<CycleResult['replacement']>;
    const entry = reviewers.find((candidate) => candidate.name === replaced) as InputReviewer;
    const { provider, model } = cycle.reviewers.find((candidate) => candidate.name === name) as KnownReviewer;
    const own: InputReviewer = { ...entry, name, provider, model, ...cycle.runs?.[name] };
    const { code, detail } = entries.find(({ reviewer }) => reviewer === replaced) as (typeof entries)[number];
    const event = this.event(call, cycle, 'replacement', { round: cycle.rounds, replaced, reason, ...(code ? { code } : {}), ...(detail ? { detail } : {}), at: call.at, reviewer: own }, 1);
    const index = input.section_index as SectionEntry[] | undefined;
    const handoff = this.handoff(call, cycle.rounds, { verdictSubject: this.verdictSubject(input), labels: input.artifact ? (parts) => partLabels(parts, index) : pathLabels }, {
      entry: own, comparison: await this.storedComparison(call.store, cycle, own), findings: ownedOpenFindings(cycle, name),
      rules2: { mode: own.mode as ReviewMode, replaces: replaced, followUps: (own.follow_up_files?.length ?? 0) > 0, matches: matchesOwed(cycle, name) },
      subjectPath: input.artifact ? path.posix.basename(input.artifact.path) : input.changes_file as string, inputFile: event.entry.file,
    });
    return { event, handoff };
  }

  private verdictSubject({ artifact, subject }: ReviewEventPayload<'input'>): VerdictSubject {
    return artifact ? { revision: artifact.revision, artifact_sha256: artifact.sha256 } : { change_identity: subject.split('#', 1)[0] as string };
  }

  private assertReason(reviewer: string, isUnavailable: boolean, reason: ReportedReason | undefined): void {
    if (!isUnavailable && reason === undefined) return;
    if (!isUnavailable) throw invalid(`The entry of ${reviewer} has a verdict, so it has no reason field.`);
    if (reason === undefined) throw invalid(`The unavailable entry of ${reviewer} needs a reason: ${REPORTED_REASONS.join(', ')}.`);
  }

  /** What the open round stored: its input, the entry of each reviewer, and the verdicts that it holds. */
  private async roundRecords(store: ReviewEventStore, cycle: ReviewCycleRecord): Promise<RoundRecords> {
    const { data: input } = await this.latest(store, cycle, 'input');
    const replaced = (await this.readRound(store, cycle, 'replacement')).map(({ reviewer }) => reviewer);
    const reviewers = [...input.reviewers, ...replaced];
    const held: HeldVerdict[] = [];
    for (const entry of eventsOf(cycle, 'verdicts')) {
      const { data } = await store.read(entry);
      if (data.round === cycle.rounds) held.push(...this.heldVerdicts(reviewers, { entry, data }));
    }
    return { input, reviewers, held };
  }

  /** Reads each valid verdict from its record. The facts are the ones of the text that the reviewer sent. */
  private heldVerdicts(reviewers: readonly InputReviewer[], { entry: { file }, data }: Pick<PreparedEvent<'verdicts'>, 'entry' | 'data'>): HeldVerdict[] {
    return data.entries.flatMap(({ reviewer, verdict, facts }): HeldVerdict[] => {
      if (!verdict) return [];
      const { result, complete, answers, confirms = [], findings } = verdict as unknown as Verdict & { complete?: boolean; confirms?: string[] };
      const { mode } = reviewers.find(({ name }) => name === reviewer) as InputReviewer;
      return [{
        reviewer, file, mode: mode as ReviewMode, result, ...(complete === undefined ? {} : { complete }), answers: answers as RecordedAnswers, confirms,
        findings: findings.map((finding, position) => ({ own_id: String(finding.id).slice(0, 100), ...findingKind(finding), facts: (facts as FindingFacts[])[position] as FindingFacts })),
      }];
    });
  }

  /** The entry of a call as it is stored: a verdict that passed every check, or why there is none. */
  private async storedVerdict(call: Call, cycle: ReviewCycleRecord, round: RoundRecords | undefined, { reviewer, verdict, unavailable, reason }: VerdictEntry): Promise<ReviewEventPayload<'verdicts'>['entries'][number]> {
    const entry = round?.reviewers.find(({ name }) => name === reviewer);
    if (verdict === undefined || !round || !entry) return { reviewer, status: 'unavailable', reason: reason ?? 'no-verdict', detail: unavailable ?? '' };
    const outcome = parseRules2Verdict(verdict, await this.verdictContext(call, cycle, round.input, entry));
    if (outcome.ok === false) return { reviewer, status: 'unavailable', reason: 'malformed', code: outcome.code, detail: outcome.detail };
    return { reviewer, status: 'valid', verdict: outcome.verdict.raw, facts: [...outcome.verdict.facts] };
  }

  /** Everything comes from the records of the round, so a newer revision or a later edit changes no result. */
  private async verdictContext(call: Call, cycle: ReviewCycleRecord, input: ReviewEventPayload<'input'>, entry: InputReviewer): Promise<Rules2VerdictContext> {
    const { store, request: { type } } = call;
    const changed = new Set((await this.storedParts(store, cycle, entry)));
    const followUps = (await this.readFiles(store, cycle, 'findings', entry.follow_up_files)).flatMap(({ findings }) => findings.map(({ id }) => id));
    const sections = input.section_index?.map(({ key, start }): SectionStart => [start, key]) ?? (await this.readFiles(store, cycle, 'sections', input.section_files)).flatMap((part) => part.sections as SectionStart[]);
    const earlier = await this.earlierSections(call, input);
    return {
      reviewer: entry.name, type, round: cycle.rounds, mode: entry.mode as ReviewMode, openFindings: ownedOpenFindings(cycle, entry.name), confirmable: followUps,
      subject: this.verdictSubject(input),
      locate: input.artifact ? sectionResolver(sections, input.lines as number) : (): undefined => undefined,
      isChangedPart: (part) => changed.has(part), hasEarlierSection: (phase, section) => earlier.get(phase)?.has(storedKey(section)) ?? false,
    };
  }

  private async storedParts(store: ReviewEventStore, cycle: ReviewCycleRecord, entry: InputReviewer): Promise<readonly string[]> {
    const comparison = await this.storedComparison(store, cycle, entry);
    return comparison.status === 'available' ? comparison.parts : [];
  }

  private async readFiles<K extends ReviewEventKind>(store: ReviewEventStore, cycle: ReviewCycleRecord, kind: K, names: readonly string[] = []): Promise<Array<ReviewEventPayload<K>>> {
    return Promise.all(eventsOf(cycle, kind).filter(({ file }) => names.includes(file)).map(async (entry) => (await store.read(entry)).data));
  }

  /** The records of one kind that belong to the current round. */
  private async readRound(store: ReviewEventStore, cycle: ReviewCycleRecord, kind: 'replacement'): Promise<Array<ReviewEventPayload<'replacement'>>> {
    const records = await Promise.all(eventsOf(cycle, kind).map(async (entry) => (await store.read(entry)).data));
    return records.filter(({ round }) => round === cycle.rounds);
  }

  /** The sections of each earlier artifact that is still the one of the round. */
  private async earlierSections({ feature }: Call, { earlier = {} }: ReviewEventPayload<'input'>): Promise<Map<string, ReadonlySet<string>>> {
    const sections = new Map<string, ReadonlySet<string>>();
    for (const [phase, sha256] of Object.entries(earlier) as Array<[ApprovablePhase, string]>) {
      if (feature.approvals[phase].artifactSha256 !== sha256) continue;
      sections.set(phase, new Set(sectionList(await feature.readArtifact(phase)).map(([, key]) => key)));
    }
    return sections;
  }

  /** While the round is open, the findings have no cycle ID. At the close, the result has every verdict of the round. */
  private verdictResults(entries: ReviewEventPayload<'verdicts'>['entries'], outcome: ReviewEventPayload<'outcome'> | undefined): NonNullable<ReviewRoundResult['verdicts']> {
    const unavailable = entries.filter(({ status }) => status === 'unavailable').map(({ reviewer, reason, code, detail }) => ({ reviewer, status: 'unavailable' as const, ...(reason ? { reason } : {}), ...(code ? { code } : {}), ...(detail ? { detail } : {}) }));
    const valid = outcome
      ? outcome.entries.map(({ reviewer, result, counted, marks, findings }) => ({ reviewer, status: result, counted, marks, findings: findings.map(({ id }) => id) }))
      : entries.filter(({ verdict }) => verdict).map(({ reviewer, verdict }) => ({ reviewer, status: verdict?.result as 'approve' | 'reject', held: true as const }));
    return [...valid, ...unavailable];
  }

  private outcomeOf(outcome: VerdictOutcome | undefined): RecordedOutcome {
    if (outcome?.ok !== true) return 'unavailable';
    const { result, answers, findings } = outcome.verdict;
    return { result, answers: answers as RecordedAnswers, findings: findings.map(findingKind) };
  }

  /** Checks each verdict text against the round that is open, also when a newer revision or a later edit exists. */
  private async readVerdicts(call: Call, cycle: ReviewCycleRecord, entries: readonly VerdictEntry[]): Promise<Map<string, VerdictOutcome>> {
    const { data } = await this.latest(call.store, cycle, 'input');
    const subject = this.verdictSubject(data);
    const locate = call.code ? (): undefined => undefined : await this.locatorOf(call, data.section_index as SectionEntry[] | undefined);
    const outcomes = new Map<string, VerdictOutcome>();
    for (const { reviewer, verdict } of entries) {
      if (verdict === undefined) continue;
      const input = data.reviewers.find(({ name }) => name === reviewer);
      const comparison: Comparison = input ? await this.storedComparison(call.store, cycle, input) : { status: 'none' };
      outcomes.set(reviewer, parseVerdict(verdict, {
        reviewer, type: call.request.type, round: cycle.rounds, subject,
        openFindings: ownedOpenFindings(cycle, reviewer), hasEarlierVerdict: input?.first === false, locate,
        isProvenChange: (part) => isProvenChange(comparison, part),
      }));
    }
    return outcomes;
  }

  /** The stored index has the last line of the reviewed text, so a later revision does not change the check. */
  private async locatorOf(call: Call, index: SectionEntry[] | undefined): Promise<(location: string) => string | undefined> {
    const last = index?.at(-1)?.end;
    return locator(last === undefined ? await this.reviewableArtifact(call.request.type as ApprovablePhase, call.feature) : '\n'.repeat(last - 1), index);
  }

  // ---- Human actions ----------------------------------------------------------------------------------------------

  /** One list of decisions serves every dropped reviewer; each decision belongs to the owner of its finding. */
  private async choose(call: Call): Promise<ReviewRoundResult> {
    const { request, cycle } = call;
    if (request.choice === 'decide') return this.choiceEvent(call, this.apply(call, { kind: 'choose', choice: 'decide' }), { choice: 'decide' });
    if (request.choice !== 'continue') throw invalid('choose needs the choice continue or decide.');
    const decisions = (request.decisions ?? []) as HumanDecision[];
    const dropped = (request.entries ?? []).filter(({ action }) => action === 'drop').map(({ reviewer }) => reviewer);
    const foreign = decisions.find(({ finding }) => !dropped.includes(cycle?.findings[finding]?.owner ?? ''));
    if (foreign) throw new GovernanceError('InvalidParams', `The decision for ${foreign.finding} does not belong to a dropped reviewer.`, { finding: foreign.finding });
    const entries = (request.entries ?? []).map((entry): ChoiceEntry => {
      const own = decisions.filter(({ finding }) => cycle?.findings[finding]?.owner === entry.reviewer);
      return entry.action === 'drop' ? { ...entry, decisions: own } : entry;
    });
    const result = this.apply(call, { kind: 'choose', choice: 'continue', entries });
    return this.choiceEvent(call, result, {
      choice: 'continue',
      entries: entries.map(({ reviewer, action, replacement, decisions: own }) => ({
        reviewer, action, ...(replacement ? { replacement } : {}), ...(own && own.length > 0 ? { decisions: own.map((decision) => this.storedDecision(result, decision)) } : {}),
      })),
    });
  }

  /** The held verdicts of an open round still count, so that the human sees each finding with its ID. */
  private async stop(call: Call): Promise<ReviewRoundResult> {
    const { cycle, context, store } = call;
    const round = cycle && isRules2(cycle) && cycle.round_open ? await this.roundRecords(store, cycle) : undefined;
    const result = this.apply(call, { kind: 'stop', ...(round ? { verdicts: round.held } : {}) });
    const event = this.event(call, result.cycle, 'choice', { decider: 'human', subject: context.subject, choice: 'stop' });
    const outcome = result.outcome ? this.event(call, result.cycle, 'outcome', result.outcome, 1) : undefined;
    return this.commit(call, result, [event, ...(outcome ? [outcome] : [])], outcome ? { verdicts: this.verdictResults([], outcome.data) } : {});
  }

  private choiceEvent(call: Call, result: ReviewEventResult, choice: Omit<ReviewEventPayload<'choice'>, 'decider' | 'subject'>): Promise<ReviewRoundResult> {
    return this.commit(call, result, [this.event(call, result.cycle, 'choice', { decider: 'human', subject: call.context.subject, ...choice })], {});
  }

  /** A decision that needs a fix keeps the content that the fix must change. */
  private storedDecision({ cycle }: CycleResult, { finding, decision, reason }: HumanDecision): ReviewEventPayload<'decision'>['decisions'][number] {
    const base = decision === 'must-change' || decision === 'must-fix' ? { base: (cycle.findings[finding] as CycleFinding).base } : {};
    return { finding, decision, ...(reason === undefined ? {} : { reason }), ...base };
  }

  private async decide(call: Call): Promise<ReviewRoundResult> {
    const { request, context } = call;
    const [decisions, directed] = [(request.decisions ?? []) as HumanDecision[], request.directed ?? []];
    const review = request.humanReview === true;
    const confirm = request.confirm === undefined ? {} : { confirm: { identity: this.confirmedContent(request.confirm) } };
    const result = this.apply(call, { kind: 'decide', decisions, directed, ...(review ? { humanReview: true } : {}), ...confirm });
    const event = this.event(call, result.cycle, 'decision', {
      decider: 'human', source: 'decide', subject: context.subject, ...(review ? { human_review: true as const } : {}), decisions: decisions.map((decision) => this.storedDecision(result, decision)),
      directed: directed.map((text, position) => {
        const id = result.directed?.[position];
        return id ? { id, text, base: (result.cycle.findings[id] as CycleFinding).base } : { text };
      }),
    });
    return this.commit(call, result, request.confirm === undefined ? [event] : [event, this.confirmation(call, result, 1)], {});
  }

  /** The human accepts or directs follow-ups of any cycle. A directed one becomes a required fix of the current cycle. */
  private async followUp(call: Call): Promise<ReviewRoundResult> {
    const decisions = (call.request.decisions ?? []) as FollowUpDecision[];
    const result = this.apply(call, { kind: 'follow-up', decisions });
    const event = this.event(call, result.cycle, 'decision', {
      decider: 'human', source: 'follow-up', subject: call.context.subject,
      decisions: decisions.map((entry) => ({ ...entry, finding: entry.finding.includes(':') ? entry.finding : referenceOf(result.cycle, entry.finding) })),
      directed: (result.followUpFixes ?? []).map(({ id, from }) => ({ id, from, base: (result.cycle.findings[id] as CycleFinding).base })),
    });
    return this.commit(call, result, [event], {});
  }

  /** T14: the human confirms the current content after every finding and every required fix is closed. */
  private confirm(call: Call): Promise<ReviewRoundResult> {
    const { confirm } = call.request;
    if (confirm === undefined) throw invalid(`confirm needs the change identity of the last result, or \`${NO_IDENTITY}\`.`);
    const result = this.apply(call, { kind: 'confirm', identity: this.confirmedContent(confirm) });
    return this.commit(call, result, [this.confirmation(call, result, 0)], {});
  }

  private confirmedContent(identity: string): string {
    return identity === NO_IDENTITY ? 'unavailable' : identity;
  }

  private confirmation(call: Call, { cycle, accepted }: ReviewEventResult, offset: number): PreparedEvent {
    return this.event(call, cycle, 'confirm', {
      decider: 'human', subject: call.context.subject, identity: changeIdentityOf(call.code as CodeSubject), findings: Object.keys(cycle.findings), implementation_revision: call.context.implementationRevision ?? 0, ...(accepted ? { accepted: [...accepted] } : {}),
    }, offset);
  }

  private async respond(call: Call): Promise<ReviewRoundResult> {
    const responses = call.request.responses ?? [];
    const result = this.apply(call, { kind: 'respond', responses });
    const { context: { subject } } = call;
    const proven = responses.map((response) => ({ ...response, ...(result.cycle.findings[response.finding]?.unproven ? { unproven: true as const } : {}) }));
    if (!isRules2(result.cycle)) return this.commit(call, result, [this.event(call, result.cycle, 'respond', { subject, responses: proven })], {});
    const lists = splitList(proven).map((part, index) => this.event(call, result.cycle, 'responses', { round: result.cycle.rounds, part: index + 1, responses: part }, index));
    const event = this.event(call, result.cycle, 'respond', { subject, responses: [], response_files: lists.map(({ entry }) => entry.file) }, lists.length);
    return this.commit(call, result, [...lists, event], {});
  }

  /** Stores the one third-model run of the cycle before the agent starts, and returns its text. The entry of `reviewers` names it. */
  private async adviseOpen(call: Call): Promise<ReviewRoundResult> {
    const { request, feature } = call;
    const [adviser, ...others] = request.reviewers ?? [];
    if (!adviser?.model || others.length > 0) throw invalid('advise-open needs exactly one entry in reviewers, with a name and a model.');
    const { name, provider, model } = adviser;
    const result = this.apply(call, { kind: 'advise-open', model });
    const person = { name, ...(provider ? { provider } : {}), model };
    const { data } = await this.latest(call.store, result.cycle, 'input');
    const ids = openFindings(result.cycle);
    const events = isRules2(result.cycle) ? await this.rules2AdviceInput(call, result.cycle, person, ids, data.response_files ?? []) : [await this.adviceInput(call, result.cycle, person, ids)];
    const text = adviserHandoff({
      featureName: request.featureName, adviser: name, inputPath: this.projectPath(feature, (events.at(-1) as PreparedEvent).entry.file), findings: ids, ...(isRules2(result.cycle) ? { rules2: true as const } : {}),
      ...(data.changes_file ? { changesPath: this.projectPath(feature, data.changes_file) } : {}),
    });
    return this.commit(call, result, events, { handoffs: [{ reviewer: name, ...(provider ? { provider } : {}), model, text }] });
  }

  /** The open findings are in records of their own, and the last round has the responses to all of them. */
  private async rules2AdviceInput(call: Call, cycle: ReviewCycleRecord, adviser: ReviewEventPayload<'advice-input'>['adviser'], ids: readonly string[], responseFiles: string[]): Promise<PreparedEvent[]> {
    const statements = await this.statements(call.store, cycle);
    const lists = splitList(ids.map((id) => this.copyOf(cycle, id, statements)))
      .map((findings, index) => this.event(call, cycle, 'findings', { round: cycle.rounds, reviewer: adviser.name, list: 'open', part: index + 1, findings }, index));
    return [...lists, this.event(call, cycle, 'advice-input', { adviser, subject: call.context.subject, findings: [], open_files: lists.map(({ entry }) => entry.file), response_files: responseFiles }, lists.length)];
  }

  private async adviceInput(call: Call, cycle: ReviewCycleRecord, adviser: ReviewEventPayload<'advice-input'>['adviser'], ids: readonly string[]): Promise<PreparedEvent> {
    const [statements, responses] = [await this.statements(call.store, cycle), await this.lastResponses(call.store, cycle)];
    const findings = ids.map((id): OpenFinding => {
      const { by, kind, round } = cycle.findings[id] as CycleFinding;
      const { place, statement, proposed_change } = statements.get(id) as StoredStatement;
      return { id, by, kind, round, ...(place ? { place } : {}), statement, ...(proposed_change ? { proposed_change } : {}), ...responses.get(id) };
    });
    return this.event(call, cycle, 'advice-input', { adviser, subject: call.context.subject, findings });
  }

  /** Stores the positions. A missing or malformed answer counts as a failed run, and no finding changes in any case. */
  private async adviseRecord(call: Call): Promise<ReviewRoundResult> {
    const { request, cycle } = call;
    const [entry, ...others] = request.verdicts ?? [];
    if (!entry || others.length > 0 || (entry.verdict === undefined) === (entry.unavailable === undefined)) {
      throw invalid('advise-record needs exactly one entry in verdicts, with the final message or the reason that it is unavailable.');
    }
    const advice = entry.verdict === undefined ? { ok: false as const, detail: entry.unavailable as string } : parseAdvice(entry.verdict, cycle ? openFindings(cycle) : [], isRules2(cycle) ? MAX_RULES2_ADVICE_CHARACTERS : undefined);
    const result = this.apply(call, { kind: 'advise-record', status: advice.ok === true ? 'recorded' : 'failed' });
    const { adviser } = (await this.latest(call.store, result.cycle, 'advice-input')).data;
    if (entry.reviewer !== adviser.name) throw invalid(`The open third-model run belongs to ${adviser.name}.`);
    const payload = advice.ok === true ? { status: 'recorded' as const, positions: [...advice.positions] } : { status: 'failed' as const, detail: (advice as { detail: string }).detail, positions: [] };
    const event = this.event(call, result.cycle, 'advice', payload);
    return this.commit(call, result, [event], { ...(payload.status === 'recorded' ? { positions: event.data.positions as RoundSummary['positions'] } : {}), advice: payload.status });
  }

  /** The human starts over. The earlier cycle stays in the record; a damaged one gets the mark `abandoned`. */
  private async startCycle(call: Call): Promise<ReviewRoundResult> {
    const { instruction } = call.request;
    if (!instruction || instruction.trim() === '') throw invalid('start-cycle needs the instruction of the human.');
    const result = this.apply(call, { kind: 'start-cycle', rules: 2 });
    return this.commit(call, result, [this.event(call, result.cycle, 'start', { decider: 'human', instruction, ...(result.carried ? { carried: [...result.carried] } : {}) })], {});
  }

  // ---- summary ----------------------------------------------------------------------------------------------------

  /** What the human needs for a decision or an approval. Nothing is written. */
  private async summary(call: Call): Promise<ReviewRoundResult> {
    const cycle = settle(call.cycle ?? newCycle(1), call.context);
    const statements = new Map([...await this.statements(call.store, cycle), ...await this.fixStatements(call, cycle)]);
    const responses = await this.lastResponses(call.store, cycle);
    const entries = Object.entries(cycle.findings);
    const textOf = (id: string): string => (statements.get(id)?.statement ?? '').slice(0, SUMMARY_CHARACTERS);
    const findings = entries.filter(([, { state }]) => state === 'open' || state === 'required').map(([id, { owner, kind, state, round, via, late }]): SummaryFinding => {
      const file = statements.get(id)?.file;
      const response = responses.get(id);
      return { id, reviewer: owner, kind, state, roundsOpen: Math.max(1, cycle.rounds - round + 1), ...(response ? { response } : {}), statement: textOf(id), ...(file ? { path: this.projectPath(call.feature, file) } : {}), ...(via ? { via } : {}), ...(late ? { late } : {}) };
    });
    const notComplete = isRules2(cycle) && !cycle.round_open ? activeReviewers(cycle).filter(({ owes_full }) => owes_full).map(({ name }) => name) : [];
    const suggestions = entries.filter(([, { state }]) => state === 'noted').map(([id, { by, kind, response }]) => ({ id, reviewer: by, kind, statement: textOf(id), ...(response ? { response } : {}) }));
    const changeNotProven = entries.filter(([, { state, unproven }]) => state === 'fixed' && unproven).map(([id, { by }]) => ({ id, reviewer: by, statement: textOf(id) }));
    return this.describe(call, call.feature.gates, cycle, {
      ...(cycle.escalation ? { escalation: cycle.escalation } : {}), findings, suggestions, ...(changeNotProven.length > 0 ? { changeNotProven } : {}), ...(notComplete.length > 0 && cycle.rounds > 0 ? { notComplete } : {}), ...(isRules2(cycle) && cycle.rounds > 0 ? await this.roundSummary(call.store, cycle) : {}), ...await this.followUpSummary(call), ...await this.adviceOf(call.store, cycle), results: await this.results(call.store, cycle),
    });
  }

  /** The follow-ups of an earlier cycle stay in the list, also while the current cycle has no round. */
  private async followUpSummary({ store, feature, request: { type } }: Call): Promise<Pick<RoundSummary, 'followUps'>> {
    const cycles = feature.gates.cycles[type] ?? [];
    if (!cycles.some(isRules2)) return {};
    const pending = new Set(pendingFollowUps(cycles));
    const followUps = (await this.followUps(store, cycles)).map(({ reference, cycle, finding, said }): SummaryFollowUp => ({
      reference, reviewer: finding.by, kind: finding.kind, ...(said.place === undefined ? {} : { place: said.place }), statement: said.statement.slice(0, SUMMARY_CHARACTERS),
      ...(said.file ? { path: this.projectPath(feature, said.file) } : {}), round: finding.round, reason: finding.reason as SummaryFollowUp['reason'], state: finding.state, pending: pending.has(reference),
      ...(finding.match ? { possibleMatch: finding.match.map((id) => referenceOf(cycle, id)) } : {}), ...(finding.confirmed_by ? { confirmedBy: finding.confirmed_by } : {}),
    }));
    return { followUps };
  }

  private async roundSummary(store: ReviewEventStore, cycle: ReviewCycleRecord): Promise<Pick<RoundSummary, 'replacements' | 'held'>> {
    const held = cycle.round_open ? (await this.roundRecords(store, cycle)).held.map(({ reviewer, findings }) => ({ reviewer, findings: findings.length })) : undefined;
    return { replacements: replacements(cycle), ...(held ? { held } : {}) };
  }

  private async adviceOf(store: ReviewEventStore, { advice, events }: ReviewCycleRecord): Promise<Pick<RoundSummary, 'advice' | 'positions'>> {
    if (advice === 'none') return {};
    const entry = events.find((event): event is ReviewEventEntry & { kind: 'advice' } => event.kind === 'advice');
    return { advice, ...(entry ? { positions: (await store.read(entry)).data.positions as RoundSummary['positions'] } : {}) };
  }

  private async lastResponses(store: ReviewEventStore, cycle: ReviewCycleRecord): Promise<Map<string, NonNullable<SummaryFinding['response']>>> {
    const last = new Map<string, NonNullable<SummaryFinding['response']>>();
    for (const entry of cycle.events) {
      if (entry.kind !== 'input' && entry.kind !== 'respond' && entry.kind !== 'responses') continue;
      const { data } = await store.read(entry as ReviewEventEntry & { kind: 'input' | 'respond' | 'responses' });
      for (const { finding, response, reason, cites } of data.responses) last.set(finding, { response, ...(reason === undefined ? {} : { reason }), ...(cites === undefined ? {} : { cites }) });
    }
    return last;
  }

  /** The result of each reviewer in each round. */
  private async results(store: ReviewEventStore, cycle: ReviewCycleRecord): Promise<RoundSummary['results']> {
    const results: Array<RoundSummary['results'][number]> = [];
    const counts = isRules2(cycle) ? await this.countedResults(store, cycle) : undefined;
    for (const entry of eventsOf(cycle, 'verdicts')) {
      const { round, entries } = (await store.read(entry)).data;
      for (const { reviewer, verdict, detail } of entries) {
        const { provider, model } = cycle.reviewers.find(({ name }) => name === reviewer) ?? {};
        results.push({ round, reviewer, ...(provider ? { provider } : {}), ...(model ? { model } : {}), result: (verdict?.result as 'approve' | 'reject' | undefined) ?? 'unavailable', ...(detail ? { detail } : {}), ...counts?.get(`${round}:${reviewer}`) });
      }
    }
    return results;
  }

  /** The mode, the counted result, and the marks, by round and reviewer. */
  private async countedResults(store: ReviewEventStore, cycle: ReviewCycleRecord): Promise<Map<string, { readonly mode?: ReviewMode } & CountedResult>> {
    const found = new Map<string, { readonly mode?: ReviewMode } & CountedResult>();
    for (const entry of eventsOf(cycle, 'input')) {
      const { round, reviewers } = (await store.read(entry)).data;
      for (const { name, mode } of reviewers) if (mode) found.set(`${round}:${name}`, { mode });
    }
    for (const entry of eventsOf(cycle, 'replacement')) {
      const { round, reviewer: { name, mode } } = (await store.read(entry)).data;
      if (mode) found.set(`${round}:${name}`, { mode });
    }
    for (const entry of eventsOf(cycle, 'outcome')) {
      const { round, entries } = (await store.read(entry)).data;
      for (const { reviewer, counted, marks } of entries) found.set(`${round}:${reviewer}`, { ...found.get(`${round}:${reviewer}`), counted, marks });
    }
    return found;
  }

  // ---- Stored records ---------------------------------------------------------------------------------------------

  private async latest<K extends ReviewEventKind>(store: ReviewEventStore, cycle: ReviewCycleRecord, kind: K): Promise<StoredEvent<K>> {
    const entry = eventsOf(cycle, kind).at(-1);
    if (!entry) throw new GovernanceError('ReviewRoundConflict', `The review cycle has no ${kind} record. Ask the human to start a new review cycle.`);
    return store.read(entry);
  }

  private event<K extends ReviewEventKind>(call: Call, cycle: ReviewCycleRecord, kind: K, payload: ReviewEventPayload<K>, offset = 0): PreparedEvent<K> {
    return prepareEvent({ type: call.request.type, cycle: cycle.cycle, n: cycle.events.length + 1 + offset, at: call.at }, kind, payload);
  }

  /** Writes the event files and then the index, and describes the new state. */
  private async commit(call: Call, result: ReviewEventResult, events: readonly PreparedEvent[], extra: Extra): Promise<ReviewRoundResult> {
    const cycle: ReviewCycleRecord = { ...result.cycle, events: [...result.cycle.events, ...events.map(({ entry }) => entry)] };
    const { type } = call.request;
    const change = (draft: ReviewGates): void => { draft.cycles[type] = [...result.cycles.slice(0, -1), cycle]; };
    // A code call also saves the observation and T18, and it can complete the feature, in the same write.
    if (call.code) {
      const { source, view: seen } = call.code;
      const { gates, view } = await commitGateStep({ feature: call.feature, fileSystem: this.fileSystem, source, view: seen, change, events });
      return this.describe({ ...call, code: subjectOf(source, gates, view) }, gates, currentCycle(gates, type), extra);
    }
    const gates = mutateGates(call.feature.gates, change);
    await call.store.commit(events, () => call.feature.commitGates(gates));
    return this.describe(call, gates, currentCycle(gates, type), extra);
  }

  private describe({ request, code }: Call, gates: ReviewGates, cycle: ReviewCycleRecord = newCycle(1), extra: Extra = {}): ReviewRoundResult {
    const settled = cycle.state === 'consensus' || cycle.state === 'human-decided';
    return {
      featureName: request.featureName, type: request.type, cycle: cycle.cycle, round: cycle.rounds, limit: ROUND_LIMIT, state: cycle.state, roundOpen: cycle.round_open,
      openFindings: openFindings(cycle).length, requiredFixes: requiredFixes(cycle).length, gateRevision: gates.revision,
      guide: code && settled ? gateGuide(gates, code.view) : cycleGuide(request.type, cycle.state, cycle.round_open), 
      ...(this.clock.offsetMs === 0 ? {} : { clockOffsetMs: this.clock.offsetMs }), ...(code ? { changeIdentity: changeIdentityOf(code) } : {}), ...(gates.completed && code ? { completed: true as const } : {}), ...extra,
    };
  }
}
