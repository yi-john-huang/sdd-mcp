import { createHash } from 'node:crypto';
import path from 'node:path';
import type { FileSystemPort } from '../../domain/ports.js';
import type { TreeBinding } from '../../domain/types.js';
import type { AcceptanceCase } from './AcceptanceMap.js';
import type { ChangeSource } from './ChangeIdentity.js';
import type { ObservedEvidence } from './EvidenceRunner.js';
import type { EvidenceSettings } from './EvidenceSettings.js';
import { missingTestFiles } from './GateCompletion.js';
import { redactGateText } from './GateSecretRules.js';
import { parseReviewGates, type CoveringRun, type ReviewGates, type TaskE2E } from './ReviewGateState.js';
import { snapshotDifference, snapshotTree } from './WorkingTreeFingerprint.js';
import { GovernanceError } from './WorkflowErrors.js';

/**
 * The e2e check of an owner task: which runs cover its mapped test files, and whether the task can complete. A run
 * covers a file only when its argv has the form of the present regression command, so `node --version <file>` or a
 * run of an earlier command covers nothing. The rules are pure functions. The two actions at the end read the files and
 * the tree, and the engine owns the locks and the write.
 */

/** A path that starts with another character could be an option of the command. */
const PLAIN_PATH = /^[\p{L}\p{N}._]/u;

const isPrefix = (argv: readonly string[], command: readonly string[]): boolean => command.length > 0 && command.every((part, index) => argv[index] === part);

/**
 * The mapped test files that an argv covers: every one for the regression command alone, and the named ones for the
 * command with an optional `--` and one or more of these files. Every other argv covers nothing.
 */
export function coveredFiles(argv: readonly string[], command: readonly string[], testFiles: readonly string[]): string[] {
  if (!isPrefix(argv, command)) return [];
  const rest = argv.slice(command.length);
  if (rest.length === 0) return [...testFiles];
  const paths = rest[0] === '--' ? rest.slice(1) : rest;
  return paths.every((file) => PLAIN_PATH.test(file) && testFiles.includes(file)) ? [...new Set(paths)] : [];
}

/** Reads a command text that is joined with single spaces. A text with no covering form gives an empty argv. */
export function argvOfText(text: string, command: readonly string[], testFiles: readonly string[]): string[] {
  const start = command.join(' ');
  if (text === start) return [...command];
  if (command.length === 0 || !text.startsWith(`${start} `)) return [];
  const rest = text.slice(start.length + 1);
  const separator = rest.startsWith('-- ') ? ['--'] : [];
  const paths = splitPaths(rest.slice(separator.length > 0 ? 3 : 0), testFiles, new Set());
  return paths ? [...command, ...separator, ...paths] : [];
}

/** A path can contain a space, so the text is read with the known paths. `failed` keeps the rest that has no solution. */
function splitPaths(text: string, testFiles: readonly string[], failed: Set<string>): string[] | undefined {
  if (failed.has(text)) return undefined;
  for (const file of testFiles) {
    if (text === file) return [file];
    const rest = text.startsWith(`${file} `) ? splitPaths(text.slice(file.length + 1), testFiles, failed) : undefined;
    if (rest) return [file, ...rest];
  }
  failed.add(text);
  return undefined;
}

type Cases = ReadonlyArray<Pick<AcceptanceCase, 'id' | 'ownerTask' | 'testFile'>>;
const filesOf = (cases: Cases): string[] => [...new Set(cases.flatMap(({ testFile }) => testFile ?? []))];

/** Every mapped test file of a task. A run can name each one, also the file of a deferred case. */
export const taskTestFiles = (cases: Cases, task: string): string[] => filesOf(cases.filter(({ ownerTask }) => ownerTask === task));

/** The files that the completion of a task needs. A file with only deferred cases is not one of them. */
export const requiredTestFiles = (cases: Cases, task: string, deferred: Readonly<Record<string, unknown>>): string[] =>
  filesOf(cases.filter(({ id, ownerTask }) => ownerTask === task && !Object.hasOwn(deferred, id)));

