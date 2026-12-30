import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CliUsageError, ROLE_MODEL_ROUTES } from '../../../cli/install-target';
import * as modelRoleConfig from '../../../cli/model-role-config';
import {
  assertOrchestratorNoteBytes,
  loadModelConfig,
  loadModelRoutes,
  type ModelRoutes,
} from '../../../cli/model-role-config';

describe('model-role-config', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-model-roles-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function writeYaml(content: string, name = 'model-roles.yaml'): string {
    const filePath = path.join(tempDir, name);
    fs.writeFileSync(filePath, content, 'utf8');
    return filePath;
  }

  describe('legacy v7.0.0 backward compatibility', () => {
    it('preserves legacy selectors including custom/m;v:high and !local tags', () => {
      const file = writeYaml([
        'modelRoles:',
        '  planner: !local custom/m;v:high',
        '  architect:',
        '    codex: openai-codex/gpt-6-sol:high',
        '    omp: xai-oauth/grok-4.7:xhigh',
        '    claudeCode:',
        '      model: claude-opus-5-5',
        '      effort: max',
      ].join('\n'));

      const routes = loadModelRoutes(file);
      expect(routes.planner.codex).toEqual({ model: 'm;v', reasoningEffort: 'high' });
      expect(routes.planner.omp).toEqual({ model: 'custom/m;v', thinkingLevel: 'high' });
      expect(routes.architect.claudeCode).toEqual({ model: 'claude-opus-5-5', effort: 'max' });
      expect(routes.implementer).toEqual(ROLE_MODEL_ROUTES.implementer);
    });

    it('preserves %YAML 1.1 merge keys, !!merge keys, and string-scalar aliases while rejecting YAML 1.2 plain <<', () => {
      const yaml11 = writeYaml([
        '%YAML 1.1',
        '---',
        'modelRoles:',
        '  planner: &shared',
        '    codex: openai-codex/gpt-6-sol:high',
        '  architect:',
        '    <<: *shared',
      ].join('\n'), 'yaml11.yaml');
      expect(loadModelConfig(yaml11).routes.architect.codex).toEqual({ model: 'gpt-6-sol', reasoningEffort: 'high' });

      const explicitMerge = writeYaml([
        'modelRoles:',
        '  planner: &shared',
        '    codex: openai-codex/gpt-6-sol:high',
        '  architect:',
        '    !!merge "<<": *shared',
      ].join('\n'), 'merge.yaml');
      expect(loadModelConfig(explicitMerge).routes.architect.codex).toEqual({ model: 'gpt-6-sol', reasoningEffort: 'high' });

      const stringAlias = writeYaml([
        'modelRoles:',
        '  &role planner:',
        '    codex: openai-codex/gpt-6-sol:high',
        '  architect:',
        '    &k codex: openai-codex/gpt-6-sol:high',
      ].join('\n'), 'alias.yaml');
      expect(loadModelConfig(stringAlias).routes.architect.codex).toEqual({ model: 'gpt-6-sol', reasoningEffort: 'high' });

      const yaml12PlainMerge = writeYaml([
        'modelRoles:',
        '  planner: &shared',
        '    codex: openai-codex/gpt-6-sol:high',
        '  architect:',
        '    <<: *shared',
      ].join('\n'), 'yaml12.yaml');
      expect(() => loadModelConfig(yaml12PlainMerge)).toThrow(CliUsageError);
    });

    it('fails closed on alias-to-merge keys under %YAML 1.1', () => {
      const file = writeYaml([
        '%YAML 1.1',
        '---',
        'modelRoles:',
        '  planner: &d',
        '    codex: openai-codex/gpt-6-sol:high',
        '  architect:',
        '    &m <<: *d',
        '    *m : *d',
      ].join('\n'));
      expect(() => loadModelConfig(file)).toThrow(CliUsageError);
    });
  });

  describe('orchestrator and consensus schema parsing', () => {
    it('parses all 5 roles with t3Code and orca routes and applies role-aware defaults', () => {
      const file = writeYaml([
        'orchestrator: auto',
        'modelRoles:',
        '  planner:',
        '    t3Code: { providerInstanceId: claudeAgent, model: claude-opus-5-6, options: { effort: high, compatMode: true } }',
        '    orca: { agent: claude, model: claude-opus-5-6, effort: high }',
        '  architect:',
        '    t3Code: { driverKind: codex, model: gpt-6.3-astra, dispatch: delegate }',
        '  reviewer:',
        '    t3Code: { providerInstanceId: codex, model: gpt-6.3-astra, options: { reasoningEffort: xhigh } }',
        '    orca: { agent: codex }',
        '  security-auditor:',
        '    orca: { agent: claude, effort: max }',
        '  implementer:',
        '    t3Code: { providerInstanceId: antigravity, model: gemini-4-neon, isolation: worktree, options: { thought_level: high } }',
        '    orca: { agent: opencode, isolation: worktree }',
      ].join('\n'));

      const loaded = loadModelConfig(file);
      expect(loaded.orchestratorConfig.orchestrator).toBe('auto');
      expect(loaded.warnings).toEqual([]);
      expect(loaded.routes.planner.t3Code).toEqual({
        providerInstanceId: 'claudeAgent',
        model: 'claude-opus-5-6',
        options: { effort: 'high', compatMode: true },
        dispatch: 'inline',
        isolation: 'shared',
      });
      expect(loaded.routes.architect.t3Code?.dispatch).toBe('delegate');
      expect(loaded.routes.reviewer.t3Code?.dispatch).toBe('ask-once');
      expect(loaded.routes.reviewer.orca?.dispatch).toBe('ask-once');
      expect(loaded.routes['security-auditor'].orca?.dispatch).toBe('ask-once');
      expect(loaded.routes.implementer.t3Code?.isolation).toBe('worktree');
      expect(loaded.routes.implementer.orca?.isolation).toBe('worktree');
    });

    it('parses consensus-only configs without modelRoles and supports enabled true/false toggle', () => {
      const enabledFile = writeYaml([
        'approvalConsensus:',
        '  t3Code:',
        '    - name: fable-5-2',
        '      providerInstanceId: claudeAgent',
        '      model: claude-fable-5-2',
        '      options: { effort: high }',
        '    - name: astra-6-3',
        '      providerInstanceId: codex',
        '      model: gpt-6.3-astra',
      ].join('\n'), 'enabled.yaml');

      const enabled = loadModelConfig(enabledFile);
      expect(enabled.orchestratorConfig.approvalConsensus).toEqual({
        enabled: true,
        phases: ['requirements', 'design', 'tasks'],
        t3Code: [
          { name: 'fable-5-2', providerInstanceId: 'claudeAgent', model: 'claude-fable-5-2', options: { effort: 'high' } },
          { name: 'astra-6-3', providerInstanceId: 'codex', model: 'gpt-6.3-astra' },
        ],
      });

      const disabledFile = writeYaml([
        'approvalConsensus:',
        '  enabled: false',
        '  phases: [requirements, design]',
        '  orca:',
        '    - name: astra-6-3',
        '      agent: codex',
        '      model: gpt-6.3-astra',
        '      effort: xhigh',
      ].join('\n'), 'disabled.yaml');
      const disabled = loadModelConfig(disabledFile);
      expect(disabled.orchestratorConfig.approvalConsensus?.enabled).toBe(false);
      expect(disabled.orchestratorConfig.approvalConsensus?.phases).toEqual(['requirements', 'design']);
    });
  });

  describe('strict boundaries, errors, and disabled-consensus validation', () => {
    it('enforces N and N+1 length and count boundaries', () => {
      const id64 = 'a'.repeat(64);
      const id65 = 'a'.repeat(65);
      const name40 = 'a'.repeat(40);
      const name41 = 'a'.repeat(41);
      const effort16 = 'a'.repeat(16);
      const effort17 = 'a'.repeat(17);
      const optKey32 = 'k'.repeat(32);
      const optKey33 = 'k'.repeat(33);
      const optVal32 = 'v'.repeat(32);
      const optVal33 = 'v'.repeat(33);

      const validMax = writeYaml([
        'modelRoles:',
        '  planner:',
        `    t3Code: { providerInstanceId: ${id64}, model: ${id64}, options: { ${optKey32}: ${optVal32}, b: true, c: low, d: med } }`,
        `    orca: { agent: ${id64}, model: ${id64}, effort: ${effort16} }`,
        'approvalConsensus:',
        '  orca:',
        `    - { name: ${name40}, agent: codex }`,
        '    - { name: r2, agent: claude }',
        '    - { name: r3, agent: opencode }',
        '    - { name: r4, agent: pi }',
      ].join('\n'), 'valid-max.yaml');
      expect(() => loadModelConfig(validMax)).not.toThrow();

      const invalidCases = [
        `modelRoles:\n  planner:\n    t3Code: { providerInstanceId: ${id65}, model: m }`,
        `modelRoles:\n  planner:\n    t3Code: { providerInstanceId: p, model: ${id65} }`,
        `modelRoles:\n  planner:\n    orca: { agent: ${id65} }`,
        `modelRoles:\n  planner:\n    orca: { agent: codex, effort: ${effort17} }`,
        `modelRoles:\n  planner:\n    t3Code: { providerInstanceId: p, model: m, options: { ${optKey33}: low } }`,
        `modelRoles:\n  planner:\n    t3Code: { providerInstanceId: p, model: m, options: { opt: ${optVal33} } }`,
        `modelRoles:\n  planner:\n    t3Code: { providerInstanceId: p, model: m, options: { a: low, b: low, c: low, d: low, e: low } }`,
        `approvalConsensus:\n  orca:\n    - { name: ${name41}, agent: codex }`,
        'approvalConsensus:\n  orca: []',
        'approvalConsensus:\n  orca:\n    - { name: r1, agent: a }\n    - { name: r2, agent: a }\n    - { name: r3, agent: a }\n    - { name: r4, agent: a }\n    - { name: r5, agent: a }',
      ];
      for (const [idx, yaml] of invalidCases.entries()) {
        expect(() => loadModelConfig(writeYaml(yaml, `bound-${idx}.yaml`))).toThrow(CliUsageError);
      }
    });

    it('rejects missing fields, invalid enums, traversal, jev, non-implementer worktree, forbidden consensus fields, empty config, and invalid disabled consensus', () => {
      const cases: Array<[string, RegExp]> = [
        ['{}', /EMPTY_CONFIG/],
        ['modelRoles:\n  planner:\n    claudeCode: {}', /MISSING_MODEL_OR_EFFORT/],
        ['modelRoles:\n  planner:\n    t3Code: { model: m }', /MISSING_PROVIDER/],
        ['modelRoles:\n  planner:\n    t3Code: { providerInstanceId: codex }', /model/],
        ['modelRoles:\n  planner:\n    orca: { model: m }', /agent/],
        ['modelRoles:\n  planner:\n    t3Code: { providerInstanceId: codex, model: m, dispatch: async }', /dispatch/],
        ['modelRoles:\n  planner:\n    t3Code: { providerInstanceId: codex, model: m, isolation: worktree }', /WORKTREE_DISALLOWED/],
        ['modelRoles:\n  planner:\n    t3Code: { providerInstanceId: "a..b", model: m }', /TRAVERSAL/],
        ['modelRoles:\n  planner:\n    t3Code: { providerInstanceId: "codex;rm", model: m }', /providerInstanceId/],
        ['modelRoles:\n  planner:\n    t3Code: { providerInstanceId: codex, model: m, options: { nested: [1, 2] } }', /options/],
        ['approvalConsensus:\n  enabled: "yes"\n  orca:\n    - { name: r1, agent: codex }', /enabled/],
        ['approvalConsensus:\n  enabled: false\n  phases: []\n  orca:\n    - { name: r1, agent: codex }', /phases/],
        ['approvalConsensus:\n  enabled: false\n  phases: [design, design]\n  orca:\n    - { name: r1, agent: codex }', /DUPLICATE_PHASE/],
        ['approvalConsensus:\n  enabled: false\n  t3Code:\n    - { name: r1, model: m }', /MISSING_PROVIDER/],
        ['approvalConsensus:\n  t3Code:\n    - { name: jev, providerInstanceId: codex, model: m }', /RESERVED_NAME/],
        ['approvalConsensus:\n  orca:\n    - { name: dup, agent: a }\n    - { name: dup, agent: b }', /DUPLICATE_REVIEWER/],
        ['approvalConsensus:\n  orca:\n    - { name: r1, agent: codex, dispatch: delegate }', /unrecognized/i],
        ['approvalConsensus:\n  t3Code:\n    - { name: r1, providerInstanceId: codex, model: m, isolation: shared }', /unrecognized/i],
      ];

      for (const [idx, [yaml, pattern]] of cases.entries()) {
        expect(() => loadModelConfig(writeYaml(yaml, `err-${idx}.yaml`))).toThrow(pattern);
      }
    });
  });

  describe('security hygiene, silent YAML, and sanitized diagnostics', () => {
    it('rejects non-string YAML keys (incl. collection key with secret) with empty stderr and rejects aliased duplicate keys', () => {
      const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const warnSpy = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
      try {
        const collectionKey = writeYaml('modelRoles:\n  [DUMMY_PRIVATE_VALUE]: openai-codex/gpt-6-sol:high\n', 'col.yaml');
        let caught: unknown;
        try { loadModelConfig(collectionKey); } catch (e) { caught = e; }
        expect(caught).toBeInstanceOf(CliUsageError);
        expect(String(caught)).toContain('NON_STRING_KEY');
        expect(String(caught)).not.toContain('DUMMY_PRIVATE_VALUE');
        expect(stderrSpy).not.toHaveBeenCalled();
        expect(warnSpy).not.toHaveBeenCalled();

        for (const [idx, badKey] of ['true: x', '123: x', 'null: x', '*missing : x'].entries()) {
          const file = writeYaml(`modelRoles:\n  ${badKey}\n`, `badkey-${idx}.yaml`);
          expect(() => loadModelConfig(file)).toThrow(/NON_STRING_KEY/);
        }

        const aliasedDup = writeYaml([
          'modelRoles:',
          '  planner:',
          '    t3Code:',
          '      providerInstanceId: codex',
          '      &k model: first-model',
          '      *k : second-model',
        ].join('\n'), 'aliased-dup.yaml');
        expect(() => loadModelConfig(aliasedDup)).toThrow(/DUPLICATE_KEY/);

        for (const key of ['__proto__', 'prototype', 'constructor']) {
          const protoFile = writeYaml(
            `modelRoles:\n  planner:\n    t3Code: { providerInstanceId: codex, model: m, options: { ${key}: bad } }\n`,
            `forbidden-${key}.yaml`,
          );
          expect(() => loadModelConfig(protoFile)).toThrow(/FORBIDDEN_KEY/);
        }
      } finally {
        stderrSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });

    it('blocks acronym/segment/joined credential option keys while allowing compatMode and redacting secrets from diagnostics', () => {
      for (const badKey of ['apiKey', 'APIKey', 'apikey', 'APISecret', 'AWSCredentials', 'auth_token', 'bearerToken']) {
        const file = writeYaml(`modelRoles:\n  planner:\n    t3Code: { providerInstanceId: codex, model: m, options: { ${badKey}: low } }`, `cred-${badKey}.yaml`);
        let caught: unknown;
        try { loadModelConfig(file); } catch (e) { caught = e; }
        expect(caught).toBeInstanceOf(CliUsageError);
        expect(String(caught)).toContain('CREDENTIAL_KEY');
        expect(String(caught)).not.toContain(badKey);
      }

      const secretEnum = writeYaml('orchestrator: sk-SECRET123\n', 'sec-enum.yaml');
      let errEnum: unknown;
      try { loadModelConfig(secretEnum); } catch (e) { errEnum = e; }
      expect(errEnum).toBeInstanceOf(CliUsageError);
      expect(String(errEnum)).not.toContain('sk-SECRET123');

      const secretUnknownKey = writeYaml('sk-SECRET123: 1\nDUMMY_PRIVATE_VALUE: 2\n', 'sec-key.yaml');
      let errKey: unknown;
      try { loadModelConfig(secretUnknownKey); } catch (e) { errKey = e; }
      expect(String(errKey)).toContain('<key>');
      expect(String(errKey)).not.toContain('sk-SECRET123');
      expect(String(errKey)).not.toContain('DUMMY_PRIVATE_VALUE');

      const digitsKey = writeYaml('modelRoles:\n  planner:\n    t3Code: { providerInstanceId: codex, model: m, options: { "123": "bad val!" } }\n', 'digits.yaml');
      let errDigits: unknown;
      try { loadModelConfig(digitsKey); } catch (e) { errDigits = e; }
      expect(String(errDigits)).toContain('<key>');
      expect(String(errDigits)).not.toContain('"123"');
      expect(String(errDigits)).not.toContain('options.123');

      const arrayIndexErr = writeYaml('approvalConsensus:\n  orca:\n    - { name: r1, agent: codex }\n    - { name: r2, agent: "bad agent!" }\n', 'arr-idx.yaml');
      let errArr: unknown;
      try { loadModelConfig(arrayIndexErr); } catch (e) { errArr = e; }
      expect(String(errArr)).toContain('approvalConsensus.orca.1.agent');

      const retiredRole = writeYaml('modelRoles:\n  tdd-guide: openai-codex/gpt-6-luna:medium\n', 'retired.yaml');
      let errRetired: unknown;
      try { loadModelConfig(retiredRole); } catch (e) { errRetired = e; }
      expect(String(errRetired)).toContain('Invalid model roles file:');
      expect(String(errRetired)).toContain('tdd-guide');

      const dupSecret = writeYaml('modelRoles:\n  planner: openai-codex/gpt-6-sol:high\n  planner: sk-DUP_SECRET_999\n', 'dup-sec.yaml');
      let errDup: unknown;
      try { loadModelConfig(dupSecret); } catch (e) { errDup = e; }
      expect(String(errDup)).toContain('Invalid model roles YAML:');
      expect(String(errDup)).not.toContain('sk-DUP_SECRET_999');
    });
  });

  describe('preflight byte validation and non-fatal warnings', () => {
    it('enforces injectable per-skill role cap and YAML-reachable 2x max T3 consensus cap (even when disabled)', () => {
      const max64 = 'a'.repeat(64);
      const maxOpts = Object.fromEntries([1, 2, 3, 4].map(i => [`opt${i}${'_'.repeat(28)}`, 'v'.repeat(32)]));
      const maxRoute = {
        providerInstanceId: max64,
        driverKind: max64,
        model: max64,
        options: maxOpts,
        dispatch: 'inline' as const,
        isolation: 'shared' as const,
      };
      const routes: ModelRoutes = {
        ...ROLE_MODEL_ROUTES,
        planner: { ...ROLE_MODEL_ROUTES.planner, t3Code: maxRoute },
        implementer: { ...ROLE_MODEL_ROUTES.implementer, t3Code: { ...maxRoute, isolation: 'worktree' } },
      };

      expect(() => assertOrchestratorNoteBytes(routes, { orchestrator: 'auto' }, { role: 1_280, consensus: 1_600 })).not.toThrow();
      expect(() => assertOrchestratorNoteBytes(routes, { orchestrator: 'auto' }, { role: 1_080, consensus: 1_600 }))
        .toThrow(/modelRoles\.implementer\.t3Code \(sdd-implement\)/);

      const twoMaxT3Yaml = (enabled: boolean) => [
        'approvalConsensus:',
        `  enabled: ${enabled}`,
        '  t3Code:',
        `    - name: ${'a'.repeat(40)}`,
        `      providerInstanceId: ${max64}`,
        `      driverKind: ${max64}`,
        `      model: ${max64}`,
        `      options: ${JSON.stringify(maxOpts)}`,
        `    - name: ${'b'.repeat(40)}`,
        `      providerInstanceId: ${max64}`,
        `      driverKind: ${max64}`,
        `      model: ${max64}`,
        `      options: ${JSON.stringify(maxOpts)}`,
      ].join('\n');

      expect(() => loadModelConfig(writeYaml(twoMaxT3Yaml(true), 'oversized-on.yaml')))
        .toThrow(/approvalConsensus\.t3Code/);
      expect(() => loadModelConfig(writeYaml(twoMaxT3Yaml(false), 'oversized-off.yaml')))
        .toThrow(/approvalConsensus\.t3Code/);
    });

    it('emits non-fatal warnings for orchestrator mismatch and consensus reviewer named agy', () => {
      const mismatch = writeYaml('orchestrator: t3-code\nmodelRoles:\n  planner: openai-codex/gpt-6-sol:high\n', 'mismatch.yaml');
      expect(loadModelConfig(mismatch).warnings.some(w => /t3-code/i.test(w))).toBe(true);

      const agy = writeYaml('approvalConsensus:\n  orca:\n    - { name: agy, agent: codex }\n', 'agy.yaml');
      expect(loadModelConfig(agy).warnings.some(w => /agy/.test(w))).toBe(true);
    });
  });

  describe('same-model warnings', () => {
    const same = (host: string, author: string, reviewer = 'reviewer') => `${host}: ${author} and ${reviewer} use the same model, so the review is not independent. Set another model for one of them.`;
    const warnings = (yaml: string): readonly string[] => loadModelConfig(writeYaml(yaml)).warnings;
    const consensus = (key: 't3Code' | 'orca', model: string) => `approvalConsensus:\n  ${key}:\n    - { name: first, ${key === 'orca' ? 'agent: claude' : 'driverKind: claudeAgent'}, model: ${model} }\n    - { name: second, ${key === 'orca' ? 'agent: codex' : 'driverKind: codex'}, model: other-model }\n`;

    it.each([
      ['planner', 'claudeCode', 'Claude Code', '{ model: claude-same }'], ['architect', 'claudeCode', 'Claude Code', 'claude-same'], ['implementer', 'claudeCode', 'Claude Code', '{ model: claude-same, effort: low }'],
      ['planner', 'codex', 'Codex', 'openai/gpt-same:high'], ['architect', 'codex', 'Codex', 'openai/gpt-same:low'], ['implementer', 'codex', 'Codex', 'other/GPT-Same:max'],
      ['planner', 'omp', 'OMP', 'openai/gpt-same:high'], ['architect', 'omp', 'OMP', 'openai/gpt-same:low'], ['implementer', 'omp', 'OMP', 'other/GPT-Same:max'],
    ])('should warn when %s and the reviewer have one model on %s', (role, key, host, value) => {
      const reviewer = key === 'claudeCode' ? 'claude-same' : 'openai/gpt-same:xhigh';
      expect(warnings(`modelRoles:\n  ${role}: { ${key}: ${value} }\n  reviewer: { ${key}: '${reviewer}' }\n`)).toEqual([same(host, role)]);
    });

    it.each([['t3Code', 'T3 Code'], ['orca', 'Orca']] as const)('should compare the %s routes with each consensus reviewer and with the reviewer route', (key, host) => {
      const route = (model: string) => (key === 'orca' ? `{ agent: x, model: ${model} }` : `{ driverKind: x, model: ${model} }`);
      const roles = (models: Record<string, string>) => `modelRoles:\n${Object.entries(models).map(([role, model]) => `  ${role}: { ${key}: ${route(model)} }\n`).join('')}`;
      expect(warnings(roles({ planner: 'same-model', architect: 'vendor/Same-Model', implementer: 'same-model' }) + consensus(key, 'same-model'))).toEqual([same(host, 'planner', 'the consensus reviewer first'), same(host, 'architect', 'the consensus reviewer first')]);
      expect(warnings(roles({ implementer: 'same-model', reviewer: 'same-model' }))).toEqual([same(host, 'implementer')]);
      expect(warnings(roles({ planner: 'same-model', architect: 'same-model', reviewer: 'same-model' }))).toEqual([]);
    });

    it('should give no warning for two defaults, and one when the file sets one model of a pair to the default of the other', () => {
      expect(warnings('orchestrator: auto\n')).toEqual([]);
      expect(warnings('modelRoles:\n  security-auditor: openai/gpt-x:high\n  reviewer: { claudeCode: { effort: low } }\n')).toEqual([]);
      const { model } = ROLE_MODEL_ROUTES.reviewer.codex;
      expect(warnings(`modelRoles:\n  planner: { codex: 'openai/${model}:high' }\n`)).toEqual([same('Codex', 'planner')]);
    });

    it('should not compare an Orca route that names no model', () => {
      expect(warnings('modelRoles:\n  implementer: { orca: { agent: claude } }\n  reviewer: { orca: { agent: claude } }\n')).toEqual([]);
    });
  });

  describe('codeReview.escalation', () => {
    const load = (yaml: string) => loadModelConfig(writeYaml(yaml));
    const failure = (yaml: string): string => {
      try { load(yaml); return ''; } catch (error) { expect(error).toBeInstanceOf(CliUsageError); return (error as Error).message; }
    };

    it('should accept a file with only this section, for one or both orchestrators', () => {
      const t3Code = { name: 'sol-9', driverKind: 'grok', model: 'grok-5-sol', options: { effort: 'high' } };
      const orca = { name: 'sol-9', agent: 'grok', model: 'grok-5-sol', effort: 'high' };
      for (const escalation of [{ t3Code }, { orca }, { t3Code, orca }]) {
        const { orchestratorConfig, warnings: found } = load(`codeReview: ${JSON.stringify({ escalation })}\n`);
        expect(orchestratorConfig).toEqual({ orchestrator: 'auto', codeReview: { escalation } });
        expect(found).toEqual([]);
      }
    });

    it.each<[string, unknown]>([
      ['codeReview.escalation.t3Code.model', { codeReview: { escalation: { t3Code: { name: 'a', driverKind: 'codex', model: 'TOKEN' } } } }],
      ['modelRoles.reviewer.t3Code.model', { modelRoles: { reviewer: { t3Code: { driverKind: 'codex', model: 'TOKEN' } } } }],
      ['modelRoles.reviewer.codex', { modelRoles: { reviewer: { codex: 'some/TOKEN:high' } } }],
      ['approvalConsensus.orca.0.model', { approvalConsensus: { orca: [{ name: 'a', agent: 'x', model: 'TOKEN' }] } }],
      ['modelRoles.reviewer.t3Code.options.<key>', { modelRoles: { reviewer: { t3Code: { driverKind: 'codex', model: 'm', options: { TOKEN: true } } } } }],
    ])('should reject a known token in %s and not show it', (field, config) => {
      const token = field.endsWith('<key>') ? 'AKIA1234567890ABCDEF' : `ghp_${'Zx'.repeat(18)}`;
      expect(failure(JSON.stringify(config).replace('TOKEN', token))).toBe(`Invalid model roles file: ${field}: CREDENTIAL_VALUE`);
    });

    it.each<[string, unknown, string]>([
      ['an unknown key', { t3Code: { name: 'a', driverKind: 'x', model: 'm', prompt: 's3cret' } }, 'codeReview.escalation.t3Code: unrecognized key "<key>"'],
      ['no provider', { t3Code: { name: 'a', model: 'm' } }, 'codeReview.escalation.t3Code: MISSING_PROVIDER'],
      ['a credential option', { t3Code: { name: 'a', driverKind: 'x', model: 'm', options: { apiKey: 's3cret' } } }, 'codeReview.escalation.t3Code.options.<key>: CREDENTIAL_KEY'],
      ['a reserved name', { orca: { name: 'jev', agent: 'x' } }, 'codeReview.escalation.orca.name: RESERVED_NAME'],
      ['a list', { orca: [{ name: 'a', agent: 'x' }] }, 'codeReview.escalation.orca: invalid_type'],
      ['no entry', {}, 'codeReview.escalation: EMPTY_CONFIG'],
    ])('should reject %s with the sanitized message', (_name, escalation, message) => {
      const found = failure(`codeReview: ${JSON.stringify({ escalation })}\n`);
      expect(found).toBe(`Invalid model roles file: ${message}`);
      expect(found).not.toContain('s3cret');
    });

    it('should fail at load when a note of the code review gate is above its limit', () => {
      const { routes, orchestratorConfig } = load("modelRoles:\n  reviewer: { orca: { agent: codex, model: gpt-x } }\ncodeReview: { escalation: { t3Code: { name: a, driverKind: x, model: m } } }\n");
      const place = (config: typeof orchestratorConfig, roles = routes): string => {
        try { assertOrchestratorNoteBytes(roles, config, { role: 60, consensus: 60 }); return ''; } catch (error) { return (error as Error).message; }
      };
      expect(place(orchestratorConfig, ROLE_MODEL_ROUTES as ModelRoutes)).toMatch(/codeReview\.escalation\.t3Code exceeds 60 bytes/);
      const long = { ...routes, reviewer: { ...routes.reviewer, orca: { ...routes.reviewer.orca!, model: 'm'.repeat(1_300) } } };
      expect(() => assertOrchestratorNoteBytes(long, { orchestrator: 'orca' })).toThrow(/modelRoles\.reviewer\.orca/);
    });

    it('should reject a section with no escalation or another key', () => {
      expect(failure('codeReview: {}\n')).toBe('Invalid model roles file: codeReview.escalation: invalid_type');
      expect(failure('codeReview: { rounds: 9 }\n')).toContain('unrecognized key');
    });
  });

  describe('reviewRounds', () => {
    const load = (config: unknown) => loadModelConfig(writeYaml(JSON.stringify(config)));
    const failure = (config: unknown): string => {
      try { load(config); return ''; } catch (error) { expect(error).toBeInstanceOf(CliUsageError); return (error as Error).message; }
    };
    const t3Code = { name: 'neon-4', providerInstanceId: 'antigravity', model: 'gemini-4-neon', options: { thought_level: 'xhigh' } };
    const orca = { name: 'neon-4', agent: 'antigravity' };

    it.each<[string, object]>([
      ['one T3 Code fallback', { fallback: { t3Code } }],
      ['an Orca fallback with no model', { fallback: { orca } }],
      ['both fallbacks and both limits', { fallback: { t3Code, orca }, timeLimitMinutes: { spec: 10, code: 180 } }],
      ['one limit alone', { timeLimitMinutes: { spec: 20 } }],
    ])('should accept a file with only %s', (_name, reviewRounds) => {
      expect(load({ reviewRounds })).toMatchObject({ orchestratorConfig: { orchestrator: 'auto', reviewRounds }, warnings: [] });
    });

    it.each<[string, unknown, string]>([
      ['an empty section', {}, 'reviewRounds: EMPTY_CONFIG'],
      ['a fallback with no entry', { fallback: {} }, 'reviewRounds.fallback: EMPTY_CONFIG'],
      ['limits with no entry', { timeLimitMinutes: {} }, 'reviewRounds.timeLimitMinutes: EMPTY_CONFIG'],
      ['an unknown key', { fallback: { t3Code: { ...t3Code, prompt: 's3cret' } } }, 'reviewRounds.fallback.t3Code: unrecognized key "<key>"'],
      ['no provider', { fallback: { t3Code: { name: 's3cret', model: 'm' } } }, 'reviewRounds.fallback.t3Code: MISSING_PROVIDER'],
      ['a limit of 9', { timeLimitMinutes: { spec: 9 } }, 'reviewRounds.timeLimitMinutes.spec: too_small'],
      ['a limit of 181', { timeLimitMinutes: { code: 181 } }, 'reviewRounds.timeLimitMinutes.code: too_big'],
      ['a limit of 10.5', { timeLimitMinutes: { code: 10.5 } }, 'reviewRounds.timeLimitMinutes.code: invalid_type'],
      ['a limit as text', { timeLimitMinutes: { code: 's3cret' } }, 'reviewRounds.timeLimitMinutes.code: invalid_type'],
      ['an unknown limit', { timeLimitMinutes: { spec: 20, design: 20 } }, 'reviewRounds.timeLimitMinutes: unrecognized key "<key>"'],
    ])('should reject %s with the sanitized message', (_name, reviewRounds, message) => {
      const found = failure({ reviewRounds });
      expect(found).toBe(`Invalid model roles file: ${message}`);
      expect(found).not.toContain('s3cret');
    });

    it('should reject the name of a consensus reviewer of the same orchestrator only', () => {
      const approvalConsensus = { t3Code: [{ ...t3Code, model: 'other' }] };
      expect(failure({ approvalConsensus, reviewRounds: { fallback: { t3Code } } })).toBe('Invalid model roles file: reviewRounds.fallback.t3Code.name: DUPLICATE_REVIEWER');
      expect(failure({ approvalConsensus, reviewRounds: { fallback: { orca } } })).toBe('');
    });

    it('should warn for each route and consensus reviewer with the model of the fallback', () => {
      const route = { driverKind: 'x', model: 'vendor/Gemini-4-Neon:high' };
      const { warnings } = load({
        modelRoles: { architect: { t3Code: route }, reviewer: { t3Code: route }, implementer: { orca: { agent: 'x', model: 'gemini-4-neon' } }, 'security-auditor': { t3Code: route } },
        approvalConsensus: { t3Code: [{ name: 'other', ...route }, { name: 'astra', driverKind: 'codex', model: 'gpt-6.3-astra' }] }, reviewRounds: { fallback: { t3Code } },
      });
      const own = warnings.filter((line) => line.includes('fallback'));
      expect(own).toEqual(['architect', 'reviewer', 'the consensus reviewer other'].map((who) =>
        `T3 Code: ${who} and the fallback reviewer use the same model. The fallback cannot run while this model is an author or stays an active reviewer.`));
    });

    it('should check the size of a note and name the field with both byte counts', () => {
      const { assertNoteBytes } = modelRoleConfig as any;
      expect(() => assertNoteBytes('reviewRounds.fallback.t3Code', 'x'.repeat(1_280), 1_280)).not.toThrow();
      expect(() => assertNoteBytes('reviewRounds.fallback.t3Code', 'x'.repeat(1_281), 1_280)).toThrow('Invalid model roles file: reviewRounds.fallback.t3Code exceeds 1280 bytes (1281 bytes).');
      const place = (reviewRounds: object): string => {
        const { orchestratorConfig } = load({ reviewRounds });
        // The routes of the roles have no note here, so only the fallback can be above the limit.
        try { assertOrchestratorNoteBytes(ROLE_MODEL_ROUTES as ModelRoutes, orchestratorConfig, { role: 60, consensus: 60 }); return ''; } catch (error) { return (error as Error).message; }
      };
      expect(place({ fallback: { t3Code } })).toMatch(/reviewRounds\.fallback\.t3Code exceeds 60 bytes/);
      expect(place({ fallback: { orca } })).toMatch(/reviewRounds\.fallback\.orca exceeds 60 bytes/);
    });

    it('should give the provider that the runtime stores for a fallback', () => {
      const { fallbackProvider } = modelRoleConfig as any;
      expect([t3Code, { ...t3Code, driverKind: 'x' }, { name: 'a', driverKind: 'grok', model: 'm' }, orca].map((entry) => fallbackProvider(entry))).toEqual(['antigravity', 'antigravity', 'grok', 'antigravity']);
    });
  });
});
