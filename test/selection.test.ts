import { expect, test } from 'vitest';
import type { BankQuestion } from '../src/domain.ts';
import {
  chooseQuestions,
  guaranteedAttempts,
  type History,
  spreadAcrossSections,
} from '../src/selection.ts';
import { makeBank } from './helpers.ts';

const ids = (questions: BankQuestion[]) => questions.map((q) => q.id);

test('first attempt: 6 questions covering every section, in document order', () => {
  const chosen = chooseQuestions(makeBank(14, 4), new Map(), Math.random);
  expect(chosen).toHaveLength(6);
  expect(new Set(chosen.map((q) => q.section)).size).toBe(4);
  const order = chosen.map((q) => q.passages[0]!.number);
  expect(order).toEqual([...order].sort((a, b) => a - b));
});

test('retake: every missed question, no mastered one, rest unseen', () => {
  const history: History = new Map([
    ['q1', 'missed'],
    ['q2', 'mastered'],
    ['q3', 'missed'],
    ['q4', 'mastered'],
  ]);
  const chosen = ids(chooseQuestions(makeBank(14), history, Math.random));
  expect(chosen).toHaveLength(6);
  expect(chosen).toEqual(expect.arrayContaining(['q1', 'q3']));
  expect(chosen).not.toContain('q2');
  expect(chosen).not.toContain('q4');
});

test('retake uses 5 questions when only 5 are eligible', () => {
  const history: History = new Map(['q1', 'q2', 'q3', 'q4'].map((id) => [id, 'mastered']));
  expect(chooseQuestions(makeBank(9), history, Math.random)).toHaveLength(5);
});

test.each([
  [6, 1],
  [8, 1],
  [9, 2],
  [12, 2],
  [13, 3],
  [16, 3],
])('a bank of %i guarantees %i attempts', (size, attempts) => {
  expect(guaranteedAttempts(size)).toBe(attempts);
});

test('spread takes one per section before repeating a section', () => {
  const items = ['A', 'A', 'A', 'B', 'C'].map((section, i) => ({ section, i }));
  expect(spreadAcrossSections(items, 4).map((x) => x.i)).toEqual([0, 3, 4, 1]);
});

test('a first attempt always includes a multiple-answer question if the bank has one', () => {
  const bank = makeBank(14);
  bank[7]!.type = 'multiple';
  for (let i = 0; i < 30; i++) {
    const chosen = chooseQuestions(bank, new Map(), Math.random);
    expect(ids(chosen)).toContain('q8');
    expect(new Set(chosen.map((q) => q.section)).size).toBe(4);
  }
});
