import { createHash } from 'node:crypto';
import { readFile, rmdir, stat, unlink } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { injectable, inject, optional } from 'inversify';
import { TYPES } from '../../infrastructure/di/types.js';
import {
  ExecutionEvidence, PhaseRecord, Project, TaskStatus, WorkflowPhase, type EvidenceClassification, type EvidenceSource, type TreeBinding,
} from '../../domain/types.js';
import type { EvidenceRunner, EvidenceRunOutcome, EvidenceRunRequest, ObservedEvidence } from './EvidenceRunner.js';
import { lookAtTree, type ChangeSource } from './ChangeIdentity.js';
import { applyGateChange, gateGuide, gateView, mappedTestFiles, observeView, type GateView } from './GateCompletion.js';
import { ciReport, type CiReport } from './CiReport.js';
import { resolveEvidenceSettings, type EvidenceMode, type EvidenceSettings } from './EvidenceSettings.js';
import { readProjectConfig } from './ProjectConfig.js';
import { resolveApprovalSettings, reviewSidecarPath } from './ApprovalSettings.js';
import { LoggerPort, FileSystemPort, type GitPort } from '../../domain/ports.js';
import {
  ContextCompactionService,
  type ApprovablePhase,
  type ContextLoadRequest,
  type ContextLoadResult,
} from './ContextCompactionService.js';
import { InvalidFeatureNameError, SpecPathResolver, validateFeatureName } from './SpecPathResolver.js';
import { WorkflowValidationService, taskAcceptanceCriteria } from './WorkflowValidationService.js';
import { GovernanceError, serializeToolError } from './WorkflowErrors.js';
import {
  COMPLETED_BY_OLDER_RUNTIME, gateBlockers, gateNextAction, gateProgress, gatesStatus, reviewNextAction, savedTree, statusGuide, submissionGuide, storedGateProgress,
  type GateNextAction, type GateProgress, type GatesStatus, type ReviewNextAction,
} from './GateStatus.js';
import { guide } from './GuideCatalog.js';
import { acceptanceSummary, parseAcceptanceMap, type AcceptanceSummary } from './AcceptanceMap.js';
import { assertCompletion, attemptRun, completionSettings, deferCases, runDetails, storeCompletion, storeRun, withTaskE2E, type CoveredCompletion, type E2ETask } from './TaskE2ECheck.js';
import { activeReviewers, applyReviewEvent, hasPendingFollowUp, openFindings, requiredFixes, settle, type CycleContext } from './ReviewCycle.js';
import { prepareEvent, ReviewEventStore } from './ReviewEventStore.js';
import { currentCycle, initialReviewGates, mutateGates, parseReviewGates, requireReviewGates, REVIEW_TYPES, type ReviewCycleRecord, type ReviewGates, type ReviewType } from './ReviewGateState.js';
import { assertTreeBinding, parseTreeBinding, serializeTreeBinding } from './TreeBindingCodec.js';
import { DEFAULT_TREE_DEADLINE_MS, compareTree, observeTree } from './WorkingTreeFingerprint.js';
import { unmatchedArtifacts } from './ObservedArtifactCheck.js';
import { FilesystemLockCompromisedError, withFilesystemLock } from '../../utils/withFilesystemLock.js';

const PHASES: ApprovablePhase[] = ['requirements', 'design', 'tasks'];
const JOURNAL_LIMIT = 4 * 1024 * 1024;
const JOURNAL_FILE_LIMIT = 24 * 1024 * 1024;
const PHASE_CONTENT_CHARACTER_LIMIT = 1_048_576;
const EVIDENCE_ACTIONS: ReadonlySet<string> = new Set(['record-red', 'record-green', 'complete']);
const TREE_ACTIONS: ReadonlySet<string> = new Set(['start', 'record-red', 'record-green', 'complete']);
/** The states in which a task can get an e2e run. */
const E2E_RUN_STATES: ReadonlySet<string> = new Set(['in-progress', 'red-observed', 'green-observed']);

/** What a transition check needs beyond the spec: the tree observed for this action and the resolved settings. */
interface TransitionContext {
  readonly tree: TreeBinding | undefined;
  readonly settings: EvidenceSettings;
  /** Completion artifacts with no change since start; undefined when the check could not run. */
  readonly unmatched?: readonly string[];
}

const MAX_DRIFT_PATHS = 50;

/** The task whose verification was observed last, with its tree when one was bound. */
interface VerificationAnchor { readonly taskNumber: string; readonly tree: TreeBinding | undefined; readonly strict: boolean }

/** Names the cause when the stored phase is the completed one and this runtime reads the feature as not complete. */
function withOlderCompletion(status: DurableFeatureStatus, storedBytes: string): DurableFeatureStatus {
  if (!status.gates || status.phase !== WorkflowPhase.IMPLEMENTATION) return status;
  const stored = JSON.parse(storedBytes) as { phase?: unknown };
  return stored.phase === WorkflowPhase.IMPLEMENTATION_COMPLETED ? { ...status, blockers: [...status.blockers, COMPLETED_BY_OLDER_RUNTIME] } : status;
}

/** A starting point that cannot be compared gives no change list, so no reviewer round can open. */
function featureStartWarning(gates: ReviewGates | undefined): { warnings?: readonly string[] } {
  const start = gates?.feature_start;
  if (!gates || (start?.status === 'bound' && start.dirty_truncated !== true)) return {};
  const unbound = start?.status === 'unavailable' ? String(start.reason) : 'it was not stored';
  const reason = start?.status === 'bound' ? 'the list of uncommitted files does not fit' : unbound;
  return { warnings: [`The starting point of this feature cannot be compared (${reason}). The code review will be a human review.`] };
}

const sameArgv = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((element, index) => element === b[index]);

/** Attaches the observed tree; only the verification record keeps dirty entries, which drift and artifact checks rebuild. */
function bindEvidence(evidence: ExecutionEvidence, tree: TreeBinding | undefined, keepDirty: boolean): ExecutionEvidence {
  if (!tree) return evidence;
  if (tree.status === 'unavailable' || keepDirty) return { ...evidence, workingTree: tree };
  return { ...evidence, workingTree: { status: 'bound', sha256: tree.sha256, head: tree.head, prefix: tree.prefix } };
}
/** Held for a whole task action, command included, so one feature never runs two evidence commands at once. */
const EVIDENCE_RUN_LOCK = '.evidence-run.lock';

export type NextAction =
  | { kind: 'submit-phase' | 'revise-phase' | 'request-approval'; phase: ApprovablePhase }
  | { kind: 'review-test-cases'; phase: 'tasks' }
  | ReviewNextAction
  | GateNextAction
  | { kind: 'start-implementation' }
  | { kind: 'continue-task'; taskNumber: string; taskState: TaskStatus }
  | { kind: 'select-task'; candidates: Array<{ taskNumber: string; taskState: TaskStatus }> }
  | { kind: 'blocked'; code: 'ArtifactDrift'; phase: ApprovablePhase }
  | { kind: 'complete' };

export interface ApprovalRequest {
  readonly projectRoot: string; readonly featureName: string; readonly phase: ApprovablePhase;
  readonly expectedRevision: number; readonly expectedArtifactSha256: string;
  /** Delegated approval only: the reviewer name, allowed by `approval.reviewers`. */
  readonly approvedBy?: string;
  /** Delegated approval only: `review/<reviewer>-<phase>-r<revision>.json` under the feature directory. */
  readonly reviewSidecar?: string;
}
export interface ReviewTestCasesRequest {
  readonly projectRoot: string; readonly featureName: string;
  readonly expectedTasksRevision: number; readonly expectedArtifactSha256: string;
}
export interface HandoffPublication {
  readonly status: 'published' | 'pending-regeneration'; readonly path?: string; readonly fingerprint?: string;
  readonly payloadEstimatedTokens?: number; readonly warning?: { readonly code: 'HandoffPublicationFailed'; readonly message: string };
}
export interface ApprovalResult {
  readonly featureName: string; readonly phase: ApprovablePhase; readonly approved: true;
  readonly canProgressToNext: boolean; readonly handoff: HandoffPublication;
  readonly approvedBy?: string; readonly reviewSidecar?: string;
}
export interface ReviewTestCasesResult {
  readonly featureName: string; readonly reviewed: true; readonly tasksRevision: number;
  readonly artifactSha256: string; readonly canApproveTasks: true; readonly handoff: HandoffPublication;
}
export interface FeatureRequest { readonly projectRoot: string; readonly featureName: string }
export interface InitializeFeatureRequest extends FeatureRequest {
  readonly description: string; readonly language?: 'en' | 'ja' | 'zh-TW';
}
export interface SubmitPhaseArtifactRequest extends FeatureRequest {
  readonly phase: ApprovablePhase; readonly content: string; readonly expectedRevision: number;
  readonly expectedArtifactSha256: string | null; readonly reviewTestCases?: boolean;
}
export interface PhaseSubmissionResult {
  readonly featureName: string; readonly phase: ApprovablePhase; readonly revision: number;
  readonly artifact: { readonly path: string; readonly sha256: string };
  readonly validation: { readonly status: 'passed' | 'failed'; readonly blockers: readonly { code: string; message: string; reference?: string }[] };
  readonly approvalRequired: boolean;
  /** For a gated feature only: the section of the review rules for the next step. */
  readonly guide?: string;
  /** For a tasks revision of a gated feature only: every e2e case and each criterion with no test. */
  readonly acceptance?: AcceptanceSummary;
  /** For a tasks revision of a gated feature only: whether a CI configuration contains the regression command. */
  readonly ciReport?: CiReport;
}
/** A feature inside its lock. */
/** What one task action observed outside the feature lock. */
interface TaskObservation {
  readonly tree?: TreeBinding | undefined;
  readonly unmatched?: readonly string[] | undefined;
  readonly outcome?: ObservedEvidence;
  /** For the completion of an owner task: the test files before the command, and the tree after it. */
  readonly e2e?: { readonly before: CoveredCompletion['files']; readonly tree: TreeBinding };
}
interface LockedSpec { readonly projectRoot: string; readonly featureRoot: string; readonly spec: WorkflowSpecV5; commitSpec(next: WorkflowSpecV5): Promise<void> }

/** The locked view of a gated feature that the review and gate tools work on. */
export interface GatedFeature {
  readonly projectRoot: string;
  readonly featureRoot: string;
  readonly featureName: string;
  readonly gates: ReviewGates;
  readonly approvals: Readonly<Record<ApprovablePhase, PhaseRecord>>;
  /** The task records: their revision, and whether every task is complete. Absent before the implementation starts. */
  readonly implementation?: { readonly revision: number; readonly complete: boolean };
  /** The text of a phase artifact; an artifact that differs from its record gives `ArtifactDrift`. */
  readArtifact(phase: ApprovablePhase): Promise<string>;
  /** The settings of the project config file and the environment, as they are now. */
  evidenceSettings(): Promise<EvidenceSettings>;
  /** Writes the next gates, inside the lock and with a compare-and-swap on the file. */
  commitGates(next: ReviewGates): Promise<void>;
}
export interface DurableFeatureStatus {
  readonly featureName: string; readonly phase: WorkflowPhase; readonly currentPhase: WorkflowPhase;
  readonly nextAction: NextAction; readonly blockers: readonly string[];
  readonly phases: Record<ApprovablePhase, PhaseRecord & { observedArtifactSha256?: string }>;
  readonly checkpoint: { required: boolean; reviewed: boolean; reviewedRevision?: number; reviewedArtifactSha256?: string };
  readonly implementation?: { revision: number; completed: number; total: number; active: number; blocked: number; tasks?: Readonly<Record<string, TaskEvidenceStatus>> };
  /** The mode the server resolved for this project: who may supply task evidence. */
  readonly evidenceMode?: EvidenceMode;
  /** The project's fixed completion command, when `.spec/sdd-config.json` sets a valid one. */
  readonly verifyCommand?: readonly string[];
  /** Paths changed since the latest verified completion; status reports, the human decides. */
  readonly verificationDrift?: VerificationDrift;
  /** Present when a completed task exists but the tree cannot be compared, so silence is never read as verified. */
  readonly verificationBinding?: 'unavailable';
  /** For a gated feature only: its review cycles, and the section of the review rules for the next action. */
  readonly gates?: GatesStatus;
  readonly guide?: string;
}
/** A feature that the list cannot read, with the error that its own status gives. */
export interface UnreadableFeature { readonly featureName: string; readonly code: string; readonly message: string }
export interface FeatureList {
  readonly features: readonly DurableFeatureStatus[];
  /** Absent when every feature is readable. */
  readonly unreadable?: readonly UnreadableFeature[];
}
export interface VerificationDrift {
  readonly taskNumber: string;
  readonly changedPaths: readonly string[];
  readonly pathsTruncated: boolean;
  readonly pathsUnavailable?: true;
}
/** Per-task view of recorded evidence: which side observed each entry. */
export interface TaskEvidenceStatus {
  readonly status: TaskStatus;
  readonly evidence: { readonly red?: EvidenceSource; readonly green?: EvidenceSource; readonly verification?: EvidenceSource };
  readonly redClassification?: EvidenceClassification;
  /** `bound` when the latest evidence (or the start, before any evidence) carries a working-tree fingerprint. */
  readonly binding: TreeBindingStatus;
}
export type TreeBindingStatus = 'bound' | 'unbound';
/** Read-only view for advisory checks; carries no handle that can mutate workflow state. */
export interface AdvisorySnapshot {
  readonly featureName: string;
  readonly description: string;
  readonly phase: ApprovablePhase;
  readonly revision: number;
  readonly recordedSha256?: string;
  readonly observedSha256?: string;
  readonly validationStatus: PhaseRecord['validation']['status'];
  readonly content: string;
  readonly requirementsContent?: string;
  readonly designContent?: string;
  readonly implementation?: {
    readonly revision: number;
    readonly tasks: Readonly<Record<string, { readonly status: TaskStatus; readonly tddRequired: boolean; readonly acceptanceCriteria: string; readonly red?: AdvisoryRedEntry }>>;
  };
}
/** The recorded RED as advisory checks see it: who observed it and what the runner printed. */
export interface AdvisoryRedEntry {
  readonly source: EvidenceSource;
  readonly command: string;
  readonly exitCode: number;
  readonly outputExcerpt?: string;
  readonly outputSha256?: string;
  readonly redClassification?: EvidenceClassification;
}
export interface RecordTaskProgressRequest extends FeatureRequest {
  readonly taskNumber: string; readonly action: 'start' | 'record-red' | 'record-green' | 'complete' | 'block' | 'record-e2e' | 'defer-e2e';
  readonly expectedRevision: number; readonly evidence?: { command: string; exitCode: number; summary: string };
  /** The test command the server runs itself; required for evidence actions in verified mode. */
  readonly run?: { readonly argv: readonly string[] };
  readonly affectedArtifacts?: string[]; readonly blocker?: string;
  /** `defer-e2e`: the e2e cases of the task that the human defers, and why. */
  readonly cases?: readonly string[]; readonly reason?: string;
}
/** What the server observed when it ran the evidence command; echoed in results and error details. */
export interface ObservedEvidenceResult {
  readonly exitCode?: number; readonly outputSha256?: string; readonly outputExcerpt: string; readonly durationMs: number;
  readonly truncated?: boolean; readonly redactions?: number; readonly classification?: EvidenceClassification; readonly spawnFailed?: string; readonly timedOut?: true;
}
export interface RecordTaskProgressResult {
  featureName: string; taskNumber: string; taskState: TaskStatus; revision: number; nextAction: NextAction; handoff: HandoffPublication;
  evidenceMode?: EvidenceMode; observed?: ObservedEvidenceResult; warnings?: readonly string[];
  /** For a gated feature only: the section of the review rules for the next step. */
  guide?: string;
  /** `record-e2e`: the mapped test files that the run covers. */
  coveredFiles?: readonly string[];
  /** `defer-e2e`: the deferred cases of the call with the stored reason. */
  deferred?: ReadonlyArray<{ readonly case: string; readonly reason: string }>;
}
interface WorkflowSpecV5 extends Record<string, unknown> {
  schema_version: 5; feature_name: string; description: string; language: string; phase: WorkflowPhase;
  approvals: Record<ApprovablePhase, PhaseRecord>;
  workflow_options: { review_test_cases: boolean | null };
  checkpoints: { test_cases: { required: boolean; reviewed: boolean; reviewed_at?: string; reviewed_revision?: number; reviewed_artifact_sha256?: string } };
  implementation?: {
    revision: number; tasks_revision: number; legacy_imported: boolean;
    tasks: Record<string, {
      title: string; tdd_required: boolean; dependencies: string[]; status: TaskStatus; blocker?: string;
      blocked_from?: 'in-progress' | 'red-observed' | 'green-observed'; evidence: { red?: ExecutionEvidence; green?: ExecutionEvidence; verification?: ExecutionEvidence };
      planned_artifacts: string[]; observed_artifacts: string[]; start_tree?: TreeBinding;
    }>;
  };
  /** Present only for a gated feature: one that a runtime with review rounds initialized. */
  review_gates?: ReviewGates;
}
type SpecTask = NonNullable<WorkflowSpecV5['implementation']>['tasks'][string];
interface JournalBytes { base64: string; sha256: string }
interface SubmissionJournal { schema_version: 1; spec: { prior: JournalBytes; next: JournalBytes }; artifact: { prior: JournalBytes | null; next: JournalBytes } }
const VALIDATION_STATUSES = new Set(['not-run', 'passed', 'failed', 'legacy-accepted'] as const);
const isNonNegativeInteger = (field: unknown): boolean => Number.isInteger(field) && (field as number) >= 0;
const TASK_STATUSES = new Set<TaskStatus>([
  'pending',
  'in-progress',
  'red-observed',
  'green-observed',
  'blocked',
  'completed',
]);


/** Lists the review fields that do not bind an `approve` verdict to this exact revision, or `file` when unreadable. */
function reviewMismatches(raw: string | null, request: ApprovalRequest, record: PhaseRecord): string[] {
  let review: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = raw !== null && raw.length <= 65_536 ? JSON.parse(raw) : undefined;
    review = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    review = undefined;
  }
  if (review === undefined) return ['file'];
  const expected: Record<string, unknown> = {
    reviewer: request.approvedBy, phase: request.phase, revision: record.revision, artifact_sha256: record.artifactSha256, verdict: 'approve',
  };
  return Object.keys(expected).filter((field) => review[field] !== expected[field]);
}

