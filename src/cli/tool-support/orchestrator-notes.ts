import type { AgentRole } from '../install-target.js';
import type {
  ApprovalConsensusPhase,
  DispatchMode,
  ModelRoutes,
  OrcaConsensusReviewer,
  OrcaRoleRoute,
  OrchestratorConfig,
  ReviewRoundsConfig,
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

const REVIEW_RULES = 'Read ../sdd-model-setup/references/review-rounds.md when active.';

/** The reviewer route for the code review gate of `sdd-implement`. An inline review satisfies no gate, so `inline` asks. */
export function renderCodeReviewNote(label: 'T3 Code' | 'Orca', route: T3CodeRoleRoute | OrcaRoleRoute, hasT3Sibling: boolean): string {
  const target = 'agent' in route
    ? { agent: route.agent, ...(route.model === undefined ? {} : { model: route.model }), ...(route.effort === undefined ? {} : { effort: route.effort }) }
    : buildT3Target(route);
  const policy = route.dispatch === 'delegate' ? DISPATCH_POLICY.delegate : DISPATCH_POLICY['ask-once'];
  return `Code review gate (${label} active${hasT3Sibling ? '; T3 wins' : ''}; else ignore): reviewer dispatch=${route.dispatch} (${policy}); 1 read-only run (specialistDepth: 1) with the handoff unchanged, target=${JSON.stringify(target)}; report provider+model, no retry. ${REVIEW_RULES}`;
}

/** The third model for the advice on an escalated code review. */
export function renderEscalationNote(label: 'T3 Code' | 'Orca', adviser: T3CodeConsensusReviewer | OrcaConsensusReviewer, hasT3Sibling: boolean): string {
  return `Escalation adviser (${label} active${hasT3Sibling ? '; T3 wins' : ''}; else ignore): only after the human asks for third-model advice, 1 read-only run (specialistDepth: 1) with the handoff unchanged: ${JSON.stringify(adviser)}; no retry. ${REVIEW_RULES}`;
}

/** The provider that the parent sends to the runtime for a reviewer entry. */
export function fallbackProvider(entry: T3CodeConsensusReviewer | OrcaConsensusReviewer): string {
  return 'agent' in entry ? entry.agent : (entry.providerInstanceId ?? entry.driverKind) as string;
}

/** The one replacement that the user approved in advance for an unavailable reviewer. */
export function renderFallbackNote(label: 'T3 Code' | 'Orca', entry: T3CodeConsensusReviewer | OrcaConsensusReviewer, hasT3Sibling: boolean): string {
  return `Fallback reviewer (${label} active${hasT3Sibling ? '; T3 wins' : ''}; else ignore): ${JSON.stringify(entry)}. Send it as \`fallback\` (name, provider="${fallbackProvider(entry)}", model) in the \`open\` call of round 1. Start it only with a handoff that a result names for it, read-only (specialistDepth: 1), no retry. ${REVIEW_RULES}`;
}

export const renderTimeLimitNote = (minutes: number): string =>
  `Reviewer time limit: send \`timeLimitMinutes\`: ${minutes} in the \`open\` call of round 1.`;

/** The Skills that run review rounds: three spec phases and the code review gate. */
function appendReviewRoundNotes(notes: string[], skillName: string, { fallback }: ReviewRoundsConfig, allowT3: boolean, allowOrca: boolean): void {
  if (!isReviewSkill(skillName)) return;
  const [t3Entry, orcaEntry] = [allowT3 ? fallback?.t3Code : undefined, allowOrca ? fallback?.orca : undefined];
  if (t3Entry) notes.push(renderFallbackNote('T3 Code', t3Entry, false));
  if (orcaEntry) notes.push(renderFallbackNote('Orca', orcaEntry, t3Entry !== undefined));
}

const isReviewSkill = (skillName: string): boolean => skillName === 'sdd-implement' || PHASE_SKILLS[skillName] !== undefined;

/** The limit applies on every host, so it does not depend on an orchestrator. */
function timeLimitNote(skillName: string, limits: ReviewRoundsConfig['timeLimitMinutes']): string {
  const minutes = skillName === 'sdd-implement' ? limits?.code : limits?.spec;
  return isReviewSkill(skillName) && minutes !== undefined ? renderTimeLimitNote(minutes) : '';
}

/** Only `sdd-implement` runs the code review gate. */
function appendGateNotes(
  notes: string[],
  skillName: string,
  { t3Code, orca }: ModelRoutes['reviewer'],
  escalation: NonNullable<OrchestratorConfig['codeReview']>['escalation'] | undefined,
  allowT3: boolean,
  allowOrca: boolean,
): void {
  if (skillName !== 'sdd-implement') return;
  const [t3Route, orcaRoute] = [allowT3 ? t3Code : undefined, allowOrca ? orca : undefined];
  if (t3Route) notes.push(renderCodeReviewNote('T3 Code', t3Route, false));
  if (orcaRoute) notes.push(renderCodeReviewNote('Orca', orcaRoute, t3Route !== undefined));
  const [t3Adviser, orcaAdviser] = [allowT3 ? escalation?.t3Code : undefined, allowOrca ? escalation?.orca : undefined];
  if (t3Adviser) notes.push(renderEscalationNote('T3 Code', t3Adviser, false));
  if (orcaAdviser) notes.push(renderEscalationNote('Orca', orcaAdviser, t3Adviser !== undefined));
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
  const { orchestrator, approvalConsensus, codeReview, reviewRounds } = orchestratorConfig;
  const limitNote = timeLimitNote(skillName, reviewRounds?.timeLimitMinutes);
  if (orchestrator === 'none') return limitNote;

  const allowT3 = orchestrator === 'auto' || orchestrator === 't3-code';
  const allowOrca = orchestrator === 'auto' || orchestrator === 'orca';
  const notes: string[] = [];
  appendRoleNotes(notes, skillName, role, routes, allowT3, allowOrca);
  appendConsensusNotes(notes, skillName, approvalConsensus, allowT3, allowOrca);
  appendGateNotes(notes, skillName, routes.reviewer, codeReview?.escalation, allowT3, allowOrca);
  appendReviewRoundNotes(notes, skillName, reviewRounds ?? {}, allowT3, allowOrca);
  if (limitNote) notes.push(limitNote);
  return notes.join('\n');
}
