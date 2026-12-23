import { beforeEach, expect, test } from 'vitest';
import {
  type Answer,
  type AttemptView,
  getAttempt,
  retakeAttempt,
  startAttempt,
  submitAttempt,
} from '../src/attempts.ts';
import type { Deps } from '../src/domain.ts';
import { answer, BUILDING, seedBank, testDeps } from './helpers.ts';

let deps: Deps;
beforeEach(() => {
  deps = testDeps();
});

const start = (guestRef = 'BK-1042') => startAttempt(deps, { buildingId: BUILDING, guestRef });
const view = (id: string) => getAttempt(deps.db, id);
const ids = (v: AttemptView) => v.questions.map((q) => q.questionId);
const failure = (status: number, code: string, details?: object) =>
  expect.objectContaining({ status, code, ...(details && { details }) });
const submit = (id: string, wrong: number) => {
  const result = submitAttempt(deps, id, answer(view(id), wrong));
  if (result.status !== 'submitted') throw new Error('not submitted');
  return result;
};

test('reload returns the same questions', () => {
  seedBank(deps);
  const { attemptId, created } = start();
  expect(created).toBe(true);
  expect(view(attemptId)).toMatchObject({ building: 'Harbor Lofts', number: 1, status: 'active' });
  expect(view(attemptId).questions).toHaveLength(6);
  expect(view(attemptId)).toEqual(view(attemptId));
});

test('an active attempt hides answers, evidence and source', () => {
  seedBank(deps);
  const json = JSON.stringify(view(start().attemptId));
  for (const secret of ['"correct"', '"rule"', '"passages"', '"source"']) {
    expect(json).not.toContain(secret);
  }
});

test('starting twice returns one attempt, however the reference is typed', () => {
  seedBank(deps);
  const first = start('BK-1042');
  expect(start(' bk-1042 ')).toEqual({ attemptId: first.attemptId, created: false });
  expect(retakeAttempt(deps, first.attemptId)).toEqual({
    attemptId: first.attemptId,
    created: false,
  });
});

test('the database itself refuses a second active attempt', () => {
  const bank = seedBank(deps);
  start();
  expect(() =>
    deps.db
      .prepare(
        `INSERT INTO attempts (id, bank_id, guest_ref, number, status, created_at)
         VALUES ('x', ?, 'BK-1042', 2, 'active', '2026-01-01')`,
      )
      .run(bank.id),
  ).toThrow(/UNIQUE/);
});

test('a perfect attempt passes with 4 points', () => {
  seedBank(deps);
  const { attemptId } = start();
  const result = submit(attemptId, 0);
  expect(result).toMatchObject({ finalScore: 4, maxScore: 4, percent: 100, passed: true });
  expect(result.questions[0]).toMatchObject({
    score: 4,
    missed: false,
    selected: ['a'],
    correct: ['a'],
    rule: [expect.stringMatching(/^Rule \d+\.$/)],
  });
  expect(view(attemptId)).toEqual(result);
});

test('scores are weighted by position and rounded only for display', () => {
  seedBank(deps);
  // Only the first, lightest question is wrong: 4 * (7.71561 - 1) / 7.71561
  const result = submit(start().attemptId, 1);
  expect(result).toMatchObject({ finalScore: 3.48, percent: 87, passed: true });
});

test('submitting again returns the original result', () => {
  seedBank(deps);
  const { attemptId } = start();
  const original = submit(attemptId, 0);
  expect(submitAttempt(deps, attemptId, answer(original, 6))).toEqual(original);
  expect(submitAttempt(deps, attemptId, [])).toEqual(original);
  expect(deps.db.prepare('SELECT COUNT(*) AS n FROM attempt_answers').get()!.n).toBe(6);
});

test('an empty selection scores 0 and counts as missed', () => {
  seedBank(deps);
  const { attemptId } = start();
  const answers = answer(view(attemptId), 0);
  answers[0]!.selected = [];
  const result = submitAttempt(deps, attemptId, answers);
  expect(result.questions[0]).toMatchObject({ score: 0, missed: true, selected: [] });
});

