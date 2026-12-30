import { createHash } from 'node:crypto';
import { z } from 'zod';
import { redactGateText } from './GateSecretRules.js';
import type { ReviewMode } from './ReviewCycle.js';
import { REVIEW_TYPES, REVIEWER_NAME_PATTERN, type ReviewType } from './ReviewGateState.js';
import { storedKey } from './ReviewSections.js';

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
/** The limits of a verdict in a rules-2 cycle. A full review reports everything at once, so it has more space. */
export const RULES2_LIMITS = {
  full: { blocking: 30, other: 12, characters: 24_576 },
  fix: { blocking: MAX_BLOCKING_FINDINGS, other: MAX_OTHER_FINDINGS, characters: MAX_VERDICT_CHARACTERS },
} as const satisfies Record<ReviewMode, { blocking: number; other: number; characters: number }>;
/** 600 open findings with a reason of about 150 characters for each position. */
export const MAX_RULES2_ADVICE_CHARACTERS = 131_072;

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
  | 'result-disagrees' | 'too-many-findings' | 'unknown-location' | 'missing-late-reason' | 'missing-complete' | 'unknown-follow-up';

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

type Binding = Pick<VerdictContext, 'reviewer' | 'type' | 'round' | 'subject' | 'openFindings'>;

const checkBinding = ({ data }: { readonly data: Pick<Parsed['data'], 'reviewer' | 'type' | 'round' | 'subject'> }, context: Binding): Problem | undefined => {
  for (const key of ['reviewer', 'type', 'round'] as const) {
    if (data[key] !== context[key]) return { code: 'other-subject', detail: `${key} is ${JSON.stringify(data[key])}, and the open round has ${JSON.stringify(context[key])}` };
  }
  const expected = context.subject as Record<string, unknown>;
  const actual = data.subject as Record<string, unknown>;
  const different = Object.keys(expected).find((key) => actual[key] !== expected[key]);
  return different ? { code: 'other-subject', detail: `subject.${different} is not the one of the open round` } : undefined;
};

