import { createHash } from 'node:crypto';
import { visibleLines } from './WorkflowValidationService.js';

/**
 * The sections of a spec artifact as a round stores them. The list has no limit on its length, so that each
 * location of a round can be resolved, also for an artifact that is too large for a section index.
 */

export const SECTION_ID = /^((?:FR|NFR|D|E2E)-\d+|\d+(?:\.\d+)+)(?=[\s:]|$)/;
const PREAMBLE = '(before the first heading)';
/** The limit of a heading text, and of a key in a record of a rules-2 cycle. */
const MAX_KEY_CHARACTERS = 100;

/** The first line and the key of one section. It ends before the start of the next one. */
export type SectionStart = [start: number, key: string];

/** The ID of the section (`FR-6`, `D-3`, `2.1`, `E2E-4`), or its heading text. */
export function sectionKey(heading: string): string {
  const text = heading.replace(/^#{1,3}\s*/, '').trim();
  return SECTION_ID.exec(text)?.[1] ?? (text.slice(0, MAX_KEY_CHARACTERS) || '(no title)');
}

/** An ID can have any length, so a long key is stored as its hash and still names its own section. */
export const storedKey = (key: string): string => (key.length > MAX_KEY_CHARACTERS ? `sha256:${createHash('sha256').update(key).digest('hex')}` : key);

export const linesOf = (content: string): string[] => content.replace(/\r\n?/g, '\n').split('\n');
export const countLines = (content: string): number => linesOf(content).length;

/** Each heading of level 1 to 3 starts a section. Stops after `limit` sections. */
export function sectionStarts(content: string, limit = Infinity): SectionStart[] {
  const starts: SectionStart[] = [];
  for (const [at, line] of visibleLines(content).entries()) {
    if (/^#{1,3}(?:\s|$)/.test(line)) starts.push([at + 1, sectionKey(line)]);
    if (starts.length > limit) break;
  }
  if (starts[0]?.[0] !== 1) starts.unshift([1, PREAMBLE]);
  return starts;
}

/** The complete list with the stored form of each key. */
export const sectionList = (content: string): SectionStart[] => sectionStarts(content).map(([start, key]) => [start, storedKey(key)]);

/** Resolves a section key or `line:<number>` to the stored key of the section, or gives undefined. */
export function sectionResolver(sections: readonly SectionStart[], lines: number): (location: string) => string | undefined {
  const keys = new Set(sections.map(([, key]) => key));
  return (location) => {
    const match = /^line:(\d{1,9})$/.exec(location);
    if (!match) return keys.has(storedKey(location)) ? storedKey(location) : undefined;
    const line = Number(match[1]);
    if (line < 1 || line > lines) return undefined;
    // The last section that starts at or before the line.
    let [low, high] = [0, sections.length - 1];
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if ((sections[middle] as SectionStart)[0] <= line) low = middle;
      else high = middle - 1;
    }
    return sections[low]?.[1];
  };
}
