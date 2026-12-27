import * as fs from 'fs';
import { homedir as systemHomedir } from 'os';
import * as path from 'path';
import { parse as parseJsonc, type ParseError } from 'jsonc-parser';
import { atomicWriteFile } from '../utils/atomicWrite.js';
import {
  FilesystemLockCompromisedError,
  FilesystemLockTimeoutError,
  withFilesystemLock,
} from '../utils/withFilesystemLock.js';
import { CliUsageError } from './install-target.js';
import { GlobalSetupCLI, type GlobalSetupDependencies } from './setup-global.js';
import { sha256 } from './tool-support/mcp-registration.js';
import {
  cleanGitignoreBlock,
  GITIGNORE_START,
  PER_REPO_IGNORES,
  removeClaudePermission,
  removeCodexServer,
  removeJsoncServer,
  type CleanupEdit,
  type SurvivingIgnoreDirectories,
} from './tool-support/repo-cleanup-edits.js';
import { parseInstallManifest, type InstallManifest, type ManifestFile } from './utils/install-manifest.js';
import { validateDestinationPath } from './utils/preserving-writer.js';

export interface CleanRepoOptions {
  /** Repository to clean; defaults to the current directory. */
  project?: string;
  /** False plans the cleanup and changes nothing. */
  apply: boolean;
}

export interface CleanRepoReport {
  projectRoot: string;
  applied: boolean;
  deleted: string[];
  /** What a deleted config file held, by path. */
  deletedDetails: Record<string, string>;
  edited: Array<{ path: string; detail: string }>;
  preserved: Array<{ path: string; reason: string }>;
  alreadyAbsent: string[];
  prunedDirectories: string[];
  failed: Array<{ path: string; error: string }>;
}

interface PlannedAction {
  path: string;
  kind: 'delete' | 'edit' | 'unlink';
  /** File bytes, or the symlink target for `unlink`. The action stops when the current state differs. */
  expected: Buffer;
  next?: string;
  detail?: string;
}

interface CleanupPlan {
  actions: PlannedAction[];
  /** The readable manifest. It changes last, after the report shows which records are still unresolved. */
  manifest?: { bytes: Buffer; content: InstallManifest };
  /** Canonical user-level setup-global roots; candidate paths inside them are never touched. */
  personalRoots: readonly string[];
  report: CleanRepoReport;
  /** Deleted files and pruned directories, so that a dry run can predict emptied parents. */
  removed: Set<string>;
  /** Tracked files whose emptied parent directories may be pruned. */
  trackedPaths: string[];
}

type AssertHeld = () => Promise<void>;

const MANIFEST_PATH = '.sdd-mcp/install-manifest.json';
const STATE_DIRECTORY = '.sdd-mcp';
const LOCK_PATH = '.sdd-mcp/install.lock';
/** Long enough to evict the lock of a dead process, short enough to refuse quickly while an installer runs. */
const LOCK_TIMEOUT_MS = 500;
const BACKUPS_PATH = '.sdd-mcp/backups';
const CODEX_CONFIG = '.codex/config.toml';
const CLAUDE_SETTINGS = '.claude/settings.json';
const GITIGNORE = '.gitignore';
const ANTIGRAVITY_CONFIG = '.agents/mcp_config.json';
const JSONC_CONFIGS = ['.mcp.json', '.omp/mcp.json', ANTIGRAVITY_CONFIG] as const;
/** Files shared with the user: edited in place, never deleted as a whole through the manifest. */
const SURGICAL_PATHS: ReadonlySet<string> = new Set([...JSONC_CONFIGS, CODEX_CONFIG, CLAUDE_SETTINGS, GITIGNORE]);
const PROTECTED_SEGMENTS: ReadonlySet<string> = new Set(['.spec', '.git', STATE_DIRECTORY]);
/** Directories that clean-repo never cleans from the inside. */
const PROTECTED_PROJECT_SEGMENTS: ReadonlySet<string> = PROTECTED_SEGMENTS;
const CODEX_HOOKS_CONFIG = '.codex/hooks.json';
const CODEX_HOOK_RUNNER = '.codex/hooks/sdd-hook-runner.mjs';
const ROOT_GUIDANCE: ReadonlySet<string> = new Set(['CLAUDE.md', 'AGENTS.md', '.agents/AGENTS.md', '.omp/AGENTS.md']);
const SKILL_OUTPUT = /^(?:\.claude|\.agents|\.omp)\/skills\/[^/]+\/(?:SKILL\.md|REFERENCE\.md|references\/[^/]+\.md|agents\/openai\.yaml)$/;
const AGENT_OUTPUT = /^(?:(?:\.claude|\.agents|\.omp)\/agents\/[^/]+\.md|\.codex\/agents\/[^/]+\.toml)$/;
const RULE_OUTPUT = /^(?:\.claude\/rules|\.agents\/rules|\.omp\/rules|\.codex\/guidance\/rules)\/[^/]+\.md$/;
const CONTEXT_OUTPUT = /^(?:\.claude\/contexts|\.agents\/contexts|\.omp\/contexts|\.codex\/guidance\/contexts)\/[^/]+\.md$/;
const HOOK_OUTPUT = /^(?:\.codex\/hooks\.json|\.codex\/hooks\/sdd-hook-runner\.mjs|\.claude\/hooks\/(?:pre-tool-use|post-tool-use|session-start|session-end)\/[^/]+\.md)$/;
const LEGACY_LINKS: ReadonlyArray<{ link: string; component: 'skills' | 'rules'; defaults: readonly string[] }> = [
  { link: '.agent/workflows', component: 'skills', defaults: ['.claude/skills', '.agents/skills'] },
  { link: '.agent/rules', component: 'rules', defaults: ['.claude/rules', '.agents/rules', '.codex/guidance/rules'] },
];
const STATE_FILES: ReadonlySet<string> = new Set([MANIFEST_PATH, LOCK_PATH]);
const STATE_DIRECTORIES: ReadonlySet<string> = new Set([STATE_DIRECTORY, BACKUPS_PATH]);
/**
 * Component directories: the installer creates everything below them, so emptied descendants are prunable too.
 * They are also the allowlist for deletion: a manifest record outside them never makes a file deletable.
 */
