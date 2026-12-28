import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CliUsageError, ROLE_MODEL_ROUTES } from '../../../cli/install-target';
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
});
