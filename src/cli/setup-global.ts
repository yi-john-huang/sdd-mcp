import * as fs from 'fs';
import { execFile } from 'child_process';
import { homedir as systemHomedir } from 'os';
import * as path from 'path';
import {
  CliUsageError,
  getTargetPolicy,
  INSTALL_TARGETS,
  isInstallTarget,
  ROLE_MODEL_ROUTES,
  type InstallConflict,
  type TargetInstallReport,
  type InstallTarget,
} from './install-target.js';
import {
  loadModelConfig,
  type LoadedModelConfig,
  type ModelRoutes,
  type OrchestratorConfig,
} from './model-role-config.js';
import { PreservingWriter, validateChildName, validateDestinationPath } from './utils/preserving-writer.js';
import { resolvePackageComponentPath } from './utils/find-package-root.js';
import { AgentManager } from '../agents/AgentManager.js';
import { SkillManager, type SkillDescriptor } from '../skills/SkillManager.js';
import { TargetInstallSession } from './tool-support/target-installer.js';
import { renderOmpSkillRouting } from './tool-support/omp-skill-routing.js';
import {
  parseSourceAgent,
  renderAntigravityAgent,
  renderClaudeCodeAgent,
  renderCodexAgent,
  renderOmpAgent,
  type SourceAgent,
} from './tool-support/target-agent-renderer.js';
import { RuntimeRegistrationConflictError, type RuntimeConflictReason } from './tool-support/mcp-registration.js';

export interface GlobalSetupOptions {
  target?: InstallTarget;
  /** YAML role override file; `~` expands to home and a relative path resolves from cwd. */
  modelRolesPath?: string;
  /** Validate model-roles configuration without writing any host files or spawning subprocesses. */
  checkModelRoles?: boolean;
}

export interface GlobalSetupDependencies {
  env: NodeJS.ProcessEnv;
  homedir(): string;
  runOmpConfigPath(): Promise<string>;
  onWarning?(warning: string): void;
}

export interface ModelRolesCheckResult {
  valid: true;
  source: string;
  orchestrator: string;
  configuredRoles: string[];
  consensusEnabled: boolean;
  consensusPhases: string[];
  consensusReviewers: string[];
  warnings: readonly string[];
}

export interface GlobalTargetLocations {
  target: InstallTarget;
  runtimeRoot: string;
  runtimeConfig: string;
  runtimeStateDirectory: string;
  skillsRoot: string;
  skillsDirectory: string;
  skillsStateDirectory: string;
  /** OMP only: the extension that switches the parent model for each invoked Skill. */
  skillRoutingExtension?: string;
  agentsRoot: string;
  agentsDirectory: string;
  agentsStateDirectory: string;
  fallbackNotice?: string;
}

export interface RuntimeInstallConflict {
  component: 'runtime';
  name: 'sdd-mcp';
  path: string;
  reason: RuntimeConflictReason;
}

export interface GlobalTargetReport extends Omit<TargetInstallReport, 'conflicts'> {
  conflicts: Array<InstallConflict | RuntimeInstallConflict>;
}

interface PackagedAssets {
  skills: SkillDescriptor[];
  agents: SourceAgent[];
  modelRoutes: ModelRoutes;
  orchestratorConfig: OrchestratorConfig;
}

type SetupComponent = 'runtime' | 'skills' | 'agents';

const CONTROL_CHARACTER = /\p{Cc}/u;
const RUNTIME_STATE_DIRECTORY = path.join('.sdd-mcp', 'global-runtime');
const SKILLS_STATE_DIRECTORY = path.join('.sdd-mcp', 'global-skills');
const AGENTS_STATE_DIRECTORY = path.join('.sdd-mcp', 'global-agents');

export class GlobalSetupCLI {
  private readonly dependencies: GlobalSetupDependencies;

  constructor(dependencies: Partial<GlobalSetupDependencies> = {}) {
    this.dependencies = {
      env: process.env,
      homedir: systemHomedir,
      runOmpConfigPath: runDefaultOmpConfigPath,
      ...dependencies,
    };
  }

