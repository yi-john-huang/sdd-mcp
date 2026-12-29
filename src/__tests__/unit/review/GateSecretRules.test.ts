import { readFileSync } from 'node:fs';
import path from 'node:path';
import { childEnv } from '../../../application/services/EvidenceRunner';
import { resolveEvidenceSettings } from '../../../application/services/EvidenceSettings';
import { assertNoArgvCredential, findArgvCredential, redactGateText } from '../../../application/services/GateSecretRules';
import type { GovernanceError } from '../../../application/services/WorkflowErrors';
import { checkClarity } from '../../helpers/message-clarity';
import { extractMessagesFromSource } from '../../helpers/message-extractor';

/** One table for both functions: the arguments after `npm test --`, the secret, its position, and the rule. */
const forms: Array<[string, string[], string, number, string]> = [
  ['an option and a value', ['--token', 'abc123'], 'abc123', 1, 'secret-option'],
  ['an option with an equals sign', ['--deploy-pat=abc123'], 'abc123', 0, 'secret-option'],
  ['a value that starts with a dash after an equals sign', ['--signing-key=-abc123'], '-abc123', 0, 'secret-option'],
  ['a variable', ['CREDENTIALS=abc123'], 'abc123', 0, 'secret-assignment'],
  ['a variable that the earlier redaction knows', ['API_KEY=abc123'], 'abc123', 0, 'secret-pattern'],
  ['a query parameter', ['https://example.invalid/run?signing_key=abc123&x=1'], 'abc123', 0, 'secret-query'],
  ['a token query parameter', ['https://example.invalid/?token=abc123'], 'abc123', 0, 'secret-pattern'],
  ['a URL with a password', ['https://user:pa55word@example.invalid/'], 'pa55word', 0, 'url-credentials'],
  ['a URL with a user name', ['ftp://us3r@example.invalid/'], 'us3r', 0, 'url-credentials'],
  ['a URL inside an option', ['--base-url=https://user:pa55word@example.invalid/'], 'pa55word', 0, 'url-credentials'],
  ['a URL after an option', ['--base-url', 'https://user:pa55word@example.invalid/'], 'pa55word', 1, 'url-credentials'],
  ['a GitHub token', [`ghp_${'a1'.repeat(12)}`], `ghp_${'a1'.repeat(12)}`, 0, 'secret-pattern'],
  ['a quote inside a URL password', ["https://user:p'ass55word@example.invalid/"], 'ass55word', 0, 'url-credentials'],
  ['a double quote and a comma inside a URL password', ['https://user:p",ass55word@example.invalid/'], 'ass55word', 0, 'url-credentials'],
  ['a URL password above 1,000 characters', [`https://user:${'a'.repeat(1_000)}END55@example.invalid/`], 'END55', 0, 'url-credentials'],
  ['an option value above 1,000 characters', ['--token', `${'a'.repeat(1_000)}END55`], 'END55', 1, 'secret-option'],
  ['an option value above 1,000 characters after an equals sign', [`--deploy-pat=${'a'.repeat(1_000)}END55`], 'END55', 0, 'secret-option'],
  ['a variable above 1,000 characters', [`CREDENTIALS=${'a'.repeat(1_000)}END55`], 'END55', 0, 'secret-assignment'],
  ['a query parameter above 1,000 characters', [`https://example.invalid/?signing_key=${'a'.repeat(1_000)}END55`], 'END55', 0, 'secret-query'],
  ['a quote inside an option value', ['--token', "p'ass55word"], 'ass55word', 1, 'secret-option'],
  ['an option value that starts with a dash', ['--token', '-ass55word'], 'ass55word', 1, 'secret-option'],
  ['a variable inside an option', ['--env=GITHUB_PAT=abc123'], 'abc123', 0, 'secret-assignment'],
  ['a URL password that ends with a secret name', ["https://user:p'ass55Token=@example.invalid/"], 'ass55', 0, 'secret-pattern'],
  ['a URL password with a secret name and a colon', ['https://user:mytoken:ass55@example.invalid/'], 'ass55', 0, 'secret-pattern'],
  ['a value that starts with two dashes and is no option', ['--token', '--+ass55'], 'ass55', 1, 'secret-option'],
  ['a value with a first space after an equals sign', ['--signing-key= ass55'], 'ass55', 0, 'secret-option'],
  ['a URL with a redacted user name', ['https://[REDACTED]:passw7@example.invalid/api'], 'passw7', 0, 'url-credentials'],
  ['a value that only starts as an option', ['--token', '-x:p455'], 'p455', 1, 'secret-option'],
  ['a variable with a first space inside an option', ['--env=GITHUB_PAT= ass55'], 'ass55', 0, 'secret-assignment'],
  ['a long option name', [`--${'x'.repeat(100)}-pat=abc123`], 'abc123', 0, 'secret-option'],
];

const thrown = (action: () => void): GovernanceError | undefined => {
  try { action(); return undefined; } catch (error) { return error as GovernanceError; }
};

