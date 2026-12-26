import * as fs from 'fs';
import * as path from 'path';

const advisorRoutes = {
  'sdd-requirements': 'planner',
  'sdd-tasks': 'planner',
  'sdd-steering': 'planner',
  'sdd-steering-custom': 'planner',
  'sdd-design': 'architect',
  'sdd-review': 'reviewer',
  'sdd-security-check': 'security-auditor',
} as const;

describe('skill execution guidance', () => {
  it.each(Object.entries(advisorRoutes))('%s names its %s route with one fallback-safe depth-one handoff', (
    skill,
    role,
  ) => {
    const content = fs.readFileSync(
      path.resolve(process.cwd(), 'skills', skill, 'SKILL.md'),
      'utf8',
    );

    expect(content).toContain('## Specialist Delegation');
    expect(content).toContain(`\`${role}\``);
    expect(content).toContain('specialistDepth: 1');
    expect(content).toMatch(/exactly one compact handoff/i);
    expect(content).toMatch(/≤2,048 estimated tokens each way/);
    expect(content).toMatch(/no nesting, retry, or generic child/i);
    expect(content).toMatch(/only for handoff contents/);
    const reference = fs.readFileSync(path.resolve(process.cwd(), 'skills', skill, 'REFERENCE.md'), 'utf8');
    expect(reference).toMatch(/## Specialist Handoff\n\nInclude only .+\. The specialist must not delegate again\./);
    expect(content).toMatch(/unavailable.*continue in the parent/i);
  });

  it.each(['sdd-review', 'sdd-security-check'])('%s asks once per session only when project agents are installed', skill => {
    const content = fs.readFileSync(path.resolve(process.cwd(), 'skills', skill, 'SKILL.md'), 'utf8');
    expect(content).toMatch(/Default is inline/);
    expect(content).toMatch(/only when project agents are installed, ask once per session/i);
    expect(content).toMatch(/reuse the answer/i);
  });

  it.each(['sdd-implement', 'sdd-test-gen', 'simple-task'])('%s asks only for independent slices and never splits to justify agents', skill => {
    const content = fs.readFileSync(path.resolve(process.cwd(), 'skills', skill, 'SKILL.md'), 'utf8');
    expect(content).toContain('## Execution Mode');
    expect(content).toMatch(/(?:never|do not) create a serial(?: implementation)? specialist/i);
    expect(content).toMatch(/split work to justify agents/i);
    expect(content).toMatch(/at least two independent/i);
    expect(content).toMatch(/ask once per session.*reuse the answer/i);
    expect(content).toMatch(/one `specialistDepth: 1` handoff and one git worktree per slice, no nesting or retry/i);
    expect(content).toMatch(/record one fallback and finish/i);
  });

  it.each(['sdd-requirements', 'sdd-design', 'sdd-tasks', 'sdd-steering', 'sdd-steering-custom'])('%s never asks for an execution mode', skill => {
    const content = fs.readFileSync(path.resolve(process.cwd(), 'skills', skill, 'SKILL.md'), 'utf8');
    expect(content).not.toMatch(/ask once per session/i);
  });

  it.each(['sdd-requirements', 'sdd-design', 'sdd-tasks', 'sdd-steering', 'sdd-steering-custom', 'sdd-review', 'sdd-security-check', 'sdd-implement', 'sdd-test-gen', 'simple-task', 'sdd-correct'])('%s reports execution mode, agents, parallelism, routes, and fallbacks', skill => {
    const content = fs.readFileSync(path.resolve(process.cwd(), 'skills', skill, 'SKILL.md'), 'utf8');
    expect(content).toMatch(/Execution report: mode \(inline\|project-agent; asked\|reused\|not offered\), agents and parallelism, configured model\/effort \(never unobserved values\), fallbacks\./);
  });

  it.each(['sdd-implement', 'sdd-test-gen', 'simple-task', 'sdd-commit', 'sdd-correct'])(
    '%s remains inline for serial work',
    skill => {
      const content = fs.readFileSync(
        path.resolve(process.cwd(), 'skills', skill, 'SKILL.md'),
        'utf8',
      );

      expect(content).not.toContain('## Specialist Delegation');
      expect(content).toMatch(/current turn|work inline/i);
    },
  );

  it('sdd-commit forbids attribution trailers and generated-with lines', () => {
    const content = fs.readFileSync(path.resolve(process.cwd(), 'skills', 'sdd-commit', 'SKILL.md'), 'utf8');
    expect(content).toContain('Never add `Co-Authored-By:` trailers');
    expect(content).toContain('"Generated with Claude Code"');
  });

  it('keeps each repeated delegation and execution-mode block short', () => {
    for (const skill of [...Object.keys(advisorRoutes), 'sdd-implement', 'sdd-test-gen', 'simple-task']) {
      const content = fs.readFileSync(path.resolve(process.cwd(), 'skills', skill, 'SKILL.md'), 'utf8');
      const block = content.match(/## (?:Specialist Delegation|Execution Mode)\n\n([\s\S]*?)\n\n## /)?.[1] ?? '';
      expect(block.length).toBeGreaterThan(0);
      expect(Buffer.byteLength(block, 'utf8')).toBeLessThanOrEqual(530);
    }
  });
});