  parseArgs(args: string[]): GlobalSetupOptions {
    const values = new Map<string, string>();
    let checkModelRoles = false;
    for (let index = 0; index < args.length; index += 1) {
      const flag = args[index];
      if (flag === '--check-model-roles') {
        if (checkModelRoles) throw new CliUsageError('--check-model-roles may be specified only once');
        checkModelRoles = true;
        continue;
      }
      if (flag !== '--target' && flag !== '--model-roles') {
        throw new CliUsageError(`Unknown setup-global argument: ${flag}`);
      }
      const value = args[index + 1];
      if (!value || value.startsWith('--')) throw new CliUsageError(`${flag} requires a value`);
      if (values.has(flag)) throw new CliUsageError(`${flag} may be specified only once`);
      values.set(flag, value);
      index += 1;
    }

    const options: GlobalSetupOptions = {};
    const target = values.get('--target');
    if (target !== undefined) {
      if (!isInstallTarget(target)) {
        throw new CliUsageError(
          `Unsupported target "${target}". Choose claude-code, codex, omp, or antigravity.`,
        );
      }
      options.target = target;
    }
    const modelRolesPath = values.get('--model-roles');
    if (modelRolesPath !== undefined) options.modelRolesPath = modelRolesPath;
    if (checkModelRoles) options.checkModelRoles = true;
    return options;
  }

  resolveModelConfig(modelRolesPath: string | undefined): { source: string; config: LoadedModelConfig } {
    const configuredHome = this.dependencies.homedir();
    const home = resolveRootPath(configuredHome, configuredHome, 'home directory');
    if (modelRolesPath !== undefined) {
      const resolved = path.resolve(expandHome(modelRolesPath, home));
      return { source: resolved, config: loadModelConfig(resolved) };
    }
    const defaultFile = path.join(home, '.config', 'sdd-mcp', 'model-roles.yaml');
    // lstat, not exists: a dangling symlink is a broken configuration, not an absent one.
    if (fs.lstatSync(defaultFile, { throwIfNoEntry: false })) {
      return { source: defaultFile, config: loadModelConfig(defaultFile) };
    }
    return {
      source: 'defaults',
      config: { routes: ROLE_MODEL_ROUTES, orchestratorConfig: { orchestrator: 'auto' }, warnings: [] },
    };
  }

  checkModelRoles(options: GlobalSetupOptions): ModelRolesCheckResult {
    const { source, config } = this.resolveModelConfig(options.modelRolesPath);
    const configuredRoles = Object.entries(config.routes)
      .filter(([, route]) => route.t3Code !== undefined || route.orca !== undefined)
      .map(([role]) => role);
    const consensus = config.orchestratorConfig.approvalConsensus;
    const consensusReviewers = consensus
      ? [...new Set([...(consensus.t3Code ?? []), ...(consensus.orca ?? [])].map(reviewer => reviewer.name))]
      : [];
    return {
      valid: true,
      source,
      orchestrator: config.orchestratorConfig.orchestrator,
      configuredRoles,
      consensusEnabled: Boolean(consensus?.enabled),
      consensusPhases: consensus ? [...consensus.phases] : [],
      consensusReviewers,
      warnings: config.warnings,
    };
  }

  async run(options: GlobalSetupOptions): Promise<GlobalTargetReport[]> {
    if (options.checkModelRoles) {
      throw new CliUsageError('--check-model-roles cannot be passed to run(); call checkModelRoles() instead.');
    }
    // Resolve routes and packaged assets first so bad input fails before any host is touched.
    const { config } = this.resolveModelConfig(options.modelRolesPath);
    for (const warning of config.warnings) this.dependencies.onWarning?.(warning);
    const assets: PackagedAssets = {
      modelRoutes: config.routes,
      orchestratorConfig: config.orchestratorConfig,
      skills: await loadPackagedSkills(),
      agents: await loadPackagedAgents(),
    };
    const reports: GlobalTargetReport[] = [];
    for (const target of options.target ? [options.target] : INSTALL_TARGETS) {
      reports.push(await this.installTarget(target, assets));
    }
    return reports;
  }

