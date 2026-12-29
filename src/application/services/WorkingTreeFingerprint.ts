import { createHash } from 'node:crypto';
import type { GitPort } from '../../domain/ports.js';
import type { TreeBinding, TreeDirtyEntry, TreeUnavailableReason } from '../../domain/types.js';
import { dirtyEntries, isUtf8, LITERAL_PATHSPECS } from './JevChangeManifest.js';
import { MAX_STORED_DIRTY_ENTRIES, storableTree } from './TreeBindingCodec.js';

/**
 * A content-addressed fingerprint of the project's working tree: the map from path to the git object id
 * `git add -A` would store, built from HEAD plus the dirty entries, without writing to the index.
 * Equal content gives an equal hash whether or not it was committed; HEAD only selects the base.
 */

export type BoundTree = Extract<TreeBinding, { status: 'bound' }>;
export type ChangedPaths = { status: 'ok'; paths: string[] } | { status: 'unavailable' };

export const DEFAULT_TREE_DEADLINE_MS = 10_000;
/** Spec state and JEV sidecars are workflow records, not project content. */
const EXCLUDED = ['.spec/specs/', '.spec/reviews/'] as const;
const DELETED = 'deleted';
const REGULAR_FILE_MODE = '100644';

/** The fingerprint value of one path: its object id, prefixed with its git mode unless it is a regular file. */
const entryValue = (mode: string, id: string): string => (mode === REGULAR_FILE_MODE ? id : `${mode} ${id}`);

class Unavailable extends Error {
  constructor(readonly reason: TreeUnavailableReason) {
    super(reason);
  }
}

const trimmed = (stdout: Buffer): string => stdout.toString('utf8').trim();
/** One path as git prints it: only the line end is not a part of it. */
const pathLine = (stdout: Buffer): string => stdout.toString('utf8').replace(/\r?\n$/, '');
const excluded = (file: string): boolean => EXCLUDED.some((prefix) => file.startsWith(prefix));
const byPath = (a: { path: string }, b: { path: string }): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

async function required(git: GitPort, args: readonly string[], cwd: string, reason: TreeUnavailableReason): Promise<Buffer> {
  const result = await git.run(args, cwd);
  if (!result.ok) throw new Unavailable(reason);
  return result.stdout;
}

interface Location {
  readonly top: string;
  readonly prefix: string;
}

async function locate(git: GitPort, projectRoot: string, strict: boolean): Promise<Location> {
  const read = async (option: string): Promise<string> => {
    const stdout = await required(git, ['rev-parse', option], projectRoot, 'not-a-git-repo');
    if (!strict) return trimmed(stdout);
    // A wrong folder name matches no file, and the project would look empty.
    if (!isUtf8(stdout)) throw new Unavailable('git-failed');
    return pathLine(stdout);
  };
  const top = await read('--show-toplevel');
  const prefix = await read('--show-prefix');
  return { top, prefix };
}

async function headCommit(git: GitPort, top: string, strict: boolean): Promise<string | null> {
  const result = await git.run(['rev-parse', '--verify', '--quiet', 'HEAD'], top);
  const commit = result.ok ? trimmed(result.stdout) : '';
  if (commit) return commit;
  if (strict) await assertUnbornBranch(git, top);
  return null;
}

/** A failed lookup looks like a branch with no commit, and the fingerprint would then miss every clean file. */
async function assertUnbornBranch(git: GitPort, top: string): Promise<void> {
  const status = await required(git, ['status', '--porcelain=v2', '--branch'], top, 'git-failed');
  if (!status.toString('utf8').split('\n').includes('# branch.oid (initial)')) throw new Unavailable('git-failed');
}

/** Project-relative path to blob or gitlink id at `commit`; empty for an unborn branch. */
async function baseMap(git: GitPort, { top, prefix }: Location, commit: string | null, strict: boolean): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (!commit) return map;
  const args = [...(strict && prefix ? [LITERAL_PATHSPECS] : []), 'ls-tree', '-r', '-z', '--full-tree', commit, ...(prefix ? ['--', prefix] : [])];
  const listing = await required(git, args, top, 'git-failed');
  if (strict && !isUtf8(listing)) throw new Unavailable('git-failed');
  for (const record of listing.toString('utf8').split('\0')) {
    const match = /^(\d+) \w+ ([0-9a-f]+)\t(.*)$/s.exec(record);
    if (!match) continue;
    const file = (match[3] as string).slice(prefix.length);
    if (!excluded(file)) map.set(file, entryValue(match[1] as string, match[2] as string));
  }
  return map;
}

async function liveDirty(git: GitPort, { top, prefix }: Location, strict: boolean): Promise<TreeDirtyEntry[]> {
  const result = await dirtyEntries(git, top, prefix || undefined, { strict });
  if (result.status === 'too-many') throw new Unavailable('too-many-changes');
  if (result.status === 'failed') throw new Unavailable('git-failed');
  return result.entries
    .filter((entry) => entry.path.startsWith(prefix))
    .map((entry) => ({ path: entry.path.slice(prefix.length), token: entry.token, ...(entry.mode ? { mode: entry.mode } : {}) }))
    .filter((entry) => !excluded(entry.path))
    .sort(byPath);
}

function overlay(base: ReadonlyMap<string, string>, dirty: readonly TreeDirtyEntry[]): Map<string, string> {
  const map = new Map(base);
  for (const { path, token, mode } of dirty) {
    if (token === DELETED) map.delete(path);
    else map.set(path, entryValue(mode ?? REGULAR_FILE_MODE, token));
  }
  return map;
}

