import {
  activeReviewers, applyCycleEvent, openFindings, ownedOpenFindings, requiredFixes, settle, UNAVAILABLE,
  type ChoiceEntry, type CycleContext, type CycleEvent, type CycleResult, type HumanDecision, type RecordedOutcome,
} from '../../../application/services/ReviewCycle';
import type { CycleFinding, ReviewCycleRecord } from '../../../application/services/ReviewGateState';

/**
 * Searches of the production module for a code review, with an environment that edits, undoes, and loses git.
 * `real` is a ghost value: the true content when the human made a finding a required fix. Only the checks read it.
 */

type Apply = (cycle: ReviewCycleRecord | undefined, event: CycleEvent, context: CycleContext) => CycleResult;

interface World {
  readonly cycle?: ReviewCycleRecord;
  readonly content: string;
  readonly git: boolean;
  readonly saved: { readonly content: string; readonly epoch: number };
  /** Models that this session states; an extra one can take the independence of a reviewer. */
  readonly authors: readonly string[];
  readonly real: Readonly<Record<string, string>>;
}
interface Step { readonly name: string; readonly human: boolean; readonly gitReturns: boolean; readonly next?: World; readonly problems: readonly string[] }

const AUTHOR = 'author';
const HUGE = 1_000_000;
const DISPUTE = { response: 'disputed', reason: 'See the code.', cites: 'src/a.ts' } as const;
const modelOf = (name: string): string => `model-${name}`;
const epochOf = (subject: string): number => Number(subject.slice(subject.lastIndexOf('#') + 1));

function observe(world: World): World['saved'] {
  return world.git && world.content !== world.saved.content ? { content: world.content, epoch: world.saved.epoch + 1 } : world.saved;
}
function contextOf(world: World): CycleContext {
  const content = world.git ? world.content : UNAVAILABLE;
  return { type: 'code', order: 1, content, subject: `${content}#${observe(world).epoch}` };
}

/** The checks of one stored state. */
function stateProblems(world: World): string[] {
  const { cycle } = world;
  if (!cycle) return [];
  const problems: string[] = [];
  const active = activeReviewers(cycle);
  if (cycle.rounds > 5) problems.push('more than 5 rounds');
  if (active.length > 4 || (cycle.dispatched?.length ?? 0) > 4) problems.push('more than 4 reviewers');
  if (cycle.state === 'consensus') {
    if (active.length === 0 || active.some(({ name, model }) => cycle.approvals[name] !== cycle.subject || cycle.author_models.includes(model))) problems.push('consensus without valid approvals');
    if (openFindings(cycle).length + requiredFixes(cycle).length > 0) problems.push('consensus with open work');
    if (epochOf(cycle.subject as string) !== world.saved.epoch) problems.push('out-of-date consensus is stored');
  }
  if (cycle.state === 'awaiting-choice' && (cycle.unavailable ?? []).length === 0) problems.push('no due reviewer');
  if (cycle.state === 'in-review' && openFindings(cycle).some((id) => !active.some(({ name }) => name === (cycle.findings[id] as CycleFinding).owner))) problems.push('an open finding has no active owner');
  return problems;
}

/** Sends one event; undefined when the module rejects it. */
function send(apply: Apply, world: World, event: CycleEvent): { world: World; problems: string[] } | undefined {
  let result: CycleResult;
  // The author always has a fresh check run for the current content, so only the content rules can stop a fix.
  const context = contextOf(world);
  const fixes = Object.fromEntries((world.cycle ? requiredFixes(world.cycle) : []).map((id) => [id, { check: { order: HUGE, identity: context.content, argv_sha256: 'x' } }]));
  const before = world.cycle && { ...world.cycle, fixes };
  try { result = apply(before, event, context); } catch { return undefined; }
  const real: Record<string, string> = {};
  const problems: string[] = [];
  for (const [id, finding] of Object.entries(result.cycle.findings)) {
    // Only a new human decision has the order of this event; every other required fix keeps its content.
    if (finding.state === 'required') real[id] = finding.since === context.order ? world.content : world.real[id] as string;
    if (finding.state === 'fixed' && world.cycle?.findings[id]?.state === 'required' && world.real[id] === world.content && !finding.unproven) problems.push('unchanged content closes a fix with no mark');
  }
  const next: World = { ...world, cycle: result.cycle, saved: observe(world), real };
  return { world: next, problems: [...problems, ...stateProblems(next)] };
}

