/** A copy of the reader of `ReviewGateState.ts` of version 7.2.1. Only tests import it: it shows what that version does with a newer state. */
import { z } from 'zod';
import { parseTreeBinding } from '../../../../application/services/TreeBindingCodec';
import { GovernanceError } from '../../../../application/services/WorkflowErrors';

/**
 * The state of the review rounds and the completion gates, under the one top-level key `review_gates` of
 * `spec.json`. A feature is gated only when the key is present. The key is additive: `schema_version` stays 5,
 * and a 7.1.0 runtime copies the key when it rewrites the file.
 *
 * This module owns the shape and the revision rule. `ReviewCycle` owns the transitions.
 */

export const REVIEW_TYPES = ['requirements', 'design', 'tasks', 'code'] as const;
export type ReviewType = (typeof REVIEW_TYPES)[number];

export const CYCLE_STATES = ['not-started', 'in-review', 'awaiting-choice', 'consensus', 'escalated', 'human-decided'] as const;
export type CycleState = (typeof CYCLE_STATES)[number];

export const REVIEWER_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const count = z.number().int().nonnegative();
const reviewerName = z.string().regex(REVIEWER_NAME_PATTERN);
/** A change identity, `unavailable`, or the revision number of a spec phase. */
const contentId = z.string().min(1).max(100);
/** `<revision>:<artifact SHA-256>` for a spec phase, `<change identity>#<epoch>` for code. */
const subjectKey = z.string().min(1).max(120);
const findingId = z.string().regex(/^[FH][1-9]\d{0,5}$/);

const reviewerSchema = z.object({
  name: reviewerName,
  provider: z.string().min(1).max(100).optional(),
  model: z.string().min(1).max(200),
  status: z.enum(['active', 'replaced', 'dropped']),
  /** The last round with a valid verdict of this reviewer; 0 when there is none. */
  last_verdict_round: count,
}).strict();

const findingSchema = z.object({
  by: z.string().min(1).max(40),
  owner: z.string().min(1).max(40),
  /** The class of a spec finding, the severity of a code finding, or `directed` for a change that the human directed. */
  kind: z.enum(['blocking', 'suggestion', 'critical', 'important', 'minor', 'directed']),
  state: z.enum(['open', 'resolved', 'withdrawn', 'overruled', 'accept-risk', 'false-positive', 'required', 'fixed', 'noted']),
  round: count,
  /** Order and content of the latest record that defines the open work. */
  since: count,
  base: contentId,
  behavioral: z.literal(true).optional(),
  response: z.enum(['fixed', 'disputed', 'applied', 'declined', 'listed']).optional(),
  /** The runtime could not prove a change for this fix, so the human confirms it. */
  unproven: z.literal(true).optional(),
}).strict();

const fixRunSchema = z.object({ order: count, identity: contentId, argv_sha256: z.string().regex(SHA256) }).strict();
const fixSchema = z.object({ red: fixRunSchema.optional(), green: fixRunSchema.optional(), check: fixRunSchema.optional() }).strict();

export const EVENT_KINDS = ['input', 'changes', 'verdicts', 'choice', 'decision', 'advice-input', 'advice', 'confirm', 'respond', 'fix', 'start'] as const;
export type ReviewEventKind = (typeof EVENT_KINDS)[number];

const eventSchema = z.object({
  n: count.min(1),
  kind: z.enum(EVENT_KINDS),
  file: z.string().regex(/^review\/rounds\/[a-z0-9-]{1,100}\.json$/),
  sha256: z.string().regex(SHA256),
}).strict();

const cycleSchema = z.object({
  cycle: count.min(1),
  state: z.enum(CYCLE_STATES),
  rounds: count.max(5),
  round_open: z.boolean(),
  /** The subject key of the last round. */
  subject: subjectKey.optional(),
  author_models: z.array(z.string().min(1).max(200)),
  reviewers: z.array(reviewerSchema),
  approvals: z.record(reviewerName, subjectKey),
  findings: z.record(findingId, findingSchema),
  fixes: z.record(findingId, fixSchema),
  /** The reviewers of the open round: dispatched, and excluded because they are not independent. */
  dispatched: z.array(reviewerName).optional(),
  excluded: z.array(reviewerName).optional(),
  /** The reviewers for which the human must make a choice. */
  unavailable: z.array(reviewerName).optional(),
  escalation: z.enum(['round-limit', 'stopped', 'human-choice', 'subject-changed']).optional(),
  advice: z.enum(['none', 'reserved', 'recorded', 'failed', 'interrupted']),
  confirmation: z.object({ subject: subjectKey, order: count, implementation_revision: count }).strict().optional(),
  abandoned: z.literal(true).optional(),
  events: z.array(eventSchema),
}).strict();

