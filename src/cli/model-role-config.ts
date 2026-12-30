import * as fs from 'fs';
import { isAlias, isMap, isScalar, isSeq, parseDocument, type Document } from 'yaml';
import { z } from 'zod';
import { redactTokens } from '../application/services/JevRedaction.js';
import { normalizeModel } from '../application/services/ReviewerIndependence.js';
import { MAX_TIME_LIMIT_MINUTES, MIN_TIME_LIMIT_MINUTES } from '../application/services/ReviewGateState.js';
import {
  CliUsageError,
  ROLE_MODEL_ROUTES,
  SKILL_AGENT_ROUTES,
  type AgentRole,
} from './install-target.js';
import {
  MAX_CONSENSUS_NOTE_BYTES,
  MAX_ROLE_NOTE_BYTES,
  renderCodeReviewNote,
  renderConsensusNote,
  renderEscalationNote,
  renderFallbackNote,
  renderOrcaRoleNote,
  renderT3RoleNote,
} from './tool-support/orchestrator-notes.js';

export { fallbackProvider } from './tool-support/orchestrator-notes.js';

export type OrchestratorMode = 'auto' | 'none' | 't3-code' | 'orca';
export type DispatchMode = 'inline' | 'delegate' | 'ask-once';
export type IsolationMode = 'shared' | 'worktree';
export type ApprovalConsensusPhase = 'requirements' | 'design' | 'tasks';

export interface T3CodeRoleRoute {
  providerInstanceId?: string;
  driverKind?: string;
  model: string;
  options?: Record<string, string | boolean>;
  dispatch: DispatchMode;
  isolation: IsolationMode;
}

export interface OrcaRoleRoute {
  agent: string;
  model?: string;
  effort?: string;
  dispatch: DispatchMode;
  isolation: IsolationMode;
}

export interface T3CodeConsensusReviewer {
  name: string;
  providerInstanceId?: string;
  driverKind?: string;
  model: string;
  options?: Record<string, string | boolean>;
}

export interface OrcaConsensusReviewer {
  name: string;
  agent: string;
  model?: string;
  effort?: string;
}

export interface ApprovalConsensusConfig {
  enabled: boolean;
  phases: readonly ApprovalConsensusPhase[];
  t3Code?: readonly T3CodeConsensusReviewer[];
  orca?: readonly OrcaConsensusReviewer[];
}

/** The third model that gives advice on an escalated code review, one for each orchestrator. */
export interface CodeReviewConfig {
  escalation: { t3Code?: T3CodeConsensusReviewer; orca?: OrcaConsensusReviewer };
}

/** The replacement for an unavailable reviewer, one for each orchestrator, and the time limits of a reviewer run. */
export interface ReviewRoundsConfig {
  fallback?: { t3Code?: T3CodeConsensusReviewer; orca?: OrcaConsensusReviewer };
  timeLimitMinutes?: { spec?: number; code?: number };
}

export interface OrchestratorConfig {
  orchestrator: OrchestratorMode;
  approvalConsensus?: ApprovalConsensusConfig;
  codeReview?: CodeReviewConfig;
  reviewRounds?: ReviewRoundsConfig;
}

export type ModelRoutes = Record<AgentRole, {
  taskClass: 'advisor' | 'implementation' | 'local';
  codex: { model: string; reasoningEffort: string };
  omp: { model: string; thinkingLevel: string };
  claudeCode: { model: string; effort: string };
  t3Code?: T3CodeRoleRoute;
  orca?: OrcaRoleRoute;
}>;

export interface LoadedModelConfig {
  routes: ModelRoutes;
  orchestratorConfig: OrchestratorConfig;
  warnings: readonly string[];
}

const DEFAULT_CONSENSUS_PHASES: readonly ApprovalConsensusPhase[] = ['requirements', 'design', 'tasks'];
const ASK_ONCE_ROLES: ReadonlySet<AgentRole> = new Set(['reviewer', 'security-auditor']);
const ORCH_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/;
const ORCA_EFFORT_REGEX = /^[a-z0-9_-]{1,16}$/;
const OPTION_KEY_REGEX = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const OPTION_VAL_REGEX = /^[A-Za-z0-9._-]{1,32}$/;
const REVIEWER_NAME_REGEX = /^[a-z0-9][a-z0-9._-]{0,39}$/;

