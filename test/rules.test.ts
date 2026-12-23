import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { combineFacts, fallbackQuestions } from '../src/rules/fallback.ts';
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

const fallbackFor = (markdown: string) => fallbackQuestions(splitPassages(markdown));

test('identical sentences with different answers are never asked', () => {
  const questions = fallbackFor(`## Pets
Dogs are welcome. The fee is $30 per stay. Cats are welcome. The fee is $50 per stay.
## Fees
A lost key costs $60. Late check-out costs $80.`);
  expect(questions.map((q) => q.section)).toEqual(['Fees', 'Fees']);
});

test('a repeated rule is asked once', () => {
  const rule = 'A lost key costs $60.';
  const questions = fallbackFor(`${rule} ${rule} Parking costs $10. Towels cost $20. Pets cost $30.`);
  expect(questions.filter((q) => q.text.includes('lost key'))).toHaveLength(1);
});

test('times are read in common 12-hour formats and shown in one format', () => {
  const [question] = fallbackFor(
    'Check-in opens at 4:00 pm. Check-out is at 11 a.m. today. The pool closes at 9:00 p.m. The gym closes at 10PM.',
  );
  expect(question!.options.map((o) => o.text)).toEqual([
    '11:00 AM',
    '4:00 PM',
    '9:00 PM',
    '10:00 PM',
  ]);
  expect(question!.correct).toEqual(['b']);
});

test('ranges may use a dash, and "and" only makes a range after "between"', () => {
  const labels = (text: string) => extractValues(text).map((v) => v.label);
  expect(labels('Open 9 AM - 5 PM.')).toEqual(['9:00 AM – 5:00 PM']);
  expect(labels('Open 9 AM–5 PM.')).toEqual(['9:00 AM – 5:00 PM']);
  expect(labels('Open between 9 AM and 5 PM.')).toEqual(['9:00 AM – 5:00 PM']);
  expect(labels('Cleaned at 9 AM and 5 PM.')).toEqual(['9:00 AM', '5:00 PM']);
});

test('words that merely start like a time are not times', () => {
  expect(extractValues('Do not exceed 15 AMPS.')).toEqual([]);
  expect(numbersIn('4 amplified speakers', 'option')).toEqual(new Set(['n:4']));
});

test('euros and pounds work, and wrong options share the currency', () => {
  const questions = fallbackFor(
    'Parking costs €10. Pets cost 20 €. Keys cost €30. Smoking costs €40. A towel costs £5.',
  );
  expect(questions).toHaveLength(4);
  for (const q of questions) {
    expect(q.options.map((o) => o.text)).toEqual(['€10', '€20', '€30', '€40']);
  }
  expect(extractValues('It costs €40,50.')).toEqual([]);
});

test('two facts become one question with a true and a false version of each', () => {
  const combined = combineFacts(questionsOf('harbor-lofts'), 1, Math.random);
  expect(combined).toHaveLength(13);
  const question = combined.find((q) => q.type === 'multiple')!;
  expect(question.source).toBe('fallback');
  expect(question.passages.map((p) => p.text)).toEqual([
    'Check-in opens at 4:00 PM.',
    'Check-out is at 11:00 AM.',
  ]);
  expect(question.options.map((o) => o.id)).toEqual(['a', 'b', 'c', 'd']);
  const textOf = (ids: string[]) => question.options.filter((o) => ids.includes(o.id)).map((o) => o.text);
  expect(textOf(question.correct).sort()).toEqual([
    'Check-in and check-out: Check-in opens at 4:00 PM.',
    'Check-in and check-out: Check-out is at 11:00 AM.',
  ]);
  expect(question.options.map((o) => o.text)).toContain(
    'Check-in and check-out: Check-in opens at 8:00 PM.',
  );
});

test('facts from sentences with a hidden value are not combined', () => {
  const combined = combineFacts(questionsOf('harbor-lofts'), 5, Math.random);
  const passages = combined.filter((q) => q.type === 'multiple').flatMap((q) => q.passages);
  expect(passages).toHaveLength(10);
  expect(passages.some((p) => p.text.includes('Late check-out'))).toBe(false);
});