const passSchema = z.object({
  argv: z.array(z.string().min(1).max(4_096)).min(1).max(64),
  subject: subjectKey,
  order: count,
  implementation_revision: count,
  exit_code: z.literal(0).optional(),
  output_sha256: z.string().regex(SHA256).optional(),
  duration_ms: count.optional(),
  output_excerpt: z.string().max(8_192).optional(),
  source: z.enum(['engine', 'caller']).optional(),
}).strict();

const gatesSchema = z.object({
  version: z.literal(1),
  revision: count,
  last_action: count,
  cycles: z.object({
    requirements: z.array(cycleSchema).optional(),
    design: z.array(cycleSchema).optional(),
    tasks: z.array(cycleSchema).optional(),
    code: z.array(cycleSchema).optional(),
  }).strict(),
  /** The tree at the start of the implementation, in the persisted form of `TreeBindingCodec`. */
  feature_start: z.record(z.string(), z.unknown()).optional(),
  observed: z.object({
    identity: contentId, command_sha256: z.string().regex(SHA256).optional(), epoch: count.min(1),
  }).strict().optional(),
  regression: z.object({ pass: passSchema.optional(), failed_runs: count }).strict().optional(),
  completed: z.object({
    identity: contentId,
    regression: z.enum(['passed', 'not-applicable']),
    code_review: z.enum(['consensus', 'human']),
    at: z.string().max(40).optional(),
  }).strict().optional(),
}).strict();

export type ReviewGates = z.infer<typeof gatesSchema>;
export type ReviewCycleRecord = z.infer<typeof cycleSchema>;
export type CycleReviewer = z.infer<typeof reviewerSchema>;
export type CycleFinding = z.infer<typeof findingSchema>;
export type CycleFix = z.infer<typeof fixSchema>;
export type FixRun = z.infer<typeof fixRunSchema>;
export type ReviewEventEntry = z.infer<typeof eventSchema>;
export type RegressionPass = z.infer<typeof passSchema>;

/** The state that marks a new feature as gated. */
export function initialReviewGates(): ReviewGates {
  return { version: 1, revision: 0, last_action: 0, cycles: {} };
}

/** Reads the persisted key. The result has the key order of the schema, so a rewrite is byte-stable. */
export function parseReviewGates(value: unknown): ReviewGates {
  const version = typeof value === 'object' && value !== null ? (value as Record<string, unknown>).version : undefined;
  if (version !== undefined && version !== 1) {
    throw new GovernanceError('StateInvariantViolation', `review_gates version ${JSON.stringify(version)} is not supported. Use the runtime version that wrote this feature.`);
  }
  const parsed = gatesSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new GovernanceError('StateInvariantViolation', `review_gates.${issue?.path.join('.') ?? ''} is invalid. Restore a known state of spec.json.`);
  }
  const gates = parsed.data;
  if (gates.last_action > gates.revision) {
    throw new GovernanceError('StateInvariantViolation', 'review_gates.last_action is higher than review_gates.revision. Restore a known state of spec.json.');
  }
  if (gates.feature_start) parseTreeBinding(gates.feature_start, 'review_gates.feature_start');
  return gates;
}

/** The gates of a gated feature. A new tool call on every other feature stops here, before any write. */
export function requireReviewGates(spec: { readonly review_gates?: ReviewGates }): ReviewGates {
  if (!spec.review_gates) {
    throw new GovernanceError('GateNotApplicable', 'This feature started before review rounds existed, so its reviews follow the earlier rules. Continue with the phase Skill.');
  }
  return spec.review_gates;
}

/**
 * Accepts a caller that knows the latest action. An observation that status saved in between raises the revision
 * and not `last_action`, so it does not make a running call fail; a repeated call does fail.
 */
export function assertGateRevision(gates: ReviewGates, expected: number | undefined): void {
  if (expected === undefined) throw new GovernanceError('InvalidParams', 'expectedGateRevision is required. Use the gate revision of the last result or of status.');
  if (!Number.isInteger(expected) || expected < gates.last_action || expected > gates.revision) {
    throw new GovernanceError('RevisionConflict', `Gate revision ${expected} is stale; the current one is ${gates.revision}. Reload status and submit again.`, { gateRevision: gates.revision });
  }
}

export interface GateMutation {
  /** True when the write only saves an observation of the tree or of the regression command. */
  readonly observationOnly?: boolean;
}

/** The next gates after one write. `change` gets a private copy and the order number of the write. */
export function mutateGates(gates: ReviewGates, change: (draft: ReviewGates, order: number) => void, options: GateMutation = {}): ReviewGates {
  const draft = structuredClone(gates);
  const order = gates.revision + 1;
  change(draft, order);
  draft.revision = order;
  draft.last_action = options.observationOnly ? gates.last_action : order;
  return parseReviewGates(draft);
}

/** The current cycle of a review type; undefined means the state `not-started`. */
export function currentCycle(gates: ReviewGates, type: ReviewType): ReviewCycleRecord | undefined {
  return gates.cycles[type]?.at(-1);
}
