import { correctText, type NewQuestion, type OptionId, type Passage } from '../domain.ts';
import { shuffle } from '../selection.ts';
import { extractValues, type RuleValue } from './values.ts';

const OPTION_IDS: OptionId[] = ['a', 'b', 'c', 'd'];
const UNCLEAR_SUBJECT = /\b(it|they|this|that|these|those|he|she)\b/i;

/**
 * Fill-in-the-blank questions about prices and times, built without an LLM.
 * Wrong options are other values of the same type from the same rules, so nothing is invented.
 */
export function fallbackQuestions(passages: Passage[]): NewQuestion[] {
  const allValues = new Map(
    passages.flatMap((p) => extractValues(p.text)).map((value) => [value.key, value]),
  );
  const questions = passages.flatMap((passage) => {
    const values = extractValues(passage.text);
    return values.flatMap((value) => {
      if (UNCLEAR_SUBJECT.test(passage.text.slice(0, value.start))) return [];
      const wrong = closestValues(value, values, [...allValues.values()]);
      return wrong.length < 3 ? [] : [toQuestion(passage, values, value, wrong)];
    });
  });
  return dropAmbiguous(questions);
}

/**
 * Turns pairs of facts into multiple-answer questions: a true and a false version of each rule.
 * The facts are used up, so mastering one never leads to being asked it again.
 */
export function combineFacts(
  questions: NewQuestion[],
  pairs: number,
  random: () => number,
): NewQuestion[] {
  // Only sentences with one value: the others would reveal a value that is hidden elsewhere.
  const facts = questions
    .filter((question) => extractValues(question.passages[0]!.text).length === 1)
    .sort((a, b) => a.passages[0]!.text.length - b.passages[0]!.text.length);
  const usable = facts.slice(0, 2 * Math.min(pairs, Math.floor(facts.length / 2)));
  const combined = usable.flatMap((first, i) =>
    i % 2 === 0 ? [toMultiple([first, usable[i + 1]!], random)] : [],
  );
  return [...combined, ...questions.filter((question) => !usable.includes(question))];
}

function toMultiple(facts: NewQuestion[], random: () => number): NewQuestion {
  const statements = shuffle(facts.flatMap(trueAndFalse), random);
  const passages = facts.map((fact) => fact.passages[0]!).sort((a, b) => a.number - b.number);
  const sections = [...new Set(passages.map((passage) => `"${passage.section}"`))];
  return {
    text: `${sections.join(' and ')}: which of these match the house rules as written?`,
    type: 'multiple',
    options: statements.map(({ text }, i) => ({ id: OPTION_IDS[i]!, text })),
    correct: OPTION_IDS.filter((_, i) => statements[i]!.isTrue),
    passages,
    section: passages[0]!.section,
    source: 'fallback',
  };
}

/** The false version uses the option next to the right one, so its value also comes from the rules. */
function trueAndFalse(fact: NewQuestion): { text: string; isTrue: boolean }[] {
  const { text, section } = fact.passages[0]!;
  const right = fact.options.findIndex((option) => option.id === fact.correct[0]);
  const wrong = (fact.options[right + 1] ?? fact.options[right - 1])!.text;
  const [value] = extractValues(text);
  const changed = text.slice(0, value!.start) + wrong + text.slice(value!.start + value!.raw.length);
  return [
    { text: `${section}: ${text}`, isTrue: true },
    { text: `${section}: ${changed}`, isTrue: false },
  ];
}

/** Repeated sentences, such as "The fee is $30" and "The fee is $50", can't be told apart. */
function dropAmbiguous(questions: NewQuestion[]): NewQuestion[] {
  return [...Map.groupBy(questions, (question) => question.text).values()].flatMap((same) =>
    new Set(same.map(correctText)).size === 1 ? same.slice(0, 1) : [],
  );
}

function closestValues(answer: RuleValue, inSentence: RuleValue[], all: RuleValue[]): RuleValue[] {
  const visible = new Set(inSentence.map((value) => value.key));
  const distance = (value: RuleValue) => Math.abs(value.sort - answer.sort);
  return all
    .filter((value) => value.type === answer.type && !visible.has(value.key))
    .sort((a, b) => distance(a) - distance(b) || a.sort - b.sort)
    .slice(0, 3);
}

function toQuestion(
  passage: Passage,
  values: RuleValue[],
  answer: RuleValue,
  wrong: RuleValue[],
): NewQuestion {
  const sorted = [answer, ...wrong].sort((a, b) => a.sort - b.sort);
  const sentence = hideValues(passage.text, values, answer);
  return {
    text: `Section "${passage.section}": which value completes this rule as written? "${sentence}"`,
    type: 'single',
    options: sorted.map((value, i) => ({ id: OPTION_IDS[i]!, text: value.label })),
    correct: [OPTION_IDS[sorted.indexOf(answer)]!],
    passages: [passage],
    section: passage.section,
    source: 'fallback',
  };
}

/** Blanks the answer and hides other values, so one question can't give away another. */
function hideValues(text: string, values: RuleValue[], answer: RuleValue): string {
  let result = '';
  let position = 0;
  for (const value of values) {
    result += text.slice(position, value.start) + (value === answer ? '____' : '[…]');
    position = value.start + value.raw.length;
  }
  return result + text.slice(position);
}