/** The newest run of a file replaces the earlier one, so a task has at most one record for each of its files. */
export function addRun(runs: readonly CoveringRun[], run: CoveringRun): CoveringRun[] {
  const older = runs.map((entry) => ({ ...entry, files: Object.fromEntries(Object.entries(entry.files).filter(([file]) => !Object.hasOwn(run.files, file))) }));
  return [...older.filter(({ files }) => Object.keys(files).length > 0), run];
}

/** A tree SHA-256, or `unavailable`. */
type Tree = CoveringRun['tree'];

export interface CompletionCheck {
  /** The present regression command. */
  readonly command: readonly string[];
  /** Every mapped test file of the task. */
  readonly testFiles: readonly string[];
  /** Each file that the completion needs, with its present SHA-256; undefined when it does not exist. */
  readonly files: Readonly<Record<string, string | undefined>>;
  readonly runs: readonly CoveringRun[];
  /** The completion run with exit code 0, and the SHA-256 of each file before it. */
  readonly completion?: { readonly argv: readonly string[]; readonly before: Readonly<Record<string, string | undefined>> };
  readonly mode: 'verified' | 'self-reported';
  readonly hasVerifyCommand: boolean;
  readonly tree: Tree;
  readonly hasGreen: boolean;
}

export interface CompletionResult {
  /** The files that do not exist. */
  readonly missing: readonly string[];
  /** The files with no covering run. */
  readonly uncovered: readonly string[];
  /** The stored runs that cover a file. */
  readonly kept: readonly CoveringRun[];
  /** The files that only the completion run covers. */
  readonly completionFiles: readonly string[];
}

/** With no tree to compare, only a run after the GREEN record shows that the task did not change since. */
function hasSameContent(run: CoveringRun, { tree, hasGreen }: CompletionCheck): boolean {
  if (run.tree !== 'unavailable' && tree !== 'unavailable') return run.tree === tree;
  return !hasGreen || run.task_state === 'green-observed';
}

/** Decides which files of a completion are covered. Both checks of a completion use it, each with its own tree. */
export function checkCompletion(check: CompletionCheck): CompletionResult {
  const { command, testFiles, files, runs, completion, mode, hasVerifyCommand } = check;
  const missing = Object.keys(files).filter((file) => files[file] === undefined);
  const needed = Object.keys(files).filter((file) => files[file] !== undefined);
  const covers = (run: CoveringRun, file: string): boolean => run.files[file] === files[file]
    && (mode === 'self-reported' || run.source === 'engine') && hasSameContent(run, check) && coveredFiles(run.argv, command, testFiles).includes(file);
  const kept = runs.filter((run) => needed.some((file) => covers(run, file)));
  const open = needed.filter((file) => !kept.some((run) => covers(run, file)));
  // A configured verify command stays the only completion command, and it proves no e2e case.
  const named = completion && !hasVerifyCommand ? coveredFiles(completion.argv, command, testFiles) : [];
  const completionFiles = open.filter((file) => named.includes(file) && completion?.before[file] === files[file]);
  return { missing, uncovered: open.filter((file) => !completionFiles.includes(file)), kept, completionFiles };
}

// ---- The actions `record-e2e` and `defer-e2e` ---------------------------------------------------------------------

const MAX_REASON_CHARACTERS = 500;
const MAX_DEFERRED_CASES = 50;

/** Starts the check with the tasks approval. A feature that was approved with an earlier version never gets it. */
export const withTaskE2E = (gates: ReviewGates): ReviewGates =>
  (gates.task_e2e ? gates : parseReviewGates({ ...gates, version: 2, task_e2e: { runs: {}, deferred: {} } }));

/** What an action knows about its task, read inside the feature lock. */
export interface E2ETask {
  readonly projectRoot: string;
  readonly taskNumber: string;
  readonly state: CoveringRun['task_state'];
  readonly cases: readonly AcceptanceCase[];
  readonly settings: EvidenceSettings;
  readonly stored: TaskE2E;
}
export interface E2ERequest {
  readonly run?: { readonly argv: readonly string[] };
  readonly evidence?: { readonly command: string; readonly exitCode: number; readonly summary: string };
  readonly cases?: readonly string[];
  readonly reason?: string;
}
/** What the engine does for a run. */
interface RunHost {
  changeSource(projectRoot: string): ChangeSource;
  runEvidence(argv: readonly string[], projectRoot: string, settings: EvidenceSettings, redact?: typeof redactGateText): Promise<ObservedEvidence>;
}
/** A passing run that is not stored yet. */
export interface E2EAttempt extends Pick<CoveringRun, 'argv' | 'source' | 'files' | 'tree'> { readonly observed?: ObservedEvidence }