const COMPONENT_DIRECTORIES = [
  ...['skills', 'rules', 'contexts', 'agents', 'hooks'].flatMap(name => [`.claude/${name}`, `.agents/${name}`]),
  '.codex/agents', '.codex/hooks', '.codex/guidance/rules', '.codex/guidance/contexts',
  ...['skills', 'rules', 'contexts', 'agents', 'extensions'].map(name => `.omp/${name}`),
];
const CONTAINER_DIRECTORIES = ['.claude', '.agents', '.codex/guidance', '.codex', '.omp', '.agent', BACKUPS_PATH];
/** `setup-global` state below any of these means that the directory holds user-level files. */
const USER_LEVEL_STATE = ['.', '.claude', '.codex', '.agents', '.gemini/config', '.omp', '.omp/agent'].flatMap(root =>
  ['global-runtime', 'global-skills', 'global-agents'].map(state => `${root}/.sdd-mcp/${state}`));

export class CleanRepoCLI {
  constructor(
    private readonly homedir: () => string = systemHomedir,
    private readonly hostDependencies: Partial<Omit<GlobalSetupDependencies, 'homedir'>> = {},
  ) {}

  parseArgs(args: string[]): CleanRepoOptions {
    const seen = new Set<string>();
    const options: CleanRepoOptions = { apply: false };
    for (let index = 0; index < args.length; index += 1) {
      const flag = args[index];
      if (flag !== '--dry-run' && flag !== '--apply' && flag !== '--project') {
        throw new CliUsageError(`Unknown clean-repo argument: ${flag}`);
      }
      if (seen.has(flag)) throw new CliUsageError(`${flag} may be specified only once`);
      seen.add(flag);
      if (flag === '--project') {
        const value = args[++index];
        if (!value || value.startsWith('--')) throw new CliUsageError('--project requires a value');
        options.project = value;
      }
    }
    if (seen.has('--dry-run') && seen.has('--apply')) throw new CliUsageError('Use either --dry-run or --apply, not both');
    options.apply = seen.has('--apply');
    return options;
  }

  async run(options: CleanRepoOptions): Promise<CleanRepoReport> {
    const { root, personalRoots } = await this.resolveProjectRoot(options.project);
    const plan: CleanupPlan = {
      actions: [],
      personalRoots,
      removed: new Set(),
      trackedPaths: [],
      report: {
        projectRoot: root, applied: options.apply,
        deleted: [], deletedDetails: {}, edited: [], preserved: [], alreadyAbsent: [], prunedDirectories: [], failed: [],
      },
    };
    if (options.apply) {
      const hadStateDir = await stateDirectoryExists(root);
      await withInstallLock(root, personalRoots, assertHeld => cleanRepository(root, plan, assertHeld));
      // The lock file lives inside .sdd-mcp, so clean up the directory only after releasing the lock.
      if (hadStateDir) await pruneDirectories(root, plan, [STATE_DIRECTORY], async () => undefined);
      else await fs.promises.rmdir(path.join(root, STATE_DIRECTORY)).catch(() => undefined);
    } else {
      await reportLock(root, plan);
      await cleanRepository(root, plan);
      await pruneDirectories(root, plan, [STATE_DIRECTORY]);
    }
    return plan.report;
  }

  private async resolveProjectRoot(project = '.'): Promise<{ root: string; personalRoots: string[] }> {
    const requested = path.resolve(project);
    let root: string;
    try {
      root = fs.realpathSync(requested);
      if (!fs.statSync(root).isDirectory()) throw new Error('not a directory');
    } catch (error) {
      throw new CliUsageError(`Cannot use project directory ${requested}: ${errorMessage(error)}`);
    }
    // Check both spellings: `.spec` itself can be a symlink to a directory with another name.
    if ([requested, root].some(location =>
      location.split(path.sep).some(segment => PROTECTED_PROJECT_SEGMENTS.has(segment.toLowerCase())))) {
      throw new CliUsageError(`${requested} is inside .spec, .git, or .sdd-mcp; use the repository root as --project`);
    }
    const home = path.resolve(this.homedir());
    const isHome = root === (fs.existsSync(home) ? fs.realpathSync(home) : home);
    const personalRoots = await new GlobalSetupCLI({ ...this.hostDependencies, homedir: this.homedir }).resolvePersonalRoots();
    if (isHome || personalRoots.some(personal => isWithin(personal, root))
      || USER_LEVEL_STATE.some(state => fs.existsSync(path.join(root, state)))) {
      throw new CliUsageError(`${root} holds user-level setup-global files; clean-repo cleans one repository only`);
    }
    return { root, personalRoots };
  }
}

