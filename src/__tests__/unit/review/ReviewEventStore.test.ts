import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_EVENT_BYTES, prepareEvent, ReviewEventStore, roundsOf, type EventHeader, type PreparedEvent,
} from '../../../application/services/ReviewEventStore';
import { EVENT_KINDS } from '../../../application/services/ReviewGateState';
import type { GovernanceError } from '../../../application/services/WorkflowErrors';
import { NodeFileSystemAdapter } from '../../../infrastructure/adapters/NodeFileSystemAdapter';
import { checkClarity } from '../../helpers/message-clarity';
import { extractMessagesFromSource } from '../../helpers/message-extractor';

const header = (n: number, overrides: Partial<EventHeader> = {}): EventHeader => ({ type: 'design', cycle: 1, n, at: '2026-12-29T00:00:00.000Z', ...overrides });
const start = (n = 1, instruction = 'Start again'): PreparedEvent => prepareEvent(header(n), 'start', { decider: 'human', instruction });
const finding = { id: 'F1', by: 'astra-6-3', kind: 'blocking', round: 1, statement: 'The limit is missing.', proposed_change: 'State the limit.' };
const input = (statement = finding.statement) => ({
  round: 2, subject: `2:${'a'.repeat(64)}`,
  authors: [{ model: 'claude-opus-5-6', normalized: 'claude-opus-5-6', source: 'session' as const }],
  reviewers: [{ name: 'astra-6-3', provider: 'codex', model: 'gpt-6.3-astra', dispatch: 'sent' as const, first: false, findings: [{ ...finding, statement }], comparison: 'available' as const, changed: ['FR-6'] }],
  responses: [{ finding: 'F1', response: 'disputed' as const, reason: 'The limit is in FR-6.' }],
  section_index: [{ key: 'FR-6', start: 1, end: 9, sha256: 'b'.repeat(64) }],
});

async function failure(action: () => unknown): Promise<GovernanceError | undefined> {
  try { await action(); return undefined; } catch (error) { return error as GovernanceError; }
}

