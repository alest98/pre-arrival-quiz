import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { startAttempt } from '../src/attempts.ts';
import { type BuildDeps, buildBank, type LlmGenerator } from '../src/banks/build.ts';
import { currentBank, saveBuilding } from '../src/banks/store.ts';
import type { NewQuestion } from '../src/domain.ts';
import { newQuestions, type RulesServer, serveRules, testDeps } from './helpers.ts';

let rules: RulesServer;
let deps: BuildDeps;
beforeEach(async () => {
  rules = await serveRules();
  deps = { ...testDeps(), log: { info: vi.fn(), warn: vi.fn() } };
  for (const id of ['harbor-lofts', 'pine-court']) {
    saveBuilding(deps.db, { id, name: id, rulesUrl: rules.url(id) });
  }
});
afterEach(() => rules.close());

const build = (buildingId = 'harbor-lofts', force = false) => buildBank(deps, { buildingId, force });
const failure = (status: number, code: string) => expect.objectContaining({ status, code });
const llmQuestions = (count: number): NewQuestion[] =>
  newQuestions(count).map((q) => ({ ...q, source: 'llm' }));
const useLlm = (questions: NewQuestion[]) => {
  const rejected = { schema: 1, evidence: 2, verifier: 3 };
  deps.generate = vi.fn<LlmGenerator>(async () => ({ questions, rejected }));
};

test.each([
  // 14 facts, 2 of them combined; 12 facts, 6 of them combined
  ['harbor-lofts', 13, 3, 1],
  ['pine-court', 9, 2, 3],
])('builds %s without an LLM', async (id, questionCount, guaranteedAttempts, multiple) => {
  expect(await build(id)).toMatchObject({
    created: true,
    version: 1,
    questionCount,
    target: 14,
    guaranteedAttempts,
    sources: { llm: 0, fallback: questionCount },
    rejected: { schema: 0, evidence: 0, verifier: 0 },
  });
  const { questions } = currentBank(deps.db, id)!;
  expect(questions).toHaveLength(questionCount);
  expect(questions.filter((q) => q.type === 'multiple')).toHaveLength(multiple);
  // Staff can tell questions apart by their text, and no fact is asked twice.
  expect(new Set(questions.map((q) => q.text)).size).toBe(questionCount);
  const facts = questions.flatMap((q) =>
    q.type === 'multiple' ? q.passages.map((p) => p.text) : [q.text],
  );
  expect(new Set(facts).size).toBe(facts.length);
  const combined = questions.filter((q) => q.type === 'multiple').flatMap((q) => q.passages);
  const single = questions.filter((q) => q.type === 'single').flatMap((q) => q.passages);
  for (const passage of combined) expect(single).not.toContainEqual(passage);
});

test('unchanged rules reuse the bank without calling the LLM again', async () => {
  useLlm(llmQuestions(14));
  const first = await build();
  const again = await build();
  expect(first).toMatchObject({ created: true, rejected: { schema: 1, evidence: 2, verifier: 3 } });
  expect(again).toMatchObject({ created: false, bankId: first.bankId });
  expect(deps.generate).toHaveBeenCalledTimes(1);
});

test('line endings do not make a new rules version', async () => {
  const first = await build();
  const text = readFileSync('docs/house-rules-harbor-lofts.md', 'utf8');
  rules.set('harbor-lofts', text.replace(/\r?\n/g, '\r\n'));
  expect((await build()).bankId).toBe(first.bankId);
});

test('changed rules make a new version', async () => {
  const first = await build();
  const text = readFileSync('docs/house-rules-harbor-lofts.md', 'utf8');
  rules.set('harbor-lofts', text.replace('$250', '$275'));
  expect(await build()).toMatchObject({ created: true, version: 2 });
  expect(currentBank(deps.db, 'harbor-lofts')!.id).not.toBe(first.bankId);
});

test('tops up LLM questions to 14', async () => {
  useLlm(llmQuestions(10));
  expect(await build()).toMatchObject({ questionCount: 14, sources: { llm: 10, fallback: 4 } });
});

test('keeps at most 16 LLM questions', async () => {
  useLlm(llmQuestions(18));
  expect(await build()).toMatchObject({ questionCount: 16, sources: { llm: 16, fallback: 0 } });
});

test('the top-up skips facts an LLM question already covers', async () => {
  const [question] = llmQuestions(1);
  const deposit = { number: 27, section: 'Deposits and damages', text: 'A $250 security deposit' };
  question!.passages = [deposit];
  question!.options[0]!.text = 'A $250 hold on your card';
  useLlm([question!]);
  await build();
  const bank = currentBank(deps.db, 'harbor-lofts')!;
  expect(bank.questions).toHaveLength(14);
  const fallback = bank.questions.filter((q) => q.source === 'fallback');
  expect(fallback.some((q) => q.passages[0]!.number === 27)).toBe(false);
});