const CREDENTIAL_SEGMENTS: ReadonlySet<string> = new Set([
  'key', 'token', 'secret', 'password', 'passwd',
  'credential', 'credentials', 'auth', 'pat', 'cookie', 'bearer',
]);
const JOINED_CREDENTIAL_SUFFIX = /(?:apikey|apitoken|authtoken|accesstoken|refreshtoken|clientsecret|privatekey|secretkey)$/;

const ALLOWED_DIAGNOSTIC_KEYS: ReadonlySet<string> = new Set([
  'orchestrator', 'modelRoles', 'approvalConsensus',
  'planner', 'architect', 'reviewer', 'security-auditor', 'implementer', 'tdd-guide',
  'codex', 'omp', 'claudeCode', 'model', 'effort',
  't3Code', 'orca', 'providerInstanceId', 'driverKind', 'options',
  'dispatch', 'isolation', 'agent', 'enabled', 'phases', 'name', 'codeReview', 'escalation',
  'reviewRounds', 'fallback', 'timeLimitMinutes', 'spec', 'code',
]);
const FORBIDDEN_YAML_KEYS: ReadonlySet<string> = new Set(['__proto__', 'prototype', 'constructor']);

function isCredentialOptionKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (CREDENTIAL_SEGMENTS.has(lower) || JOINED_CREDENTIAL_SUFFIX.test(lower)) return true;
  const normalized = key
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2');
  return normalized.split(/[_-]+/).some(segment => CREDENTIAL_SEGMENTS.has(segment.toLowerCase()));
}

function addReason(ctx: z.RefinementCtx, reason: string, path: (string | number)[] = []): void {
  ctx.addIssue({ code: z.ZodIssueCode.custom, path, params: { reason }, message: reason });
}

const orchIdSchema = z.string().superRefine((value, ctx) => {
  if (value.includes('..')) addReason(ctx, 'TRAVERSAL');
  else if (!ORCH_ID_REGEX.test(value)) ctx.addIssue({ code: z.ZodIssueCode.invalid_string, validation: 'regex' });
});

const optionValueSchema = z.union([
  z.boolean(),
  z.string().superRefine((value, ctx) => {
    if (value.includes('..')) addReason(ctx, 'TRAVERSAL');
    else if (!OPTION_VAL_REGEX.test(value)) ctx.addIssue({ code: z.ZodIssueCode.invalid_string, validation: 'regex' });
  }),
]);

const optionsSchema = z.record(z.string(), optionValueSchema).superRefine((record, ctx) => {
  const keys = Object.keys(record);
  if (keys.length > 4) ctx.addIssue({ code: z.ZodIssueCode.too_big, type: 'array', maximum: 4, inclusive: true });
  for (const key of keys) {
    if (isCredentialOptionKey(key)) addReason(ctx, 'CREDENTIAL_KEY', [key]);
    else if (!OPTION_KEY_REGEX.test(key)) ctx.addIssue({ code: z.ZodIssueCode.invalid_string, validation: 'regex', path: [key] });
  }
});

const dispatchSchema = z.enum(['inline', 'delegate', 'ask-once']);
const isolationSchema = z.enum(['shared', 'worktree']);

const t3RoleRouteSchema = z.object({
  providerInstanceId: orchIdSchema.optional(),
  driverKind: orchIdSchema.optional(),
  model: orchIdSchema,
  options: optionsSchema.optional(),
  dispatch: dispatchSchema.optional(),
  isolation: isolationSchema.optional(),
}).strict().superRefine((value, ctx) => {
  if (value.providerInstanceId === undefined && value.driverKind === undefined) {
    addReason(ctx, 'MISSING_PROVIDER');
  }
});

const orcaRoleRouteSchema = z.object({
  agent: orchIdSchema,
  model: orchIdSchema.optional(),
  effort: z.string().regex(ORCA_EFFORT_REGEX).optional(),
  dispatch: dispatchSchema.optional(),
  isolation: isolationSchema.optional(),
}).strict();

