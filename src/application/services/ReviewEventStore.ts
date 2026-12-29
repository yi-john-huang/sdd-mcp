import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { FileSystemPort } from '../../domain/ports.js';
import { redactGateText, redactIdentifier } from './GateSecretRules.js';
import { REVIEWER_NAME_PATTERN, type ReviewCycleRecord, type ReviewEventEntry, type ReviewEventKind, type ReviewType } from './ReviewGateState.js';
import { SpecPathEscapeError, SpecPathResolver } from './SpecPathResolver.js';
import { GovernanceError } from './WorkflowErrors.js';

/**
 * The full text of each review round, in immutable files under `review/rounds/`. `spec.json` holds a short index
 * with the hash of each file, so status needs no file for its counts. The index is the authority: a file without
 * an index entry is the rest of a stopped write, and the retry overwrites it.
 */

export const MAX_EVENT_BYTES = 4 * 1024 * 1024;
export const MAX_REASON_CHARACTERS = 1_000;
const DIRECTORY = 'review/rounds';

const id = z.string().regex(/^[FH][1-9]\d{0,5}$/);
const name = z.string().regex(REVIEWER_NAME_PATTERN);
const label = z.string().min(1).max(200);
const text = z.string().max(20_000);
const reason = z.string().min(1).max(MAX_REASON_CHARACTERS);
const identity = z.string().min(1).max(120);
const natural = z.number().int().nonnegative();
const partKey = z.string().min(1).max(4_096);
const human = z.literal('human');

const model = z.object({ name, provider: label.optional(), model: label }).strict();
const response = z.object({
  finding: id,
  response: z.enum(['fixed', 'disputed', 'applied', 'declined', 'listed']),
  reason: reason.optional(),
  /** What a dispute of a code finding cites: a path, or the ID of a stored run such as `code-c1-004-fix`. */
  cites: z.string().min(1).max(500).optional(),
  unproven: z.literal(true).optional(),
}).strict();
const decision = z.object({
  finding: id,
  decision: z.enum(['overruled', 'must-change', 'must-fix', 'accept-risk', 'false-positive']),
  reason: reason.optional(),
  base: identity.optional(),
}).strict();

/** An open finding in the input of a round: what the reviewer said and what the author answered. */
const openFinding = z.object({
  id, by: z.string().max(40), kind: z.string().max(20), round: natural, place: z.string().max(4_200).optional(),
  statement: text, proposed_change: text.optional(),
  response: z.string().max(20).optional(), reason: reason.optional(), cites: z.string().max(500).optional(),
}).strict();
const sectionIndex = z.array(z.object({ key: z.string().max(100), start: natural, end: natural, sha256: z.string().length(64) }).strict()).max(5_000);

/** The payload of each event kind. A record with an unknown key is rejected and nothing is stored. */
const PAYLOADS = {
  input: z.object({
    round: natural,
    subject: identity,
    artifact: z.object({ path: z.string().max(500), revision: natural, sha256: z.string().length(64) }).strict().optional(),
    authors: z.array(z.object({ model: label, normalized: label, source: z.enum(['session', 'orchestrator', 'configured', 'human']) }).strict()).min(1).max(20),
    reviewers: z.array(model.extend({
      dispatch: z.enum(['sent', 'not-independent', 'carried-over']),
      /** True until the reviewer has a valid verdict in the cycle; it then needs no late reason. */
      first: z.boolean(),
      findings: z.array(openFinding).max(48),
      /** Whether the change since the last valid verdict of this reviewer can be proven, and its parts. */
      comparison: z.enum(['none', 'available', 'unavailable']),
      changed: z.array(partKey).max(5_000).optional(),
      changes_file: z.string().max(200).optional(),
    }).strict()).min(1).max(100),
    responses: z.array(response),
    section_index: sectionIndex.optional(),
    changes_file: z.string().max(200).optional(),
    /** The tree of a code round, in the persisted form of `TreeBindingCodec`. */
    tree: z.record(z.string(), z.unknown()).optional(),
    incomplete: z.literal(true).optional(),
  }).strict(),
  changes: z.object({ scope: z.enum(['feature', 'since-round']), round: natural, since_round: natural.optional(), paths: z.array(partKey).max(5_000) }).strict(),
  verdicts: z.object({
    round: natural,
    entries: z.array(z.object({
      reviewer: name,
      status: z.enum(['valid', 'unavailable']),
      code: z.string().max(60).optional(),
      detail: z.string().max(300).optional(),
      /** The verdict object as the reviewer sent it; only a secret is replaced. */
      verdict: z.record(z.string(), z.unknown()).optional(),
      /** Cycle ID to the ID that the reviewer chose. */
      ids: z.record(id, z.string().max(100)).optional(),
    }).strict()).max(100),
  }).strict(),
  choice: z.object({
    decider: human, choice: z.enum(['continue', 'decide', 'stop']), subject: identity.optional(),
    entries: z.array(z.object({ reviewer: name, action: z.enum(['keep', 'replace', 'drop']), replacement: model.optional(), decisions: z.array(decision).optional() }).strict()).optional(),
  }).strict(),
  decision: z.object({
    decider: human, source: z.enum(['decide', 'approval']), subject: identity, human_review: z.literal(true).optional(),
    decisions: z.array(decision),
    /** Changes that the human directed. For code, each one is a required fix with its own ID. */
    directed: z.array(z.object({ id: id.optional(), text: reason, base: identity.optional() }).strict()),
  }).strict(),
  'advice-input': z.object({ adviser: model, subject: identity.optional(), findings: z.array(openFinding).min(1).max(200) }).strict(),
  advice: z.object({
    status: z.enum(['recorded', 'failed']), detail: z.string().max(300).optional(),
    positions: z.array(z.object({ finding: id, position: z.enum(['agree-with-reviewer', 'agree-with-author', 'other']), reason }).strict()),
  }).strict(),
  confirm: z.object({ decider: human, subject: identity, identity, findings: z.array(id), implementation_revision: natural }).strict(),
  respond: z.object({ subject: identity, responses: z.array(response).min(1) }).strict(),
  fix: z.object({
    findings: z.array(id).min(1), run: z.enum(['red', 'green', 'check']), reason: z.string().min(1).max(500).optional(), identity,
    argv: z.array(z.string().max(4_096)).max(64).optional(), command: z.string().max(200_000).optional(), exit_code: z.number().int(),
    source: z.enum(['engine', 'caller']), output_sha256: z.string().length(64).optional(), output_excerpt: z.string().max(8_192).optional(),
    duration_ms: natural.optional(), truncated: z.literal(true).optional(), classification: z.string().max(40).optional(), summary: text.optional(),
  }).strict(),
  start: z.object({ decider: human, instruction: reason }).strict(),
} as const;

