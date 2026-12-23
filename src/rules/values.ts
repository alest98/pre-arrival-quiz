export interface RuleValue {
  /** Values of the same type can stand in for each other: `time`, `range`, or `money:` and a currency. */
  type: 'time' | 'range' | `money:${string}`;
  /** Exact text in the sentence. */
  raw: string;
  /** Text shown as an answer option, in one format so that style reveals nothing. */
  label: string;
  start: number;
  /** Amount of money, or minutes from midnight (start of a range). */
  sort: number;
  /** Equal for equal values, however they are written. */
  key: string;
}

// 12-hour times: 4 PM, 4:00pm, 4 p.m. The lookahead avoids words, as in "15 AMPS".
const TIME = String.raw`(?<![\d:.])\d{1,2}(?::\d{2})?\s?(?:[AP]M|[AP]\.\s?M\.)(?![A-Z])`;
const RANGE = String.raw`${TIME}\s*(?:to|-|–|—)\s*${TIME}|(?<=between\s)${TIME}\s+and\s+${TIME}`;
const NUMBER = String.raw`\d+(?:,\d{3})*(?:\.\d+)?`;
// Amounts like "40,50" are skipped rather than misread.
const AMOUNT = String.raw`(?<![\d.,])${NUMBER}(?!\d|[.,]\d)`;
const VALUE = new RegExp(
  String.raw`(?<range>${RANGE})|(?<time>${TIME})|(?<money>[$€£]\s?${AMOUNT}|${AMOUNT}\s?[€£])`,
  'gi',
);
const ANY_TIME = new RegExp(String.raw`${TIME}|\b\d{1,2}:\d{2}\b`, 'gi');
const NUMBER_WORDS = [
  'one', 'two', 'three', 'four', 'five', 'six',
  'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
];

/** Prices ($, €, £) and 12-hour times. 24-hour times are not read: "8:00" alone is ambiguous. */
export function extractValues(text: string): RuleValue[] {
  return [...text.matchAll(VALUE)].map((match) => {
    const raw = match[0];
    const start = match.index;
    if (match.groups!.money) {
      const currency = /[$€£]/.exec(raw)![0];
      const digits = raw.replace(/[$€£\s]/g, '');
      const amount = toNumber(digits);
      const type = `money:${currency}` as const;
      return { type, raw, label: currency + digits, start, sort: amount, key: `${type}${amount}` };
    }
    const minutes = raw.match(new RegExp(TIME, 'gi'))!.map(toMinutes);
    const type = match.groups!.range ? 'range' : 'time';
    const label = minutes.map(formatTime).join(' – ');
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

function formatTime(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = String(minutes % 60).padStart(2, '0');
  return `${hours % 12 || 12}:${rest} ${hours < 12 ? 'AM' : 'PM'}`;
}
