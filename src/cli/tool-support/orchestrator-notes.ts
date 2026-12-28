import type { AgentRole } from '../install-target.js';
import type {
  ApprovalConsensusPhase,
  DispatchMode,
  ModelRoutes,
  OrcaConsensusReviewer,
  OrcaRoleRoute,
  OrchestratorConfig,
  T3CodeConsensusReviewer,
  T3CodeRoleRoute,
} from '../model-role-config.js';

export const MAX_FIXED_TEMPLATE_BYTES = 560;
export const MAX_ROLE_NOTE_BYTES = 1_280;
export const MAX_CONSENSUS_NOTE_BYTES = 1_600;

export const T3_ROLE_MAP: Readonly<Record<AgentRole, string>> = {
  planner: 'research',
  architect: 'design',
  reviewer: 'review',
  'security-auditor': 'review',
  implementer: 'implementation',
};

export const PHASE_SKILLS: Readonly<Record<string, ApprovalConsensusPhase>> = {
  'sdd-requirements': 'requirements',
  'sdd-design': 'design',
  'sdd-tasks': 'tasks',
};

export const DISPATCH_POLICY: Readonly<Record<DispatchMode, string>> = {
  'ask-once': 'ask once/session',
  delegate: 'delegate directly',
  inline: 'inline unless asked',
};

function buildT3Target(route: {
  providerInstanceId?: string;
  driverKind?: string;
  model: string;
  options?: Record<string, string | boolean>;
}): Record<string, unknown> {
  const target: Record<string, unknown> = {};
  if (route.providerInstanceId !== undefined) target.providerInstanceId = route.providerInstanceId;
  if (route.driverKind !== undefined) target.driverKind = route.driverKind;
  target.model = route.model;
  if (route.options && Object.keys(route.options).length > 0) target.options = route.options;
  return target;
}

export function renderT3RoleNote(role: AgentRole, route: T3CodeRoleRoute, skillName: string): string {
  const implSuffix = skillName === 'sdd-implement'
    ? '; verified evidence(status): parent serial; self-reported 2+ slices=worktree'
    : skillName === 'simple-task'
      ? '; 2+ slices=worktree'
      : '';
  const targetJson = JSON.stringify(buildT3Target(route));
  return `T3 Code (active overrides local; else ignore): policy=${DISPATCH_POLICY[route.dispatch]}; verify orchestrator_capabilities(canRunChildTask/canRunCrossProviderChildTask/constraints/model/options) once/thread; delegate_task(role=${T3_ROLE_MAP[role]},isolation=${route.isolation},target=${targetJson}); task: specialistDepth: 1, <=2,048 est. tokens(summary/decisions/paths|ref/evidence/blockers), no raw diffs/.spec/sdd-mcp; report t3-delegate/target/isolation/fallbacks; stop on error, no silent fallback${implSuffix}. Read ../sdd-model-setup/REFERENCE.md when active.`;
}

export function renderOrcaRoleNote(route: OrcaRoleRoute, hasT3Sibling: boolean, skillName: string): string {
  const autoNote = hasT3Sibling ? '; T3 wins' : '';
  const implSuffix = skillName === 'sdd-implement'
    ? '; verified(status): parent serial; self-reported 2+ slices=worktree'
    : skillName === 'simple-task'
      ? '; 2+ slices=worktree'
      : '';
  const routeParts = [`agent=${route.agent}`];
  if (route.model !== undefined) routeParts.push(`model=${route.model}`);
  if (route.effort !== undefined) routeParts.push(`effort=${route.effort}`);
  routeParts.push(`isolation=${route.isolation}`);
  return `Orca (overrides local${autoNote}; probe fail=ignore): CLI ORCA_CLI_COMMAND->orca-dev(ORCA_DEV_REPO_ROOT)->orca-ide(non-Orca Linux; no bare orca)->orca, reuse/stop on active error; run "<ORCA> skills get orchestration"; policy=${DISPATCH_POLICY[route.dispatch]}; 1 worker(${routeParts.join(',')}); specialistDepth: 1, <=2,048 tokens(summary/decisions/paths|ref/evidence/blockers), no raw diffs/.spec/sdd-mcp; report orca-worker/route/fallbacks, no silent fallback${implSuffix}. Read ../sdd-model-setup/REFERENCE.md when active.`;
}

export function renderConsensusNote(
  orchestratorLabel: 'T3 Code' | 'Orca',
  phase: ApprovalConsensusPhase,
  reviewers: readonly (T3CodeConsensusReviewer | OrcaConsensusReviewer)[],
  hasT3Sibling: boolean,
): string {
  const autoNote = orchestratorLabel === 'Orca' && hasT3Sibling ? '; T3 wins' : '';
  const tasksNote = phase === 'tasks' ? '; test-case review human-only' : '';
  const reviewersJson = JSON.stringify(reviewers);
  return `Consensus (${orchestratorLabel} active${autoNote}; else ignore): verify availability, dispatch all parallel read-only(isolation=shared, specialistDepth: 1) on ${phase} rev+sha256: ${reviewersJson}. Check JSON(reviewer/phase/revision/artifact_sha256/verdict:"approve"/blockingFindings:[]); no inline self-review; report each provider+model. Unanimous parent+reviewers+delegated-reviewer(explicit approval.reviewers)->parent writes review/<name>-${phase}-r<rev>.json verbatim & calls sdd-approve(first); else ask human${tasksNote}. Read ../sdd-model-setup/REFERENCE.md when active.`;
}

function appendRoleNotes(
  notes: string[],
  skillName: string,
  role: AgentRole | undefined,
  routes: ModelRoutes,
  allowT3: boolean,
  allowOrca: boolean,
): void {
  if (role === undefined) return;
  const roleRoute = routes[role];
  const hasT3 = allowT3 && roleRoute.t3Code !== undefined;
  if (hasT3 && roleRoute.t3Code) {
    notes.push(renderT3RoleNote(role, roleRoute.t3Code, skillName));
  }
  if (allowOrca && roleRoute.orca) {
    notes.push(renderOrcaRoleNote(roleRoute.orca, hasT3, skillName));
  }
}

function appendConsensusNotes(
  notes: string[],
  skillName: string,
  approvalConsensus: OrchestratorConfig['approvalConsensus'],
  allowT3: boolean,
  allowOrca: boolean,
): void {
  const phase = PHASE_SKILLS[skillName];
  if (!phase || !approvalConsensus?.enabled || !approvalConsensus.phases.includes(phase)) return;
  const hasT3Consensus = allowT3 && Boolean(approvalConsensus.t3Code?.length);
  if (hasT3Consensus && approvalConsensus.t3Code) {
    notes.push(renderConsensusNote('T3 Code', phase, approvalConsensus.t3Code, false));
  }
  if (allowOrca && approvalConsensus.orca?.length) {
    notes.push(renderConsensusNote('Orca', phase, approvalConsensus.orca, hasT3Consensus));
  }
}

export function renderOrchestratorNotes(
  skillName: string,
  role: AgentRole | undefined,
  routes: ModelRoutes,
  orchestratorConfig: OrchestratorConfig = { orchestrator: 'auto' },
): string {
  const { orchestrator, approvalConsensus } = orchestratorConfig;
  if (orchestrator === 'none') return '';

  const allowT3 = orchestrator === 'auto' || orchestrator === 't3-code';
  const allowOrca = orchestrator === 'auto' || orchestrator === 'orca';
  const notes: string[] = [];
  appendRoleNotes(notes, skillName, role, routes, allowT3, allowOrca);
  appendConsensusNotes(notes, skillName, approvalConsensus, allowT3, allowOrca);
  return notes.join('\n');
}
