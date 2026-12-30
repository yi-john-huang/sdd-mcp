import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Features that the packed runtime of version 7.2.1 made. `fixtures/compat-7.2.1.json` holds their files and the
 * results that this version gave for them. A test writes one of them into its own project and continues it.
 */

type Json = Record<string, any>;

export interface LegacyFeature {
  readonly name: string;
  /** Path below the folder of the feature to the exact text of the file. */
  readonly files: Readonly<Record<string, string>>;
  readonly status: Json;
  readonly summary?: Json;
  /** The result of the completion of task 1.1 and the status after it. */
  readonly completed?: Json;
  readonly statusAfter?: Json;
}

export type LegacyKey = 'closed-round' | 'open-round' | 'owner-task' | 'not-gated';

export interface Compat721 {
  readonly version: string;
  readonly features: Readonly<Record<LegacyKey, LegacyFeature>>;
  /** The project config of the feature `owner-task`. */
  readonly config: Json;
  readonly modelRoles: ReadonlyArray<{ readonly yaml: string; readonly status: number; readonly stdout: string; readonly stderr: string }>;
}

export const compat721 = JSON.parse(readFileSync(path.join(__dirname, 'fixtures', 'compat-7.2.1.json'), 'utf8')) as Compat721;

export const legacyFolder = (projectRoot: string, key: LegacyKey): string => path.join(projectRoot, '.spec', 'specs', compat721.features[key].name);

/** Writes one stored feature, in place of an earlier copy, and gives its name. */
export function writeLegacy(projectRoot: string, key: LegacyKey): string {
  const { name, files } = compat721.features[key];
  const folder = legacyFolder(projectRoot, key);
  rmSync(folder, { recursive: true, force: true });
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
    writeFileSync(path.join(folder, file), content);
  }
  if (key === 'owner-task') writeFileSync(path.join(projectRoot, '.spec', 'sdd-config.json'), JSON.stringify(compat721.config));
  return name;
}

const VARIES = /(?:_at|At|durationMs|outputSha256|outputExcerpt|fingerprint)$/;

/** Replaces each value that depends on the time, the folder of the project, or the version of Node. */
export function normalized(value: unknown, projectRoot: string): unknown {
  if (typeof value === 'string') return value.replaceAll(projectRoot, '<root>');
  if (Array.isArray(value)) return value.map((child) => normalized(child, projectRoot));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, VARIES.test(key) ? '<varies>' : normalized(child, projectRoot)]));
}
