import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { inject, injectable } from 'inversify';
import type { FileSystemPort } from '../../domain/ports.js';
import { TYPES } from '../../infrastructure/di/types.js';
import { withFilesystemLock } from '../../utils/withFilesystemLock.js';
import { regressionCommandProblem } from './EvidenceSettings.js';
import { statusGuide } from './GateStatus.js';
import { guide } from './GuideCatalog.js';
import { assertGateRevision, mutateGates } from './ReviewGateState.js';
import { SpecPathResolver } from './SpecPathResolver.js';
import { WorkflowEngineService, type GatedFeature } from './WorkflowEngineService.js';
import { GovernanceError } from './WorkflowErrors.js';

/**
 * The `sdd-gate` tool. The regression command belongs to the project, so `set-command` writes the project config
 * file, under a lock of its own: two features hold different feature locks.
 */

const CONFIG_FILE = '.spec/sdd-config.json';
const CONFIG_LOCK = '.spec/.sdd-config.lock';
/** The limit of `readProjectConfig`, which ignores a larger file. */
const MAX_CONFIG_BYTES = 16 * 1024;

export interface GateRequest {
  readonly projectRoot: string;
  readonly featureName: string;
  readonly action: string;
  readonly expectedGateRevision?: number;
  /** `check-command` and `set-command`: the candidate argv. */
  readonly command?: readonly string[];
}

export interface GateResult {
  readonly featureName: string;
  readonly action: string;
  readonly gateRevision: number;
  readonly guide: string;
  readonly command?: readonly string[];
  /** `set-command`: false when the config file already had this argv. */
  readonly changed?: boolean;
}

/** The config file as one call read it. `raw` is undefined when there is no file. */
interface ConfigContent {
  readonly raw: string | undefined;
  readonly config: Readonly<Record<string, unknown>>;
  readonly evidence: Readonly<Record<string, unknown>>;
}

const invalid = (message: string): GovernanceError => new GovernanceError('InvalidParams', message);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isChangeCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

function parseConfig(raw: string | undefined): ConfigContent {
  if (raw === undefined) return { raw, config: {}, evidence: {} };
  let config: unknown;
  try {
    config = JSON.parse(raw);
  } catch {
    // The parser error can quote the file, so it stays out of the message.
    throw invalid(`${CONFIG_FILE} is not valid JSON. Correct the file, then retry.`);
  }
  if (!isRecord(config)) throw invalid(`${CONFIG_FILE} does not hold a JSON object. Correct the file, then retry.`);
  const evidence = config.evidence ?? {};
  if (!isRecord(evidence)) throw invalid(`The key evidence of ${CONFIG_FILE} is not an object. Correct the file, then retry.`);
  return { raw, config, evidence };
}

