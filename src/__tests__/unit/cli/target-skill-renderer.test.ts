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

  it('renders the 11 manual workflow skills byte-identically to the recorded baseline (preserving all 40 existing hashes)', () => {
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
    expect(Object.keys(actual)).toHaveLength(44);
    expect(actual).toEqual(baseline);
  });
});

describe('orchestrator and consensus rendering in renderTargetSkill', () => {
  const t3Route = {
    providerInstanceId: 'claudeAgent',
    model: 'claude-fable-5-2',
    options: { effort: 'high' },
    dispatch: 'ask-once' as const,
    isolation: 'shared' as const,
  };
  const orcaRoute = {
    agent: 'codex',
    model: 'gpt-6.3-astra',
    effort: 'xhigh',
    dispatch: 'delegate' as const,
    isolation: 'shared' as const,
  };
  const consensusT3 = [
    { name: 'fable-5-2', providerInstanceId: 'claudeAgent', model: 'claude-fable-5-2', options: { effort: 'high' } },
  ];
  const consensusOrca = [
    { name: 'astra-6-3', agent: 'codex', model: 'gpt-6.3-astra', effort: 'xhigh' },
  ];

  it('adds zero orchestrator bytes for official-only overrides, orchestrator: none, and disabled consensus-only config', () => {
    const officialOverride = {
      ...ROLE_MODEL_ROUTES,
      architect: { ...ROLE_MODEL_ROUTES.architect, claudeCode: { model: 'claude-opus-5-6', effort: 'max' } },
    };
    const baseDesign = renderTargetSkill('claude-code', 'sdd-design', skillSource('sdd-design'), officialOverride);
    const withNone = renderTargetSkill('claude-code', 'sdd-design', skillSource('sdd-design'), {
      ...officialOverride,
      architect: { ...officialOverride.architect, t3Code: t3Route, orca: orcaRoute },
    }, { orchestrator: 'none', approvalConsensus: { enabled: true, phases: ['design'], t3Code: consensusT3 } });
    const withDisabledConsensusOnly = renderTargetSkill('claude-code', 'sdd-design', skillSource('sdd-design'), officialOverride, {
      orchestrator: 'auto',
      approvalConsensus: { enabled: false, phases: ['design'], t3Code: consensusT3 },
    });
    expect(withNone).toBe(baseDesign);
    expect(withDisabledConsensusOnly).toBe(baseDesign);
  });

  it('appends notes in deterministic order with exact newline separators and honors orchestrator filter matrix', () => {
    const routes = {
      ...ROLE_MODEL_ROUTES,
      architect: { ...ROLE_MODEL_ROUTES.architect, t3Code: t3Route, orca: orcaRoute },
    };
    const consensus = { enabled: true, phases: ['design'] as const, t3Code: consensusT3, orca: consensusOrca };

    const autoRendered = renderTargetSkill('claude-code', 'sdd-design', skillSource('sdd-design'), routes, {
      orchestrator: 'auto',
      approvalConsensus: consensus,
    });
    const t3Idx = autoRendered.indexOf('\nT3 Code (active overrides local');
    const orcaIdx = autoRendered.indexOf('\nOrca (overrides local; T3 wins');
    const consT3Idx = autoRendered.indexOf('\nConsensus (T3 Code active; else ignore):');
    const consOrcaIdx = autoRendered.indexOf('\nConsensus (Orca active; T3 wins; else ignore):');
    expect(t3Idx).toBeGreaterThan(0);
    expect(orcaIdx).toBeGreaterThan(t3Idx);
    expect(consT3Idx).toBeGreaterThan(orcaIdx);
    expect(consOrcaIdx).toBeGreaterThan(consT3Idx);
    expect(autoRendered.endsWith('\n')).toBe(true);
    expect(autoRendered.endsWith('\n\n')).toBe(false);

    const t3Only = renderTargetSkill('codex', 'sdd-design', skillSource('sdd-design'), routes, {
      orchestrator: 't3-code',
      approvalConsensus: consensus,
    });
    expect(t3Only).toContain('T3 Code (active overrides local');
    expect(t3Only).toContain('Consensus (T3 Code active');
    expect(t3Only).not.toContain('Orca (');

    const orcaOnly = renderTargetSkill('codex', 'sdd-design', skillSource('sdd-design'), routes, {
      orchestrator: 'orca',
      approvalConsensus: consensus,
    });
    expect(orcaOnly).toContain('Orca (overrides local; probe fail=ignore):');
    expect(orcaOnly).toContain('Consensus (Orca active; else ignore):');
    expect(orcaOnly).not.toContain('T3 Code (');
    expect(orcaOnly).not.toContain('T3 wins');
  });

  it('keeps role notes when approvalConsensus.enabled is false, handles phase subset and consensus-only, and keeps unmapped/non-phase Skills clean', () => {
    const routes = {
      ...ROLE_MODEL_ROUTES,
      architect: { ...ROLE_MODEL_ROUTES.architect, t3Code: t3Route },
      reviewer: { ...ROLE_MODEL_ROUTES.reviewer, t3Code: t3Route },
    };
    const mixedDisabled = renderTargetSkill('codex', 'sdd-design', skillSource('sdd-design'), routes, {
      orchestrator: 'auto',
      approvalConsensus: { enabled: false, phases: ['design'], t3Code: consensusT3 },
    });
    expect(mixedDisabled).toContain('T3 Code (active overrides local');
    expect(mixedDisabled).not.toContain('Consensus (');

    const subsetMiss = renderTargetSkill('codex', 'sdd-design', skillSource('sdd-design'), ROLE_MODEL_ROUTES, {
      orchestrator: 'auto',
      approvalConsensus: { enabled: true, phases: ['requirements'], t3Code: consensusT3 },
    });
    expect(subsetMiss).not.toContain('Consensus (');

    const consensusOnly = renderTargetSkill('codex', 'sdd-requirements', skillSource('sdd-requirements'), ROLE_MODEL_ROUTES, {
      orchestrator: 'auto',
      approvalConsensus: { enabled: true, phases: ['requirements'], t3Code: consensusT3 },
    });
    expect(consensusOnly).not.toContain('T3 Code (active');
    expect(consensusOnly).toContain('Consensus (T3 Code active');

    for (const unmapped of ['sdd-commit', 'sdd-correct', 'output-clarity-ladder']) {
      const base = renderTargetSkill('codex', unmapped, skillSource(unmapped), ROLE_MODEL_ROUTES);
      const rendered = renderTargetSkill('codex', unmapped, skillSource(unmapped), routes, {
        orchestrator: 'auto',
        approvalConsensus: { enabled: true, phases: ['requirements', 'design', 'tasks'], t3Code: consensusT3 },
      });
      expect(rendered).toBe(base);
    }

    const reviewWithConsensus = renderTargetSkill('codex', 'sdd-review', skillSource('sdd-review'), routes, {
      orchestrator: 'auto',
      approvalConsensus: { enabled: true, phases: ['requirements', 'design', 'tasks'], t3Code: consensusT3 },
    });
    expect(reviewWithConsensus).toContain('T3 Code (active');
    expect(reviewWithConsensus).not.toContain('Consensus (');
  });

  it('keeps Codex and Antigravity byte-identical under orchestrator configs and enforces max-valid byte caps and sdd-implement verified guard', () => {
    const max64 = 'a'.repeat(64);
    const maxOpts = Object.fromEntries([1, 2, 3, 4].map(i => [`opt${i}${'_'.repeat(28)}`, 'v'.repeat(32)]));
    const routes = {
      ...ROLE_MODEL_ROUTES,
      implementer: {
        ...ROLE_MODEL_ROUTES.implementer,
        t3Code: { providerInstanceId: max64, driverKind: max64, model: max64, options: maxOpts, dispatch: 'inline' as const, isolation: 'worktree' as const },
        orca: { agent: max64, model: max64, effort: 'a'.repeat(16), dispatch: 'inline' as const, isolation: 'worktree' as const },
      },
    };
    const max4Orca = [1, 2, 3, 4].map(i => ({ name: `${'r'.repeat(39)}${i}`, agent: max64, model: max64, effort: 'a'.repeat(16) }));
    const cfg = {
      orchestrator: 'auto' as const,
      approvalConsensus: { enabled: true, phases: ['tasks'] as const, orca: max4Orca },
    };

    const implSrc = fs.readFileSync(path.resolve('skills', 'sdd-implement', 'SKILL.md'), 'utf8');
    const codexImpl = renderTargetSkill('codex', 'sdd-implement', implSrc, routes, cfg);
    const agyImpl = renderTargetSkill('antigravity', 'sdd-implement', implSrc, routes, cfg);
    expect(agyImpl).toBe(codexImpl);
    expect(codexImpl).toContain('verified evidence(status): parent serial');
    const implLines = codexImpl.trimEnd().split('\n');
    const t3Line = implLines.find(line => line.startsWith('T3 Code (')) ?? '';
    const orcaLine = implLines.find(line => line.startsWith('Orca (')) ?? '';
    expect(Buffer.byteLength(t3Line, 'utf8')).toBeLessThanOrEqual(1_280);
    expect(Buffer.byteLength(orcaLine, 'utf8')).toBeLessThanOrEqual(1_280);

    const tasksSrc = fs.readFileSync(path.resolve('skills', 'sdd-tasks', 'SKILL.md'), 'utf8');
    const codexTasks = renderTargetSkill('codex', 'sdd-tasks', tasksSrc, routes, cfg);
    const agyTasks = renderTargetSkill('antigravity', 'sdd-tasks', tasksSrc, routes, cfg);
    expect(agyTasks).toBe(codexTasks);
    const consensusLine = codexTasks.trimEnd().split('\n').find(line => line.startsWith('Consensus (')) ?? '';
    expect(Buffer.byteLength(consensusLine, 'utf8')).toBeLessThanOrEqual(1_600);
  });
});