/** Plan and execute one cleanup. Without `assertHeld`, this is a dry run and changes nothing. */
async function cleanRepository(root: string, plan: CleanupPlan, assertHeld?: AssertHeld): Promise<void> {
  const manifest = await planManifest(root, plan);
  await planTrackedFiles(root, manifest, plan);
  await planRuntimeConfigs(root, manifest, plan);
  await planLegacyLinks(root, manifest, plan);
  await executeActions(root, plan, plan.actions, assertHeld);
  await settleManifest(root, plan, assertHeld);
  await pruneDirectories(root, plan, managedDirectories(plan), assertHeld);
  // Decide which directory ignores to keep after deletions and pruning so surviving local files stay ignored.
  await cleanGitignore(root, plan, assertHeld);
}

async function cleanGitignore(root: string, plan: CleanupPlan, assertHeld?: AssertHeld): Promise<void> {
  let hasManagedBlock = false;
  try {
    const bytes = await readOptional(assertCleanablePath(root, GITIGNORE, plan.personalRoots));
    if (!bytes) return;
    hasManagedBlock = bytes.toString('utf8').includes(GITIGNORE_START);
  } catch {
    // Let planEdit report and preserve an unreadable or unsafe .gitignore.
    hasManagedBlock = false;
  }
  const surviving = hasManagedBlock
    ? await survivingIgnoreDirectories(root, plan, Boolean(assertHeld))
    : { root: new Set<string>(), nested: new Set<string>() };
  const beforeGitignore = plan.actions.length;
  await planEdit(root, plan, GITIGNORE, source => cleanGitignoreBlock(source, surviving));
  if (plan.actions.length > beforeGitignore) {
    await executeActions(root, plan, plan.actions.slice(beforeGitignore), assertHeld);
  }
}

/** Directories that still hold entries after cleanup (or cannot be inspected safely) must keep their ignore rules. */
async function survivingIgnoreDirectories(
  root: string,
  plan: CleanupPlan,
  holdingLock: boolean,
): Promise<SurvivingIgnoreDirectories> {
  const rootSurviving = await findSurvivingRootIgnores(root, plan, holdingLock);
  const needNested = new Set([...PER_REPO_IGNORES].filter(dir => !rootSurviving.has(dir)));
  const nestedSurviving = needNested.size > 0
    ? await findSurvivingNestedIgnores(root, plan, needNested)
    : new Set<string>();
  return { root: rootSurviving, nested: nestedSurviving };
}

async function findSurvivingRootIgnores(
  root: string,
  plan: CleanupPlan,
  holdingLock: boolean,
): Promise<Set<string>> {
  let rootEntries: fs.Dirent[];
  try {
    rootEntries = await fs.promises.readdir(root, { withFileTypes: true });
  } catch {
    return new Set(PER_REPO_IGNORES);
  }
  const surviving = new Set<string>();
  const lockName = path.posix.basename(LOCK_PATH);
  for (const entry of rootEntries) {
    const key = entry.name.toLowerCase();
    if (!PER_REPO_IGNORES.has(key) || plan.removed.has(entry.name)) continue;
    try {
      if (await rootIgnoreSurvives(root, plan, entry.name, key, holdingLock, lockName)) surviving.add(key);
    } catch {
      // Unreadable directories (e.g. EACCES) cannot be verified empty; preserve their ignore rules.
      surviving.add(key);
    }
  }
  return surviving;
}

async function rootIgnoreSurvives(
  root: string,
  plan: CleanupPlan,
  directory: string,
  key: string,
  holdingLock: boolean,
  lockName: string,
): Promise<boolean> {
  const stats = await fs.promises.lstat(path.join(root, directory)).catch(ignoreMissing);
  if (!stats) return false;
  if (!stats.isDirectory()) return true;
  const entries = await listDirectory(root, directory, plan.personalRoots);
  if (!entries) return true;
  return entries.some(name => !(holdingLock && key === STATE_DIRECTORY && name === lockName)
    && !plan.removed.has(`${directory}/${name}`));
}

interface ScanFrame {
  dir: string;
  relDir: string;
  isRoot: boolean;
}

async function findSurvivingNestedIgnores(root: string, plan: CleanupPlan, needNested: Set<string>): Promise<Set<string>> {
  const surviving = new Set<string>();
  const stack: ScanFrame[] = [{ dir: root, relDir: '', isRoot: true }];
  while (stack.length > 0 && needNested.size > 0) {
    const frame = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(frame.dir, { withFileTypes: true });
    } catch {
      for (const remaining of needNested) surviving.add(remaining);
      return surviving;
    }
    await scanNestedEntries(frame, entries, plan, needNested, surviving, stack);
  }
  return surviving;
}

async function scanNestedEntries(
  frame: ScanFrame,
  entries: readonly fs.Dirent[],
  plan: CleanupPlan,
  needNested: Set<string>,
  surviving: Set<string>,
  stack: ScanFrame[],
): Promise<void> {
  for (const entry of entries) {
    if (needNested.size === 0) return;
    await inspectNestedEntry(frame, entry, plan, needNested, surviving, stack);
  }
}

async function inspectNestedEntry(
  frame: ScanFrame,
  entry: fs.Dirent,
  plan: CleanupPlan,
  needNested: Set<string>,
  surviving: Set<string>,
  stack: ScanFrame[],
): Promise<void> {
  const nameLower = entry.name.toLowerCase();
  const relPath = frame.relDir ? `${frame.relDir}/${entry.name}` : entry.name;
  if (nameLower === '.git' || nameLower === '.spec' || plan.removed.has(relPath)) return;
  const fullPath = path.join(frame.dir, entry.name);
  if (!frame.isRoot && needNested.has(nameLower) && await nestedEntrySurvives(fullPath, entry, relPath, plan.removed)) {
    surviving.add(nameLower);
    needNested.delete(nameLower);
  }
  // Keep walking surviving root and matched directories so nested local files inside them stay protected.
  if (needNested.size > 0 && !entry.isSymbolicLink() && entry.isDirectory()) {
    stack.push({ dir: fullPath, relDir: relPath, isRoot: false });
  }
}

