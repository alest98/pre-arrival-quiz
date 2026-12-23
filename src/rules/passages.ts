import type { Passage } from '../domain.ts';

const HEADING = /^#{1,6}\s+(.*)$/;
const LIST_ITEM = /^(?:[-*+]|\d+\.)\s+(.*)$/;
const SENTENCE_BREAK = /(?<=[.!?])\s+(?=[A-Z0-9"'])/;

/** Splits Markdown rules, written as lists or prose, into numbered sentences. */
export function splitPassages(markdown: string): Passage[] {
  const passages: Passage[] = [];
  let section = 'General';
  let block: string[] = [];

  const closeBlock = () => {
    const text = block.join(' ').replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim();
    block = [];
    if (!text) return;
    for (const sentence of text.split(SENTENCE_BREAK)) {
      passages.push({ number: passages.length + 1, section, text: sentence });
    }
  };

  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    const heading = HEADING.exec(line);
    const item = LIST_ITEM.exec(line);
    if (heading || item || !line) closeBlock();
    if (heading) section = heading[1]!;
    else if (item) block.push(item[1]!);
    else if (line) block.push(line);
  }
  closeBlock();
  return passages;
}
