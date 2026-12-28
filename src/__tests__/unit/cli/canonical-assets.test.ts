import * as fs from 'fs';
import * as path from 'path';

const root = process.cwd();
const skillRoot = path.join(root, 'skills');
const agentRoot = path.join(root, 'agents');

const skillNames = [
  'sdd-commit',
  'sdd-correct',
  'sdd-design',
  'sdd-implement',
  'sdd-model-setup',
  'sdd-requirements',
  'sdd-review',
  'sdd-security-check',
  'sdd-steering',
  'sdd-tasks',
  'simple-task',
] as const;

const requiredCoreChecks: Record<typeof skillNames[number], RegExp[]> = {
  'sdd-commit': [/inspect.*changes/i, /never.*secret/i, /focused.*test/i, /verification drift/i, /unverified/i],
  'sdd-correct': [
    /\.spec\/corrections\.md/, /structure.*lint.*test.*rule or Skill text/is,
    /second occurrence|count is at least 2/i, /irreversible or security-relevant/i,
    /explicit approval/i, /obsolete.*delet/is, /simple-task/,
  ],
  'sdd-design': [/requirements.*approved/i, /approved compact context/i, /approve this design/i, /## Interface Spike/, /spike\/.*never imports/i],
  'sdd-implement': [
    /tasks.*approved/i, /red.*green.*refactor/is, /record.*blocker/i, /security/i,
    /one git worktree per slice/i, /verified.*do not offer parallel/i,
    /## Stop and Escalate/, /deploy or publish/i, /data deletion/i, /force-push/i, /external messages/i, /credential changes/i,
    /3 failed GREEN/, /Unverified \/ Could Not Run/, /decision log/i, /COMPLETE.*omit.*run.*verify command/is,
  ],
  'sdd-model-setup': [
    /CLAUDE_CONFIG_DIR/, /CODEX_HOME/, /~\/\.agents\/skills/, /~\/\.gemini\/config/,
    /orchestrator_capabilities/, /ORCA_CLI_COMMAND/, /Balanced/, /Cross-Provider Review/, /Max Quality/,
    /model:\s*inherit/i, /approvalConsensus\.enabled/, /0600/, /--check-model-roles/,
    /\.bak/, /npx -y sdd-mcp-server@latest setup-global/, /never.*secret/i,
  ],
  'sdd-requirements': [/ears/i, /acceptance criteria/i, /approve these requirements/i, /label line or the next lines/i],
  'sdd-review': [/correctness/i, /security/i, /verification/i, /reproducible command or test/i, /unconfirmed/i],
  'sdd-security-check': [/owasp/i, /secret/i, /severity/i],
  'sdd-steering': [
    /preserve.*user/i, /security/i, /validate/i,
    /`fileName` only as a basename ending in `\.md`/, /reject separators, absolute paths, traversal, control characters, and non-Markdown/i,
    /`always`.*`conditional`.*globs.*`manual`/, /never overwrite unrelated steering or weaken mandatory security guidance/i,
  ],
  'sdd-tasks': [/design.*approved/i, /test.case.review/i, /approve these implementation tasks/i],
  'simple-task': [/failing.*test/i, /observable.*behavior/i, /test-only change/i, /security/i, /focused.*test/i, /Unverified \/ Could Not Run/, /one git worktree per slice/i],
};

function read(relativePath: string): string {
  return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

function utf8Bytes(content: string): number {
  return Buffer.byteLength(content, 'utf8');
}

describe('requirements and design Skill wording', () => {
  it('no longer demands acceptance criteria on the label line', () => {
    expect(fs.readFileSync(path.resolve(process.cwd(), 'skills/sdd-requirements/SKILL.md'), 'utf8')).not.toMatch(/at least one numbered item on the same line/);
  });

  it('moves the REFACTOR, not-applicable, and Mandatory Checks detail into the implement REFERENCE', () => {
    const skill = fs.readFileSync(path.resolve(process.cwd(), 'skills/sdd-implement/SKILL.md'), 'utf8');
    const reference = fs.readFileSync(path.resolve(process.cwd(), 'skills/sdd-implement/REFERENCE.md'), 'utf8');
    expect(skill).not.toContain('## Mandatory Checks');
    expect(reference).toMatch(/## Mandatory Checks/);
    expect(reference).toMatch(/## REFACTOR/);
    expect(reference).toMatch(/## Not-Applicable Tasks/);
  });

  it('lists every evidence error code and the verify-command omission in the implement REFERENCE', () => {
    const reference = fs.readFileSync(path.resolve(process.cwd(), 'skills/sdd-implement/REFERENCE.md'), 'utf8');
    for (const code of ['EvidenceCommandInlineEval', 'RedSetupFailure', 'EvidenceContinuityViolation', 'ObservedArtifactMismatch', 'VerifyCommandMismatch']) {
      expect(reference).toContain(`\`${code}\``);
    }
    expect(reference).toMatch(/evidence\.verifyCommand/);
  });

  it('keeps sdd-correct at or below 3,000 bytes and sdd-model-setup at or below 2,500 bytes', () => {
    expect(Buffer.byteLength(fs.readFileSync(path.resolve(process.cwd(), 'skills/sdd-correct/SKILL.md'), 'utf8'))).toBeLessThanOrEqual(3_000);
    const setupPath = path.resolve(process.cwd(), 'skills/sdd-model-setup/SKILL.md');
    expect(fs.existsSync(setupPath)).toBe(true);
    expect(Buffer.byteLength(fs.readFileSync(setupPath, 'utf8'))).toBeLessThanOrEqual(2_500);
  });

  it('documents T3/Orca runtime protocol, consensus governance, YAML examples, and phase parent-persisted sidecars', () => {
    const refPath = path.resolve(process.cwd(), 'skills/sdd-model-setup/REFERENCE.md');
    expect(fs.existsSync(refPath)).toBe(true);
    const ref = fs.readFileSync(refPath, 'utf8');
    for (const pattern of [
      /result\.app\.running\s*===\s*true/,
      /failed.*probe.*inactive/i,
      /stop.*without fall-through/i,
      /instruction-enforced/i,
      /ceil\(characters \/ 4\)/,
      /blockingFindings/,
      /extra keys.*malformed/i,
      /unanimous/i,
      /first configured reviewer/i,
      /advisory only/i,
      /explicitly listed.*approval\.reviewers/i,
      /human-only/i,
      /illustrative/i,
      /live catalog.*source of truth/i,
      /approvalConsensus:/,
      /enabled:\s*false/,
      /t3Code:/,
      /orca:/,
    ]) {
      expect(ref).toMatch(pattern);
    }

    const skillPath = path.resolve(process.cwd(), 'skills/sdd-model-setup/SKILL.md');
    expect(fs.existsSync(skillPath)).toBe(true);
    const skill = fs.readFileSync(skillPath, 'utf8');
    for (const pattern of [
      /preserve.*untouched/i,
      /re-validate.*re-confirm/i,
      /cancel.*clean|remov.*temp/i,
      /exact validated candidate/i,
      /delegated-reviewer/,
    ]) {
      expect(skill).toMatch(pattern);
    }

    for (const phaseSkill of ['sdd-requirements', 'sdd-design', 'sdd-tasks']) {
      const phaseRef = read(`skills/${phaseSkill}/REFERENCE.md`);
      expect(phaseRef).toMatch(/parent.*writes.*sidecar.*verbatim|parent persists.*sidecar.*verbatim/i);
      expect(phaseRef).toMatch(/never.*inline self-review/i);
    }
  });

  it('keeps the interface spike details in the design REFERENCE', () => {
    expect(fs.readFileSync(path.resolve(process.cwd(), 'skills/sdd-design/REFERENCE.md'), 'utf8')).toMatch(/## Interface Spike/);
  });
});

describe('guidance merged from retired Skills', () => {
  it.each(['sdd-implement', 'simple-task'])('%s REFERENCE holds the test matrix, quality rules, and runner commands', (skill) => {
    const reference = read(`skills/${skill}/REFERENCE.md`);
    expect(reference).toMatch(/## Test Design/);
    expect(reference).toMatch(/minimum\/maximum boundary.*idempotency.*concurrent transition.*authorization/);
    expect(reference).toMatch(/mock only external or nondeterministic boundaries/i);
    expect(reference).toMatch(/syntax, import, or setup failure is not valid RED/i);
    expect(reference).toMatch(/never weaken assertions.*add sleeps/i);
    expect(reference).toMatch(/do not assume Jest/i);
    for (const runner of ['npx jest', 'pytest', 'go test', 'cargo test']) expect(reference).toContain(runner);
  });

  it('keeps the test-only exception mandatory in simple-task SKILL.md and its checklist', () => {
    const skill = read('skills/simple-task/SKILL.md');
    const reference = read('skills/simple-task/REFERENCE.md');
    expect(skill).toMatch(/\*\*Test-only exception:\*\*.*delegated slice.*do not modify production code/i);
    expect(skill).toMatch(/existing behavior may pass immediately/i);
    expect(skill).toMatch(/missing behavior stays RED/i);
    expect(skill).toMatch(/Each delegated slice follows the workflow above, including the test-only exception/i);
    expect(reference).toMatch(/## Test-Only Work\n\n.*do not change production code/);
    expect(reference).toMatch(/immediate-pass evidence for existing behavior or RED evidence for missing behavior without changing production code/i);
    const implementer = read('agents/implementer.md');
    expect(implementer).toMatch(/test-only slice, do not modify production code/i);
    expect(implementer).toMatch(/existing behavior may pass immediately/i);
    expect(implementer).toMatch(/missing behavior stays RED/i);
    expect(implementer).toMatch(/\*\*Verification evidence\*\*.*test-only slice, immediate-pass or RED-only evidence without modifying production code/i);
  });

  it('keeps the custom template, scope examples, and sample domain steering in the steering REFERENCE', () => {
    const reference = read('skills/sdd-steering/REFERENCE.md');
    for (const heading of ['## Custom Document Template', '## Inclusion Examples', '## Sample Domain Steering']) expect(reference).toContain(heading);
    expect(reference).toMatch(/`Mode: Always`, `Mode: Conditional`, or `Mode: Manual`/);
    expect(reference).toMatch(/near-miss paths/);
  });
});

describe('canonical progressive assets', () => {
  it('ships exactly the canonical Skill and agent catalogs, and the plugin manifest lists both', () => {
    const catalog = [...skillNames, 'output-clarity-ladder'].sort();
    const agents = ['architect', 'implementer', 'planner', 'reviewer', 'security-auditor'];
    expect(fs.readdirSync(skillRoot).sort()).toEqual(catalog);
    expect(fs.readdirSync(agentRoot).sort()).toEqual(agents.map(name => `${name}.md`));

    const { components } = JSON.parse(read('.claude-plugin/plugin.json')) as {
      components: Record<'skills' | 'agents', { items: Array<{ name: string }> }>;
    };
    expect(components.skills.items.map(({ name }) => name).sort()).toEqual(catalog);
    expect(components.agents.items.map(({ name }) => name).sort()).toEqual(agents);
  });

  it('keeps every skill manual-only, concise, bounded, and safety-complete', () => {
    let totalBytes = 0;
    let totalDescriptionBytes = 0;

    for (const skillName of skillNames) {
      const skillFile = path.join(skillRoot, skillName, 'SKILL.md');
      expect(fs.existsSync(skillFile)).toBe(true);
      const content = read(`skills/${skillName}/SKILL.md`);
      const description = content.match(/^description:\s*(.+)$/m)?.[1];

      expect(content).toMatch(/^disable-model-invocation:\s*true$/m);
      expect(description).toBeDefined();
      expect(utf8Bytes(description!)).toBeLessThanOrEqual(140);
      expect(description).toMatch(/^(Create|Design|Generate|Implement|Review|Audit|Commit|Define)/);
      expect(utf8Bytes(content)).toBeLessThanOrEqual(4_000);
      for (const check of requiredCoreChecks[skillName]) expect(content).toMatch(check);
      totalBytes += utf8Bytes(content);
      totalDescriptionBytes += utf8Bytes(description!);
    }

    expect(totalBytes).toBeLessThanOrEqual(32_000);
    expect(totalDescriptionBytes).toBeLessThanOrEqual(1_400);
  });

  it('links every optional reference to an existing contained Markdown file', () => {
    for (const skillName of skillNames) {
      const skillFile = path.join(skillRoot, skillName, 'SKILL.md');
      expect(fs.existsSync(skillFile)).toBe(true);
      const content = read(`skills/${skillName}/SKILL.md`);
      const references = [...content.matchAll(/\[[^\]]+\]\((REFERENCE\.md|references\/[A-Za-z0-9._/-]+\.md)\)/g)]
        .map(match => match[1]);

      expect(references.length).toBeGreaterThan(0);
      for (const reference of references) {
        const resolved = path.resolve(skillRoot, skillName, reference);
        expect(resolved.startsWith(`${path.resolve(skillRoot, skillName)}${path.sep}`)).toBe(true);
        expect(fs.statSync(resolved).isFile()).toBe(true);
      }
    }
  });


  it('keeps the formal phase lifecycle inside canonical Skills', () => {
    const requirements = read('skills/sdd-requirements/SKILL.md');
    const design = read('skills/sdd-design/SKILL.md');
    const tasks = read('skills/sdd-tasks/SKILL.md');
    const implement = read('skills/sdd-implement/SKILL.md');

    expect(requirements).toMatch(/missing feature.*internally initialize/is);
    expect(requirements).toMatch(/no supplied name.*sole incomplete feature/is);
    expect(requirements).toMatch(/clarification.*retry initialization/is);

    for (const content of [requirements, design, tasks]) {
      expect(content).toMatch(/compact approved context|approved compact context/i);
      expect(content).toMatch(/exact revision and artifact/i);
      expect(content).toMatch(/reread status/i);
      expect(content).toMatch(/never ask the user to call a backend tool/i);
      expect(content).toMatch(/read that exact file and incorporate or replace its content before acknowledging its hash/i);
      expect(content).toMatch(/host permission blocks the runtime.*never substitute manual backend steps/i);
      expect(content).toMatch(/failed validation is a durable draft.*do not request approval/i);
      expect(content).toMatch(/never self-approve/i);
    }

    expect(tasks).toMatch(/saved test-case-review choice is authoritative/i);
    expect(tasks).toMatch(/separate from approval/i);
    expect(implement).toMatch(/run\.argv/);
    expect(implement).toMatch(/server runs it.*observed exit code/is);
    expect(implement).toMatch(/never type an exit code/i);
    expect(implement).toMatch(/affected project-relative artifacts/i);
    expect(implement).toMatch(/resume.*persisted/is);
  });
  it('keeps serial execution local and bounds advisor handoffs', () => {
    for (const skillName of ['sdd-implement', 'simple-task', 'sdd-commit']) {
      const content = read(`skills/${skillName}/SKILL.md`);
      expect(content).toMatch(/execute.*in this turn|run.*locally|work inline/i);
      expect(content).not.toMatch(/^## Specialist Delegation$/m);
    }

    for (const skillName of ['sdd-requirements', 'sdd-design', 'sdd-review', 'sdd-security-check', 'sdd-steering', 'sdd-tasks']) {
      const content = read(`skills/${skillName}/SKILL.md`);
      expect(content).toMatch(/specialistDepth:\s*1/);
      expect(content).toMatch(/exactly one/i);
      expect(content).toMatch(/unavailable.*continue.*parent/is);
      expect(content).toMatch(/2,048 estimated tokens/i);
    }
  });

  it('bounds specialist bodies and requires their compact result contract', () => {
    const files = fs.readdirSync(agentRoot).filter(file => file.endsWith('.md')).sort();
    expect(files).toHaveLength(5);

    let totalBytes = 0;
    for (const file of files) {
      const content = read(`agents/${file}`);
      expect(utf8Bytes(content)).toBeLessThanOrEqual(4_000);
      expect(content).toMatch(/## Result Contract/);
      expect(content).toMatch(/decisions/i);
      expect(content).toMatch(/affected artifacts/i);
      expect(content).toMatch(/verification evidence/i);
      expect(content).toMatch(/unresolved blockers/i);
      expect(content).toMatch(/2,048 estimated tokens/i);
      if (file === 'implementer.md') {
        expect(content.match(/^\d\. \*\*/gm)).toHaveLength(5);
        expect(content).toMatch(/Unverified \/ Could Not Run/);
        expect(content).toMatch(/assigned worktree/i);
        expect(content).toMatch(/3 failed GREEN/);
        expect(content).toMatch(/deploy or publish.*data deletion.*force-push.*external messages.*credential changes/is);
      }
      totalBytes += utf8Bytes(content);
    }
    expect(totalBytes).toBeLessThanOrEqual(9_000);
  });

  it('moves duplicate workflow rules into the commit reference', () => {
    expect(fs.existsSync(path.join(root, 'rules/git-workflow.md'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'rules/sdd-workflow.md'))).toBe(false);
    const commitReference = read('skills/sdd-commit/REFERENCE.md');
    expect(commitReference).toMatch(/commit message/i);
    expect(commitReference).toMatch(/branch/i);
    expect(commitReference).toMatch(/pull request/i);
  });
});

describe('modelInvocableSkills', () => {
  const skillPath = 'skills/output-clarity-ladder/SKILL.md';

  it('ships output-clarity-ladder as a bounded model-invocable English skill', () => {
    const content = read(skillPath);
    const description = content.match(/^description:\s*(.+)$/m)?.[1] ?? '';

    expect(content).toMatch(/^name:\s*output-clarity-ladder$/m);
    expect(description).toMatch(/explanation/i);
    expect(description).toMatch(/summary/i);
    expect(description).toMatch(/teaching/i);
    expect(content).not.toMatch(/disable-model-invocation/);

    expect(content).toMatch(/one-line status/i);
    expect(content).toMatch(/yes or no/i);
    expect(content).toMatch(/draft the user asked to word/i);

    const writing = content.slice(content.indexOf('## 1. Writing (default)'), content.indexOf('## 2. Diagram'));
    expect((writing.match(/^- /gm) ?? []).length).toBe(6);

    const headings = ['## 1. Writing (default)', '## 2. Diagram', '## 3. Web page', '## 4. Explainer video', '## Order'];
    const positions = headings.map(heading => content.indexOf(heading));
    for (const position of positions) expect(position).toBeGreaterThanOrEqual(0);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);

    expect(content).toMatch(/Do not make a video for a routine reply/);
    expect(content).toMatch(/key the user already stored, or a free local option/);
    expect(content).toMatch(/Never ask them to paste a secret into chat/);
    expect(content).toMatch(/Do not replace a requested artifact/);
    expect(content).toContain('no approved-word check');

    for (const sentence of content.split(/(?<=[.!?])\s+/)) {
      if (/certified|conformant/i.test(sentence)) expect(sentence).toMatch(/\b(not|no|never)\b/i);
    }
    expect(utf8Bytes(content)).toBeLessThanOrEqual(4_096);
  });

  it('links Japanese and Traditional Chinese references from a Languages section', () => {
    const skill = read(skillPath);
    const languages = skill.slice(skill.indexOf('## Languages'));
    expect(skill).toMatch(/^## Languages$/m);
    expect(languages).toMatch(/\[[^\]]+\]\(references\/ja\.md\)/);
    expect(languages).toMatch(/\[[^\]]+\]\(references\/zh-TW\.md\)/);
    expect(languages).toMatch(/Japanese/);
    expect(languages).toMatch(/Traditional Chinese/);
    expect(languages).toMatch(/Simplified Chinese/);
    expect(languages).toMatch(/English rules/);
    expect(languages).toMatch(/user's language/);
    expect(utf8Bytes(skill)).toBeLessThanOrEqual(4_096);

    const skillDir = path.join(skillRoot, 'output-clarity-ladder');
    const cases: Array<[string, RegExp, string[]]> = [
      ['references/ja.md', /[\u3040-\u30ff]/, ['## 1.', '## 2.', '## 3.', '## 4.']],
      ['references/zh-TW.md', /[體說]/, ['## 1.', '## 2.', '## 3.', '## 4.']],
    ];
    for (const [reference, script, steps] of cases) {
      const resolved = path.resolve(skillDir, reference);
      expect(resolved.startsWith(`${skillDir}${path.sep}`)).toBe(true);
      const content = read(`skills/output-clarity-ladder/${reference}`);
      expect(content).toMatch(script);
      expect(content).toMatch(/ASD-STE100/);
      expect(content).toMatch(/is not ASD-STE100 conformant/);
      expect(content).toMatch(/## Order/);
      const positions = steps.map(step => content.indexOf(step));
      for (const position of positions) expect(position).toBeGreaterThanOrEqual(0);
      expect([...positions].sort((a, b) => a - b)).toEqual(positions);
      expect(content.indexOf('## Order')).toBeGreaterThan(positions[3]);
      const writing = content.slice(positions[0], positions[1]);
      expect((writing.match(/^- /gm) ?? []).length).toBeGreaterThanOrEqual(6);
      expect(content).toMatch(/video|動画|影片/);
      expect(content).toMatch(/secret|シークレット|秘密|密鑰|機密/);
      expect(utf8Bytes(content)).toBeLessThanOrEqual(4_096);
    }
  });

  it('never claims certification or conformance in any skill file without a negation', () => {
    const skillDir = path.join(skillRoot, 'output-clarity-ladder');
    const files = ['SKILL.md', 'references/ja.md', 'references/zh-TW.md'];
    for (const file of files) {
      const content = fs.readFileSync(path.join(skillDir, file), 'utf8');
      for (const sentence of content.split(/(?<=[.!?。])\s*/)) {
        if (/certified|conformant|認証|認證/i.test(sentence)) {
          expect(`${file}: ${sentence}`).toMatch(/\b(not|no|never)\b|ない|ません|不|沒有/i);
        }
      }
    }
  });
});
