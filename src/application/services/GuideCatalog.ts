import type { CycleState, ReviewType } from './ReviewGateState.js';

/**
 * Short guidance that a tool result carries for a gated feature. The Skill bodies have no room for the review
 * rules, so each entry names one section of the shared reference file `review-rounds.md`.
 */

export const GUIDE_REFERENCE = 'sdd-model-setup/references/review-rounds.md';

interface GuideEntry {
  /** A heading of the reference file. */
  readonly section: string;
  readonly hint: string;
}

const CATALOG = {
  revise: { section: 'Revise a draft', hint: 'Fix the blockers and submit again. Start no review round.' },
  round: { section: 'Spec review round', hint: 'Use this protocol, not the single consensus review.' },
  dispatch: { section: 'Dispatch', hint: 'Start all reviewers in parallel, then record every result.' },
  respond: { section: 'Author responses', hint: 'Fix or dispute each open finding, then open the next round.' },
  choice: { section: 'Unavailable reviewer', hint: 'Do not retry. Ask the human for a choice.' },
  approval: { section: 'Approval question', hint: 'Show each verdict and suggestion, then ask.' },
  decision: { section: 'Human decision', hint: 'Show each open finding with both opinions, then ask.' },
  tasks: { section: 'Acceptance regression map', hint: 'Show every e2e case and each reason.' },
  command: { section: 'Regression command', hint: 'Check a command first, then ask the human.' },
  regression: { section: 'Regression gate', hint: 'Run it when every task is complete.' },
  'code-round': { section: 'Code review gate', hint: 'Open a round of the type code.' },
  'code-decision': { section: 'Code review decision', hint: 'The human decides and confirms the change.' },
  fix: { section: 'Fix evidence', hint: 'Prove each fix before you respond with fixed.' },
  advice: { section: 'Third-model advice', hint: 'It advises one time. The human decides.' },
  'follow-ups': { section: 'Follow-up list', hint: 'Show each one. The human accepts or directs it.' },
  finish: { section: 'Completion', hint: 'Settle each gate that status names, then finish.' },
  implement: { section: 'Implementation', hint: 'Continue with the task that status names.' },
} as const satisfies Record<string, GuideEntry>;

export type GuideKey = keyof typeof CATALOG;
export const GUIDE_KEYS = Object.keys(CATALOG) as GuideKey[];
export const guideSection = (key: GuideKey): string => CATALOG[key].section;

/** The text of one guide, at most 200 bytes. */
export function guide(key: GuideKey): string {
  const { section, hint } = CATALOG[key];
  return `Read "${section}" in ../${GUIDE_REFERENCE}. ${hint}`;
}

const SPEC_GUIDES: Record<CycleState, GuideKey> = {
  'not-started': 'round', 'in-review': 'respond', 'awaiting-choice': 'choice', consensus: 'approval', escalated: 'decision', 'human-decided': 'approval',
};
const CODE_GUIDES: Record<CycleState, GuideKey> = {
  'not-started': 'code-round', 'in-review': 'fix', 'awaiting-choice': 'choice', consensus: 'finish', escalated: 'code-decision', 'human-decided': 'code-decision',
};

/** The guide for the next step of a review cycle. */
export function cycleGuide(type: ReviewType, state: CycleState, roundOpen: boolean): string {
  if (roundOpen) return guide('dispatch');
  return guide((type === 'code' ? CODE_GUIDES : SPEC_GUIDES)[state]);
}
