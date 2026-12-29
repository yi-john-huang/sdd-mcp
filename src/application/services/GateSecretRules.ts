import { redactSecrets, type RedactionResult } from './JevRedaction.js';
import { GovernanceError } from './WorkflowErrors.js';

/**
 * The secret forms of the review gates. One table drives two functions: the argv check rejects a command that
 * contains a form, and the gate redaction replaces the same form in stored text. `redactSecrets` stays as it is,
 * so evidence excerpts and JEV requests of other features keep their output.
 */

const REDACTED = '[REDACTED]';

/** The secret-name rule of `EvidenceRunner`, applied to an option, a variable, or a query parameter. */
const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)(_|$)|(^|_)PAT(_|$)/i;
const isSecretName = (name: string): boolean => SECRET_NAME.test(name.replace(/^-+/, '').replace(/[-.]/g, '_'));

export type SecretRule = 'secret-pattern' | 'url-credentials' | 'secret-option' | 'secret-query' | 'secret-assignment';

interface SecretForm {
  readonly rule: SecretRule;
  /** Groups: the text to keep, the name (empty when the form has no name), and the secret value. */
  readonly regex: RegExp;
  /** Text after the value that stays. */
  readonly suffix?: string;
}

const QUOTED = '"[^"\\n]{1,500}"|\'[^\'\\n]{1,500}\'';

// Every expression uses bounded classes, so matching is linear.
const FORMS: readonly SecretForm[] = [
  { rule: 'url-credentials', regex: /(\b[a-z][a-z0-9+.-]{0,30}:\/\/)()([^\s/?#"'`<>]{1,1000})@/gi, suffix: '@' },
  { rule: 'secret-query', regex: /([?&]([\w.-]{1,80})=)([^\s&#"'`<>]{1,1000})/g },
  { rule: 'secret-option', regex: new RegExp(`((?:^|(?<=[\\s"'\`(]))(--?[A-Za-z][\\w.-]{0,80})(?:=|\\s{1,3}(?!-)))(${QUOTED}|[^\\s"'\`]{1,1000})`, 'g') },
  { rule: 'secret-assignment', regex: new RegExp(`((?:^|(?<=[\\s"'\`(;]))([A-Za-z_][\\w.-]{0,80})=(?!=))(${QUOTED}|[^\\s"'\`;]{1,1000})`, 'g') },
];

/** Replaces the values of one form and calls `onMatch` for each of them. */
function applyForm(form: SecretForm, text: string, onMatch: () => void): string {
  return text.replace(form.regex, (match: string, keep: string, name: string, value: string) => {
    if ((name !== '' && !isSecretName(name)) || value === REDACTED) return match;
    onMatch();
    return `${keep}${REDACTED}${form.suffix ?? ''}`;
  });
}

/** Replaces each known secret form in text that the runtime stores for a review or a gate. */
export function redactGateText(value: string): RedactionResult {
  let { text, count } = redactSecrets(value);
  for (const form of FORMS) text = applyForm(form, text, () => { count += 1; });
  return { text, count };
}

export interface ArgvCredential {
  /** The 0-based position of the element that holds the secret value. */
  readonly position: number;
  readonly rule: SecretRule;
}

function formIn(text: string): SecretRule | undefined {
  if (redactSecrets(text).count > 0) return 'secret-pattern';
  for (const form of FORMS) {
    let found = false;
    applyForm(form, text, () => { found = true; });
    if (found) return form.rule;
  }
  return undefined;
}

/** The first element of an argv that holds a credential in a known form. The result never contains the value. */
export function findArgvCredential(argv: readonly string[]): ArgvCredential | undefined {
  for (const [position, element] of argv.entries()) {
    const next = argv[position + 1];
    // `--token x`: the name and the value are two elements.
    if (/^--?[A-Za-z][\w.-]*$/.test(element) && next !== undefined && !next.startsWith('-') && isSecretName(element)) {
      return { position: position + 1, rule: 'secret-option' };
    }
    const rule = formIn(element);
    if (rule) return { position, rule };
  }
  return undefined;
}

/** Rejects a command that contains a credential, before it is shown, run, or stored. */
export function assertNoArgvCredential(argv: readonly string[]): void {
  const found = findArgvCredential(argv);
  if (!found) return;
  throw new GovernanceError(
    'InvalidParams',
    `Argument ${found.position} of the command contains a credential (rule ${found.rule}). Remove it and name its variable in evidence.passEnv.`,
    { position: found.position, rule: found.rule },
  );
}