const invalid = (message: string, details?: Record<string, unknown>): GovernanceError => new GovernanceError('InvalidParams', message, details);

export function requireCommand({ regressionCommand }: EvidenceSettings): readonly string[] {
  if (regressionCommand) return regressionCommand;
  throw new GovernanceError('RegressionCommandMissing', 'evidence.regressionCommand of .spec/sdd-config.json is missing or not valid. Select a command with sdd-gate, then send the action again.');
}

/** The SHA-256 of each file; undefined for a file that does not exist inside the project. */
export async function fileHashes(fileSystem: FileSystemPort, projectRoot: string, files: readonly string[]): Promise<Record<string, string | undefined>> {
  const missing = await missingTestFiles(fileSystem, projectRoot, files);
  const hashes = await Promise.all(files.map(async (file) => (missing.includes(file) ? undefined : createHash('sha256').update(await fileSystem.readFile(path.join(projectRoot, file))).digest('hex'))));
  return Object.fromEntries(files.map((file, index) => [file, hashes[index]]));
}

const treeOf = (tree: TreeBinding): Tree => (tree.status === 'bound' ? tree.sha256 : 'unavailable');

/** The files that the argv covers for the present command. An argv with another form covers none and is an error. */
function namedFiles(argv: readonly string[], { settings, cases, taskNumber }: E2ETask): string[] {
  const command = requireCommand(settings);
  const testFiles = taskTestFiles(cases, taskNumber);
  const files = coveredFiles(argv, command, testFiles);
  if (files.length > 0) return files;
  throw invalid(`This command covers no mapped test file of task ${taskNumber}. Use the regression command alone, or add mapped test files of the task after it.`, { regressionCommand: [...command], testFiles });
}

/** The argv of the call, and whether the server runs it. */
function requestedRun({ run, evidence }: E2ERequest, task: E2ETask): { readonly argv: readonly string[]; readonly source: CoveringRun['source'] } {
  if (run) return { argv: run.argv, source: 'engine' };
  if (task.settings.mode === 'verified') throw new GovernanceError('SelfReportedEvidenceRejected', 'Verified evidence mode is on, and the server runs the command. Pass the command as run.argv.');
  if (!evidence) throw new GovernanceError('TaskTransitionInvalid', 'record-e2e needs a run. Pass the command as run.argv, or supply an evidence object in self-reported mode.');
  const argv = argvOfText(evidence.command, requireCommand(task.settings), taskTestFiles(task.cases, task.taskNumber));
  return { argv, source: 'caller' };
}

/** Runs the command between two looks at the files and the tree. Only a passing run that changed nothing counts. */
export async function attemptRun(host: RunHost, fileSystem: FileSystemPort, request: E2ERequest, task: E2ETask): Promise<E2EAttempt> {
  const { projectRoot, settings, taskNumber } = task;
  const { argv, source } = requestedRun(request, task);
  const named = namedFiles(argv, task);
  const before = await fileHashes(fileSystem, projectRoot, named);
  const missing = named.filter((file) => before[file] === undefined);
  const isWhole = argv.length === settings.regressionCommand?.length;
  if (missing.length === named.length || (missing.length > 0 && !isWhole)) {
    throw new GovernanceError('E2ETestMissing', `A mapped test file of task ${taskNumber} does not exist. Write each file in details.missing first.`, { missing });
  }
  if (source === 'caller' && request.evidence?.exitCode !== 0) throw new GovernanceError('TaskTransitionInvalid', `The reported run exited with ${request.evidence?.exitCode}, so it covers no file. Fix the cause and run it again.`);
  const { git, deadlineMs } = host.changeSource(projectRoot);
  const look = (): ReturnType<typeof snapshotTree> => snapshotTree(git, projectRoot, deadlineMs, { strict: true });
  const start = await look();
  const observed = source === 'engine' ? await host.runEvidence(argv, projectRoot, { ...settings, timeoutMs: settings.regressionTimeoutMs }, redactGateText) : undefined;
  if (observed && observed.exitCode !== 0) {
    throw new GovernanceError('TaskTransitionInvalid', `The e2e command exited with ${observed.exitCode}, so it covers no file. Read the observed output and fix the cause.`, { observed: runDetails(observed) });
  }
  const end = observed ? await look() : start;
  const after = await fileHashes(fileSystem, projectRoot, named);
  const changedPaths = [...new Set([...named.filter((file) => after[file] !== before[file]), ...(start.tree.status === 'bound' && end.tree.status === 'bound' ? snapshotDifference(start, end) : [])])];
  if (changedPaths.length > 0) {
    throw new GovernanceError('TaskTransitionInvalid', 'The e2e command changed a file of the project, so the run covers nothing. Make the command keep the paths in details.changedPaths.', { changedPaths, ...(observed ? { observed: runDetails(observed) } : {}) });
  }
  const files = Object.fromEntries(named.flatMap((file) => (before[file] === undefined ? [] : [[file, before[file] as string]])));
  return { argv: [...argv], source, files, tree: treeOf(end.tree), ...(observed ? { observed } : {}) };
}