  private async installTarget(target: InstallTarget, assets: PackagedAssets): Promise<GlobalTargetReport> {
    const report: GlobalTargetReport = { target, installed: [], skipped: [], conflicts: [], failed: [], warnings: [] };
    const progress: { component: SetupComponent; destination: string } = {
      component: 'runtime',
      destination: this.dependencies.homedir(),
    };
    try {
      const locations = await this.resolveLocations(target);
      if (locations.fallbackNotice) report.warnings.push(locations.fallbackNotice);
      const runtimeWriter = new PreservingWriter(locations.runtimeRoot, { stateDirectory: locations.runtimeStateDirectory });
      progress.destination = path.join(runtimeWriter.stateRoot, 'install.lock');
      await runtimeWriter.withInstallLock(async assertHeld => {
        progress.destination = runtimeWriter.stateRoot;
        await runtimeWriter.validateState();
        progress.destination = path.join(locations.runtimeRoot, locations.runtimeConfig);
        const runtime = await runtimeWriter.installRuntimeRegistration(target, {
          ...getTargetPolicy(target).defaultPaths,
          runtimeConfig: locations.runtimeConfig,
        }, { configureClaudePermissions: false });
        report.installed.push(...runtime.installed.map(file => path.join(locations.runtimeRoot, file)));
        report.skipped.push(...runtime.skipped.map(file => path.join(locations.runtimeRoot, file)));
        report.warnings.push(...runtime.warnings);

        progress.component = 'skills';
        progress.destination = path.join(locations.skillsRoot, locations.skillsStateDirectory);
        const skillsInstalled = await installManagedFiles(
          report, 'skills', locations.skillsRoot, locations.skillsStateDirectory,
          session => writeSkills(session, locations, assets),
        );
        if (skillsInstalled) {
          progress.component = 'agents';
          progress.destination = path.join(locations.agentsRoot, locations.agentsStateDirectory);
          await installManagedFiles(
            report, 'agents', locations.agentsRoot, locations.agentsStateDirectory,
            session => writeAgents(session, locations, assets),
          );
        }
        await assertHeld();
        return report;
      });
    } catch (error) {
      if (error instanceof RuntimeRegistrationConflictError) {
        report.conflicts.push({ component: 'runtime', name: 'sdd-mcp', path: error.configPath, reason: error.reason });
      } else {
        report.failed.push({
          component: progress.component, name: 'sdd-mcp', path: progress.destination, error: errorMessage(error),
        });
      }
    }
    return report;
  }

  async resolveLocations(target: InstallTarget): Promise<GlobalTargetLocations> {
    const configuredHome = this.dependencies.homedir();
    const home = resolveRootPath(configuredHome, configuredHome, 'home directory');
    if (target === 'claude-code') return this.resolveClaudeLocations(home);
    if (target === 'codex') return this.resolveCodexLocations(home);
    if (target === 'antigravity') return this.resolveAntigravityLocations(home);
    return this.resolveOmpLocations(home);
  }

  /**
   * Canonical directories that hold one user's host configuration. A command that must not touch them uses this list,
   * so it includes the defaults next to every override and, unlike `resolveLocations`, accepts unusable settings.
   */
  async resolvePersonalRoots(): Promise<string[]> {
    const { env } = this.dependencies;
    const configuredHome = this.dependencies.homedir();
    const home = resolveRootPath(configuredHome, configuredHome, 'home directory');
    const discovered = await this.dependencies.runOmpConfigPath().then(parseOmpDiscoveryOutput).catch(() => undefined);
    const ompRoot = path.resolve(home, env.PI_CONFIG_DIR || '.omp');
    const ompProfile = (env.OMP_PROFILE ?? env.PI_PROFILE ?? '').trim();
    const candidates = [
      env.CLAUDE_CONFIG_DIR, path.join(home, '.claude'),
      env.CODEX_HOME, path.join(home, '.codex'),
      path.join(home, '.agents'),
      path.join(home, '.gemini', 'config'),
      discovered, env.PI_CODING_AGENT_DIR, path.join(ompRoot, 'agent'), path.join(home, '.omp', 'agent'),
      ompProfile ? path.join(ompRoot, 'profiles', ompProfile, 'agent') : undefined,
    ];
    return [...new Set(candidates.flatMap(candidate =>
      candidate ? [canonicalizeExistingAncestors(path.resolve(expandHome(candidate, home)))] : []))];
  }

  private resolveAntigravityLocations(home: string): GlobalTargetLocations {
    const root = path.join(home, '.gemini', 'config');
    const locations: GlobalTargetLocations = {
      target: 'antigravity',
      runtimeRoot: root,
      runtimeConfig: 'mcp_config.json',
      runtimeStateDirectory: RUNTIME_STATE_DIRECTORY,
      skillsRoot: root,
      skillsDirectory: 'skills',
      skillsStateDirectory: SKILLS_STATE_DIRECTORY,
      ...agentLocations(root),
    };
    validateLocations(locations);
    return locations;
  }

