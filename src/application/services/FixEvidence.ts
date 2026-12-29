import { createHash } from 'node:crypto';
import type { FileSystemPort } from '../../domain/ports.js';
import type { TreeBinding } from '../../domain/types.js';
import { lookAtTree } from './ChangeIdentity.js';
import type { ObservedEvidence } from './EvidenceRunner.js';
import { regressionCommandSha256, type EvidenceSettings } from './EvidenceSettings.js';
import { assertGatePhase, commitGateStep, gateView, type GateLook } from './GateCompletion.js';
import { assertNoArgvCredential, redactGateText } from './GateSecretRules.js';
import { cycleGuide } from './GuideCatalog.js';
import type { CallerEvidence } from './RegressionGate.js';
import { prepareEvent, ReviewEventStore, type ReviewEventPayload } from './ReviewEventStore.js';
import { assertGateRevision, currentCycle, type CycleFinding, type FixRun, type ReviewCycleRecord, type ReviewGates } from './ReviewGateState.js';
import type { GatedFeature, ObservedEvidenceResult, WorkflowEngineService } from './WorkflowEngineService.js';
import { GovernanceError } from './WorkflowErrors.js';

/**
 * The proof that a fix of a code finding works: a failing and a passing run of one test, or a check run for a fix
 * with no behavior change. The records belong to the review cycle; the task records of the feature never change.
 */

export type FixRunKind = 'red' | 'green' | 'check';

export interface FixRequest {
  readonly projectRoot: string;
  readonly featureName: string;
  readonly expectedGateRevision?: number;
  /** The findings and directed changes that this run proves. */
  readonly findings?: readonly string[];
  readonly command?: readonly string[];
  /** `fix-check`: why the fix has no behavior change that a test can show. */
  readonly reason?: string;
  readonly evidence?: CallerEvidence;
}

export interface FixResult {
  readonly findings: readonly string[];
  /** The ID of the stored run, which a dispute can cite. */
  readonly record: string;
  readonly observed: ObservedEvidenceResult;
  readonly gateRevision: number;
  readonly guide: string;
}

const MAX_REASON_CHARACTERS = 500;
const invalid = (message: string, details?: Record<string, unknown>): GovernanceError => new GovernanceError('InvalidParams', message, details);
const rejected = (message: string, details?: Record<string, unknown>): GovernanceError => new GovernanceError('TaskTransitionInvalid', message, details);

interface Run {
  readonly argvSha256: string;
  readonly exitCode: number;
  readonly observed: ObservedEvidenceResult;
  readonly payload: Partial<ReviewEventPayload<'fix'>>;
}

const argvHash = (argv: readonly string[]): string => createHash('sha256').update(JSON.stringify(argv)).digest('hex');
const identityOf = (tree: TreeBinding): string => (tree.status === 'bound' ? tree.sha256 : 'unavailable');

export class FixEvidence {
  constructor(private readonly engine: WorkflowEngineService, private readonly fileSystem: FileSystemPort) {}

  async run(kind: FixRunKind, request: FixRequest): Promise<FixResult> {
    return this.engine.withEvidenceRunLock(request.projectRoot, request.featureName, async () => {
      const source = this.engine.changeSource(request.projectRoot);
      const settings = await this.engine.withGatedFeature(request, async (feature) => {
        await this.openWork(kind, request, feature);
        const current = await feature.evidenceSettings();
        this.assertRun(kind, request, current);
        return current;
      });
      const before = await lookAtTree(source);
      const run = request.evidence ? callerRun(request.evidence) : await this.serverRun(request.command as readonly string[], source.projectRoot, settings);
      const after = request.evidence ? before : await lookAtTree(source);
      assertOutcome(kind, run, settings);
      return this.engine.withGatedFeature(request, (feature) => this.store(kind, request, feature, { run, before: { tree: before, commandSha256: regressionCommandSha256(settings) }, after }));
    });
  }

  /** The current cycle with intact records, in which each named finding still needs a fix. */
  private async openWork(kind: FixRunKind, { findings = [], expectedGateRevision }: FixRequest, feature: GatedFeature): Promise<ReviewCycleRecord> {
    assertGateRevision(feature.gates, expectedGateRevision);
    assertGatePhase(feature);
    if (findings.length === 0 || new Set(findings).size !== findings.length) throw invalid('findings needs one or more finding IDs, each one time.');
    const cycle = currentCycle(feature.gates, 'code');
    const closed = findings.find((id) => !cycle || !['open', 'required'].includes((cycle.findings[id] as CycleFinding | undefined)?.state ?? ''));
    if (!cycle || closed !== undefined) throw invalid(`The current code review cycle has no open work ${closed}. Use the finding IDs of its summary.`, { finding: closed });
    await new ReviewEventStore(this.fileSystem, feature.featureRoot).check(cycle);
    if (kind === 'green') {
      const missing = findings.find((id) => (cycle.fixes[id]?.red?.order ?? 0) <= (cycle.findings[id] as CycleFinding).since);
      if (missing) throw rejected(`Finding ${missing} has no failing run after its latest record. Run fix-red first.`, { finding: missing });
    }
    return cycle;
  }