const reviewerNameSchema = z.string().superRefine((value, ctx) => {
  if (value === 'jev') addReason(ctx, 'RESERVED_NAME');
  else if (value.includes('..')) addReason(ctx, 'TRAVERSAL');
  else if (!REVIEWER_NAME_REGEX.test(value)) ctx.addIssue({ code: z.ZodIssueCode.invalid_string, validation: 'regex' });
});

const t3ConsensusReviewerSchema = z.object({
  name: reviewerNameSchema,
  providerInstanceId: orchIdSchema.optional(),
  driverKind: orchIdSchema.optional(),
  model: orchIdSchema,
  options: optionsSchema.optional(),
}).strict().superRefine((value, ctx) => {
  if (value.providerInstanceId === undefined && value.driverKind === undefined) {
    addReason(ctx, 'MISSING_PROVIDER');
  }
});

const orcaConsensusReviewerSchema = z.object({
  name: reviewerNameSchema,
  agent: orchIdSchema,
  model: orchIdSchema.optional(),
  effort: z.string().regex(ORCA_EFFORT_REGEX).optional(),
}).strict();

function uniqueReviewers(list: ReadonlyArray<{ name?: string }> | undefined, ctx: z.RefinementCtx, field: string): void {
  if (!list) return;
  const seen = new Set<string>();
  list.forEach((entry, index) => {
    if (!entry.name) return;
    if (seen.has(entry.name)) addReason(ctx, 'DUPLICATE_REVIEWER', [field, index, 'name']);
    seen.add(entry.name);
  });
}

const phaseSchema = z.enum(['requirements', 'design', 'tasks']);
const approvalConsensusSchema = z.object({
  enabled: z.boolean().optional(),
  phases: z.array(phaseSchema).min(1).max(3).optional(),
  t3Code: z.array(t3ConsensusReviewerSchema).min(1).max(4).optional(),
  orca: z.array(orcaConsensusReviewerSchema).min(1).max(4).optional(),
}).strict().superRefine((value, ctx) => {
  if (!value.t3Code?.length && !value.orca?.length) addReason(ctx, 'EMPTY_CONFIG');
  if (value.phases && new Set(value.phases).size !== value.phases.length) addReason(ctx, 'DUPLICATE_PHASE', ['phases']);
  uniqueReviewers(value.t3Code, ctx, 't3Code');
  uniqueReviewers(value.orca, ctx, 'orca');
});

/** One reviewer for each orchestrator; one of them is necessary. */
const namedReviewerSchema = z.object({
  t3Code: t3ConsensusReviewerSchema.optional(),
  orca: orcaConsensusReviewerSchema.optional(),
}).strict().superRefine((value, ctx) => {
  if (!value.t3Code && !value.orca) addReason(ctx, 'EMPTY_CONFIG');
});
const codeReviewSchema = z.object({ escalation: namedReviewerSchema }).strict();

const minutesSchema = z.number().int().min(MIN_TIME_LIMIT_MINUTES).max(MAX_TIME_LIMIT_MINUTES).optional();
const reviewRoundsSchema = z.object({
  fallback: namedReviewerSchema.optional(),
  timeLimitMinutes: z.object({ spec: minutesSchema, code: minutesSchema }).strict().superRefine((value, ctx) => {
    if (value.spec === undefined && value.code === undefined) addReason(ctx, 'EMPTY_CONFIG');
  }).optional(),
}).strict().superRefine((value, ctx) => {
  if (!value.fallback && !value.timeLimitMinutes) addReason(ctx, 'EMPTY_CONFIG');
});

// Preserve v7.0.0 legacy official-harness schemas unchanged.
const selectorSchema = z.string().regex(/^[^\s:]+\/[^\s:]+:(minimal|low|medium|high|xhigh|max)$/, 'expected provider/model:effort');
const claudeCodeSchema = z.union([
  z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/),
  z.object({
    model: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/).optional(),
    effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
  }).strict().superRefine((value, ctx) => {
    if (value.model === undefined && value.effort === undefined) addReason(ctx, 'MISSING_MODEL_OR_EFFORT');
  }),
]);

