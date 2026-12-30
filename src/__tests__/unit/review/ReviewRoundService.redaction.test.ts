import { createHash } from 'node:crypto';
import { GateService } from '../../../application/services/GateService';
import { ReviewRoundService, type ReviewRoundRequest, type ReviewRoundResult } from '../../../application/services/ReviewRoundService';
import { failureOf, GatedProject, passing, type Json } from './gated-project';

const authors = [{ model: 'claude-opus-5-6', source: 'session' as const }];
const astra = { name: 'astra', provider: 'codex', model: 'gpt-6.3-astra' };
const finding = { id: 'A-1', severity: 'important', path: 'src/order.ts', line: 1, trigger: 'A second call.', impact: 'Two orders.', evidence: 'No guard.', fix: 'Add a guard.', behavioral: false };

describe('ReviewRoundService: a secret in a call', () => {
  let project: GatedProject;
  const round = async (action: string, fields: Partial<ReviewRoundRequest> = {}): Promise<ReviewRoundResult> => new ReviewRoundService(project.engine(), project.fileSystem)
    .execute({ projectRoot: project.root, featureName: 'one', type: 'code', action, expectedGateRevision: (await project.gates()).revision, ...fields });
  const open = (fields: Partial<ReviewRoundRequest> = {}) => round('open', { authors, reviewers: [astra], ...fields });
  const cycle = async (): Promise<Json> => (await project.gates()).cycles.code.at(-1);
  const events = async (): Promise<Json[]> => Promise.all((await cycle()).events.map(async ({ file }: Json) => JSON.parse(await project.read(`.spec/specs/one/${file}`))));
  const reject = async (fields: Json = {}) => {
    const { rounds, subject } = await cycle();
    const verdict = { reviewer: 'astra', type: 'code', round: rounds, subject: { change_identity: subject.split('#')[0] }, result: 'reject', complete: true, findings: [{ ...finding, ...fields }], answers: [] };
    return round('record', { verdicts: [{ reviewer: 'astra', verdict: JSON.stringify(verdict) }] });
  };

  beforeEach(async () => {
    project = await GatedProject.create();
    await project.feature();
    await new GateService(project.engine({ port: passing() }), project.fileSystem)
      .execute({ projectRoot: project.root, featureName: 'one', action: 'regression', expectedGateRevision: (await project.gates()).revision });
  });
  afterEach(() => project.remove());

  it.each<[string, Partial<ReviewRoundRequest>]>([
    ['reviewers.0.provider', { reviewers: [{ ...astra, provider: 'API_KEY=example1234' }] }],
    ['reviewers.0.model', { reviewers: [{ ...astra, model: 'https://user:example1234@example.invalid/m' }] }],
    ['reviewers.0.name', { reviewers: [{ ...astra, name: '--token example1234' }] }],
    ['authors.0.model', { authors: [{ model: 'TOKEN=example1234', source: 'session' }] }],
    ['entries.0.replacement.provider', { entries: [{ reviewer: 'astra', action: 'replace', replacement: { ...astra, provider: 'API_KEY=example1234' } }] }],
  ])('should reject a credential in %s and store nothing', async (field, fields) => {
    const before = await project.bytes();
    const error = await failureOf(open(fields));
    expect(error).toMatchObject({ code: 'InvalidParams', message: expect.stringContaining(field) });
    expect(JSON.stringify(error)).not.toContain('example1234');
    expect(await project.bytes()).toBe(before);
  });

  it('should accept a model identifier with a word such as `token`, and keep it in each record', async () => {
    const model = 'acme/tokenizer:latest';
    expect(await open({ reviewers: [{ ...astra, model }] })).toMatchObject({ handoffs: [{ model }] });
    expect((await events()).at(-1)).toMatchObject({ redactions: 0, data: { reviewers: [{ model }] } });
  });

  it('should give the stored text back, and not the text of the call', async () => {
    await open();
    const result = await round('record', { verdicts: [{ reviewer: 'astra', unavailable: 'Failed --token example5678 at the start', reason: 'run-failed' }] });
    expect(result.verdicts).toEqual([{ reviewer: 'astra', status: 'unavailable', reason: 'run-failed', detail: 'Failed --token [REDACTED] at the start' }]);
    expect((await events()).find(({ kind }) => kind === 'verdicts')).toMatchObject({ redactions: 1, data: { entries: [{ detail: 'Failed --token [REDACTED] at the start' }] } });
  });

  it('should store a long reason of an unavailable reviewer when the redaction makes it longer', async () => {
    await open();
    const result = await round('record', { verdicts: [{ reviewer: 'astra', unavailable: `${'a'.repeat(290)} --token x`, reason: 'run-failed' }] });
    expect(result.verdicts?.[0]?.detail).toHaveLength(300);
  });

  it('should redact the ID of a finding before it cuts the ID', async () => {
    await open();
    await reject({ id: `${'x'.repeat(73)} https://user:sampleSecret7@example.invalid/case` });
    expect(JSON.stringify(await events())).not.toContain('sampleSecret7');
  });

  it('should redact a position of the third model in the result', async () => {
    await open();
    await reject();
    await round('stop');
    await round('advise-open', { reviewers: [{ name: 'sol', model: 'grok-5-sol' }] });
    const position = { finding: 'F1', position: 'other', reason: 'Run it with --token example9012 again.' };
    const result = await round('advise-record', { verdicts: [{ reviewer: 'sol', verdict: JSON.stringify({ positions: [position] }) }] });
    expect(result.positions).toEqual([{ ...position, reason: 'Run it with --token [REDACTED] again.' }]);
  });

  it('should reject a reason that is above its limit after the redaction, before a write', async () => {
    await open();
    await reject();
    const secret = ' --token x';
    const respond = (reason: string) => open({ reviewers: undefined, responses: [{ finding: 'F1', response: 'disputed', reason, cites: 'src/order.ts' }] });
    const before = await project.bytes();
    const error = await failureOf(respond('a'.repeat(1_000 - secret.length) + secret));
    expect(error).toMatchObject({ code: 'InvalidParams', message: expect.stringContaining('reason') });
    expect(await project.bytes()).toBe(before);
    expect(await respond('a'.repeat(900) + secret)).toMatchObject({ round: 2, roundOpen: true });
    expect(await round('record', { verdicts: [{ reviewer: 'astra', unavailable: 'timeout', reason: 'run-failed' }] })).toMatchObject({ roundOpen: false });
  });

  it('should show a stored record that has an unknown shape as a blocker, and permit a new cycle', async () => {
    await open();
    const { events: entries } = await cycle();
    const { file } = entries.find(({ kind }: Json) => kind === 'input');
    const event = JSON.parse(await project.read(`.spec/specs/one/${file}`));
    const bytes = `${JSON.stringify({ ...event, data: { ...event.data, round: 'one' } })}\n`;
    await project.write(`.spec/specs/one/${file}`, bytes);
    const gates = await project.gates();
    gates.cycles.code[0].events.find((entry: Json) => entry.file === file).sha256 = createHash('sha256').update(bytes).digest('hex');
    await project.storeGates({ cycles: gates.cycles });
    expect((await project.engine().getFeatureStatus({ projectRoot: project.root, featureName: 'one' })).blockers).toEqual([expect.stringContaining('unknown shape')]);
    expect(await round('start-cycle', { instruction: 'Start again.' })).toMatchObject({ cycle: 2 });
  });
});
