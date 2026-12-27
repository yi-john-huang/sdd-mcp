import {
  applyEdits,
  createScanner,
  getNodeValue,
  parseTree,
  SyntaxKind,
  type Edit,
  type Node as JsoncNode,
  type ParseError,
} from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';
import {
  CLAUDE_PERMISSION_RULE,
  findCodexRegion,
  semanticHash,
  SERVER_NAME,
  sha256,
  TOOL_TIMEOUT_SEC,
  uniqueJsoncProperty,
  type RuntimeRegistrationRecord,
} from './mcp-registration.js';

/** Result of one pure text cleanup. The caller owns every filesystem effect. */
export type CleanupEdit =
  | { kind: 'unchanged' }
  | { kind: 'edit'; next: string; detail: string }
  | { kind: 'delete'; detail: string }
  | { kind: 'preserve'; reason: string };

const UNCHANGED: CleanupEdit = { kind: 'unchanged' };
export const GITIGNORE_START = '# BEGIN sdd-mcp generated agent files';
const GITIGNORE_END = '# END sdd-mcp generated agent files';
export const PER_REPO_IGNORES: ReadonlySet<string> = new Set(['.claude', '.agents', '.codex', '.omp', '.sdd-mcp']);

export interface SurvivingIgnoreDirectories {
  root: ReadonlySet<string>;
  nested: ReadonlySet<string>;
}
const SDD_PACKAGE = 'sdd-mcp-server';
/** Settings, next to `command` and `args`, that an installer wrote, with the values that it wrote. */
type GeneratedSettings = Readonly<Record<string, (value: unknown) => boolean>>;
const JSONC_SETTINGS: GeneratedSettings = { type: value => value === 'stdio' };
const ANTIGRAVITY_SETTINGS: GeneratedSettings = { ...JSONC_SETTINGS, timeoutSeconds: value => value === TOOL_TIMEOUT_SEC };
const CODEX_SETTINGS: GeneratedSettings = {
  required: value => value === true,
  default_tools_approval_mode: value => value === 'auto',
  startup_timeout_sec: value => value === 30,
  tool_timeout_sec: value => value === TOOL_TIMEOUT_SEC,
};

/**
 * Remove `mcpServers["sdd-mcp"]` when SDD wrote it and nobody changed it. A manifest hash is the only accepted proof
 * when one exists; without a manifest record, the entry must have exactly the generated shape.
 */
export function removeJsoncServer(source: string, ownedHashes: readonly string[], antigravity = false): CleanupEdit {
  return editJsonc(source, tree => {
    const servers = uniqueJsoncProperty(tree, 'mcpServers', 'root');
    const entry = uniqueJsoncProperty(servers, SERVER_NAME, 'mcpServers');
    if (!entry?.parent) return UNCHANGED;
    const label = `mcpServers["${SERVER_NAME}"]`;
    assertNoDuplicateJsoncProperties(entry, label);
    const value: unknown = getNodeValue(entry);
    if (ownedHashes.length > 0) {
      if (!ownedHashes.includes(semanticHash(value))) {
        return { kind: 'preserve', reason: `${label} was modified after its installation` };
      }
    } else {
      const difference = describeDifference(value, antigravity ? ANTIGRAVITY_SETTINGS : JSONC_SETTINGS);
      if (difference) return { kind: 'preserve', reason: `${label} ${difference}` };
    }
    if (hasComments(source, entry.parent)) {
      return { kind: 'preserve', reason: `${label} was modified: it contains a comment` };
    }
    const next = removeListItem(source, entry.parent);
    const detail = `removed ${label}`;
    return isTrivialJsonc(next, ['mcpServers']) ? { kind: 'delete', detail } : { kind: 'edit', next, detail };
  });
}

/** Remove the SDD tool permission, then the `allow` and `permissions` containers that it leaves empty. */
export function removeClaudePermission(source: string): CleanupEdit {
  return editJsonc(source, tree => {
    let next = source;
    let current: JsoncNode | undefined = tree;
    for (;;) {
      const rule = allowNode(current)?.children?.find(item => item.value === CLAUDE_PERMISSION_RULE);
      if (!rule) break;
      next = removeListItem(next, rule);
      current = parseJsoncObject(next);
    }
    if (next === source) return UNCHANGED;
    for (const find of [allowNode, permissionsNode]) {
      const container: JsoncNode | undefined = find(current);
      if (!container?.parent || container.children?.length || hasComments(next, container.parent)) break;
      next = removeListItem(next, container.parent);
      current = parseJsoncObject(next);
    }
    const detail = `removed "${CLAUDE_PERMISSION_RULE}" from permissions.allow`;
    return isTrivialJsonc(next, []) ? { kind: 'delete', detail } : { kind: 'edit', next, detail };
  });
}

