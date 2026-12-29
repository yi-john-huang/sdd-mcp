import path from 'node:path';
import { inject, injectable } from 'inversify';
import { z } from 'zod';
import type { FileSystemPort } from '../../domain/ports.js';
import { TYPES } from '../../infrastructure/di/types.js';
import { changedSinceRound, changeIdentityOf, codeRoundStart, codeSubject, NO_IDENTITY, pathLabels, subjectOf, type CodeSubject } from './CodeReviewSubject.js';
import { assertGatePhase, commitGateStep, gateGuide } from './GateCompletion.js';
import { redactGateText, redactIdentifier } from './GateSecretRules.js';
import { cycleGuide } from './GuideCatalog.js';
import {
  activeReviewers, applyCycleEvent, assertCanOpen, newCycle, openFindings, ownedOpenFindings, requiredFixes, ROUND_LIMIT, settle,
  type AuthorResponse, type ChoiceEntry, type CycleContext, type CycleResult, type HumanDecision, type RecordedOutcome,
} from './ReviewCycle.js';
import {
  prepareEvent, ReviewEventStore, type PreparedEvent, type ReviewEventPayload, type StoredEvent,
} from './ReviewEventStore.js';
import {
  assertGateRevision, currentCycle, mutateGates, type CycleFinding, type ReviewCycleRecord, type ReviewEventEntry, type ReviewEventKind, type ReviewGates, type ReviewType,
} from './ReviewGateState.js';
import { compareSections, isProvenChange, locator, partLabels, adviserHandoff, reviewerHandoff, sectionIndex, type Comparison, type SectionEntry } from './ReviewHandoff.js';
import {
  AUTHOR_SOURCES, lostIndependence, normalizeAuthors, selectReviewers, type AuthorEntry, type ExcludedReviewer, type KnownReviewer, type ReviewerCandidate,
} from './ReviewerIndependence.js';
import { parseAdvice, parseVerdict, type SpecVerdictFinding, type Verdict, type VerdictFinding, type VerdictOutcome, type VerdictSubject } from './ReviewVerdict.js';
import { serializeTreeBinding } from './TreeBindingCodec.js';
import { WorkflowEngineService, type GatedFeature } from './WorkflowEngineService.js';
import { GovernanceError } from './WorkflowErrors.js';

/**
 * The `sdd-review-round` tool. Each call is one locked change: it checks the stored records, applies one event of
 * `ReviewCycle`, writes the event files, and then writes the index in `spec.json`.
 */

export interface VerdictEntry { readonly reviewer: string; readonly verdict?: string; readonly unavailable?: string }

export interface ReviewRoundRequest {
  readonly projectRoot: string;
  readonly featureName: string;
  readonly type: ReviewType;
  readonly action: string;
  readonly expectedGateRevision?: number;
  readonly authors?: readonly AuthorEntry[];
  readonly reviewers?: readonly ReviewerCandidate[];
  readonly responses?: readonly AuthorResponse[];
  readonly verdicts?: readonly VerdictEntry[];
  /** `choose`: go on with one entry for each unavailable reviewer, or let the human decide. */
  readonly choice?: 'continue' | 'decide';
  readonly entries?: ReadonlyArray<Omit<ChoiceEntry, 'decisions'>>;
  /** Decisions for findings: of a dropped reviewer in `choose`, of every open finding in `decide`. */
  readonly decisions?: readonly HumanDecision[];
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
}
export interface RoundSummary {
  readonly escalation?: ReviewCycleRecord['escalation'];
  readonly findings: readonly SummaryFinding[];
  readonly suggestions: ReadonlyArray<{ readonly id: string; readonly reviewer: string; readonly kind: CycleFinding['kind']; readonly statement: string; readonly response?: string }>;
  readonly results: ReadonlyArray<{ readonly round: number; readonly reviewer: string; readonly provider?: string; readonly model?: string; readonly result: 'approve' | 'reject' | 'unavailable'; readonly detail?: string }>;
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
  /** `code` only: what a human confirmation of the current content names. */
  readonly changeIdentity?: string;
  /** `code` only: this call completed the feature. */
  readonly completed?: true;
  readonly handoffs?: ReadonlyArray<{ readonly reviewer: string; readonly provider?: string; readonly model: string; readonly text: string }>;
  readonly excluded?: readonly ExcludedReviewer[];
  readonly verdicts?: ReadonlyArray<{ readonly reviewer: string; readonly status: 'approve' | 'reject' | 'unavailable'; readonly code?: string; readonly detail?: string; readonly findings?: readonly string[] }>;
}

