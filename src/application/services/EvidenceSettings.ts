import { createHash } from 'node:crypto';
import { inlineEvalFlag, programName, runnerRelativePath } from './EvidenceCommandPolicy.js';
import { validateArgv } from './EvidenceRunner.js';
import { findArgvCredential } from './GateSecretRules.js';
import type { ProjectConfig } from './ProjectConfig.js';

export type EvidenceMode = 'verified' | 'self-reported';

export interface EvidenceSettings {
  readonly mode: EvidenceMode;
  readonly timeoutMs: number;
  readonly allowedCommands: ReadonlySet<string>;
  readonly passEnv: ReadonlySet<string>;
  /** The project's fixed completion command, from `.spec/sdd-config.json` `evidence.verifyCommand`. */
  readonly verifyCommand?: readonly string[];
  /** The regression command of the project, from `evidence.regressionCommand`; it proves the acceptance criteria. */
  readonly regressionCommand?: readonly string[];
  readonly regressionTimeoutMs: number;
  /** How often `set-command` changed the regression command, so that a change and its undo stay visible. */
  readonly regressionCommandChanges: number;
  /** A new value for each change, so that an older copy of the config file cannot repeat a state. */
  readonly regressionCommandChangeId?: string;
  /** Invalid configuration values, one line each, for the caller to report once. */
  readonly warnings: readonly string[];
}

export const DEFAULT_EVIDENCE_TIMEOUT_MS = 120_000;
export const MIN_EVIDENCE_TIMEOUT_MS = 5_000;
export const MAX_EVIDENCE_TIMEOUT_MS = 600_000;
export const DEFAULT_REGRESSION_TIMEOUT_MS = 600_000;
export const DEFAULT_ALLOWED_COMMANDS: readonly string[] = [
  'node', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'jest', 'vitest', 'tsc',
  'pytest', 'python', 'python3', 'go', 'cargo', 'make', 'mvn', 'gradle', 'dotnet',
];

const MODES: ReadonlySet<string> = new Set<EvidenceMode>(['verified', 'self-reported']);
const BARE_PROGRAM_NAME = /^[A-Za-z0-9._+-]+$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

type Env = Readonly<Record<string, string | undefined>>;

interface Resolution {
  readonly warnings: string[];
}

function evidenceSection(config: ProjectConfig | undefined): Record<string, unknown> {
  const section = config?.evidence;
  return typeof section === 'object' && section !== null && !Array.isArray(section) ? (section as Record<string, unknown>) : {};
}

function resolveMode(env: Env, section: Record<string, unknown>, out: Resolution): EvidenceMode {
  const fromEnv = env.SDD_EVIDENCE_MODE?.trim().toLowerCase();
  if (fromEnv) {
    if (MODES.has(fromEnv)) return fromEnv as EvidenceMode;
    out.warnings.push(`SDD_EVIDENCE_MODE "${fromEnv}" is not recognized; using "verified"`);
    return 'verified';
  }
  const fromConfig = section.mode;
  if (fromConfig === undefined) return 'verified';
  if (typeof fromConfig === 'string' && MODES.has(fromConfig)) return fromConfig as EvidenceMode;
  out.warnings.push(`evidence.mode ${JSON.stringify(fromConfig)} is not recognized; using "verified"`);
  return 'verified';
}

const clampTimeout = (value: number): number => Math.min(MAX_EVIDENCE_TIMEOUT_MS, Math.max(MIN_EVIDENCE_TIMEOUT_MS, value));

function resolveTimeout(env: Env, section: Record<string, unknown>, out: Resolution): number {
  const fromEnv = env.SDD_EVIDENCE_TIMEOUT_MS?.trim();
  if (fromEnv) {
    if (/^\d+$/.test(fromEnv)) return clampTimeout(Number(fromEnv));
    out.warnings.push(`SDD_EVIDENCE_TIMEOUT_MS "${fromEnv}" is not an integer; ignoring it`);
  }
  const fromConfig = section.timeoutMs;
  if (fromConfig === undefined) return DEFAULT_EVIDENCE_TIMEOUT_MS;
  if (typeof fromConfig === 'number' && Number.isInteger(fromConfig)) return clampTimeout(fromConfig);
  out.warnings.push(`evidence.timeoutMs ${JSON.stringify(fromConfig)} is not an integer; using ${DEFAULT_EVIDENCE_TIMEOUT_MS}`);
  return DEFAULT_EVIDENCE_TIMEOUT_MS;
}

/** A whole list is accepted or rejected, so one typo can never widen or narrow it silently. */
function resolveNameList(
  value: unknown,
  key: string,
  pattern: RegExp,
  fallback: readonly string[],
  out: Resolution,
): ReadonlySet<string> {
  if (value === undefined) return new Set(fallback);
  const valid = Array.isArray(value)
    && value.length > 0
    && value.every((entry) => typeof entry === 'string' && pattern.test(entry));
  if (valid) return new Set(value as string[]);
  out.warnings.push(`${key} must be a non-empty list of names matching ${pattern}; using the default`);
  return new Set(fallback);
}