/** Reads the optional delegated-approval fields of a persisted phase record. */
function parseDelegatedApproval(record: Record<string, unknown>, phase: string): { approvedBy?: string; reviewSidecar?: string } {
  const out: { approvedBy?: string; reviewSidecar?: string } = {};
  for (const [disk, key] of [['approved_by', 'approvedBy'], ['review_sidecar', 'reviewSidecar']] as const) {
    const value = record[disk];
    if (value === undefined) continue;
    if (typeof value !== 'string') throw new GovernanceError('StateInvariantViolation', `${phase} delegated approval fields must be strings`);
    out[key] = value;
  }
  return out;
}

/** The delegated-approval fields to echo in a result, or none for a human approval. */
function delegatedFields(record: PhaseRecord): { approvedBy?: string; reviewSidecar?: string } {
  return record.approvedBy ? { approvedBy: record.approvedBy, reviewSidecar: record.reviewSidecar } : {};
}

@injectable()
export class WorkflowEngineService {
  private readonly validator = new WorkflowValidationService();

  constructor(
    @inject(TYPES.ContextCompactionService) private readonly contextCompactionService: ContextCompactionService,
    @inject(TYPES.LoggerPort) private readonly logger: LoggerPort,
    @inject(TYPES.FileSystemPort) private readonly fileSystem?: FileSystemPort,
    @inject(TYPES.EvidenceRunner) @optional() private readonly evidenceRunner?: EvidenceRunner,
    /** The server environment for evidence settings and child processes; `{}` when not injected. */
    @inject(TYPES.ProcessEnvironment) @optional() private readonly environment: Readonly<Record<string, string | undefined>> = {},
    /** Read-only git for working-tree bindings; without it every binding is unavailable. */
    @inject(TYPES.GitPort) @optional() private readonly git?: GitPort,
  ) {}

  /** The working-tree observation deadline; tests shorten it. */
  private readonly treeDeadlineMs: number = DEFAULT_TREE_DEADLINE_MS;

  async initializeFeature(request: InitializeFeatureRequest): Promise<Project> {
    validateFeatureName(request.featureName);
    if (!request.description || request.description.length > 20_000) {
      throw new GovernanceError('InvalidParams', 'description must contain 1-20000 characters');
    }
    if (!this.fileSystem) throw new GovernanceError('StateInvariantViolation', 'FileSystemPort is required');

    const absoluteProjectRoot = path.resolve(request.projectRoot);
    const metadataRoot = path.join(absoluteProjectRoot, '.spec');
    const specsRoot = path.join(metadataRoot, 'specs');
    const resolver = new SpecPathResolver(this.fileSystem);
    if (await this.fileSystem.exists(metadataRoot)) {
      await resolver.assertContained(absoluteProjectRoot, metadataRoot);
    } else {
      await this.fileSystem.mkdir(metadataRoot);
      await resolver.assertContained(absoluteProjectRoot, metadataRoot);
    }
    if (await this.fileSystem.exists(specsRoot)) {
      await resolver.assertContained(absoluteProjectRoot, specsRoot);
    } else {
      await this.fileSystem.mkdir(specsRoot);
      await resolver.assertContained(absoluteProjectRoot, specsRoot);
    }
    const resolved = await resolver.resolve(absoluteProjectRoot, request.featureName);
    const initializationLock = path.join(resolved.specsRoot, `.${request.featureName}.init.lock`);
    await resolver.assertContained(resolved.specsRoot, initializationLock);

    return withFilesystemLock(initializationLock, async (lease) => {
      // Older versions left empty feature directories behind; reuse those, never populated ones.
      const occupied = await this.fileSystem!.exists(resolved.featureRoot)
        && (await this.fileSystem!.readdir(resolved.featureRoot)).length > 0;
      if (occupied) {
        throw new GovernanceError('StateInvariantViolation', `Feature already exists: ${request.featureName}`);
      }
      await this.fileSystem!.mkdir(resolved.featureRoot);
      const now = new Date().toISOString();
      const empty = (): PhaseRecord => ({
        generated: false,
        approved: false,
        revision: 0,
        validation: { status: 'not-run', blockers: [] },
      });
      const spec: WorkflowSpecV5 = {
        schema_version: 5,
        feature_name: request.featureName,
        description: request.description,
        language: request.language ?? 'en',
        phase: WorkflowPhase.INIT,
        created_at: now,
        updated_at: now,
        approvals: { requirements: empty(), design: empty(), tasks: empty() },
        workflow_options: { review_test_cases: null },
        checkpoints: { test_cases: { required: false, reviewed: false } },
        review_gates: initialReviewGates(),
      };
      const specPath = path.join(resolved.featureRoot, 'spec.json');
      try {
        await resolver.assertContained(resolved.featureRoot, specPath);
        await this.persistSpecCas(specPath, null, spec, lease.assertHeld);
      } catch (error) {
        try {
          await rmdir(resolved.featureRoot);
        } catch {
          // Preserve a non-empty directory: another actor created content we do not own.
        }
        throw error;
      }
      return this.hydrateProject(resolved.projectRoot, request.featureName, spec);
    });
  }

  async submitPhaseArtifact(request: SubmitPhaseArtifactRequest): Promise<PhaseSubmissionResult> {
    if (!request.content || request.content.length > PHASE_CONTENT_CHARACTER_LIMIT) {
      throw new GovernanceError('InvalidParams', 'content must contain 1-1048576 characters');
    }
    return this.withLockedFeature(request.projectRoot, request.featureName, true, async ({ featureRoot, specPath, spec, assertHeld, currentSpecBytes }) => {
      await this.assertNoApprovedArtifactDrift(featureRoot, spec);
      const record = spec.approvals[request.phase];
      this.assertPriorApproved(request.phase, spec.approvals);
      if (record.approved) throw new GovernanceError('PhaseNotApproved', `${request.phase} is already approved. Reload status and continue with the next phase.`);
      if (record.revision !== request.expectedRevision) throw new GovernanceError('RevisionConflict', `Expected revision ${request.expectedRevision}, found ${record.revision}. Reload status and submit again with the current revision.`);
      const artifactPath = path.join(featureRoot, `${request.phase}.md`);
      const priorArtifact = await this.readOptional(artifactPath);
      const observedHash = priorArtifact === null ? null : sha256(priorArtifact);
      if (observedHash !== request.expectedArtifactSha256) {
        throw new GovernanceError('ArtifactDrift', `${request.phase}.md changed since it was observed. Reread the artifact and submit again with its current content.`, { observedArtifactSha256: observedHash });
      }
      if (request.phase === 'tasks') {
        if (typeof request.reviewTestCases !== 'boolean') throw new GovernanceError('InvalidParams', 'reviewTestCases is required for tasks');
        const persisted = spec.workflow_options.review_test_cases;
        if (persisted !== null && persisted !== request.reviewTestCases) throw new GovernanceError('StateInvariantViolation', 'reviewTestCases cannot be changed for this feature');
      }
      const upstream = await this.readUpstream(featureRoot, request.phase);
      const validation = this.validate(request.phase, request.content, { ...upstream, gated: spec.review_gates !== undefined });
      const artifactSha256 = sha256(request.content);
      const nextSpec: WorkflowSpecV5 = structuredClone(spec);
      nextSpec.phase = this.phaseValue(request.phase);
      nextSpec.updated_at = new Date().toISOString();
      nextSpec.approvals[request.phase] = {
        generated: true, approved: false, revision: record.revision + 1, artifactSha256,
        validation: { status: validation.status, checkedAt: new Date().toISOString(), blockers: validation.blockers },
      };
      for (const later of PHASES.slice(PHASES.indexOf(request.phase) + 1)) {
        if (nextSpec.approvals[later].generated) throw new GovernanceError('StateInvariantViolation', `Cannot revise ${request.phase} after ${later} was generated`);
      }
      if (request.phase === 'tasks') {
        nextSpec.workflow_options.review_test_cases = request.reviewTestCases!;
        nextSpec.checkpoints.test_cases = { required: request.reviewTestCases!, reviewed: false };
      }
      await this.commitPhaseSubmission(
        specPath,
        artifactPath,
        currentSpecBytes(),
        nextSpec,
        priorArtifact,
        request.content,
        assertHeld,
      );
      return {
        featureName: request.featureName, phase: request.phase, revision: record.revision + 1,
        artifact: { path: path.relative(request.projectRoot, artifactPath), sha256: artifactSha256 },
        validation, approvalRequired: validation.status === 'passed',
        ...(spec.review_gates ? await this.gatedSubmissionFields(request, submissionGuide(request.phase, validation.status, spec.review_gates, nextSpec.approvals), upstream.requirements ?? '') : {}),
      };
    });
  }

  /** What a submission of a gated feature adds: the next step, and for tasks the cases that the human reviews and the CI report. */
  private async gatedSubmissionFields({ projectRoot, phase, content }: SubmitPhaseArtifactRequest, nextGuide: string, requirements: string): Promise<Pick<PhaseSubmissionResult, 'guide' | 'acceptance' | 'ciReport'>> {
    const next = { guide: nextGuide };
    if (phase !== 'tasks') return next;
    const root = path.resolve(projectRoot);
    const { regressionCommand } = await this.evidenceSettings(root);
    return { ...next, acceptance: acceptanceSummary(content, requirements), ciReport: await ciReport(root, regressionCommand, this.fileSystem!) };
  }

  /** Gives a review or gate tool the locked state of a gated feature. Every other feature gets `GateNotApplicable` and no write. */
  async withGatedFeature<T>(request: FeatureRequest, action: (feature: GatedFeature) => Promise<T>): Promise<T> {
    return this.withLockedFeature(request.projectRoot, request.featureName, false, async ({ projectRoot, featureRoot, spec, commitSpec }) => {
      requireReviewGates(spec);
      await this.assertNoApprovedArtifactDrift(featureRoot, spec);
      return action(this.gatedFeature({ projectRoot, featureRoot, spec, commitSpec }));
    });
  }

  private gatedFeature({ projectRoot, featureRoot, spec, commitSpec }: LockedSpec): GatedFeature {
    return {
      projectRoot, featureRoot, featureName: spec.feature_name, gates: requireReviewGates(spec), approvals: spec.approvals,
      ...(spec.implementation ? { implementation: { revision: spec.implementation.revision, complete: this.allComplete(spec.implementation) } } : {}),
      readArtifact: async (phase) => {
        const content = await this.requireArtifact(featureRoot, phase);
        if (sha256(content) !== spec.approvals[phase].artifactSha256) throw new GovernanceError('ArtifactDrift', `${phase}.md differs from the submitted artifact. Inspect the changed artifact, then revise it in its phase Skill.`);
        return content;
      },
      evidenceSettings: () => this.evidenceSettings(projectRoot),
      commitGates: async (next) => {
        spec.review_gates = next;
        if (spec.implementation) spec.phase = this.implementationPhase(spec, spec.implementation);
        spec.updated_at = new Date().toISOString();
        await commitSpec(spec);
      },
    };
  }

  /** The next step after a task record. After the last task of a gated feature it is a gate and not the completion. */
  private async stepAfterTask(locked: LockedSpec): Promise<{ readonly nextAction: NextAction; readonly guide?: string }> {
    const nextAction = this.resolveNextAction(locked.spec);
    const gates = locked.spec.review_gates;
    if (!gates) return { nextAction };
    if (nextAction.kind !== 'complete' || gates.completed) return { nextAction, guide: statusGuide(nextAction, gates, locked.spec.approvals) };
    const view = await gateView(this.gatedFeature(locked), this.requireAtomicFileSystem(), savedTree(gates));
    return { nextAction: gateNextAction(gates, view), guide: gateGuide(gates, view) };
  }

  /** Tasks with an e2e case need the command that proves the acceptance criteria before the implementation starts. */
  private async assertRegressionCommand({ projectRoot, phase }: ApprovalRequest, spec: WorkflowSpecV5, artifact: string): Promise<void> {
    if (phase !== 'tasks' || !spec.review_gates || spec.approvals.tasks.approved || parseAcceptanceMap(artifact).cases.length === 0) return;
    const { regressionCommand } = await this.evidenceSettings(path.resolve(projectRoot));
    if (regressionCommand === undefined) {
      throw new GovernanceError('RegressionCommandMissing', 'The tasks have e2e cases, but evidence.regressionCommand of .spec/sdd-config.json is missing or not valid. Select a command with sdd-gate, then approve again.');
    }
  }

  async approve(request: ApprovalRequest): Promise<ApprovalResult> {
    return this.withLockedFeature(request.projectRoot, request.featureName, true, async ({ featureRoot, spec, commitSpec }) => {
      await this.assertNoApprovedArtifactDrift(featureRoot, spec);
      const record = spec.approvals[request.phase];
      if (!record.generated) throw new GovernanceError('PhaseNotApproved', `${request.phase} has not been submitted. Submit the phase artifact before approval.`);
      if (record.revision !== request.expectedRevision) throw new GovernanceError('RevisionConflict', 'The reviewed revision is stale. Reload status and review the current revision.');
      if (record.artifactSha256 !== request.expectedArtifactSha256) throw new GovernanceError('ArtifactDrift', 'The reviewed artifact hash is stale. Reload status and review the current artifact.');
      const artifact = await this.requireArtifact(featureRoot, request.phase);
      if (sha256(artifact) !== record.artifactSha256) throw new GovernanceError('ArtifactDrift', `${request.phase}.md differs from the submitted artifact. Inspect the changed artifact, then revise it in its phase Skill.`);
      this.assertPriorApproved(request.phase, spec.approvals);
      if (record.validation.status !== 'passed' && record.validation.status !== 'legacy-accepted') throw new GovernanceError('PhaseValidationFailed', `${request.phase} did not pass validation. Fix the listed blockers and submit the phase again.`, { blockers: record.validation.blockers });
      if (record.validation.status === 'passed') {
        const upstream = await this.readUpstream(featureRoot, request.phase);
        const validation = this.validate(request.phase, artifact, { ...upstream, gated: spec.review_gates !== undefined });
        if (validation.status !== 'passed') throw new GovernanceError('PhaseValidationFailed', `${request.phase} no longer validates. Fix the listed blockers and submit the phase again.`, { blockers: validation.blockers });
      }
      const checkpoint = spec.checkpoints.test_cases;
      if (request.phase === 'tasks' && spec.workflow_options.review_test_cases === true &&
          (!checkpoint.reviewed || checkpoint.reviewed_revision !== record.revision || checkpoint.reviewed_artifact_sha256 !== record.artifactSha256)) {
        throw new GovernanceError('PhaseNotApproved', 'The current tasks revision requires explicit test-case review. Record the test-case review decision before approving tasks.');
      }
      await this.assertRegressionCommand(request, spec, artifact);
      const commitApproval = await this.approveReviewCycle(request, featureRoot, spec, () => commitSpec(spec));
      const delegation = await this.resolveDelegatedApproval(request, featureRoot, record);
      if (!record.approved) {
        spec.approvals[request.phase] = {
          ...record, approved: true, ...delegation,
        };
        spec.phase = this.phaseValue(request.phase);
        this.startTaskE2E(request.phase, spec);
        spec.updated_at = new Date().toISOString();
        await commitApproval();
      }
      const handoff = await this.publishHandoff(request.projectRoot, request.featureName);
      return {
        featureName: request.featureName, phase: request.phase, approved: true, canProgressToNext: true, handoff,
        ...delegatedFields(spec.approvals[request.phase]),
      };
    });
  }

  /** The tasks approval of a gated feature starts the e2e check of its owner tasks. */
  private startTaskE2E(phase: ApprovablePhase, spec: WorkflowSpecV5): void {
    if (phase === 'tasks' && spec.review_gates) spec.review_gates = withTaskE2E(spec.review_gates);
  }

  /** Prepares the review cycle of a gated phase for an approval, and returns the write that ends it together with the approval. */
  private async approveReviewCycle(request: ApprovalRequest, featureRoot: string, spec: WorkflowSpecV5, commit: () => Promise<void>): Promise<() => Promise<void>> {
    const record = spec.approvals[request.phase];
    const cycle = spec.review_gates && !record.approved ? currentCycle(spec.review_gates, request.phase) : undefined;
    if (!cycle) return commit;
    if (request.approvedBy === undefined && request.reviewSidecar === undefined) return () => this.endReviewCycle(request.phase, featureRoot, spec, cycle, commit);
    await this.writeConsensusSidecars(request, featureRoot, record, spec.review_gates?.cycles[request.phase] ?? []);
    return commit;
  }

  private reviewContext(phase: ApprovablePhase, record: PhaseRecord, order: number): CycleContext {
    return { type: phase, order, content: String(record.revision), subject: `${record.revision}:${record.artifactSha256}` };
  }

  /**
   * A human approval is possible in every state of a review cycle. It overrules the open work, and the reviewers
   * of an open round no longer count. It also accepts each pending follow-up of the phase. A consensus for this exact
   * revision stays as it is.
   */
  private async endReviewCycle(phase: ApprovablePhase, featureRoot: string, spec: WorkflowSpecV5, stored: ReviewCycleRecord, commit: () => Promise<void>): Promise<void> {
    const gates = spec.review_gates as ReviewGates;
    const context = this.reviewContext(phase, spec.approvals[phase], gates.revision + 1);
    const cycle = settle(stored, context);
    const { cycles: ended, accepted = [] } = applyReviewEvent(gates.cycles[phase] ?? [], { kind: 'approve' }, context);
    if (cycle.state === 'consensus' && accepted.length === 0) return commit();
    const overruled = cycle.state === 'consensus' ? [] : [...openFindings(cycle), ...requiredFixes(cycle)];
    const event = prepareEvent({ type: phase, cycle: cycle.cycle, n: cycle.events.length + 1, at: new Date().toISOString() }, 'decision', {
      decider: 'human', source: 'approval', subject: context.subject,
      decisions: [...overruled.map((finding) => ({ finding, decision: 'overruled' as const })), ...accepted.map((finding) => ({ finding, decision: 'accepted' as const }))], directed: [],
    });
    spec.review_gates = mutateGates(gates, (draft) => {
      const last = ended.at(-1) as ReviewCycleRecord;
      draft.cycles[phase] = [...ended.slice(0, -1), { ...last, events: [...last.events, event.entry] }];
    });
    await new ReviewEventStore(this.requireAtomicFileSystem(), featureRoot).commit([event], commit);
  }

