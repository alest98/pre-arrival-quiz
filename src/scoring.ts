import type { NewQuestion, OptionId } from './domain.ts';

export const MAX_SCORE = 4;
export const PASS_SCORE = 2.8; // 70% of MAX_SCORE
const WEIGHT_GROWTH = 1.1;
const TOLERANCE = 1e-9;

/**
 * Single answer: 4 or 0. Multiple answers: the share of correct options picked,
 * minus the share of wrong options picked, so ticking everything scores 0.
 */
export function scoreQuestion(
  question: Pick<NewQuestion, 'options' | 'correct'>,
  selected: OptionId[],
): number {
  const { options, correct } = question;
  const hits = selected.filter((id) => correct.includes(id)).length;
  const misses = selected.length - hits;
  if (correct.length === 1) return hits === 1 && misses === 0 ? MAX_SCORE : 0;
  const share = hits / correct.length - misses / (options.length - correct.length);
  return MAX_SCORE * Math.max(0, share);
}

/** Weight for a question at a position counted from 0: 1, 1.1, 1.21, ... */
export function weightAt(position: number): number {
  return WEIGHT_GROWTH ** position;
}

export function finalScore(items: { score: number; weight: number }[]): number {
  const totalWeight = items.reduce((sum, item) => sum + item.weight, 0);
  return items.reduce((sum, item) => sum + item.score * item.weight, 0) / totalWeight;
}

export function isPassed(score: number): boolean {
  return score >= PASS_SCORE - TOLERANCE;
}

/** For display only: stored scores keep full precision. */
export function roundTo(value: number, decimals: number): number {
  return Number(value.toFixed(decimals));
}
