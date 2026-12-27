import * as fs from 'fs';
import * as path from 'path';
import {
  DEFAULT_CODEX_MODEL,
  ROLE_MODEL_ROUTES,
  SKILL_AGENT_ROUTES,
  SUPPORTED_CODEX_MODELS,
  getTargetPolicy,
} from '../../../cli/install-target';

describe('install target policy', () => {
  it('uses native paths for each target', () => {
    expect(getTargetPolicy('claude-code').defaultPaths).toMatchObject({
      skills: '.claude/skills',
      agents: '.claude/agents',
      rootGuidance: 'CLAUDE.md',
    });
    expect(getTargetPolicy('codex').defaultPaths).toMatchObject({
      skills: '.agents/skills',
      rules: '.codex/guidance/rules',
      agents: '.codex/agents',
      rootGuidance: 'AGENTS.md',
    });
    expect(getTargetPolicy('omp').defaultPaths).toMatchObject({
      skills: '.omp/skills',
      rules: '.omp/rules',
      contexts: '.omp/contexts',
      agents: '.omp/agents',
      rootGuidance: '.omp/AGENTS.md',
    });
  });

  it('routes high-level work to Opus 5.5 and Sol 6, implementation to Sonnet 5.5 and Luna 6', () => {
    expect(DEFAULT_CODEX_MODEL).toBe('gpt-6-luna');
    for (const role of ['planner', 'architect', 'reviewer', 'security-auditor'] as const) {
      expect(ROLE_MODEL_ROUTES[role].codex).toEqual({ model: 'gpt-6-sol', reasoningEffort: 'xhigh' });
      expect(ROLE_MODEL_ROUTES[role].claudeCode).toEqual({ model: 'claude-opus-5-5', effort: 'high' });
      expect(ROLE_MODEL_ROUTES[role].omp).toEqual({ model: 'openai-codex/gpt-6-sol', thinkingLevel: 'xhigh' });
      expect(ROLE_MODEL_ROUTES[role].taskClass).toBe('advisor');
    }
    expect(ROLE_MODEL_ROUTES.implementer.codex).toEqual({ model: 'gpt-6-luna', reasoningEffort: 'medium' });
    expect(ROLE_MODEL_ROUTES.implementer.claudeCode).toEqual({ model: 'claude-sonnet-5-5', effort: 'medium' });
    expect(ROLE_MODEL_ROUTES.implementer.omp).toEqual({ model: 'openai-codex/gpt-6-luna', thinkingLevel: 'medium' });
    expect(ROLE_MODEL_ROUTES.implementer.taskClass).toBe('implementation');
    expect(Object.keys(ROLE_MODEL_ROUTES)).toEqual(['planner', 'architect', 'reviewer', 'security-auditor', 'implementer']);
    expect(SUPPORTED_CODEX_MODELS).toEqual(['gpt-6-sol', 'gpt-6-luna']);
  });

  it('defines phase skill delegation routes', () => {
    expect(SKILL_AGENT_ROUTES['sdd-design']).toBe('architect');
    expect(SKILL_AGENT_ROUTES['sdd-implement']).toBe('implementer');
    expect(SKILL_AGENT_ROUTES['sdd-review']).toBe('reviewer');
    for (const skill of Object.keys(SKILL_AGENT_ROUTES)) expect(fs.existsSync(path.resolve('skills', skill, 'SKILL.md'))).toBe(true);
  });
});

describe('JEV code-review sidecar ignore policy', () => {
  const reviewEntries = ['.spec/reviews/', '.spec/specs/*/review/jev-review-*'];

  it('keeps the entries in the repository .gitignore', () => {
    const gitignore = fs.readFileSync(path.resolve(process.cwd(), '.gitignore'), 'utf8').split(/\r?\n/);
    for (const entry of reviewEntries) expect(gitignore).toContain(entry);
  });
});