/** What a result or an error shows of a run. */
export const runDetails = ({ exitCode, outputSha256, outputExcerpt, durationMs, truncated, redactions }: ObservedEvidence): Pick<ObservedEvidence, 'exitCode' | 'outputSha256' | 'outputExcerpt' | 'durationMs' | 'truncated' | 'redactions'> =>
  ({ exitCode, outputSha256, outputExcerpt, durationMs, truncated, redactions });

/** The next state after a passing run. The command can have changed since the run, so its form is checked again. */
export function storeRun(task: E2ETask, { argv, source, files, tree, observed }: E2EAttempt, order: number, at: string): TaskE2E {
  namedFiles(argv, task);
  const run: CoveringRun = {
    order, at, argv: [...argv], source, files, tree, task_state: task.state, ...(observed ? { output_sha256: observed.outputSha256, duration_ms: Math.round(observed.durationMs) } : {}),
  };
  return { ...task.stored, runs: { ...task.stored.runs, [task.taskNumber]: addRun(task.stored.runs[task.taskNumber] ?? [], run) } };
}

/** The next state after the human deferred cases of a task. The reason is stored and shown without a secret. */
export function deferCases({ cases, taskNumber, stored }: E2ETask, { cases: ids = [], reason = '' }: E2ERequest, at: string): TaskE2E {
  if (ids.length === 0 || ids.length > MAX_DEFERRED_CASES || new Set(ids).size !== ids.length) throw invalid(`defer-e2e needs 1 to ${MAX_DEFERRED_CASES} different case IDs in cases.`);
  const wrong = ids.find((id) => cases.find((entry) => entry.id === id)?.ownerTask !== taskNumber);
  if (wrong !== undefined) throw invalid(`${wrong} is not an e2e case of task ${taskNumber}. Name only cases that this task owns.`);
  if (reason.trim() === '' || reason.length > MAX_REASON_CHARACTERS) throw invalid(`defer-e2e needs a reason of 1 to ${MAX_REASON_CHARACTERS} characters.`);
  const entry = { task: taskNumber, reason: redactGateText(reason).text.slice(0, MAX_REASON_CHARACTERS), at };
  return { ...stored, deferred: { ...stored.deferred, ...Object.fromEntries(ids.map((id) => [id, entry])) } };
}

// ---- The completion of an owner task ------------------------------------------------------------------------------

/** What the engine knows about a completion at one moment: before its command, or at the write. */
export interface CompletionMoment {
  readonly tree: TreeBinding | undefined;
  readonly hasGreen: boolean;
  /** The SHA-256 of each needed file before the completion command; absent before the command. */
  readonly before?: Readonly<Record<string, string | undefined>>;
}
export interface CoveredCompletion extends CompletionResult { readonly files: Readonly<Record<string, string | undefined>> }