const roleSchema = z.union([
  selectorSchema,
  z.object({
    codex: selectorSchema.optional(),
    omp: selectorSchema.optional(),
    claudeCode: claudeCodeSchema.optional(),
    t3Code: t3RoleRouteSchema.optional(),
    orca: orcaRoleRouteSchema.optional(),
  }).strict(),
]);

const modelRolesSchema = z.object({
  planner: roleSchema.optional(),
  architect: roleSchema.optional(),
  reviewer: roleSchema.optional(),
  'security-auditor': roleSchema.optional(),
  implementer: roleSchema.optional(),
}).strict().superRefine((roles, ctx) => {
  for (const role of ['planner', 'architect', 'reviewer', 'security-auditor'] as const) {
    const entry = roles[role];
    if (!entry || typeof entry === 'string') continue;
    if (entry.t3Code?.isolation === 'worktree') addReason(ctx, 'WORKTREE_DISALLOWED', [role, 't3Code', 'isolation']);
    if (entry.orca?.isolation === 'worktree') addReason(ctx, 'WORKTREE_DISALLOWED', [role, 'orca', 'isolation']);
  }
});

const configSchema = z.object({
  orchestrator: z.enum(['auto', 'none', 't3-code', 'orca']).optional(),
  modelRoles: modelRolesSchema.optional(),
  approvalConsensus: approvalConsensusSchema.optional(),
  codeReview: codeReviewSchema.optional(),
  reviewRounds: reviewRoundsSchema.optional(),
}).strict().superRefine((value, ctx) => {
  if ([value.orchestrator, value.modelRoles, value.approvalConsensus, value.codeReview, value.reviewRounds].every((section) => section === undefined)) {
    addReason(ctx, 'EMPTY_CONFIG');
  }
  for (const orchestrator of ['t3Code', 'orca'] as const) {
    const name = value.reviewRounds?.fallback?.[orchestrator]?.name;
    if (name !== undefined && value.approvalConsensus?.[orchestrator]?.some((reviewer) => reviewer.name === name)) {
      addReason(ctx, 'DUPLICATE_REVIEWER', ['reviewRounds', 'fallback', orchestrator, 'name']);
    }
  }
  rejectTokens(value, ctx);
});

/** The routes go into the Skills as text, so no value can be a token with a known shape. */
function rejectTokens(value: unknown, ctx: z.RefinementCtx, path: (string | number)[] = []): void {
  if (typeof value === 'string' && redactTokens(value).count > 0) addReason(ctx, 'CREDENTIAL_VALUE', path);
  if (Array.isArray(value)) value.forEach((entry, index) => rejectTokens(entry, ctx, [...path, index]));
  else if (typeof value === 'object' && value !== null) for (const [key, entry] of Object.entries(value)) {
    rejectTokens(key, ctx, [...path, key]);
    rejectTokens(entry, ctx, [...path, key]);
  }
}

function formatDiagnosticKey(segment: string | number): string {
  if (typeof segment === 'number') return String(segment);
  return ALLOWED_DIAGNOSTIC_KEYS.has(segment) ? segment : '<key>';
}

function formatZodIssue(issue: z.ZodIssue): string {
  if (issue.code === z.ZodIssueCode.invalid_union) {
    const specific = issue.unionErrors
      .flatMap(err => err.issues)
      .filter(inner => inner.path.length > issue.path.length || inner.code !== z.ZodIssueCode.invalid_type);
    if (specific.length > 0) return specific.map(formatZodIssue).join('; ');
  }
  const pathText = issue.path.map(formatDiagnosticKey).join('.');
  const prefix = pathText ? `${pathText}: ` : '';
  if (issue.code === z.ZodIssueCode.unrecognized_keys) {
    const keys = issue.keys.map(formatDiagnosticKey).map(key => `"${key}"`).join(', ');
    return `${prefix}unrecognized key ${keys}`;
  }
  if (issue.code === z.ZodIssueCode.custom) {
    const reason = typeof issue.params?.reason === 'string' ? issue.params.reason : 'INVALID';
    return `${prefix}${reason}`;
  }
  return `${prefix}${issue.code}`;
}

