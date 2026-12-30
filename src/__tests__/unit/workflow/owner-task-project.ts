import type { WorkflowEngineService } from '../../../application/services/WorkflowEngineService';
import { ActingPort, COMMAND, GatedProject, passing, type Json } from '../review/gated-project';
import { design, requirements, type EngineOptions } from './evidence-harness';

export const [A, B, OTHER] = ['src/a.e2e.test.ts', 'src/b.e2e.test.ts', 'src/other.e2e.test.ts'];

export interface OwnerTaskOptions {
  readonly tdd?: 'required' | 'not-applicable — a measurement';
  /** The mapped test files of task 1.1, one case for each. */
  readonly files?: readonly string[];
}

/** `E2E-1` to `E2E-n` belong to task 1.1, and `E2E-90` belongs to task 1.2, which depends on nothing. */
function tasksOf({ tdd = 'required', files = [A, B] }: OwnerTaskOptions): string {
  const task = (id: string, kind: string, artifacts: readonly string[]): string[] => [
    `### ${id} Task ${id}`, '**Covers:** FR-1, D-1', '**Dependencies:** none', `**TDD:** ${kind}`, `**Affected artifacts:** ${['src/order.ts', ...artifacts].join(', ')}`, '**Acceptance criteria:** 1. It works.', '**Verification:** Run the test.',
  ];
  const entry = (id: number, owner: string, file: string): string[] => [
    `### E2E-${id}: Case ${id}`, '**Covers:** FR-1.1', `**Owner task:** ${owner}`, `**Test file:** ${file}`, '**Given:** A cart.', '**When:** The shopper pays.', '**Then:** One order exists.',
  ];
  return ['# Tasks', '## Tasks', ...task('1.1', tdd, files), ...task('1.2', 'not-applicable — a measurement', [OTHER]), '## Acceptance regression map', ...files.flatMap((file, index) => entry(index + 1, '1.1', file)), ...entry(90, '1.2', OTHER)].join('\n');
}

/** A gated feature whose task 1.1 owns e2e cases and is in progress. */
export class OwnerTaskProject {
  private constructor(readonly project: GatedProject) {}
  static async create(options: OwnerTaskOptions & { readonly git?: boolean } = {}): Promise<OwnerTaskProject> {
    const own = new OwnerTaskProject(await GatedProject.create({ git: options.git ?? true }));
    for (const file of [...options.files ?? [A, B], OTHER]) await own.project.write(file, `test of ${file}\n`);
    const engine = own.project.engine();
    const base = { projectRoot: own.project.root, featureName: 'one' };
    await engine.initializeFeature({ ...base, description: 'x', language: 'en' });
    for (const [phase, content] of [['requirements', requirements], ['design', design], ['tasks', tasksOf(options)]] as const) {
      const { artifact, validation } = await engine.submitPhaseArtifact({ ...base, phase, content, expectedRevision: 0, expectedArtifactSha256: null, ...(phase === 'tasks' ? { reviewTestCases: false } : {}) });
      if (validation.status !== 'passed') throw new Error(JSON.stringify(validation));
      await engine.approve({ ...base, phase, expectedRevision: 1, expectedArtifactSha256: artifact.sha256 });
    }
    await engine.beginImplementation(base);
    await own.record('start');
    return own;
  }
  async spec(): Promise<Json> { return this.project.spec(); }
  async e2e(): Promise<Json> { return (await this.project.gates()).task_e2e; }
  async config(evidence: Json): Promise<void> { await this.project.write('.spec/sdd-config.json', JSON.stringify({ evidence: { regressionCommand: COMMAND, regressionCommandChanges: 1, ...evidence } })); }
  engine(options: EngineOptions = {}): WorkflowEngineService { return this.project.engine({ port: passing(), ...options }); }
  /** One call of `sdd-spec-impl` for task 1.1 with the current revision. */
  async record(action: string, fields: Json = {}, options: EngineOptions = {}): Promise<Json> {
    const { implementation } = await this.spec();
    return this.engine(options).recordTaskProgress({ projectRoot: this.project.root, featureName: 'one', taskNumber: '1.1', action, expectedRevision: implementation.revision, ...fields } as never) as Promise<Json>;
  }
  run(argv: readonly string[] = COMMAND, options: EngineOptions = {}): Promise<Json> { return this.record('record-e2e', { run: { argv } }, options); }
  /** RED and GREEN of task 1.1, with a change between them. */
  async green(): Promise<void> {
    const caller = { env: { SDD_EVIDENCE_MODE: 'self-reported' } };
    const evidence = (exitCode: number): Json => ({ evidence: { command: 'jest order', exitCode, summary: 'Expected: 1 Received: 2' } });
    await this.record('record-red', evidence(1), caller);
    await this.project.write('src/order.ts', 'export const order = 2;\n');
    await this.record('record-green', evidence(0), caller);
  }
}
export { ActingPort, COMMAND };