describe('the reviewer line for gated features', () => {
  const SKILLS = ['sdd-requirements', 'sdd-design', 'sdd-tasks', 'sdd-implement'];
  const line = (target: 'claude-code' | 'omp' | 'codex' | 'antigravity', skill: string, routes: typeof ROLE_MODEL_ROUTES | object = ROLE_MODEL_ROUTES): string[] =>
    renderTargetSkill(target, skill, skillSource(skill), routes as never).split('\n').filter((text) => text.startsWith('Reviewer agent for a gated feature'));
  const withReviewer = (claude: string, codex: string) => ({
    ...ROLE_MODEL_ROUTES, reviewer: { ...ROLE_MODEL_ROUTES.reviewer, claudeCode: { model: claude, effort: 'high' }, codex: { model: codex, reasoningEffort: 'high' }, omp: { model: `openai-codex/${codex}`, thinkingLevel: 'high' } },
  });

  it.each(['claude-code', 'omp'] as const)('appears on %s only when the reviewer has another model than the Skill', (target) => {
    for (const skill of SKILLS.slice(0, 3)) expect(line(target, skill)).toEqual([]);
    const reviewer = target === 'omp' ? ROLE_MODEL_ROUTES.reviewer.omp.model : ROLE_MODEL_ROUTES.reviewer.claudeCode.model;
    expect(line(target, 'sdd-implement')).toEqual([`Reviewer agent for a gated feature: \`reviewer\` runs on ${reviewer}.`]);
    const other = withReviewer('claude-other', 'gpt-other');
    for (const skill of SKILLS) expect(line(target, skill, other)).toEqual([`Reviewer agent for a gated feature: \`reviewer\` runs on ${target === 'omp' ? 'openai-codex/gpt-other' : 'claude-other'}.`]);
  });

  it.each(['codex', 'antigravity'] as const)('always appears on %s, with the rule for an inherited model', (target) => {
    const expected = (model: string) => [`Reviewer agent for a gated feature: on Codex, \`reviewer\` runs on ${model}. On a host where the reviewer agent inherits the session model and no orchestrator route is active, the review goes to the human.`];
    for (const skill of SKILLS) {
      expect(line(target, skill)).toEqual(expected(ROLE_MODEL_ROUTES.reviewer.codex.model));
      expect(line(target, skill, withReviewer('x', 'gpt-other'))).toEqual(expected('gpt-other'));
    }
  });

  it('never appears in another Skill', () => {
    for (const skill of ['sdd-review', 'sdd-security-check', 'sdd-steering', 'sdd-commit', 'simple-task']) {
      for (const target of ['claude-code', 'omp', 'codex', 'antigravity'] as const) expect(line(target, skill, withReviewer('x', 'gpt-other'))).toEqual([]);
    }
  });
});