export type ReviewEventPayload<K extends ReviewEventKind = ReviewEventKind> = z.infer<(typeof PAYLOADS)[K]>;

export interface EventHeader { readonly type: ReviewType; readonly cycle: number; readonly n: number; readonly at: string }
export interface PreparedEvent<K extends ReviewEventKind = ReviewEventKind> {
  readonly entry: ReviewEventEntry;
  readonly bytes: string;
  /** The payload as it is stored. A result shows this text, and not the text of the call. */
  readonly data: ReviewEventPayload<K>;
}
export type StoredEvent<K extends ReviewEventKind = ReviewEventKind> = EventHeader & { readonly version: 1; readonly kind: K; readonly redactions: number; readonly data: ReviewEventPayload<K> };

/** Paths, hashes, and section keys are references that later calls compare, so redaction leaves them. */
const REFERENCE_KEYS: ReadonlySet<string> = new Set(['paths', 'changed', 'section_index', 'tree', 'argv', 'artifact', 'changes_file', 'sha256', 'output_sha256']);

/** Text that the runtime cuts by itself. The cut comes after the redaction, so it shows no part of a secret. */
const CUT_KEYS: Readonly<Record<string, number>> = { detail: 300, output_excerpt: 8_192 };

const IDENTIFIER_KEYS: ReadonlySet<string> = new Set(['model', 'normalized', 'provider']);

function redactPayload(value: unknown): { value: unknown; count: number } {
  let count = 0;
  const walk = (node: unknown, key?: string): unknown => {
    if (key !== undefined && REFERENCE_KEYS.has(key)) return node;
    if (typeof node === 'string') {
      const result = IDENTIFIER_KEYS.has(key ?? '') ? redactIdentifier(node) : redactGateText(node);
      count += result.count;
      return result.text.slice(0, CUT_KEYS[key ?? '']);
    }
    if (Array.isArray(node)) return node.map((child) => walk(child));
    if (node === null || typeof node !== 'object') return node;
    return Object.fromEntries(Object.entries(node).map(([name_, child]) => [name_, walk(child, name_)]));
  };
  return { value: walk(value), count };
}

const sha256 = (bytes: string): string => createHash('sha256').update(bytes).digest('hex');

