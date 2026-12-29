import { z } from 'zod';
import { redactGateText } from './GateSecretRules.js';
import { REVIEW_TYPES, REVIEWER_NAME_PATTERN, type ReviewType } from './ReviewGateState.js';

/**
 * The verdict contract of a review round. A reviewer returns text; this module accepts it only when it is one
 * strict JSON object that agrees with the open round and with itself. A verdict that fails a check is malformed:
 * nothing of it is repaired, cut, or stored as a finding, and its reviewer is unavailable for the round.
 */

/** 2,048 estimated tokens of 4 characters. */
export const MAX_VERDICT_CHARACTERS = 8_192;
export const MAX_BLOCKING_FINDINGS = 12;
export const MAX_OTHER_FINDINGS = 12;
const MAX_DETAIL_CHARACTERS = 300;

export type VerdictSubject = { readonly revision: number; readonly artifact_sha256: string } | { readonly change_identity: string };

const text = z.string().refine((value) => value.trim().length > 0, 'must not be blank');
const lateReason = z.string().min(1).max(500).refine((value) => value.trim().length > 0, 'must not be blank').optional();

const specFinding = z.object({
  id: text, class: z.enum(['blocking', 'suggestion']), location: text, statement: text, proposed_change: text, late_reason: lateReason,
}).strict();
const codeFinding = z.object({
  id: text, severity: z.enum(['critical', 'important', 'minor']), path: z.string().min(1), line: z.number().int().min(1),
  trigger: text, impact: text, evidence: text, fix: text, behavioral: z.boolean(),
  reproduction: z.string().optional(), unconfirmed: z.boolean().optional(), late_reason: lateReason,
}).strict();
const answer = z.object({ finding: z.string().min(1), answer: z.enum(['resolved', 'maintained', 'withdrawn']) }).strict();

const envelope = {
  reviewer: z.string().regex(REVIEWER_NAME_PATTERN),
  type: z.enum(REVIEW_TYPES),
  round: z.number().int(),
  result: z.enum(['approve', 'reject']),
  answers: z.array(answer),
};
const specVerdict = z.object({
  ...envelope, subject: z.object({ revision: z.number().int(), artifact_sha256: z.string() }).strict(), findings: z.array(specFinding),
}).strict();
const codeVerdict = z.object({
  ...envelope, subject: z.object({ change_identity: z.string() }).strict(), findings: z.array(codeFinding),
}).strict();

export type SpecVerdictFinding = z.infer<typeof specFinding>;
export type CodeVerdictFinding = z.infer<typeof codeFinding>;
export type VerdictFinding = SpecVerdictFinding | CodeVerdictFinding;
export type VerdictAnswer = z.infer<typeof answer>;

export interface Verdict {
  readonly result: 'approve' | 'reject';
  readonly findings: readonly VerdictFinding[];
  readonly answers: readonly VerdictAnswer[];
  /** The object exactly as the reviewer sent it, for the stored record. */
  readonly raw: Record<string, unknown>;
}

export interface VerdictContext {
  readonly reviewer: string;
  readonly type: ReviewType;
  readonly round: number;
  readonly subject: VerdictSubject;
  /** The cycle IDs of the open findings that this reviewer owns. */
  readonly openFindings: readonly string[];
  /** A reviewer with an earlier valid verdict in the cycle must explain a late finding. */
  readonly hasEarlierVerdict: boolean;
  /** The part of the subject that a spec location names, or undefined when it does not exist. */
  locate(location: string): string | undefined;
  /** True when a comparison is available and shows that this section or path changed since the reviewer's last verdict. */
  isProvenChange(part: string): boolean;
}

export type VerdictProblem =
  | 'too-long' | 'not-one-json-object' | 'schema' | 'other-subject' | 'answers' | 'missing-reproduction'
  | 'result-disagrees' | 'too-many-findings' | 'unknown-location' | 'missing-late-reason';

