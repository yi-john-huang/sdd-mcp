import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  isIndependent, lostIndependence, normalizeAuthors, normalizeModel, selectReviewers, type AuthorEntry,
} from '../../../application/services/ReviewerIndependence';
import type { GovernanceError } from '../../../application/services/WorkflowErrors';
import { checkClarity } from '../../helpers/message-clarity';
import { extractMessagesFromSource } from '../../helpers/message-extractor';

const thrown = (action: () => unknown): GovernanceError | undefined => {
  try { action(); return undefined; } catch (error) { return error as GovernanceError; }
};
const session = (model: string): AuthorEntry => ({ model, source: 'session' });
const authorModels = (...models: string[]): string[] => normalizeAuthors(models.map(session)).map(({ normalized }) => normalized);

describe('normalizeModel', () => {
  it.each([
    ['openai-codex/gpt-6.3-astra:max', 'gpt-6.3-astra'],
    ['GPT-6.3-Astra', 'gpt-6.3-astra'],
    ['gpt-6.3-astra', 'gpt-6.3-astra'],
    ['a/b/claude-opus-5-6:XHIGH', 'claude-opus-5-6'],
    [' claude-opus-5-6 ', 'claude-opus-5-6'],
    // Only an effort is cut, so two sizes of one family stay different.
    ['local/qwen:72b', 'qwen:72b'],
  ])('reads %j as %j', (identifier, expected) => {
    expect(normalizeModel(identifier)).toBe(expected);
  });
});

describe('normalizeAuthors', () => {
  it('keeps both entries when two sources disagree', () => {
    expect(normalizeAuthors([session('claude-opus-5-6'), { model: 'anthropic/claude-fable-5-2:high', source: 'orchestrator' }])).toEqual([
      { model: 'claude-opus-5-6', source: 'session', normalized: 'claude-opus-5-6' },
      { model: 'anthropic/claude-fable-5-2:high', source: 'orchestrator', normalized: 'claude-fable-5-2' },
    ]);
  });

  it.each<[string, unknown[]]>([
    ['no entry', []],
    ['a blank model', [session('  ')]],
    ['a model with a provider only', [session('openai-codex/')]],
    ['an unknown source', [{ model: 'x', source: 'guess' }]],
  ])('rejects %s', (_name, authors) => {
    expect(thrown(() => normalizeAuthors(authors as AuthorEntry[]))).toMatchObject({ code: 'InvalidParams' });
  });
});

describe('selectReviewers', () => {
  let author: string[];
  beforeEach(() => { author = authorModels('openai-codex/GPT-6.3-Astra:max'); });

  it('excludes a candidate with the model of the author, on every provider, and one with no model', () => {
    const selection = selectReviewers([
      { name: 'astra-6-3', provider: 'codex', model: 'gpt-6.3-astra' },
      { name: 'astra-orca', provider: 'orca', model: 'other-host/gpt-6.3-astra:low' },
      { name: 'route-only', provider: 'orca' },
      { name: 'neon-4', provider: 'antigravity', model: 'gemini-4-neon' },
    ], author);
    expect(selection.independent.map(({ name }) => name)).toEqual(['neon-4']);
    expect(selection.excluded).toEqual([
      { name: 'astra-6-3', model: 'gpt-6.3-astra', reason: 'not independent', detail: 'it has the model of an author' },
      { name: 'astra-orca', model: 'other-host/gpt-6.3-astra:low', reason: 'not independent', detail: 'it has the model of an author' },
      { name: 'route-only', reason: 'not independent', detail: 'its model is not known' },
    ]);
  });

  it('gives NoIndependentReviewer with the reasons when no candidate is independent', () => {
    expect(thrown(() => selectReviewers([{ name: 'astra-6-3', model: 'gpt-6.3-astra' }], author)))
      .toMatchObject({ code: 'NoIndependentReviewer', details: { excluded: [{ name: 'astra-6-3', reason: 'not independent' }] } });
    expect(thrown(() => selectReviewers([], author))).toMatchObject({ code: 'NoIndependentReviewer', details: { excluded: [] } });
  });

  it('counts every author model', () => {
    const two = authorModels('claude-opus-5-6', 'gemini-4-neon');
    expect([isIndependent('gemini-4-neon', two), isIndependent('claude-opus-5-6:high', two), isIndependent('gpt-6.3-astra', two), isIndependent(undefined, two)])
      .toEqual([false, false, true, false]);
  });

  it.each([[['Astra']], [['neon-4', 'neon-4']], [['x'.repeat(41)]], [['']]])('rejects the names %j', (names) => {
    expect(thrown(() => selectReviewers(names.map((name) => ({ name, model: 'gemini-4-neon' })), author))).toMatchObject({ code: 'InvalidParams' });
  });
});

describe('lostIndependence', () => {
  const astra = { name: 'astra-6-3', model: 'gpt-6.3-astra' };
  const neon = { name: 'neon-4', model: 'gemini-4-neon' };

  it('finds a sole reviewer and one of two reviewers whose model became an author model in a later round', () => {
    const roundThree = [...authorModels('claude-opus-5-6'), ...authorModels('openai/gpt-6.3-astra:high')];
    expect(lostIndependence([astra], authorModels('claude-opus-5-6'))).toEqual([]);
    expect(lostIndependence([astra], roundThree)).toEqual(['astra-6-3']);
    expect(lostIndependence([astra, neon], roundThree)).toEqual(['astra-6-3']);
  });
});

it('has clear messages', () => {
  const file = 'src/application/services/ReviewerIndependence.ts';
  const messages = extractMessagesFromSource(file, readFileSync(path.resolve(file), 'utf8'));
  expect(messages.filter(({ message }) => !checkClarity(message, { maxSentences: 2, maxWords: 25 }).ok)).toEqual([]);
});
