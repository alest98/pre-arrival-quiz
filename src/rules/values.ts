export interface RuleValue {
  type: 'money' | 'time' | 'range';
  /** Exact text in the sentence. */
  raw: string;
  /** Text shown as an answer option. */
  label: string;
  start: number;
  /** Dollars, or minutes from midnight (start of a range). */
  sort: number;
  /** Equal for equal values, however they are written. */
  key: string;
}

const TIME = String.raw`\d{1,2}(?::\d{2})?\s?[AP]M`;
const NUMBER = String.raw`\d+(?:,\d{3})*(?:\.\d+)?`;
const VALUE = new RegExp(
  String.raw`(?<range>${TIME}\s(?:to|and)\s${TIME})|(?<time>${TIME})|(?<money>[$]${NUMBER})`,
  'g',
);
const ANY_TIME = /(\d{1,2})(?::(\d{2}))?\s?([AP])M|\b(\d{1,2}):(\d{2})\b/gi;
const NUMBER_WORDS = [
  'one', 'two', 'three', 'four', 'five', 'six',
  'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
];

export function extractValues(text: string): RuleValue[] {
  return [...text.matchAll(VALUE)].map((match) => {
    const raw = match[0];
    const start = match.index;
    if (match.groups!.money) {
      const amount = toNumber(raw.slice(1));
      return { type: 'money', raw, label: raw, start, sort: amount, key: `money:${amount}` };
    }
    const times = raw.match(new RegExp(TIME, 'g'))!;
    const minutes = times.map(toMinutes);
    const type = match.groups!.range ? 'range' : 'time';
    const label = times.join(' – ');
    return { type, raw, label, start, sort: minutes[0]!, key: `${type}:${minutes.join('-')}` };
  });
}

/**
 * Times and numbers in a text, normalized for comparison. "one" is often a pronoun
 * ("no one may enter"), so it only counts in the evidence.
 */
export function numbersIn(text: string, side: 'evidence' | 'option'): Set<string> {
  const found = new Set<string>();
  const rest = text.replace(ANY_TIME, (time) => {
    found.add(`t:${toMinutes(time)}`);
    return ' ';
  });
  for (const [number] of rest.matchAll(new RegExp(NUMBER, 'g'))) {
    found.add(`n:${toNumber(number)}`);
  }
  for (const [word] of rest.toLowerCase().matchAll(/[a-z]+/g)) {
    const value = NUMBER_WORDS.indexOf(word) + 1;
    if (value > 1 || (value === 1 && side === 'evidence')) found.add(`n:${value}`);
  }
  return found;
}

function toNumber(text: string): number {
  return Number(text.replaceAll(',', ''));
}

function toMinutes(time: string): number {
  const [, hours, minutes = '0', half] = /(\d{1,2})(?::(\d{2}))?\s?([AP])?/i.exec(time)!;
  if (!half) return Number(hours) * 60 + Number(minutes);
  const afternoon = half.toUpperCase() === 'P' ? 12 : 0;
  return ((Number(hours) % 12) + afternoon) * 60 + Number(minutes);
}