/** The current revision of a spec phase. Revision 0 means that nothing was submitted; the human can still stop the rounds. */
interface SpecSubject { readonly revision: number; readonly sha256: string; readonly path: string }

/** What the reviewers of one round read, for a spec phase or for code. */
interface RoundMaterial {
  readonly verdictSubject: VerdictSubject;
  /** The fields of the input record that only this review type has. */
  readonly input: Partial<ReviewEventPayload<'input'>>;
  /** For code: every changed file of the feature. */
  readonly paths?: readonly string[];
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
  responses: z.array(z.object({ finding: label, response: z.enum(['fixed', 'disputed', 'applied', 'declined', 'listed']), reason: looseText.optional(), cites: looseText.optional() }).strict()),
  verdicts: z.array(z.object({ reviewer: label, verdict: z.string().optional(), unavailable: looseText.min(1).optional() }).strict()),
  entries: z.array(z.object({ reviewer: label, action: z.enum(['keep', 'replace', 'drop']), replacement: reviewerForm.required({ model: true }).optional() }).strict()),
  decisions: z.array(z.object({ finding: label, decision: z.enum(['overruled', 'must-change', 'must-fix', 'accept-risk', 'false-positive']), reason: looseText.optional() }).strict()),
} as const;

/** Rejects an unknown key or a wrong type in a list, before anything is read or written. */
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
  const people = { authors: request.authors, reviewers: request.reviewers, entries: request.entries, verdicts: request.verdicts };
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
type Extra = Partial<Pick<ReviewRoundResult, 'handoffs' | 'excluded' | 'verdicts'> & RoundSummary>;
/** The length of a statement in a summary; the record holds the rest. */
const SUMMARY_CHARACTERS = 300;
type InputReviewer = ReviewEventPayload<'input'>['reviewers'][number];
type OpenFinding = InputReviewer['findings'][number];
type Statement = Pick<OpenFinding, 'place' | 'statement' | 'proposed_change'>;
type StoredStatement = Statement & { readonly file: string };

const eventsOf = <K extends ReviewEventKind>(cycle: ReviewCycleRecord, kind: K): Array<ReviewEventEntry & { kind: K }> =>
  cycle.events.filter((event): event is ReviewEventEntry & { kind: K } => event.kind === kind);

/** One form for the findings of both review types, so that a round record shows them in the same way. */
function statementOf(finding: VerdictFinding): Statement {
  if ('severity' in finding) {
    const { path: file, line, trigger, impact, evidence, reproduction, fix } = finding;
    return { place: `${file}:${line}`, statement: [`Trigger: ${trigger}`, `Impact: ${impact}`, `Evidence: ${evidence}`, ...(reproduction ? [`Reproduction: ${reproduction}`] : [])].join('\n'), proposed_change: fix };
  }
  const { location, statement, proposed_change } = finding as SpecVerdictFinding;
  return { place: location, statement, proposed_change };
}

@injectable()
export class ReviewRoundService {
  constructor(
    @inject(TYPES.WorkflowEngineService) private readonly engine: WorkflowEngineService,
    @inject(TYPES.FileSystemPort) private readonly fileSystem: FileSystemPort,
  ) {}

