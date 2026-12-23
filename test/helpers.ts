import type { Answer } from '../src/attempts.ts';
import { type Bank, publishBank, saveBuilding, setRulesHash } from '../src/banks/store.ts';
import { openDatabase } from '../src/db.ts';
import type { BankQuestion, Deps, NewQuestion, OptionId } from '../src/domain.ts';

const OPTION_IDS: OptionId[] = ['a', 'b', 'c', 'd'];

/** Question n is q<n>, cites passage n and has `a` as its only correct option. */
export function makeBank(size: number, sections = 4): BankQuestion[] {
  return Array.from({ length: size }, (_, i) => {
    const section = `Section ${(i % sections) + 1}`;
    return {
      id: `q${i + 1}`,
      text: `Question ${i + 1}?`,
      type: 'single',
      options: OPTION_IDS.map((id) => ({ id, text: `${id}${i + 1}` })),
      correct: ['a'],
      passages: [{ number: i + 1, section, text: `Rule ${i + 1}.` }],
      section,
      source: 'fallback',
    };
  });
}

export function testDeps(): Deps {
  return { db: openDatabase(':memory:'), random: Math.random, now: () => new Date() };
}

export const BUILDING = 'harbor-lofts';

export function newQuestions(size: number): NewQuestion[] {
  return makeBank(size).map(({ id: _id, ...question }) => question);
}

/** Saves the building and publishes a bank as its current one. */
export function seedBank(deps: Deps, size = 14, hash = 'h1'): Bank {
  saveBuilding(deps.db, { id: BUILDING, name: 'Harbor Lofts', rulesUrl: 'http://rules.test/a.md' });
  setRulesHash(deps.db, BUILDING, hash);
  const input = { buildingId: BUILDING, rulesHash: hash, rulesText: hash, force: false };
  return publishBank(deps, { ...input, questions: newQuestions(size) }).bank;
}

/** Answers the first `wrong` questions incorrectly and the rest correctly. */
export function answer(view: { questions: { questionId: string }[] }, wrong: number): Answer[] {
  return view.questions.map(({ questionId }, i) => ({
    questionId,
    selected: [i < wrong ? 'b' : 'a'],
  }));
}