const approve = (cycle: ReviewCycleRecord, name: string): RecordedOutcome => ({ result: 'approve', findings: [], answers: ownedOpenFindings(cycle, name).map((finding) => ({ finding, answer: 'resolved' as const })) });
function reject(cycle: ReviewCycleRecord, name: string): RecordedOutcome {
  const owned = ownedOpenFindings(cycle, name);
  return { result: 'reject', findings: owned.length > 0 ? [] : [{ kind: 'important' }], answers: owned.map((finding) => ({ finding, answer: 'maintained' as const })) };
}

function combinations<T>(options: readonly (readonly T[])[]): T[][] {
  return options.reduce<T[][]>((all, values) => all.flatMap((head) => values.map((value) => [...head, value])), [[]]);
}

const decisionsFor = (ids: readonly string[], fix: boolean): HumanDecision[] => ids.map((finding) => (fix ? { finding, decision: 'must-fix' } : { finding, decision: 'accept-risk', reason: 'Small.' }));

/** Every event that can matter in a state; the module rejects the ones that its rules do not permit. */
function eventsOf(world: World, names: readonly string[], replacements: number): Array<{ name: string; human: boolean; event: CycleEvent }> {
  const { cycle } = world;
  const events: Array<{ name: string; human: boolean; event: CycleEvent }> = [];
  const add = (name: string, human: boolean, event: CycleEvent): void => { events.push({ name, human, event }); };
  const reviewers = cycle?.rounds ? undefined : names.map((name) => ({ name, model: modelOf(name) }));
  const responses = cycle ? [...openFindings(cycle).map((finding) => ({ finding, ...DISPUTE })), ...requiredFixes(cycle).map((finding) => ({ finding, response: 'fixed' as const }))] : [];
  // The caller of `open` needs a git tree for a code round, so the module never sees this event without one.
  if (world.git) add('open', false, { kind: 'open', authorModels: world.authors, responses, ...(reviewers ? { reviewers } : {}) });
  if (cycle?.round_open) {
    const dispatched = cycle.dispatched as string[];
    for (const outcomes of combinations(dispatched.map((name): RecordedOutcome[] => [approve(cycle, name), reject(cycle, name), 'unavailable']))) {
      add('record', false, { kind: 'record', entries: dispatched.map((reviewer, index) => ({ reviewer, outcome: outcomes[index] as RecordedOutcome })) });
    }
  }
  if (cycle?.state === 'awaiting-choice') {
    const used = cycle.reviewers.length - names.length;
    for (const entries of combinations((cycle.unavailable as string[]).map((reviewer, index): ChoiceEntry[] => [
      { reviewer, action: 'keep' },
      { reviewer, action: 'drop', decisions: decisionsFor(ownedOpenFindings(cycle, reviewer), false) },
      { reviewer, action: 'drop', decisions: decisionsFor(ownedOpenFindings(cycle, reviewer), true) },
      ...(used + index < replacements ? [{ reviewer, action: 'replace' as const, replacement: { name: `r${used + index}`, model: modelOf(`r${used + index}`) } }] : []),
    ]))) add(`choose ${entries.map(({ action }) => action).join('+')}`, true, { kind: 'choose', choice: 'continue', entries });
    add('choose decide', true, { kind: 'choose', choice: 'decide' });
  }
  add('stop', true, { kind: 'stop' });
  const open = cycle ? openFindings(cycle) : [];
  for (const fix of open.length > 0 ? [false, true] : [false]) add(`decide ${fix ? 'must-fix' : 'accept'}`, true, { kind: 'decide', decisions: decisionsFor(open, fix), directed: [], ...(cycle && cycle.state !== 'not-started' ? {} : { humanReview: true }) });
  if (cycle && requiredFixes(cycle).length > 0) add('respond', false, { kind: 'respond', responses: requiredFixes(cycle).map((finding) => ({ finding, response: 'fixed' })) });
  return events;
}

