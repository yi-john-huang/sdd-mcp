import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { MODEL_INVOCABLE_SKILLS, ROLE_MODEL_ROUTES, SKILL_AGENT_ROUTES } from '../../../cli/install-target';
import { renderOmpSkillRouting } from '../../../cli/tool-support/omp-skill-routing';
import { renderCodexSkillPolicy, renderTargetSkill } from '../../../cli/tool-support/target-installer';

const skillSource = (name: string): string => `---\nname: ${name}\ndescription: Test\n---\n\n# Body`;

describe('workflow skill rendering', () => {
  it('routes Claude skills to the configured model and forbids a second specialist', () => {
    const rendered = renderTargetSkill('claude-code', 'sdd-design', skillSource('sdd-design'), {
      ...ROLE_MODEL_ROUTES,
      architect: { ...ROLE_MODEL_ROUTES.architect, claudeCode: { model: 'custom-model', effort: 'low' } },
    });
    expect(rendered).toContain('disable-model-invocation: true');
    expect(rendered).toContain('model: custom-model');
    expect(rendered).toContain('effort: low');
    expect(rendered).toContain('do not spawn a second specialist');
  });

  it('keeps OMP advisors opt-in and names the installed agent instead of a project path', () => {
    const design = renderTargetSkill('omp', 'sdd-design', skillSource('sdd-design'));
    expect(design).toContain('Run inline by default. The installed SDD agent `architect` is explicit opt-in only');
    expect(design).not.toContain('.omp/agents');
    expect(renderTargetSkill('omp', 'sdd-review', skillSource('sdd-review'))).toContain('ask once per session');
  });

  it.each(['claude-code', 'codex', 'antigravity'] as const)('asks about installed SDD agents once per session on %s', target => {
    const review = renderTargetSkill(target, 'sdd-review', skillSource('sdd-review'));
    expect(review).toContain('Only if installed SDD agents are available, ask once per session');
    expect(review).not.toMatch(/project agent/i);
  });

  it('renders every skill identically for Codex and Antigravity', () => {
    for (const name of fs.readdirSync(path.resolve('skills'))) {
      const source = fs.readFileSync(path.resolve('skills', name, 'SKILL.md'), 'utf8');
      expect(renderTargetSkill('antigravity', name, source)).toBe(renderTargetSkill('codex', name, source));
    }
  });
});

describe('model-invocable output-clarity-ladder rendering', () => {
  const source = '---\nname: output-clarity-ladder\ndescription: Clarity\ndisable-model-invocation: true\n---\n\n# Ladder';

  it.each(['claude-code', 'omp', 'codex', 'antigravity'] as const)('does not disable model invocation on %s and adds no routing text', target => {
    const rendered = renderTargetSkill(target, 'output-clarity-ladder', source);
    expect(rendered).not.toContain('disable-model-invocation');
    expect(rendered).not.toMatch(/^(model|effort):/m);
    expect(rendered).not.toMatch(/ask once|specialistDepth|Execute (inline|in this turn)|Run inline/);
    expect(rendered).toContain('name: output-clarity-ladder');
  });

  it('allows implicit Codex invocation with an explanation-focused description', () => {
    const policy = renderCodexSkillPolicy('output-clarity-ladder');
    expect(policy).toContain('allow_implicit_invocation: true');
    expect(policy).toContain('"Apply automatically to explanation, summary, and teaching replies."');
    expect(renderCodexSkillPolicy('sdd-design')).toContain('allow_implicit_invocation: false');
  });

  it('keeps the model-invocable set disjoint from agent routes and OMP routing', () => {
    expect([...MODEL_INVOCABLE_SKILLS]).toEqual(['output-clarity-ladder']);
    for (const name of MODEL_INVOCABLE_SKILLS) expect(Object.keys(SKILL_AGENT_ROUTES)).not.toContain(name);
    expect(renderOmpSkillRouting()).not.toContain('output-clarity-ladder');
  });

  it('renders the 12 workflow skills byte-identically to the recorded baseline', () => {
    const baseline: Record<string, string> = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'fixtures', 'workflow-skill-render-baseline.json'), 'utf8'),
    );
    const hash = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
    const actual: Record<string, string> = {};
    for (const name of fs.readdirSync(path.resolve(process.cwd(), 'skills'))) {
      if (name === 'output-clarity-ladder') continue;
      const src = fs.readFileSync(path.resolve(process.cwd(), 'skills', name, 'SKILL.md'), 'utf8');
      for (const target of ['claude-code', 'omp', 'codex'] as const) actual[`${name}:${target}`] = hash(renderTargetSkill(target, name, src));
      actual[`${name}:codex-policy`] = hash(renderCodexSkillPolicy(name));
    }
    expect(Object.keys(actual)).toHaveLength(48);
    expect(actual).toEqual(baseline);
  });
});
