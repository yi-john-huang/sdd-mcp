import { applyCycleEvent, waitingReviewers, type AuthorResponse, type CycleContext } from '../../../application/services/ReviewCycle';
import type { ReviewCycleRecord } from '../../../application/services/ReviewGateState';
import type { GovernanceError } from '../../../application/services/WorkflowErrors';
import { checkClarity } from '../../helpers/message-clarity';

export const AUTHOR = 'claude-opus-5-6';
export type Json = Record<string, any>;
export const reviewer = (name: string, model = `model-${name}`): Json => ({ name, provider: 'codex', model });
export const FALLBACK = { name: 'spare', provider: 'antigravity', model: 'gemini-4-neon' };
export const dispute = (finding: string, reason = 'It is in FR-6.'): AuthorResponse => ({ finding, response: 'disputed', reason });
export const fixed = (finding: string): AuthorResponse => ({ finding, response: 'fixed' });
const START = Date.parse('2026-12-30T00:00:00.000Z');
/** The time after `minutes` minutes. */
export const at = (minutes: number): string => new Date(START + minutes * 60_000).toISOString();

const PART = 'a'.repeat(64);
/** A new finding of a verdict. With no fields it is late and has no evidence. */
export const newFinding = (facts: Json = {}, fields: Json = {}): Json =>
  ({ own_id: 'X-1', kind: 'blocking', facts: { scope: 'outside', evidence: 'not-reproduced', part_sha256: PART, ...facts }, ...fields });
/** A held verdict: a complete full approval, or what the fields say. */
export const held = (name: string, fields: Json = {}): Json =>
  ({ reviewer: name, file: `review/rounds/${name}.json`, mode: 'full', result: 'approve', complete: true, answers: [], confirms: [], findings: [], ...fields });
export const fixVerdict = (name: string, fields: Json = {}): Json => ({ ...held(name), complete: undefined, mode: 'fix', ...fields });

/** Drives one rules-2 cycle; `revision` is the current content, and `minute` is the time of the next event. */
export class Rules2Drive {
  cycle: ReviewCycleRecord | undefined;
  order = 0;
  revision = 1;
  minute = 0;
  /** The verdicts that the open round holds. The service reads them from their records. */
  private verdicts: Json[] = [];
  constructor(readonly type: CycleContext['type'] = 'design') {}
  context(overrides: Json = {}): CycleContext {
    const content = this.type === 'code' ? `id${this.revision}` : String(this.revision);
    return { type: this.type, order: this.order + 1, content, subject: this.type === 'code' ? `${content}#${this.revision}` : `${content}:sha${content}`, now: at(this.minute), ...overrides } as CycleContext;
  }
  send(event: Json, overrides: Json = {}): Json {
    const result = applyCycleEvent(this.cycle, event as never, this.context(overrides));
    this.cycle = result.cycle;
    this.order += 1;
    return result;
  }
  /** Round 1 has the reviewers `a` and `b` and the marker; a later round has neither. */
  open(fields: Json = {}): Json {
    return this.send({ kind: 'open', authorModels: [AUTHOR], responses: [], ...(this.cycle?.rounds ? {} : { rules: 2, reviewers: [reviewer('a'), reviewer('b')] }), ...fields });
  }
  /** The `record` event for verdicts (objects) and for unavailable reviewers (names). */
  recordEvent(...parts: Array<Json | string>): Json {
    const valid = parts.filter((part): part is Json => typeof part !== 'string');
    return {
      kind: 'record', verdicts: [...this.verdicts, ...valid],
      entries: parts.map((part) => (typeof part === 'string' ? { reviewer: part, outcome: { unavailable: 'run-failed' } } : { reviewer: part.reviewer, outcome: 'valid' })),
    };
  }
  record(...parts: Array<Json | string>): Json {
    const event = this.recordEvent(...parts);
    const result = this.send(event);
    this.verdicts = result.cycle.round_open ? event.verdicts : [];
    return { ...result, waiting: waitingReviewers(result.cycle) };
  }
  stop(): Json {
    const verdicts = this.verdicts;
    this.verdicts = [];
    return this.send({ kind: 'stop', verdicts });
  }
  /** The error of an event, after a check that nothing changed. */
  rejected(event: Json, overrides: Json = {}): GovernanceError {
    const before = structuredClone(this.cycle);
    let error: unknown;
    try { applyCycleEvent(this.cycle, event as never, this.context(overrides)); } catch (caught) { error = caught; }
    expect(this.cycle).toEqual(before);
    expect(error).toBeInstanceOf(Error);
    expect(checkClarity((error as Error).message, { maxSentences: 2, maxWords: 25 })).toEqual({ ok: true });
    return error as GovernanceError;
  }
}