export type VerdictOutcome =
  | { readonly ok: true; readonly verdict: Verdict }
  | { readonly ok: false; readonly code: VerdictProblem; readonly detail: string };

const isCodeFinding = (finding: VerdictFinding): finding is CodeVerdictFinding => 'severity' in finding;
export const isBlockingFinding = (finding: VerdictFinding): boolean =>
  (isCodeFinding(finding) ? finding.severity !== 'minor' : finding.class === 'blocking');

function isProjectRelative(value: string): boolean {
  return value.length <= 500
    && value === value.trim()
    && !/^(?:[/\\]|[A-Za-z]:)/.test(value)
    && !value.includes('\0')
    && !value.split(/[\\/]/).includes('..');
}

interface Parsed {
  readonly value: Record<string, unknown>;
  readonly data: z.infer<typeof specVerdict> | z.infer<typeof codeVerdict>;
}
type Problem = { readonly code: VerdictProblem; readonly detail: string };
type Check = (parsed: Parsed, context: VerdictContext) => Problem | undefined;

const checkBinding: Check = ({ data }, context) => {
  for (const key of ['reviewer', 'type', 'round'] as const) {
    if (data[key] !== context[key]) return { code: 'other-subject', detail: `${key} is ${JSON.stringify(data[key])}, and the open round has ${JSON.stringify(context[key])}` };
  }
  const expected = context.subject as Record<string, unknown>;
  const actual = data.subject as Record<string, unknown>;
  const different = Object.keys(expected).find((key) => actual[key] !== expected[key]);
  return different ? { code: 'other-subject', detail: `subject.${different} is not the one of the open round` } : undefined;
};

const checkAnswers: Check = ({ data }, context) => {
  const answered = data.answers.map(({ finding }) => finding);
  const missing = context.openFindings.find((id) => !answered.includes(id));
  if (missing) return { code: 'answers', detail: `finding ${missing} has no answer` };
  const extra = answered.find((id, index) => !context.openFindings.includes(id) || answered.indexOf(id) !== index);
  return extra ? { code: 'answers', detail: `the answer to ${extra} is repeated or not expected` } : undefined;
};

const checkReproduction: Check = ({ data }) => {
  const findings: readonly VerdictFinding[] = data.findings;
  const bad = findings.find((finding) => isCodeFinding(finding) && finding.behavioral && finding.unconfirmed !== true && !finding.reproduction?.trim());
  return bad ? { code: 'missing-reproduction', detail: `behavioral finding ${bad.id} has no reproduction and is not unconfirmed` } : undefined;
};

const checkResult: Check = ({ data }) => {
  const findings: readonly VerdictFinding[] = data.findings;
  const blocks = findings.some(isBlockingFinding) || data.answers.some(({ answer: given }) => given === 'maintained');
  if (data.result === 'approve' && blocks) return { code: 'result-disagrees', detail: 'approve has a blocking finding or a maintained answer' };
  if (data.result === 'reject' && !blocks) return { code: 'result-disagrees', detail: 'reject has no blocking finding and no maintained answer' };
  return undefined;
};

const checkCounts: Check = ({ data }) => {
  const findings: readonly VerdictFinding[] = data.findings;
  const blocking = findings.filter(isBlockingFinding).length;
  if (blocking > MAX_BLOCKING_FINDINGS) return { code: 'too-many-findings', detail: `${blocking} blocking findings; the limit is ${MAX_BLOCKING_FINDINGS}` };
  const others = findings.length - blocking;
  return others > MAX_OTHER_FINDINGS ? { code: 'too-many-findings', detail: `${others} other findings; the limit is ${MAX_OTHER_FINDINGS}` } : undefined;
};

/** The section or the path that a finding cites; undefined when it is not valid for the subject. */
function partOf(finding: VerdictFinding, context: VerdictContext): string | undefined {
  if (isCodeFinding(finding)) return isProjectRelative(finding.path) ? finding.path : undefined;
  return context.locate(finding.location);
}