  private resolveClaudeLocations(home: string): GlobalTargetLocations {
    const override = this.dependencies.env.CLAUDE_CONFIG_DIR;
    const hasOverride = override !== undefined && override !== '';
    const personal = hasOverride
      ? resolveRootPath(override, home, 'CLAUDE_CONFIG_DIR')
      : path.join(home, '.claude');
    const locations: GlobalTargetLocations = hasOverride
      ? {
        target: 'claude-code',
        runtimeRoot: personal,
        runtimeConfig: '.claude.json',
        runtimeStateDirectory: RUNTIME_STATE_DIRECTORY,
        skillsRoot: personal,
        skillsDirectory: 'skills',
        skillsStateDirectory: SKILLS_STATE_DIRECTORY,
        ...agentLocations(personal),
      }
      : {
        target: 'claude-code',
        runtimeRoot: home,
        runtimeConfig: '.claude.json',
        runtimeStateDirectory: path.join('.claude', RUNTIME_STATE_DIRECTORY),
        skillsRoot: personal,
        skillsDirectory: 'skills',
        skillsStateDirectory: SKILLS_STATE_DIRECTORY,
        ...agentLocations(personal),
      };
    validateLocations(locations);
    return locations;
  }

  private resolveCodexLocations(home: string): GlobalTargetLocations {
    const override = this.dependencies.env.CODEX_HOME;
    const runtimeRoot = override !== undefined && override !== ''
      ? resolveRootPath(override, home, 'CODEX_HOME')
      : path.join(home, '.codex');
    const locations: GlobalTargetLocations = {
      target: 'codex',
      runtimeRoot,
      runtimeConfig: 'config.toml',
      runtimeStateDirectory: RUNTIME_STATE_DIRECTORY,
      skillsRoot: path.join(home, '.agents'),
      skillsDirectory: 'skills',
      skillsStateDirectory: SKILLS_STATE_DIRECTORY,
      ...agentLocations(runtimeRoot),
    };
    validateLocations(locations);
    return locations;
  }
  private async resolveOmpLocations(home: string): Promise<GlobalTargetLocations> {
    let discovered: string | undefined;
    try {
      discovered = parseOmpDiscoveryOutput(await this.dependencies.runOmpConfigPath());
    } catch {
      discovered = undefined;
    }

    if (discovered !== undefined) {
      const root = resolveRootPath(discovered, home, 'OMP discovered agent directory');
      const locations = createOmpLocations(root);
      validateLocations(locations);
      return locations;
    }

    const root = this.resolveOmpFallback(home);
    const locations = createOmpLocations(root);
    locations.fallbackNotice = `OMP discovery unavailable; using fallback directory: ${root}`;
    validateLocations(locations);
    return locations;
  }

  private resolveOmpFallback(home: string): string {
    const rawProfile = this.dependencies.env.OMP_PROFILE !== undefined
      ? this.dependencies.env.OMP_PROFILE
      : this.dependencies.env.PI_PROFILE ?? '';
    const normalizedProfile = normalizeOmpProfile(rawProfile);
    const configuredDirectory = this.dependencies.env.PI_CONFIG_DIR || '.omp';
    const configRoot = resolveHomeRelativePath(configuredDirectory, home, 'PI_CONFIG_DIR');

    if (normalizedProfile !== undefined) {
      return resolveContainedPath(
        configRoot,
        'profiles',
        normalizedProfile,
        'agent',
      );
    }

    const agentOverride = this.dependencies.env.PI_CODING_AGENT_DIR;
    if (agentOverride) {
      return resolveRootPath(agentOverride, home, 'PI_CODING_AGENT_DIR');
    }
    return resolveContainedPath(configRoot, 'agent');
  }
}

function printModelRolesCheck(result: ModelRolesCheckResult): void {
  console.log(`Model roles valid (${result.source}); orchestrator: ${result.orchestrator}`);
  if (result.configuredRoles.length) console.log(`Orchestrator roles: ${result.configuredRoles.join(', ')}`);
  if (result.consensusEnabled) {
    console.log(`Approval consensus: enabled (${result.consensusPhases.join(', ')}; reviewers: ${result.consensusReviewers.join(', ')})`);
  } else if (result.consensusReviewers.length) {
    console.log(`Approval consensus: disabled (saved reviewers: ${result.consensusReviewers.join(', ')})`);
  }
  for (const warning of result.warnings) console.log(`Notice: ${warning}`);
}