async function nestedEntrySurvives(
  fullPath: string,
  entry: fs.Dirent,
  relPath: string,
  removed: ReadonlySet<string>,
): Promise<boolean> {
  if (entry.isSymbolicLink() || !entry.isDirectory()) return true;
  try {
    return (await fs.promises.readdir(fullPath)).some(name => !removed.has(`${relPath}/${name}`));
  } catch {
    return true;
  }
}

/** Always hold the installer's own lock during `--apply`, even when `.sdd-mcp` does not exist yet. */
async function withInstallLock(
  root: string,
  personalRoots: readonly string[],
  action: (assertHeld: AssertHeld) => Promise<void>,
): Promise<void> {
  try {
    const lockFile = assertStateFilePath(root, LOCK_PATH, personalRoots);
    await withFilesystemLock(lockFile, lease => action(lease.assertHeld), { timeoutMs: LOCK_TIMEOUT_MS });
  } catch (error) {
    if (!(error instanceof FilesystemLockTimeoutError)) throw error;
    throw new Error(`${LOCK_PATH} is held by another sdd-mcp process, so nothing was changed. `
      + 'Try again when that process ends. If no such process runs, delete the lock file yourself.');
  }
}

/** A dry run never takes the lock, so tell the user when `--apply` may have to wait for one. */
async function reportLock(root: string, plan: CleanupPlan): Promise<void> {
  try {
    if ((await listDirectory(root, STATE_DIRECTORY, plan.personalRoots))?.includes(path.posix.basename(LOCK_PATH))) {
      preserve(plan, LOCK_PATH, 'installer lock; --apply refuses to run while another process holds it');
    }
  } catch (error) {
    preserve(plan, STATE_DIRECTORY, `unreadable installer state (${errorMessage(error)})`);
  }
}

function hasProtectedSegment(relative: string): boolean {
  return relative.split('/').some(segment => PROTECTED_SEGMENTS.has(segment.toLowerCase()));
}

function assertNotInPersonalRoot(destination: string, personalRoots: readonly string[]): void {
  if (personalRoots.some(personal => isWithin(personal, destination))) {
    throw new Error('inside a user-level setup-global root');
  }
}

/**
 * The only gate to a candidate path. It rejects `.spec/`, `.git/`, `.sdd-mcp/` at every depth,
 * paths outside the project, paths inside personal setup-global roots, and symlinks.
 */
export function assertCleanablePath(root: string, relative: string, personalRoots: readonly string[] = []): string {
  const normalized = toRelative(root, path.resolve(root, relative));
  if (normalized === '') throw new Error('Unsafe path: the project root');
  if (normalized === '..' || normalized.startsWith('../') || path.isAbsolute(normalized)) {
    throw new Error(`Unsafe destination outside project root: ${relative}`);
  }
  if (hasProtectedSegment(normalized)) throw new Error(`Protected path: ${relative}`);
  const destination = path.join(root, normalized);
  validateDestinationPath(root, destination);
  assertNotInPersonalRoot(destination, personalRoots);
  return destination;
}

function assertStateFilePath(root: string, relative: string, personalRoots: readonly string[]): string {
  if (!STATE_FILES.has(relative)) throw new Error(`Protected path: ${relative}`);
  const destination = path.join(root, relative);
  validateDestinationPath(root, destination);
  assertNotInPersonalRoot(destination, personalRoots);
  return destination;
}

function assertStateDirectoryPath(root: string, relative: string, personalRoots: readonly string[]): string {
  if (!STATE_DIRECTORIES.has(relative)) throw new Error(`Protected path: ${relative}`);
  const destination = path.join(root, relative);
  validateDestinationPath(root, destination);
  assertNotInPersonalRoot(destination, personalRoots);
  return destination;
}

/** Uses lstat only so an unreadable `.sdd-mcp` directory never aborts `--apply` before the report runs. */
async function stateDirectoryExists(root: string): Promise<boolean> {
  try {
    return Boolean(await fs.promises.lstat(path.join(root, STATE_DIRECTORY)).catch(ignoreMissing));
  } catch {
    return true;
  }
}

/** Returns undefined when no manifest exists or when it cannot be trusted. A broken manifest stays on disk. */
async function planManifest(root: string, plan: CleanupPlan): Promise<InstallManifest | undefined> {
  try {
    if ((await listDirectory(root, BACKUPS_PATH, plan.personalRoots))?.length) {
      preserve(plan, BACKUPS_PATH, 'installer backups; delete them when you no longer need them');
    }
  } catch (error) {
    preserve(plan, BACKUPS_PATH, `unreadable installer backups (${errorMessage(error)})`);
  }
  if (!plan.report.preserved.some(entry => entry.path === STATE_DIRECTORY)) {
    try {
      await listDirectory(root, STATE_DIRECTORY, plan.personalRoots);
    } catch (error) {
      preserve(plan, STATE_DIRECTORY, `unreadable installer state (${errorMessage(error)})`);
    }
  }
  try {
    const bytes = await readOptional(assertStateFilePath(root, MANIFEST_PATH, plan.personalRoots));
    if (bytes) {
      const content = parseInstallManifest(bytes, relative => {
        const resolved = toRelative(root, path.resolve(root, relative));
        if (resolved !== relative || resolved === '..' || resolved.startsWith('../') || path.isAbsolute(resolved)) {
          throw new Error('Invalid install manifest path');
        }
      });
      plan.manifest = { bytes, content };
    }
  } catch (error) {
    // Syntax errors can quote file content, so report only the kind of failure.
    const reason = error instanceof SyntaxError ? 'malformed JSON' : errorMessage(error);
    preserve(plan, MANIFEST_PATH, `unusable installer state (${reason}); its tracked files were not evaluated`);
  }
  return plan.manifest?.content;
}