describe('prepareEvent', () => {
  it('gives each kind a file name, a hash, and a header', () => {
    expect(EVENT_KINDS).toHaveLength(11);
    const event = prepareEvent(header(4, { type: 'code', cycle: 2 }), 'start', { decider: 'human', instruction: 'Start again' });
    expect(event.entry).toEqual({ n: 4, kind: 'start', file: 'review/rounds/code-c2-004-start.json', sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(JSON.parse(event.bytes)).toEqual({
      version: 1, type: 'code', cycle: 2, n: 4, kind: 'start', at: '2026-12-29T00:00:00.000Z', redactions: 0, data: { decider: 'human', instruction: 'Start again' },
    });
  });

  it.each<[string, () => unknown]>([
    ['an unknown key', () => prepareEvent(header(1), 'start', { decider: 'human', instruction: 'x', extra: 1 } as never)],
    ['a wrong type', () => prepareEvent(header(1), 'start', { decider: 'human', instruction: 5 } as never)],
    ['a decider that is not the human', () => prepareEvent(header(1), 'start', { decider: 'agent', instruction: 'x' } as never)],
    ['a reviewer name with an upper-case letter', () => prepareEvent(header(1), 'verdicts', { round: 1, entries: [{ reviewer: 'Astra', status: 'valid' }] })],
    ['a reason of 1,001 characters', () => prepareEvent(header(1), 'start', { decider: 'human', instruction: 'x'.repeat(1_001) })],
  ])('rejects %s', async (_name, action) => {
    expect(await failure(action)).toMatchObject({ code: 'InvalidParams' });
  });

  it('accepts a file of at most 4 MiB', async () => {
    const changes = (length: number) => prepareEvent(header(1, { type: 'code' }), 'changes', { scope: 'feature', round: 1, paths: Array.from({ length: 5_000 }, () => 'p'.repeat(length)) });
    const overhead = Buffer.byteLength(changes(1).bytes) - 5_000;
    const largest = Math.floor((MAX_EVENT_BYTES - overhead) / 5_000);
    expect(Buffer.byteLength(changes(largest).bytes)).toBeLessThanOrEqual(MAX_EVENT_BYTES);
    expect(await failure(() => changes(largest + 1))).toMatchObject({ code: 'InvalidParams' });
  });

  it.each([
    ['npm test -- --token abc123', 'abc123'],
    ['curl https://user:pa55word@example.invalid/', 'pa55word'],
    ['API_KEY=abc123 npm test', 'abc123'],
    ['open https://example.invalid/?signing_key=abc123', 'abc123'],
  ])('redacts %s in a finding, a reproduction, a response, and a human reason', (secretText, secret) => {
    const events = [
      prepareEvent(header(1), 'input', { ...input(secretText), responses: [{ finding: 'F1', response: 'disputed', reason: secretText }] }),
      prepareEvent(header(2, { type: 'code' }), 'verdicts', { round: 1, entries: [{ reviewer: 'astra-6-3', status: 'valid', verdict: { findings: [{ reproduction: secretText, path: 'src/a.ts' }] } }] }),
      prepareEvent(header(3), 'decision', { decider: 'human', source: 'decide', subject: 'x', decisions: [{ finding: 'F1', decision: 'overruled', reason: secretText }], directed: [] }),
    ];
    expect(events.map(({ bytes }) => bytes.includes(secret))).toEqual([false, false, false]);
    expect(events.map(({ bytes }) => (JSON.parse(bytes) as { redactions: number }).redactions)).toEqual([2, 1, 1]);
  });

  it('changes no other character and no reference', () => {
    const paths = ['src/token=x.ts', 'docs/a b.md'];
    expect(JSON.parse(prepareEvent(header(1, { type: 'code' }), 'changes', { scope: 'feature', round: 1, paths }).bytes).data.paths).toEqual(paths);
    const statement = '  Line 1\n\tLine 2 — "quoted" \u{1F600}  ';
    expect(JSON.parse(prepareEvent(header(1), 'input', input(statement)).bytes).data.reviewers[0].findings[0].statement).toBe(statement);
  });
});

describe('ReviewEventStore', () => {
  let root: string;
  let featureRoot: string;
  let outside: string;
  let store: ReviewEventStore;
  const noIndex = async (): Promise<void> => undefined;
  const cycleOf = (...events: PreparedEvent[]) => ({ events: events.map(({ entry }) => entry) });

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'sdd-events-'));
    featureRoot = path.join(root, 'feature');
    outside = path.join(root, 'outside');
    await Promise.all([mkdir(featureRoot), mkdir(outside)]);
    store = new ReviewEventStore(new NodeFileSystemAdapter(), featureRoot);
  });
  afterEach(async () => rm(root, { recursive: true, force: true }));

  it('writes every file before the index and reads the event back', async () => {
    const events = [prepareEvent(header(1), 'input', input()), start(2)];
    const seen: boolean[] = [];
    await store.commit(events, async () => { seen.push(...events.map(({ entry }) => existsSync(path.join(featureRoot, entry.file)))); });
    expect(seen).toEqual([true, true]);
    await expect(store.check(cycleOf(...events))).resolves.toBeUndefined();
    const read = await store.read({ ...events[0].entry, kind: 'input' });
    expect(read).toMatchObject({ kind: 'input', n: 1, data: { round: 2, responses: [{ finding: 'F1' }] } });
    expect(roundsOf(cycleOf(...events))).toBe(1);
  });

  it('writes no index when a file write fails', async () => {
    const fileSystem = new NodeFileSystemAdapter();
    fileSystem.writeFileAtomic = async () => { throw new Error('disk full'); };
    const commitIndex = jest.fn(noIndex);
    expect((await failure(() => new ReviewEventStore(fileSystem, featureRoot).commit([start()], commitIndex)))?.message).toBe('disk full');
    expect(commitIndex).not.toHaveBeenCalled();
  });

  it('ignores a file with no index entry, and a retry overwrites it', async () => {
    await failure(() => store.commit([start(1, 'first')], async () => { throw new Error('stopped'); }));
    await expect(store.check({ events: [] })).resolves.toBeUndefined();
    const retry = start(1, 'second');
    await store.commit([retry], noIndex);
    expect((await store.read({ ...retry.entry, kind: 'start' })).data.instruction).toBe('second');
    expect(await readdir(path.join(featureRoot, 'review', 'rounds'))).toEqual([path.basename(retry.entry.file)]);
  });

  it('reports a deleted file and a changed file, and repairs neither', async () => {
    const event = start();
    await store.commit([event], noIndex);
    const file = path.join(featureRoot, event.entry.file);
    const changed = event.bytes.replace('again', 'agaim');
    await writeFile(file, changed);
    expect(await failure(() => store.check(cycleOf(event)))).toMatchObject({ code: 'ReviewRoundConflict', details: { file: event.entry.file } });
    expect(await failure(() => store.read({ ...event.entry, kind: 'start' }))).toMatchObject({ code: 'ReviewRoundConflict' });
    expect(await readFile(file, 'utf8')).toBe(changed);
    await rm(file);
    expect(await failure(() => store.check(cycleOf(event)))).toMatchObject({ code: 'ReviewRoundConflict' });
    expect(existsSync(file)).toBe(false);
  });

  it.each<[string, () => Promise<void>]>([
    ['review', async () => symlink(outside, path.join(featureRoot, 'review'))],
    ['review/rounds', async () => { await mkdir(path.join(featureRoot, 'review')); await symlink(outside, path.join(featureRoot, 'review', 'rounds')); }],
    ['an event file', async () => {
      await mkdir(path.join(featureRoot, 'review', 'rounds'), { recursive: true });
      await writeFile(path.join(outside, 'target.json'), 'keep');
      await symlink(path.join(outside, 'target.json'), path.join(featureRoot, 'review', 'rounds', 'design-c1-001-start.json'));
    }],
    ['an event file with a missing target', async () => {
      await mkdir(path.join(featureRoot, 'review', 'rounds'), { recursive: true });
      await symlink(path.join(outside, 'missing.json'), path.join(featureRoot, 'review', 'rounds', 'design-c1-001-start.json'));
    }],
  ])('writes nothing outside the feature through a link at %s, also on a retry', async (_place, link) => {
    await link();
    const before = await readdir(outside);
    const commitIndex = jest.fn(noIndex);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(await failure(() => store.commit([start()], commitIndex))).toMatchObject({ code: 'SpecPathEscape' });
    }
    expect(commitIndex).not.toHaveBeenCalled();
    expect(await readdir(outside)).toEqual(before);
    if (before.includes('target.json')) expect(await readFile(path.join(outside, 'target.json'), 'utf8')).toBe('keep');
  });

  it('checks another path of the review folder for a sidecar', async () => {
    await expect(store.assertInside('review/astra-6-3-design-r1.json')).resolves.toBeUndefined();
    expect(await failure(() => store.assertInside('review/../../x.json'))).toMatchObject({ code: 'SpecPathEscape' });
    expect(store.absolute('review/rounds/a.json')).toBe(path.join(featureRoot, 'review', 'rounds', 'a.json'));
  });

  it('has clear messages', () => {
    const file = 'src/application/services/ReviewEventStore.ts';
    const messages = extractMessagesFromSource(file, readFileSync(path.resolve(file), 'utf8'));
    expect(messages.filter(({ message }) => !checkClarity(message, { maxSentences: 2, maxWords: 25 }).ok)).toEqual([]);
  });
});
