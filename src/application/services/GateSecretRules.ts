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
  /** Finds the text before a value; the group is the name. Its delimiters are outside the name, so matching is linear. */
  readonly head: RegExp;
  /** The end of the value that starts at `start`; the same position means that there is no value. */
  end(text: string, start: number): number;
  /** Whether the name is a secret name; `isSecretName` when absent. */
  readonly secret?: (name: string) => boolean;
}

/** The first position from `start` at which `pattern` matches, or the end of the text. */
function indexFrom(text: string, pattern: RegExp, start: number): number {
  const search = new RegExp(pattern.source, 'g');
  search.lastIndex = start;
  return search.exec(text)?.index ?? text.length;
}

/** A quote ends a value only before white space or punctuation; in `p'ass` it belongs to the value. */
const CLOSING_QUOTE = '["\'`](?=$|[\\s,:)\\]}]|[.;!?](?:\\s|$))';
const valueEnd = (delimiters: string): SecretForm['end'] => {
  const stop = new RegExp(`[\\s${delimiters}]|${CLOSING_QUOTE}`);
  return (text, start) => {
    const quote = text[start];
    if (quote !== '"' && quote !== "'") return indexFrom(text, stop, start);
    const close = indexFrom(text, new RegExp(`[${quote}\\n]`), start + 1);
    // An opening quote with no partner is a character of the value.
    if (text[close] !== quote) return indexFrom(text, stop, start + 1);
    return close === start + 1 ? start : indexFrom(text, stop, close + 1);
  };
};

/** The user information of a URL ends at the last `@` before the path. */
function userInformationEnd(text: string, start: number): number {
  return start + Math.max(text.slice(start, indexFrom(text, /[\s/?#]/, start)).lastIndexOf('@'), 0);
}

/** After `--token `, the next word is the value, unless it has the form of another option: `--x` or `-x`. */
const isOption = (text: string, start: number): boolean => /^-(?:-|.(?:\s|$)|$)/.test(text.slice(start, start + 3));
const plainEnd = valueEnd('');

const FORMS: readonly SecretForm[] = [
  { rule: 'url-credentials', head: /:\/\/()/g, end: userInformationEnd, secret: () => true },
  { rule: 'secret-query', head: /[?&]([\w.-]+)=/g, end: valueEnd('&#') },
  { rule: 'secret-option', head: /(?<![^\s"'`(])(--?[A-Za-z][\w.-]*)=/g, end: plainEnd },
  { rule: 'secret-option', head: /(?<![^\s"'`(])(--?[A-Za-z][\w.-]*)(?:[ \t]+|\s{1,3})/g, end: (text, start) => (isOption(text, start) ? start : plainEnd(text, start)) },
  { rule: 'secret-assignment', head: /(?<![^\s"'`(;=,{])([A-Za-z_][\w.-]*)=(?!=)/g, end: valueEnd(';') },
  // `redactSecrets` reads at most 500 characters of such a value, so this form removes the rest.
  { rule: 'secret-pattern', head: /((?:api[_-]?key|secret|token|passw(?:or)?d)[\w.-]{0,40})["']?\s{0,3}[:=]\s{0,3}/gi, end: valueEnd(',;'), secret: () => true },
];

/** Replaces the values of one form and calls `onMatch` for each of them. */
function applyForm({ head, end, secret = isSecretName }: SecretForm, text: string, onMatch: () => void): string {
  const search = new RegExp(head.source, head.flags);
  let result = '';
  let copied = 0;
  for (let match = search.exec(text); match; match = search.exec(text)) {
    const start = search.lastIndex;
    // Without a value, the search goes on directly after the name: a value can hold another form.
    if (!secret(match[1] as string)) continue;
    const stop = end(text, start);
    if (stop === start || text.slice(start, stop) === REDACTED) continue;
    onMatch();
    result += text.slice(copied, start) + REDACTED;
    copied = stop;
    search.lastIndex = stop;
  }
  return result + text.slice(copied);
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
    if (/^--?[A-Za-z][\w.-]*$/.test(element) && next && !isOption(next, 0) && isSecretName(element)) {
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
