import type { BankQuestion } from './domain.ts';

export const ATTEMPT_SIZE = 6;
export const MIN_ATTEMPT_SIZE = 5;
export const MAX_ATTEMPTS = 3;
/** Missing any one question still passes, so a failed attempt masters at most this many. */
const MAX_MASTERED_PER_FAIL = 4;

/** Question ID to the guest's latest result. */
export type History = Map<string, 'mastered' | 'missed'>;

export function eligibleQuestions(bank: BankQuestion[], history: History): BankQuestion[] {
  return bank.filter((q) => history.get(q.id) !== 'mastered');
}

/** Missed questions first, then unseen ones across sections, returned in document order. */
export function chooseQuestions(
  bank: BankQuestion[],
  history: History,
  random: () => number,
): BankQuestion[] {
  const eligible = shuffle(eligibleQuestions(bank, history), random);
  const missed = eligible.filter((q) => history.has(q.id)).slice(0, ATTEMPT_SIZE);
  // The spread always takes its first item, so guests meet a multiple-answer question if there is one.
  const unseen = eligible.filter((q) => !history.has(q.id));
  const multiple = unseen.findIndex((q) => q.type === 'multiple');
  if (multiple > 0) unseen.unshift(...unseen.splice(multiple, 1));
  const chosen = [...missed, ...spreadAcrossSections(unseen, ATTEMPT_SIZE - missed.length)];
  return chosen.sort(byDocumentOrder);
}

/** Takes one item per section in turn, in order of first appearance. */
export function spreadAcrossSections<T extends { section: string }>(
  items: T[],
  count: number,
): T[] {
  const sections = [...Map.groupBy(items, (item) => item.section).values()];
  const rounds = Math.max(0, ...sections.map((section) => section.length));
  const ordered = Array.from({ length: rounds }, (_, round) =>
    sections.flatMap((section) => section.slice(round, round + 1)),
  ).flat();
  return ordered.slice(0, count);
}

export function guaranteedAttempts(bankSize: number): 1 | 2 | 3 {
  if (bankSize >= MIN_ATTEMPT_SIZE + 2 * MAX_MASTERED_PER_FAIL) return 3;
  if (bankSize >= MIN_ATTEMPT_SIZE + MAX_MASTERED_PER_FAIL) return 2;
  return 1;
}

export function shuffle<T>(items: T[], random: () => number): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j]!, result[i]!];
  }
  return result;
}

function byDocumentOrder(a: BankQuestion, b: BankQuestion): number {
  return a.passages[0]!.number - b.passages[0]!.number || a.id.localeCompare(b.id);
}
