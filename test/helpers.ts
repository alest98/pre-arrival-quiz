import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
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


export interface RulesServer {
  url(name: string): string;
  set(name: string, body: string, status?: number): void;
  close(): Promise<void>;
}

/** Serves the two provided rule files on localhost; `set` overrides a response. */
export async function serveRules(): Promise<RulesServer> {
  const responses = new Map<string, { status: number; body: string }>();
  for (const name of ['harbor-lofts', 'pine-court']) {
    const body = readFileSync(`docs/house-rules-${name}.md`, 'utf8');
    responses.set(`/${name}`, { status: 200, body });
  }
  const server = createServer((request, reply) => {
    const { status, body } = responses.get(request.url!) ?? { status: 404, body: '' };
    reply.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: (name) => `http://127.0.0.1:${port}/${name}`,
    set: (name, body, status = 200) => void responses.set(`/${name}`, { status, body }),
    close: () => new Promise((resolve) => void server.close(() => resolve())),
  };
}
