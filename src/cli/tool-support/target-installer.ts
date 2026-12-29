import * as fs from 'fs';
import * as path from 'path';
import type { SkillManager } from '../../skills/SkillManager.js';
import {
  ROLE_MODEL_ROUTES,
  MODEL_INVOCABLE_SKILLS,
  SHARED_SKILL_TARGETS,
  SKILL_AGENT_ROUTES,
  type ComponentType,
  type InstallFailure,
  type InstallProfile,
  type InstallTarget,
  type ResolvedInstallPaths,
  type TargetInstallReport,
} from '../install-target.js';
import { normalizeModel } from '../../application/services/ReviewerIndependence.js';
import type { ModelRoutes, OrchestratorConfig } from '../model-role-config.js';
import { renderOrchestratorNotes } from './orchestrator-notes.js';
import { PreservingWriter, validateChildName, validateDestinationPath } from '../utils/preserving-writer.js';

export class TargetInstallSession {
  readonly report: TargetInstallReport;
  private readonly primaryComponent: ComponentType;

  constructor(
    readonly target: InstallTarget,
    readonly projectRoot: string,
    readonly writer: PreservingWriter,
    profile: InstallProfile,
    components: readonly ComponentType[],
    private readonly registerRuntime = true,
  ) {
    this.primaryComponent = components[0] ?? 'skills';
    this.report = { target, installed: [], skipped: [], failed: [], conflicts: [], warnings: [] };
    writer.beginTarget(target, profile, components, registerRuntime);
  }

  resolve(configuredPath: string): string {
    return path.resolve(this.projectRoot, configuredPath);
  }

  label(destination: string): string {
    const relative = path.relative(this.projectRoot, destination);
    return (relative || path.basename(destination)).split(path.sep).join('/');
  }

  async write(
    component: ComponentType | 'root',
    name: string,
    destination: string,
    content: string,
  ): Promise<void> {
    try {
      validateDestinationPath(this.projectRoot, destination);
      const result = await this.writer.writeManaged(this.target, component, name, destination, content);
      this.report[result.outcome].push(this.label(destination));
      if (result.conflict) this.report.conflicts.push(result.conflict);
    } catch (error) {
      this.fail(component, name, destination, error);
    }
  }

  async copySkills(
    sourceManager: Pick<SkillManager, 'listSkills'>,
    configuredPath: string,
    routes: ModelRoutes = ROLE_MODEL_ROUTES,
    orchestratorConfig?: OrchestratorConfig,
  ): Promise<void> {
    const destinationRoot = this.resolve(configuredPath);
    for (const skill of await sourceManager.listSkills()) {
      try {
        validateChildName(skill.name);
        await this.copySkillTree(skill.name, skill.path, path.join(destinationRoot, skill.name), '', routes, orchestratorConfig);
        if (this.target === 'codex') {
          await this.write(
            'skills',
            `${skill.name}/agents/openai.yaml`,
            path.join(destinationRoot, skill.name, 'agents', 'openai.yaml'),
            renderCodexSkillPolicy(skill.name),
          );
        }
      } catch (error) {
        this.fail('skills', skill.name, path.join(destinationRoot, skill.name), error);
      }
    }
  }

  async complete(paths?: ResolvedInstallPaths): Promise<TargetInstallReport> {
    try {
      if (!this.registerRuntime && this.report.failed.length > 0) {
        await this.writer.rollbackUncommitted(this.target);
        this.report.installed.length = 0;
        return this.report;
      }
      if (this.registerRuntime) {
        if (!paths) throw new Error('Runtime paths are required for registration-enabled sessions');
        this.writer.requireRuntimeRegistration(this.target, paths);
      }
      this.report.conflicts.push(...await this.writer.finalizeTarget(this.target));
      const runtime = this.writer.takeRuntimeResult(this.target);
      this.report.installed.push(...runtime.installed);
      this.report.skipped.push(...runtime.skipped);
      this.report.warnings.push(...runtime.warnings);
    } catch (error) {
      try {
        await this.writer.rollbackUncommitted(this.target);
      } catch (rollbackError) {
        this.fail(this.primaryComponent, 'rollback', this.writer.stateRoot, rollbackError);
      }
      this.report.installed.length = 0;
      this.fail(this.registerRuntime ? 'runtime' : this.primaryComponent, 'sdd-mcp',
        paths && this.registerRuntime ? this.resolve(paths.runtimeConfig) : this.writer.stateRoot, error);
    }
    return this.report;
  }

  fail(component: ComponentType | 'root' | 'runtime', name: string, destination: string, error: unknown): void {
    const failure: InstallFailure = {
      component,
      name,
      path: destination,
      error: error instanceof Error ? error.message : String(error),
    };
    this.report.failed.push(failure);
  }

  private async copySkillTree(
    skillName: string,
    source: string,
    destination: string,
    relative: string,
    routes: ModelRoutes,
    orchestratorConfig?: OrchestratorConfig,
  ): Promise<void> {
    validateDestinationPath(this.projectRoot, destination);
    const entries = await fs.promises.readdir(source, { withFileTypes: true });
    for (const entry of entries) {
      validateChildName(entry.name);
      const sourcePath = path.join(source, entry.name);
      const destinationPath = path.join(destination, entry.name);
      const nested = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await this.copySkillTree(skillName, sourcePath, destinationPath, nested, routes, orchestratorConfig);
      } else if (entry.isFile()) {
        const sourceContent = await fs.promises.readFile(sourcePath, 'utf8');
        const content = entry.name === 'SKILL.md'
          ? renderTargetSkill(this.target, skillName, sourceContent, routes, orchestratorConfig)
          : sourceContent;
        await this.write('skills', `${skillName}/${nested}`, destinationPath, content);
      }
    }
  }
}

