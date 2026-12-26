export const INSTALL_TARGETS = ['claude-code', 'codex', 'omp', 'antigravity'] as const;
export type InstallTarget = typeof INSTALL_TARGETS[number];
export type InstallProfile = 'lean' | 'full';
export type ComponentType = 'skills' | 'steering' | 'rules' | 'contexts' | 'agents' | 'hooks';
export type AgentRole =
  | 'planner'
  | 'architect'
  | 'reviewer'
  | 'security-auditor'
  | 'implementer'
  | 'tdd-guide';

export interface ResolvedInstallPaths {
  skills: string;
  steering: string;
  rules: string;
  contexts: string;
  agents: string;
  hooks: string;
  rootGuidance: string;
  runtimeConfig: string;
  runtimePermissionConfig?: string;
}

export interface TargetPolicy {
  target: InstallTarget;
  defaultPaths: ResolvedInstallPaths;
}

export interface InstallFailure {
  component: ComponentType | 'root' | 'runtime';
  name: string;
  path: string;
  error: string;
}

export interface InstallConflict {
  component: ComponentType | 'root';
  name: string;
  path: string;
  reason: 'modified' | 'legacy-unmanaged' | 'obsolete-modified';
}

export interface TargetInstallReport {
  target: InstallTarget;
  installed: string[];
  skipped: string[];
  failed: InstallFailure[];
  conflicts: InstallConflict[];
  warnings: string[];
}

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

export const SUPPORTED_CODEX_MODELS = [
  'gpt-6-sol',
  'gpt-6-luna',
] as const;

export const DEFAULT_CODEX_MODEL = 'gpt-6-luna' as const;

export const ROLE_MODEL_ROUTES = {
  planner: route('advisor', 'gpt-6-sol', 'xhigh', 'claude-opus-5-5'),
  architect: route('advisor', 'gpt-6-sol', 'xhigh', 'claude-opus-5-5'),
  reviewer: route('advisor', 'gpt-6-sol', 'xhigh', 'claude-opus-5-5'),
  'security-auditor': route('advisor', 'gpt-6-sol', 'xhigh', 'claude-opus-5-5'),
  implementer: route('implementation', DEFAULT_CODEX_MODEL, 'medium', 'claude-sonnet-5-5'),
  'tdd-guide': route('implementation', DEFAULT_CODEX_MODEL, 'medium', 'claude-sonnet-5-5'),
} as const;

function route(
  taskClass: 'advisor' | 'implementation' | 'local',
  model: typeof SUPPORTED_CODEX_MODELS[number],
  reasoningEffort: 'xhigh' | 'medium',
  claudeModel: 'claude-opus-5-5' | 'claude-sonnet-5-5',
) {
  return {
    taskClass,
    codex: { model, reasoningEffort },
    claudeCode: { model: claudeModel, effort: taskClass === 'advisor' ? 'high' : 'medium' },
    omp: { model: `openai-codex/${model}`, thinkingLevel: reasoningEffort },
  } as const;
}

export const SKILL_AGENT_ROUTES: Readonly<Record<string, AgentRole>> = {
  'sdd-requirements': 'planner',
  'sdd-tasks': 'planner',
  'sdd-steering': 'planner',
  'sdd-steering-custom': 'planner',
  'sdd-design': 'architect',
  'sdd-implement': 'implementer',
  'simple-task': 'implementer',
  'sdd-test-gen': 'tdd-guide',
  'sdd-review': 'reviewer',
  'sdd-security-check': 'security-auditor',
};

/**
 * Codex and Antigravity both read .agents/skills, so their rendered skill files stay
 * byte-identical and either target may upgrade a file that the other one installed.
 */
export const SHARED_SKILL_TARGETS: ReadonlySet<InstallTarget> = new Set(['codex', 'antigravity']);

/** Skills the model may invoke automatically; every other skill is manual-only. */
export const MODEL_INVOCABLE_SKILLS: ReadonlySet<string> = new Set(['output-clarity-ladder']);

const TARGET_POLICIES: Readonly<Record<InstallTarget, TargetPolicy>> = {
  'claude-code': {
    target: 'claude-code',
    defaultPaths: {
      skills: '.claude/skills',
      steering: '.spec/steering',
      rules: '.claude/rules',
      contexts: '.claude/contexts',
      agents: '.claude/agents',
      hooks: '.claude/hooks',
      rootGuidance: 'CLAUDE.md',
      runtimeConfig: '.mcp.json',
      runtimePermissionConfig: '.claude/settings.json',
    },
  },
  codex: {
    target: 'codex',
    defaultPaths: {
      skills: '.agents/skills',
      steering: '.spec/steering',
      rules: '.codex/guidance/rules',
      contexts: '.codex/guidance/contexts',
      agents: '.codex/agents',
      hooks: '.codex/hooks',
      rootGuidance: 'AGENTS.md',
      runtimeConfig: '.codex/config.toml',
    },
  },
  omp: {
    target: 'omp',
    defaultPaths: {
      skills: '.omp/skills',
      steering: '.spec/steering',
      rules: '.omp/rules',
      contexts: '.omp/contexts',
      agents: '.omp/agents',
      hooks: '.omp/hooks',
      rootGuidance: '.omp/AGENTS.md',
      runtimeConfig: '.omp/mcp.json',
    },
  },
  antigravity: {
    target: 'antigravity',
    defaultPaths: {
      skills: '.agents/skills',
      steering: '.spec/steering',
      rules: '.agents/rules',
      contexts: '.agents/contexts',
      agents: '.agents/agents',
      hooks: '.agents/hooks',
      rootGuidance: '.agents/AGENTS.md',
      runtimeConfig: '.agents/mcp_config.json',
    },
  },
};

export function isInstallTarget(value: string): value is InstallTarget {
  return (INSTALL_TARGETS as readonly string[]).includes(value);
}

export function getTargetPolicy(target: InstallTarget): TargetPolicy {
  return TARGET_POLICIES[target];
}
