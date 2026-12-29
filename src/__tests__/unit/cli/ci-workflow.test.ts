import * as fs from 'fs';
import * as path from 'path';
import { ciReport } from '../../../application/services/CiReport';
import { resolveEvidenceSettings } from '../../../application/services/EvidenceSettings';
import { NodeFileSystemAdapter } from '../../../infrastructure/adapters/NodeFileSystemAdapter';

const workflow = fs.readFileSync(path.resolve(process.cwd(), '.github/workflows/ci.yml'), 'utf8');

function jobBody(name: string): string {
  const start = workflow.indexOf(`  ${name}:`);
  expect(start).toBeGreaterThanOrEqual(0);
  const rest = workflow.slice(start + name.length + 3);
  const next = rest.search(/^ {2}[A-Za-z0-9_-]+:/m);
  return next < 0 ? rest : rest.slice(0, next);
}

function positions(body: string): { typecheck: number; lint: number; unit: number; e2e: number } {
  return {
    typecheck: body.indexOf('npm run typecheck'),
    lint: body.indexOf('npm run lint'),
    unit: body.indexOf('npm run test:unit'),
    e2e: body.indexOf('npm run test:e2e'),
  };
}

describe('CI workflow', () => {
  it.each(['test-linux', 'test-macos'])('%s runs typecheck and lint, then the unit tests, then the e2e regression tests', (job) => {
    const at = positions(jobBody(job));
    expect(at.typecheck).toBeGreaterThanOrEqual(0);
    expect(at.lint).toBeGreaterThan(at.typecheck);
    expect(at.unit).toBeGreaterThan(at.lint);
    expect(at.e2e).toBeGreaterThan(at.unit);
    // Each test then runs one time: `npm test` would run every file again.
    expect(jobBody(job)).not.toMatch(/npm test\b/);
  });

  it('chains the Linux container steps with && so any failure fails the job', () => {
    expect(jobBody('test-linux')).toMatch(/npm run build && npm run typecheck && npm run lint && npm run test:unit && npm run test:e2e/);
  });

  it('runs on each pull request to develop and master', () => {
    expect(workflow).toMatch(/pull_request:\n {4}branches: \[develop, master\]/);
  });

  it('contains the regression command of this repository, and the approval stays human', () => {
    const file = path.resolve('.spec/sdd-config.json');
    const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown> : {};
    expect(config).toEqual({ evidence: { regressionCommand: ['npm', 'run', 'test:e2e'] } });
    expect(resolveEvidenceSettings({}, config)).toMatchObject({ regressionCommand: ['npm', 'run', 'test:e2e'], warnings: [] });
  });

  it('gives the CI report `found` for this repository', async () => {
    expect(await ciReport(process.cwd(), ['npm', 'run', 'test:e2e'], new NodeFileSystemAdapter())).toEqual({ status: 'found', path: '.github/workflows/ci.yml' });
  });
});