const checkLocations: Check = ({ data }, context) => {
  const findings: readonly VerdictFinding[] = data.findings;
  const bad = findings.find((finding) => partOf(finding, context) === undefined);
  return bad ? { code: 'unknown-location', detail: `finding ${bad.id} cites a place that is not in the subject` } : undefined;
};

const checkLateReasons: Check = ({ data }, context) => {
  if (!context.hasEarlierVerdict) return undefined;
  const findings: readonly VerdictFinding[] = data.findings;
  const bad = findings.find((finding) => isBlockingFinding(finding) && finding.late_reason === undefined && !context.isProvenChange(partOf(finding, context) as string));
  return bad ? { code: 'missing-late-reason', detail: `new blocking finding ${bad.id} is outside a proven change and has no late_reason` } : undefined;
};

/** In the order of the contract; the first problem decides. */
const CHECKS: readonly Check[] = [checkBinding, checkAnswers, checkReproduction, checkResult, checkCounts, checkLocations, checkLateReasons];

function parseObject(message: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(message);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/** A detail can quote the message, so the redaction comes before the cut. */
const detailText = (detail: string): string => redactGateText(detail).text.slice(0, MAX_DETAIL_CHARACTERS);

function problem({ code, detail }: Problem): VerdictOutcome {
  return { ok: false, code, detail: detailText(detail) };
}

const adviceForm = z.object({
  positions: z.array(z.object({ finding: text, position: z.enum(['agree-with-reviewer', 'agree-with-author', 'other']), reason: text.pipe(z.string().max(1_000)) }).strict()),
}).strict();
export type AdvicePosition = z.infer<typeof adviceForm>['positions'][number];

/** Reads the final message of the third model: exactly one position for each open finding. */
export function parseAdvice(message: string, openFindings: readonly string[]): { readonly ok: true; readonly positions: readonly AdvicePosition[] } | { readonly ok: false; readonly detail: string } {
  const failed = (detail: string): { ok: false; detail: string } => ({ ok: false, detail: detailText(detail) });
  if (message.length > MAX_VERDICT_CHARACTERS) return failed(`${message.length} characters; the limit is ${MAX_VERDICT_CHARACTERS}`);
  const value = parseObject(message);
  if (!value) return failed('the message is not one JSON object with only white space around it');
  const parsed = adviceForm.safeParse(value);
  if (!parsed.success) return failed(`${parsed.error.issues[0]?.path.join('.') || 'advice'}: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
  const positions = parsed.data.positions as AdvicePosition[];
  const complete = positions.length === openFindings.length && openFindings.every((id) => positions.some(({ finding }) => finding === id));
  return complete ? { ok: true, positions } : failed('positions: it needs exactly one position for each open finding');
}

/** Reads the final message of a reviewer against the open round. */
export function parseVerdict(message: string, context: VerdictContext): VerdictOutcome {
  if (message.length > MAX_VERDICT_CHARACTERS) return problem({ code: 'too-long', detail: `${message.length} characters; the limit is ${MAX_VERDICT_CHARACTERS}` });
  const value = parseObject(message);
  if (!value) return problem({ code: 'not-one-json-object', detail: 'the message is not one JSON object with only white space around it' });
  const result = (context.type === 'code' ? codeVerdict : specVerdict).safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    return problem({ code: 'schema', detail: `${issue?.path.join('.') || 'verdict'}: ${issue?.message ?? 'invalid'}` });
  }
  const parsed: Parsed = { value, data: result.data };
  const ids = parsed.data.findings.map(({ id }) => id);
  if (new Set(ids).size !== ids.length) return problem({ code: 'schema', detail: 'findings: an id is repeated' });
  for (const check of CHECKS) {
    const found = check(parsed, context);
    if (found) return problem(found);
  }
  const { result: verdictResult, findings, answers } = parsed.data;
  return { ok: true, verdict: { result: verdictResult, findings, answers, raw: value } };
}