test('an LLM failure falls back', async () => {
  deps.generate = async () => {
    throw new Error('LLM down');
  };
  expect(await build()).toMatchObject({ sources: { llm: 0, fallback: 13 } });
  expect(deps.log.warn).toHaveBeenCalled();
});

test('too few questions publish nothing and say what to do', async () => {
  rules.set('harbor-lofts', '# X\n\nBe nice.');
  await expect(build()).rejects.toThrow(
    expect.objectContaining({
      status: 422,
      code: 'NOT_ENOUGH_QUESTIONS',
      message: expect.stringMatching(/add specific rules/i),
      details: expect.objectContaining({ valid: 0, required: 6 }),
    }),
  );
  expect(deps.db.prepare('SELECT COUNT(*) AS n FROM banks').get()!.n).toBe(0);
});

test('changed rules with a failed build block new attempts', async () => {
  await build();
  rules.set('harbor-lofts', 'Be nice.');
  await expect(build()).rejects.toThrow(failure(422, 'NOT_ENOUGH_QUESTIONS'));
  expect(() => startAttempt(deps, { buildingId: 'harbor-lofts', guestRef: 'BK-1' })).toThrow(
    failure(409, 'BANK_NOT_READY'),
  );
});

test.each([
  ['missing page', 'gone', 404, /404/],
  ['page over 200 KB', 'x'.repeat(200 * 1024 + 1), 200, /200 KB/],
  ['HTML page', '\n<!DOCTYPE html><html></html>', 200, /raw/i],
  ['HTML page over 200 KB', `<!DOCTYPE html>${'x'.repeat(300 * 1024)}`, 200, /raw/i],
])('unreachable rules change nothing: %s', async (_name, body, status, message) => {
  const { bankId } = await build();
  rules.set('harbor-lofts', body, status);
  await expect(build()).rejects.toThrow(
    expect.objectContaining({
      status: 502,
      code: 'RULES_UNREACHABLE',
      message: expect.stringMatching(message),
    }),
  );
  expect(currentBank(deps.db, 'harbor-lofts')!.id).toBe(bankId);
});

test('a refused connection is reported the same way', async () => {
  saveBuilding(deps.db, { id: 'x', name: 'x', rulesUrl: 'http://127.0.0.1:1/rules.md' });
  await expect(build('x')).rejects.toThrow(failure(502, 'RULES_UNREACHABLE'));
});

test('force rebuilds an unused bank', async () => {
  await build();
  expect(await build('harbor-lofts', true)).toMatchObject({ created: true, version: 2 });
});

test('force is refused after an attempt, before calling the LLM', async () => {
  await build();
  startAttempt(deps, { buildingId: 'harbor-lofts', guestRef: 'BK-1' });
  useLlm(llmQuestions(14));
  await expect(build('harbor-lofts', true)).rejects.toThrow(failure(409, 'BANK_IN_USE'));
  expect(deps.generate).not.toHaveBeenCalled();
});

test('two builds at once make one bank', async () => {
  const [a, b] = await Promise.all([build(), build()]);
  expect(a!.bankId).toBe(b!.bankId);
  expect([a!.created, b!.created].sort()).toEqual([false, true]);
});

test.each(['9 AM to 10 PM', '9:00 am - 10:00 pm', '9 AM and 10 PM'])(
  'the top-up recognizes a covered fact written as "%s"',
  async (written) => {
    const [question] = llmQuestions(1);
    question!.passages = [{ number: 13, section: 'Guests and visitors', text: 'Visitors' }];
    question!.options[0]!.text = written;
    useLlm([question!]);
    await build();
    const { questions } = currentBank(deps.db, 'harbor-lofts')!;
    expect(questions.filter((q) => q.passages[0]!.number === 13)).toHaveLength(1);
  },
);

test('a rules URL changed during a build does not bring the old rules back', async () => {
  const building = build();
  saveBuilding(deps.db, { id: 'harbor-lofts', name: 'x', rulesUrl: rules.url('pine-court') });
  await expect(building).rejects.toThrow(failure(409, 'RULES_URL_CHANGED'));
  expect(currentBank(deps.db, 'harbor-lofts')).toBeUndefined();
});

test('the cap of 16 keeps every section', async () => {
  const questions = llmQuestions(18);
  for (const q of questions.slice(0, 17)) q.section = 'Early';
  questions[17]!.section = 'Last';
  useLlm(questions);
  await build();
  const kept = currentBank(deps.db, 'harbor-lofts')!.questions;
  expect(kept).toHaveLength(16);
  expect(kept.map((q) => q.section)).toContain('Last');
});
