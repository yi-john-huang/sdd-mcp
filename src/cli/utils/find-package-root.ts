import * as fs from 'fs';
import * as path from 'path';

/**
 * Walk up the directory tree from `startDir` looking for the
 * sdd-mcp-server package root (a directory containing package.json
 * with `name === 'sdd-mcp-server'`).
 *
 * @returns The package root directory, or null if not found.
 */
export function findPackageRoot(startDir: string): string | null {
  let dir = startDir;
  while (dir !== path.dirname(dir)) {
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
        if (pkg.name === 'sdd-mcp-server') {
          return dir;
        }
      } catch {
        // Continue searching — invalid JSON, read error, etc.
      }
    }
    dir = path.dirname(dir);
  }
  return null;
}

/**
 * Resolve `dist/cli` within the sdd-mcp-server package.
 *
 * Tries multiple strategies to locate the package:
 * 1. From the running script's real location (works with npx symlinks)
 * 2. From process.cwd() (works in local dev)
 * 3. Fallback to cwd-based path
 */
export function getDistCliDir(): string {
  // Strategy 1: From the running script's real location (works with npx)
  if (process.argv[1]) {
    try {
      const realPath = fs.realpathSync(process.argv[1]);
      const scriptDir = path.dirname(realPath);
      const root = findPackageRoot(scriptDir);
      if (root) return path.join(root, 'dist', 'cli');
    } catch {
      // If realpathSync fails, fall through to other strategies
    }
  }

  // Strategy 2: From process.cwd() (works in local dev)
  const root = findPackageRoot(process.cwd());
  if (root) return path.join(root, 'dist', 'cli');

  // Strategy 3: Fallback to process.cwd() based path
  return path.join(process.cwd(), 'dist', 'cli');
}

/**
 * Get the default path for a component type based on package location.
 *
 * @param componentDir - The component directory name (skills, agents)
 */
export function resolvePackageComponentPath(componentDir: string): string {
  const dirname = getDistCliDir();
  // Try multiple paths and return the first one that exists
  const possiblePaths = [
    // Relative to dist/cli/sdd-mcp-cli.js
    path.resolve(dirname, `../../${componentDir}`),
    // Alternative: one level up
    path.resolve(dirname, `../${componentDir}`),
    // From package root when installed globally or via npx
    path.resolve(dirname, `../../../${componentDir}`),
    // From current working directory
    path.resolve(process.cwd(), `node_modules/sdd-mcp-server/${componentDir}`),
    path.resolve(process.cwd(), componentDir),
  ];

  // Debug output when DEBUG env is set
  if (process.env.DEBUG) {
    console.error(`[DEBUG] getDistCliDir() = ${dirname}`);
    console.error(`[DEBUG] Looking for ${componentDir}:`);
    for (const p of possiblePaths) {
      console.error(`  ${fs.existsSync(p) ? '✓' : '✗'} ${p}`);
    }
  }

  // Return the first path that exists
  for (const p of possiblePaths) {
    if (fs.existsSync(p)) {
      return p;
    }
  }

  // Fallback to first path (will error in manager if not found)
  return possiblePaths[0];
}