describe('GateSecretRules', () => {
  it.each(forms)('finds %s in an argv and in text', (_name, args, secret, position, rule) => {
    const argv = ['npm', 'test', '--', ...args];
    expect(findArgvCredential(argv)).toEqual({ position: position + 3, rule });

    const error = thrown(() => assertNoArgvCredential(argv));
    expect(error).toMatchObject({ code: 'InvalidParams', details: { position: position + 3, rule } });
    expect(JSON.stringify([error?.message, error?.details])).not.toContain(secret);

    const redacted = redactGateText(`Run \`${argv.join(' ')}\` and read the log.`);
    expect(redacted.text).not.toContain(secret);
    expect(redacted.text).toContain('[REDACTED]');
    expect(redacted.text).toContain('read the log.');
    expect(redacted.count).toBe(1);
    expect(redactGateText(redacted.text)).toEqual({ text: redacted.text, count: 0 });
  });

  it.each([
    [['npm', 'run', 'test:e2e']],
    [['npx', 'jest', '--testPathPattern=token.test.ts', '-t', 'rejects a token']],
    [['npx', 'jest', '--max-tokens', '5', '--keyboard', 'us']],
    [['npm', 'test', '--', '--token', '--verbose']],
    [['npm', 'test', '--', '--token', '-v']],
    [['npx', 'playwright', 'test', '--base-url', 'https://example.invalid/a?page=2&sort=key']],
    [['pytest', 'tests/test_login.py::test_password']],
  ])('accepts the argv %j', (argv) => {
    expect(findArgvCredential(argv)).toBeUndefined();
    expect(() => assertNoArgvCredential(argv)).not.toThrow();
  });

  it('counts each secret and keeps every other character', () => {
    const text = 'First `npm test -- --token abc123`, then https://user:pa55@example.invalid/x?y=1.\nNo "secret" here: a == b, a=1.';
    expect(redactGateText(text)).toEqual({
      text: 'First `npm test -- --token [REDACTED]`, then https://[REDACTED]@example.invalid/x?y=1.\nNo "secret" here: a == b, a=1.',
      count: 2,
    });
  });

  it.each([
    [`{"token": "${'a'.repeat(600)}END55", "x": 1}`, '{"token": [REDACTED], "x": 1}'],
    [`token: ${'a'.repeat(600)}END55, then more`, 'token: [REDACTED], then more'],
    [`--token "${'a'.repeat(600)}END55" --verbose`, '--token [REDACTED] --verbose'],
    ['--token "pa\\"ss sample_key" --verbose', '--token [REDACTED] --verbose'],
    ['--token="pa\\"ss sample_key" --verbose', '--token=[REDACTED] --verbose'],
    ['--token "secret",expected=403', '--token [REDACTED],expected=403'],
    ['--token "abc"def next', '--token [REDACTED] next'],
    ['--token "$PREFIX"-ass55 next', '--token [REDACTED] next'],
    ['--token "$PREFIX":ass55 next', '--token [REDACTED] next'],
    ['--signing-key= --verbose', '--signing-key= --verbose'],
    ['{"token": "abc", "note": "x"}', '{"token": [REDACTED], "note": "x"}'],
    ['{"args":["--deploy-pat=abc123","--verbose"]}', '{"args":["--deploy-pat=[REDACTED]","--verbose"]}'],
    ["Run '--deploy-pat abc123'.", "Run '--deploy-pat [REDACTED]'."],
  ])('consumes the complete value in the text %#', (text, expected) => {
    expect(redactGateText(text).text).toBe(expected);
    expect(redactGateText(expected)).toEqual({ text: expected, count: 0 });
  });

  it.each([
    ['token: Bearer abcdefgh12 end', 'abcdefgh12'],
    [`SECRET_KEY=-----BEGIN PRIVATE KEY-----\nabcdefgh12\n-----END PRIVATE KEY-----`, 'abcdefgh12'],
    ['--token -----BEGIN PRIVATE KEY-----\nabcdefgh12', 'abcdefgh12'],
    [`https://user:ghp_${'a1'.repeat(12)}@example.invalid/`, 'a1a1'],
    ['https://AKIA1234567890ABCDEF:passw7@example.invalid/api', 'passw7'],
    ['--token=AKIA1234567890ABCDEF,passw7 next', 'passw7'],
  ])('keeps no part of a known token after a secret name, in the text %#', (text, secret) => {
    expect(redactGateText(text).text).not.toContain(secret);
  });

  it('uses the secret names that the evidence runner removes from the environment', () => {
    const settings = resolveEvidenceSettings({}, undefined);
    for (const name of ['OPENAI_APIKEY', 'GITHUBTOKEN', 'GITHUB_PAT', 'DB_PASSWD', 'AWS_CREDENTIALS', 'PATH', 'PATTERN', 'KEYBOARD', 'HOME']) {
      const removed = !(name in childEnv({ [name]: 'x' }, settings));
      expect([name, findArgvCredential([`${name}=x1y2`]) !== undefined]).toEqual([name, removed]);
    }
  });

  it('stays fast on long text', () => {
    const started = Date.now();
    for (const part of ['--token-', 'a://', '?k', 'a:', 'token="', '--token ', '--a=(', 'token', 'TOKEN=\'x', "--token '"]) redactGateText(part.repeat(20_000));
    redactGateText(`${'--token-'.repeat(20_000)}${'a://'.repeat(20_000)}${'?k'.repeat(20_000)}`);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('has clear messages', () => {
    const file = 'src/application/services/GateSecretRules.ts';
    const messages = extractMessagesFromSource(file, readFileSync(path.resolve(file), 'utf8'));
    expect(messages.filter(({ message }) => !checkClarity(message, { maxSentences: 2, maxWords: 25 }).ok)).toEqual([]);
  });
});
