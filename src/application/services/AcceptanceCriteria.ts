import { parseSections, uniqueSections, visibleLines } from './WorkflowValidationService.js';

/**
 * Identifiers for the acceptance criteria of a requirements artifact: item 2 under `FR-3` is `FR-3.2`.
 * The list is derived on each use and never stored, so two equal artifacts always give the same list.
 */

const REQUIREMENT_HEADING = /^###\s+((?:FR|NFR)-\d+):\s*(.+?)\s*$/;
const LABEL = /^(\s*)\*\*([^*]+):\*\*(.*)$/;
const NUMBERED = /^(\s*)(\d+)\.(?=\s)/;
const TAB_WIDTH = 4;

/** The column after leading white space; a tab goes to the next multiple of 4. */
function columnOf(space: string): number {
  let column = 0;
  for (const character of space) column = character === '\t' ? (Math.floor(column / TAB_WIDTH) + 1) * TAB_WIDTH : column + 1;
  return column;
}

interface Item { readonly indent: number; readonly number: number }

/** The numbered lines of the `Acceptance Criteria` value of one section, in order. */
function numberedItems(body: readonly string[]): Item[] {
  const items: Item[] = [];
  let inside = false;
  for (const line of body) {
    const label = LABEL.exec(line);
    if (label) {
      inside = label[2] === 'Acceptance Criteria';
      const inline = inside ? NUMBERED.exec(` ${label[3]}`) : null;
      // An item on the label line has the indent of that line.
      if (inline) items.push({ indent: columnOf(label[1] as string), number: Number(inline[2]) });
      continue;
    }
    const item = inside ? NUMBERED.exec(line) : null;
    if (item) items.push({ indent: columnOf(item[1] as string), number: Number(item[2]) });
  }
  return items;
}

export interface AcceptanceCriteria {
  readonly ids: readonly string[];
  /** The sections whose top-level items are not 1 to n in order. */
  readonly misnumbered: readonly string[];
  /** The sections with no top-level item, so with no identifier. */
  readonly empty: readonly string[];
}

/** Reads every requirement section. An item that is deeper than the first item of its section is nested and has no identifier. */
export function acceptanceCriteria(requirementsContent: string): AcceptanceCriteria {
  const ids: string[] = [];
  const misnumbered: string[] = [];
  const empty: string[] = [];
  for (const { id, body } of uniqueSections(parseSections(visibleLines(requirementsContent), REQUIREMENT_HEADING).sections)) {
    const items = numberedItems(body);
    const top = items.filter(({ indent }) => indent <= (items[0] as Item).indent);
    if (top.length === 0) empty.push(id);
    ids.push(...top.map(({ number }) => `${id}.${number}`));
    if (top.some(({ number }, position) => number !== position + 1)) misnumbered.push(id);
  }
  return { ids, misnumbered, empty };
}

export const acceptanceCriterionIds = (requirementsContent: string): string[] => [...acceptanceCriteria(requirementsContent).ids];

/** A short complete form of a list, for example `FR-1.1-10, FR-2.1-6`. */
export function criterionRanges(ids: readonly string[]): string {
  const ranges: Array<{ section: string; from: number; to: number }> = [];
  for (const id of ids) {
    const dot = id.lastIndexOf('.');
    const [section, number] = [id.slice(0, dot), Number(id.slice(dot + 1))];
    const last = ranges.at(-1);
    if (last && last.section === section && number === last.to + 1) last.to = number;
    else ranges.push({ section, from: number, to: number });
  }
  return ranges.map(({ section, from, to }) => (from === to ? `${section}.${from}` : `${section}.${from}-${to}`)).join(', ');
}