/** True only for paths that a per-repository install wrote for that component. The manifest cannot widen this list. */
function isInstallerOutput(relative: string, component: ManifestFile['component']): boolean {
  if (hasProtectedSegment(relative)) return false;
  switch (component) {
    case 'root': return ROOT_GUIDANCE.has(relative);
    case 'skills': return relative === '.omp/extensions/sdd-skill-routing.js' || SKILL_OUTPUT.test(relative);
    case 'agents': return AGENT_OUTPUT.test(relative);
    case 'rules': return RULE_OUTPUT.test(relative);
    case 'contexts': return CONTEXT_OUTPUT.test(relative);
    case 'hooks': return HOOK_OUTPUT.test(relative);
    default: return false;
  }
}

function isProtectedPath(relative: string): boolean {
  return hasProtectedSegment(relative);
}

/** Report a recorded path that is never cleaned. A record of an absent path is resolved, so it does not keep the manifest. */
async function preserveRecorded(root: string, plan: CleanupPlan, relative: string, reason: string): Promise<void> {
  if (await fs.promises.lstat(path.join(root, relative)).catch(ignoreMissing)) preserve(plan, relative, reason);
  else plan.report.alreadyAbsent.push(relative);
}

interface TrackedFile {
  hashes: Set<string>;
  /** False when any record of the path is not something that an install wrote. */
  recognized: boolean;
}

function collectTrackedFiles(manifest: InstallManifest | undefined): Array<[string, TrackedFile]> {
  const tracked = new Map<string, TrackedFile>();
  for (const [relative, record] of Object.values(manifest?.targets ?? {}).flatMap(target => Object.entries(target.files))) {
    // An install records its steering documents, but they belong to the user and always stay.
    if (record.component === 'steering' && relative.split('/')[0].toLowerCase() === '.spec') continue;
    // The runtime and .gitignore plans edit these files in place and report them.
    if (SURGICAL_PATHS.has(relative)) continue;
    const file = tracked.get(relative) ?? { hashes: new Set<string>(), recognized: true };
    file.hashes.add(record.sha256);
    file.recognized &&= isInstallerOutput(relative, record.component);
    tracked.set(relative, file);
  }
  return [...tracked].sort(([left], [right]) => left.localeCompare(right));
}

async function planTrackedFiles(root: string, manifest: InstallManifest | undefined, plan: CleanupPlan): Promise<void> {
  for (const [relative, { hashes, recognized }] of collectTrackedFiles(manifest)) {
    if (!recognized) {
      await preserveRecorded(root, plan, relative, isProtectedPath(relative)
        ? 'protected path; the manifest cannot make it deletable'
        : 'not a recognized sdd-mcp install path; the manifest cannot make it deletable');
      continue;
    }
    try {
      const bytes = await readOptional(assertCleanablePath(root, relative, plan.personalRoots));
      if (bytes && !hashes.has(sha256(bytes))) {
        preserve(plan, relative, 'user-modified');
        continue;
      }
      plan.trackedPaths.push(relative);
      if (bytes) plan.actions.push({ path: relative, kind: 'delete', expected: bytes });
      else plan.report.alreadyAbsent.push(relative);
    } catch (error) {
      preserve(plan, relative, errorMessage(error));
    }
  }
  preserveReferencedCodexHookRunner(root, plan);
}

/** Never delete the Codex hook runner when a retained `.codex/hooks.json` still exists and may invoke it. */
function preserveReferencedCodexHookRunner(root: string, plan: CleanupPlan): void {
  const runnerIndex = plan.actions.findIndex(action => action.path === CODEX_HOOK_RUNNER && action.kind === 'delete');
  if (runnerIndex < 0) return;
  if (plan.actions.some(action => action.path === CODEX_HOOKS_CONFIG && action.kind === 'delete')) return;
  if (!codexHooksReferencesRunner(root, plan.personalRoots)) return;
  plan.actions.splice(runnerIndex, 1);
  plan.trackedPaths = plan.trackedPaths.filter(entry => entry !== CODEX_HOOK_RUNNER);
  preserve(plan, CODEX_HOOK_RUNNER, `referenced by retained ${CODEX_HOOKS_CONFIG}`);
}

/**
 * Inspects `.codex/hooks.json` synchronously for references to the runner script.
 * Returns true on decoded or raw matches, and conservatively returns true when inspection is inconclusive.
 */
function codexHooksReferencesRunner(root: string, personalRoots: readonly string[]): boolean {
  const needle = path.posix.basename(CODEX_HOOK_RUNNER);
  try {
    const bytes = readOptionalSync(assertCleanablePath(root, CODEX_HOOKS_CONFIG, personalRoots));
    if (!bytes) return false;
    const text = bytes.toString('utf8');
    if (!Buffer.from(text).equals(bytes)) return true;
    if (text.includes(needle)) return true;
    const errors: ParseError[] = [];
    const parsed: unknown = parseJsonc(text, errors, { allowTrailingComma: true });
    if (errors.length > 0) return true;
    return valueReferencesText(parsed, needle);
  } catch {
    return true;
  }
}