  private assertRun(kind: FixRunKind, { command, evidence, reason }: FixRequest, { mode }: EvidenceSettings): void {
    if (evidence && mode === 'verified') throw new GovernanceError('SelfReportedEvidenceRejected', 'Verified evidence mode is on, and the server runs the command. Omit evidence and give the argv in command.');
    if (!evidence && !command) throw invalid('command is required. Give the argv of the test command.');
    if (command) assertNoArgvCredential(command);
    if (kind === 'check' && (!reason || reason.trim() === '' || reason.length > MAX_REASON_CHARACTERS)) throw invalid(`fix-check needs a reason of 1 to ${MAX_REASON_CHARACTERS} characters.`);
  }

  private async serverRun(argv: readonly string[], projectRoot: string, settings: EvidenceSettings): Promise<Run> {
    const outcome: ObservedEvidence = await this.engine.runEvidence(argv, projectRoot, settings, redactGateText);
    const { exitCode, outputSha256, outputExcerpt, durationMs, truncated, redactions, redClassification: { classification } } = outcome;
    return {
      argvSha256: argvHash(argv), exitCode, observed: { exitCode, outputSha256, outputExcerpt, durationMs, truncated, redactions, ...(exitCode === 0 ? {} : { classification }) },
      payload: {
        argv: [...argv], source: 'engine', output_sha256: outputSha256, output_excerpt: outputExcerpt, duration_ms: durationMs, ...(truncated ? { truncated: true as const } : {}), ...(exitCode === 0 ? {} : { classification }),
      },
    };
  }

  private async store(kind: FixRunKind, request: FixRequest, feature: GatedFeature, { run, before, after }: { run: Run; before: GateLook; after: TreeBinding }): Promise<FixResult> {
    const cycle = await this.openWork(kind, request, feature);
    const findings = [...(request.findings as readonly string[])];
    const identity = identityOf(before.tree);
    if (kind === 'green') findings.forEach((id) => assertPair(id, cycle.fixes[id]?.red as FixRun, run, identity));
    const event = prepareEvent({ type: 'code', cycle: cycle.cycle, n: cycle.events.length + 1, at: new Date().toISOString() }, 'fix', {
      findings, run: kind, identity, exit_code: run.exitCode, ...(kind === 'check' ? { reason: request.reason } : {}), ...run.payload,
    } as ReviewEventPayload<'fix'>);
    const change = (draft: ReviewGates, order: number): void => {
      const current = currentCycle(draft, 'code') as ReviewCycleRecord;
      for (const id of findings) current.fixes[id] = { ...current.fixes[id], [kind]: { order, identity, argv_sha256: run.argvSha256 } };
      current.events.push(event.entry);
    };
    const { gates: next } = await commitGateStep({
      feature, fileSystem: this.fileSystem, source: this.engine.changeSource(feature.projectRoot), view: await gateView(feature, this.fileSystem, after), before, change, events: [event],
    });
    return {
      findings, record: `code-c${cycle.cycle}-${String(event.entry.n).padStart(3, '0')}-fix`, observed: run.observed, gateRevision: next.revision, guide: cycleGuide('code', cycle.state, cycle.round_open),
    };
  }
}

function callerRun({ command, exitCode, summary }: CallerEvidence): Run {
  const text = redactGateText(summary).text;
  return { argvSha256: argvHash([command]), exitCode, observed: { exitCode, outputExcerpt: text, durationMs: 0 }, payload: { command, source: 'caller', summary: text } };
}

/** A run that does not prove its kind stores nothing; the error carries what the server saw. */
function assertOutcome(kind: FixRunKind, { exitCode, observed }: Run, { mode }: EvidenceSettings): void {
  if (kind !== 'red') {
    if (exitCode !== 0) throw rejected(`fix-${kind} needs exit code 0. Fix the change, then run it again.`, { observed });
    return;
  }
  if (exitCode === 0) throw rejected('fix-red needs a failing test. Write a test that shows the finding, then run it before the fix.', { observed });
  if (mode === 'verified' && observed.classification === 'setup') {
    throw new GovernanceError('RedSetupFailure', 'Fix the test setup so the test fails on an assertion. Run fix-red again before the fix.', { observed });
  }
}

/** The passing run must be the failing test on changed content; without a tree, the change cannot be compared. */
function assertPair(id: string, red: FixRun, { argvSha256, observed }: Run, identity: string): void {
  if (red.argv_sha256 !== argvSha256) throw rejected(`fix-green for ${id} needs the command that fix-red used. Run the same command again.`, { finding: id, observed });
  if (identity !== 'unavailable' && red.identity === identity) throw rejected(`The tree is the one that fix-red for ${id} saw. Change the implementation before fix-green.`, { finding: id, observed });
}
