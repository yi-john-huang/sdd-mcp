import type { FileSystemPort } from '../../domain/ports.js';
import { ciReport, type CiReport } from './CiReport.js';
import type { EvidenceRunOutcome } from './EvidenceRunner.js';
import { regressionCommandSha256, type EvidenceSettings } from './EvidenceSettings.js';
import { assertCodeRecords, assertGatePhase, commitGateStep, gateGuide, gateView, mappedTestFiles, missingTestFiles, type GateView } from './GateCompletion.js';
import { redactGateText } from './GateSecretRules.js';
import { MAX_FAILED_RUNS } from './GateStatus.js';
import { guide } from './GuideCatalog.js';
import { assertGateRevision, type RegressionPass, type ReviewGates } from './ReviewGateState.js';
import { snapshotDifference, snapshotTree, type TreeSnapshot } from './WorkingTreeFingerprint.js';
import type { GatedFeature, ObservedEvidenceResult, WorkflowEngineService } from './WorkflowEngineService.js';
import { GovernanceError } from './WorkflowErrors.js';

/**
 * One run of the project regression command as the proof of the acceptance criteria. The run holds the evidence lock
 * but not the feature lock, so every condition is checked before the run and again before the write.
 */

export interface CallerEvidence { readonly command: string; readonly exitCode: number; readonly summary: string }

export interface RegressionRequest {
  readonly projectRoot: string;
  readonly featureName: string;
  readonly expectedGateRevision?: number;
  /** Only in self-reported mode: a run that the caller made. */
  readonly evidence?: CallerEvidence;
  /** Runs again after 3 failed runs in sequence; the human decides this. */
  readonly resume?: boolean;
}

export interface RegressionResult {
  readonly regression: 'passed' | 'not-applicable';
  readonly gateRevision: number;
  readonly guide: string;
  readonly observed?: ObservedEvidenceResult;
  readonly ciReport?: CiReport;
  /** True when this run completed the feature. */
  readonly completed?: true;
}

/** What the checks before the run found; every later check compares with it. */
interface Plan { readonly testFiles: readonly string[]; readonly missing: readonly string[]; readonly command: readonly string[]; readonly settings: EvidenceSettings }

interface Attempt {
  readonly before: TreeSnapshot;
  readonly after: TreeSnapshot;
  readonly exitCode: number | undefined;
  readonly observed?: ObservedEvidenceResult;
  readonly record: Partial<RegressionPass>;
}

function observedOf(outcome: EvidenceRunOutcome): ObservedEvidenceResult {
  const shared = { outputExcerpt: outcome.outputExcerpt, durationMs: outcome.durationMs };
  if (outcome.kind === 'spawn-failed') return { ...shared, spawnFailed: outcome.reason };
  if (outcome.kind === 'timed-out') return { ...shared, timedOut: true, truncated: outcome.truncated };
  return { exitCode: outcome.exitCode, outputSha256: outcome.outputSha256, ...shared, truncated: outcome.truncated, redactions: outcome.redactions };
}

export class RegressionGate {
  constructor(private readonly engine: WorkflowEngineService, private readonly fileSystem: FileSystemPort) {}

  async run(request: RegressionRequest): Promise<RegressionResult> {
    return this.engine.withEvidenceRunLock(request.projectRoot, request.featureName, async () => {
      const plan = await this.engine.withGatedFeature(request, (feature) => this.plan(request, feature));
      if ('regression' in plan) return plan;
      const attempt = await this.attempt(request, plan);
      return this.engine.withGatedFeature(request, (feature) => this.store(request, plan, attempt, feature));
    });
  }

  private async plan(request: RegressionRequest, feature: GatedFeature): Promise<Plan | RegressionResult> {
    assertGateRevision(feature.gates, request.expectedGateRevision);
    assertGatePhase(feature);
    await assertCodeRecords(feature.gates, this.fileSystem, feature.featureRoot);
    const testFiles = mappedTestFiles(await feature.readArtifact('tasks'));
    if (testFiles.length === 0) return { regression: 'not-applicable', gateRevision: feature.gates.revision, guide: guide('code-round') };
    const settings = await feature.evidenceSettings();
    if (!settings.regressionCommand) {
      throw new GovernanceError('RegressionCommandMissing', 'evidence.regressionCommand of .spec/sdd-config.json is missing or not valid. Select a command with sdd-gate, then run the gate again.');
    }
    if ((feature.gates.regression?.failed_runs ?? 0) >= MAX_FAILED_RUNS && request.resume !== true) {
      throw new GovernanceError('RegressionGateBlocked', `The regression command failed ${MAX_FAILED_RUNS} times in sequence. Stop and ask the human, then retry with resume.`);
    }
    this.assertEvidence(request, settings);
    return { testFiles, missing: await missingTestFiles(this.fileSystem, feature.projectRoot, testFiles), command: settings.regressionCommand, settings };
  }

  private assertEvidence({ evidence }: RegressionRequest, settings: EvidenceSettings): void {
    if (!evidence) return;
    if (settings.mode === 'verified') throw new GovernanceError('SelfReportedEvidenceRejected', 'Verified evidence mode is on, and the server runs the command. Omit evidence, then retry.');
    if (evidence.command !== settings.regressionCommand?.join(' ')) throw new GovernanceError('InvalidParams', 'evidence.command is not the configured regression command. Run that command, then submit its evidence.');
  }