function steps(apply: Apply, world: World, names: readonly string[], replacements: number): Step[] {
  const all: Step[] = [];
  const environment = (name: string, next: World, gitReturns = false): void => { all.push({ name, human: false, gitReturns, next, problems: [] }); };
  environment('edit or undo', { ...world, content: world.content === 'A' ? 'B' : 'A' });
  environment(world.git ? 'git is lost' : 'git returns', { ...world, git: !world.git }, !world.git);
  if (world.authors.length === 1) environment('the session states another model', { ...world, authors: [AUTHOR, modelOf(names[0] as string)] });
  const settled: World = { ...world, ...(world.cycle ? { cycle: settle(world.cycle, contextOf(world)) } : {}), saved: observe(world) };
  all.push({ name: 'status', human: false, gitReturns: false, next: settled, problems: stateProblems(settled) });
  for (const { name, human, event } of eventsOf(world, names, replacements)) {
    const sent = send(apply, world, event);
    if (sent) all.push({ name, human, gitReturns: false, next: sent.world, problems: sent.problems });
  }
  const final = world.cycle && ['escalated', 'human-decided'].includes(world.cycle.state);
  return all.map((step) => (final && !step.human && step.next?.cycle?.state !== world.cycle?.state ? { ...step, problems: [...step.problems, 'a final state is left without the human'] } : step));
}

/** One text for each class of equal states: closed findings, orders, and unused epoch numbers do not matter. */
function normalize(world: World): World {
  const { cycle } = world;
  if (!cycle) return world;
  const epochs = [...new Set([world.saved.epoch, ...[cycle.subject, ...Object.values(cycle.approvals)].flatMap((subject) => (subject ? [epochOf(subject)] : []))])].sort((a, b) => a - b);
  const rename = (subject: string): string => `${subject.split('#')[0]}#${epochs.indexOf(epochOf(subject)) + 1}`;
  const real: Record<string, string> = {};
  const findings: ReviewCycleRecord['findings'] = {};
  Object.entries(cycle.findings).filter(([, { state }]) => state === 'open' || state === 'required')
    .sort(([, a], [, b]) => (a.owner + a.state + a.base).localeCompare(b.owner + b.state + b.base))
    .forEach(([id, { by: _by, response: _response, ...finding }], index) => {
      findings[`F${index + 1}`] = { ...finding, by: 'x', since: 0, round: 0 };
      if (world.real[id]) real[`F${index + 1}`] = world.real[id] as string;
    });
  return {
    ...world, real, saved: { content: world.saved.content, epoch: epochs.indexOf(world.saved.epoch) + 1 },
    cycle: {
      ...cycle, findings, fixes: {}, events: [],
      ...(cycle.subject ? { subject: rename(cycle.subject) } : {}),
      approvals: Object.fromEntries(Object.entries(cycle.approvals).sort().map(([name, subject]) => [name, rename(subject)])),
      reviewers: cycle.reviewers.map((reviewer) => ({ ...reviewer, last_verdict_round: 0 })),
    },
  };
}

const NEW: World = { content: 'A', git: true, saved: { content: 'A', epoch: 1 }, authors: [AUTHOR], real: {} };

/** A cycle in which `used` rounds passed with no verdict, so a search with 5 rounds needs only the rest. */
function afterRounds(used: number, names: readonly string[]): World {
  let world = NEW;
  const must = (event: CycleEvent): void => { world = (send(applyCycleEvent, world, event) as { world: World }).world; };
  for (let round = 0; round < used; round += 1) {
    must({ kind: 'open', authorModels: [AUTHOR], responses: [], ...(round === 0 ? { reviewers: names.map((name) => ({ name, model: modelOf(name) })) } : {}) });
    must({ kind: 'record', entries: names.map((reviewer) => ({ reviewer, outcome: 'unavailable' })) });
    must({ kind: 'choose', choice: 'continue', entries: names.map((reviewer) => ({ reviewer, action: 'keep' })) });
  }
  return world;
}

interface SearchResult { readonly states: number; readonly problems: Record<string, string>; readonly stuck: number }

