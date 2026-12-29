import { acceptanceCriterionIds } from './AcceptanceCriteria.js';
import {
  blocker, isProjectRelativePath, metadata, parseList, parseSections, uniqueSections, visibleLines, type ParsedTask, type ValidationBlocker,
} from './WorkflowValidationService.js';

/**
 * The acceptance regression map of a tasks artifact: each acceptance criterion has one or more e2e cases, or a
 * written reason why no test applies. The runtime checks the structure only; a reviewer and the human judge
 * whether a case tests its criteria.
 */

export interface AcceptanceCase {
  readonly id: string;
  readonly title: string;
  readonly covers: readonly string[];
  readonly ownerTask?: string;
  readonly testFile?: string;
}
export interface AcceptanceMap {
  readonly cases: readonly AcceptanceCase[];
  readonly notApplicable: ReadonlyArray<{ readonly id: string; readonly reason: string }>;
}
/** What the tasks Skill shows to the human before the test-case review and the approval. */
export interface AcceptanceSummary {
  readonly total: number;
  readonly notApplicable: AcceptanceMap['notApplicable'];
  readonly cases: ReadonlyArray<Pick<AcceptanceCase, 'id' | 'title' | 'covers'>>;
}

const CASE_HEADING = /^###\s+(E2E-\d+):\s*(.+?)\s*$/;
const TEXT_LABELS = ['Given', 'When', 'Then'] as const;
const MAX_TEXT_CHARACTERS = 500;

const caseSections = (content: string) => parseSections(visibleLines(content), CASE_HEADING);

/** The list lines of the `### Not applicable` section. */
function notApplicableLines(content: string): string[] {
  const lines: string[] = [];
  let inside = false;
  for (const line of visibleLines(content)) {
    if (/^#{1,3}(?:\s|$)/.test(line)) inside = /^###\s+Not applicable\s*$/.test(line);
    else if (inside && /^\s*-\s+\S/.test(line)) lines.push(line.trim());
  }
  return lines;
}

function parseNotApplicable(content: string): Array<{ id: string; reason: string }> {
  return notApplicableLines(content).map((line) => {
    const entry = /^-\s+([^\s:]+):\s*not-applicable\s*(?:—\s*(.*))?$/.exec(line);
    // A line of another form keeps its first word, so that the blocker names it.
    return entry ? { id: entry[1] as string, reason: (entry[2] ?? '').trim() } : { id: (/^-\s+([^\s:]+)/.exec(line)?.[1] ?? line).slice(0, 100), reason: '' };
  });
}

export function parseAcceptanceMap(content: string): AcceptanceMap {
  const cases = uniqueSections(caseSections(content).sections).map((section): AcceptanceCase => {
    const [ownerTask, testFile] = [metadata(section, 'Owner task'), metadata(section, 'Test file')];
    return { id: section.id, title: section.title, covers: parseList(metadata(section, 'Covers')), ...(ownerTask ? { ownerTask } : {}), ...(testFile ? { testFile } : {}) };
  });
  return { cases, notApplicable: parseNotApplicable(content) };
}

/** The problems of the texts and labels of each case. */
function caseBlockers(content: string): ValidationBlocker[] {
  const { sections, duplicates } = caseSections(content);
  const blockers = duplicates.map((id) => blocker('AcceptanceCaseInvalid', 'The e2e case is declared more than once. Give each case its own number.', id));
  for (const section of uniqueSections(sections)) {
    const missing = ['Covers', 'Owner task', 'Test file', ...TEXT_LABELS].filter((label) => !metadata(section, label));
    if (missing.length > 0) blockers.push(blocker('AcceptanceCaseInvalid', `The e2e case has no value for ${missing.join(', ')}. Add each missing label.`, section.id));
    for (const label of TEXT_LABELS) {
      if ((metadata(section, label) ?? '').length > MAX_TEXT_CHARACTERS) blockers.push(blocker('AcceptanceCaseInvalid', `The ${label} text of the e2e case exceeds 500 characters. Shorten it to 500 characters or fewer.`, section.id));
    }
  }
  return blockers;
}

/** The owner task must exist and must plan the test file, so that one task creates the test. */
function ownerBlockers({ id, ownerTask, testFile }: AcceptanceCase, tasks: Readonly<Record<string, ParsedTask>>): ValidationBlocker[] {
  const blockers: ValidationBlocker[] = [];
  const owner = ownerTask !== undefined && Object.hasOwn(tasks, ownerTask) ? tasks[ownerTask] : undefined;
  if (ownerTask !== undefined && !owner) blockers.push(blocker('UnknownTaskId', `The Owner task names unknown task ${ownerTask}. Correct ${ownerTask} to an existing task ID.`, id));
  if (testFile === undefined) return blockers;
  if (!isProjectRelativePath(testFile)) blockers.push(blocker('InvalidTestFilePath', `The Test file path ${testFile} is not project-relative. Change it to a path relative to the project root.`, id));
  else if (owner && !owner.plannedArtifacts.includes(testFile)) blockers.push(blocker('TestFileNotPlanned', `Task ${ownerTask} does not plan the file ${testFile}. Add it to the Affected artifacts of the task.`, id));
  return blockers;
}

/** Every blocker of the map; an empty list means that each criterion has a case or a reason, and not both. */
export function acceptanceMapBlockers(content: string, requirementsContent: string, tasks: Readonly<Record<string, ParsedTask>>): ValidationBlocker[] {
  const { cases, notApplicable } = parseAcceptanceMap(content);
  const ids = acceptanceCriterionIds(requirementsContent);
  const known = new Set(ids);
  const covered = new Set(cases.flatMap(({ covers }) => covers));
  const excluded = new Set(notApplicable.map(({ id }) => id));
  const blockers = [...caseBlockers(content), ...cases.flatMap((entry) => ownerBlockers(entry, tasks))];
  for (const { id, covers } of cases) {
    for (const criterion of covers.filter((name) => !known.has(name))) blockers.push(blocker('UnknownAcceptanceId', `The e2e case ${id} covers unknown criterion ${criterion}. Correct it to a criterion of the approved requirements.`, criterion));
  }
  for (const { id, reason } of notApplicable) {
    if (!known.has(id)) blockers.push(blocker('UnknownAcceptanceId', `The Not applicable list names unknown criterion ${id}. Correct it to a criterion of the approved requirements.`, id));
    if (reason === '') blockers.push(blocker('NotApplicableReasonMissing', `The entry for ${id} has no reason. Write it as not-applicable — <reason>.`, id));
    if (covered.has(id)) blockers.push(blocker('AcceptanceMapConflict', `The criterion ${id} has an e2e case and a not-applicable entry. Remove one of them.`, id));
  }
  const unmapped = ids.filter((id) => !covered.has(id) && !excluded.has(id));
  return [...blockers, ...unmapped.map((id) => blocker('AcceptanceCoverageMissing', `The criterion ${id} has no e2e case and no not-applicable entry. Add one of them.`, id))];
}

export function acceptanceSummary(content: string, requirementsContent: string): AcceptanceSummary {
  const { cases, notApplicable } = parseAcceptanceMap(content);
  return { total: acceptanceCriterionIds(requirementsContent).length, notApplicable, cases: cases.map(({ id, title, covers }) => ({ id, title, covers })) };
}