  /** The first condition of a delegated approval that is not satisfied, or undefined. */
  private async missingConsensus(request: ApprovalRequest, record: PhaseRecord, cycle: ReviewCycleRecord, all: readonly ReviewCycleRecord[]): Promise<string | undefined> {
    if (settle(cycle, this.reviewContext(request.phase, record, 0)).state !== 'consensus') return 'state';
    if (hasPendingFollowUp(all)) return 'follow-ups';
    if (cycle.reviewers.some(({ status }) => status === 'dropped')) return 'dropped-reviewer';
    const settings = resolveApprovalSettings(await readProjectConfig(request.projectRoot, this.fileSystem));
    if (settings.mode !== 'delegated-reviewer') return 'approval.mode';
    const active = activeReviewers(cycle).map(({ name }) => name);
    if (!settings.reviewersExplicit || active.some((name) => !settings.reviewers.has(name))) return 'approval.reviewers';
    return request.approvedBy !== undefined && active.includes(request.approvedBy) ? undefined : 'approvedBy';
  }

  /** Writes the 7.1.0 sidecar of each active reviewer from the stored consensus. The 7.1.0 checks then run on it. */
  private async writeConsensusSidecars(request: ApprovalRequest, featureRoot: string, record: PhaseRecord, all: readonly ReviewCycleRecord[]): Promise<void> {
    const cycle = all.at(-1) as ReviewCycleRecord;
    const condition = await this.missingConsensus(request, record, cycle, all);
    if (condition) {
      throw new GovernanceError('ReviewConsensusMissing', `The reviewers cannot approve this phase, because the condition ${condition} is not satisfied. Ask the human the approval question.`, { condition });
    }
    const fileSystem = this.requireAtomicFileSystem();
    const store = new ReviewEventStore(fileSystem, featureRoot);
    await store.check(cycle);
    const sidecars = activeReviewers(cycle).map(({ name }) => ({ name, file: reviewSidecarPath(name, request.phase, record.revision) }));
    for (const { file } of sidecars) await store.assertInside(file);
    for (const { name, file } of sidecars) {
      const verdict = { reviewer: name, phase: request.phase, revision: record.revision, artifact_sha256: record.artifactSha256, verdict: 'approve', blockingFindings: [] };
      await fileSystem.writeFileAtomic(store.absolute(file), `${JSON.stringify(verdict)}\n`);
    }
  }

  /**
   * Checks a delegated approval. A human approval sends neither field and is unchanged.
   * The sidecar must hold an `approve` verdict for this exact phase, revision, and artifact SHA-256.
   */
  private async resolveDelegatedApproval(
    request: ApprovalRequest,
    featureRoot: string,
    record: PhaseRecord,
  ): Promise<{ approvedBy: string; reviewSidecar: string } | undefined> {
    if (request.approvedBy === undefined && request.reviewSidecar === undefined) return undefined;
    if (request.approvedBy === undefined || request.reviewSidecar === undefined) throw new GovernanceError('InvalidParams', 'approvedBy and reviewSidecar go together. Use both fields, or omit both for a human approval.');
    const settings = resolveApprovalSettings(await readProjectConfig(request.projectRoot, this.fileSystem));
    if (settings.mode !== 'delegated-reviewer') {
      throw new GovernanceError('PhaseNotApproved', 'Delegated approval is off for this project. Use the human approval question, or set approval.mode to delegated-reviewer.');
    }
    if (!settings.reviewers.has(request.approvedBy)) {
      throw new GovernanceError('PhaseNotApproved', 'This reviewer may not approve phases. Add the reviewer to approval.reviewers, or use the human approval question.');
    }
    const expected = reviewSidecarPath(request.approvedBy, request.phase, record.revision);
    if (request.reviewSidecar !== expected) {
      throw new GovernanceError('PhaseNotApproved', `The review sidecar path must be ${expected}. Write the review to that path and approve again.`);
    }
    const mismatched = reviewMismatches(await this.readOptional(path.join(featureRoot, expected)), request, record);
    if (mismatched.length > 0) {
      throw new GovernanceError('PhaseNotApproved', 'The review sidecar does not approve this exact revision and artifact. Run the reviewer on the current artifact and approve again.', { sidecar: expected, mismatched });
    }
    return { approvedBy: request.approvedBy, reviewSidecar: expected };
  }

  async reviewTestCases(request: ReviewTestCasesRequest): Promise<ReviewTestCasesResult> {
    return this.withLockedFeature(request.projectRoot, request.featureName, true, async ({ featureRoot, spec, commitSpec }) => {
      await this.assertNoApprovedArtifactDrift(featureRoot, spec);
      const tasks = spec.approvals.tasks;
      if (spec.workflow_options.review_test_cases !== true) throw new GovernanceError('StateInvariantViolation', 'Test-case review is not required');
      if (!tasks.generated) throw new GovernanceError('PhaseNotApproved', 'Tasks are not generated yet. Submit the tasks phase before test-case review.');
      if (tasks.revision !== request.expectedTasksRevision) throw new GovernanceError('RevisionConflict', 'The tasks review revision is stale. Reload status and review the current tasks revision.');
      if (tasks.artifactSha256 !== request.expectedArtifactSha256 || sha256(await this.requireArtifact(featureRoot, 'tasks')) !== request.expectedArtifactSha256) throw new GovernanceError('ArtifactDrift', 'The tasks artifact changed before review. Reload status and review the current tasks artifact.');
      const checkpoint = spec.checkpoints.test_cases;
      const alreadyReviewed = checkpoint.reviewed
        && checkpoint.reviewed_revision === tasks.revision
        && checkpoint.reviewed_artifact_sha256 === tasks.artifactSha256;
      if (!alreadyReviewed) {
        if (tasks.validation.status !== 'passed' || !spec.approvals.design.approved || tasks.approved) throw new GovernanceError('PhaseNotApproved', 'Tasks are not ready for test-case review. Submit passing tasks after design approval and before tasks approval.');
        spec.checkpoints.test_cases = { required: true, reviewed: true, reviewed_at: new Date().toISOString(), reviewed_revision: tasks.revision, reviewed_artifact_sha256: tasks.artifactSha256 };
        spec.updated_at = new Date().toISOString();
        await commitSpec(spec);
      }
      const handoff = await this.publishHandoff(request.projectRoot, request.featureName);
      return { featureName: request.featureName, reviewed: true, tasksRevision: tasks.revision, artifactSha256: tasks.artifactSha256!, canApproveTasks: true, handoff };
    });
  }

  async beginImplementation(request: FeatureRequest): Promise<{
    featureName: string; phase: WorkflowPhase.IMPLEMENTATION | WorkflowPhase.IMPLEMENTATION_COMPLETED; ready: true;
    revision: number; tasks: { completed: number; total: number; active: number; blocked: number }; nextAction: NextAction; handoff: HandoffPublication;
    /** For a gated feature: why the code review will be a human review. */
    warnings?: readonly string[];
    guide?: string;
  }> {
    const start = await this.observeFeatureStart(request);
    return this.withLockedFeature(request.projectRoot, request.featureName, true, async ({ projectRoot, featureRoot, spec, commitSpec }) => {
      await this.assertNoApprovedArtifactDrift(featureRoot, spec);
      const tasksRecord = spec.approvals.tasks;
      if (!tasksRecord.approved) throw new GovernanceError('PhaseNotApproved', 'Tasks are not approved. Approve the tasks phase before starting implementation.');
      if (sha256(await this.requireArtifact(featureRoot, 'tasks')) !== tasksRecord.artifactSha256) throw new GovernanceError('ArtifactDrift', 'Approved tasks artifact has drifted. Inspect the changed artifact, then revise it in the tasks phase Skill.');
      if (spec.workflow_options.review_test_cases === true) {
        const cp = spec.checkpoints.test_cases;
        if (!cp.reviewed || cp.reviewed_revision !== tasksRecord.revision || cp.reviewed_artifact_sha256 !== tasksRecord.artifactSha256) throw new GovernanceError('PhaseNotApproved', 'Tasks review checkpoint is stale. Record test-case review for the current tasks revision.');
      }
      if (!spec.implementation) {
        const content = await this.requireArtifact(featureRoot, 'tasks');
        const parsed = (() => {
          if (tasksRecord.validation.status === 'legacy-accepted') return this.parseLegacyTasks(content);
          const current = this.validator.parseTasks(content);
          if (current.status !== 'passed') {
            throw new GovernanceError(
              'PhaseValidationFailed',
              'Approved tasks no longer satisfy the executable task contract. Fix the listed blockers in the tasks phase Skill.',
              { blockers: current.blockers },
            );
          }
          return Object.entries(current.tasks).map(([id, task]) => ({ id, ...task }));
        })();
        if (parsed.length === 0) throw new GovernanceError('LegacyTaskConflict', 'Tasks artifact contains no executable leaf tasks. Add at least one executable task in the tasks phase Skill.');
        const taskStates: NonNullable<WorkflowSpecV5['implementation']>['tasks'] = {};
        for (const task of parsed) {
          taskStates[task.id] = {
            title: task.title, tdd_required: task.tddRequired, dependencies: [...task.dependencies],
            status: 'completed' in task && task.completed ? 'completed' : 'pending',
            evidence: {},
            planned_artifacts: [...task.plannedArtifacts],
            observed_artifacts: [],
          };
        }
        spec.implementation = { revision: tasksRecord.validation.status === 'legacy-accepted' ? 1 : 0, tasks_revision: tasksRecord.revision, legacy_imported: tasksRecord.validation.status === 'legacy-accepted', tasks: taskStates };
        spec.phase = this.implementationPhase(spec, spec.implementation);
        spec.updated_at = new Date().toISOString();
        if (start) spec.review_gates = mutateGates(requireReviewGates(spec), (draft) => { draft.feature_start = serializeTreeBinding(start); }, { observationOnly: true });
        await commitSpec(spec);
      }
      const handoff = await this.publishHandoff(request.projectRoot, request.featureName);
      const counts = this.implementationCounts(spec.implementation!);
      return { featureName: request.featureName, phase: spec.phase as WorkflowPhase.IMPLEMENTATION | WorkflowPhase.IMPLEMENTATION_COMPLETED, ready: true, revision: spec.implementation!.revision, tasks: counts, ...await this.stepAfterTask({ projectRoot, featureRoot, spec, commitSpec }), handoff, ...featureStartWarning(spec.review_gates) };
    });
  }

  /**
   * The tree at the start of a gated implementation, observed outside the feature lock. It is the base of the code
   * review. Any git problem gives an unavailable tree and never stops the start.
   */
  private async observeFeatureStart(request: FeatureRequest): Promise<TreeBinding | undefined> {
    const starts = await this.withLockedFeature(request.projectRoot, request.featureName, false, async ({ spec }) =>
      spec.review_gates !== undefined && !spec.implementation && spec.approvals.tasks.approved);
    return starts ? observeTree(this.git, path.resolve(request.projectRoot), this.treeDeadlineMs, { strict: true }) : undefined;
  }

  /**
   * Task actions on one feature are serialized by the evidence-run lock, so a command runs at most once at a time.
   * The command itself runs outside the feature lock, which stays free for status, JEV, and handoff reads;
   * the transition is checked before the run and again, against the current revision, before the commit.
   */
  async recordTaskProgress(original: RecordTaskProgressRequest): Promise<RecordTaskProgressResult> {
    if (original.action === 'record-e2e' || original.action === 'defer-e2e') return this.recordTaskE2E(original);
    return this.withEvidenceRunLock(original.projectRoot, original.featureName, async () => {
      const request = await this.withVerifyCommand(original);
      // The tree is observed before the command runs and outside the feature lock, so status reads stay free.
      const { tree, unmatched } = await this.observeForAction(request);
      const run = request.run && EVIDENCE_ACTIONS.has(request.action) ? await this.observeBeforeCommit(request, request.run, tree, unmatched) : undefined;
      return this.commitTaskProgress(request, { tree, unmatched, ...run });
    });
  }

  /** `record-e2e` and `defer-e2e`: the checks run before the command and again before the write, as for each task action. */
  private async recordTaskE2E(request: RecordTaskProgressRequest): Promise<RecordTaskProgressResult> {
    return this.withEvidenceRunLock(request.projectRoot, request.featureName, async () => {
      const before = await this.withLockedFeature(request.projectRoot, request.featureName, false, (locked) => this.e2eTask(locked, request));
      const attempt = request.action === 'record-e2e' ? await attemptRun(this, this.requireAtomicFileSystem(), request, before) : undefined;
      return this.withLockedFeature(request.projectRoot, request.featureName, true, async (locked) => {
        const task = await this.e2eTask(locked, request);
        const at = new Date().toISOString();
        locked.spec.review_gates = mutateGates(requireReviewGates(locked.spec), (draft, order) => {
          draft.task_e2e = attempt ? storeRun(task, attempt, order, at) : deferCases(task, request, at);
        }, { observationOnly: true });
        const deferred = locked.spec.review_gates.task_e2e?.deferred ?? {};
        return this.commitProgress(locked, request, task.settings, attempt
          ? { coveredFiles: Object.keys(attempt.files), ...(attempt.observed ? { observed: runDetails(attempt.observed) } : {}) }
          : { deferred: (request.cases ?? []).map((id) => ({ case: id, reason: deferred[id]?.reason ?? '' })) });
      });
    });
  }

  /** The task of an e2e action, with its cases and the present settings. */
  private async e2eTask({ projectRoot, featureRoot, spec }: LockedSpec, request: RecordTaskProgressRequest): Promise<E2ETask> {
    await this.assertNoApprovedArtifactDrift(featureRoot, spec);
    const { task } = this.currentTask(spec, request);
    const stored = spec.review_gates?.task_e2e;
    if (!stored) throw new GovernanceError('TaskTransitionInvalid', 'The tasks of this feature were approved with earlier rules, so no e2e check applies. Continue with the other task actions.');
    const allowed = request.action === 'record-e2e' ? E2E_RUN_STATES.has(task.status) : task.status !== 'completed';
    if (!allowed) this.invalidTransition(request.action, task.status);
    const { cases } = parseAcceptanceMap(await this.requireArtifact(featureRoot, 'tasks'));
    return { projectRoot, taskNumber: request.taskNumber, state: task.status as E2ETask['state'], cases, settings: await this.evidenceSettings(projectRoot), stored };
  }

  /** In verified mode, completion without a run uses the project verify command; the transition check compares any run with it. */
  private async withVerifyCommand(request: RecordTaskProgressRequest): Promise<RecordTaskProgressRequest> {
    if (request.action !== 'complete' || request.run) return request;
    const settings = await this.evidenceSettings(path.resolve(request.projectRoot));
    return settings.mode === 'verified' && settings.verifyCommand ? { ...request, run: { argv: [...settings.verifyCommand] } } : request;
  }

  /**
   * One tree scan for a tree action. For completion with a bound start and current tree, also the named artifacts
   * that did not change since start; undefined when either tree is unbound or the path set is unavailable,
   * and the 6.0.0 rule then applies.
   */
  private async observeForAction(request: RecordTaskProgressRequest): Promise<{ tree?: TreeBinding; unmatched?: readonly string[] }> {
    if (!TREE_ACTIONS.has(request.action)) return {};
    const projectRoot = path.resolve(request.projectRoot);
    const { start, strict } = this.git && this.fileSystem
      ? await this.withLockedFeature(request.projectRoot, request.featureName, false, async ({ spec }) => ({
          start: request.action === 'complete' ? spec.implementation?.tasks[request.taskNumber]?.start_tree : undefined, strict: spec.review_gates !== undefined,
        }))
      : { start: undefined, strict: false };
    const { tree, changed } = await compareTree(this.git, projectRoot, start, this.treeDeadlineMs, { strict });
    if (request.action !== 'complete' || tree.status !== 'bound' || changed.status !== 'ok' || !this.fileSystem) return { tree };
    const fileSystem = this.fileSystem;
    const specsRoot = path.join(projectRoot, '.spec', 'specs');
    // A spec path only needs to exist, so a symlink out of the specs root must not satisfy it.
    const specPathExists = async (file: string): Promise<boolean> => {
      const absolute = path.join(projectRoot, file);
      try {
        await new SpecPathResolver(fileSystem).assertContained(specsRoot, absolute);
      } catch {
        return false;
      }
      return fileSystem.exists(absolute);
    };
    return { tree, unmatched: await unmatchedArtifacts(this.normalizeArtifacts(request.affectedArtifacts ?? []), changed.paths, specPathExists) };
  }

  private async observeBeforeCommit(request: RecordTaskProgressRequest, run: NonNullable<RecordTaskProgressRequest['run']>, tree: TreeBinding | undefined, unmatched: readonly string[] | undefined): Promise<Pick<TaskObservation, 'outcome' | 'e2e'>> {
    const { projectRoot, settings, covered } = await this.withLockedFeature(request.projectRoot, request.featureName, false, async ({ projectRoot, featureRoot, spec }) => {
      await this.assertNoApprovedArtifactDrift(featureRoot, spec);
      const settings = await this.evidenceSettings(projectRoot);
      this.assertTransition(spec, request, { tree, settings, unmatched });
      const e2e = await this.completionTask({ projectRoot, featureRoot, spec }, request, settings);
      const covered = e2e ? await assertCompletion(this.requireAtomicFileSystem(), request, e2e, { tree, hasGreen: this.hasGreen(spec, request) }) : undefined;
      return { projectRoot, settings: e2e ? completionSettings(request, e2e) : settings, covered };
    });
    const outcome = await this.runEvidence(run.argv, projectRoot, settings);
    // The command can change a file, so the second e2e check uses the tree after it.
    return { outcome, ...(covered ? { e2e: { before: covered.files, tree: await lookAtTree(this.changeSource(projectRoot)) } } : {}) };
  }

  private hasGreen(spec: WorkflowSpecV5, { taskNumber }: RecordTaskProgressRequest): boolean {
    return spec.implementation?.tasks[taskNumber]?.evidence.green !== undefined;
  }

  /** The task of a completion in a feature with the e2e check, or undefined when the rules of version 7.2.1 apply. */
  private async completionTask({ projectRoot, featureRoot, spec }: Pick<LockedSpec, 'projectRoot' | 'featureRoot' | 'spec'>, request: RecordTaskProgressRequest, settings: EvidenceSettings): Promise<E2ETask | undefined> {
    const stored = spec.review_gates?.task_e2e;
    if (request.action !== 'complete' || !stored) return undefined;
    const { cases } = parseAcceptanceMap(await this.requireArtifact(featureRoot, 'tasks'));
    const state = this.currentTask(spec, request).task.status as E2ETask['state'];
    return { projectRoot, taskNumber: request.taskNumber, state, cases, settings, stored };
  }