function searchAll(apply: Apply, start: World, names: readonly string[], replacements: number): SearchResult {
  const index = new Map<string, number>();
  const worlds: World[] = [];
  const parents: Array<{ from: number; name: string } | undefined> = [];
  const reverse: number[][] = [];
  const problems: Record<string, string> = {};
  const visit = (world: World, parent?: { from: number; name: string }): number => {
    const normal = normalize(world);
    const key = JSON.stringify(normal);
    const known = index.get(key);
    if (known !== undefined) return known;
    index.set(key, worlds.length);
    worlds.push(normal);
    parents.push(parent);
    reverse.push([]);
    return worlds.length - 1;
  };
  const trace = (from: number): string => {
    const names_: string[] = [];
    for (let at: number | undefined = from; at !== undefined; at = parents[at]?.from) if (parents[at]) names_.unshift((parents[at] as { name: string }).name);
    return names_.join(' > ');
  };
  visit(start);
  for (let at = 0; at < worlds.length; at += 1) {
    for (const step of steps(apply, worlds[at] as World, names, replacements)) {
      for (const problem of step.problems) problems[problem] ??= `${trace(at)} > ${step.name}`;
      const target = visit(step.next as World, { from: at, name: step.name });
      // A path to the end must not need git to return.
      if (!step.gitReturns) (reverse[target] as number[]).push(at);
    }
  }
  const ends = worlds.flatMap(({ cycle }, at) => (cycle && ['consensus', 'human-decided'].includes(cycle.state) ? [at] : []));
  const reaches = new Set(ends);
  for (const queue = [...ends]; queue.length > 0;) for (const from of reverse[queue.pop() as number] as number[]) if (!reaches.has(from)) { reaches.add(from); queue.push(from); }
  return { states: worlds.length, problems, stuck: worlds.length - reaches.size };
}

/** A small deterministic generator, so a failure can be repeated with its seed. */
function mulberry32(seed: number): () => number {
  let value = seed;
  return () => {
    value = (value + 0x6D2B79F5) | 0;
    let mixed = Math.imul(value ^ (value >>> 15), 1 | value);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

describe('search of the review cycle', () => {
  it('finds no problem in any sequence with 2 reviewers and 3 rounds', () => {
    const { states, problems, stuck } = searchAll(applyCycleEvent, afterRounds(2, ['a', 'b']), ['a', 'b'], 1);
    expect({ problems, stuck }).toEqual({ problems: {}, stuck: 0 });
    expect(states).toBeGreaterThan(100_000);
  });

  it('finds no problem in random sequences with 4 reviewers and 5 rounds', () => {
    const seed = Number(process.env.REVIEW_SEARCH_SEED ?? 20_261_229);
    const random = mulberry32(seed);
    const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)] as T;
    const names = ['a', 'b', 'c', 'd'];
    const seen = { five: 0, consensus: 0 };
    for (let run = 0; run < 600; run += 1) {
      let world = NEW;
      const path: string[] = [];
      for (let step = 0; step < 60; step += 1) {
        const all = steps(applyCycleEvent, world, names, 4);
        // Rounds are long paths, so the events of a round are more likely than an early stop.
        const forward = all.filter(({ name }) => name === 'open' || name === 'record' || name.startsWith('choose'));
        const chosen = pick(forward.length > 0 && random() < 0.7 ? forward : all.filter(({ name }) => random() < 0.1 || (name !== 'stop' && !name.startsWith('decide'))));
        if (!chosen) continue;
        path.push(chosen.name);
        expect({ seed, path, problems: chosen.problems }).toEqual({ seed, path, problems: [] });
        if (chosen.next?.cycle?.state === 'consensus' && world.cycle?.state !== 'consensus') seen.consensus += 1;
        world = normalize(chosen.next as World);
      }
      if (world.cycle?.rounds === 5) seen.five += 1;
      // The human can always end the cycle, with or without git.
      if (world.cycle?.state !== 'human-decided') {
        const end = steps(applyCycleEvent, world, names, 4).find(({ name }) => name === 'decide accept');
        expect({ seed, path, end: end?.next?.cycle?.state }).toEqual({ seed, path, end: 'human-decided' });
      }
    }
    expect(seen.five).toBeGreaterThan(20);
    expect(seen.consensus).toBeGreaterThan(20);
  });

  it('reports a cycle that keeps an out-of-date consensus', () => {
    const wrong: Apply = (cycle, event, context) => applyCycleEvent(cycle, event, event.kind === 'record' && cycle?.subject ? { ...context, subject: cycle.subject } : context);
    expect(searchAll(wrong, afterRounds(4, ['a']), ['a'], 0).problems).toHaveProperty(['out-of-date consensus is stored']);
  });

  it('reports a cycle that closes a fix on unchanged content', () => {
    const wrong: Apply = (cycle, event, context) => {
      if (event.kind !== 'respond' || !cycle) return applyCycleEvent(cycle, event, context);
      const draft = structuredClone(cycle);
      for (const id of requiredFixes(draft)) (draft.findings[id] as CycleFinding).base = 'another content';
      return applyCycleEvent(draft, event, context);
    };
    expect(searchAll(wrong, afterRounds(4, ['a']), ['a'], 0).problems).toHaveProperty(['unchanged content closes a fix with no mark']);
  });
});
