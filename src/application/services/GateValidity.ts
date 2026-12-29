import { currentCycle, type ReviewGates } from './ReviewGateState.js';

/**
 * The one rule that decides whether a stored regression pass or a human confirmation still counts. Status and the
 * completion of a feature both use it, so they always agree.
 */

export interface GateContext {
  readonly gates: ReviewGates;
  /** The current subject key; it starts with `unavailable` while there is no tree. */
  readonly subject: string;
  readonly implementationRevision: number;
  /** The configured regression command, or undefined when it is missing or not valid. */
  readonly command: readonly string[] | undefined;
  /** Whether the acceptance regression map has one or more e2e cases, so that the regression gate applies. */
  readonly hasCases: boolean;
}

/** The order of the latest fix run of any code cycle. */
function latestFixOrder(gates: ReviewGates): number {
  const runs = (gates.cycles.code ?? []).flatMap(({ fixes }) => Object.values(fixes).flatMap(({ red, green, check }) => [red, green, check]));
  return Math.max(0, ...runs.map((run) => run?.order ?? 0));
}

const sameArgv = (left: readonly string[], right: readonly string[] | undefined): boolean =>
  right !== undefined && left.length === right.length && left.every((argument, index) => argument === right[index]);

export function isGateRecordValid(kind: 'regression' | 'confirmation', context: GateContext): boolean {
  const { gates, subject, implementationRevision, command, hasCases } = context;
  const pass = gates.regression?.pass;
  const record = kind === 'regression' ? pass : currentCycle(gates, 'code')?.confirmation;
  if (!record || record.implementation_revision !== implementationRevision || record.subject !== subject || record.order <= latestFixOrder(gates)) return false;
  if (kind === 'regression') return sameArgv((pass as NonNullable<typeof pass>).argv, command);
  // Without a tree, only the order can show that the confirmation is about the content that passed.
  if (!subject.startsWith('unavailable#') || !hasCases) return true;
  return isGateRecordValid('regression', context) && record.order > (pass as NonNullable<typeof pass>).order;
}