const checkAnswers = ({ data }: { readonly data: Pick<Parsed['data'], 'answers'> }, context: Binding): Problem | undefined => {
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
export function parseAdvice(message: string, openFindings: readonly string[], limit = MAX_VERDICT_CHARACTERS): { readonly ok: true; readonly positions: readonly AdvicePosition[] } | { readonly ok: false; readonly detail: string } {
  const failed = (detail: string): { ok: false; detail: string } => ({ ok: false, detail: detailText(detail) });
  if (message.length > limit) return failed(`${message.length} characters; the limit is ${limit}`);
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

// ---- The contract of a rules-2 cycle ------------------------------------------------------------------------------

/** Each JSON value is valid here. Only a value in the exact form is evidence, so a wrong one never costs a verdict. */
const lenient = z.unknown();
const evidenceKeys = { caused_by: lenient, unusual_events: lenient, late_reason: lenient };
const rules2SpecFinding = specFinding.extend({ ...evidenceKeys, scenario: lenient, conflicts_with: lenient });
const rules2CodeFinding = codeFinding.extend({ ...evidenceKeys, reproduction: lenient, unconfirmed: lenient });
const rules2Keys = {
  complete: z.boolean().optional(),
  confirms: z.array(z.string().regex(/^F[1-9]\d{0,5}$/)).max(200).refine((ids) => new Set(ids).size === ids.length, 'an ID is repeated').optional(),
};
const rules2SpecVerdict = specVerdict.extend({ ...rules2Keys, findings: z.array(rules2SpecFinding) });
const rules2CodeVerdict = codeVerdict.extend({ ...rules2Keys, findings: z.array(rules2CodeFinding) });
type Rules2SpecFinding = z.infer<typeof rules2SpecFinding>;
type Rules2CodeFinding = z.infer<typeof rules2CodeFinding>;
type Rules2Finding = Rules2SpecFinding | Rules2CodeFinding;
type Rules2Data = z.infer<typeof rules2SpecVerdict> | z.infer<typeof rules2CodeVerdict>;

/** What the close of a round needs about one finding. It holds no text of the reviewer. */
export interface FindingFacts {
  readonly scope: 'changed' | 'caused-by' | 'outside';
  readonly evidence: 'reproduced' | 'not-reproduced' | 'unusual-events';
  readonly part_sha256: string;
  /** For code: the line that the finding cites. */
  readonly line?: number;
}

export interface Rules2VerdictContext extends Binding {
  readonly mode: ReviewMode;
  /** The follow-ups of other reviewer lines that this reviewer can confirm. */
  readonly confirmable: readonly string[];
  /** The stored key of the section that a spec location names, or undefined when it does not exist. */
  locate(location: string): string | undefined;
  /** True when this section key or path is a changed part of the reviewer for this round. */
  isChangedPart(part: string): boolean;
  /** True when the approved artifact of this earlier phase has the section. */
  hasEarlierSection(phase: string, section: string): boolean;
}
export interface Rules2Verdict extends Verdict {
  readonly complete?: boolean;
  readonly confirms: readonly string[];
  /** One entry for each finding, in its order. */
  readonly facts: readonly FindingFacts[];
}
export type Rules2VerdictOutcome =
  | { readonly ok: true; readonly verdict: Rules2Verdict }
  | { readonly ok: false; readonly code: VerdictProblem; readonly detail: string };

const isRules2Code = (finding: Rules2Finding): finding is Rules2CodeFinding => 'severity' in finding;
const blocks = (finding: Rules2Finding): boolean => (isRules2Code(finding) ? finding.severity !== 'minor' : finding.class === 'blocking');
const isFilled = (value: unknown, limit = Infinity): boolean => typeof value === 'string' && value.trim().length > 0 && value.length <= limit;

/** The redaction and the JSON writer are recursive, so a deeper value would stop the record of the round. */
const MAX_NESTING = 500;

/** Whether a JSON value has more levels than the limit. It uses no recursion, because the value can be any text of a reviewer. */
function isNestedTooDeeply(value: unknown): boolean {
  let level: unknown[] = [value];
  for (let depth = 0; level.length > 0; depth += 1) {
    level = level.filter((node) => typeof node === 'object' && node !== null);
    if (level.length > 0 && depth >= MAX_NESTING) return true;
    level = level.flatMap((node) => Object.values(node as object));
  }
  return false;
}

/** The section key or the path of a finding; undefined when it is not in the subject. */
const rules2Part = (finding: Rules2Finding, context: Rules2VerdictContext): string | undefined =>
  (isRules2Code(finding) ? (isProjectRelative(finding.path) ? finding.path : undefined) : context.locate(finding.location));

function namesChangedPart(value: unknown, context: Rules2VerdictContext): boolean {
  if (typeof value !== 'string') return false;
  // A removed section is a changed part, but it is no location of the present subject.
  return context.isChangedPart(context.type === 'code' ? value : context.locate(value) ?? storedKey(value));
}

function isScenario(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const { start, action, wrong_result: result } = value as Record<string, unknown>;
  return [start, action, result].every((entry) => isFilled(entry, 500));
}

function isConflict(value: unknown, part: string, context: Rules2VerdictContext): boolean {
  if (typeof value !== 'string' || /^line:\d+$/.test(value)) return false;
  const section = context.locate(value);
  if (section !== undefined) return section !== part;
  const earlier = /^(requirements|design):([\s\S]+)$/.exec(value);
  return earlier !== null && context.hasEarlierSection(earlier[1] as string, earlier[2] as string);
}

/** The runtime computes the facts on the text that the reviewer sent, because a redaction can change its length. */
function factsOf(finding: Rules2Finding, context: Rules2VerdictContext): FindingFacts {
  const part = rules2Part(finding, context) as string;
  const caused = namesChangedPart(finding.caused_by, context) ? 'caused-by' : 'outside';
  const hasForm = isRules2Code(finding)
    ? isFilled(finding.reproduction) && finding.unconfirmed !== true
    : isScenario(finding.scenario) || isConflict(finding.conflicts_with, part, context);
  const counts = finding.unusual_events === 0 || finding.unusual_events === 1;
  return {
    scope: context.isChangedPart(part) ? 'changed' : caused, evidence: hasForm ? (counts ? 'reproduced' : 'unusual-events') : 'not-reproduced',
    part_sha256: createHash('sha256').update(part).digest('hex'), ...(isRules2Code(finding) ? { line: finding.line } : {}),
  };
}

/** The 7.2.1 rule for the evidence of a code finding. It does not apply to a late one, which only loses its weight. */
function checkCodeEvidence(finding: Rules2Finding, { scope }: FindingFacts, { mode }: Rules2VerdictContext): Problem | undefined {
  if (!isRules2Code(finding) || (mode === 'fix' && blocks(finding) && scope === 'outside')) return undefined;
  const { id, reproduction, unconfirmed, behavioral } = finding;
  if (reproduction !== undefined && typeof reproduction !== 'string') return { code: 'schema', detail: `finding ${id}: reproduction must be a text` };
  if (unconfirmed !== undefined && typeof unconfirmed !== 'boolean') return { code: 'schema', detail: `finding ${id}: unconfirmed must be true or false` };
  if (behavioral && unconfirmed !== true && !isFilled(reproduction)) return { code: 'missing-reproduction', detail: `behavioral finding ${id} has no reproduction and is not unconfirmed` };
  return undefined;
}

function checkRules2Result({ result, findings, answers, confirms = [] }: Rules2Data): Problem | undefined {
  const objects = (findings as readonly Rules2Finding[]).some(blocks) || answers.some(({ answer: given }) => given === 'maintained');
  if (result === 'approve' && objects) return { code: 'result-disagrees', detail: 'approve has a blocking finding or a maintained answer' };
  if (result === 'reject' && !objects && confirms.length === 0) return { code: 'result-disagrees', detail: 'reject has no blocking finding, no maintained answer, and no confirms value' };
  return undefined;
}

function checkRules2Counts({ findings }: Rules2Data, mode: ReviewMode): Problem | undefined {
  const limits = RULES2_LIMITS[mode];
  const blocking = (findings as readonly Rules2Finding[]).filter(blocks).length;
  if (blocking > limits.blocking) return { code: 'too-many-findings', detail: `${blocking} blocking findings; the limit is ${limits.blocking}` };
  const others = findings.length - blocking;
  return others > limits.other ? { code: 'too-many-findings', detail: `${others} other findings; the limit is ${limits.other}` } : undefined;
}

/** The checks of the contract in their order; the first problem decides. */
function* rules2Problems(data: Rules2Data, facts: () => readonly FindingFacts[], context: Rules2VerdictContext): Generator<Problem | undefined> {
  const findings: readonly Rules2Finding[] = data.findings;
  yield checkBinding({ data }, context);
  yield checkAnswers({ data }, context);
  const lost = findings.find((finding) => rules2Part(finding, context) === undefined);
  yield lost && { code: 'unknown-location', detail: `finding ${lost.id} cites a place that is not in the subject` };
  for (const [index, finding] of findings.entries()) yield checkCodeEvidence(finding, facts()[index] as FindingFacts, context);
  yield context.mode === 'full' && data.complete === undefined ? { code: 'missing-complete', detail: 'a full review needs complete with true or false' } : undefined;
  const unknown = data.confirms?.find((id) => !context.confirmable.includes(id));
  yield unknown === undefined ? undefined : { code: 'unknown-follow-up', detail: `confirms names ${unknown}, which is not a follow-up of another reviewer` };
  yield checkRules2Result(data);
  yield checkRules2Counts(data, context.mode);
}

/** Reads the final message of a reviewer of a rules-2 cycle against the records of its round. */
export function parseRules2Verdict(message: string, context: Rules2VerdictContext): Rules2VerdictOutcome {
  const failed = (found: Problem): Rules2VerdictOutcome => problem(found) as Extract<VerdictOutcome, { ok: false }>;
  const { characters } = RULES2_LIMITS[context.mode];
  if (message.length > characters) return failed({ code: 'too-long', detail: `${message.length} characters; the limit is ${characters}` });
  const value = parseObject(message);
  if (!value) return failed({ code: 'not-one-json-object', detail: 'the message is not one JSON object with only white space around it' });
  if (isNestedTooDeeply(value)) return failed({ code: 'schema', detail: `a value has more than ${MAX_NESTING} levels` });
  const parsed = (context.type === 'code' ? rules2CodeVerdict : rules2SpecVerdict).safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return failed({ code: 'schema', detail: `${issue?.path.join('.') || 'verdict'}: ${issue?.message ?? 'invalid'}` });
  }
  const { data } = parsed;
  const findings: readonly Rules2Finding[] = data.findings;
  if (new Set(findings.map(({ id }) => id)).size !== findings.length) return failed({ code: 'schema', detail: 'findings: an id is repeated' });
  let computed: FindingFacts[] | undefined;
  const facts = (): FindingFacts[] => (computed ??= findings.map((finding) => factsOf(finding, context)));
  for (const found of rules2Problems(data, facts, context)) if (found) return failed(found);
  return {
    ok: true,
    verdict: { result: data.result, findings: findings as readonly VerdictFinding[], answers: data.answers, raw: value, ...(data.complete === undefined ? {} : { complete: data.complete }), confirms: data.confirms ?? [], facts: facts() },
  };
}
