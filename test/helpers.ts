import type { BankQuestion, OptionId } from '../src/domain.ts';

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
