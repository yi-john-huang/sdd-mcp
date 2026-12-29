import { createHash } from 'node:crypto';
import { lstat, readlink } from 'node:fs/promises';
import path from 'node:path';
import type { GitPort } from '../../domain/ports.js';
import { resolveRange, type ResolvedRange } from './JevBaseRef.js';

export interface ManifestEntry {
  path: string;
  token: string;
  /** The git file mode when it is not a regular file's `100644`: `100755`, `120000`, or `160000`. JEV manifests drop it. */
  mode?: string;
}

export interface RangeIdentity {
  rangeBaseCommit: string;
  headCommit: string;
}

export type ChangeManifest =
  | { status: 'ok'; diffSha256: string; baseCommit: string | null; entries: ManifestEntry[]; range?: RangeIdentity }
  | { status: 'empty' }
  | { status: 'unavailable' };

export type RangeManifest = ChangeManifest | { status: 'invalid-base-ref' };

const MAX_PATHS = 2000;
const HASH_CHUNK = 200;
const DELETED = 'deleted';
const UNAVAILABLE: ChangeManifest = { status: 'unavailable' };
/** JEV's own sidecars must not influence the hash that binds them. */
const SIDECAR_PATH = /^\.spec\/(?:reviews\/|specs\/[^/]+\/review\/)/;

const text = (stdout: Buffer): string[] => stdout.toString('utf8').split('\0').filter((part) => part.length > 0);

/** Another encoding has no safe string form: the file would look deleted, and its edits would stay hidden. */
export function isUtf8(bytes: Buffer): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

type EntryKind = 'file' | 'executable' | 'symlink' | 'directory' | 'deleted' | 'other';

const EXECUTE_BITS = 0o111;

async function kindOf(root: string, file: string): Promise<EntryKind> {
  try {
    const info = await lstat(path.join(root, file));
    if (info.isFile()) return (info.mode & EXECUTE_BITS) !== 0 ? 'executable' : 'file';
    if (info.isSymbolicLink()) return 'symlink';
    return info.isDirectory() ? 'directory' : 'other';
  } catch {
    return 'deleted';
  }
}

async function baseCommit(git: GitPort, root: string): Promise<string | null> {
  const result = await git.run(['rev-parse', '--verify', '--quiet', 'HEAD'], root);
  return result.ok ? result.stdout.toString('utf8').trim() || null : null;
}

/** The 120000 blob `git add` stores for a symlink: the hash of its link text, not of its target. */
async function symlinkBlob(git: GitPort, root: string, file: string): Promise<string | undefined> {
  const target = await readlink(path.join(root, file), { encoding: 'buffer' });
  const result = await git.run(['hash-object', '--no-filters', '--stdin'], root, target);
  return result.ok ? result.stdout.toString('utf8').trim() || undefined : undefined;
}

/**
 * The 160000 gitlink `git add` stores for a submodule or embedded repository: its HEAD commit.
 * Undefined when the directory is not its own repository, has no commit, or its commit is
 * unchanged from the one recorded in `recordedIn` (only its own working tree is dirty, which
 * `git add` cannot stage).
 */
async function gitlinkCommit(git: GitPort, root: string, dir: string, recordedIn: string): Promise<string | undefined> {
  try {
    await lstat(path.join(root, dir, '.git'));
  } catch {
    return undefined;
  }
  const head = await git.run(['rev-parse', '--verify', '--quiet', 'HEAD'], path.join(root, dir));
  const commit = head.ok ? head.stdout.toString('utf8').trim() : '';
  if (!commit) return undefined;
  const recorded = await git.run(['ls-tree', '-z', recordedIn, '--', dir], root);
  const match = recorded.ok ? /^160000 commit ([0-9a-f]+)\t/.exec(recorded.stdout.toString('utf8')) : null;
  return match?.[1] === commit ? undefined : commit;
}

/** Blob ids for regular working-tree files, exactly as `git add` would store them. */
async function workingTreeBlobs(git: GitPort, root: string, files: string[]): Promise<Map<string, string> | undefined> {
  const blobs = new Map<string, string>();
  for (let start = 0; start < files.length; start += HASH_CHUNK) {
    const chunk = files.slice(start, start + HASH_CHUNK);
    const result = await git.run(['hash-object', '--', ...chunk], root);
    if (!result.ok) return undefined;
    const ids = result.stdout.toString('utf8').split('\n').filter((line) => line.length > 0);
    if (ids.length !== chunk.length) return undefined;
    chunk.forEach((file, index) => blobs.set(file, ids[index] as string));
  }
  return blobs;
}