function valueReferencesText(value: unknown, needle: string): boolean {
  if (typeof value === 'string') return value.includes(needle);
  if (Array.isArray(value)) return value.some(entry => valueReferencesText(entry, needle));
  if (value && typeof value === 'object') {
    return Object.entries(value).some(([key, entry]) =>
      key.includes(needle) || valueReferencesText(entry, needle));
  }
  return false;
}

async function planRuntimeConfigs(root: string, manifest: InstallManifest | undefined, plan: CleanupPlan): Promise<void> {
  const registrations = Object.values(manifest?.targets ?? {}).flatMap(target => target.registrations);
  const recordsFor = (config: string) => registrations.filter(record => record.path === config);
  for (const { path: config, permissionPath } of registrations) {
    if (config !== CODEX_CONFIG && !JSONC_CONFIGS.some(known => known === config)) {
      await preserveRecorded(root, plan, config, 'not a recognized sdd-mcp runtime config');
    }
    if (permissionPath !== undefined && permissionPath !== CLAUDE_SETTINGS) {
      await preserveRecorded(root, plan, permissionPath, 'not a recognized sdd-mcp permission config');
    }
  }
  for (const config of JSONC_CONFIGS) {
    const hashes = recordsFor(config).map(record => record.entrySemanticSha256);
    await planEdit(root, plan, config, source => removeJsoncServer(source, hashes, config === ANTIGRAVITY_CONFIG));
  }
  await planEdit(root, plan, CODEX_CONFIG, source => removeCodexServer(source, recordsFor(CODEX_CONFIG)));
  await planEdit(root, plan, CLAUDE_SETTINGS, removeClaudePermission);
}

async function planEdit(
  root: string,
  plan: CleanupPlan,
  relative: string,
  clean: (source: string) => CleanupEdit,
): Promise<void> {
  try {
    const expected = await readOptional(assertCleanablePath(root, relative, plan.personalRoots));
    if (!expected) return;
    const source = expected.toString('utf8');
    if (!Buffer.from(source).equals(expected)) throw new Error('not valid UTF-8');
    const result = clean(source);
    if (result.kind === 'preserve') preserve(plan, relative, result.reason);
    else if (result.kind !== 'unchanged') plan.actions.push({ path: relative, expected, ...result });
  } catch (error) {
    preserve(plan, relative, errorMessage(error));
  }
}

/** Older releases linked `.agent/{workflows,rules}` to the matching installed component directories. */
async function planLegacyLinks(root: string, manifest: InstallManifest | undefined, plan: CleanupPlan): Promise<void> {
  for (const { link, component, defaults } of LEGACY_LINKS) {
    const managed = new Set([...defaults, ...trackedComponentDirectories(manifest, component)]);
    try {
      const location = path.join(assertCleanablePath(root, path.posix.dirname(link), plan.personalRoots), path.posix.basename(link));
      const target = await readLinkOptional(location);
      if (target === undefined) continue;
      const directory = legacyLinkTarget(root, location, target);
      if (managed.has(directory)) {
        // A symlink among the target's ancestors leads somewhere else than its spelling says.
        assertCleanablePath(root, directory, plan.personalRoots);
        plan.actions.push({ path: link, kind: 'unlink', expected: Buffer.from(target) });
      } else preserve(plan, link, 'symlink to a directory that sdd-mcp does not manage');
    } catch (error) {
      preserve(plan, link, errorMessage(error));
    }
  }
}

/** The project path that a link names. Rejects spellings such as `x/../y`, which differ from it when `x` is a symlink. */
function legacyLinkTarget(root: string, location: string, target: string): string {
  if (path.normalize(target) !== target) throw new Error('ambiguous symlink target');
  return toRelative(root, path.resolve(path.dirname(location), target));
}

/** Custom-path installs recorded `<skills>/<name>/SKILL.md` for skills and `<rules>/<name>.md` for rules. */
function trackedComponentDirectories(manifest: InstallManifest | undefined, component: 'skills' | 'rules'): string[] {
  return Object.values(manifest?.targets ?? {}).flatMap(target =>
    Object.entries(target.files).flatMap(([relative, record]) => {
      if (record.component !== component || hasProtectedSegment(relative)) return [];
      const segments = relative.split('/');
      if (component === 'rules' && segments.length >= 2 && segments[segments.length - 1].endsWith('.md')) {
        return [path.posix.dirname(relative)];
      }
      if (component === 'skills' && segments.length >= 3 && segments[segments.length - 1] === 'SKILL.md') {
        return [path.posix.dirname(path.posix.dirname(relative))];
      }
      return [];
    }));
}