/** The complete new file. It keeps every other key and the indentation; undefined means that the argv is already set. */
function nextConfig({ raw, config, evidence }: ConfigContent, command: readonly string[]): string | undefined {
  if (JSON.stringify(evidence.regressionCommand) === JSON.stringify(command)) return undefined;
  const changes = isChangeCount(evidence.regressionCommandChanges) ? evidence.regressionCommandChanges : 0;
  const next = { ...config, evidence: { ...evidence, regressionCommand: command, regressionCommandChanges: changes + 1 } };
  const indent = raw === undefined ? '  ' : /^\s*\{\r?\n([ \t]+)"/.exec(raw)?.[1];
  const content = `${JSON.stringify(next, null, indent)}\n`;
  if (Buffer.byteLength(content) > MAX_CONFIG_BYTES) {
    throw invalid(`${CONFIG_FILE} with this command is above ${MAX_CONFIG_BYTES} bytes, and the runtime ignores such a file. Use a shorter command.`);
  }
  return content;
}

@injectable()
export class GateService {
  constructor(
    @inject(TYPES.WorkflowEngineService) private readonly engine: WorkflowEngineService,
    @inject(TYPES.FileSystemPort) private readonly fileSystem: FileSystemPort,
  ) {}

  async execute(request: GateRequest): Promise<GateResult> {
    const actions: Readonly<Record<string, (request: GateRequest, feature: GatedFeature) => Promise<GateResult>>> = {
      'check-command': (call, feature) => this.checkCommand(call, feature),
      'set-command': (call, feature) => this.setCommand(call, feature),
    };
    const action = Object.hasOwn(actions, request.action) ? actions[request.action] : undefined;
    if (!action) throw invalid(`The action ${request.action} is not known. Use one of ${Object.keys(actions).join(', ')}.`);
    return this.engine.withGatedFeature(request, (feature) => action(request, feature));
  }

  /** Every check of `set-command`, with no write. */
  private async checkCommand(request: GateRequest, feature: GatedFeature): Promise<GateResult> {
    const command = await this.acceptedCommand(request, feature);
    nextConfig(await this.readConfig(feature.projectRoot), command);
    return { featureName: feature.featureName, action: request.action, command, gateRevision: feature.gates.revision, guide: guide('command') };
  }

  private async setCommand(request: GateRequest, feature: GatedFeature): Promise<GateResult> {
    if (request.expectedGateRevision === undefined) throw invalid('expectedGateRevision is required. Use the gate revision of the last result or of status.');
    assertGateRevision(feature.gates, request.expectedGateRevision);
    const command = await this.acceptedCommand(request, feature);
    const changed = await this.writeCommand(feature.projectRoot, command);
    const gateRevision = changed ? await this.dropPass(feature) : feature.gates.revision;
    return { featureName: feature.featureName, action: request.action, command, changed, gateRevision, guide: this.nextGuide(feature) };
  }

  private async acceptedCommand({ command }: GateRequest, feature: GatedFeature): Promise<readonly string[]> {
    if (command === undefined) throw invalid('command is required. Give the argv of the regression command.');
    const { allowedCommands } = await feature.evidenceSettings();
    const problem = regressionCommandProblem(command, allowedCommands);
    if (problem !== undefined) throw invalid(`The regression command ${problem}. Give another command.`);
    return command;
  }

  /** A pass of the old command proves nothing. The gate results of a complete feature are final. */
  private async dropPass(feature: GatedFeature): Promise<number> {
    if (!feature.gates.regression?.pass || feature.gates.completed) return feature.gates.revision;
    const next = mutateGates(feature.gates, (draft) => { delete draft.regression?.pass; });
    await feature.commitGates(next);
    return next.revision;
  }

  private nextGuide({ approvals, gates }: GatedFeature): string {
    if (approvals.tasks.approved) return guide('regression');
    return statusGuide({ kind: approvals.tasks.generated ? 'request-approval' : 'submit-phase', phase: 'tasks' }, gates, approvals);
  }

  private async readConfig(projectRoot: string): Promise<ConfigContent> {
    const file = path.join(projectRoot, CONFIG_FILE);
    await new SpecPathResolver(this.fileSystem).assertContained(projectRoot, path.dirname(file));
    // `lstat` also finds a link to a missing target, which `exists` reads as a free name.
    const stats = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (stats === undefined) return parseConfig(undefined);
    if (!stats.isFile()) throw invalid(`${CONFIG_FILE} is not a regular file. Replace it with a regular file, then retry.`);
    if (stats.size > MAX_CONFIG_BYTES) throw invalid(`${CONFIG_FILE} is above ${MAX_CONFIG_BYTES} bytes, so the runtime ignores it. Shorten the file, then retry.`);
    return parseConfig(await this.fileSystem.readFile(file));
  }

  /** One change of the config file: it reads, builds, compares again, and replaces the file. */
  private async writeCommand(projectRoot: string, command: readonly string[]): Promise<boolean> {
    return withFilesystemLock(path.join(projectRoot, CONFIG_LOCK), async ({ assertHeld }) => {
      const current = await this.readConfig(projectRoot);
      const content = nextConfig(current, command);
      if (content === undefined) return false;
      if (!this.fileSystem.writeFileAtomic) throw new GovernanceError('StateInvariantViolation', 'Atomic filesystem writes are required');
      await assertHeld();
      if ((await this.readConfig(projectRoot)).raw !== current.raw) {
        throw new GovernanceError('RevisionConflict', `${CONFIG_FILE} changed during the call. Read the file, then retry.`);
      }
      await this.fileSystem.writeFileAtomic(path.join(projectRoot, CONFIG_FILE), content);
      return true;
    });
  }
}
