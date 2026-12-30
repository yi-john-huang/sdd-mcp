import { createHash } from 'node:crypto';
import { sectionIndex } from '../../../application/services/ReviewHandoff';
import { countLines, sectionList, sectionResolver, storedKey } from '../../../application/services/ReviewSections';

const digits = (length: number, last: number): string => `FR-${'1'.repeat(length - 1)}${last}`;
const sha = (text: string): string => `sha256:${createHash('sha256').update(text).digest('hex')}`;

describe('ReviewSections', () => {
  const content = ['intro', '# Title', '### FR-1: One', 'a', '```', '# not a heading', '```', '### FR-2: Two', 'b', '#### deep', 'end'].join('\n');

  it('lists each section with its start and its key, as the section index does', () => {
    expect(sectionList(content)).toEqual([[1, '(before the first heading)'], [2, 'Title'], [3, 'FR-1'], [8, 'FR-2']]);
    expect(sectionList(content)).toEqual(sectionIndex(content)!.map(({ start, key }) => [start, key]));
    expect(sectionList('# A\r\n# B')).toEqual([[1, 'A'], [2, 'B']]);
  });

  it('keeps a key of 100 characters and hashes a longer one', () => {
    expect(storedKey('x'.repeat(100))).toBe('x'.repeat(100));
    expect(storedKey(digits(200, 1))).toBe(sha(digits(200, 1)));
    expect(sectionList(`### ${digits(200, 1)}: Long\n### ${digits(200, 2)}: Long`)).toEqual([[1, sha(digits(200, 1))], [2, sha(digits(200, 2))]]);
  });

  it('resolves a key and a line with the stored sections and the count of lines', () => {
    const resolve = sectionResolver(sectionList(content), countLines(content));
    expect(countLines(content)).toBe(11);
    expect(['line:1', 'line:2', 'line:4', 'line:7', 'line:8', 'line:11'].map(resolve)).toEqual(['(before the first heading)', 'Title', 'FR-1', 'FR-1', 'FR-2', 'FR-2']);
    expect(['line:0', 'line:12', 'line:x', 'line:1234567890', 'FR-3', ''].map(resolve)).toEqual(Array(6).fill(undefined));
    expect(['FR-2', 'Title'].map(resolve)).toEqual(['FR-2', 'Title']);
    const long = `### ${digits(200, 1)}: Long\ntext`;
    expect(sectionResolver(sectionList(long), countLines(long))(digits(200, 1))).toBe(sha(digits(200, 1)));
  });

  it('has no limit on the count of sections', () => {
    const large = Array.from({ length: 5_001 }, (_, id) => `### FR-${id + 1}: x`).join('\n');
    expect(sectionIndex(large)).toBeUndefined();
    const resolve = sectionResolver(sectionList(large), countLines(large));
    expect([resolve('FR-5001'), resolve('line:5001'), resolve('line:2500'), resolve('line:5002')]).toEqual(['FR-5001', 'FR-5001', 'FR-2500', undefined]);
  });
});
