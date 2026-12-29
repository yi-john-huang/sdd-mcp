import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { acceptanceMapBlockers, acceptanceSummary, parseAcceptanceMap } from '../../../application/services/AcceptanceMap';
import { WorkflowValidationService } from '../../../application/services/WorkflowValidationService';

/** The feature that added the acceptance regression map follows its own rule, although it is not gated itself. */
describe('the acceptance regression map of review-rounds-e2e-acceptance', () => {
  const read = (name: string): string => readFileSync(path.resolve('.spec/specs/review-rounds-e2e-acceptance', `${name}.md`), 'utf8');
  const [requirements, tasks] = [read('requirements'), read('tasks')];

  it('should pass the validation of a gated feature with zero blockers', () => {
    expect(acceptanceMapBlockers(tasks, requirements, new WorkflowValidationService().parseTasks(tasks).tasks)).toEqual([]);
    expect(new WorkflowValidationService().validateTasks(tasks, requirements, read('design'), { gated: true })).toMatchObject({ status: 'passed' });
    expect(acceptanceSummary(tasks, requirements)).toMatchObject({ total: 149 });
  });

  it('should name only test files that exist, and each file should contain its cases', () => {
    const { cases } = parseAcceptanceMap(tasks);
    expect(cases).toHaveLength(57);
    const missing = cases.filter(({ id, testFile }) => {
      const file = path.resolve(testFile as string);
      return !existsSync(file) || !new RegExp(`['"\`]${id}\\b`).test(readFileSync(file, 'utf8'));
    });
    expect(missing.map(({ id }) => id)).toEqual([]);
  });

  it('should have test files that the e2e script selects', () => {
    for (const { testFile } of parseAcceptanceMap(tasks).cases) expect(testFile).toMatch(/e2e.*\.test\.ts$/);
  });
});