/** Why a value is not a fixed command argv: valid argv, an allowed program, and no inline evaluation. */
function argvProblem(value: unknown, allowedCommands: ReadonlySet<string>): string | undefined {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) return 'must be a list of strings';
  const argv = value as string[];
  try {
    validateArgv(argv);
  } catch {
    return 'must have 1 to 64 elements of 1 to 4096 bytes without NUL or line breaks';
  }
  try {
    runnerRelativePath(argv[0]);
  } catch {
    return 'must name a bare program or one in a project runner directory';
  }
  const program = programName(argv[0]);
  if (!allowedCommands.has(program)) return `runs "${program}", which is not an allowed evidence command`;
  return inlineEvalFlag(argv) === undefined ? undefined : 'evaluates inline code';
}

/** A fixed completion argv; anything else is ignored with one warning. */
function resolveVerifyCommand(value: unknown, allowedCommands: ReadonlySet<string>, out: Resolution): readonly string[] | undefined {
  if (value === undefined) return undefined;
  const problem = argvProblem(value, allowedCommands);
  if (problem === undefined) return Object.freeze([...(value as string[])]);
  out.warnings.push(`evidence.verifyCommand ${problem}; ignoring it`);
  return undefined;
}

/**
 * Why a value is not a regression command, or undefined when it is one. It has the rules of the verify command and
 * no credential, because the runtime shows it in status and stores it. The text never contains a part of the value.
 */
export function regressionCommandProblem(value: unknown, allowedCommands: ReadonlySet<string>): string | undefined {
  // A credential can be in the first element, so this check comes before any reason that shows a program name.
  const strings = Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
  const credential = findArgvCredential(strings);
  if (credential) return `contains a credential at argument ${credential.position} (rule ${credential.rule}); pass it through evidence.passEnv`;
  const problem = argvProblem(value, allowedCommands);
  return problem?.startsWith('runs ') ? 'runs a program that is not an allowed evidence command' : problem;
}

function resolveRegressionCommand(value: unknown, allowedCommands: ReadonlySet<string>, out: Resolution): readonly string[] | undefined {
  if (value === undefined) return undefined;
  const problem = regressionCommandProblem(value, allowedCommands);
  if (problem === undefined) return Object.freeze([...(value as string[])]);
  out.warnings.push(`evidence.regressionCommand ${problem}; ignoring it`);
  return undefined;
}

/** An integer setting; another value is ignored with one warning that does not contain it. */
function resolveInteger(value: unknown, key: string, fallback: number, isValid: (candidate: number) => boolean, out: Resolution): number {
  if (value === undefined) return fallback;
  if (typeof value === 'number' && Number.isInteger(value) && isValid(value)) return value;
  out.warnings.push(`${key} is not a valid integer; using ${fallback}`);
  return fallback;
}

const CHANGE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function resolveChangeId(value: unknown, out: Resolution): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string' && CHANGE_ID.test(value)) return value;
  out.warnings.push('evidence.regressionCommandChangeId is not valid; ignoring it');
  return undefined;
}

export function resolveEvidenceSettings(env: Env, projectConfig: ProjectConfig | undefined): EvidenceSettings {
  const section = evidenceSection(projectConfig);
  const out: Resolution = { warnings: [] };
  const allowedCommands = resolveNameList(section.allowedCommands, 'evidence.allowedCommands', BARE_PROGRAM_NAME, DEFAULT_ALLOWED_COMMANDS, out);
  const verifyCommand = resolveVerifyCommand(section.verifyCommand, allowedCommands, out);
  const regressionCommand = resolveRegressionCommand(section.regressionCommand, allowedCommands, out);
  const changeId = resolveChangeId(section.regressionCommandChangeId, out);
  const settings = {
    mode: resolveMode(env, section, out),
    timeoutMs: resolveTimeout(env, section, out),
    allowedCommands,
    passEnv: resolveNameList(section.passEnv, 'evidence.passEnv', ENV_NAME, [], out),
    ...(verifyCommand ? { verifyCommand } : {}),
    ...(regressionCommand ? { regressionCommand } : {}),
    regressionTimeoutMs: clampTimeout(resolveInteger(section.regressionTimeoutMs, 'evidence.regressionTimeoutMs', DEFAULT_REGRESSION_TIMEOUT_MS, () => true, out)),
    regressionCommandChanges: resolveInteger(section.regressionCommandChanges, 'evidence.regressionCommandChanges', 0, (count) => count >= 0, out),
    ...(changeId ? { regressionCommandChangeId: changeId } : {}),
    warnings: Object.freeze([...out.warnings]),
  };
  // Keep only the two scalar fields in logs and serialized results.
  Object.defineProperty(settings, 'toJSON', { value: () => ({ mode: settings.mode, timeoutMs: settings.timeoutMs }), enumerable: false });
  Object.defineProperty(settings, 'toString', { value: () => '[EvidenceSettings]', enumerable: false });
  return Object.freeze(settings);
}

type CommandState = Pick<EvidenceSettings, 'regressionCommand' | 'regressionCommandChanges' | 'regressionCommandChangeId'>;

/** Identifies the configured command. The count and the ID make a change and its undo visible to every feature. */
export function regressionCommandSha256({ regressionCommand, regressionCommandChanges, regressionCommandChangeId: id }: CommandState): string {
  return createHash('sha256').update(JSON.stringify([regressionCommand ?? null, regressionCommandChanges, ...(id ? [id] : [])])).digest('hex');
}
