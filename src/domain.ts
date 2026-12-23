import type { DatabaseSync } from 'node:sqlite';

export type OptionId = 'a' | 'b' | 'c' | 'd';

/** One numbered sentence of the house rules. */
export interface Passage {
  number: number;
  section: string;
  text: string;
}

export interface Option {
  id: OptionId;
  text: string;
}

export interface NewQuestion {
  text: string;
  type: 'single' | 'multiple';
  options: Option[];
  correct: OptionId[];
  /** Evidence for the answer, ascending by number. */
  passages: Passage[];
  /** Section of the first passage. */
  section: string;
  source: 'llm' | 'fallback';
}

export interface BankQuestion extends NewQuestion {
  id: string;
}

export interface Deps {
  db: DatabaseSync;
  random: () => number;
  now: () => Date;
}