function validateMapKeys(node: unknown, doc: Document): void {
  if (isSeq(node)) {
    for (const item of node.items) validateMapKeys(item, doc);
    return;
  }
  if (!isMap(node)) return;
  const seenKeys = new Set<string>();
  for (const pair of node.items) {
    const rawKey = pair.key;
    const resolved = isAlias(rawKey) ? rawKey.resolve(doc) : rawKey;
    if (!isScalar(resolved)) {
      throw new CliUsageError('Invalid model roles YAML: NON_STRING_KEY');
    }
    if (typeof resolved.value === 'symbol' && resolved.value.description === '<<' && !isAlias(rawKey)) {
      validateMapKeys(pair.value, doc);
      continue;
    }
    if (typeof resolved.value !== 'string') {
      throw new CliUsageError('Invalid model roles YAML: NON_STRING_KEY');
    }
    if (FORBIDDEN_YAML_KEYS.has(resolved.value)) {
      throw new CliUsageError('Invalid model roles YAML: FORBIDDEN_KEY');
    }
    if (seenKeys.has(resolved.value)) {
      throw new CliUsageError('Invalid model roles YAML: DUPLICATE_KEY');
    }
    seenKeys.add(resolved.value);
    validateMapKeys(pair.value, doc);
  }
}

function parseYamlSafely(source: string): unknown {
  const doc = parseDocument(source, { uniqueKeys: true, logLevel: 'silent' });
  if (doc.errors.length > 0) {
    const first = doc.errors[0];
    const line = first.linePos?.[0]?.line;
    throw new CliUsageError(`Invalid model roles YAML: ${first.code ?? 'PARSE_ERROR'}${line ? ` at line ${line}` : ''}`);
  }
  validateMapKeys(doc.contents, doc);
  try {
    return doc.toJS();
  } catch {
    throw new CliUsageError('Invalid model roles YAML: CONVERSION_ERROR');
  }
}

function selector(value: string): { model: string; reasoningEffort: string } {
  const separator = value.lastIndexOf(':');
  return { model: value.slice(0, separator), reasoningEffort: value.slice(separator + 1) };
}

function defaultDispatch(role: AgentRole): DispatchMode {
  return ASK_ONCE_ROLES.has(role) ? 'ask-once' : 'inline';
}

function resolveSingleRole(
  role: AgentRole,
  value: NonNullable<z.infer<typeof modelRolesSchema>[AgentRole]>,
): ModelRoutes[AgentRole] {
  const defaults = ROLE_MODEL_ROUTES[role];
  if (typeof value === 'string') {
    const parsed = selector(value);
    return {
      taskClass: defaults.taskClass,
      codex: { model: parsed.model.slice(parsed.model.indexOf('/') + 1), reasoningEffort: parsed.reasoningEffort },
      omp: { model: parsed.model, thinkingLevel: parsed.reasoningEffort },
      claudeCode: defaults.claudeCode,
    };
  }
  const codexRoute = value.codex === undefined ? undefined : selector(value.codex);
  const ompRoute = value.omp === undefined ? undefined : selector(value.omp);
  const t3 = value.t3Code as Omit<T3CodeRoleRoute, 'dispatch' | 'isolation'> & { dispatch?: DispatchMode; isolation?: IsolationMode } | undefined;
  const orca = value.orca as Omit<OrcaRoleRoute, 'dispatch' | 'isolation'> & { dispatch?: DispatchMode; isolation?: IsolationMode } | undefined;
  return {
    taskClass: defaults.taskClass,
    codex: codexRoute ? { model: codexRoute.model.slice(codexRoute.model.indexOf('/') + 1), reasoningEffort: codexRoute.reasoningEffort } : defaults.codex,
    omp: ompRoute ? { model: ompRoute.model, thinkingLevel: ompRoute.reasoningEffort } : defaults.omp,
    claudeCode: typeof value.claudeCode === 'string'
      ? { ...defaults.claudeCode, model: value.claudeCode }
      : { ...defaults.claudeCode, ...value.claudeCode },
    ...(t3 ? { t3Code: { ...t3, dispatch: t3.dispatch ?? defaultDispatch(role), isolation: t3.isolation ?? 'shared' } } : {}),
    ...(orca ? { orca: { ...orca, dispatch: orca.dispatch ?? defaultDispatch(role), isolation: orca.isolation ?? 'shared' } } : {}),
  };
}