  /** The e2e check at the write of a completion. Its runs are stored with the completion. */
  private async coverCompletion(locked: LockedSpec, request: RecordTaskProgressRequest, settings: EvidenceSettings, { tree, outcome, e2e }: TaskObservation): Promise<void> {
    const task = await this.completionTask(locked, request, settings);
    if (!task) return;
    const moment = { tree: e2e?.tree ?? tree, hasGreen: this.hasGreen(locked.spec, request), ...(e2e ? { before: e2e.before } : {}) };
    const covered: CoveredCompletion | undefined = await assertCompletion(this.requireAtomicFileSystem(), request, task, moment);
    if (!covered) return;
    locked.spec.review_gates = mutateGates(requireReviewGates(locked.spec), (draft, order) => {
      draft.task_e2e = storeCompletion(request, task, covered, { order, at: new Date().toISOString(), observed: outcome, tree: moment.tree });
    }, { observationOnly: true });
  }

  private currentTask(spec: WorkflowSpecV5, request: RecordTaskProgressRequest): { implementation: NonNullable<WorkflowSpecV5['implementation']>; task: SpecTask } {
    const implementation = spec.implementation;
    if (!implementation) throw new GovernanceError('TaskTransitionInvalid', 'Implementation has not started. Start implementation before changing task state.');
    if (implementation.revision !== request.expectedRevision) throw new GovernanceError('RevisionConflict', 'Implementation revision is stale. Reload status and submit again with the current revision.');
    const task = implementation.tasks[request.taskNumber];
    if (!task) throw new GovernanceError('TaskTransitionInvalid', `Unknown task ${request.taskNumber}. Use a task number from the approved tasks artifact.`);
    return { implementation, task };
  }

  /** Every precondition of the action, without mutating the spec. */
  private assertTransition(spec: WorkflowSpecV5, request: RecordTaskProgressRequest, context: TransitionContext) {
    const { implementation, task } = this.currentTask(spec, request);
    const incomplete = task.dependencies.filter((dependency) => implementation.tasks[dependency]?.status !== 'completed');
    if (request.action === 'start' && incomplete.length > 0) throw new GovernanceError('TaskDependencyIncomplete', 'Task dependencies are incomplete. Complete the listed dependency tasks first.', { dependencies: incomplete });
    const prior = task.status;
    this.assertEvidenceActionAllowed(task, request, prior, context.settings.mode);
    this.assertContinuity(task, request, context);
    this.assertVerifyCommand(request, context.settings);
    if (request.action === 'complete' && context.unmatched && context.unmatched.length > 0) {
      throw new GovernanceError('ObservedArtifactMismatch', 'Name only artifacts that changed since the task started. Remove the listed paths or make the change first.', { unmatched: [...context.unmatched] });
    }
    return { implementation, task, prior };
  }

  private assertEvidenceActionAllowed(task: NonNullable<WorkflowSpecV5['implementation']>['tasks'][string], request: RecordTaskProgressRequest, prior: TaskStatus, mode: EvidenceMode): void {
    if (request.action === 'record-red' && (!task.tdd_required || !this.canRecordRed(task.evidence.red, prior))) this.invalidTransition(request.action, prior);
    if (request.action === 'record-green' && (!task.tdd_required || prior !== 'red-observed')) this.invalidTransition(request.action, prior);
    if (request.action === 'record-green' && mode === 'verified') this.assertRedNotSetup(task.evidence.red);
    if (request.action !== 'complete') return;
    if (prior !== (task.tdd_required ? 'green-observed' : 'in-progress')) this.invalidTransition(request.action, prior);
    if (task.planned_artifacts.length > 0 && this.normalizeArtifacts(request.affectedArtifacts ?? []).length === 0) {
      throw new GovernanceError('TaskTransitionInvalid', 'At least one observed artifact is required. Name the changed artifacts when completing the task.');
    }
  }

  private async commitTaskProgress(request: RecordTaskProgressRequest, observation: TaskObservation): Promise<RecordTaskProgressResult> {
    const { outcome, tree, unmatched } = observation;
    return this.withLockedFeature(request.projectRoot, request.featureName, true, async (locked) => {
      const { projectRoot, featureRoot, spec } = locked;
      await this.assertNoApprovedArtifactDrift(featureRoot, spec);
      const settings = await this.evidenceSettings(projectRoot);
      let observed: ObservedEvidenceResult | undefined;
      const { task, prior } = this.assertTransition(spec, request, { tree, settings, unmatched });
      if (request.action === 'start') {
        if (prior === 'pending') { task.status = 'in-progress'; if (tree) task.start_tree = tree; }
        else if (prior === 'blocked' && task.blocked_from) { task.status = task.blocked_from; delete task.blocker; delete task.blocked_from; }
        else this.invalidTransition(request.action, prior);
      } else if (request.action === 'record-red') {
        const obtained = this.obtainEvidence(request, settings, 'red', outcome);
        if (obtained.evidence.exitCode === 0) this.invalidTransition(request.action, prior, obtained.observed);
        task.status = 'red-observed'; task.evidence.red = bindEvidence(obtained.evidence, tree, false); observed = obtained.observed;
      } else if (request.action === 'record-green') {
        const obtained = this.obtainEvidence(request, settings, 'green', outcome);
        if (obtained.evidence.exitCode !== 0) this.invalidTransition(request.action, prior, obtained.observed);
        task.status = 'green-observed'; task.evidence.green = bindEvidence(obtained.evidence, tree, false); observed = obtained.observed;
      } else if (request.action === 'complete') {
        const artifacts = this.normalizeArtifacts(request.affectedArtifacts ?? []);
        const obtained = this.obtainEvidence(request, settings, 'verification', outcome);
        if (obtained.evidence.exitCode !== 0) this.invalidTransition(request.action, prior, obtained.observed);
        await this.coverCompletion(locked, request, settings, observation);
        task.status = 'completed'; task.evidence.verification = bindEvidence(obtained.evidence, tree, true); task.observed_artifacts = artifacts; observed = obtained.observed;
      } else {
        if (!['in-progress', 'red-observed', 'green-observed'].includes(prior) || !request.blocker?.trim()) this.invalidTransition(request.action, prior);
        if (request.blocker.length > 2_000) throw new GovernanceError('InvalidParams', 'Task blocker exceeds 2000 characters');
        task.status = 'blocked'; task.blocked_from = prior as 'in-progress' | 'red-observed' | 'green-observed'; task.blocker = request.blocker.trim();
      }
      return this.commitProgress(locked, request, settings, observed ? { observed } : {});
    });
  }

  /** Writes the changed task records and describes the next step. */
  private async commitProgress(locked: LockedSpec, request: RecordTaskProgressRequest, settings: EvidenceSettings, extra: Partial<RecordTaskProgressResult>): Promise<RecordTaskProgressResult> {
    const { spec, commitSpec } = locked;
    const { implementation, task } = this.currentTask(spec, request);
    implementation.revision += 1;
    spec.phase = this.implementationPhase(spec, implementation);
    spec.updated_at = new Date().toISOString();
    await commitSpec(spec);
    const handoff = await this.publishHandoff(request.projectRoot, request.featureName);
    return {
      featureName: request.featureName, taskNumber: request.taskNumber, taskState: task.status, revision: implementation.revision, ...await this.stepAfterTask(locked), handoff,
      evidenceMode: settings.mode, ...extra,
      ...(settings.warnings.length > 0 ? { warnings: settings.warnings } : {}),
    };
  }

  private async evidenceSettings(projectRoot: string): Promise<EvidenceSettings> {
    return resolveEvidenceSettings(this.environment, await readProjectConfig(projectRoot, this.fileSystem));
  }

  /**
   * In verified mode, GREEN must run the command RED ran, on a working tree that changed since RED.
   * Each part is skipped when RED lacks the matching record (an argv or a bound tree).
   */
  private assertContinuity(task: SpecTask, request: RecordTaskProgressRequest, context: TransitionContext): void {
    const red = task.evidence.red;
    if (request.action !== 'record-green' || context.settings.mode !== 'verified' || !request.run || red?.source !== 'engine') return;
    if (red.argv && !sameArgv(red.argv, request.run.argv)) {
      throw new GovernanceError('EvidenceContinuityViolation', 'Run GREEN with the same run.argv that RED used. Record RED again first if the test command must change.', { reason: 'argv-mismatch', expectedArgv: [...red.argv] });
    }
    const before = red.workingTree;
    const now = context.tree;
    if (before?.status === 'bound' && now?.status === 'bound' && before.sha256 === now.sha256) {
      throw new GovernanceError('EvidenceContinuityViolation', 'Change the implementation before recording GREEN. The working tree matches the tree RED observed.', { reason: 'unchanged-tree' });
    }
  }

  /** A configured verify command is the only completion command in verified mode. */
  private assertVerifyCommand(request: RecordTaskProgressRequest, settings: EvidenceSettings): void {
    const verifyCommand = settings.verifyCommand;
    if (request.action !== 'complete' || settings.mode !== 'verified' || !verifyCommand || !request.run) return;
    if (!sameArgv(verifyCommand, request.run.argv)) {
      throw new GovernanceError('VerifyCommandMismatch', 'Omit run, or pass the project verify command for completion. The configured command is in details.verifyCommand.', { verifyCommand: [...verifyCommand] });
    }
  }

  /** An engine RED that failed at setup proves nothing about behavior, so it cannot unlock GREEN in verified mode; self-reported mode is the rollback. */
  private assertRedNotSetup(red: ExecutionEvidence | undefined): void {
    if (red?.source === 'engine' && red.redClassification === 'setup') {
      throw new GovernanceError('RedSetupFailure', 'Fix the test setup so the test fails on an assertion. Record RED again before recording GREEN.');
    }
  }

  /** A RED may be recorded again only over an engine observation that did not prove an assertion failure. */
  private canRecordRed(red: ExecutionEvidence | undefined, prior: TaskStatus): boolean {
    if (prior === 'in-progress') return true;
    return prior === 'red-observed' && red?.source === 'engine' && red.redClassification !== 'assertion';
  }

  /** Runs one evidence command and gives every outcome, also a timeout. The caller holds the evidence-run lock. */
  async runCommand(argv: readonly string[], projectRoot: string, settings: EvidenceSettings, redact?: EvidenceRunRequest['redact']): Promise<EvidenceRunOutcome> {
    if (!this.evidenceRunner) throw new GovernanceError('EvidenceRunnerUnavailable', 'No evidence runner is wired into the workflow engine, so the server cannot run the command.');
    return this.evidenceRunner.run({ argv, projectRoot, settings, serverEnv: this.environment, ...(redact ? { redact } : {}) });
  }

  /** The git access of the gates for one project. */
  changeSource(projectRoot: string): ChangeSource {
    return { git: this.git, projectRoot: path.resolve(projectRoot), deadlineMs: this.treeDeadlineMs };
  }

  /** Runs the command with no lock but the evidence-run lock held; a timeout or spawn failure writes nothing. */
  async runEvidence(argv: readonly string[], projectRoot: string, settings: EvidenceSettings, redact?: EvidenceRunRequest['redact']): Promise<ObservedEvidence> {
    const outcome = await this.runCommand(argv, projectRoot, settings, redact);
    if (outcome.kind === 'timed-out') {
      throw new GovernanceError('EvidenceRunTimedOut', `The evidence command did not finish within ${settings.timeoutMs} ms.`, {
        observed: { outputExcerpt: outcome.outputExcerpt, durationMs: outcome.durationMs, truncated: outcome.truncated },
      });
    }
    if (outcome.kind === 'spawn-failed') {
      throw new GovernanceError('TaskTransitionInvalid', `The evidence command could not start (${outcome.reason}). Fix the program name or PATH, then submit the action again.`, {
        observed: { spawnFailed: outcome.reason, outputExcerpt: outcome.outputExcerpt, durationMs: outcome.durationMs },
      });
    }
    return outcome;
  }

  /** The observed run when one happened; otherwise caller evidence, accepted only in self-reported mode. */
  private obtainEvidence(
    request: RecordTaskProgressRequest,
    settings: EvidenceSettings,
    slot: 'red' | 'green' | 'verification',
    outcome: ObservedEvidence | undefined,
  ): { evidence: ExecutionEvidence; observed?: ObservedEvidenceResult } {
    if (outcome) return { evidence: this.engineEvidence(outcome, slot), observed: this.observation(outcome, slot) };
    if (settings.mode === 'verified') {
      throw new GovernanceError('SelfReportedEvidenceRejected', 'Verified evidence mode is on. Pass the test command as run.argv; the server runs it and records the observed exit code.');
    }
    if (!request.evidence) throw new GovernanceError('TaskTransitionInvalid', 'Evidence is required for this action. Run the test through run.argv, or supply an evidence object in self-reported mode.');
    return { evidence: this.evidence(request.evidence) };
  }

  private observation(outcome: ObservedEvidence, slot: 'red' | 'green' | 'verification'): ObservedEvidenceResult {
    return {
      exitCode: outcome.exitCode, outputSha256: outcome.outputSha256, outputExcerpt: outcome.outputExcerpt, durationMs: outcome.durationMs,
      truncated: outcome.truncated, redactions: outcome.redactions,
      ...(slot === 'red' ? { classification: outcome.redClassification.classification } : {}),
    };
  }

  private engineEvidence(outcome: ObservedEvidence, slot: 'red' | 'green' | 'verification'): ExecutionEvidence {
    return {
      command: outcome.command.slice(0, 500),
      exitCode: outcome.exitCode,
      summary: outcome.outputExcerpt.trim().length === 0 ? '(no output)' : outcome.outputExcerpt.slice(0, 2_000),
      observedAt: new Date().toISOString(),
      source: 'engine',
      argv: [...outcome.argv],
      outputSha256: outcome.outputSha256,
      durationMs: outcome.durationMs,
      outputExcerpt: outcome.outputExcerpt,
      truncated: outcome.truncated,
      redactions: outcome.redactions,
      ...(slot === 'red' ? { redClassification: outcome.redClassification.classification } : {}),
    };
  }
  async getFeatureStatus(request: FeatureRequest): Promise<DurableFeatureStatus> {
    return this.featureStatus(request, true);
  }

  /** Drift needs git work outside the feature lock, so the list view skips it to keep its cost flat. */
  private async featureStatus(request: FeatureRequest, withDrift: boolean): Promise<DurableFeatureStatus> {
    const tree = withDrift ? await this.observeForGates(request) : undefined;
    const { status, anchor } = await this.withLockedFeature(
      request.projectRoot,
      request.featureName,
      false,
      async ({ projectRoot, featureRoot, spec, commitSpec, currentSpecBytes }) => {
        const storedBytes = currentSpecBytes();
        const base = await this.buildStatus(projectRoot, request.featureName, featureRoot, spec);
        return {
          status: withOlderCompletion(await this.withGateStatus(base, { projectRoot, featureRoot, spec, commitSpec }, { single: withDrift, tree }), storedBytes),
          anchor: withDrift ? this.latestVerification(spec) : undefined,
        };
      },
    );
    return anchor ? { ...status, ...(await this.verificationDrift(path.resolve(request.projectRoot), anchor)) } : status;
  }

  /** Looks at the tree outside the feature lock, only when the status of this feature needs it for its gates. */
  private async observeForGates(request: FeatureRequest): Promise<TreeBinding | undefined> {
    const needed = await this.withLockedFeature(request.projectRoot, request.featureName, false, async ({ spec }) =>
      spec.review_gates !== undefined && !spec.review_gates.completed && spec.implementation !== undefined && this.allComplete(spec.implementation));
    return needed ? lookAtTree(this.changeSource(request.projectRoot)) : undefined;
  }

  /**
   * Adds the review cycles and the gates of a gated feature. The status of one feature also checks the stored review
   * records, and it saves an observed change. The list view shows the stored state only. Every other feature keeps
   * its status unchanged.
   */
  private async withGateStatus(status: DurableFeatureStatus, locked: LockedSpec, { single, tree }: { single: boolean; tree: TreeBinding | undefined }): Promise<DurableFeatureStatus> {
    const { projectRoot, featureRoot, spec } = locked;
    const stored = spec.review_gates;
    if (!stored) return status;
    const conflicts = single ? await this.reviewRecordConflicts(featureRoot, stored) : [];
    const { regressionCommand } = await this.evidenceSettings(projectRoot);
    const shared = (gates: ReviewGates, progress: GateProgress): Pick<DurableFeatureStatus, 'blockers' | 'gates'> =>
      ({ blockers: [...status.blockers, ...conflicts.map(({ text }) => text), ...gateBlockers(gates)], gates: { ...gatesStatus(gates, spec.approvals, regressionCommand), ...progress } });

    if (status.nextAction.kind === 'complete' && !stored.completed) {
      const { gates, view } = await this.currentGates(this.gatedFeature(locked), tree);
      const damaged = conflicts.some(({ type }) => type === 'code');
      return { ...status, ...shared(gates, gateProgress(gates, view, damaged)), nextAction: gateNextAction(gates, view, damaged), guide: damaged ? guide('finish') : gateGuide(gates, view) };
    }
    const nextAction = reviewNextAction(status.nextAction, stored, spec.approvals);
    const tasks = spec.approvals.tasks.approved ? await this.readOptional(path.join(featureRoot, 'tasks.md')) : null;
    const hasCases = tasks === null || mappedTestFiles(tasks).length > 0;
    return { ...status, ...shared(stored, storedGateProgress(stored, hasCases)), nextAction, guide: statusGuide(nextAction, stored, spec.approvals) };
  }

  /** The gates for the content of `tree`. A new observation is saved in one write, together with its effect on a consensus. */
  private async currentGates(feature: GatedFeature, tree: TreeBinding | undefined): Promise<{ gates: ReviewGates; view: GateView }> {
    const { gates } = feature;
    const view = await gateView(feature, this.requireAtomicFileSystem(), tree ?? savedTree(gates));
    if (!tree || !observeView(gates, view).changed) return { gates, view };
    const next = applyGateChange(gates, view, () => undefined, { observationOnly: true });
    await feature.commitGates(next);
    return { gates: next, view };
  }

  /** One line for each review type whose current records are missing or changed. The runtime repairs nothing. */
  private async reviewRecordConflicts(featureRoot: string, gates: ReviewGates): Promise<Array<{ type: ReviewType; text: string }>> {
    const store = new ReviewEventStore(this.requireAtomicFileSystem(), featureRoot);
    const conflicts: Array<{ type: ReviewType; text: string }> = [];
    for (const type of REVIEW_TYPES) {
      const cycle = currentCycle(gates, type);
      try {
        if (cycle) await store.check(cycle);
      } catch (error) {
        conflicts.push({ type, text: `${type} review: ${error instanceof Error ? error.message : 'the records cannot be read'}` });
      }
    }
    return conflicts;
  }