export async function mainGlobalSetup(args = process.argv.slice(3)): Promise<void> {
  try {
    const cli = new GlobalSetupCLI({ onWarning: warning => console.log(`Notice: ${warning}`) });
    const options = cli.parseArgs(args);
    if (options.checkModelRoles) {
      printModelRolesCheck(cli.checkModelRoles(options));
      process.exitCode = 0;
      return;
    }
    const reports = await cli.run(options);
    for (const report of reports) {
      console.log(`\n${report.target}`);
      for (const warning of report.warnings) console.log(`Notice: ${warning}`);
      if (report.installed.length || report.skipped.length) {
        console.log('Installed / unchanged');
        for (const file of report.installed) console.log(`  Installed: ${file}`);
        for (const file of report.skipped) console.log(`  Unchanged: ${file}`);
      }
      if (report.conflicts.length) {
        console.log('Preserved conflicts');
        for (const conflict of report.conflicts) console.log(`  [${conflict.component}] ${conflict.path} (${conflict.reason})`);
      }
      if (report.failed.length) {
        console.error('Failures');
        for (const failure of report.failed) console.error(`  [${failure.component}] ${failure.path}: ${failure.error}`);
      }
    }
    process.exitCode = reports.some(report => report.failed.length || report.conflicts.length) ? 1 : 0;
  } catch (error) {
    console.error(`Global setup failed: ${errorMessage(error)}`);
    process.exitCode = 1;
  }
}

async function loadPackagedSkills(): Promise<SkillDescriptor[]> {
  const source = resolvePackageComponentPath('skills');
  const skills = await new SkillManager(source).listSkills();
  if (skills.length === 0) throw new Error(`No packaged Skills found at ${source}`);
  return skills;
}

async function loadPackagedAgents(): Promise<SourceAgent[]> {
  const source = resolvePackageComponentPath('agents');
  const descriptors = await new AgentManager(source).listComponents();
  if (descriptors.length === 0) throw new Error(`No packaged agents found at ${source}`);
  return Promise.all(descriptors.map(async descriptor => {
    validateChildName(descriptor.name);
    return parseSourceAgent(await fs.promises.readFile(descriptor.path, 'utf8'));
  }));
}

/** Install one component under its own state directory and merge the outcome. Returns false when it was rolled back. */
async function installManagedFiles(
  report: GlobalTargetReport,
  component: 'skills' | 'agents',
  root: string,
  stateDirectory: string,
  write: (session: TargetInstallSession) => Promise<void>,
): Promise<boolean> {
  const writer = new PreservingWriter(root, { stateDirectory });
  const result = await writer.withInstallLock(async () => {
    await writer.validateState();
    const session = new TargetInstallSession(report.target, root, writer, 'lean', [component], false);
    await write(session);
    return session.complete();
  });
  report.installed.push(...result.installed.map(file => path.join(root, file)));
  report.skipped.push(...result.skipped.map(file => path.join(root, file)));
  report.conflicts.push(...result.conflicts);
  report.failed.push(...result.failed);
  report.warnings.push(...result.warnings);
  return result.failed.length === 0;
}

async function writeSkills(session: TargetInstallSession, locations: GlobalTargetLocations, assets: PackagedAssets): Promise<void> {
  await session.copySkills({ listSkills: async () => assets.skills }, locations.skillsDirectory, assets.modelRoutes, assets.orchestratorConfig);
  if (locations.skillRoutingExtension) {
    await session.write(
      'skills', 'sdd-skill-routing', session.resolve(locations.skillRoutingExtension), renderOmpSkillRouting(assets.modelRoutes),
    );
  }
}

async function writeAgents(session: TargetInstallSession, locations: GlobalTargetLocations, assets: PackagedAssets): Promise<void> {
  const extension = locations.target === 'codex' ? 'toml' : 'md';
  for (const agent of assets.agents) {
    const file = path.join(locations.agentsDirectory, `${agent.name}.${extension}`);
    await session.write('agents', agent.name, session.resolve(file), renderAgent(locations.target, agent, assets.modelRoutes));
  }
}

function renderAgent(target: InstallTarget, agent: SourceAgent, routes: ModelRoutes): string {
  switch (target) {
    case 'claude-code': return renderClaudeCodeAgent(agent, routes);
    case 'codex': return renderCodexAgent(agent, routes);
    case 'omp': return renderOmpAgent(agent, routes);
    case 'antigravity': return renderAntigravityAgent(agent);
  }
}