function resolveRoleRoutes(parsedRoles: z.infer<typeof modelRolesSchema> | undefined): ModelRoutes {
  const routes: ModelRoutes = { ...ROLE_MODEL_ROUTES };
  if (!parsedRoles) return routes;
  for (const [roleKey, value] of Object.entries(parsedRoles)) {
    if (value !== undefined) routes[roleKey as AgentRole] = resolveSingleRole(roleKey as AgentRole, value);
  }
  return routes;
}

function resolveConsensus(parsed: z.infer<typeof approvalConsensusSchema> | undefined): ApprovalConsensusConfig | undefined {
  if (!parsed) return undefined;
  const t3Code = parsed.t3Code as readonly T3CodeConsensusReviewer[] | undefined;
  const orca = parsed.orca as readonly OrcaConsensusReviewer[] | undefined;
  return {
    enabled: parsed.enabled ?? true,
    phases: parsed.phases ?? DEFAULT_CONSENSUS_PHASES,
    ...(t3Code ? { t3Code } : {}),
    ...(orca ? { orca } : {}),
  };
}

type Harness = 'claudeCode' | 'codex' | 'omp';
const HARNESS_NAMES: Readonly<Record<Harness, string>> = { claudeCode: 'Claude Code', codex: 'Codex', omp: 'OMP' };
const ORCHESTRATOR_NAMES = { t3Code: 'T3 Code', orca: 'Orca' } as const;

/** Whether the file, and not a default, sets the model of a role on one harness. */
function fileSetsModel(roles: z.infer<typeof modelRolesSchema> | undefined, role: AgentRole, harness: Harness): boolean {
  const value = roles?.[role];
  // A selector string sets Codex and OMP only.
  if (value === undefined || typeof value === 'string') return value !== undefined && harness !== 'claudeCode';
  if (harness !== 'claudeCode') return value[harness] !== undefined;
  return typeof value.claudeCode === 'string' || value.claudeCode?.model !== undefined;
}

/** One warning for each author role whose reviewer has the same model, so that its review would not be independent. */
function collectSameModelWarnings(routes: ModelRoutes, roles: z.infer<typeof modelRolesSchema> | undefined, consensus: ApprovalConsensusConfig | undefined): string[] {
  const warnings: string[] = [];
  const compare = (host: string, author: string, authorModel: string | undefined, reviewer: string, reviewerModel: string | undefined): void => {
    if (authorModel === undefined || reviewerModel === undefined || normalizeModel(authorModel) !== normalizeModel(reviewerModel)) return;
    warnings.push(`${host}: ${author} and ${reviewer} use the same model, so the review is not independent. Set another model for one of them.`);
  };
  for (const harness of ['claudeCode', 'codex', 'omp'] as const) {
    for (const author of ['planner', 'architect', 'implementer'] as const) {
      if (fileSetsModel(roles, author, harness) || fileSetsModel(roles, 'reviewer', harness)) {
        compare(HARNESS_NAMES[harness], author, routes[author][harness].model, 'reviewer', routes.reviewer[harness].model);
      }
    }
  }
  for (const orchestrator of ['t3Code', 'orca'] as const) {
    const host = ORCHESTRATOR_NAMES[orchestrator];
    for (const author of ['planner', 'architect'] as const) {
      for (const { name, model } of consensus?.[orchestrator] ?? []) compare(host, author, routes[author][orchestrator]?.model, `the consensus reviewer ${name}`, model);
    }
    compare(host, 'implementer', routes.implementer[orchestrator]?.model, 'reviewer', routes.reviewer[orchestrator]?.model);
  }
  return warnings;
}