  /** The completed task whose verification was observed last, with its tree when one was bound. */
  private latestVerification(spec: WorkflowSpecV5): VerificationAnchor | undefined {
    let latest: { taskNumber: string; tree: TreeBinding | undefined; observedAt: string } | undefined;
    for (const [taskNumber, task] of Object.entries(spec.implementation?.tasks ?? {})) {
      const verification = task.evidence.verification;
      if (task.status !== 'completed' || !verification) continue;
      if (!latest || verification.observedAt > latest.observedAt) latest = { taskNumber, tree: verification.workingTree, observedAt: verification.observedAt };
    }
    return latest && { taskNumber: latest.taskNumber, tree: latest.tree, strict: spec.review_gates !== undefined };
  }

  /** Compares the live tree with the latest verified one; never writes spec.json. */
  private async verificationDrift(
    projectRoot: string,
    anchor: VerificationAnchor,
  ): Promise<Pick<DurableFeatureStatus, 'verificationDrift' | 'verificationBinding'>> {
    const verified = anchor.tree;
    if (verified?.status !== 'bound' || !this.git) return { verificationBinding: 'unavailable' };
    const { tree: current, changed } = await compareTree(this.git, projectRoot, verified, this.treeDeadlineMs, { strict: anchor.strict });
    if (current.status !== 'bound') return { verificationBinding: 'unavailable' };
    if (current.sha256 === verified.sha256) return {};
    const drift: VerificationDrift = changed.status === 'ok'
      ? { taskNumber: anchor.taskNumber, changedPaths: changed.paths.slice(0, MAX_DRIFT_PATHS), pathsTruncated: changed.paths.length > MAX_DRIFT_PATHS }
      : { taskNumber: anchor.taskNumber, changedPaths: [], pathsTruncated: false, pathsUnavailable: true };
    return { verificationDrift: drift };
  }

  async loadFeatureContext(request: ContextLoadRequest): Promise<ContextLoadResult> {
    return this.withLockedFeature(
      request.projectRoot,
      request.featureName,
      false,
      async ({ featureRoot, spec }) => {
        await this.assertNoApprovedArtifactDrift(featureRoot, spec);
        return this.contextCompactionService.loadContext(request);
      },
    );
  }

  /** One feature that the runtime cannot read, for example an old legacy spec, does not hide the other features. */
  async listFeatureStatuses(request: { projectRoot: string }): Promise<FeatureList> {
    if (!this.fileSystem) throw new GovernanceError('StateInvariantViolation', 'FileSystemPort is required');
    const root = path.join(path.resolve(request.projectRoot), '.spec', 'specs');
    if (!(await this.fileSystem.exists(root))) return { features: [] };
    const features: DurableFeatureStatus[] = [];
    const unreadable: UnreadableFeature[] = [];
    for (const name of (await this.fileSystem.readdir(root)).sort()) {
      try {
        validateFeatureName(name);
      } catch (error) {
        if (error instanceof InvalidFeatureNameError) continue;
        throw error;
      }
      try {
        if (!(await this.fileSystem.stat(path.join(root, name))).isDirectory()) continue;
        features.push(await this.featureStatus({ projectRoot: request.projectRoot, featureName: name }, false));
      } catch (error) {
        const { code, message } = serializeToolError(error);
        unreadable.push({ featureName: name, code, message });
      }
    }
    return { features, ...(unreadable.length > 0 ? { unreadable } : {}) };
  }

  /**
   * Read-only view for advisory checks. Never commits state, publishes a handoff, or creates
   * files for an unknown feature (the lock helper would create the feature directory).
   */
  async readAdvisorySnapshot(request: FeatureRequest & { readonly phase: ApprovablePhase }): Promise<AdvisorySnapshot> {
    validateFeatureName(request.featureName);
    if (!this.fileSystem) throw new GovernanceError('StateInvariantViolation', 'FileSystemPort is required');
    const specPath = path.join(path.resolve(request.projectRoot), '.spec', 'specs', request.featureName, 'spec.json');
    if (!(await this.fileSystem.exists(specPath))) {
      throw new GovernanceError('StateInvariantViolation', `Feature metadata not found: ${request.featureName}`);
    }
    return this.withLockedFeature(request.projectRoot, request.featureName, false, async ({ featureRoot, spec }) => {
      const artifact = (name: string): Promise<string | null> => this.readOptional(path.join(featureRoot, `${name}.md`));
      const record = spec.approvals[request.phase];
      const content = await artifact(request.phase);
      const requirementsContent = request.phase === 'requirements' ? null : await artifact('requirements');
      const designContent = request.phase === 'tasks' ? await artifact('design') : null;
      const tasksContent = spec.implementation ? (request.phase === 'tasks' ? content : await artifact('tasks')) : null;
      const criteria = taskAcceptanceCriteria(tasksContent ?? '');
      return {
        featureName: request.featureName,
        description: spec.description,
        phase: request.phase,
        revision: record.revision,
        recordedSha256: record.artifactSha256,
        observedSha256: content === null ? undefined : sha256(content),
        validationStatus: record.validation.status,
        content: content ?? '',
        requirementsContent: requirementsContent ?? undefined,
        designContent: designContent ?? undefined,
        implementation: spec.implementation && {
          revision: spec.implementation.revision,
          tasks: Object.fromEntries(Object.entries(spec.implementation.tasks).map(([id, task]) => [
            id,
            {
              status: task.status,
              tddRequired: task.tdd_required,
              acceptanceCriteria: criteria[id] ?? '',
              ...(task.evidence.red ? { red: this.advisoryRed(task.evidence.red) } : {}),
            },
          ])),
        },
      };
    });
  }

  private advisoryRed(red: ExecutionEvidence): AdvisoryRedEntry {
    return {
      source: red.source ?? 'caller',
      command: red.command,
      exitCode: red.exitCode,
      ...(red.outputExcerpt !== undefined ? { outputExcerpt: red.outputExcerpt } : {}),
      ...(red.outputSha256 !== undefined ? { outputSha256: red.outputSha256 } : {}),
      ...(red.redClassification !== undefined ? { redClassification: red.redClassification } : {}),
    };
  }

  async loadProject(request: FeatureRequest): Promise<Project> {
    return this.withLockedFeature(request.projectRoot, request.featureName, false, async ({ projectRoot, spec }) => this.hydrateProject(projectRoot, request.featureName, spec));
  }

  /** Serializes task actions on one feature, including the evidence command, without holding the feature lock. */
  /** Also held by a gate command, so one feature never runs two evidence commands at once. */
  async withEvidenceRunLock<T>(projectRoot: string, featureName: string, action: () => Promise<T>): Promise<T> {
    if (!this.fileSystem) throw new GovernanceError('StateInvariantViolation', 'FileSystemPort is required');
    const resolver = new SpecPathResolver(this.fileSystem);
    const resolved = await resolver.resolve(projectRoot, featureName);
    if (!(await this.fileSystem.exists(resolved.featureRoot))) {
      throw new GovernanceError('StateInvariantViolation', `Feature metadata not found: ${featureName}`);
    }
    const lockPath = path.join(resolved.featureRoot, EVIDENCE_RUN_LOCK);
    await resolver.assertContained(resolved.featureRoot, lockPath);
    return withFilesystemLock(lockPath, () => action());
  }

  private async withLockedFeature<T>(
    projectRoot: string,
    featureName: string,
    mutate: boolean,
    action: (value: {
      projectRoot: string;
      featureRoot: string;
      specPath: string;
      spec: WorkflowSpecV5;
      assertHeld(): Promise<void>;
      commitSpec(next: WorkflowSpecV5): Promise<void>;
      currentSpecBytes(): string;
    }) => Promise<T>,
  ): Promise<T> {
    if (!this.fileSystem) throw new GovernanceError('StateInvariantViolation', 'FileSystemPort is required');
    const resolver = new SpecPathResolver(this.fileSystem);
    const resolved = await resolver.resolve(projectRoot, featureName);
    // The lock helper creates its parent directory; never let it materialize a missing feature.
    if (!(await this.fileSystem.exists(resolved.featureRoot))) {
      throw new GovernanceError('StateInvariantViolation', `Feature metadata not found: ${featureName}`);
    }
    const lockPath = path.join(resolved.featureRoot, '.workflow.lock');
    await resolver.assertContained(resolved.featureRoot, lockPath);
    return withFilesystemLock(lockPath, async (lease) => {
      await this.assertGovernedFilesContained(resolved.featureRoot);
      await this.recoverSubmission(resolved.featureRoot, lease.assertHeld);
      const specPath = path.join(resolved.featureRoot, 'spec.json');
      const raw = await this.readRequired(specPath, `Feature metadata not found: ${featureName}`);
      const rawSpec = this.parseSpecBytes(raw);
      const spec = this.normalizeSpec(rawSpec, resolved.featureRoot);
      if (spec.feature_name !== featureName) {
        throw new GovernanceError(
          'StateInvariantViolation',
          `Feature metadata name does not match directory: ${featureName}`,
        );
      }
      let expectedSpecBytes = raw;
      const commitSpec = async (next: WorkflowSpecV5): Promise<void> => {
        expectedSpecBytes = await this.persistSpecCas(
          specPath,
          expectedSpecBytes,
          next,
          lease.assertHeld,
        );
      };
      const currentSpecBytes = (): string => expectedSpecBytes;
      if (mutate && rawSpec.schema_version !== 5) {
        await commitSpec(spec);
      }
      return action({
        projectRoot: resolved.projectRoot,
        featureRoot: resolved.featureRoot,
        specPath,
        spec,
        assertHeld: lease.assertHeld,
        commitSpec,
        currentSpecBytes,
      });
    });
  }

  private normalizeSpec(raw: Record<string, unknown>, featureRoot: string): WorkflowSpecV5 {
    if (raw.schema_version === 5) return this.normalizeV5(raw);
    if (
      raw.schema_version !== undefined
      && (!Number.isInteger(raw.schema_version)
        || (raw.schema_version as number) < 1
        || (raw.schema_version as number) > 4)
    ) {
      throw new GovernanceError('LegacyStateConflict', `Unsupported workflow schema: ${String(raw.schema_version)}. Restore a supported workflow state file.`);
    }
    const accepted = new Set(['init', 'requirements-generated', 'requirements-approved', 'design-generated', 'design-approved', 'tasks-generated', 'tasks-approved', 'implementation-ready', 'implementation', 'completed', 'implementation-completed']);
    const legacyPhase = typeof raw.phase === 'string' ? raw.phase : 'init';
    if (!accepted.has(legacyPhase)) throw new GovernanceError('LegacyStateConflict', `Unknown legacy phase: ${legacyPhase}. Correct the phase in the workflow state file.`);
    const legacyApprovals = raw.approvals && typeof raw.approvals === 'object' ? raw.approvals as Record<string, unknown> : {};
    const approvals = {} as Record<ApprovablePhase, PhaseRecord>;
    for (const phase of PHASES) {
      const value = legacyApprovals[phase] && typeof legacyApprovals[phase] === 'object' ? legacyApprovals[phase] as Record<string, unknown> : {};
      const generated = value.generated === true;
      const approved = value.approved === true;
      if (approved && !generated) throw new GovernanceError('LegacyStateConflict', `${phase} is approved but not generated. Correct the approval records in the workflow state file.`);
      const artifact = this.readOptionalSync(path.join(featureRoot, `${phase}.md`));
      if (generated && artifact === null) throw new GovernanceError('LegacyStateConflict', `Generated ${phase} artifact is missing. Restore the artifact file or correct the workflow state file.`);
      approvals[phase] = {
        generated,
        approved,
        revision: generated ? 1 : 0,
        artifactSha256: generated && artifact !== null ? sha256(artifact) : undefined,
        validation: { status: approved ? 'legacy-accepted' : 'not-run', blockers: [] },
      };
    }
    for (const phase of PHASES) {
      if (!approvals[phase].generated || approvals[phase].approved) continue;
      const content = this.readOptionalSync(path.join(featureRoot, `${phase}.md`)) ?? '';
      const requirementsContent = this.readOptionalSync(path.join(featureRoot, 'requirements.md')) ?? '';
      const designContent = this.readOptionalSync(path.join(featureRoot, 'design.md')) ?? '';
      const validation = this.validate(phase, content, { requirements: requirementsContent, design: designContent });
      approvals[phase] = {
        ...approvals[phase],
        validation: {
          status: validation.status,
          checkedAt: typeof raw.updated_at === 'string' ? raw.updated_at : undefined,
          blockers: validation.blockers,
        },
      };
    }
    this.assertLegacyOrdering(approvals);
    this.assertLegacyPhaseRank(legacyPhase, approvals, raw);
    const optionsRaw = raw.workflow_options && typeof raw.workflow_options === 'object' ? raw.workflow_options as Record<string, unknown> : {};
    const checkpointRaw = raw.checkpoints && typeof raw.checkpoints === 'object' ? raw.checkpoints as Record<string, unknown> : {};
    const testRaw = (checkpointRaw.test_cases ?? checkpointRaw.testCases) as Record<string, unknown> | undefined;
    const legacyRequired = typeof testRaw?.required === 'boolean' ? testRaw.required : undefined;
    const choice = typeof optionsRaw.review_test_cases === 'boolean'
      ? optionsRaw.review_test_cases
      : legacyRequired ?? (approvals.tasks.approved ? false : null);
    const reviewed = choice === true && testRaw?.reviewed === true;
    const completedRank = legacyPhase === 'completed' || legacyPhase === 'implementation-completed';
    const implementationRank = ['implementation-ready', 'implementation', 'completed', 'implementation-completed'].includes(legacyPhase);
    if (implementationRank && (!approvals.tasks.approved || (choice === true && !reviewed))) throw new GovernanceError('LegacyStateConflict', 'Legacy implementation rank does not satisfy tasks governance. Approve and review the tasks phase first.');
    const description = typeof raw.description === 'string' ? raw.description : '';
    const language = typeof raw.language === 'string' ? raw.language : 'en';
    if (description.length > 20_000) {
      throw new GovernanceError('LegacyStateConflict', 'Legacy description exceeds the schema-v5 limit. Shorten the description in the workflow state file.');
    }
    if (!['en', 'ja', 'zh-TW'].includes(language)) {
      throw new GovernanceError('LegacyStateConflict', `Unsupported legacy language: ${language}. Use a supported language in the workflow state file.`);
    }
    const updatedAt = typeof raw.updated_at === 'string'
      ? raw.updated_at
      : typeof raw.updatedAt === 'string'
        ? raw.updatedAt
        : new Date(0).toISOString();
    const createdAt = typeof raw.created_at === 'string'
      ? raw.created_at
      : typeof raw.createdAt === 'string'
        ? raw.createdAt
        : updatedAt;
    const spec: WorkflowSpecV5 = {
      schema_version: 5, feature_name: String(raw.feature_name ?? raw.name ?? path.basename(featureRoot)),
      description, language, created_at: createdAt, updated_at: updatedAt,
      phase: completedRank ? WorkflowPhase.IMPLEMENTATION_COMPLETED : implementationRank ? WorkflowPhase.IMPLEMENTATION : this.legacyPhaseValue(legacyPhase),
      approvals, workflow_options: { review_test_cases: choice },
      checkpoints: { test_cases: { required: choice === true, reviewed, reviewed_revision: reviewed ? approvals.tasks.revision : undefined, reviewed_artifact_sha256: reviewed ? approvals.tasks.artifactSha256 : undefined } },
    };
    if (implementationRank) {
      const tasks = this.parseLegacyTasks(this.readOptionalSync(path.join(featureRoot, 'tasks.md')) ?? '');
      if (tasks.length === 0) throw new GovernanceError('LegacyTaskConflict', 'Legacy tasks contain no leaves. Add at least one executable task to the tasks artifact.');
      spec.implementation = { revision: 1, tasks_revision: approvals.tasks.revision, legacy_imported: true, tasks: Object.fromEntries(tasks.map((task) => [task.id, { title: task.title, tdd_required: task.tddRequired, dependencies: [], status: task.completed ? 'completed' : 'pending', evidence: {}, planned_artifacts: [], observed_artifacts: [] }])) };
      if (completedRank && !this.allComplete(spec.implementation)) throw new GovernanceError('LegacyStateConflict', 'Completed legacy phase has unchecked tasks. Complete the unchecked tasks or correct the legacy phase.');
    }
    return spec;
  }

  private async buildStatus(projectRoot: string, featureName: string, featureRoot: string, spec: WorkflowSpecV5): Promise<DurableFeatureStatus> {
    const phases = {} as DurableFeatureStatus['phases'];
    const blockers: string[] = [];
    const driftedPhases = new Set<ApprovablePhase>();
    for (const phase of PHASES) {
      const record = spec.approvals[phase];
      const current = await this.readOptional(path.join(featureRoot, `${phase}.md`));
      const observed = current === null ? undefined : sha256(current);
      const drift = record.artifactSha256 !== observed;
      if (drift) driftedPhases.add(phase);
      phases[phase] = { ...record, observedArtifactSha256: drift ? observed : undefined };
      if (record.approved && drift) blockers.push(`${phase} artifact drift`);
    }
    const cp = spec.checkpoints.test_cases;
    const implementation = spec.implementation
      ? { revision: spec.implementation.revision, ...this.implementationCounts(spec.implementation), tasks: this.taskEvidenceStatuses(spec.implementation) }
      : undefined;
    const settings = await this.evidenceSettings(projectRoot);
    return {
      featureName, phase: spec.phase, currentPhase: spec.phase, nextAction: this.resolveNextAction(spec, driftedPhases), blockers, phases,
      checkpoint: { required: cp.required, reviewed: cp.reviewed, reviewedRevision: cp.reviewed_revision, reviewedArtifactSha256: cp.reviewed_artifact_sha256 },
      implementation, evidenceMode: settings.mode,
      ...(settings.verifyCommand ? { verifyCommand: [...settings.verifyCommand] } : {}),
    };
  }

  private taskEvidenceStatuses(implementation: NonNullable<WorkflowSpecV5['implementation']>): Record<string, TaskEvidenceStatus> {
    return Object.fromEntries(Object.entries(implementation.tasks).map(([id, task]) => {
      const evidence: Record<string, EvidenceSource> = {};
      for (const slot of ['red', 'green', 'verification'] as const) {
        const entry = task.evidence[slot];
        if (entry) evidence[slot] = entry.source ?? 'caller';
      }
      const classification = task.evidence.red?.redClassification;
      const latest = task.evidence.verification?.workingTree ?? task.evidence.green?.workingTree ?? task.evidence.red?.workingTree ?? task.start_tree;
      const binding: TreeBindingStatus = latest?.status === 'bound' ? 'bound' : 'unbound';
      return [id, { status: task.status, evidence, ...(classification ? { redClassification: classification } : {}), binding }];
    }));
  }