test.each<[string, (answers: Answer[]) => Answer[]]>([
  ['missing question', (a) => a.slice(1)],
  ['unknown question', (a) => [{ questionId: 'nope', selected: ['a'] }, ...a.slice(1)]],
  ['repeated question', (a) => [a[1]!, ...a.slice(1)]],
  ['unknown option', (a) => [{ ...a[0]!, selected: ['z'] }, ...a.slice(1)]],
  ['repeated option', (a) => [{ ...a[0]!, selected: ['a', 'a'] }, ...a.slice(1)]],
  ['two options on a single-answer question', (a) => [{ ...a[0]!, selected: ['a', 'b'] }, ...a.slice(1)]],
])('invalid answers leave the attempt active: %s', (_name, change) => {
  seedBank(deps);
  const { attemptId } = start();
  const answers = change(answer(view(attemptId), 0));
  expect(() => submitAttempt(deps, attemptId, answers)).toThrow(failure(422, 'INVALID_ANSWERS'));
  expect(view(attemptId).status).toBe('active');
});

test('no new attempt after passing', () => {
  seedBank(deps);
  const { attemptId } = start();
  submit(attemptId, 0);
  expect(() => start()).toThrow(failure(409, 'ALREADY_PASSED'));
  expect(() => retakeAttempt(deps, attemptId)).toThrow(failure(409, 'ALREADY_PASSED'));
});

test('a retake repeats missed questions, never mastered ones, and keeps the first attempt', () => {
  seedBank(deps);
  const first = start();
  const result = submit(first.attemptId, 3);
  expect(result.passed).toBe(false);

  const second = retakeAttempt(deps, first.attemptId);
  expect(second.created).toBe(true);
  const retake = view(second.attemptId);
  expect(retake).toMatchObject({ number: 2, status: 'active' });
  expect(retake.questions).toHaveLength(6);
  expect(ids(retake)).toEqual(expect.arrayContaining(ids(result).slice(0, 3)));
  for (const mastered of ids(result).slice(3)) expect(ids(retake)).not.toContain(mastered);
  expect(view(first.attemptId)).toEqual(result);
});

test('three attempts at most', () => {
  seedBank(deps);
  for (let i = 0; i < 3; i++) expect(submit(start().attemptId, 6).passed).toBe(false);
  expect(() => start()).toThrow(failure(409, 'ATTEMPT_LIMIT_REACHED'));
});

test('explains when too few new questions remain', () => {
  seedBank(deps, 6);
  const { attemptId } = start();
  const answers = answer(view(attemptId), 0);
  answers[4]!.selected = ['b'];
  answers[5]!.selected = ['b'];
  submitAttempt(deps, attemptId, answers);
  expect(() => retakeAttempt(deps, attemptId)).toThrow(
    failure(409, 'NO_NEW_QUESTIONS', { eligible: 2, required: 5 }),
  );
});

test('no bank, no attempt', () => {
  seedBank(deps);
  deps.db.exec('UPDATE buildings SET current_rules_hash = NULL');
  expect(() => start()).toThrow(failure(409, 'BANK_NOT_READY'));
});

test('unknown attempts are a 404', () => {
  expect(() => view('nope')).toThrow(failure(404, 'ATTEMPT_NOT_FOUND'));
  expect(() => retakeAttempt(deps, 'nope')).toThrow(failure(404, 'ATTEMPT_NOT_FOUND'));
});

test('a guest finishes on the same questions when the rules change mid-quiz', () => {
  seedBank(deps, 14, 'h1');
  const { attemptId } = start();
  const before = view(attemptId);
  const newBank = seedBank(deps, 14, 'h2');
  expect(view(attemptId)).toEqual(before);
  expect(ids(submit(attemptId, 6))).toEqual(ids(before));

  const retake = view(retakeAttempt(deps, attemptId).attemptId);
  expect(retake.number).toBe(1);
  const newIds = newBank.questions.map((q) => q.id);
  for (const id of ids(retake)) expect(newIds).toContain(id);
});

test('submitted attempts are frozen in the database', () => {
  seedBank(deps);
  submit(start().attemptId, 0);
  expect(() => deps.db.exec('UPDATE attempts SET final_score = 0')).toThrow(/immutable/);
  expect(() => deps.db.exec('UPDATE attempt_questions SET weight = 0')).toThrow(/immutable/);
  expect(() => deps.db.exec('UPDATE attempt_answers SET score = 0')).toThrow(/immutable/);
  expect(() => deps.db.exec('DELETE FROM attempts')).toThrow(/immutable/);
});