/** One warning for each route and each consensus reviewer whose model prevents the fallback of the same orchestrator. */
function collectFallbackWarnings(routes: ModelRoutes, { approvalConsensus, reviewRounds }: OrchestratorConfig): string[] {
  return (['t3Code', 'orca'] as const).flatMap((orchestrator) => {
    const model = reviewRounds?.fallback?.[orchestrator]?.model;
    if (model === undefined) return [];
    const others = [
      ...(['planner', 'architect', 'implementer', 'reviewer'] as const).map((role) => ({ who: role as string, model: routes[role][orchestrator]?.model })),
      ...(approvalConsensus?.[orchestrator] ?? []).map((reviewer) => ({ who: `the consensus reviewer ${reviewer.name}`, model: reviewer.model })),
    ];
    return others.filter((other) => other.model !== undefined && normalizeModel(other.model) === normalizeModel(model)).map(({ who }) =>
      `${ORCHESTRATOR_NAMES[orchestrator]}: ${who} and the fallback reviewer use the same model. The fallback cannot run while this model is an author or stays an active reviewer.`);
  });
}

function collectWarnings(routes: ModelRoutes, orchestratorConfig: OrchestratorConfig): string[] {
  const warnings: string[] = [];
  const { orchestrator, approvalConsensus } = orchestratorConfig;
  const roleValues = Object.values(routes);

  if (orchestrator === 't3-code') {
    const hasT3 = roleValues.some(r => r.t3Code !== undefined) || Boolean(approvalConsensus?.enabled && approvalConsensus.t3Code?.length);
    if (!hasT3) warnings.push('orchestrator is set to "t3-code", but no role or enabled approvalConsensus defines a t3Code route.');
  }
  if (orchestrator === 'orca') {
    const hasOrca = roleValues.some(r => r.orca !== undefined) || Boolean(approvalConsensus?.enabled && approvalConsensus.orca?.length);
    if (!hasOrca) warnings.push('orchestrator is set to "orca", but no role or enabled approvalConsensus defines an orca route.');
  }
  const allReviewers = [...(approvalConsensus?.t3Code ?? []), ...(approvalConsensus?.orca ?? [])];
  if (allReviewers.some(reviewer => reviewer.name === 'agy')) {
    warnings.push('approvalConsensus reviewer name "agy" collides with headless agy sidecars and default approval.reviewers; choose a distinct name.');
  }
  return warnings;
}

export function assertNoteBytes(place: string, note: string | undefined, cap: number): void {
  const length = Buffer.byteLength(note ?? '', 'utf8');
  if (length > cap) throw new CliUsageError(`Invalid model roles file: ${place} exceeds ${cap} bytes (${length} bytes).`);
}

/** The notes of the code review gate and of the fallback. A reviewer entry with a longer note fails at load. */
function assertGateNoteBytes(reviewer: ModelRoutes['reviewer'], { orchestrator, codeReview, reviewRounds }: OrchestratorConfig, cap: number): void {
  const auto = orchestrator === 'auto';
  const { t3Code, orca } = codeReview?.escalation ?? {};
  const { t3Code: t3Fallback, orca: orcaFallback } = reviewRounds?.fallback ?? {};
  const notes: Array<[string, string | undefined]> = [
    ['modelRoles.reviewer.t3Code (code review)', reviewer.t3Code && renderCodeReviewNote('T3 Code', reviewer.t3Code, false)],
    ['modelRoles.reviewer.orca (code review)', reviewer.orca && renderCodeReviewNote('Orca', reviewer.orca, auto && reviewer.t3Code !== undefined)],
    ['codeReview.escalation.t3Code', t3Code && renderEscalationNote('T3 Code', t3Code, false)],
    ['codeReview.escalation.orca', orca && renderEscalationNote('Orca', orca, auto && t3Code !== undefined)],
    ['reviewRounds.fallback.t3Code', t3Fallback && renderFallbackNote('T3 Code', t3Fallback, false)],
    ['reviewRounds.fallback.orca', orcaFallback && renderFallbackNote('Orca', orcaFallback, auto && t3Fallback !== undefined)],
  ];
  for (const [place, note] of notes) assertNoteBytes(place, note, cap);
}

