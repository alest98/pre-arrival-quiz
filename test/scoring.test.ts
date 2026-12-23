import { expect, test } from 'vitest';
import type { OptionId } from '../src/domain.ts';
import { finalScore, isPassed, scoreQuestion, weightAt } from '../src/scoring.ts';

const options = (['a', 'b', 'c', 'd'] as const).map((id) => ({ id, text: id }));
const two = { options, correct: ['a', 'b'] as OptionId[] };
const three = { options, correct: ['a', 'b', 'c'] as OptionId[] };
const one = { options, correct: ['a'] as OptionId[] };

test.each([
  ['2 correct: all correct', two, ['a', 'b'], 4],
  ['2 correct: one', two, ['a'], 2],
  ['2 correct: all plus one wrong', two, ['a', 'b', 'c'], 2],
  ['2 correct: one right, one wrong', two, ['a', 'c'], 0],
  ['2 correct: everything', two, ['a', 'b', 'c', 'd'], 0],
  ['2 correct: nothing', two, [], 0],
  ['3 correct: all correct', three, ['a', 'b', 'c'], 4],
  ['3 correct: one', three, ['a'], 4 / 3],
  ['3 correct: two', three, ['a', 'b'], 8 / 3],
  ['3 correct: one right, one wrong', three, ['a', 'd'], 0],
  ['3 correct: everything', three, ['a', 'b', 'c', 'd'], 0],
  ['3 correct: nothing', three, [], 0],
  ['single: right', one, ['a'], 4],
  ['single: wrong', one, ['b'], 0],
  ['single: empty', one, [], 0],
])('%s', (_name, question, selected, expected) => {
  expect(scoreQuestion(question, selected as OptionId[])).toBeCloseTo(expected, 10);
});

const run = (scores: number[]) =>
  finalScore(scores.map((score, i) => ({ score, weight: weightAt(i) })));

test('weights grow 10% per question', () => {
  expect(weightAt(0)).toBe(1);
  expect(weightAt(5)).toBeCloseTo(1.61051, 10);
});

test('final score is a weighted average', () => {
  expect(run([4, 4, 4, 4, 4, 4])).toBeCloseTo(4, 10);
  expect(run([4, 4, 4, 4, 4, 0])).toBeCloseTo(3.165064, 5);
  expect(run([4, 4, 4, 4, 0, 0])).toBeCloseTo(2.406031, 5);
});

test('pass mark is 2.8 with a tolerance for floating point', () => {
  expect(isPassed(2.8)).toBe(true);
  expect(isPassed(2.8 - 1e-12)).toBe(true);
  expect(isPassed(2.7999)).toBe(false);
});
