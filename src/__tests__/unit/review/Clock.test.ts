import { ReviewRoundService } from '../../../application/services/ReviewRoundService';
import type { Clock } from '../../../domain/ports';
import { SystemClockAdapter } from '../../../infrastructure/adapters/SystemClockAdapter';
import { checkClarity } from '../../helpers/message-clarity';
import { requirements } from '../workflow/evidence-harness';
import { GatedProject, type Json } from './gated-project';

const read = (value: string | undefined): { clock: SystemClockAdapter; lines: string[] } => {
  const lines: string[] = [];
  return { clock: SystemClockAdapter.fromEnvironment({ SDD_CLOCK_OFFSET_MS: value }, (line) => lines.push(line)), lines };
};

describe('SystemClockAdapter', () => {
  it.each([['0', 0], ['60000', 60_000], ['86400000', 86_400_000]])('uses the offset %s', (value, offsetMs) => {
    const { clock, lines } = read(value);
    expect({ offsetMs: clock.offsetMs, lines }).toEqual({ offsetMs, lines: [] });
    expect(Math.abs(clock.now().getTime() - Date.now() - offsetMs)).toBeLessThan(5_000);
  });

  it('uses 0 with no variable and gives no warning', () => {
    const { clock, lines } = read(undefined);
    expect({ offsetMs: clock.offsetMs, lines }).toEqual({ offsetMs: 0, lines: [] });
  });

  it.each(['86400001', '-1', '1.5', 'soon', '', ' 5', '1e3'])('ignores the value %j with one warning', (value) => {
    const { clock, lines } = read(value);
    expect(clock.offsetMs).toBe(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('SDD_CLOCK_OFFSET_MS');
    expect(checkClarity(lines[0]!, { maxSentences: 2, maxWords: 25 })).toMatchObject({ ok: true });
  });
});

describe('the clock of ReviewRoundService', () => {
  let project: GatedProject;
  beforeEach(async () => { project = await GatedProject.create({ git: false }); });
  afterEach(() => project.remove());

  const start = async (clock?: Clock): Promise<Json> => {
    const [projectRoot, featureName, engine] = [project.root, 'one', project.engine()];
    await engine.initializeFeature({ projectRoot, featureName, description: 'x', language: 'en' });
    await engine.submitPhaseArtifact({ projectRoot, featureName, phase: 'requirements', content: requirements, expectedRevision: 0, expectedArtifactSha256: null });
    const service: ReviewRoundService = new (ReviewRoundService as any)(engine, project.fileSystem, ...(clock ? [clock] : []));
    return service.execute({ projectRoot, featureName, type: 'requirements', action: 'open', expectedGateRevision: 0, authors: [{ model: 'claude-opus-5-6', source: 'session' }], reviewers: [{ name: 'astra', model: 'gpt-6.3-astra' }] });
  };
  const storedAt = async (): Promise<string> => JSON.parse(await project.read(`.spec/specs/one/${(await project.gates()).cycles.requirements[0].events[0].file}`)).at;

  it('gives the time of each record, and shows an offset in the result', async () => {
    const result = await start({ offsetMs: 60_000, now: () => new Date('2027-01-01T00:00:00.000Z') });
    expect(result).toMatchObject({ roundOpen: true, clockOffsetMs: 60_000 });
    expect(await storedAt()).toBe('2027-01-01T00:00:00.000Z');
  });

  it('uses the system time with no clock and shows no offset', async () => {
    expect(await start()).not.toHaveProperty('clockOffsetMs');
    expect(Math.abs(Date.parse(await storedAt()) - Date.now())).toBeLessThan(60_000);
  });
});
