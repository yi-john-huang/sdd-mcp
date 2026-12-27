import { INSTALL_MANIFEST_SCHEMA_VERSION } from '../../shared/version.js';
import { isInstallTarget, type ComponentType, type InstallProfile, type InstallTarget } from '../install-target.js';
import type { RuntimeRegistrationRecord } from '../tool-support/mcp-registration.js';

export interface ManifestFile {
  sha256: string;
  component: ComponentType | 'root';
}

export interface ManifestTarget {
  profile: InstallProfile;
  packageVersion: string;
  rendererVersion: number;
  files: Record<string, ManifestFile>;
  registrations: RuntimeRegistrationRecord[];
}

export interface InstallManifest {
  schemaVersion: number;
  targets: Partial<Record<InstallTarget, ManifestTarget>>;
  shared: Record<string, {
    sha256: string;
    component: 'steering' | 'gitignore';
    mutable: boolean;
  }>;
}

const ENTRY_ERROR = 'Invalid install manifest ownership entry';
const TARGET_ERROR = 'Invalid install manifest target metadata';
const REGISTRATION_ERROR = 'Invalid install manifest registration entry';
const SCHEMA_ERROR = 'Unsupported install manifest schema';
const REGISTRATION_KEYS = [
  'path', 'serverName', 'entrySemanticSha256', 'managedRegionSha256', 'permissionPath', 'permissionSemanticSha256',
];
const COMPONENTS: ReadonlySet<unknown> = new Set(['root', 'skills', 'steering', 'rules', 'contexts', 'agents', 'hooks']);

/**
 * Parse a v1 or v2 install manifest and upgrade it to the current shape.
 * `validatePath` must throw when a recorded path is unsafe for the caller.
 */
export function parseInstallManifest(bytes: Buffer, validatePath: (relativePath: string) => void): InstallManifest {
  const parsed = requireRecord(JSON.parse(bytes.toString('utf8')) as unknown, SCHEMA_ERROR);
  if (!hasOnlyKeys(parsed, ['schemaVersion', 'targets', 'shared'])
    || (parsed.schemaVersion !== 1 && parsed.schemaVersion !== INSTALL_MANIFEST_SCHEMA_VERSION)) {
    throw new Error(SCHEMA_ERROR);
  }
  const targetsRaw = requireRecord(parsed.targets, SCHEMA_ERROR);
  const sharedRaw = requireRecord(parsed.shared, SCHEMA_ERROR);
  const targets = Object.create(null) as InstallManifest['targets'];
  for (const [name, value] of Object.entries(targetsRaw)) {
    if (!isInstallTarget(name)) throw new Error('Invalid install manifest target');
    targets[name] = parseTarget(requireRecord(value, ENTRY_ERROR), parsed.schemaVersion === 1, validatePath);
  }
  const shared = Object.create(null) as InstallManifest['shared'];
  for (const [relativePath, value] of Object.entries(sharedRaw)) {
    validateManifestPath(relativePath, validatePath);
    const record = requireRecord(value, ENTRY_ERROR);
    if (!hasOnlyKeys(record, ['sha256', 'component', 'mutable'])
      || !isSha256(record.sha256)
      || (record.component !== 'steering' && record.component !== 'gitignore')
      || typeof record.mutable !== 'boolean') {
      throw new Error(ENTRY_ERROR);
    }
    shared[relativePath] = { sha256: record.sha256, component: record.component, mutable: record.mutable };
  }
  return { schemaVersion: INSTALL_MANIFEST_SCHEMA_VERSION, targets, shared };
}

function parseTarget(
  target: Record<string, unknown>,
  legacySchema: boolean,
  validatePath: (relativePath: string) => void,
): ManifestTarget {
  if (!hasOnlyKeys(target, ['profile', 'packageVersion', 'rendererVersion', 'files', 'registrations'])
    || (target.profile !== 'lean' && target.profile !== 'full')
    || typeof target.packageVersion !== 'string'
    || target.packageVersion.length === 0
    || !Number.isInteger(target.rendererVersion)
    || (target.rendererVersion as number) < 1) {
    throw new Error(TARGET_ERROR);
  }
  const files = Object.create(null) as Record<string, ManifestFile>;
  for (const [relativePath, value] of Object.entries(requireRecord(target.files, ENTRY_ERROR))) {
    validateManifestPath(relativePath, validatePath);
    const record = requireRecord(value, ENTRY_ERROR);
    if (!hasOnlyKeys(record, ['sha256', 'component']) || !isSha256(record.sha256) || !isManifestComponent(record.component)) {
      throw new Error(ENTRY_ERROR);
    }
    files[relativePath] = { sha256: record.sha256, component: record.component };
  }
  return {
    profile: target.profile,
    packageVersion: target.packageVersion,
    rendererVersion: target.rendererVersion as number,
    files,
    registrations: parseRegistrations(target.registrations, legacySchema, validatePath),
  };
}

function parseRegistrations(
  value: unknown,
  legacySchema: boolean,
  validatePath: (relativePath: string) => void,
): RuntimeRegistrationRecord[] {
  if (legacySchema) {
    if (value !== undefined) throw new Error(REGISTRATION_ERROR);
    return [];
  }
  if (!Array.isArray(value) || value.length > 1) throw new Error(REGISTRATION_ERROR);
  return value.map((entry: unknown) => {
    const registration = requireRecord(entry, REGISTRATION_ERROR);
    if (!hasOnlyKeys(registration, REGISTRATION_KEYS)
      || registration.serverName !== 'sdd-mcp'
      || !isSha256(registration.entrySemanticSha256)
      || (registration.permissionSemanticSha256 !== undefined && registration.permissionPath === undefined)) {
      throw new Error(REGISTRATION_ERROR);
    }
    return {
      path: requireManifestPath(registration.path, validatePath),
      serverName: 'sdd-mcp',
      entrySemanticSha256: registration.entrySemanticSha256,
      managedRegionSha256: optionalSha256(registration.managedRegionSha256),
      permissionPath: registration.permissionPath === undefined
        ? undefined
        : requireManifestPath(registration.permissionPath, validatePath),
      permissionSemanticSha256: optionalSha256(registration.permissionSemanticSha256),
    };
  });
}

function requireRecord(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(message);
  return value as Record<string, unknown>;
}

function requireManifestPath(value: unknown, validatePath: (relativePath: string) => void): string {
  if (typeof value !== 'string') throw new Error('Invalid install manifest path');
  validateManifestPath(value, validatePath);
  return value;
}

function validateManifestPath(value: string, validatePath: (relativePath: string) => void): void {
  if (!value || value.includes('\\') || value.includes('\0')) throw new Error('Invalid install manifest path');
  validatePath(value);
}

function optionalSha256(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!isSha256(value)) throw new Error(REGISTRATION_ERROR);
  return value;
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(record).every((key) => allowed.includes(key));
}

function isManifestComponent(value: unknown): value is ManifestFile['component'] {
  return COMPONENTS.has(value);
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}