/** Redacts, validates, and serializes one event, so that each stored event can be read again. Nothing is written. */
export function prepareEvent<K extends ReviewEventKind>(header: EventHeader, kind: K, payload: ReviewEventPayload<K>): PreparedEvent<K> {
  const { value, count } = redactPayload(payload);
  const parsed = PAYLOADS[kind].safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new GovernanceError('InvalidParams', `The ${kind} record is invalid at ${issue?.path.join('.') || 'its top level'}. Correct this field and send the call again.`);
  }
  const { type, cycle, n, at } = header;
  const bytes = `${JSON.stringify({ version: 1, type, cycle, n, kind, at, redactions: count, data: parsed.data })}\n`;
  if (Buffer.byteLength(bytes, 'utf8') > MAX_EVENT_BYTES) {
    throw new GovernanceError('InvalidParams', `The ${kind} record is above 4 MiB. Split it into more than one call.`);
  }
  const file = `${DIRECTORY}/${type}-c${cycle}-${String(n).padStart(3, '0')}-${kind}.json`;
  return { entry: { n, kind, file, sha256: sha256(bytes) }, bytes, data: parsed.data as ReviewEventPayload<K> };
}

/** The round number of a cycle is the count of its rounds, which its `input` events define. */
export const roundsOf = (cycle: Pick<ReviewCycleRecord, 'events'>): number => cycle.events.filter(({ kind }) => kind === 'input').length;

export class ReviewEventStore {
  private readonly resolver: SpecPathResolver;

  constructor(private readonly fileSystem: FileSystemPort, private readonly featureRoot: string) {
    this.resolver = new SpecPathResolver(fileSystem);
  }

  /**
   * Writes the event files and then calls `commitIndex`, inside the feature lock of the caller. When the process
   * stops in between, the files have no index entry and do not count.
   */
  async commit<T>(events: readonly PreparedEvent[], commitIndex: () => Promise<T>): Promise<T> {
    for (const event of events) await this.write(event);
    return commitIndex();
  }

  /** Confirms that each indexed file of the cycle exists, is unchanged, and can be read. The store repairs nothing. */
  async check(cycle: Pick<ReviewCycleRecord, 'events'>): Promise<void> {
    for (const entry of cycle.events) await this.read(entry as ReviewEventEntry & { readonly kind: ReviewEventKind });
  }

  async read<K extends ReviewEventKind>(entry: ReviewEventEntry & { readonly kind: K }): Promise<StoredEvent<K>> {
    const event = JSON.parse(await this.verifiedBytes(entry)) as StoredEvent<K>;
    const parsed = PAYLOADS[entry.kind].safeParse(event.data);
    if (!parsed.success) throw this.conflict(entry, 'has an unknown shape');
    return event;
  }

  /** The absolute path of a file in the store, for a handoff. */
  absolute(file: string): string {
    return path.join(this.featureRoot, file);
  }

  /** One containment check of a feature-relative path, for a file that another component writes in `review`. */
  async assertInside(relative: string): Promise<void> {
    const parts = relative.split('/');
    for (let end = 1; end <= parts.length; end += 1) {
      const target = path.join(this.featureRoot, ...parts.slice(0, end));
      await this.resolver.assertContained(this.featureRoot, target);
      await this.assertNoDanglingLink(target);
    }
  }

  /** Creates the missing directories of a feature-relative path one level at a time, with a check after each. */
  async ensureDirectory(relative: string): Promise<void> {
    const parts = relative.split('/');
    for (let end = 1; end <= parts.length; end += 1) {
      const level = parts.slice(0, end).join('/');
      await this.assertInside(level);
      const target = path.join(this.featureRoot, level);
      if (!(await this.fileSystem.exists(target))) await this.fileSystem.mkdir(target);
      await this.assertInside(level);
    }
  }

  private async write({ entry, bytes }: PreparedEvent): Promise<void> {
    if (!this.fileSystem.writeFileAtomic) throw new GovernanceError('StateInvariantViolation', 'Atomic filesystem writes are required');
    await this.ensureDirectory(DIRECTORY);
    await this.assertInside(entry.file);
    await this.fileSystem.writeFileAtomic(this.absolute(entry.file), bytes);
  }

  private async verifiedBytes(entry: ReviewEventEntry): Promise<string> {
    await this.assertInside(entry.file);
    if (!(await this.fileSystem.exists(this.absolute(entry.file)))) throw this.conflict(entry, 'is missing');
    const bytes = await this.fileSystem.readFile(this.absolute(entry.file));
    if (sha256(bytes) !== entry.sha256) throw this.conflict(entry, 'changed after it was stored');
    return bytes;
  }

  private conflict(entry: ReviewEventEntry, problem: string): GovernanceError {
    return new GovernanceError('ReviewRoundConflict', `The review record ${entry.file} ${problem}. Restore the file, or ask the human to start a new review cycle.`, { file: entry.file });
  }

  /** `exists` follows a link, so a link to a missing target looks like a free name. */
  private async assertNoDanglingLink(target: string): Promise<void> {
    if (await this.fileSystem.exists(target)) return;
    const stats = await lstat(target).catch(() => undefined);
    if (stats?.isSymbolicLink()) throw new SpecPathEscapeError(target);
  }
}