/** Strip the marked runtime region from a Codex config when the manifest, or its exact generated shape, proves ownership. */
export function removeCodexServer(source: string, records: readonly RuntimeRegistrationRecord[]): CleanupEdit {
  let parsed: Record<string, unknown>;
  let managed: ReturnType<typeof findCodexRegion>;
  try {
    parsed = parseToml(source);
    managed = findCodexRegion(source);
  } catch (error) {
    return { kind: 'preserve', reason: `malformed: ${errorText(error)}` };
  }
  const label = `[mcp_servers.'${SERVER_NAME}']`;
  if (!managed) {
    return serverEntry(parsed) === undefined
      ? UNCHANGED
      : { kind: 'preserve', reason: `${label} is outside the sdd-mcp managed markers` };
  }
  const region = managed.region.endsWith('\n') ? managed.region : `${managed.region}\n`;
  const owned = records.length > 0
    ? records.some(record => ownsCodexRegion(record, region, serverEntry(parsed)))
    : holdsOnlyGeneratedServer(region);
  if (!owned) return { kind: 'preserve', reason: `the sdd-mcp managed region with ${label} was modified` };

  // The installer put one blank line before the region.
  const before = managed.after === '' ? managed.before.replace(/\n\r?\n$/, '\n') : managed.before;
  const next = `${before}${managed.after}`;
  if (!leavesOtherSettings(parsed, next)) {
    return { kind: 'preserve', reason: `settings outside the managed region depend on ${label}` };
  }
  const detail = `removed ${label}`;
  return next.trim() === '' ? { kind: 'delete', detail } : { kind: 'edit', next, detail };
}