function finish(entries: ManifestEntry[], base: string | null): ChangeManifest {
  const kept = entries
    .filter((entry) => !SIDECAR_PATH.test(entry.path))
    .map(({ path: file, token }) => ({ path: file, token }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (kept.length === 0) return { status: 'empty' };
  if (kept.length > MAX_PATHS) return UNAVAILABLE;
  const manifest = kept.map((entry) => `${entry.path}\0${entry.token}\n`).join('');
  return { status: 'ok', diffSha256: createHash('sha256').update(manifest).digest('hex'), baseCommit: base, entries: kept };
}

/**
 * One token per changed path, as `git add` would store it. `recordedIn` is the commit a nested
 * repository's gitlink is compared with: HEAD for working-tree reviews, the merge base for ranges.
 * A path in `deleted` that a plain directory now occupies is deleted: `git add` would drop it.
 */
async function tokenEntries(
  git: GitPort,
  root: string,
  paths: readonly string[],
  recordedIn: string,
  deleted: ReadonlySet<string> = new Set(),
): Promise<ManifestEntry[] | undefined> {
  const present: string[] = [];
  const executable = new Set<string>();
  const entries: ManifestEntry[] = [];
  for (const file of paths) {
    const kind = await kindOf(root, file);
    if (kind === 'file' || kind === 'executable') {
      present.push(file);
      if (kind === 'executable') executable.add(file);
    } else if (kind === 'deleted') entries.push({ path: file, token: DELETED });
    else if (kind === 'symlink') {
      const blob = await symlinkBlob(git, root, file);
      if (!blob) return undefined;
      entries.push({ path: file, token: blob, mode: '120000' });
    } else if (kind === 'directory') {
      const commit = await gitlinkCommit(git, root, file, recordedIn);
      if (commit) entries.push({ path: file, token: commit, mode: '160000' });
      else if (deleted.has(file)) entries.push({ path: file, token: DELETED });
    }
    // Other entry types (sockets, FIFOs) cannot be staged and are skipped.
  }
  const blobs = await workingTreeBlobs(git, root, present);
  if (!blobs) return undefined;
  for (const [file, blob] of blobs) entries.push({ path: file, token: blob, ...(executable.has(file) ? { mode: '100755' } : {}) });
  return entries;
}

/**
 * A folder name can have the form of a pattern, such as `:(top)`. This option also overrides the environment of git,
 * where `:(literal)` could be read as a part of the name; a conflict of the two is a failed call.
 */
export const LITERAL_PATHSPECS = '--literal-pathspecs';

const STATUS_ARGS = ['-c', 'status.renames=false', 'status', '--porcelain=v1', '-z', '--untracked-files=all'] as const;

// An untracked embedded repository is listed with a trailing slash; `git add` records it without one.
const statusPath = (record: string): string => record.slice(3).replace(/\/$/, '');
const deletedPaths = (records: readonly string[]): Set<string> =>
  new Set(records.filter((record) => record[0] === 'D' || record[1] === 'D').map(statusPath));

async function statusEntries(git: GitPort, root: string, records: readonly string[]): Promise<ManifestEntry[] | undefined> {
  return tokenEntries(git, root, records.map(statusPath), 'HEAD', deletedPaths(records));
}

async function reviewEntries(git: GitPort, root: string): Promise<ManifestEntry[] | undefined> {
  const status = await git.run(STATUS_ARGS, root);
  if (!status.ok) return undefined;
  return statusEntries(git, root, text(status.stdout));
}

/**
 * Tracked-modified, deleted, and untracked non-ignored paths under an optional pathspec, each with the token
 * `git add` would store. `root` must be the repository top level. More than 2000 paths is `too-many`.
 * With `strict`, the pathspec is one literal path, and a path that is not UTF-8 is `failed`.
 */
export async function dirtyEntries(
  git: GitPort,
  root: string,
  pathspec?: string,
  { strict = false }: { readonly strict?: boolean } = {},
): Promise<{ status: 'ok'; entries: ManifestEntry[] } | { status: 'too-many' } | { status: 'failed' }> {
  const status = await git.run(pathspec ? [...(strict ? [LITERAL_PATHSPECS] : []), ...STATUS_ARGS, '--', pathspec] : STATUS_ARGS, root);
  if (!status.ok || (strict && !isUtf8(status.stdout))) return { status: 'failed' };
  const records = text(status.stdout);
  if (records.length > MAX_PATHS) return { status: 'too-many' };
  const entries = await statusEntries(git, root, records);
  return entries ? { status: 'ok', entries } : { status: 'failed' };
}

/** Every path that differs between the merge base and the working tree, plus untracked files. */
async function rangeEntries(git: GitPort, root: string, range: RangeIdentity): Promise<ManifestEntry[] | undefined> {
  const diff = await git.run(['diff', '--name-status', '--no-renames', '--no-ext-diff', '-z', range.rangeBaseCommit, '--'], root);
  const status = await git.run(STATUS_ARGS, root);
  if (!diff.ok || !status.ok) return undefined;
  const paths = new Set(text(status.stdout).filter((record) => record.startsWith('?? ')).map(statusPath));
  const removed = new Set<string>();
  const parts = text(diff.stdout);
  for (let index = 0; index + 1 < parts.length; index += 2) {
    const file = parts[index + 1] as string;
    // A path the commit tracked and the tree no longer holds is deleted, even if a directory now sits there.
    if (parts[index] === 'D' && !paths.has(file)) removed.add(file);
    else paths.add(file);
  }
  const entries = await tokenEntries(git, root, [...paths], range.rangeBaseCommit);
  return entries && [...[...removed].map((file) => ({ path: file, token: DELETED })), ...entries];
}

async function stagedEntries(git: GitPort, root: string): Promise<ManifestEntry[] | undefined> {
  const diff = await git.run(['diff', '--cached', '--name-status', '--no-renames', '-z'], root);
  if (!diff.ok) return undefined;
  const parts = text(diff.stdout);
  const entries: ManifestEntry[] = [];
  const live: string[] = [];
  for (let index = 0; index + 1 < parts.length; index += 2) {
    const file = parts[index + 1] as string;
    if (parts[index] === 'D') entries.push({ path: file, token: DELETED });
    else live.push(file);
  }
  if (live.length > 0) {
    const listing = await git.run(['ls-files', '-s', '-z', '--', ...live], root);
    if (!listing.ok) return undefined;
    for (const record of text(listing.stdout)) {
      const match = /^\d+ ([0-9a-f]+) \d\t(.*)$/s.exec(record);
      if (match) entries.push({ path: match[2] as string, token: match[1] as string });
    }
  }
  return entries;
}

async function build(
  git: GitPort,
  root: string,
  entriesOf: (git: GitPort, root: string) => Promise<ManifestEntry[] | undefined>,
): Promise<ChangeManifest> {
  try {
    const entries = await entriesOf(git, root);
    if (!entries) return UNAVAILABLE;
    return finish(entries, await baseCommit(git, root));
  } catch {
    return UNAVAILABLE;
  }
}

/** Working-tree changes plus untracked files; compares equal to a full stage of the same content. */
export function buildReviewManifest(git: GitPort, projectRoot: string): Promise<ChangeManifest> {
  return build(git, projectRoot, reviewEntries);
}

/** Staged changes only, hashed with the same definition as the review manifest. */
export function buildStagedManifest(git: GitPort, projectRoot: string): Promise<ChangeManifest> {
  return build(git, projectRoot, stagedEntries);
}

/**
 * Everything that differs between merge-base(baseRef, HEAD) and the working tree: committed,
 * staged, unstaged, and untracked changes, tokenized exactly like the review manifest. `baseRef`
 * must already be well formed; an unresolvable one yields `invalid-base-ref`.
 */
export async function buildRangeManifest(git: GitPort, projectRoot: string, baseRef: string): Promise<RangeManifest> {
  try {
    const resolved: ResolvedRange = await resolveRange(git, projectRoot, baseRef);
    if (!resolved.ok) return { status: 'invalid-base-ref' };
    const range: RangeIdentity = { rangeBaseCommit: resolved.rangeBaseCommit, headCommit: resolved.headCommit };
    const entries = await rangeEntries(git, projectRoot, range);
    if (!entries) return UNAVAILABLE;
    const manifest = finish(entries, range.headCommit);
    return manifest.status === 'ok' ? { ...manifest, range } : manifest;
  } catch {
    return UNAVAILABLE;
  }
}
