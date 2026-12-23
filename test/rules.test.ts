import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { fallbackQuestions } from '../src/rules/fallback.ts';
import { splitPassages } from '../src/rules/passages.ts';
import { extractValues, numbersIn } from '../src/rules/values.ts';

const BUILDINGS = ['harbor-lofts', 'pine-court'];
const passagesOf = (name: string) =>
  splitPassages(readFileSync(`docs/house-rules-${name}.md`, 'utf8'));
const questionsOf = (name: string) => fallbackQuestions(passagesOf(name));

test.each([
  ['harbor-lofts', 39, 10, 14],
  ['pine-court', 43, 12, 12],
])('%s: %i passages, %i sections, %i fallback questions', (name, passages, sections, questions) => {
  expect(passagesOf(name)).toHaveLength(passages);
  expect(new Set(passagesOf(name).map((p) => p.section)).size).toBe(sections);
  expect(questionsOf(name)).toHaveLength(questions);
});

test('decimals stay whole, wrapped lines join and emphasis is removed', () => {
  expect(splitPassages('## Parking\r\n- Vehicles taller than **2.0 m**\r\n  do not fit.')).toEqual([
    { number: 1, section: 'Parking', text: 'Vehicles taller than 2.0 m do not fit.' },
  ]);
});

test('text before any heading gets a general section', () => {
  expect(splitPassages('Be nice. Be kind.')).toEqual([
    { number: 1, section: 'General', text: 'Be nice.' },
    { number: 2, section: 'General', text: 'Be kind.' },
  ]);
});

test('the deposit question uses only prices from the rules', () => {
  const q = questionsOf('harbor-lofts').find((x) => x.text.includes('security deposit'))!;
  expect(q.options.map((o) => o.text)).toEqual(['$25', '$40', '$250', '$300']);
  expect(q).toMatchObject({ correct: ['c'], type: 'single', source: 'fallback' });
  expect(q.section).toBe('Deposits and damages');
  expect(q.text).toContain('A ____ security deposit');
});

test('another value in the same sentence is hidden', () => {
  const late = questionsOf('harbor-lofts').filter((q) => q.text.includes('Late check-out'));
  expect(late).toHaveLength(2);
  for (const q of late) {
    expect(q.text).not.toMatch(/\$40|8:00 PM/);
    expect(q.text).toContain('[…]');
  }
});

test('ranges share one format, so wording does not reveal the answer', () => {
  const q = questionsOf('harbor-lofts').find((x) => x.text.includes('Visitors'))!;
  expect(q.options.map((o) => o.text)).toContain('9:00 AM – 10:00 PM');
  for (const option of q.options) expect(option.text).toMatch(/ – /);
});

test('a sentence with an unclear subject is skipped', () => {
  expect(questionsOf('pine-court').some((q) => q.text.includes('On Friday'))).toBe(false);
});

test('too few values give no questions', () => {
  const passages = splitPassages('The fee is $10. The fine is $20. Keys cost $30.');
  expect(fallbackQuestions(passages)).toEqual([]);
});

test.each(BUILDINGS)('%s: every option is distinct and comes from the rules', (name) => {
  const inRules = new Set(
    passagesOf(name).flatMap((p) => extractValues(p.text).map((v) => v.label)),
  );
  for (const q of questionsOf(name)) {
    expect(new Set(q.options.map((o) => o.text)).size).toBe(4);
    expect(q.correct).toHaveLength(1);
    for (const option of q.options) expect(inRules).toContain(option.text);
  }
});

test('numbers match across formats', () => {
  expect(numbersIn('4 PM', 'option')).toEqual(numbersIn('4:00 PM', 'evidence'));
  expect(numbersIn('16:00', 'option')).toEqual(new Set(['t:960']));
  expect(numbersIn('12:30 AM', 'option')).toEqual(new Set(['t:30']));
  expect(numbersIn('two hours', 'option')).toEqual(numbersIn('2 hours', 'evidence'));
  expect(numbersIn('$40.00', 'option')).toEqual(numbersIn('$40', 'evidence'));
  expect(numbersIn('No one may enter', 'option').size).toBe(0);
  expect(numbersIn('one free space', 'evidence')).toEqual(new Set(['n:1']));
});

test('amounts with thousands separators and cents are read whole', () => {
  const values = extractValues('Fines are $1,000 or $1,250.50, plus $12.5.');
  expect(values.map((v) => [v.label, v.sort])).toEqual([
    ['$1,000', 1000],
    ['$1,250.50', 1250.5],
    ['$12.5', 12.5],
  ]);
  expect(numbersIn('$1000', 'option')).toEqual(numbersIn('$1,000', 'evidence'));
});