/** Drop unused per-repository install directories from the SDD ignore block; keep surviving dirs, review sidecars, and user lines. */
export function cleanGitignoreBlock(
  source: string,
  keep: SurvivingIgnoreDirectories = { root: new Set(), nested: new Set() },
): CleanupEdit {
  const lines = source.split(/(?<=\n)/);
  const positions = (marker: string): number[] => lines.flatMap((line, index) => line.trim() === marker ? [index] : []);
  const starts = positions(GITIGNORE_START);
  const ends = positions(GITIGNORE_END);
  if (starts.length === 0 && ends.length === 0) return UNCHANGED;
  if (starts.length !== 1 || ends.length !== 1 || starts[0] > ends[0]) {
    return { kind: 'preserve', reason: 'partial or repeated sdd-mcp ignore markers' };
  }
  const block = lines.slice(starts[0] + 1, ends[0]);
  const keptDirs = new Set<string>();
  const kept = block.filter(line => {
    const trimmed = line.trim();
    const anchored = trimmed.startsWith('/');
    const dir = trimmed.replace(/^\//, '').replace(/\/$/, '').toLowerCase();
    if (!PER_REPO_IGNORES.has(dir)) return true;
    if (keep.root.has(dir) || (!anchored && keep.nested.has(dir))) {
      keptDirs.add(`${dir}/`);
      return true;
    }
    return false;
  });
  if (kept.some(line => line.trim() !== '')) {
    if (kept.length === block.length) return UNCHANGED;
    const next = [...lines.slice(0, starts[0] + 1), ...kept, ...lines.slice(ends[0])].join('');
    const suffix = keptDirs.size > 0
      ? ` (kept ${[...keptDirs].sort().join(', ')} for surviving files)`
      : '';
    return { kind: 'edit', next, detail: `removed per-repository install directories from the sdd-mcp block${suffix}` };
  }
  const before = lines.slice(0, starts[0]);
  const after = lines.slice(ends[0] + 1);
  if (before[before.length - 1]?.trim() === '' && (after[0] ?? '').trim() === '') before.pop();
  return { kind: 'edit', next: [...before, ...after].join(''), detail: 'removed the empty sdd-mcp block' };
}

function editJsonc(source: string, edit: (tree: JsoncNode) => CleanupEdit): CleanupEdit {
  if (source.trim() === '') return UNCHANGED;
  try {
    const tree = parseJsoncObject(source);
    if (!tree) return { kind: 'preserve', reason: 'malformed JSONC' };
    const result = edit(tree);
    return result.kind === 'edit' && !parseJsoncObject(result.next)
      ? { kind: 'preserve', reason: 'the entry cannot be removed without breaking the file' }
      : result;
  } catch (error) {
    return { kind: 'preserve', reason: `ambiguous JSONC: ${errorText(error)}` };
  }
}

function parseJsoncObject(source: string): JsoncNode | undefined {
  const errors: ParseError[] = [];
  const tree = parseTree(source, errors, { allowTrailingComma: true });
  return errors.length === 0 && tree?.type === 'object' ? tree : undefined;
}

/** Reject duplicate keys at any depth so JSONC evaluation cannot mask an earlier user value. */
function assertNoDuplicateJsoncProperties(node: JsoncNode, context: string): void {
  if (node.type === 'object') {
    const seen = new Set<string>();
    for (const child of node.children ?? []) {
      if (child.type !== 'property' || !child.children?.[0]) continue;
      const key = String(child.children[0].value);
      if (seen.has(key)) throw new Error(`Duplicate JSONC property ${context}.${key}`);
      seen.add(key);
      if (child.children[1]) assertNoDuplicateJsoncProperties(child.children[1], `${context}.${key}`);
    }
  } else if (node.type === 'array') {
    for (const [index, child] of (node.children ?? []).entries()) {
      assertNoDuplicateJsoncProperties(child, `${context}[${index}]`);
    }
  }
}

function permissionsNode(tree: JsoncNode | undefined): JsoncNode | undefined {
  const node = uniqueJsoncProperty(tree, 'permissions', 'root');
  return node?.type === 'object' ? node : undefined;
}

function allowNode(tree: JsoncNode | undefined): JsoncNode | undefined {
  const node = uniqueJsoncProperty(permissionsNode(tree), 'allow', 'permissions');
  return node?.type === 'array' ? node : undefined;
}

/**
 * Remove one property or array item together with exactly one separating comma.
 * jsonc-parser's own `modify` also deletes the comments between neighbours, so compute the edits here.
 */
function removeListItem(source: string, item: JsoncNode): string {
  const siblings = item.parent?.children ?? [];
  const previous = siblings[siblings.indexOf(item) - 1];
  let start = item.offset;
  let end = item.offset + item.length;
  const edits: Edit[] = [];
  const following = commaAfter(source, end);
  if (following !== undefined && source.slice(end, following).trim() === '') end = following + 1;
  else {
    const comma = following ?? (previous && commaAfter(source, previous.offset + previous.length));
    if (comma !== undefined) edits.push({ offset: comma, length: 1, content: '' });
  }
  const lineStart = source.lastIndexOf('\n', start - 1) + 1;
  const lineEnd = source.indexOf('\n', end) + 1;
  if (lineEnd > 0 && source.slice(lineStart, start).trim() === '' && source.slice(end, lineEnd).trim() === '') {
    start = lineStart;
    end = lineEnd;
  }
  edits.push({ offset: start, length: end - start, content: '' });
  return applyEdits(source, edits);
}

function commaAfter(source: string, offset: number): number | undefined {
  const scanner = createScanner(source, true);
  scanner.setPosition(offset);
  return scanner.scan() === SyntaxKind.CommaToken ? scanner.getTokenOffset() : undefined;
}

/** Scan from the start of the file, so that comment markers inside strings never count. */
function hasComments(source: string, range: { offset: number; length: number } = { offset: 0, length: source.length }): boolean {
  const scanner = createScanner(source, false);
  for (let token = scanner.scan(); token !== SyntaxKind.EOF; token = scanner.scan()) {
    const offset = scanner.getTokenOffset();
    if (offset >= range.offset + range.length) return false;
    if (offset >= range.offset && (token === SyntaxKind.LineCommentTrivia || token === SyntaxKind.BlockCommentTrivia)) return true;
  }
  return false;
}

/** True for a comment-free `{}`, or one whose only properties are empty objects named in `emptyKeys`. */
function isTrivialJsonc(source: string, emptyKeys: readonly string[]): boolean {
  const tree = parseJsoncObject(source);
  if (!tree || hasComments(source)) return false;
  return Object.entries(getNodeValue(tree) as Record<string, unknown>)
    .every(([key, value]) => emptyKeys.includes(key) && JSON.stringify(value) === '{}');
}

/** Say how an entry differs from a generated one, naming keys but never values. Undefined means that it does not differ. */
function describeDifference(value: unknown, settings: GeneratedSettings): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'is not a server entry';
  const { command, args = [], ...rest } = value as Record<string, unknown>;
  if (typeof command !== 'string' || !Array.isArray(args) || !args.every((arg): arg is string => typeof arg === 'string')
    || !startsSddServer([command, ...args])) {
    return 'does not run sdd-mcp-server the way that an install wrote it';
  }
  const custom = Object.keys(rest).filter(key => !Object.hasOwn(settings, key) || !settings[key](rest[key]));
  return custom.length > 0 ? `was modified: ${custom.join(', ')}` : undefined;
}