export function assertOrchestratorNoteBytes(
  routes: ModelRoutes,
  orchestratorConfig: OrchestratorConfig,
  caps: { role: number; consensus: number } = { role: MAX_ROLE_NOTE_BYTES, consensus: MAX_CONSENSUS_NOTE_BYTES },
): void {
  const { orchestrator, approvalConsensus } = orchestratorConfig;
  for (const [skillName, role] of Object.entries(SKILL_AGENT_ROUTES)) {
    const roleRoute = routes[role];
    if (roleRoute.t3Code) {
      const len = Buffer.byteLength(renderT3RoleNote(role, roleRoute.t3Code, skillName), 'utf8');
      if (len > caps.role) {
        throw new CliUsageError(`Invalid model roles file: modelRoles.${role}.t3Code (${skillName}) exceeds ${caps.role} bytes (${len} bytes).`);
      }
    }
    if (roleRoute.orca) {
      const hasT3 = orchestrator === 'auto' && roleRoute.t3Code !== undefined;
      const len = Buffer.byteLength(renderOrcaRoleNote(roleRoute.orca, hasT3, skillName), 'utf8');
      if (len > caps.role) {
        throw new CliUsageError(`Invalid model roles file: modelRoles.${role}.orca (${skillName}) exceeds ${caps.role} bytes (${len} bytes).`);
      }
    }
  }
  assertGateNoteBytes(routes.reviewer, orchestratorConfig, caps.role);
  if (!approvalConsensus) return;
  for (const phase of approvalConsensus.phases) {
    if (approvalConsensus.t3Code?.length) {
      const len = Buffer.byteLength(renderConsensusNote('T3 Code', phase, approvalConsensus.t3Code, false), 'utf8');
      if (len > caps.consensus) {
        throw new CliUsageError(`Invalid model roles file: approvalConsensus.t3Code (${phase}) exceeds ${caps.consensus} bytes (${len} bytes).`);
      }
    }
    if (approvalConsensus.orca?.length) {
      const hasT3 = orchestrator === 'auto' && Boolean(approvalConsensus.t3Code?.length);
      const len = Buffer.byteLength(renderConsensusNote('Orca', phase, approvalConsensus.orca, hasT3), 'utf8');
      if (len > caps.consensus) {
        throw new CliUsageError(`Invalid model roles file: approvalConsensus.orca (${phase}) exceeds ${caps.consensus} bytes (${len} bytes).`);
      }
    }
  }
}

export function loadModelConfig(file: string): LoadedModelConfig {
  let source: string;
  try {
    source = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new CliUsageError(`Cannot read model roles file ${file}: ${String(error)}`);
  }
  const raw = parseYamlSafely(source);
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    throw new CliUsageError(`Invalid model roles file: ${parsed.error.issues.map(formatZodIssue).join('; ')}`);
  }
  const routes = resolveRoleRoutes(parsed.data.modelRoles);
  const orchestratorConfig: OrchestratorConfig = {
    orchestrator: parsed.data.orchestrator ?? 'auto',
    ...(parsed.data.approvalConsensus ? { approvalConsensus: resolveConsensus(parsed.data.approvalConsensus) } : {}),
    ...(parsed.data.codeReview ? { codeReview: parsed.data.codeReview as CodeReviewConfig } : {}),
    ...(parsed.data.reviewRounds ? { reviewRounds: parsed.data.reviewRounds as ReviewRoundsConfig } : {}),
  };
  assertOrchestratorNoteBytes(routes, orchestratorConfig);
  const warnings = [...collectWarnings(routes, orchestratorConfig), ...collectSameModelWarnings(routes, parsed.data.modelRoles, orchestratorConfig.approvalConsensus), ...collectFallbackWarnings(routes, orchestratorConfig)];
  return { routes, orchestratorConfig, warnings };
}

export function loadModelRoutes(file: string): ModelRoutes {
  return loadModelConfig(file).routes;
}