  /** Observes the tree, runs the command, and observes the tree again. Nothing runs when a mapped test file is missing. */
  private async attempt({ projectRoot: root, evidence }: RegressionRequest, { missing, command, settings }: Plan): Promise<Attempt> {
    const { git, projectRoot, deadlineMs } = this.engine.changeSource(root);
    const look = (): Promise<TreeSnapshot> => snapshotTree(git, projectRoot, deadlineMs, { strict: true });
    const before = await look();
    if (missing.length > 0) return { before, after: before, exitCode: undefined, record: {} };
    if (evidence) {
      const summary = redactGateText(evidence.summary).text;
      return { before, after: before, exitCode: evidence.exitCode, observed: { exitCode: evidence.exitCode, outputExcerpt: summary, durationMs: 0 }, record: { output_excerpt: summary, source: 'caller' } };
    }
    const outcome = await this.engine.runCommand(command, projectRoot, { ...settings, timeoutMs: settings.regressionTimeoutMs }, redactGateText);
    const observed = observedOf(outcome);
    const record: Partial<RegressionPass> = { output_sha256: observed.outputSha256, duration_ms: observed.durationMs, output_excerpt: observed.outputExcerpt, source: 'engine' };
    return { before, after: await look(), exitCode: observed.exitCode, observed, record };
  }

  /** Stores the pass or the failure count, together with the observations of the tree before and after the run. */
  private async store(request: RegressionRequest, plan: Plan, attempt: Attempt, feature: GatedFeature): Promise<RegressionResult> {
    assertGateRevision(feature.gates, request.expectedGateRevision);
    const { revision } = assertGatePhase(feature);
    await assertCodeRecords(feature.gates, this.fileSystem, feature.featureRoot);
    const view = await gateView(feature, this.fileSystem, attempt.after.tree);
    const missing = plan.missing.length > 0 ? plan.missing : view.missing;
    const changedPaths = snapshotDifference(attempt.before, attempt.after);
    const problems = failures(plan, attempt, { missing, changedPaths, commandChanged: view.commandSha256 !== regressionCommandSha256(plan.settings) });
    const failedRuns = request.resume === true ? 0 : feature.gates.regression?.failed_runs ?? 0;
    const commit = async (change: (order: number, subject: string) => NonNullable<ReviewGates['regression']>): Promise<{ gates: ReviewGates; view: GateView }> => commitGateStep({
      feature, fileSystem: this.fileSystem, source: this.engine.changeSource(feature.projectRoot), view, before: { tree: attempt.before.tree, commandSha256: regressionCommandSha256(plan.settings) },
      change: (draft, order, subject) => { draft.regression = change(order, subject); },
    });

    if (problems.length > 0) {
      const { gates: { revision: gateRevision } } = await commit(() => ({ failed_runs: failedRuns + 1 }));
      throw new GovernanceError('RegressionGateFailed', `The regression gate failed: ${problems.join('; ')}. Fix the cause, then run the gate again.`, {
        ...(attempt.observed ? { observed: attempt.observed } : {}), ...(missing.length > 0 ? { missing } : {}), ...(changedPaths.length > 0 ? { changedPaths } : {}), failedRuns: failedRuns + 1, gateRevision,
      });
    }
    // Without both looks, the runtime cannot show that the command kept the tree, so the pass has no identity.
    const proven = attempt.before.tree.status === 'bound' && attempt.after.tree.status === 'bound';
    const { gates: next, view: last } = await commit((order, subject) => ({
      failed_runs: 0,
      pass: {
        argv: [...plan.command], subject: proven ? subject : `unavailable#${subject.slice(subject.lastIndexOf('#') + 1)}`, order, implementation_revision: revision, exit_code: 0, ...definedOnly(attempt.record),
      },
    }));
    return {
      regression: 'passed', gateRevision: next.revision, guide: gateGuide(next, last), ...(attempt.observed ? { observed: attempt.observed } : {}), ciReport: await ciReport(feature.projectRoot, plan.command, this.fileSystem),
      ...(next.completed ? { completed: true as const } : {}),
    };
  }
}

const definedOnly = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as T;

function failures({ missing: missingBefore, settings }: Plan, { exitCode, observed }: Attempt, after: { missing: readonly string[]; changedPaths: readonly string[]; commandChanged: boolean }): string[] {
  const problems: string[] = [];
  if (missingBefore.length === 0) {
    if (observed?.timedOut) problems.push(`the command did not finish within ${settings.regressionTimeoutMs} ms`);
    else if (observed?.spawnFailed) problems.push(`the command could not start (${observed.spawnFailed})`);
    else if (exitCode !== 0) problems.push(`the command exited with ${exitCode}`);
  }
  if (after.missing.length > 0) problems.push('a mapped test file is missing');
  if (after.changedPaths.length > 0) problems.push('the command changed the tree');
  if (after.commandChanged) problems.push('the configured command changed during the run');
  return problems;
}
