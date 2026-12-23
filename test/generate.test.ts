import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import type { NewQuestion } from '../src/domain.ts';
import { type LlmClient, LlmError } from '../src/llm/client.ts';
import { createGenerator } from '../src/llm/generate.ts';
import { splitPassages } from '../src/rules/passages.ts';

const rules = readFileSync('docs/house-rules-harbor-lofts.md', 'utf8');
const passages = splitPassages(rules);

// Passage 7: "Late check-out costs $40 per hour and must be requested before 8:00 PM the night before."
const lateFee = {
  text: 'How much does late check-out cost?',
  options: ['$40 per hour', '$18 per hour', '$25 per hour', '$250 per hour'],
  correct: [0],
  passages: [7],
};
// Passages 24 and 26: smoking and pets
const forbidden = {
  text: 'Which of these are not allowed?',
  options: ['Smoking on a balcony', 'A pet cat', 'Using the gym', 'Using the lobby locker'],
  correct: [0, 1],
  passages: [26, 24],
};
const S = 'supported';
const C = 'contradicted';
const verdict = (question: number, change: object = {}) => ({
  question,
  options: [S, C, C, C],
  passagesRelevant: [true],
  duplicateOf: null,
  ...change,
});

function run(...replies: unknown[]) {
  const prompts: { model: string; system: string; user: string }[] = [];
  const client: LlmClient = {
    async json({ schema, ...prompt }) {
      prompts.push(prompt);
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return schema.parse(reply);
    },
  };
  const generate = createGenerator(client, { model: 'gen', verifierModel: 'check' }, Math.random);
  return { prompts, result: generate(passages, rules) };
}
const correctTexts = (q: NewQuestion) =>
  q.options.filter((o) => q.correct.includes(o.id)).map((o) => o.text);

test('keeps verified questions with evidence taken from the rules', async () => {
  const { result, prompts } = run(
    { questions: [lateFee, forbidden] },
    { verdicts: [verdict(0), verdict(1, { options: [S, S, C, C], passagesRelevant: [true, true] })] },
  );
  const { questions, rejected } = await result;
  expect(rejected).toEqual({ schema: 0, evidence: 0, verifier: 0 });
  const [first, second] = questions;
  expect(first).toMatchObject({ type: 'single', source: 'llm', passages: [passages[6]] });
  expect(first!.section).toBe('Check-in and check-out');
  expect(first!.options.map((o) => o.id)).toEqual(['a', 'b', 'c', 'd']);
  expect(correctTexts(first!)).toEqual(['$40 per hour']);
  expect(second!.type).toBe('multiple');
  expect(second!.passages.map((p) => p.number)).toEqual([24, 26]);
  expect(correctTexts(second!).sort()).toEqual(['A pet cat', 'Smoking on a balcony']);
  expect(prompts.map((p) => p.model)).toEqual(['gen', 'check']);
  expect(prompts[0]!.user).toContain('[7] (Check-in and check-out) Late check-out costs $40');
});

test('malformed questions do not discard the rest', async () => {
  const { result } = run(
    {
      questions: [
        { text: 'No options' },
        lateFee,
        { ...lateFee, options: ['$40', ' $40 ', '$25', '$18'] },
        { ...lateFee, correct: [4] },
        { ...lateFee, correct: [0, 1, 2, 3] },
      ],
    },
    { verdicts: [verdict(0)] },
  );
  const { questions, rejected } = await result;
  expect(questions).toHaveLength(1);
  expect(rejected).toEqual({ schema: 4, evidence: 0, verifier: 0 });
});

test('evidence must exist and contain the numbers in the answer', async () => {
  const { result } = run(
    {
      questions: [
        { ...lateFee, passages: [999] },
        { ...lateFee, options: ['$45 per hour', '$18', '$25', '$250'] },
        lateFee,
      ],
    },
    { verdicts: [verdict(0)] },
  );
  const { questions, rejected } = await result;
  expect(questions).toHaveLength(1);
  expect(rejected.evidence).toBe(2);
});

test.each<[string, object[]]>([
  ['answer key contradicted', [verdict(0, { options: [C, C, C, C] })]],
  ['a wrong option is supported', [verdict(0, { options: [S, S, C, C] })]],
  ['a wrong option is not stated', [verdict(0, { options: [S, 'not_stated', C, C] })]],
  ['a passage is irrelevant', [verdict(0, { passagesRelevant: [false] })]],
  ['no verdict', []],
  ['an unreadable verdict', [verdict(0, { options: [S] })]],
])('the verifier drops a question when: %s', async (_name, verdicts) => {
  const { result } = run({ questions: [lateFee] }, { verdicts });
  expect(await result).toEqual({
    questions: [],
    rejected: { schema: 0, evidence: 0, verifier: 1 },
  });
});

const versions = ['Q0?', 'Q1?', 'Q2?'].map((text) => ({ ...lateFee, text }));
const badKey = { options: [C, C, C, C] };
test.each<[string, object[], string[]]>([
  ['of a kept question', [{}, { duplicateOf: 0 }, {}], ['Q0?', 'Q2?']],
  ['of a dropped question', [badKey, { duplicateOf: 0 }, {}], ['Q1?', 'Q2?']],
  ['of another duplicate', [{}, { duplicateOf: 0 }, { duplicateOf: 1 }], ['Q0?']],
  ['named on the earlier question', [{ duplicateOf: 1 }, {}, {}], ['Q0?', 'Q2?']],
])('duplicates: %s', async (_name, changes, kept) => {
  const verdicts = changes.map((change, i) => verdict(i, change));
  const { questions } = await run({ questions: versions }, { verdicts }).result;
  expect(questions.map((q) => q.text)).toEqual(kept);
});

test('the verifier never sees the answer key', async () => {
  const { result, prompts } = run({ questions: [lateFee] }, { verdicts: [verdict(0)] });
  await result;
  expect(prompts[1]!.user).toContain('$250 per hour');
  expect(prompts[1]!.user).not.toMatch(/correct/i);
});

test('a verifier failure rejects the whole run', async () => {
  const { result } = run({ questions: [lateFee] }, new LlmError('down', true));
  await expect(result).rejects.toThrow(LlmError);
});

test('the verifier is not called when nothing survives the code checks', async () => {
  const { result, prompts } = run({ questions: [{}] });
  expect((await result).questions).toEqual([]);
  expect(prompts).toHaveLength(1);
});