function hashOf(map: ReadonlyMap<string, string>): string {
  const hash = createHash('sha256');
  for (const file of [...map.keys()].sort()) hash.update(`${file}\0${map.get(file) as string}\n`);
  return hash.digest('hex');
}

async function withDeadline<T>(work: Promise<T>, deadlineMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Unavailable('timeout')), deadlineMs);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

interface Observation {
  readonly tree: BoundTree;
  readonly map: ReadonlyMap<string, string>;
  readonly location: Location;
}

async function observe(git: GitPort, projectRoot: string, strict: boolean): Promise<Observation> {
  const location = await locate(git, projectRoot, strict);
  const head = await headCommit(git, location.top, strict);
  const dirty = await liveDirty(git, location, strict);
  const map = overlay(await baseMap(git, location, head, strict), dirty);
  const truncated = dirty.length > MAX_STORED_DIRTY_ENTRIES;
  const tree: BoundTree = {
    status: 'bound',
    sha256: hashOf(map),
    head,
    prefix: location.prefix,
    dirty: truncated ? [] : dirty,
    dirtyTruncated: truncated,
  };
  return { tree, map, location };
}

export interface ObserveOptions {
  /**
   * For a gated feature: a failed `HEAD` lookup is not a branch with no commit, a folder name is never a pattern, a
   * file or folder name that is not UTF-8 makes the tree unavailable, and the tree always fits the stored format.
   */
  readonly strict?: boolean;
}

export interface TreeComparison {
  readonly tree: TreeBinding;
  readonly changed: ChangedPaths;
}

const UNAVAILABLE_CHANGES: ChangedPaths = { status: 'unavailable' };

function differingPaths(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): string[] {
  const paths = new Set<string>();
  for (const [file, token] of after) if (before.get(file) !== token) paths.add(file);
  for (const file of before.keys()) if (!after.has(file)) paths.add(file);
  return [...paths].sort();
}

async function diffFrom(git: GitPort, current: Observation, from: TreeBinding | undefined, strict: boolean): Promise<ChangedPaths> {
  if (from?.status !== 'bound' || from.dirtyTruncated || !from.dirty || current.location.prefix !== from.prefix) return UNAVAILABLE_CHANGES;
  if (current.tree.sha256 === from.sha256) return { status: 'ok', paths: [] };
  const before = overlay(await baseMap(git, current.location, from.head, strict), from.dirty);
  return { status: 'ok', paths: differingPaths(before, current.map) };
}

/**
 * One scan of the live tree, plus the paths whose content differs from `from` when it is bound and can be rebuilt.
 * Changes committed after `from` count, because the comparison is content to content.
 * Never rejects: a git failure or the deadline makes the tree or the path set `unavailable`, each on its own.
 */
export async function compareTree(git: GitPort | undefined, projectRoot: string, from: TreeBinding | undefined, deadlineMs = DEFAULT_TREE_DEADLINE_MS, { strict = false }: ObserveOptions = {}): Promise<TreeComparison> {
  if (!git) return { tree: { status: 'unavailable', reason: 'git-unavailable' }, changed: UNAVAILABLE_CHANGES };
  let current: Observation;
  try {
    current = await withDeadline(observe(git, projectRoot, strict), deadlineMs);
  } catch (error) {
    return { tree: { status: 'unavailable', reason: error instanceof Unavailable ? error.reason : 'git-failed' }, changed: UNAVAILABLE_CHANGES };
  }
  const tree = strict ? storableTree(current.tree) : current.tree;
  if (tree.status === 'unavailable') return { tree, changed: UNAVAILABLE_CHANGES };
  try {
    return { tree, changed: await withDeadline(diffFrom(git, current, from, strict), deadlineMs) };
  } catch {
    return { tree, changed: UNAVAILABLE_CHANGES };
  }
}

/** One complete look at the tree. Its content list stays in memory, so the limits of the stored form do not apply to it. */
export interface TreeSnapshot { readonly tree: TreeBinding; readonly contents?: ReadonlyMap<string, string> }

export async function snapshotTree(git: GitPort | undefined, projectRoot: string, deadlineMs = DEFAULT_TREE_DEADLINE_MS, { strict = false }: ObserveOptions = {}): Promise<TreeSnapshot> {
  if (!git) return { tree: { status: 'unavailable', reason: 'git-unavailable' } };
  try {
    const { tree, map } = await withDeadline(observe(git, projectRoot, strict), deadlineMs);
    return { tree: strict ? storableTree(tree) : tree, contents: map };
  } catch (error) {
    return { tree: { status: 'unavailable', reason: error instanceof Unavailable ? error.reason : 'git-failed' } };
  }
}

/** Every path whose content differs between two looks, sorted; empty when one of them has no tree. */
export function snapshotDifference({ contents: before }: TreeSnapshot, { contents: after }: TreeSnapshot): string[] {
  return before && after ? differingPaths(before, after) : [];
}

/** Never rejects: any git failure or the deadline yields `unavailable` with a reason. */
export async function observeTree(git: GitPort | undefined, projectRoot: string, deadlineMs = DEFAULT_TREE_DEADLINE_MS, options: ObserveOptions = {}): Promise<TreeBinding> {
  return (await compareTree(git, projectRoot, undefined, deadlineMs, options)).tree;
}

/** Paths whose content differs between `from` and the live tree, sorted. Unavailable when `from` cannot be rebuilt. */
export async function changedPaths(git: GitPort, projectRoot: string, from: BoundTree, deadlineMs = DEFAULT_TREE_DEADLINE_MS): Promise<ChangedPaths> {
  return (await compareTree(git, projectRoot, from, deadlineMs)).changed;
}