async function executeActions(
  root: string,
  plan: CleanupPlan,
  actions: readonly PlannedAction[],
  assertHeld?: AssertHeld,
): Promise<void> {
  const { report } = plan;
  // Act on .codex/hooks.json before deleting its runner so any retained config keeps the script intact.
  const ordered = actions.some(action => action.path === CODEX_HOOKS_CONFIG)
    && actions.some(action => action.path === CODEX_HOOK_RUNNER && action.kind === 'delete')
    ? [...actions].sort((left, right) =>
      Number(left.path === CODEX_HOOK_RUNNER) - Number(right.path === CODEX_HOOK_RUNNER))
    : actions;
  for (const action of ordered) {
    try {
      const outcome = assertHeld ? await applyAction(root, action, assertHeld, plan.personalRoots) : 'applied';
      if (outcome === 'referenced') {
        plan.trackedPaths = plan.trackedPaths.filter(entry => entry !== CODEX_HOOK_RUNNER);
        preserve(plan, CODEX_HOOK_RUNNER, `referenced by retained ${CODEX_HOOKS_CONFIG}`);
        continue;
      }
      if (outcome === 'changed') {
        preserve(plan, action.path, 'changed during cleanup');
        continue;
      }
      if (action.kind === 'edit') report.edited.push({ path: action.path, detail: action.detail ?? '' });
      else {
        report.deleted.push(action.path);
        if (action.detail) report.deletedDetails[action.path] = action.detail;
        plan.removed.add(action.path);
      }
    } catch (error) {
      recordFailure(plan, action.path, error);
    }
  }
}

/**
 * Delete the manifest only when nothing that it records is left to resolve. Otherwise keep those records:
 * without their hashes, a second run could not tell a user's change from the installed content.
 */
async function settleManifest(root: string, plan: CleanupPlan, assertHeld?: AssertHeld): Promise<void> {
  if (!plan.manifest) return;
  const { bytes: expected, content } = plan.manifest;
  if (plan.report.failed.length > 0) {
    preserve(plan, MANIFEST_PATH, 'kept so that a rerun can finish the cleanup');
    return;
  }
  const remaining = retainUnresolved(content, new Set(plan.report.preserved.map(entry => entry.path)));
  if (!remaining) {
    await executeActions(root, plan, [{ path: MANIFEST_PATH, kind: 'delete', expected }], assertHeld);
  } else if (JSON.stringify(remaining) === JSON.stringify(content)) {
    preserve(plan, MANIFEST_PATH, 'kept: it proves which preserved files you changed');
  } else {
    await executeActions(root, plan, [{
      path: MANIFEST_PATH, kind: 'edit', expected,
      next: `${JSON.stringify(remaining, null, 2)}\n`,
      detail: 'kept only the ownership records of the preserved files',
    }], assertHeld);
  }
}

function retainUnresolved(manifest: InstallManifest, unresolved: ReadonlySet<string>): InstallManifest | undefined {
  const keep = <T>(records: Record<string, T>): Record<string, T> =>
    Object.fromEntries(Object.entries(records).filter(([relative]) => unresolved.has(relative)));
  const targets = Object.fromEntries(Object.entries(manifest.targets).flatMap(([name, target]) => {
    const files = keep(target.files);
    const registrations = target.registrations.filter(record =>
      unresolved.has(record.path) || (record.permissionPath !== undefined && unresolved.has(record.permissionPath)));
    return Object.keys(files).length + registrations.length > 0 ? [[name, { ...target, files, registrations }]] : [];
  })) as InstallManifest['targets'];
  const shared = keep(manifest.shared);
  return Object.keys(targets).length + Object.keys(shared).length > 0 ? { ...manifest, targets, shared } : undefined;
}

/** Recheck the path, its current state, and the lock, then change it. */
async function applyAction(
  root: string,
  action: PlannedAction,
  assertHeld: AssertHeld,
  personalRoots: readonly string[],
): Promise<'applied' | 'changed' | 'referenced'> {
  if (action.kind === 'unlink') {
    const location = path.join(assertCleanablePath(root, path.posix.dirname(action.path), personalRoots), path.posix.basename(action.path));
    const target = await readLinkOptional(location);
    if (target === undefined || target !== action.expected.toString()) return 'changed';
    assertCleanablePath(root, legacyLinkTarget(root, location, target), personalRoots);
    await assertHeld();
    await fs.promises.unlink(location);
    return 'applied';
  }
  const location = action.path === MANIFEST_PATH
    ? assertStateFilePath(root, action.path, personalRoots)
    : assertCleanablePath(root, action.path, personalRoots);
  if (!(await readOptional(location))?.equals(action.expected)) return 'changed';
  await assertHeld();
  if (action.path === CODEX_HOOK_RUNNER && action.kind === 'delete') {
    const runnerLocation = assertCleanablePath(root, action.path, personalRoots);
    if (codexHooksReferencesRunner(root, personalRoots)) return 'referenced';
    if (!readOptionalSync(runnerLocation)?.equals(action.expected)) return 'changed';
    fs.unlinkSync(runnerLocation);
    return 'applied';
  }
  if (action.kind === 'edit') await atomicWriteFile(location, action.next ?? '');
  else await fs.promises.unlink(location);
  return 'applied';
}

/** Managed directories, plus the emptied parents of tracked files, deepest first. */
function managedDirectories(plan: CleanupPlan): string[] {
  const candidates = new Set([...COMPONENT_DIRECTORIES, ...CONTAINER_DIRECTORIES]);
  for (const tracked of plan.trackedPaths) {
    if (!COMPONENT_DIRECTORIES.some(directory => tracked.startsWith(`${directory}/`))) continue;
    for (let parent = path.posix.dirname(tracked); !candidates.has(parent); parent = path.posix.dirname(parent)) {
      candidates.add(parent);
    }
  }
  const depth = (directory: string): number => directory.split('/').length;
  return [...candidates].sort((left, right) => depth(right) - depth(left) || left.localeCompare(right));
}

