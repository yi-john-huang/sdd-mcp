import * as orchestratorNotes from '../../../cli/tool-support/orchestrator-notes';
import { ROLE_MODEL_ROUTES, type AgentRole } from '../../../cli/install-target';
import type {
  ModelRoutes,
  OrcaRoleRoute,
  OrchestratorConfig,
  T3CodeConsensusReviewer,
  T3CodeRoleRoute,
} from '../../../cli/model-role-config';
import {
  DISPATCH_POLICY,
  MAX_CONSENSUS_NOTE_BYTES,
  MAX_FIXED_TEMPLATE_BYTES,
  MAX_ROLE_NOTE_BYTES,
  PHASE_SKILLS,
  T3_ROLE_MAP,
  renderCodeReviewNote,
  renderConsensusNote,
  renderEscalationNote,
  renderOrcaRoleNote,
  renderOrchestratorNotes,
  renderT3RoleNote,
} from '../../../cli/tool-support/orchestrator-notes';

const bytes = (value: string): number => Buffer.byteLength(value, 'utf8');

function stripOnce(text: string, tokens: readonly string[]): string {
  let result = text;
  for (const token of tokens) {
    if (token) result = result.replace(token, '');
  }
  return result;
}

describe('orchestrator-notes', () => {
  const sampleT3: T3CodeRoleRoute = {
    providerInstanceId: 'claudeAgent',
    model: 'claude-fable-5-2',
    options: { effort: 'high' },
    dispatch: 'ask-once',
    isolation: 'shared',
  };

  const sampleOrca: OrcaRoleRoute = {
    agent: 'codex',
    model: 'gpt-6.3-astra',
    effort: 'xhigh',
    dispatch: 'ask-once',
    isolation: 'shared',
  };

  const sampleT3Reviewers: readonly T3CodeConsensusReviewer[] = [
    { name: 'fable-5-2', providerInstanceId: 'claudeAgent', model: 'claude-fable-5-2', options: { effort: 'high' } },
    { name: 'astra-6-3', providerInstanceId: 'codex', model: 'gpt-6.3-astra', options: { reasoningEffort: 'xhigh' } },
  ];

  it('exports expected constants, role mappings, phase skills, and dispatch labels', () => {
    expect(MAX_FIXED_TEMPLATE_BYTES).toBe(560);
    expect(MAX_ROLE_NOTE_BYTES).toBe(1_280);
    expect(MAX_CONSENSUS_NOTE_BYTES).toBe(1_600);
    expect(T3_ROLE_MAP).toEqual({
      planner: 'research',
      architect: 'design',
      reviewer: 'review',
      'security-auditor': 'review',
      implementer: 'implementation',
    });
    expect(PHASE_SKILLS).toEqual({
      'sdd-requirements': 'requirements',
      'sdd-design': 'design',
      'sdd-tasks': 'tasks',
    });
    expect(DISPATCH_POLICY).toEqual({
      'ask-once': 'ask once/session',
      delegate: 'delegate directly',
      inline: 'inline unless asked',
    });
  });

  it('keeps every fixed template variant strictly at or below 560 UTF-8 bytes', () => {
    const emptyT3: T3CodeRoleRoute = { model: '', dispatch: 'delegate', isolation: 'shared' };
    const emptyOrca: OrcaRoleRoute = { agent: '', dispatch: 'delegate', isolation: 'shared' };
    const optOrca: OrcaRoleRoute = { agent: '', model: 'M', effort: 'E', dispatch: 'delegate', isolation: 'shared' };

    const t3Base = stripOnce(renderT3RoleNote('architect', emptyT3, 'sdd-design'), ['design', 'shared', '{"model":""}', DISPATCH_POLICY.delegate]);
    const t3Simple = stripOnce(renderT3RoleNote('implementer', emptyT3, 'simple-task'), ['implementation', 'shared', '{"model":""}', DISPATCH_POLICY.delegate]);
    const t3Impl = stripOnce(renderT3RoleNote('implementer', emptyT3, 'sdd-implement'), ['implementation', 'shared', '{"model":""}', DISPATCH_POLICY.delegate]);

    const orcaBase = stripOnce(renderOrcaRoleNote(emptyOrca, false, 'sdd-design'), ['shared', DISPATCH_POLICY.delegate]);
    const orcaImplAutoOpt = stripOnce(renderOrcaRoleNote(optOrca, true, 'sdd-implement'), ['M', 'E', 'shared', DISPATCH_POLICY.delegate]);

    const consensusBase = stripOnce(renderConsensusNote('T3 Code', 'design', [], false), ['T3 Code', 'design', 'design', '[]']);
    const consensusTasksAuto = stripOnce(renderConsensusNote('Orca', 'tasks', [], true), ['Orca', 'tasks', 'tasks', '[]']);
    const consensusTasksAutoWithLabels = stripOnce(renderConsensusNote('Orca', 'tasks', [], true), ['[]']);

    for (const fixed of [t3Base, t3Simple, t3Impl, orcaBase, orcaImplAutoOpt, consensusBase, consensusTasksAuto, consensusTasksAutoWithLabels]) {
      expect(fixed.length).toBeGreaterThan(0);
      expect(bytes(fixed)).toBeLessThanOrEqual(MAX_FIXED_TEMPLATE_BYTES);
    }
  });

  it('renders T3 Code role notes with all 5 T3_ROLE_MAP roles, all 3 dispatch policies, and required contract clauses', () => {
    const roles: Array<[AgentRole, string, string]> = [
      ['planner', 'research', 'sdd-requirements'],
      ['architect', 'design', 'sdd-design'],
      ['reviewer', 'review', 'sdd-review'],
      ['security-auditor', 'review', 'sdd-security-check'],
      ['implementer', 'implementation', 'sdd-implement'],
    ];
    for (const [role, mapped, skill] of roles) {
      const note = renderT3RoleNote(role, sampleT3, skill);
      expect(note).toContain('T3 Code (active overrides local; else ignore):');
      expect(note).toContain('verify orchestrator_capabilities(canRunChildTask/canRunCrossProviderChildTask/constraints/model/options) once/thread');
      expect(note).toContain(`delegate_task(role=${mapped},isolation=shared,target={"providerInstanceId":"claudeAgent","model":"claude-fable-5-2","options":{"effort":"high"}})`);
      expect(note).toContain('specialistDepth: 1, <=2,048 est. tokens(summary/decisions/paths|ref/evidence/blockers), no raw diffs/.spec/sdd-mcp');
      expect(note).toContain('report t3-delegate/target/isolation/fallbacks; stop on error, no silent fallback');
      expect(note).toContain('Read ../sdd-model-setup/REFERENCE.md when active.');
    }

    for (const [dispatch, label] of Object.entries(DISPATCH_POLICY)) {
      const note = renderT3RoleNote('reviewer', { ...sampleT3, dispatch: dispatch as T3CodeRoleRoute['dispatch'] }, 'sdd-review');
      expect(note).toContain(`policy=${label}`);
    }
  });

  it('renders Orca role notes with safe CLI order, optional fields omitted when unset, and T3 precedence only when hasT3Sibling', () => {
    const minimal = renderOrcaRoleNote({ agent: 'codex', dispatch: 'inline', isolation: 'shared' }, false, 'sdd-design');
    expect(minimal).toContain('Orca (overrides local; probe fail=ignore):');
    expect(minimal).not.toContain('T3 wins');
    expect(minimal).toContain('CLI ORCA_CLI_COMMAND->orca-dev(ORCA_DEV_REPO_ROOT)->orca-ide(non-Orca Linux; no bare orca)->orca, reuse/stop on active error');
    expect(minimal).toContain('run "<ORCA> skills get orchestration"');
    expect(minimal).toContain('policy=inline unless asked; 1 worker(agent=codex,isolation=shared)');
    expect(minimal).not.toContain('model=');
    expect(minimal).not.toContain('effort=');
    expect(minimal).toContain('specialistDepth: 1, <=2,048 tokens(summary/decisions/paths|ref/evidence/blockers), no raw diffs/.spec/sdd-mcp');
    expect(minimal).toContain('report orca-worker/route/fallbacks, no silent fallback');
    expect(minimal).toContain('Read ../sdd-model-setup/REFERENCE.md when active.');

    const fullWithSibling = renderOrcaRoleNote(sampleOrca, true, 'sdd-review');
    expect(fullWithSibling).toContain('Orca (overrides local; T3 wins; probe fail=ignore):');
    expect(fullWithSibling).toContain('1 worker(agent=codex,model=gpt-6.3-astra,effort=xhigh,isolation=shared)');
  });

  it('appends verified-mode parent-serial guard only on sdd-implement and worktree note on sdd-implement and simple-task', () => {
    const t3Impl = renderT3RoleNote('implementer', { ...sampleT3, isolation: 'worktree' }, 'sdd-implement');
    const t3Simple = renderT3RoleNote('implementer', { ...sampleT3, isolation: 'worktree' }, 'simple-task');
    const t3Design = renderT3RoleNote('architect', sampleT3, 'sdd-design');
    expect(t3Impl).toContain('; verified evidence(status): parent serial; self-reported 2+ slices=worktree.');
    expect(t3Simple).toContain('; 2+ slices=worktree.');
    expect(t3Simple).not.toContain('verified evidence');
    expect(t3Design).not.toContain('2+ slices');

    const orcaImpl = renderOrcaRoleNote({ ...sampleOrca, isolation: 'worktree' }, false, 'sdd-implement');
    const orcaSimple = renderOrcaRoleNote({ ...sampleOrca, isolation: 'worktree' }, false, 'simple-task');
    const orcaDesign = renderOrcaRoleNote(sampleOrca, false, 'sdd-design');
    expect(orcaImpl).toContain('; verified(status): parent serial; self-reported 2+ slices=worktree.');
    expect(orcaSimple).toContain('; 2+ slices=worktree.');
    expect(orcaSimple).not.toContain('verified(status)');
    expect(orcaDesign).not.toContain('2+ slices');
  });

  it('renders consensus notes substituting phase in both places, keeping name/rev literal, and marking tasks human-only', () => {
    const reqNote = renderConsensusNote('T3 Code', 'requirements', sampleT3Reviewers, false);
    expect(reqNote).toContain('Consensus (T3 Code active; else ignore):');
    expect(reqNote).toContain('on requirements rev+sha256:');
    expect(reqNote).toContain('review/<name>-requirements-r<rev>.json verbatim & calls sdd-approve(first)');
    expect(reqNote).toContain('Check JSON(reviewer/phase/revision/artifact_sha256/verdict:"approve"/blockingFindings:[])');
    expect(reqNote).toContain('Unanimous parent+reviewers+delegated-reviewer(explicit approval.reviewers)');
    expect(reqNote).not.toContain('test-case review human-only');
    expect(reqNote).toContain('Read ../sdd-model-setup/REFERENCE.md when active.');

    const tasksOrca = renderConsensusNote('Orca', 'tasks', [{ name: 'astra-6-3', agent: 'codex', model: 'gpt-6.3-astra', effort: 'xhigh' }], true);
    expect(tasksOrca).toContain('Consensus (Orca active; T3 wins; else ignore):');
    expect(tasksOrca).toContain('on tasks rev+sha256:');
    expect(tasksOrca).toContain('review/<name>-tasks-r<rev>.json verbatim');
    expect(tasksOrca).toContain('; test-case review human-only.');
  });

  it('handles orchestrator filtering, disabled consensus keeping role notes, consensus-only, and omitted orchestratorConfig', () => {
    const routesWithBoth: ModelRoutes = {
      ...ROLE_MODEL_ROUTES,
      planner: { ...ROLE_MODEL_ROUTES.planner, t3Code: sampleT3, orca: sampleOrca },
    };

    const disabledConsensus: OrchestratorConfig = {
      orchestrator: 'auto',
      approvalConsensus: {
        enabled: false,
        phases: ['requirements', 'design', 'tasks'],
        t3Code: sampleT3Reviewers,
      },
    };
    const mixed = renderOrchestratorNotes('sdd-requirements', 'planner', routesWithBoth, disabledConsensus);
    expect(mixed).toContain('T3 Code (active overrides local');
    expect(mixed).toContain('Orca (overrides local; T3 wins');
    expect(mixed).not.toContain('Consensus (');

    expect(renderOrchestratorNotes('sdd-requirements', 'planner', routesWithBoth, {
      orchestrator: 'none',
      approvalConsensus: { enabled: true, phases: ['requirements'], t3Code: sampleT3Reviewers },
    })).toBe('');

    const consensusOnly = renderOrchestratorNotes('sdd-design', 'architect', ROLE_MODEL_ROUTES, {
      orchestrator: 'auto',
      approvalConsensus: { enabled: true, phases: ['design'], t3Code: sampleT3Reviewers },
    });
    expect(consensusOnly).not.toContain('T3 Code (active');
    expect(consensusOnly).toContain('Consensus (T3 Code active; else ignore):');

    const omittedCfg = renderOrchestratorNotes('sdd-requirements', 'planner', routesWithBoth);
    expect(omittedCfg).toContain('T3 Code (active overrides local');
    expect(omittedCfg).toContain('Orca (overrides local; T3 wins');

    expect(renderOrchestratorNotes('sdd-commit', undefined, routesWithBoth, {
      orchestrator: 'auto',
      approvalConsensus: { enabled: true, phases: ['requirements', 'design', 'tasks'], t3Code: sampleT3Reviewers },
    })).toBe('');
  });

  describe('the notes of the code review gate', () => {
    const adviserT3: T3CodeConsensusReviewer = { name: 'sol-9', providerInstanceId: 'grok', model: 'grok-5-sol', options: { effort: 'high' } };
    const adviserOrca = { name: 'sol-9', agent: 'grok', model: 'grok-5-sol', effort: 'high' };
    const routes: ModelRoutes = { ...ROLE_MODEL_ROUTES, reviewer: { ...ROLE_MODEL_ROUTES.reviewer, t3Code: sampleT3, orca: sampleOrca } };
    const lines = (skill: string, config: OrchestratorConfig, roles = routes): string[] => renderOrchestratorNotes(skill, 'implementer', roles, config).split('\n').filter(Boolean);
    const escalation = { t3Code: adviserT3, orca: adviserOrca };

    it('gives sdd-implement the reviewer route with its dispatch value', () => {
      const [note, ...others] = lines('sdd-implement', { orchestrator: 't3-code' });
      expect(others).toEqual([]);
      expect(note).toMatch(/^Code review gate \(T3 Code active; else ignore\): /);
      for (const part of ['dispatch=ask-once (ask once/session)', 'target={"providerInstanceId":"claudeAgent","model":"claude-fable-5-2","options":{"effort":"high"}}', 'read-only', 'specialistDepth: 1', 'no retry', '../sdd-model-setup/references/review-rounds.md']) expect(note).toContain(part);
      const [orca] = lines('sdd-implement', { orchestrator: 'orca' });
      expect(orca).toMatch(/^Code review gate \(Orca active; else ignore\): /);
      expect(orca).toContain('target={"agent":"codex","model":"gpt-6.3-astra","effort":"xhigh"}');
    });

    it('shows inline as a question, because an inline review satisfies no gate', () => {
      expect(renderCodeReviewNote('T3 Code', { ...sampleT3, dispatch: 'inline' }, false)).toContain('dispatch=inline (ask once/session)');
      expect(renderCodeReviewNote('T3 Code', { ...sampleT3, dispatch: 'delegate' }, false)).toContain('dispatch=delegate (delegate directly)');
    });

    it('adds the escalation note only when the config names an adviser', () => {
      const all = lines('sdd-implement', { orchestrator: 'auto', codeReview: { escalation } });
      expect(all.map((line) => line.slice(0, line.indexOf(':')))).toEqual([
        'Code review gate (T3 Code active; else ignore)', 'Code review gate (Orca active; T3 wins; else ignore)', 'Escalation adviser (T3 Code active; else ignore)', 'Escalation adviser (Orca active; T3 wins; else ignore)',
      ]);
      expect(all[2]).toContain(JSON.stringify(adviserT3));
      expect(all[3]).toContain(JSON.stringify(adviserOrca));
      expect(lines('sdd-implement', { orchestrator: 'orca', codeReview: { escalation } }).at(-1)).toMatch(/^Escalation adviser \(Orca active; else ignore\)/);
      expect(lines('sdd-implement', { orchestrator: 'none', codeReview: { escalation } })).toEqual([]);
    });

    it.each(['sdd-requirements', 'sdd-design', 'sdd-tasks', 'sdd-review', 'simple-task'])('adds no gate note to %s', (skill) => {
      expect(lines(skill, { orchestrator: 'auto', codeReview: { escalation } })).toEqual([]);
    });

    it('keeps the fixed text of the code review note shorter than the fixed text of a role note', () => {
      const t3 = stripOnce(renderCodeReviewNote('T3 Code', { model: '', dispatch: 'delegate', isolation: 'shared' }, false), ['{"model":""}']);
      const orca = stripOnce(renderCodeReviewNote('Orca', { agent: '', dispatch: 'delegate', isolation: 'shared' }, true), ['{"agent":""}']);
      expect(bytes(t3)).toBeGreaterThan(100);
      expect(bytes(t3)).toBeLessThan(bytes(stripOnce(renderT3RoleNote('reviewer', { model: '', dispatch: 'delegate', isolation: 'shared' }, 'sdd-review'), ['{"model":""}'])));
      expect(bytes(orca)).toBeLessThan(bytes(renderOrcaRoleNote({ agent: '', dispatch: 'delegate', isolation: 'shared' }, true, 'sdd-review')));
    });

    it('keeps each note at or below 1,280 bytes for values of maximum length', () => {
      const id = 'a'.repeat(64);
      const options = Object.fromEntries([1, 2, 3, 4].map((index) => [`opt${index}${'_'.repeat(28)}`, 'v'.repeat(32)]));
      const name = 'r'.repeat(40);
      const notes = [
        renderCodeReviewNote('T3 Code', { providerInstanceId: id, driverKind: id, model: id, options, dispatch: 'inline', isolation: 'shared' }, false),
        renderCodeReviewNote('Orca', { agent: id, model: id, effort: 'e'.repeat(16), dispatch: 'ask-once', isolation: 'shared' }, true),
        renderEscalationNote('T3 Code', { name, providerInstanceId: id, driverKind: id, model: id, options }, false),
        renderEscalationNote('Orca', { name, agent: id, model: id, effort: 'e'.repeat(16) }, true),
      ];
      for (const note of notes) {
        expect(bytes(note)).toBeGreaterThan(200);
        expect(bytes(note)).toBeLessThanOrEqual(MAX_ROLE_NOTE_BYTES);
      }
    });
  });

  describe('fallback and time limit notes', () => {
    const { renderFallbackNote, renderTimeLimitNote } = orchestratorNotes as any;
    const t3Code = { name: 'neon-4', providerInstanceId: 'antigravity', model: 'gemini-4-neon', options: { thought_level: 'xhigh' } };
    const orca = { name: 'neon-4', agent: 'antigravity', model: 'gemini-4-neon' };
    const bytes = (value: string): number => Buffer.byteLength(value, 'utf8');
    const REVIEW_SKILLS = ['sdd-requirements', 'sdd-design', 'sdd-tasks', 'sdd-implement'];
    const own = (skill: string, config: OrchestratorConfig): string[] =>
      renderOrchestratorNotes(skill, undefined, ROLE_MODEL_ROUTES, config).split('\n').filter((line) => /^(?:Fallback reviewer|Reviewer time limit)/.test(line));

    it.each(REVIEW_SKILLS)('gives %s the fallback of each permitted orchestrator', (skill) => {
      const reviewRounds = { fallback: { t3Code, orca } };
      const [first, second, ...others] = own(skill, { orchestrator: 'auto', reviewRounds });
      expect(others).toEqual([]);
      expect(first).toMatch(/^Fallback reviewer \(T3 Code active; else ignore\): /);
      expect(second).toMatch(/^Fallback reviewer \(Orca active; T3 wins; else ignore\): /);
      for (const part of [JSON.stringify(t3Code), 'provider="antigravity"', '`fallback`', '`open` call of round 1', 'only with a handoff that a result names for it', 'no retry', 'review-rounds.md']) expect(first).toContain(part);
      expect(own(skill, { orchestrator: 't3-code', reviewRounds })).toEqual([first]);
      expect(own(skill, { orchestrator: 'orca', reviewRounds })).toEqual([expect.stringMatching(/^Fallback reviewer \(Orca active; else ignore\)/)]);
      expect(own(skill, { orchestrator: 'auto', reviewRounds: { fallback: { orca } } })).toEqual([expect.stringMatching(/^Fallback reviewer \(Orca active; else ignore\)/)]);
      expect(own(skill, { orchestrator: 'none', reviewRounds })).toEqual([]);
      expect(own(skill, { orchestrator: 'auto' })).toEqual([]);
    });

    it('gives each Skill its own time limit on every host', () => {
      for (const orchestrator of ['auto', 'none', 't3-code'] as const) {
        const limits = (skill: string, timeLimitMinutes: object) => own(skill, { orchestrator, reviewRounds: { timeLimitMinutes } });
        for (const skill of REVIEW_SKILLS) {
          const minutes = skill === 'sdd-implement' ? 60 : 20;
          expect(limits(skill, { spec: 20, code: 60 })).toEqual([expect.stringContaining(`\`timeLimitMinutes\`: ${minutes}`)]);
        }
        expect(limits('sdd-implement', { spec: 20 })).toEqual([]);
        expect(limits('sdd-design', { code: 60 })).toEqual([]);
        expect(limits('sdd-review', { spec: 20, code: 60 })).toEqual([]);
      }
    });

    it('keeps the note of the largest valid entry at or below 1,280 bytes', () => {
      const id = 'a'.repeat(64);
      const options = Object.fromEntries([1, 2, 3, 4].map((index) => [`opt${index}${'_'.repeat(28)}`, 'v'.repeat(32)]));
      for (const note of [
        renderFallbackNote('T3 Code', { name: 'r'.repeat(40), providerInstanceId: id, driverKind: id, model: id, options }, true),
        renderFallbackNote('Orca', { name: 'r'.repeat(40), agent: id, model: id, effort: 'e'.repeat(16) }, true),
      ]) {
        expect(bytes(note)).toBeGreaterThan(200);
        expect(bytes(note)).toBeLessThanOrEqual(MAX_ROLE_NOTE_BYTES);
      }
      expect(bytes(renderTimeLimitNote(180))).toBeLessThanOrEqual(200);
    });
  });
});