  async execute(request: ReviewRoundRequest): Promise<ReviewRoundResult> {
    const actions: Readonly<Record<string, (call: Call) => Promise<ReviewRoundResult>>> = {
      open: (call) => this.open(call),
      record: (call) => this.record(call),
      choose: (call) => this.choose(call),
      stop: (call) => this.stop(call),
      decide: (call) => this.decide(call),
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
    const shared = { request, feature, store, cycle, damaged, at: new Date().toISOString() };
    const order = feature.gates.revision + 1;
    if (request.type === 'code') {
      const code = await codeSubject(this.engine.changeSource(feature.projectRoot), this.fileSystem, feature);
      const context: CycleContext = {
        type: 'code', order, content: code.content, subject: code.subject, closed: feature.gates.completed !== undefined, damaged, implementationRevision: code.view.implementationRevision,
        ...(code.confirmProblem ? { confirmProblem: code.confirmProblem } : {}),
      };
      return { ...shared, code, context };
    }
    const record = feature.approvals[request.type];
    const spec = { revision: record.revision, sha256: record.artifactSha256 ?? 'none', path: this.projectPath(feature, `${request.type}.md`), content };
    return { ...shared, spec, context: { type: request.type, order, content: String(spec.revision), subject: `${spec.revision}:${spec.sha256}`, closed: record.approved, damaged } };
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
    const material = call.code ? await this.codeMaterial(call.code, feature) : this.specMaterial(call.spec as NonNullable<Call['spec']>);
    const authors = normalizeAuthors(request.authors ?? []);
    const authorModels = authors.map(({ normalized }) => normalized);
    const first = !cycle || cycle.rounds === 0;
    if (first && !request.reviewers) throw invalid('Round 1 needs reviewers with a name and a model.');
    const selection = first ? selectReviewers(request.reviewers ?? [], authorModels) : undefined;
    const responses = request.responses ?? [];
    const result = applyCycleEvent(cycle, {
      kind: 'open', authorModels, responses, ...(selection ? { reviewers: selection.independent } : request.reviewers ? { reviewers: request.reviewers as KnownReviewer[] } : {}),
    }, context);

    const events: PreparedEvent[] = [];
    const add = <K extends ReviewEventKind>(kind: K, payload: ReviewEventPayload<K>): string => {
      const event = this.event(call, result.cycle, kind, payload, events.length);
      events.push(event);
      return event.entry.file;
    };
    const round = result.cycle.rounds;
    const changesFile = material.paths ? add('changes', { scope: 'feature', round, paths: [...material.paths] }) : undefined;
    const reviewers = await this.assignments(call, result.cycle, material, (since, paths) => add('changes', { scope: 'since-round', round, since_round: since, paths: [...paths] }));
    const inputFile = add('input', {
      round, subject: context.subject, authors, reviewers: reviewers.map(({ entry }) => entry), responses: [...responses], ...material.input,
      ...(changesFile ? { changes_file: changesFile } : {}), ...(result.cycle.round_open ? {} : { incomplete: true as const }),
    });
    const subjectPath = material.subjectPath(changesFile);
    const handoffs = reviewers.filter(({ entry }) => entry.dispatch === 'sent').map((reviewer) => this.handoff(call, round, material, { ...reviewer, subjectPath, inputFile }));
    const lost = lostIndependence(activeReviewers(result.cycle) as KnownReviewer[], result.cycle.author_models);
    const excluded = [...(selection?.excluded ?? []), ...activeReviewers(result.cycle).filter(({ name }) => lost.includes(name)).map(({ name, model }): ExcludedReviewer => ({ name, model, reason: 'not independent', detail: 'it has the model of an author' }))];
    return this.commit(call, result, events, { handoffs, excluded });
  }

  private handoff({ request, feature, code }: Call, round: number, material: RoundMaterial, { entry, comparison, subjectPath, inputFile }: { entry: InputReviewer; comparison: Comparison; subjectPath: string; inputFile: string }): NonNullable<ReviewRoundResult['handoffs']>[number] {
    const file = (name: string): string => this.projectPath(feature, name);
    return {
      reviewer: entry.name, ...(entry.provider ? { provider: entry.provider } : {}), model: entry.model,
      text: reviewerHandoff({
        featureName: request.featureName, reviewer: entry.name, type: request.type, round, subject: material.verdictSubject, subjectPath: file(subjectPath), inputPath: file(inputFile),
        findings: entry.findings.map(({ id }) => id), comparison, changedLabels: comparison.status === 'available' ? material.labels(comparison.parts) : [],
        ...(entry.changes_file ? { changesPath: file(entry.changes_file) } : {}), ...(code ? { requirementsPath: file('requirements.md'), tasksPath: file('tasks.md') } : {}),
      }),
    };
  }

  private specMaterial({ revision, sha256, path: artifactPath, content }: NonNullable<Call['spec']>): RoundMaterial {
    const index = sectionIndex(content);
    return {
      verdictSubject: { revision, artifact_sha256: sha256 }, input: { artifact: { path: artifactPath, revision, sha256 }, ...(index ? { section_index: index } : {}) },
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
  private async assignments(call: Call, cycle: ReviewCycleRecord, material: RoundMaterial, addChanges: (since: number, paths: readonly string[]) => string): Promise<Array<{ entry: InputReviewer; comparison: Comparison }>> {
    const statements = await this.statements(call.store, cycle);
    const responses = new Map((call.request.responses ?? []).map((response) => [response.finding, response]));
    const dispatchOf = (name: string): InputReviewer['dispatch'] => {
      if (cycle.dispatched?.includes(name)) return 'sent';
      return [...(cycle.excluded ?? []), ...(cycle.unavailable ?? [])].includes(name) ? 'not-independent' : 'carried-over';
    };
    const compared = new Map<number, { comparison: Comparison; fields: Pick<InputReviewer, 'changed' | 'changes_file'> }>();
    for (const last of new Set(activeReviewers(cycle).map(({ last_verdict_round: round }) => round))) {
      const comparison = await this.compareSince(call.store, cycle, last, material);
      const parts = comparison.status === 'available' ? comparison.parts : undefined;
      const fields = parts && call.code && parts.length > 0 ? { changes_file: addChanges(last, parts) } : parts ? { changed: [...parts] } : {};
      compared.set(last, { comparison, fields });
    }
    return activeReviewers(cycle).map(({ name, provider, model, last_verdict_round: last }) => {
      const { comparison, fields } = compared.get(last) as { comparison: Comparison; fields: Pick<InputReviewer, 'changed' | 'changes_file'> };
      return {
        comparison,
        entry: {
          name, ...(provider ? { provider } : {}), model, dispatch: dispatchOf(name), first: last === 0,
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

  /** What each finding says and in which record it is, from the verdicts and the decisions of the cycle. */
  private async statements(store: ReviewEventStore, cycle: ReviewCycleRecord): Promise<Map<string, StoredStatement>> {
    const statements = new Map<string, StoredStatement>();
    for (const entry of eventsOf(cycle, 'verdicts')) {
      for (const { verdict, ids } of (await store.read(entry)).data.entries) {
        const findings = (verdict?.findings ?? []) as VerdictFinding[];
        Object.keys(ids ?? {}).forEach((id, position) => statements.set(id, { ...statementOf(findings[position] as VerdictFinding), file: entry.file }));
      }
    }
    for (const entry of eventsOf(cycle, 'decision')) {
      for (const { id, text } of (await store.read(entry)).data.directed) if (id) statements.set(id, { statement: text, file: entry.file });
    }
    return statements;
  }

  private async compareSince(store: ReviewEventStore, cycle: ReviewCycleRecord, round: number, material: RoundMaterial): Promise<Comparison> {
    if (round === 0) return { status: 'none' };
    // Each round has one input record, so the record of round n is the nth one.
    return material.compare((await store.read(eventsOf(cycle, 'input')[round - 1] as ReviewEventEntry & { kind: 'input' })).data);
  }

  /** The comparison that the round stored for a reviewer; a long list is in its own record. */
  private async storedComparison(store: ReviewEventStore, cycle: ReviewCycleRecord, { comparison, changed, changes_file: file }: InputReviewer): Promise<Comparison> {
    if (comparison !== 'available') return { status: comparison };
    const entry = file === undefined ? undefined : eventsOf(cycle, 'changes').find((event) => event.file === file);
    return { status: 'available', parts: entry ? (await store.read(entry)).data.paths : changed ?? [] };
  }

  // ---- record -----------------------------------------------------------------------------------------------------

  private async record(call: Call): Promise<ReviewRoundResult> {
    const { request, cycle, context } = call;
    const entries = request.verdicts ?? [];
    if (entries.some(({ verdict, unavailable }) => (verdict === undefined) === (unavailable === undefined))) {
      throw invalid('Each verdicts entry needs a reviewer and either its verdict text or the reason that it is unavailable.');
    }
    const outcomes = cycle?.round_open ? await this.readVerdicts(call, cycle, entries) : new Map<string, VerdictOutcome>();
    const result = applyCycleEvent(cycle, {
      kind: 'record', entries: entries.map(({ reviewer }) => ({ reviewer, outcome: this.outcomeOf(outcomes.get(reviewer)) })),
    }, context);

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

  private outcomeOf(outcome: VerdictOutcome | undefined): RecordedOutcome {
    if (outcome?.ok !== true) return 'unavailable';
    const { result, answers, findings } = outcome.verdict;
    return { result, answers: answers as RecordedAnswers, findings: findings.map(findingKind) };
  }

  /** Checks each verdict text against the round that is open, also when a newer revision or a later edit exists. */
  private async readVerdicts(call: Call, cycle: ReviewCycleRecord, entries: readonly VerdictEntry[]): Promise<Map<string, VerdictOutcome>> {
    const { data } = await this.latest(call.store, cycle, 'input');
    const subject: VerdictSubject = data.artifact ? { revision: data.artifact.revision, artifact_sha256: data.artifact.sha256 } : { change_identity: data.subject.split('#', 1)[0] as string };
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
    const { request, cycle, context } = call;
    if (request.choice === 'decide') return this.choiceEvent(call, applyCycleEvent(cycle, { kind: 'choose', choice: 'decide' }, context), { choice: 'decide' });
    if (request.choice !== 'continue') throw invalid('choose needs the choice continue or decide.');
    const decisions = request.decisions ?? [];
    const dropped = (request.entries ?? []).filter(({ action }) => action === 'drop').map(({ reviewer }) => reviewer);
    const foreign = decisions.find(({ finding }) => !dropped.includes(cycle?.findings[finding]?.owner ?? ''));
    if (foreign) throw new GovernanceError('InvalidParams', `The decision for ${foreign.finding} does not belong to a dropped reviewer.`, { finding: foreign.finding });
    const entries = (request.entries ?? []).map((entry): ChoiceEntry => {
      const own = decisions.filter(({ finding }) => cycle?.findings[finding]?.owner === entry.reviewer);
      return entry.action === 'drop' ? { ...entry, decisions: own } : entry;
    });
    const result = applyCycleEvent(cycle, { kind: 'choose', choice: 'continue', entries }, context);
    return this.choiceEvent(call, result, {
      choice: 'continue',
      entries: entries.map(({ reviewer, action, replacement, decisions: own }) => ({
        reviewer, action, ...(replacement ? { replacement } : {}), ...(own && own.length > 0 ? { decisions: own.map((decision) => this.storedDecision(result, decision)) } : {}),
      })),
    });
  }

  private stop(call: Call): Promise<ReviewRoundResult> {
    return this.choiceEvent(call, applyCycleEvent(call.cycle, { kind: 'stop' }, call.context), { choice: 'stop' });
  }

  private choiceEvent(call: Call, result: CycleResult, choice: Omit<ReviewEventPayload<'choice'>, 'decider' | 'subject'>): Promise<ReviewRoundResult> {
    return this.commit(call, result, [this.event(call, result.cycle, 'choice', { decider: 'human', subject: call.context.subject, ...choice })], {});
  }

  /** A decision that needs a fix keeps the content that the fix must change. */
  private storedDecision({ cycle }: CycleResult, { finding, decision, reason }: HumanDecision): ReviewEventPayload<'decision'>['decisions'][number] {
    const base = decision === 'must-change' || decision === 'must-fix' ? { base: (cycle.findings[finding] as CycleFinding).base } : {};
    return { finding, decision, ...(reason === undefined ? {} : { reason }), ...base };
  }

  private async decide(call: Call): Promise<ReviewRoundResult> {
    const { request, cycle, context } = call;
    const [decisions, directed] = [request.decisions ?? [], request.directed ?? []];
    const review = request.humanReview === true;
    const confirm = request.confirm === undefined ? {} : { confirm: { identity: this.confirmedContent(request.confirm) } };
    const result = applyCycleEvent(cycle, { kind: 'decide', decisions, directed, ...(review ? { humanReview: true } : {}), ...confirm }, context);
    const event = this.event(call, result.cycle, 'decision', {
      decider: 'human', source: 'decide', subject: context.subject, ...(review ? { human_review: true as const } : {}), decisions: decisions.map((decision) => this.storedDecision(result, decision)),
      directed: directed.map((text, position) => {
        const id = result.directed?.[position];
        return id ? { id, text, base: (result.cycle.findings[id] as CycleFinding).base } : { text };
      }),
    });
    return this.commit(call, result, request.confirm === undefined ? [event] : [event, this.confirmation(call, result, 1)], {});
  }

  /** T14: the human confirms the current content after every finding and every required fix is closed. */
  private confirm(call: Call): Promise<ReviewRoundResult> {
    const { confirm } = call.request;
    if (confirm === undefined) throw invalid(`confirm needs the change identity of the last result, or \`${NO_IDENTITY}\`.`);
    const result = applyCycleEvent(call.cycle, { kind: 'confirm', identity: this.confirmedContent(confirm) }, call.context);
    return this.commit(call, result, [this.confirmation(call, result, 0)], {});
  }

  private confirmedContent(identity: string): string {
    return identity === NO_IDENTITY ? 'unavailable' : identity;
  }

  private confirmation(call: Call, { cycle }: CycleResult, offset: number): PreparedEvent {
    return this.event(call, cycle, 'confirm', {
      decider: 'human', subject: call.context.subject, identity: changeIdentityOf(call.code as CodeSubject), findings: Object.keys(cycle.findings), implementation_revision: call.context.implementationRevision ?? 0,
    }, offset);
  }

  private async respond(call: Call): Promise<ReviewRoundResult> {
    const responses = call.request.responses ?? [];
    const result = applyCycleEvent(call.cycle, { kind: 'respond', responses }, call.context);
    const event = this.event(call, result.cycle, 'respond', {
      subject: call.context.subject, responses: responses.map((response) => ({ ...response, ...(result.cycle.findings[response.finding]?.unproven ? { unproven: true as const } : {}) })),
    });
    return this.commit(call, result, [event], {});
  }

  /** Stores the one third-model run of the cycle before the agent starts, and returns its text. The entry of `reviewers` names it. */
  private async adviseOpen(call: Call): Promise<ReviewRoundResult> {
    const { request, cycle, context, feature } = call;
    const [adviser, ...others] = request.reviewers ?? [];
    if (!adviser?.model || others.length > 0) throw invalid('advise-open needs exactly one entry in reviewers, with a name and a model.');
    const { name, provider, model } = adviser;
    const result = applyCycleEvent(cycle, { kind: 'advise-open', model }, context);
    const [statements, responses] = [await this.statements(call.store, result.cycle), await this.lastResponses(call.store, result.cycle)];
    const findings = openFindings(result.cycle).map((id): OpenFinding => {
      const { by, kind, round } = result.cycle.findings[id] as CycleFinding;
      const { place, statement, proposed_change } = statements.get(id) as StoredStatement;
      return { id, by, kind, round, ...(place ? { place } : {}), statement, ...(proposed_change ? { proposed_change } : {}), ...responses.get(id) };
    });
    const event = this.event(call, result.cycle, 'advice-input', { adviser: { name, ...(provider ? { provider } : {}), model }, subject: context.subject, findings });
    const { data } = await this.latest(call.store, result.cycle, 'input');
    const text = adviserHandoff({
      featureName: request.featureName, adviser: name, inputPath: this.projectPath(feature, event.entry.file), findings: findings.map(({ id }) => id),
      ...(data.changes_file ? { changesPath: this.projectPath(feature, data.changes_file) } : {}),
    });
    return this.commit(call, result, [event], { handoffs: [{ reviewer: name, ...(provider ? { provider } : {}), model, text }] });
  }

  /** Stores the positions. A missing or malformed answer counts as a failed run, and no finding changes in any case. */
  private async adviseRecord(call: Call): Promise<ReviewRoundResult> {
    const { request, cycle, context } = call;
    const [entry, ...others] = request.verdicts ?? [];
    if (!entry || others.length > 0 || (entry.verdict === undefined) === (entry.unavailable === undefined)) {
      throw invalid('advise-record needs exactly one entry in verdicts, with the final message or the reason that it is unavailable.');
    }
    const advice = entry.verdict === undefined ? { ok: false as const, detail: entry.unavailable as string } : parseAdvice(entry.verdict, cycle ? openFindings(cycle) : []);
    const result = applyCycleEvent(cycle, { kind: 'advise-record', status: advice.ok === true ? 'recorded' : 'failed' }, context);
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
    const result = applyCycleEvent(call.cycle, { kind: 'start-cycle' }, call.context);
    return this.commit(call, result, [this.event(call, result.cycle, 'start', { decider: 'human', instruction })], {});
  }

  // ---- summary ----------------------------------------------------------------------------------------------------

  /** What the human needs for a decision or an approval. Nothing is written. */
  private async summary(call: Call): Promise<ReviewRoundResult> {
    const cycle = settle(call.cycle ?? newCycle(1), call.context);
    const statements = await this.statements(call.store, cycle);
    const responses = await this.lastResponses(call.store, cycle);
    const entries = Object.entries(cycle.findings);
    const textOf = (id: string): string => (statements.get(id)?.statement ?? '').slice(0, SUMMARY_CHARACTERS);
    const findings = entries.filter(([, { state }]) => state === 'open' || state === 'required').map(([id, { owner, kind, state, round }]): SummaryFinding => {
      const file = statements.get(id)?.file;
      const response = responses.get(id);
      return { id, reviewer: owner, kind, state, roundsOpen: Math.max(1, cycle.rounds - round + 1), ...(response ? { response } : {}), statement: textOf(id), ...(file ? { path: this.projectPath(call.feature, file) } : {}) };
    });
    const suggestions = entries.filter(([, { state }]) => state === 'noted').map(([id, { by, kind, response }]) => ({ id, reviewer: by, kind, statement: textOf(id), ...(response ? { response } : {}) }));
    const changeNotProven = entries.filter(([, { state, unproven }]) => state === 'fixed' && unproven).map(([id, { by }]) => ({ id, reviewer: by, statement: textOf(id) }));
    return this.describe(call, call.feature.gates, cycle, {
      ...(cycle.escalation ? { escalation: cycle.escalation } : {}), findings, suggestions, ...(changeNotProven.length > 0 ? { changeNotProven } : {}), ...await this.adviceOf(call.store, cycle), results: await this.results(call.store, cycle),
    });
  }

  private async adviceOf(store: ReviewEventStore, { advice, events }: ReviewCycleRecord): Promise<Pick<RoundSummary, 'advice' | 'positions'>> {
    if (advice === 'none') return {};
    const entry = events.find((event): event is ReviewEventEntry & { kind: 'advice' } => event.kind === 'advice');
    return { advice, ...(entry ? { positions: (await store.read(entry)).data.positions as RoundSummary['positions'] } : {}) };
  }

  private async lastResponses(store: ReviewEventStore, cycle: ReviewCycleRecord): Promise<Map<string, NonNullable<SummaryFinding['response']>>> {
    const last = new Map<string, NonNullable<SummaryFinding['response']>>();
    for (const entry of cycle.events) {
      if (entry.kind !== 'input' && entry.kind !== 'respond') continue;
      const { data } = await store.read(entry as ReviewEventEntry & { kind: 'input' | 'respond' });
      for (const { finding, response, reason, cites } of data.responses) last.set(finding, { response, ...(reason === undefined ? {} : { reason }), ...(cites === undefined ? {} : { cites }) });
    }
    return last;
  }

  /** The result of each reviewer in each round. */
  private async results(store: ReviewEventStore, cycle: ReviewCycleRecord): Promise<RoundSummary['results']> {
    const results: Array<RoundSummary['results'][number]> = [];
    for (const entry of eventsOf(cycle, 'verdicts')) {
      const { round, entries } = (await store.read(entry)).data;
      for (const { reviewer, verdict, detail } of entries) {
        const { provider, model } = cycle.reviewers.find(({ name }) => name === reviewer) ?? {};
        results.push({ round, reviewer, ...(provider ? { provider } : {}), ...(model ? { model } : {}), result: (verdict?.result as 'approve' | 'reject' | undefined) ?? 'unavailable', ...(detail ? { detail } : {}) });
      }
    }
    return results;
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
  private async commit(call: Call, result: CycleResult, events: readonly PreparedEvent[], extra: Extra): Promise<ReviewRoundResult> {
    const cycle: ReviewCycleRecord = { ...result.cycle, events: [...result.cycle.events, ...events.map(({ entry }) => entry)] };
    const { type } = call.request;
    const change = (draft: ReviewGates): void => {
      const cycles = [...(draft.cycles[type] ?? [])];
      if (result.abandoned) cycles[cycles.length - 1] = result.abandoned;
      draft.cycles[type] = cycles.at(-1)?.cycle === cycle.cycle ? [...cycles.slice(0, -1), cycle] : [...cycles, cycle];
    };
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
      ...(code ? { changeIdentity: changeIdentityOf(code) } : {}), ...(gates.completed && code ? { completed: true as const } : {}), ...extra,
    };
  }
}
