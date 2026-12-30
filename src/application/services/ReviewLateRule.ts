import type { ReviewMode } from './ReviewCycle.js';
import type { ReviewEventPayload } from './ReviewEventStore.js';
import type { CycleFinding } from './ReviewGateState.js';
import type { FindingFacts } from './ReviewVerdict.js';

/**
 * The late-finding rule of a rules-2 cycle. It classifies the findings of one round at its close. The module is
 * pure, and it orders the verdicts by reviewer line, so the order in which they arrived changes nothing.
 */

/** Two late findings of code are at the same place when their lines are at most this far apart. */
const NEAR_LINES = 20;

export interface RoundFinding {
  readonly own_id: string;
  readonly kind: CycleFinding['kind'];
  readonly behavioral?: boolean;
  readonly facts: FindingFacts;
}
/** A valid verdict of the round. */
export interface RoundVerdict {
  readonly reviewer: string;
  readonly line: number;
  /** The `verdicts` record that holds it. */
  readonly file: string;
  readonly mode: ReviewMode;
  readonly result: 'approve' | 'reject';
  readonly complete?: boolean;
  readonly answers: ReadonlyArray<{ readonly finding: string; readonly answer: 'resolved' | 'maintained' | 'withdrawn' }>;
  readonly confirms: readonly string[];
  readonly findings: readonly RoundFinding[];
}
export interface RoundInput {
  readonly round: number;
  /** The number of the next cycle ID. */
  readonly firstNumber: number;
  readonly verdicts: readonly RoundVerdict[];
  /** The follow-ups of the cycle before this round, with the line that raised each one. */
  readonly followUps: ReadonlyArray<{ readonly id: string; readonly line: number }>;
  /** The active reviewer of each line that has one. */
  readonly active: ReadonlyArray<{ readonly line: number; readonly reviewer: string }>;
  /** The reviewers for which the human must make a choice. */
  readonly waiting: readonly string[];
}

export type RoundOutcome = ReviewEventPayload<'outcome'>;
export type ClassifiedFinding = Pick<CycleFinding, 'by' | 'kind' | 'state' | 'behavioral' | 'late' | 'via' | 'reason' | 'match'>;
export interface ClassifiedRound {
  /** The data of the `outcome` record. */
  readonly outcome: RoundOutcome;
  /** The new findings by cycle ID, in order. */
  readonly findings: Readonly<Record<string, ClassifiedFinding>>;
}

type Classification = Pick<RoundOutcome['entries'][number]['findings'][number], 'state' | 'late' | 'via' | 'reason'>;
interface NewFinding { readonly id: string; readonly line: number; readonly source: RoundFinding; readonly position: number; readonly classification: Classification }

export const isBlockingKind = (kind: CycleFinding['kind']): boolean => kind === 'blocking' || kind === 'critical' || kind === 'important';

function classify({ kind, facts }: RoundFinding, mode: ReviewMode): Classification {
  if (!isBlockingKind(kind)) return { state: 'noted' };
  if (mode === 'full' || facts.scope === 'changed') return { state: 'open' };
  if (facts.scope === 'caused-by') return { state: 'open', via: 'caused-by' };
  return facts.evidence === 'reproduced' ? { state: 'open', late: true } : { state: 'follow-up', late: true, reason: facts.evidence };
}

/** A possible match is a hint for the reviewers and the human only. It changes no state. */
function matchesOf(finding: NewFinding, all: readonly NewFinding[]): string[] {
  if (finding.classification.state !== 'follow-up') return [];
  const { part_sha256: part, line } = finding.source.facts;
  return all.filter((other) => {
    const { facts } = other.source;
    return other.line !== finding.line && other.classification.state === 'follow-up' && facts.part_sha256 === part
      && (line === undefined || facts.line === undefined || Math.abs(line - facts.line) <= NEAR_LINES);
  }).map(({ id }) => id);
}

function countedResult({ mode, result, complete, answers, confirms }: RoundVerdict, findings: readonly NewFinding[]): 'approve' | 'reject' {
  if (confirms.length > 0 || (mode === 'full' && complete === false)) return 'reject';
  if (result === 'approve') return 'approve';
  const objects = answers.some(({ answer }) => answer === 'maintained') || findings.some(({ classification }) => classification.state === 'open');
  return mode === 'fix' && !objects ? 'approve' : 'reject';
}

function marksOf({ mode, result, complete, confirms }: RoundVerdict, counted: 'approve' | 'reject'): RoundOutcome['entries'][number]['marks'] {
  return [
    ...(mode === 'full' && complete === false ? ['review not complete' as const] : []),
    ...(result === 'approve' && confirms.length > 0 ? ['confirms' as const] : []),
    ...(result === 'reject' && counted === 'approve' ? ['reject, follow-ups only' as const] : []),
  ];
}

function confirmationsOf(verdicts: readonly RoundVerdict[], { followUps, active }: RoundInput): RoundOutcome['confirmations'] {
  return followUps.flatMap(({ id, line }) => {
    const by = verdicts.filter(({ confirms }) => confirms.includes(id)).map(({ reviewer }) => reviewer);
    const [first] = by;
    return first === undefined ? [] : [{ finding: id, by, owner: active.find((entry) => entry.line === line)?.reviewer ?? first }];
  });
}

/** Gives each new finding its cycle ID and its state, and each verdict its counted result. */
export function classifyRound(input: RoundInput): ClassifiedRound {
  const verdicts = [...input.verdicts].sort((a, b) => a.line - b.line);
  let number = input.firstNumber;
  const added = verdicts.map(({ line, mode, findings }) =>
    findings.map((source, position): NewFinding => ({ id: `F${number++}`, line, source, position, classification: classify(source, mode) })));
  const all = added.flat();
  const matches = new Map(all.map((finding) => [finding.id, matchesOf(finding, all)]));
  const details = ({ id, classification }: NewFinding): Classification & { match?: string[] } => {
    const match = matches.get(id) as string[];
    return { ...classification, ...(match.length > 0 ? { match } : {}) };
  };
  const entries = verdicts.map((verdict, index) => {
    const findings = added[index] as NewFinding[];
    const counted = countedResult(verdict, findings);
    return {
      reviewer: verdict.reviewer, file: verdict.file, result: verdict.result, counted, marks: marksOf(verdict, counted),
      findings: findings.map((finding) => ({ id: finding.id, own_id: finding.source.own_id, position: finding.position, ...details(finding) })),
    };
  });
  const classified = verdicts.flatMap(({ reviewer }, index) => (added[index] as NewFinding[]).map((finding): [string, ClassifiedFinding] => [
    finding.id, { by: reviewer, kind: finding.source.kind, ...details(finding), ...(finding.source.behavioral ? { behavioral: true as const } : {}) },
  ]));
  return {
    outcome: { round: input.round, entries, confirmations: confirmationsOf(verdicts, input), waiting: [...input.waiting] },
    findings: Object.fromEntries(classified),
  };
}