  private resolveNextAction(
    spec: WorkflowSpecV5,
    driftedPhases: ReadonlySet<ApprovablePhase> = new Set(),
  ): NextAction {
    for (const phase of PHASES) if (spec.approvals[phase].approved && driftedPhases.has(phase)) return { kind: 'blocked', code: 'ArtifactDrift', phase };
    for (const phase of ['requirements', 'design'] as ApprovablePhase[]) {
      const record = spec.approvals[phase];
      if (!record.generated) return { kind: 'submit-phase', phase };
      if (!record.approved) return record.validation.status === 'passed' && !driftedPhases.has(phase) ? { kind: 'request-approval', phase } : { kind: 'revise-phase', phase };
    }
    const tasks = spec.approvals.tasks;
    if (!tasks.generated) return { kind: 'submit-phase', phase: 'tasks' };
    if (!tasks.approved) {
      if (tasks.validation.status !== 'passed' || spec.workflow_options.review_test_cases === null || driftedPhases.has('tasks')) return { kind: 'revise-phase', phase: 'tasks' };
      const cp = spec.checkpoints.test_cases;
      if (spec.workflow_options.review_test_cases && (!cp.reviewed || cp.reviewed_revision !== tasks.revision || cp.reviewed_artifact_sha256 !== tasks.artifactSha256)) return { kind: 'review-test-cases', phase: 'tasks' };
      return { kind: 'request-approval', phase: 'tasks' };
    }
    if (!spec.implementation) return { kind: 'start-implementation' };
    if (this.allComplete(spec.implementation)) return { kind: 'complete' };
    const active = Object.entries(spec.implementation.tasks).filter(([, task]) => ['in-progress', 'red-observed', 'green-observed', 'blocked'].includes(task.status));
    if (active.length === 1) return { kind: 'continue-task', taskNumber: active[0][0], taskState: active[0][1].status };
    if (active.length > 1) return { kind: 'select-task', candidates: active.map(([taskNumber, task]) => ({ taskNumber, taskState: task.status })) };
    const ready = Object.entries(spec.implementation.tasks).filter(([, task]) => task.status === 'pending' && task.dependencies.every((id) => spec.implementation!.tasks[id]?.status === 'completed'));
    return { kind: 'select-task', candidates: ready.map(([taskNumber, task]) => ({ taskNumber, taskState: task.status })) };
  }

  private validate(phase: ApprovablePhase, content: string, { requirements, design, gated = false }: { requirements?: string; design?: string; gated?: boolean }) {
    if (phase === 'requirements') return this.validator.validateRequirements(content, { gated });
    if (phase === 'design') return this.validator.validateDesign(content, requirements ?? '');
    return this.validator.validateTasks(content, requirements ?? '', design ?? '', { gated });
  }

  private async readUpstream(featureRoot: string, phase: ApprovablePhase): Promise<{ requirements?: string; design?: string }> {
    return {
      requirements: phase === 'requirements' ? undefined : await this.requireArtifact(featureRoot, 'requirements'),
      design: phase === 'tasks' ? await this.requireArtifact(featureRoot, 'design') : undefined,
    };
  }

  private async assertNoApprovedArtifactDrift(
    featureRoot: string,
    spec: WorkflowSpecV5,
  ): Promise<void> {
    for (const phase of PHASES) {
      const record = spec.approvals[phase];
      if (!record.approved) continue;
      const content = await this.readOptional(path.join(featureRoot, `${phase}.md`));
      const observedArtifactSha256 = content === null ? undefined : sha256(content);
      if (observedArtifactSha256 !== record.artifactSha256) {
        throw new GovernanceError(
          'ArtifactDrift',
          `Approved ${phase}.md differs from revision ${record.revision}. Inspect the changed artifact, then revise it in its phase Skill.`,
          { phase, observedArtifactSha256 },
        );
      }
    }
  }

  private async commitPhaseSubmission(
    specPath: string,
    artifactPath: string,
    expectedSpecBytes: string,
    nextSpec: WorkflowSpecV5,
    priorArtifact: string | null,
    nextArtifact: string,
    assertHeld: () => Promise<void>,
  ): Promise<void> {
    this.assertV5Invariants(nextSpec);
    const currentSpecBytes = expectedSpecBytes;
    const nextSpecBytes = this.specBytes(nextSpec);
    const endpoints = [
      currentSpecBytes,
      nextSpecBytes,
      ...(priorArtifact === null ? [] : [priorArtifact]),
      nextArtifact,
    ];
    if (endpoints.some((value) => Buffer.byteLength(value, 'utf8') > JOURNAL_LIMIT)) {
      throw new GovernanceError('RecoveryConflict', 'Submission endpoint exceeds the journal size limit. Shorten the artifact and submit again.');
    }
    const journal: SubmissionJournal = {
      schema_version: 1,
      spec: { prior: encode(currentSpecBytes), next: encode(nextSpecBytes) },
      artifact: { prior: priorArtifact === null ? null : encode(priorArtifact), next: encode(nextArtifact) },
    };
    const journalBytes = `${JSON.stringify(journal)}\n`;
    const journalPath = path.join(path.dirname(specPath), '.phase-submit.json');
    await this.replaceCas(journalPath, null, journalBytes, assertHeld);
    try {
      await this.replaceCas(artifactPath, priorArtifact, nextArtifact, assertHeld);
      await this.replaceCas(specPath, currentSpecBytes, nextSpecBytes, assertHeld);
      await this.replaceCas(journalPath, journalBytes, null, assertHeld);
    } catch (error) {
      if (error instanceof FilesystemLockCompromisedError) throw error;
      try {
        await this.replaceCas(artifactPath, nextArtifact, priorArtifact, assertHeld);
        await this.replaceCas(specPath, nextSpecBytes, currentSpecBytes, assertHeld);
        await this.replaceCas(journalPath, journalBytes, null, assertHeld);
      } catch (rollbackError) {
        throw new GovernanceError(
          'RecoveryConflict',
          'Submission failed and CAS rollback could not safely restore prior bytes. Inspect the spec files before retrying.',
          { cause: errorSummary(error), rollback: errorSummary(rollbackError) },
        );
      }
      throw error;
    }
  }

  private async recoverSubmission(featureRoot: string, assertHeld: () => Promise<void>): Promise<void> {
    const journalPath = path.join(featureRoot, '.phase-submit.json');
    if (!this.fileSystem) throw new GovernanceError('StateInvariantViolation', 'FileSystemPort is required');
    if (await this.fileSystem.exists(journalPath)) {
      const journalStats = await stat(journalPath);
      if (!journalStats.isFile() || journalStats.size > JOURNAL_FILE_LIMIT) {
        throw new GovernanceError('RecoveryConflict', 'Submission journal exceeds its raw size limit. Inspect the journal and spec files, then restore a known state.');
      }
    }
    const raw = await this.readOptional(journalPath);
    if (raw === null) return;
    let journal: SubmissionJournal;
    try {
      journal = JSON.parse(raw) as SubmissionJournal;
    } catch {
      throw new GovernanceError('RecoveryConflict', 'Submission journal is malformed. Inspect the journal and spec files, then restore a known state.');
    }
    if (journal.schema_version !== 1) {
      throw new GovernanceError('RecoveryConflict', 'Submission journal schema is unsupported. Inspect the journal and spec files, then restore a known state.');
    }
    const priorSpec = decode(journal.spec?.prior);
    const nextSpec = decode(journal.spec?.next);
    const priorArtifact = journal.artifact?.prior === null ? null : decode(journal.artifact?.prior);
    const nextArtifact = decode(journal.artifact?.next);
    const specPath = path.join(featureRoot, 'spec.json');
    const journalPhase = this.artifactPhaseFromJournal(priorSpec, nextSpec, priorArtifact, nextArtifact);
    const artifactPath = path.join(featureRoot, `${journalPhase}.md`);
    const currentSpec = await this.readOptional(specPath);
    const currentArtifact = await this.readOptional(artifactPath);
    const convergeNext = currentSpec === nextSpec;
    if (currentSpec !== priorSpec && !convergeNext) {
      throw new GovernanceError('RecoveryConflict', 'Current spec bytes match neither journal endpoint. Inspect the spec file and restore a known state.');
    }
    if (currentArtifact !== priorArtifact && currentArtifact !== nextArtifact) {
      throw new GovernanceError('RecoveryConflict', 'Current artifact bytes match neither journal endpoint. Inspect the artifact and restore a known state.');
    }
    await this.assertJournalValidation(featureRoot, journalPhase, nextSpec, nextArtifact);
    await this.replaceCas(artifactPath, currentArtifact, convergeNext ? nextArtifact : priorArtifact, assertHeld);
    await this.replaceCas(specPath, currentSpec, convergeNext ? nextSpec : priorSpec, assertHeld);
    await this.replaceCas(journalPath, raw, null, assertHeld);
  }

  private async replaceCas(
    filePath: string,
    expected: string | null,
    desired: string | null,
    assertHeld: () => Promise<void>,
  ): Promise<void> {
    await assertHeld();
    const current = await this.readOptional(filePath);
    if (current !== expected) {
      if (current === desired) {
        await assertHeld();
        return;
      }
      throw new GovernanceError('RecoveryConflict', `Concurrent byte change at ${path.basename(filePath)}. Retry after the other writer finishes.`);
    }
    if (desired === null) {
      if (current !== null) await unlink(filePath);
      if (await this.readOptional(filePath) !== null) {
        throw new GovernanceError('RecoveryConflict', `Delete verification failed for ${path.basename(filePath)}. Inspect the file and retry.`);
      }
    } else {
      await this.requireAtomicFileSystem().writeFileAtomic(filePath, desired);
      if (await this.readOptional(filePath) !== desired) {
        throw new GovernanceError('RecoveryConflict', `Write verification failed for ${path.basename(filePath)}`);
      }
    }
    await assertHeld();
  }

  private parseLegacyTasks(content: string): Array<{
    id: string;
    title: string;
    tddRequired: boolean;
    dependencies: string[];
    plannedArtifacts: string[];
    completed: boolean;
  }> {
    const lines = this.visibleLegacyLines(content);
    const headingPattern = /^#{3,4}\s+(\d+(?:\.\d+)*)\s+(.+?)\s*$/;
    const checklistPattern = /^(\s*)-\s+\[([ xX])\]\s+(\d+(?:\.\d+)*)\s+(.+?)\s*$/;
    const headings = new Map<string, { title: string; body: string[] }>();
    const checklist = new Map<string, { title: string; checked: boolean; body: string[] }>();

    for (const [index, line] of lines.entries()) {
      const heading = headingPattern.exec(line);
      if (heading) {
        const id = heading[1];
        if (headings.has(id)) {
          throw new GovernanceError('LegacyTaskConflict', `Duplicate legacy task ${id}. Rename one task so each identifier is unique.`);
        }
        const body: string[] = [];
        for (let cursor = index + 1; cursor < lines.length && !headingPattern.test(lines[cursor]); cursor += 1) {
          body.push(lines[cursor]);
        }
        headings.set(id, { title: heading[2].trim(), body });
      }

      const item = checklistPattern.exec(line);
      if (!item || checklist.has(item[3])) continue;
      const indentation = item[1].length;
      const body: string[] = [];
      for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
        if (headingPattern.test(lines[cursor])) break;
        const nextItem = checklistPattern.exec(lines[cursor]);
        if (nextItem && nextItem[1].length <= indentation) break;
        body.push(lines[cursor]);
      }
      checklist.set(item[3], {
        title: item[4].trim(),
        checked: item[2].toLowerCase() === 'x',
        body,
      });
    }