/** Roles whose skills offer a once-per-session inline/SDD-agent choice. */
const ASK_EXECUTION_ROLES: ReadonlySet<string> = new Set(['reviewer', 'security-auditor']);

/** The Skills that start or prepare review rounds of a gated feature. */
const REVIEW_ROUND_SKILLS: ReadonlySet<string> = new Set(['sdd-requirements', 'sdd-design', 'sdd-tasks', 'sdd-implement']);

/**
 * The model of the reviewer agent on this host, which the Skill compares with the author model. Claude Code and OMP
 * enforce the model of the Skill, so an equal model means that no independent agent exists. The shared files of
 * Codex and Antigravity always state both cases.
 */
function reviewerLine(target: InstallTarget, skillName: string, routes: ModelRoutes): string {
  const role = SKILL_AGENT_ROUTES[skillName];
  if (!role || !REVIEW_ROUND_SKILLS.has(skillName)) return '';
  if (SHARED_SKILL_TARGETS.has(target)) {
    return `\nReviewer agent for a gated feature: on Codex, \`reviewer\` runs on ${routes.reviewer.codex.model}. On a host where the reviewer agent inherits the session model and no orchestrator route is active, the review goes to the human.\n`;
  }
  const harness = target === 'omp' ? 'omp' : 'claudeCode';
  const model = routes.reviewer[harness].model;
  return normalizeModel(model) === normalizeModel(routes[role][harness].model) ? '' : `\nReviewer agent for a gated feature: \`reviewer\` runs on ${model}.\n`;
}

function appendOrchestratorFooter(
  execution: string,
  skillName: string,
  role: keyof ModelRoutes | undefined,
  routes: ModelRoutes,
  orchestratorConfig?: OrchestratorConfig,
): string {
  const notes = renderOrchestratorNotes(skillName, role, routes, orchestratorConfig);
  if (!notes) return execution;
  return execution ? `${execution}${notes}` : `\n\n${notes}`;
}

const joinLines = (execution: string, line: string): string => (execution && line ? `${execution}${line.slice(1)}` : execution || line);

export function renderTargetSkill(
  target: InstallTarget,
  skillName: string,
  source: string,
  routes: ModelRoutes = ROLE_MODEL_ROUTES,
  orchestratorConfig?: OrchestratorConfig,
): string {
  const role = SKILL_AGENT_ROUTES[skillName];
  const extra: string[] = MODEL_INVOCABLE_SKILLS.has(skillName) ? [] : ['disable-model-invocation: true'];
  const askRole = role !== undefined && ASK_EXECUTION_ROLES.has(role);
  const askOnce = `Execute inline by default. Only if installed SDD agents are available, ask once per session whether to run inline or use the \`${role}\` agent, and reuse the answer; if chosen, delegate once with specialistDepth: 1, no nesting or retry, and on failure record one fallback and continue inline.`;
  let execution = '';
  if (role && target === 'claude-code') {
    extra.push(`model: ${routes[role].claudeCode.model}`);
    extra.push(`effort: ${routes[role].claudeCode.effort}`);
    execution = askRole ? `\n${askOnce}\n` : '\nExecute in this turn; do not spawn a second specialist.\n';
  } else if (role && target === 'omp' && routes[role].taskClass === 'advisor') {
    execution = askRole
      ? `\nRun inline by default. The installed SDD agent \`${role}\` is explicit opt-in only; ask once per session whether to run inline or use it, reuse the answer, and allow one specialistDepth: 1 handoff without nesting or retry.\n`
      : `\nRun inline by default. The installed SDD agent \`${role}\` is explicit opt-in only; if the user invokes it, allow one specialistDepth: 1 handoff without nesting or retry.\n`;
  } else if (role && SHARED_SKILL_TARGETS.has(target) && routes[role].taskClass === 'advisor') {
    execution = askRole ? `\n${askOnce}\n` : '\nExecute inline in the current turn; do not request a custom agent.\n';
  }
  const footer = appendOrchestratorFooter(joinLines(execution, reviewerLine(target, skillName, routes)), skillName, role, routes, orchestratorConfig);
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  const frontmatter = (lines: string[]) => lines.length > 0 ? `---\n${lines.join('\n')}\n---` : '---\n---';
  if (!match) return `${frontmatter(extra)}\n\n${source.trim()}${footer}\n`;
  const metadata = match[1].split(/\r?\n/).filter(line => !/^(disable-model-invocation|model|effort):/.test(line));
  return `${frontmatter([...metadata, ...extra])}\n\n${match[2].trim()}${footer}\n`;
}

export function renderCodexSkillPolicy(skillName: string): string {
  if (MODEL_INVOCABLE_SKILLS.has(skillName)) {
    return `policy:\n  allow_implicit_invocation: true\ninterface:\n  description: ${JSON.stringify('Apply automatically to explanation, summary, and teaching replies.')}\n`;
  }
  const role = SKILL_AGENT_ROUTES[skillName];
  const route = role ? ROLE_MODEL_ROUTES[role] : undefined;
  const description = route?.taskClass === 'advisor' && role && ASK_EXECUTION_ROLES.has(role)
    ? `Run inline by default; ask once per session before using the configured ${role} agent. Nested delegation is prohibited.`
    : 'Execute inline in the current turn.';
  return `policy:\n  allow_implicit_invocation: false\ninterface:\n  description: ${JSON.stringify(description)}\n`;
}