function runDefaultOmpConfigPath(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'omp',
      ['config', 'path'],
      { encoding: 'utf8', shell: false },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function parseOmpDiscoveryOutput(output: string): string | undefined {
  let candidate = output;
  if (candidate.endsWith('\r\n')) candidate = candidate.slice(0, -2);
  else if (candidate.endsWith('\n') || candidate.endsWith('\r')) candidate = candidate.slice(0, -1);

  if (!candidate || CONTROL_CHARACTER.test(candidate) || !path.isAbsolute(candidate)) {
    return undefined;
  }
  return candidate;
}

function normalizeOmpProfile(rawProfile: string): string | undefined {
  const normalized = rawProfile.trim();
  if (CONTROL_CHARACTER.test(rawProfile) && normalized !== '') {
    throw new CliUsageError('OMP profile must contain no control characters');
  }
  if (normalized === '' || normalized === 'default') return undefined;
  if (
    normalized === '.'
    || normalized === '..'
    || normalized.includes('/')
    || normalized.includes('\\')
  ) {
    throw new CliUsageError(`Unsafe OMP profile: ${rawProfile}`);
  }
  return normalized;
}

function resolveHomeRelativePath(value: string, home: string, setting: string): string {
  if (CONTROL_CHARACTER.test(value) || path.isAbsolute(value)) {
    throw new CliUsageError(`${setting} must be a control-free home-relative directory`);
  }
  const destination = path.resolve(home, value);
  try {
    validateDestinationPath(home, destination);
  } catch (error) {
    throw new CliUsageError(`${setting} is unsafe: ${errorMessage(error)}`);
  }
  return canonicalizeExistingAncestors(destination);
}

function resolveContainedPath(root: string, ...segments: string[]): string {
  const destination = path.join(root, ...segments);
  try {
    validateDestinationPath(root, destination);
  } catch (error) {
    throw new CliUsageError(`Unsafe OMP fallback destination: ${errorMessage(error)}`);
  }
  return canonicalizeExistingAncestors(destination);
}

function createOmpLocations(root: string): GlobalTargetLocations {
  return {
    target: 'omp',
    runtimeRoot: root,
    runtimeConfig: 'mcp.json',
    runtimeStateDirectory: RUNTIME_STATE_DIRECTORY,
    skillsRoot: root,
    skillsDirectory: 'skills',
    skillsStateDirectory: SKILLS_STATE_DIRECTORY,
    skillRoutingExtension: path.join('extensions', 'sdd-skill-routing.js'),
    ...agentLocations(root),
  };
}

function agentLocations(agentsRoot: string) {
  return { agentsRoot, agentsDirectory: 'agents', agentsStateDirectory: AGENTS_STATE_DIRECTORY };
}

function resolveRootPath(value: string, home: string, setting: string): string {
  if (!value || CONTROL_CHARACTER.test(value)) {
    throw new CliUsageError(`${setting} must be non-empty and contain no control characters`);
  }

  const expanded = expandHome(value, home);
  if (!path.isAbsolute(expanded)) {
    throw new CliUsageError(`${setting} must be an absolute path or use ~ or ~/...`);
  }

  try {
    return canonicalizeExistingAncestors(expanded);
  } catch (error) {
    throw new CliUsageError(`Cannot resolve ${setting}: ${errorMessage(error)}`);
  }
}

function expandHome(value: string, home: string): string {
  if (value === '~') return home;
  return value.startsWith('~/') ? path.join(home, value.slice(2)) : value;
}

function canonicalizeExistingAncestors(value: string): string {
  const missingSegments: string[] = [];
  let existing = path.normalize(value);

  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    missingSegments.unshift(path.basename(existing));
    existing = parent;
  }

  const canonical = fs.realpathSync(existing);
  return path.join(canonical, ...missingSegments);
}

function validateLocations(locations: GlobalTargetLocations): void {
  const destinations: Array<[root: string, relative: string]> = [
    [locations.runtimeRoot, locations.runtimeConfig],
    [locations.runtimeRoot, locations.runtimeStateDirectory],
    [locations.skillsRoot, locations.skillsDirectory],
    [locations.skillsRoot, locations.skillsStateDirectory],
    [locations.agentsRoot, locations.agentsDirectory],
    [locations.agentsRoot, locations.agentsStateDirectory],
  ];
  if (locations.skillRoutingExtension) destinations.push([locations.skillsRoot, locations.skillRoutingExtension]);
  try {
    for (const [root, relative] of destinations) validateDestinationPath(root, path.join(root, relative));
  } catch (error) {
    throw new CliUsageError(errorMessage(error));
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
