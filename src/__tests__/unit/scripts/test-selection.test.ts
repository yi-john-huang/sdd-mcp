import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const repositoryRoot = process.cwd();
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const scripts = (JSON.parse(readFileSync(path.join(repositoryRoot, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;
const relative = (file: string): string => path.relative(repositoryRoot, file).split(path.sep).join('/');

function testFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) return testFiles(target);
    return entry.name.endsWith('.test.ts') ? [relative(target)] : [];
  });
}

/**
 * The scripts never start the real Jest here: a wrong script could run the whole suite, which contains this file.
 * npm runs the script text in a separate project whose `jest` records its arguments. The real Jest then only lists files.
 */
describe('test script selection', () => {
  let project: string;
  const argvFile = (): string => path.join(project, 'argv.json');

  beforeEach(() => {
    project = mkdtempSync(path.join(os.tmpdir(), 'sdd-test-script-'));
    const bin = path.join(project, 'node_modules', '.bin');
    mkdirSync(bin, { recursive: true });
    const stub = path.join(project, 'stub.cjs');
    writeFileSync(stub, 'require("fs").writeFileSync("argv.json", JSON.stringify(process.argv.slice(2))); process.exit(Number(process.env.STUB_EXIT));\n');
    writeFileSync(path.join(bin, 'jest'), `#!/bin/sh\nexec "${process.execPath}" "${stub}" "$@"\n`, { mode: 0o755 });
    writeFileSync(path.join(bin, 'jest.cmd'), `@"${process.execPath}" "${stub}" %*\r\n`);
    writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'probe', version: '1.0.0', scripts }));
  });
  afterEach(() => rmSync(project, { recursive: true, force: true }));

  function runScript(script: string, stubExit = 0): { status: number | null; argv: string[] } {
    rmSync(argvFile(), { force: true });
    const { status } = spawnSync(npm, ['run', '--silent', script], {
      cwd: project, encoding: 'utf8', shell: process.platform === 'win32', env: { ...process.env, STUB_EXIT: String(stubExit) },
    });
    return { status, argv: existsSync(argvFile()) ? JSON.parse(readFileSync(argvFile(), 'utf8')) as string[] : [] };
  }

  function selected(script: string): string[] {
    const jest = path.join(repositoryRoot, 'node_modules', 'jest', 'bin', 'jest.js');
    const { stdout } = spawnSync(process.execPath, [jest, '--listTests', ...runScript(script).argv], { cwd: repositoryRoot, encoding: 'utf8' });
    return stdout.split('\n').map((line) => line.trim()).filter((line) => line.endsWith('.test.ts')).map(relative).sort();
  }

  it('puts each test file in exactly one of the unit, integration, and e2e scripts', () => {
    const unit = selected('test:unit');
    expect(unit.filter((file) => /integration|e2e/.test(file))).toEqual([]);
    expect([...unit, ...selected('test:integration'), ...selected('test:e2e')].sort())
      .toEqual(testFiles(path.join(repositoryRoot, 'src', '__tests__')).sort());
  });

  it.each([0, 1])('gives exit code %i of the unit tests to the caller', (code) => {
    expect(runScript('test:unit', code)).toEqual({ status: code, argv: [expect.stringMatching(/^--testPathPattern=/), '--testPathIgnorePatterns=integration|e2e'] });
  });

  it('keeps the other test scripts', () => {
    expect(scripts).toMatchObject({
      test: 'jest',
      'test:e2e': 'jest --testPathPattern=e2e.*\\.test\\.ts$',
      'test:ci': 'jest --coverage --ci --runInBand --watchAll=false --passWithNoTests',
      validate: 'npm run typecheck && npm run lint && npm run test:ci',
    });
  });
});