    const ids = new Set([...headings.keys(), ...checklist.keys()]);
    if (ids.size > 5_000) {
      throw new GovernanceError('LegacyTaskConflict', 'Legacy tasks contain too many task identifiers. Split the work into a smaller tasks artifact.');
    }
    for (const id of ids) {
      const title = headings.get(id)?.title ?? checklist.get(id)?.title ?? id;
      if (id.length > 50 || title.trim().length === 0 || title.length > 500) {
        throw new GovernanceError('LegacyTaskConflict', `Legacy task ${id.slice(0, 50)} exceeds schema-v5 field limits. Shorten its fields in the tasks artifact.`);
      }
    }
    const parents = new Set<string>();
    for (const id of ids) {
      const segments = id.split('.');
      while (segments.length > 1) {
        segments.pop();
        parents.add(segments.join('.'));
      }
    }
    const leaves = [...ids].filter((id) => !parents.has(id));
    if (leaves.length > 1_000) {
      throw new GovernanceError('LegacyTaskConflict', 'Legacy tasks contain more than 1000 executable leaves. Merge tasks to stay within 1000 leaves.');
    }
    return leaves.map((id) => {
      const heading = headings.get(id);
      const item = checklist.get(id);
      const ownedBody = heading?.body ?? item?.body ?? [];
      const headingStatus = ownedBody
        .map((line) => /^\s*\*\*Status:\*\*\s*\[([ xX])\]\s*$/.exec(line)?.[1])
        .find((value) => value !== undefined);
      const body = ownedBody.join('\n');
      const hasMarker = (marker: string): boolean =>
        new RegExp(`(^|[^A-Za-z0-9_])${marker}([^A-Za-z0-9_]|$)`, 'i').test(body);
      return {
        id,
        title: heading?.title ?? item?.title ?? id,
        tddRequired: hasMarker('RED') && hasMarker('GREEN') && hasMarker('REFACTOR'),
        dependencies: [],
        plannedArtifacts: [],
        completed: headingStatus !== undefined
          ? headingStatus.toLowerCase() === 'x'
          : item?.checked ?? false,
      };
    });
  }

  private visibleLegacyLines(content: string): string[] {
    const lines = content.replace(/\r\n?/g, '\n').split('\n');
    let fence: { marker: '`' | '~'; length: number } | undefined;
    return lines.map((line) => {
      const opening = /^\s*(`{3,}|~{3,})/.exec(line);
      if (!fence) {
        if (opening) {
          fence = { marker: opening[1][0] as '`' | '~', length: opening[1].length };
          return '';
        }
        return line;
      }
      const closing = new RegExp(`^\\s*${fence.marker}{${fence.length},}\\s*$`);
      if (closing.test(line)) fence = undefined;
      return '';
    });
  }

  private async hydrateProject(projectRoot: string, featureName: string, spec: WorkflowSpecV5): Promise<Project> {
    const approvals = spec.approvals;
    return { id: `disk:${featureName}`, name: featureName, path: projectRoot, phase: spec.phase, metadata: { createdAt: new Date(String(spec.created_at ?? 0)), updatedAt: new Date(String(spec.updated_at ?? 0)), language: spec.language, approvals, workflowOptions: { reviewTestCases: spec.workflow_options.review_test_cases }, checkpoints: { testCases: { required: spec.checkpoints.test_cases.required, reviewed: spec.checkpoints.test_cases.reviewed, reviewedAt: spec.checkpoints.test_cases.reviewed_at ? new Date(spec.checkpoints.test_cases.reviewed_at) : undefined, reviewedRevision: spec.checkpoints.test_cases.reviewed_revision, reviewedArtifactSha256: spec.checkpoints.test_cases.reviewed_artifact_sha256 } } } };
  }

  private assertPriorApproved(phase: ApprovablePhase, approvals: Record<ApprovablePhase, PhaseRecord>): void {
    for (const prior of PHASES.slice(0, PHASES.indexOf(phase))) if (!approvals[prior].approved) throw new GovernanceError('PhaseNotApproved', `${prior} is not approved. Approve the ${prior} phase first.`);
  }
  private assertLegacyOrdering(approvals: Record<ApprovablePhase, PhaseRecord>): void {
    for (const [index, phase] of PHASES.entries()) {
      if (!approvals[phase].generated && !approvals[phase].approved) continue;
      for (const prior of PHASES.slice(0, index)) {
        if (!approvals[prior].approved) {
          throw new GovernanceError('LegacyStateConflict', `${phase} exists before ${prior} approval. Approve ${prior} first, or move the ${phase} artifact out of the feature folder.`);
        }
      }
    }
  }
  private assertLegacyPhaseRank(
    legacyPhase: string,
    approvals: Record<ApprovablePhase, PhaseRecord>,
    raw: Record<string, unknown>,
  ): void {
    const implementationRank = ['implementation-ready', 'implementation', 'completed', 'implementation-completed'].includes(legacyPhase);
    const expected = approvals.tasks.approved
      ? 'tasks-approved'
      : approvals.tasks.generated
        ? 'tasks-generated'
        : approvals.design.approved
          ? 'design-approved'
          : approvals.design.generated
            ? 'design-generated'
            : approvals.requirements.approved
              ? 'requirements-approved'
              : approvals.requirements.generated
                ? 'requirements-generated'
                : 'init';
    if (!implementationRank && legacyPhase !== expected) {
      throw new GovernanceError('LegacyStateConflict', `Legacy phase ${legacyPhase} disagrees with approval records (${expected}). Correct the phase in the workflow state file.`);
    }
    if (typeof raw.ready_for_implementation === 'boolean' && raw.ready_for_implementation !== implementationRank) {
      throw new GovernanceError('LegacyStateConflict', 'ready_for_implementation disagrees with legacy phase rank. Correct the flag in the workflow state file.');
    }
    if (typeof raw.implementation_completed === 'boolean') {
      const completedRank = legacyPhase === 'completed' || legacyPhase === 'implementation-completed';
      if (raw.implementation_completed !== completedRank) {
        throw new GovernanceError('LegacyStateConflict', 'implementation_completed disagrees with legacy phase rank. Correct the flag in the workflow state file.');
      }
    }
  }
  private phaseValue(phase: ApprovablePhase): WorkflowPhase { return phase === 'requirements' ? WorkflowPhase.REQUIREMENTS : phase === 'design' ? WorkflowPhase.DESIGN : WorkflowPhase.TASKS; }
  private legacyPhaseValue(value: string): WorkflowPhase { if (value.startsWith('tasks')) return WorkflowPhase.TASKS; if (value.startsWith('design')) return WorkflowPhase.DESIGN; if (value.startsWith('requirements')) return WorkflowPhase.REQUIREMENTS; return WorkflowPhase.INIT; }
  private implementationCounts(value: NonNullable<WorkflowSpecV5['implementation']>) { const tasks = Object.values(value.tasks); return { completed: tasks.filter((t) => t.status === 'completed').length, total: tasks.length, active: tasks.filter((t) => ['in-progress', 'red-observed', 'green-observed'].includes(t.status)).length, blocked: tasks.filter((t) => t.status === 'blocked').length }; }
  /** A gated feature completes with its gates and not with its last task. */
  private implementationPhase(spec: WorkflowSpecV5, implementation: NonNullable<WorkflowSpecV5['implementation']>): WorkflowPhase {
    const completed = this.allComplete(implementation) && (spec.review_gates === undefined || spec.review_gates.completed !== undefined);
    return completed ? WorkflowPhase.IMPLEMENTATION_COMPLETED : WorkflowPhase.IMPLEMENTATION;
  }

  /** Reads the completed phase of an older runtime as the phase that this runtime would store; the next write corrects it. */
  private correctOlderCompletion(spec: WorkflowSpecV5): void {
    if (spec.phase !== WorkflowPhase.IMPLEMENTATION_COMPLETED || !spec.implementation || !this.allComplete(spec.implementation)) return;
    spec.phase = this.implementationPhase(spec, spec.implementation);
  }

  private assertCompletionRecord(spec: WorkflowSpecV5): void {
    if (!spec.review_gates?.completed || (spec.implementation && this.allComplete(spec.implementation))) return;
    throw new GovernanceError('StateInvariantViolation', 'review_gates.completed exists before every task is complete. Restore a known state of spec.json.');
  }

  private allComplete(value: NonNullable<WorkflowSpecV5['implementation']>): boolean { const tasks = Object.values(value.tasks); return tasks.length > 0 && tasks.every((task) => task.status === 'completed'); }
  private invalidTransition(action: string, status: TaskStatus, observed?: ObservedEvidenceResult): never {
    if (observed) {
      throw new GovernanceError('TaskTransitionInvalid', `Cannot ${action} from ${status}: the command exited with code ${observed.exitCode}, which does not satisfy this action. Read the observed output before continuing.`, { observed });
    }
    throw new GovernanceError('TaskTransitionInvalid', `Cannot ${action} from ${status}. Select a task action valid for its current status.`);
  }
  private evidence(value: { command: string; exitCode: number; summary: string }): ExecutionEvidence {
    if (
      typeof value.command !== 'string'
      || value.command.trim().length === 0
      || value.command.length > 500
      || !Number.isInteger(value.exitCode)
      || typeof value.summary !== 'string'
      || value.summary.trim().length === 0
      || value.summary.length > 2_000
    ) {
      throw new GovernanceError('InvalidParams', 'Execution evidence is invalid');
    }
    return { ...value, observedAt: new Date().toISOString(), source: 'caller' };
  }
  private normalizeArtifacts(values: string[]): string[] { const output = [...new Set(values.map((value) => value.trim()).filter(Boolean))]; for (const value of output) if (!this.isProjectRelativePath(value)) throw new GovernanceError('InvalidParams', `Invalid affected artifact path: ${value}`); return output; }
  private requireAtomicFileSystem(): FileSystemPort & { writeFileAtomic(filePath: string, content: string): Promise<void> } { if (!this.fileSystem?.writeFileAtomic) throw new GovernanceError('StateInvariantViolation', 'Atomic filesystem writes are required'); return this.fileSystem as FileSystemPort & { writeFileAtomic(filePath: string, content: string): Promise<void> }; }
  private normalizeV5(raw: Record<string, unknown>): WorkflowSpecV5 {
    if (typeof raw.feature_name !== 'string' || raw.feature_name.length === 0) {
      throw new GovernanceError('StateInvariantViolation', 'schema-v5 feature_name is missing');
    }
    if (
      typeof raw.description !== 'string'
      || raw.description.length > 20_000
      || typeof raw.language !== 'string'
      || !['en', 'ja', 'zh-TW'].includes(raw.language)
      || typeof raw.created_at !== 'string'
      || typeof raw.updated_at !== 'string'
    ) {
      throw new GovernanceError('StateInvariantViolation', 'schema-v5 description or language is invalid');
    }
    if (!Object.values(WorkflowPhase).includes(raw.phase as WorkflowPhase)) {
      throw new GovernanceError('StateInvariantViolation', `Unknown schema-v5 phase: ${String(raw.phase)}`);
    }

    const approvalsRaw = this.requireSpecRecord(raw.approvals, 'approvals');
    const approvals = {} as Record<ApprovablePhase, PhaseRecord>;
    for (const phase of PHASES) {
      const record = this.requireSpecRecord(approvalsRaw[phase], `approvals.${phase}`);
      const validation = this.requireSpecRecord(record.validation, `approvals.${phase}.validation`);
      if (record.artifact_sha256 !== undefined && typeof record.artifact_sha256 !== 'string') {
        throw new GovernanceError('StateInvariantViolation', `${phase} artifact hash must be a string`);
      }
      if (validation.checked_at !== undefined && typeof validation.checked_at !== 'string') {
        throw new GovernanceError('StateInvariantViolation', `${phase} validation timestamp must be a string`);
      }
      if (typeof record.generated !== 'boolean' || typeof record.approved !== 'boolean') {
        throw new GovernanceError('StateInvariantViolation', `${phase} approval flags must be booleans`);
      }
      if (!Number.isInteger(record.revision) || (record.revision as number) < 0) {
        throw new GovernanceError('StateInvariantViolation', `${phase} revision must be a non-negative integer`);
      }
      if (!VALIDATION_STATUSES.has(validation.status as never)) {
        throw new GovernanceError('StateInvariantViolation', `${phase} validation status is invalid`);
      }
      if (!Array.isArray(validation.blockers)) {
        throw new GovernanceError('StateInvariantViolation', `${phase} validation blockers must be an array`);
      }
      const blockers = validation.blockers.map((value, index) => {
        const item = this.requireSpecRecord(value, `approvals.${phase}.validation.blockers[${index}]`);
        if (
          typeof item.code !== 'string'
          || typeof item.message !== 'string'
          || (item.reference !== undefined && typeof item.reference !== 'string')
        ) {
          throw new GovernanceError('StateInvariantViolation', `${phase} validation blocker is invalid`);
        }
        return {
          code: item.code,
          message: item.message,
          ...(typeof item.reference === 'string' ? { reference: item.reference } : {}),
        };
      });
      approvals[phase] = {
        generated: record.generated,
        approved: record.approved,
        revision: record.revision as number,
        artifactSha256: typeof record.artifact_sha256 === 'string' ? record.artifact_sha256 : undefined,
        ...parseDelegatedApproval(record, phase),
        validation: {
          status: validation.status as PhaseRecord['validation']['status'],
          checkedAt: typeof validation.checked_at === 'string' ? validation.checked_at : undefined,
          blockers,
        },
      };
    }

    const options = this.requireSpecRecord(raw.workflow_options, 'workflow_options');
    if (options.review_test_cases !== null && typeof options.review_test_cases !== 'boolean') {
      throw new GovernanceError('StateInvariantViolation', 'workflow_options.review_test_cases is invalid');
    }
    const checkpoints = this.requireSpecRecord(raw.checkpoints, 'checkpoints');
    const testCases = this.requireSpecRecord(checkpoints.test_cases, 'checkpoints.test_cases');
    if (typeof testCases.required !== 'boolean' || typeof testCases.reviewed !== 'boolean') {
      throw new GovernanceError('StateInvariantViolation', 'test-case checkpoint flags must be booleans');
    }
    if (
      (testCases.reviewed_at !== undefined && typeof testCases.reviewed_at !== 'string')
      || (testCases.reviewed_revision !== undefined && !Number.isInteger(testCases.reviewed_revision))
      || (testCases.reviewed_artifact_sha256 !== undefined
        && typeof testCases.reviewed_artifact_sha256 !== 'string')
    ) {
      throw new GovernanceError('StateInvariantViolation', 'Test-case checkpoint binding is invalid');
    }

    const spec = {
      ...structuredClone(raw),
      schema_version: 5,
      feature_name: raw.feature_name,
      description: raw.description,
      language: raw.language,
      phase: raw.phase as WorkflowPhase,
      approvals,
      workflow_options: { review_test_cases: options.review_test_cases as boolean | null },
      checkpoints: {
        test_cases: {
          required: testCases.required,
          reviewed: testCases.reviewed,
          reviewed_at: typeof testCases.reviewed_at === 'string' ? testCases.reviewed_at : undefined,
          reviewed_revision: typeof testCases.reviewed_revision === 'number' ? testCases.reviewed_revision : undefined,
          reviewed_artifact_sha256: typeof testCases.reviewed_artifact_sha256 === 'string'
            ? testCases.reviewed_artifact_sha256
            : undefined,
        },
      },
      implementation: raw.implementation === undefined
        ? undefined
        : this.normalizeV5Implementation(raw.implementation),
      ...('review_gates' in raw ? { review_gates: parseReviewGates(raw.review_gates) } : {}),
    } as WorkflowSpecV5;
    this.correctOlderCompletion(spec);
    this.assertV5Invariants(spec);
    return spec;
  }

  private normalizeV5Implementation(value: unknown): NonNullable<WorkflowSpecV5['implementation']> {
    const raw = this.requireSpecRecord(value, 'implementation');
    if (
      !Number.isInteger(raw.revision)
      || (raw.revision as number) < 0
      || !Number.isInteger(raw.tasks_revision)
      || (raw.tasks_revision as number) < 1
      || typeof raw.legacy_imported !== 'boolean'
    ) {
      throw new GovernanceError('StateInvariantViolation', 'Implementation metadata is invalid');
    }
    const tasksRaw = this.requireSpecRecord(raw.tasks, 'implementation.tasks');
    const tasks: NonNullable<WorkflowSpecV5['implementation']>['tasks'] = {};
    if (Object.keys(tasksRaw).length > 1_000) {
      throw new GovernanceError('StateInvariantViolation', 'Implementation contains too many tasks');
    }
    for (const [taskNumber, value] of Object.entries(tasksRaw)) {
      const task = this.requireSpecRecord(value, `implementation.tasks.${taskNumber}`);
      if (
        typeof task.title !== 'string'
        || typeof task.tdd_required !== 'boolean'
        || !TASK_STATUSES.has(task.status as TaskStatus)
      ) {
        throw new GovernanceError('StateInvariantViolation', `Implementation task ${taskNumber} is invalid`);
      }
      if (
        !/^\d+(?:\.\d+)*$/.test(taskNumber)
        || taskNumber.length > 50
        || task.title.trim().length === 0
        || task.title.length > 500
      ) {
        throw new GovernanceError('StateInvariantViolation', `Implementation task identifier ${taskNumber} is invalid`);
      }
      if (task.blocker !== undefined && typeof task.blocker !== 'string') {
        throw new GovernanceError('StateInvariantViolation', `Implementation task ${taskNumber} blocker is invalid`);
      }
      if (
        task.blocked_from !== undefined
        && !['in-progress', 'red-observed', 'green-observed'].includes(String(task.blocked_from))
      ) {
        throw new GovernanceError('StateInvariantViolation', `Implementation task ${taskNumber} blocked_from is invalid`);
      }
      const dependencies = this.requireStringArray(task.dependencies, `${taskNumber}.dependencies`);
      const plannedArtifacts = this.requireStringArray(task.planned_artifacts, `${taskNumber}.planned_artifacts`);
      const observedArtifacts = this.requireStringArray(task.observed_artifacts, `${taskNumber}.observed_artifacts`);
      this.assertPersistedArtifactPaths(plannedArtifacts, `${taskNumber}.planned_artifacts`);
      this.assertPersistedArtifactPaths(observedArtifacts, `${taskNumber}.observed_artifacts`);
      const evidenceRaw = this.requireSpecRecord(task.evidence, `${taskNumber}.evidence`);
      if (Object.keys(evidenceRaw).some((key) => !['red', 'green', 'verification'].includes(key))) {
        throw new GovernanceError('StateInvariantViolation', `${taskNumber}.evidence contains an unknown entry`);
      }
      const evidence: NonNullable<WorkflowSpecV5['implementation']>['tasks'][string]['evidence'] = {};
      for (const key of ['red', 'green', 'verification'] as const) {
        if (evidenceRaw[key] !== undefined) {
          evidence[key] = this.normalizeV5Evidence(evidenceRaw[key], `${taskNumber}.evidence.${key}`);
        }
      }
      tasks[taskNumber] = {
        title: task.title,
        tdd_required: task.tdd_required,
        dependencies,
        status: task.status as TaskStatus,
        blocker: typeof task.blocker === 'string' ? task.blocker : undefined,
        blocked_from: ['in-progress', 'red-observed', 'green-observed'].includes(String(task.blocked_from))
          ? task.blocked_from as 'in-progress' | 'red-observed' | 'green-observed'
          : undefined,
        evidence,
        planned_artifacts: plannedArtifacts,
        observed_artifacts: observedArtifacts,
        ...(task.start_tree === undefined ? {} : { start_tree: parseTreeBinding(task.start_tree, `${taskNumber}.start_tree`) }),
      };
    }
    return {
      revision: raw.revision as number,
      tasks_revision: raw.tasks_revision as number,
      legacy_imported: raw.legacy_imported,
      tasks,
    };
  }

  private normalizeV5Evidence(value: unknown, reference: string): ExecutionEvidence {
    const evidence = this.requireSpecRecord(value, reference);
    const normalized = {
      command: evidence.command,
      exitCode: evidence.exit_code,
      summary: evidence.summary,
      observedAt: evidence.observed_at,
      source: evidence.source,
      argv: evidence.argv,
      outputSha256: evidence.output_sha256,
      durationMs: evidence.duration_ms,
      outputExcerpt: evidence.output_excerpt,
      truncated: evidence.truncated,
      redactions: evidence.redactions,
      redClassification: evidence.red_classification,
      workingTree: evidence.working_tree === undefined ? undefined : parseTreeBinding(evidence.working_tree, `${reference}.working_tree`),
    } as unknown as ExecutionEvidence;
    this.assertExecutionEvidence(normalized, reference);
    return Object.fromEntries(Object.entries(normalized).filter(([, field]) => field !== undefined)) as unknown as ExecutionEvidence;
  }

  private requireSpecRecord(value: unknown, reference: string): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new GovernanceError('StateInvariantViolation', `${reference} must be an object`);
    }
    return value as Record<string, unknown>;
  }

  private requireStringArray(value: unknown, reference: string): string[] {
    if (
      !Array.isArray(value)
      || value.length > 100
      || value.some((item) => typeof item !== 'string' || item.length === 0)
      || new Set(value).size !== value.length
    ) {
      throw new GovernanceError('StateInvariantViolation', `${reference} must be a unique string array`);
    }
    return value as string[];
  }

  private assertPersistedArtifactPaths(values: string[], reference: string): void {
    if (values.length > 100 || new Set(values).size !== values.length || values.some((value) => !this.isProjectRelativePath(value))) {
      throw new GovernanceError('StateInvariantViolation', `${reference} contains an invalid project-relative path`);
    }
  }

  private isProjectRelativePath(value: string): boolean {
    return value.length > 0
      && value.length <= 500
      && !/^[/\\]/.test(value)
      && !path.isAbsolute(value)
      && !/^[A-Za-z]:/.test(value)
      && !value.includes('\0')
      && !value.split(/[\\/]/).includes('..')
      && value === value.trim();
  }

  private assertV5Invariants(spec: WorkflowSpecV5): void {
    for (const [index, phase] of PHASES.entries()) {
      const record = spec.approvals[phase];
      if (!record.generated) {
        if (
          record.approved
          || record.revision !== 0
          || record.artifactSha256 !== undefined
          || record.validation.status !== 'not-run'
          || record.validation.blockers.length > 0
        ) {
          throw new GovernanceError('StateInvariantViolation', `${phase} has state without a generated artifact`);
        }
        continue;
      }
      if (
        record.revision < 1
        || !record.artifactSha256
        || !/^[a-f0-9]{64}$/.test(record.artifactSha256)
        || record.validation.status === 'not-run'
      ) {
        throw new GovernanceError('StateInvariantViolation', `${phase} generated state is incomplete`);
      }
      if (record.approved && !['passed', 'legacy-accepted'].includes(record.validation.status)) {
        throw new GovernanceError('StateInvariantViolation', `${phase} approval lacks successful validation`);
      }
      if (record.validation.status === 'legacy-accepted' && !record.approved) {
        throw new GovernanceError('StateInvariantViolation', `${phase} has unapproved legacy validation`);
      }
      if (
        record.validation.blockers.length > 100
        || record.validation.blockers.some((blocker) =>
          blocker.code.trim().length === 0
          || blocker.code.length > 100
          || blocker.message.trim().length === 0
          || blocker.message.length > 2_000
          || (blocker.reference !== undefined && blocker.reference.trim().length === 0)
          || (blocker.reference?.length ?? 0) > 200)
        || (record.validation.status === 'failed' && record.validation.blockers.length === 0)
        || (record.validation.status !== 'failed' && record.validation.blockers.length > 0)
      ) {
        throw new GovernanceError('StateInvariantViolation', `${phase} validation blockers disagree with validation status`);
      }
      for (const prior of PHASES.slice(0, index)) {
        if (!spec.approvals[prior].approved) {
          throw new GovernanceError('StateInvariantViolation', `${phase} exists before ${prior} approval`);
        }
      }
    }

    const checkpoint = spec.checkpoints.test_cases;
    const reviewRequired = spec.workflow_options.review_test_cases === true;
    if (checkpoint.required !== reviewRequired) {
      throw new GovernanceError('StateInvariantViolation', 'Test-case checkpoint disagrees with workflow option');
    }
    if (spec.approvals.tasks.generated && spec.workflow_options.review_test_cases === null) {
      throw new GovernanceError('StateInvariantViolation', 'Generated tasks are missing the review choice');
    }
    if (checkpoint.reviewed) {
      if (
        !reviewRequired
        || checkpoint.reviewed_revision !== spec.approvals.tasks.revision
        || checkpoint.reviewed_artifact_sha256 !== spec.approvals.tasks.artifactSha256
        || (!checkpoint.reviewed_at && spec.approvals.tasks.validation.status !== 'legacy-accepted')
      ) {
        throw new GovernanceError('StateInvariantViolation', 'Test-case review checkpoint is stale');
      }
    } else if (
      checkpoint.reviewed_revision !== undefined
      || checkpoint.reviewed_artifact_sha256 !== undefined
      || checkpoint.reviewed_at !== undefined
    ) {
      throw new GovernanceError('StateInvariantViolation', 'Unreviewed checkpoint contains a review binding');
    }

    if (spec.implementation) {
      if (
        !spec.approvals.tasks.approved
        || spec.implementation.tasks_revision !== spec.approvals.tasks.revision
        || Object.keys(spec.implementation.tasks).length === 0
      ) {
        throw new GovernanceError('StateInvariantViolation', 'Implementation is not bound to executable approved tasks');
      }
      if (spec.implementation.legacy_imported
        !== (spec.approvals.tasks.validation.status === 'legacy-accepted')) {
        throw new GovernanceError(
          'StateInvariantViolation',
          'Implementation legacy marker disagrees with the approved tasks record',
        );
      }
      if (reviewRequired && !checkpoint.reviewed) {
        throw new GovernanceError('StateInvariantViolation', 'Implementation review checkpoint is stale');
      }
      this.assertImplementationTasks(spec.implementation);
    }

    this.assertCompletionRecord(spec);
    const expectedPhase = spec.implementation
      ? this.implementationPhase(spec, spec.implementation)
      : spec.approvals.tasks.generated
        ? WorkflowPhase.TASKS
        : spec.approvals.design.generated
          ? WorkflowPhase.DESIGN
          : spec.approvals.requirements.generated
            ? WorkflowPhase.REQUIREMENTS
            : WorkflowPhase.INIT;
    if (spec.phase !== expectedPhase) {
      throw new GovernanceError('StateInvariantViolation', `Phase ${spec.phase} disagrees with durable records (${expectedPhase})`);
    }
  }

  private assertImplementationTasks(implementation: NonNullable<WorkflowSpecV5['implementation']>): void {
    const ids = new Set(Object.keys(implementation.tasks));
    for (const [taskNumber, task] of Object.entries(implementation.tasks)) {
      if (task.dependencies.length > 100 || new Set(task.dependencies).size !== task.dependencies.length) {
        throw new GovernanceError('StateInvariantViolation', `${taskNumber} dependencies must be a unique bounded list`);
      }
      if (task.dependencies.some((dependency) => !ids.has(dependency))) {
        throw new GovernanceError('StateInvariantViolation', `${taskNumber} has an unknown dependency`);
      }
      this.assertPersistedArtifactPaths(task.planned_artifacts, `${taskNumber}.planned_artifacts`);
      this.assertPersistedArtifactPaths(task.observed_artifacts, `${taskNumber}.observed_artifacts`);
      for (const [evidenceType, evidence] of Object.entries(task.evidence)) {
        this.assertExecutionEvidence(evidence, `${taskNumber}.evidence.${evidenceType}`);
        if (evidence.workingTree) assertTreeBinding(evidence.workingTree, `${taskNumber}.evidence.${evidenceType}.working_tree`);
      }
      if (task.start_tree) assertTreeBinding(task.start_tree, `${taskNumber}.start_tree`);
      if (task.status === 'blocked') {
        if (
          !task.blocker
          || task.blocker.trim().length === 0
          || task.blocker.length > 2_000
          || !task.blocked_from
        ) {
          throw new GovernanceError('StateInvariantViolation', `${taskNumber} has incomplete blocked state`);
        }
      } else if (task.blocker !== undefined || task.blocked_from !== undefined) {
        throw new GovernanceError('StateInvariantViolation', `${taskNumber} has stale blocker state`);
      }

      const acceptedLegacyCompletion = implementation.legacy_imported
        && task.status === 'completed'
        && Object.keys(task.evidence).length === 0;
      const effectiveState = task.status === 'blocked' ? task.blocked_from : task.status;
      if (
        effectiveState !== 'pending'
        && task.dependencies.some((dependency) => implementation.tasks[dependency].status !== 'completed')
      ) {
        throw new GovernanceError('StateInvariantViolation', `${taskNumber} advanced before its dependencies`);
      }
      if (
        (task.evidence.red && !['red-observed', 'green-observed', 'completed'].includes(effectiveState!))
        || (task.evidence.green && !['green-observed', 'completed'].includes(effectiveState!))
        || (task.evidence.verification && task.status !== 'completed')
      ) {
        throw new GovernanceError('StateInvariantViolation', `${taskNumber} contains evidence ahead of its state`);
      }
      if (!task.tdd_required && ['red-observed', 'green-observed'].includes(effectiveState!)) {
        throw new GovernanceError('StateInvariantViolation', `${taskNumber} has TDD evidence for a non-TDD task`);
      }
      if (
        task.tdd_required
        && !acceptedLegacyCompletion
        && ['red-observed', 'green-observed', 'completed'].includes(effectiveState!)
        && (!task.evidence.red || task.evidence.red.exitCode === 0)
      ) {
        throw new GovernanceError('StateInvariantViolation', `${taskNumber} lacks failing RED evidence`);
      }
      if (
        task.tdd_required
        && !acceptedLegacyCompletion
        && ['green-observed', 'completed'].includes(effectiveState!)
        && (!task.evidence.green || task.evidence.green.exitCode !== 0)
      ) {
        throw new GovernanceError('StateInvariantViolation', `${taskNumber} lacks passing GREEN evidence`);
      }
      if (
        task.status === 'completed'
        && !acceptedLegacyCompletion
        && (!task.evidence.verification || task.evidence.verification.exitCode !== 0)
      ) {
        throw new GovernanceError('StateInvariantViolation', `${taskNumber} lacks final verification`);
      }
      if (task.status !== 'completed' && task.observed_artifacts.length > 0) {
        throw new GovernanceError('StateInvariantViolation', `${taskNumber} records artifacts before completion`);
      }
      if (
        task.status === 'completed'
        && !acceptedLegacyCompletion
        && task.planned_artifacts.length > 0
        && task.observed_artifacts.length === 0
      ) {
        throw new GovernanceError('StateInvariantViolation', `${taskNumber} completion lacks observed artifacts`);
      }
    }

    const visiting = new Set<string>();
    const visited = new Set<string>();
    const visit = (taskNumber: string): void => {
      if (visiting.has(taskNumber)) {
        throw new GovernanceError('StateInvariantViolation', 'Implementation task dependencies contain a cycle');
      }
      if (visited.has(taskNumber)) return;
      visiting.add(taskNumber);
      for (const dependency of implementation.tasks[taskNumber].dependencies) visit(dependency);
      visiting.delete(taskNumber);
      visited.add(taskNumber);
    };
    for (const taskNumber of ids) visit(taskNumber);
  }
  private assertExecutionEvidence(value: ExecutionEvidence, reference: string): void {
    if (
      typeof value.command !== 'string'
      || value.command.trim().length === 0
      || value.command.length > 500
      || !Number.isInteger(value.exitCode)
      || typeof value.summary !== 'string'
      || value.summary.trim().length === 0
      || value.summary.length > 2_000
      || typeof value.observedAt !== 'string'
      || !this.evidenceExtensionsAreValid(value)
    ) {
      throw new GovernanceError('StateInvariantViolation', `${reference} is invalid`);
    }
  }

  /** Optional fields are checked whenever present; an engine entry must carry argv, hash, and duration. */
  private evidenceExtensionsAreValid(value: ExecutionEvidence): boolean {
    const engine = value.source === 'engine';
    const checks: Array<[required: boolean, field: unknown, valid: (field: unknown) => boolean]> = [
      [false, value.source, (field) => field === 'engine' || field === 'caller'],
      [engine, value.argv, (field) => Array.isArray(field) && field.length > 0 && field.every((element) => typeof element === 'string' && element.length > 0)],
      [engine, value.outputSha256, (field) => typeof field === 'string' && /^[a-f0-9]{64}$/.test(field)],
      [engine, value.durationMs, isNonNegativeInteger],
      [false, value.outputExcerpt, (field) => typeof field === 'string' && field.length <= 8_192],
      [false, value.truncated, (field) => typeof field === 'boolean'],
      [false, value.redactions, isNonNegativeInteger],
      [false, value.redClassification, (field) => ['setup', 'assertion', 'ambiguous'].includes(String(field))],
    ];
    return checks.every(([required, field, valid]) => (field === undefined ? !required : valid(field)));
  }

  private persistedEvidence(value: ExecutionEvidence): Record<string, unknown> {
    const optional = <T>(key: string, field: T | undefined): Record<string, T> => (field === undefined ? {} : { [key]: field });
    return {
      command: value.command,
      exit_code: value.exitCode,
      summary: value.summary,
      observed_at: value.observedAt,
      ...optional('source', value.source),
      ...optional('argv', value.argv ? [...value.argv] : undefined),
      ...optional('output_sha256', value.outputSha256),
      ...optional('duration_ms', value.durationMs),
      ...optional('output_excerpt', value.outputExcerpt),
      ...optional('truncated', value.truncated),
      ...optional('redactions', value.redactions),
      ...optional('red_classification', value.redClassification),
      ...optional('working_tree', value.workingTree ? serializeTreeBinding(value.workingTree) : undefined),
    };
  }

  private specBytes(spec: WorkflowSpecV5): string {
    const persisted = structuredClone(spec) as unknown as Record<string, unknown>;
    delete persisted.ready_for_implementation;
    delete persisted.implementation_completed;
    persisted.approvals = Object.fromEntries(PHASES.map((phase) => {
      const record = spec.approvals[phase];
      return [phase, {
        generated: record.generated,
        approved: record.approved,
        revision: record.revision,
        ...(record.artifactSha256 ? { artifact_sha256: record.artifactSha256 } : {}),
        ...(record.approvedBy ? { approved_by: record.approvedBy } : {}),
        ...(record.reviewSidecar ? { review_sidecar: record.reviewSidecar } : {}),
        validation: {
          status: record.validation.status,
          ...(record.validation.checkedAt ? { checked_at: record.validation.checkedAt } : {}),
          blockers: record.validation.blockers,
        },
      }];
    }));
    const implementation = persisted.implementation as WorkflowSpecV5['implementation'] | undefined;
    if (implementation) {
      for (const task of Object.values(implementation.tasks)) {
        if (task.start_tree) task.start_tree = serializeTreeBinding(task.start_tree) as unknown as TreeBinding;
        for (const key of ['red', 'green', 'verification'] as const) {
          const value = task.evidence[key];
          if (!value) continue;
          task.evidence[key] = this.persistedEvidence(value) as unknown as ExecutionEvidence;
        }
      }
    }
    return `${JSON.stringify(persisted, null, 2)}\n`;
  }
  private async persistSpecCas(
    specPath: string,
    expectedBytes: string | null,
    spec: WorkflowSpecV5,
    assertHeld: () => Promise<void>,
  ): Promise<string> {
    this.assertV5Invariants(spec);
    const bytes = this.specBytes(spec);
    await this.replaceCas(specPath, expectedBytes, bytes, assertHeld);
    return bytes;
  }

  private parseSpecBytes(bytes: string): Record<string, unknown> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(bytes);
    } catch {
      throw new GovernanceError('StateInvariantViolation', 'Feature metadata is malformed');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new GovernanceError('StateInvariantViolation', 'Feature metadata must be a JSON object');
    }
    return parsed as Record<string, unknown>;
  }
  private async requireArtifact(root: string, phase: ApprovablePhase): Promise<string> { return this.readRequired(path.join(root, `${phase}.md`), `${phase}.md is missing`); }
  private async readRequired(filePath: string, message: string): Promise<string> { const value = await this.readOptional(filePath); if (value === null) throw new GovernanceError('StateInvariantViolation', message); return value; }
  private async assertGovernedFilesContained(featureRoot: string): Promise<void> {
    if (!this.fileSystem) throw new GovernanceError('StateInvariantViolation', 'FileSystemPort is required');
    const resolver = new SpecPathResolver(this.fileSystem);
    await Promise.all([
      'spec.json',
      '.phase-submit.json',
      '.workflow.lock',
      EVIDENCE_RUN_LOCK,
      ...PHASES.map((phase) => `${phase}.md`),
    ].map((name) => resolver.assertContained(featureRoot, path.join(featureRoot, name))));
  }

  private async readOptional(filePath: string): Promise<string | null> { try { return await readFile(filePath, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; } }
  private readOptionalSync(filePath: string): string | null { try { return readFileSync(filePath, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; } }
  private artifactPhaseFromJournal(
    priorBytes: string,
    nextBytes: string,
    priorArtifact: string | null,
    nextArtifact: string,
  ): ApprovablePhase {
    const priorRaw = this.parseSpecBytes(priorBytes);
    const nextRaw = this.parseSpecBytes(nextBytes);
    if (priorRaw.schema_version !== 5 || nextRaw.schema_version !== 5) {
      throw new GovernanceError('RecoveryConflict', 'Submission journal endpoints must use schema-v5. Inspect the journal and spec files, then restore a known state.');
    }
    let prior: WorkflowSpecV5;
    let next: WorkflowSpecV5;
    try {
      prior = this.normalizeV5(priorRaw);
      next = this.normalizeV5(nextRaw);
    } catch (error) {
      throw new GovernanceError(
        'RecoveryConflict',
        'Submission journal contains invalid workflow state. Inspect the journal and spec files, then restore a known state.',
        { cause: errorSummary(error) },
      );
    }
    const changed = PHASES.filter(
      (phase) => next.approvals[phase].revision === prior.approvals[phase].revision + 1,
    );
    if (
      changed.length !== 1
      || prior.feature_name !== next.feature_name
      || PHASES.some((phase) =>
        phase !== changed[0]
        && next.approvals[phase].revision !== prior.approvals[phase].revision)
    ) {
      throw new GovernanceError('RecoveryConflict', 'Submission journal does not describe one phase revision. Inspect the journal and spec files, then restore a known state.');
    }
    const changedPhase = changed[0];
    const priorRecord = prior.approvals[changedPhase];
    const nextRecord = next.approvals[changedPhase];
    const otherApprovalsUnchanged = PHASES
      .filter((phase) => phase !== changedPhase)
      .every((phase) => JSON.stringify(prior.approvals[phase]) === JSON.stringify(next.approvals[phase]));
    const ancillaryUnchanged = this.journalAncillaryState(prior) === this.journalAncillaryState(next);
    const submissionRecordValid = !priorRecord.approved
      && nextRecord.generated
      && !nextRecord.approved
      && nextArtifact.length > 0
      && nextArtifact.length <= PHASE_CONTENT_CHARACTER_LIMIT
      && (nextRecord.validation.status === 'passed' || nextRecord.validation.status === 'failed')
      && nextRecord.artifactSha256 === sha256(nextArtifact);
    const priorArtifactValid = !priorRecord.generated
      || (priorArtifact !== null && sha256(priorArtifact) === priorRecord.artifactSha256);
    const workflowMetadataValid = changedPhase === 'tasks'
      ? (
          typeof next.workflow_options.review_test_cases === 'boolean'
          && (
            prior.workflow_options.review_test_cases === null
            || prior.workflow_options.review_test_cases === next.workflow_options.review_test_cases
          )
          && next.checkpoints.test_cases.required === next.workflow_options.review_test_cases
          && !next.checkpoints.test_cases.reviewed
          && next.checkpoints.test_cases.reviewed_at === undefined
          && next.checkpoints.test_cases.reviewed_revision === undefined
          && next.checkpoints.test_cases.reviewed_artifact_sha256 === undefined
        )
      : (
          JSON.stringify(prior.workflow_options) === JSON.stringify(next.workflow_options)
          && JSON.stringify(prior.checkpoints) === JSON.stringify(next.checkpoints)
        );
    if (
      !ancillaryUnchanged
      || next.phase !== this.phaseValue(changedPhase)
      || !otherApprovalsUnchanged
      || !priorArtifactValid
      || !submissionRecordValid
      || !workflowMetadataValid
    ) {
      throw new GovernanceError('RecoveryConflict', 'Submission journal does not describe a valid phase submission. Inspect the journal and spec files, then restore a known state.');
    }
    return changedPhase;
  }
  private async assertJournalValidation(
    featureRoot: string,
    phase: ApprovablePhase,
    nextSpecBytes: string,
    nextArtifact: string,
  ): Promise<void> {
    try {
      const next = this.normalizeV5(this.parseSpecBytes(nextSpecBytes));
      const upstream = await this.readUpstream(featureRoot, phase);
      const observed = this.validate(phase, nextArtifact, { ...upstream, gated: next.review_gates !== undefined });
      const recorded = next.approvals[phase].validation;
      if (
        observed.status !== recorded.status
        || JSON.stringify(observed.blockers) !== JSON.stringify(recorded.blockers)
      ) {
        throw new Error('recorded validation does not match deterministic validation');
      }
    } catch (error) {
      throw new GovernanceError(
        'RecoveryConflict',
        'Submission journal validation cannot be reproduced. Inspect the artifact, then submit the phase again.',
        { cause: errorSummary(error) },
      );
    }
  }

  private journalAncillaryState(spec: WorkflowSpecV5): string {
    const stable = structuredClone(spec) as unknown as Record<string, unknown>;
    delete stable.phase;
    delete stable.updated_at;
    delete stable.approvals;
    delete stable.workflow_options;
    delete stable.checkpoints;
    return JSON.stringify(stable);
  }

  private async publishHandoff(
    projectRoot: string,
    featureName: string,
  ): Promise<HandoffPublication> {
    try {
      const result = await this.contextCompactionService.loadContext({
        projectRoot,
        featureName,
        mode: 'compact',
      });
      return {
        status: 'published',
        path: path.join(projectRoot, '.spec', 'specs', featureName, 'context', 'handoff.md'),
        fingerprint: result.fingerprint,
        payloadEstimatedTokens: result.payloadEstimatedTokens,
      };
    } catch (error) {
      try {
        await this.contextCompactionService.invalidateCanonicalHandoff({ projectRoot, featureName });
      } catch (invalidationError) {
        this.logger.warn('Failed to invalidate stale workflow handoff', {
          featureName,
          message: invalidationError instanceof Error
            ? invalidationError.message
            : String(invalidationError),
        });
      }
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn('Workflow state committed but handoff publication failed', {
        featureName,
        message,
      });
      return {
        status: 'pending-regeneration',
        warning: { code: 'HandoffPublicationFailed', message },
      };
    }
  }
}

function sha256(content: string): string { return createHash('sha256').update(content).digest('hex'); }
function encode(content: string): JournalBytes { return { base64: Buffer.from(content).toString('base64'), sha256: sha256(content) }; }
function decode(value: JournalBytes | undefined): string { if (!value || typeof value.base64 !== 'string' || typeof value.sha256 !== 'string') throw new GovernanceError('RecoveryConflict', 'Journal byte record is malformed. Inspect the journal and spec files, then restore a known state.'); const bytes = Buffer.from(value.base64, 'base64'); if (bytes.length > JOURNAL_LIMIT) throw new GovernanceError('RecoveryConflict', 'Journal byte record exceeds size limit. Inspect the journal and spec files, then restore a known state.'); const content = bytes.toString('utf8'); if (sha256(content) !== value.sha256 || Buffer.from(content).toString('base64') !== value.base64) throw new GovernanceError('RecoveryConflict', 'Journal byte hash or encoding is invalid. Inspect the journal and spec files, then restore a known state.'); return content; }
function errorSummary(error: unknown): string { return String(error).slice(0, 2_000); }