/** The completion run as an argv; a caller text without a covering form gives an empty one. */
function completionArgv({ run, evidence }: E2ERequest, { settings, cases, taskNumber }: E2ETask): readonly string[] {
  return run?.argv ?? argvOfText(evidence?.command ?? '', settings.regressionCommand ?? [], taskTestFiles(cases, taskNumber));
}

/** A completion run that covers e2e cases gets the time limit of the regression command. */
export function completionSettings(request: E2ERequest, task: E2ETask): EvidenceSettings {
  const { settings, cases, taskNumber } = task;
  const covers = settings.verifyCommand === undefined && coveredFiles(completionArgv(request, task), settings.regressionCommand ?? [], taskTestFiles(cases, taskNumber)).length > 0;
  return covers ? { ...settings, timeoutMs: settings.regressionTimeoutMs } : settings;
}

/** Checks that each needed file exists and has a covering run. A task with no needed file gives undefined. */
export async function assertCompletion(fileSystem: FileSystemPort, request: E2ERequest, task: E2ETask, { tree, hasGreen, before }: CompletionMoment): Promise<CoveredCompletion | undefined> {
  const { projectRoot, taskNumber, cases, settings, stored } = task;
  const needed = requiredTestFiles(cases, taskNumber, stored.deferred);
  if (needed.length === 0) return undefined;
  const files = await fileHashes(fileSystem, projectRoot, needed);
  const missing = needed.filter((file) => files[file] === undefined);
  if (missing.length > 0) throw new GovernanceError('E2ETestMissing', `A mapped test file of task ${taskNumber} does not exist. Write each file in details.missing, or ask the human to defer its cases.`, { missing });
  const command = requireCommand(settings);
  const result = checkCompletion({
    command, testFiles: taskTestFiles(cases, taskNumber), files, runs: stored.runs[taskNumber] ?? [], completion: { argv: completionArgv(request, task), before: before ?? files },
    mode: settings.mode, hasVerifyCommand: settings.verifyCommand !== undefined, tree: tree ? treeOf(tree) : 'unavailable', hasGreen,
  });
  if (result.uncovered.length > 0) {
    throw new GovernanceError('E2ERunMissing', `A mapped test file of task ${taskNumber} has no passing run for the current content. Record one with record-e2e and the regression command in the details.`, { files: result.uncovered, regressionCommand: [...command] });
  }
  return { ...result, files };
}

interface CompletionWrite { readonly order: number; readonly at: string; readonly observed: ObservedEvidence | undefined; readonly tree: TreeBinding | undefined }

/** Keeps the runs that covered a file, and adds the completion run for the files that only this run covers. */
export function storeCompletion(request: E2ERequest, task: E2ETask, { kept, completionFiles, files }: CoveredCompletion, { order, at, observed, tree }: CompletionWrite): TaskE2E {
  const run = (): CoveringRun => ({
    order, at, argv: [...completionArgv(request, task)], source: request.run ? 'engine' : 'caller', files: Object.fromEntries(completionFiles.map((file) => [file, files[file] as string])), tree: tree ? treeOf(tree) : 'unavailable',
    task_state: task.state, completion: true, ...(observed ? { output_sha256: observed.outputSha256, duration_ms: Math.round(observed.durationMs) } : {}),
  });
  return { ...task.stored, runs: { ...task.stored.runs, [task.taskNumber]: [...kept, ...(completionFiles.length > 0 ? [run()] : [])] } };
}

/** What status shows of the check: each deferred case, and the runs of each owner task. */
export interface TaskE2EStatus {
  readonly deferred: ReadonlyArray<{ readonly case: string; readonly task: string; readonly reason: string }>;
  readonly tasks: Readonly<Record<string, ReadonlyArray<{ readonly files: readonly string[]; readonly argv: readonly string[]; readonly source: CoveringRun['source']; readonly completion?: true }>>>;
}
export const taskE2EStatus = ({ runs, deferred }: TaskE2E): TaskE2EStatus => ({
  deferred: Object.entries(deferred).map(([id, { task, reason }]) => ({ case: id, task, reason })),
  tasks: Object.fromEntries(Object.entries(runs).map(([task, entries]) => [task, entries.map(({ files, argv, source, completion }) => ({ files: Object.keys(files), argv, source, ...(completion ? { completion } : {}) }))])),
});