async function pruneDirectories(
  root: string,
  plan: CleanupPlan,
  directories: readonly string[],
  assertHeld?: AssertHeld,
): Promise<void> {
  for (const directory of directories) {
    // Already-preserved entries (including unreadable backups or state) must not be re-probed as prune failures.
    if (plan.report.preserved.some(({ path: kept }) => kept === directory || kept.startsWith(`${directory}/`))) continue;
    try {
      const entries = await listDirectory(root, directory, plan.personalRoots);
      if (!entries || entries.some(name => !plan.removed.has(`${directory}/${name}`))) continue;
      if (assertHeld) {
        await assertHeld();
        await fs.promises.rmdir(path.join(root, directory));
      }
      plan.removed.add(directory);
      plan.report.prunedDirectories.push(directory);
    } catch (error) {
      // Another process, for example an installer that takes the lock, can add a file at any time.
      if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') recordFailure(plan, directory, error);
    }
  }
}

/** Continue after a failure of one path, but never after the loss of the lock. */
function recordFailure(plan: CleanupPlan, relative: string, error: unknown): void {
  if (error instanceof FilesystemLockCompromisedError) throw error;
  plan.report.failed.push({ path: relative, error: errorMessage(error) });
}

/** Returns undefined for anything other than a real directory, including one behind a symlink or personal root. */
async function listDirectory(
  root: string,
  relative: string,
  personalRoots: readonly string[] = [],
): Promise<string[] | undefined> {
  let location: string;
  try {
    location = STATE_DIRECTORIES.has(relative)
      ? assertStateDirectoryPath(root, relative, personalRoots)
      : assertCleanablePath(root, relative, personalRoots);
    if (personalRoots.some(personal => isWithin(location, personal))) return undefined;
  } catch {
    return undefined;
  }
  const stats = await fs.promises.lstat(location).catch(ignoreMissing);
  return stats?.isDirectory() ? fs.promises.readdir(location) : undefined;
}

async function readOptional(location: string): Promise<Buffer | undefined> {
  const stats = await fs.promises.lstat(location).catch(ignoreMissing);
  if (!stats) return undefined;
  if (!stats.isFile()) throw new Error('not a regular file');
  return fs.promises.readFile(location);
}

function readOptionalSync(location: string): Buffer | undefined {
  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(location);
  } catch (error) {
    return ignoreMissing(error);
  }
  if (!stats.isFile()) throw new Error('not a regular file');
  return fs.readFileSync(location);
}

/** Returns undefined unless the path itself is a symlink. */
async function readLinkOptional(location: string): Promise<string | undefined> {
  const stats = await fs.promises.lstat(location).catch(ignoreMissing);
  return stats?.isSymbolicLink() ? fs.promises.readlink(location) : undefined;
}

function ignoreMissing(error: unknown): undefined {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
  throw error;
}

function preserve(plan: CleanupPlan, relative: string, reason: string): void {
  plan.report.preserved.push({ path: relative, reason });
}

/** Both paths must be canonical. */
function isWithin(directory: string, location: string): boolean {
  const relative = path.relative(directory, location);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function toRelative(root: string, location: string): string {
  return path.relative(root, location).split(path.sep).join('/');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function renderCleanRepoReport(report: CleanRepoReport): string {
  const { applied } = report;
  const lines = [`clean-repo ${applied ? 'applied' : 'dry run (no files changed)'}: ${report.projectRoot}`];
  const group = (title: string, entries: string[]): void => {
    if (entries.length > 0) lines.push('', `${title} (${entries.length})`, ...entries.map(entry => `  ${entry}`));
  };
  const modified = report.preserved.filter(({ reason }) => reason === 'user-modified');
  const conflicts = report.preserved.filter(({ reason }) => reason !== 'user-modified');
  group(applied ? 'Deleted' : 'Would delete', report.deleted.map(entry =>
    report.deletedDetails[entry] ? `${entry}: ${report.deletedDetails[entry]}` : entry));
  group(applied ? 'Edited' : 'Would edit', report.edited.map(entry => `${entry.path}: ${entry.detail}`));
  group('Preserved (user-modified)', modified.map(entry => entry.path));
  group('Preserved (needs your review)', conflicts.map(entry => `${entry.path}: ${entry.reason}`));
  group('Already absent', report.alreadyAbsent);
  group(applied ? 'Pruned empty directories' : 'Would prune empty directories', report.prunedDirectories);
  group('Failed', report.failed.map(entry => `${entry.path}: ${entry.error}`));
  lines.push('', 'Untouched (.spec/): specs, steering, sdd-config.json, corrections.md, reviews', '', ...nextSteps(report));
  return lines.join('\n');
}

function nextSteps(report: CleanRepoReport): string[] {
  const changes = report.deleted.length + report.edited.length + report.prunedDirectories.length;
  const steps: string[] = [];
  if (report.failed.length > 0) steps.push('Fix the failures above, then run clean-repo --apply again.');
  if (changes === 0 && report.failed.length === 0) steps.push('Nothing to clean.');
  else if (!report.applied) steps.push('Next: run `npx sdd-mcp-server clean-repo --apply` with the same --project value to make these changes.');
  if (report.preserved.length > 0) steps.push('Review the preserved paths. Delete the ones that you no longer need.');
  if (report.applied) steps.push('Next: run `npx sdd-mcp-server setup-global` if you have not done so, then reload the host.');
  return steps;
}

export async function mainCleanRepo(args: string[]): Promise<void> {
  try {
    const cli = new CleanRepoCLI();
    const report = await cli.run(cli.parseArgs(args));
    console.log(renderCleanRepoReport(report));
    process.exitCode = report.failed.length > 0 ? 1 : 0;
  } catch (error) {
    console.error(`clean-repo failed: ${errorMessage(error)}`);
    process.exitCode = 1;
  }
}