/** Recognize the exact historical commands that an installer wrote: bare binary or bare npx with the package. */
function startsSddServer(tokens: readonly string[]): boolean {
  const command = bareCommand(tokens[0]);
  if (command === 'cmd' && tokens[1]?.toLowerCase() === '/c') return startsSddServer(tokens.slice(2));
  if (command !== 'npx') return tokens.length === 1 && command === SDD_PACKAGE;
  const afterNpx = tokens.slice(1);
  const rest = afterNpx[0] === '-y' || afterNpx[0] === '--yes' ? afterNpx.slice(1) : afterNpx;
  if (/^(?:--package=|-p=)/.test(rest[0] ?? '')) return rest.length === 2 && isPackageSpec(rest[0].replace(/^[^=]*=/, '')) && rest[1] === SDD_PACKAGE;
  return rest.length === 1 && isPackageSpec(rest[0]);
}

function bareCommand(token: string | undefined): string | undefined {
  if (!token || token.includes('/') || token.includes('\\')) return undefined;
  return token.replace(/\.(?:cmd|exe)$/i, '').toLowerCase();
}

function isPackageSpec(token: string): boolean {
  return /^sdd-mcp-server(?:@(?:latest|\d+\.\d+\.\d+))?$/.test(token);
}

function serverEntry(config: Record<string, unknown>): unknown {
  const servers = config.mcp_servers;
  return servers && typeof servers === 'object' ? (servers as Record<string, unknown>)[SERVER_NAME] : undefined;
}

/** A manifest record decides alone: a mismatch is a user change, whatever the region runs. */
function ownsCodexRegion(record: RuntimeRegistrationRecord, region: string, entry: unknown): boolean {
  return record.managedRegionSha256 === undefined
    ? record.entrySemanticSha256 === semanticHash(entry) && holdsOnlySddServer(region) && !hasTomlComment(region)
    : record.managedRegionSha256 === sha256(Buffer.from(region));
}

function holdsOnlyGeneratedServer(region: string): boolean {
  if (!holdsOnlySddServer(region) || hasTomlComment(region)) return false;
  const entry = serverEntry(parseToml(region));
  return (entry as { command?: unknown }).command === 'npx' && describeDifference(entry, CODEX_SETTINGS) === undefined;
}

function holdsOnlySddServer(region: string): boolean {
  try {
    const parsed = parseToml(region);
    const entry = serverEntry(parsed);
    return Object.keys(parsed).join() === 'mcp_servers'
      && Object.keys(parsed.mcp_servers as object).join() === SERVER_NAME
      && entry !== null && typeof entry === 'object';
  } catch {
    return false;
  }
}

/** Generated regions contain `#` only in the first and last marker lines. */
function hasTomlComment(region: string): boolean {
  return region.trimEnd().split('\n').slice(1, -1).some(line => line.includes('#'));
}

/** The remaining TOML must be valid and equal to the original minus the SDD server. */
function leavesOtherSettings(original: Record<string, unknown>, next: string): boolean {
  const withoutSdd = (config: Record<string, unknown>): string => {
    const servers = Object.entries((config.mcp_servers ?? {}) as Record<string, unknown>).filter(([name]) => name !== SERVER_NAME);
    return semanticHash({ ...config, mcp_servers: Object.fromEntries(servers) });
  };
  try {
    const parsed = parseToml(next);
    return serverEntry(parsed) === undefined && withoutSdd(parsed) === withoutSdd(original);
  } catch {
    return false;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message.split('\n', 1)[0] : 'unknown error';
}
