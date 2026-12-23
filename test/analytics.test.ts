import { beforeEach, expect, test } from 'vitest';
import { guestResults, mostMissed } from '../src/analytics.ts';
import { buildApp } from '../src/app.ts';
import { getAttempt, startAttempt, submitAttempt } from '../src/attempts.ts';
import type { Deps } from '../src/domain.ts';
import { saveBuilding } from '../src/banks/store.ts';
import { BUILDING, seedBank, testDeps } from './helpers.ts';

let deps: Deps;
let clock = 0;
beforeEach(() => {
  clock = Date.UTC(2026, 0, 1);
  deps = { ...testDeps(), now: () => new Date((clock += 1000)) };
});

/** Starts the guest's next attempt and submits it, missing the questions `isMissed` picks. */
function take(guestRef: string, isMissed: (id: string, position: number) => boolean) {
  const { attemptId } = startAttempt(deps, { buildingId: BUILDING, guestRef });
  const { questions } = getAttempt(deps.db, attemptId);
  submitAttempt(
    deps,
    attemptId,
    questions.map(({ questionId, position }) => ({
      questionId,
      selected: [isMissed(questionId, position) ? 'b' : 'a'],
    })),
  );
  return { attemptId, ids: questions.map((q) => q.questionId) };
}
const report = () => mostMissed(deps.db, BUILDING);
const row = (id: string) => report().questions.find((q) => q.questionId === id);

test('first-attempt miss rate, sorted by rate', () => {
  const [q1, q2] = seedBank(deps, 6).questions.map((q) => q.id);
  take('A', (id) => id === q1);
  take('B', (id) => id === q1 || id === q2);
  expect(report()).toMatchObject({ bankVersion: 1 });
  expect(report().questions).toHaveLength(6);
  expect(report().questions.slice(0, 2)).toMatchObject([
    { questionId: q1, section: 'Section 1', rule: ['Rule 1.'], firstAttempt: { asked: 2, missed: 2, rate: 1 } },
    { questionId: q2, firstAttempt: { asked: 2, missed: 1, rate: 0.5 } },
  ]);
  expect(row(q1!)!.retake).toEqual({ askedAgain: 0, missedAgain: 0, rate: null });
});

test('equal rates are sorted by times asked', () => {
  seedBank(deps, 14);
  for (const guest of ['A', 'B', 'C', 'D']) take(guest, () => true);
  const asked = report().questions.map((q) => q.firstAttempt.asked);
  expect(asked).toEqual([...asked].sort((a, b) => b - a));
});

test('retakes are counted separately from first attempts', () => {
  seedBank(deps, 14);
  const first = take('A', () => true);
  const firstFigures = () =>
    new Map(report().questions.map((q) => [q.questionId, q.firstAttempt]));
  const before = firstFigures();
  const target = first.ids[0]!;
  take('A', (id) => id === target || id === first.ids[5]);
  expect(firstFigures()).toEqual(before);
  expect(row(target)!.retake).toEqual({ askedAgain: 1, missedAgain: 1, rate: 1 });
  expect(row(first.ids[1]!)!.retake).toEqual({ askedAgain: 1, missedAgain: 0, rate: 0 });
});

test('still-missed rate combines guests', () => {
  const target = seedBank(deps, 6).questions[0]!.id;
  take('A', () => true);
  take('B', () => true);
  take('A', () => true);
  take('B', (id) => id !== target);
  expect(row(target)!.retake).toEqual({ askedAgain: 2, missedAgain: 1, rate: 0.5 });
});

test('questions first seen in a retake count in neither figure', () => {
  seedBank(deps, 14);
  const first = take('A', (_id, position) => position <= 3);
  const second = take('A', () => true);
  const unseenBefore = second.ids.filter((id) => !first.ids.includes(id));
  expect(unseenBefore).toHaveLength(3);
  for (const id of unseenBefore) expect(row(id)).toBeUndefined();
  expect(report().questions).toHaveLength(6);
});

test('a question missed again in retakes is listed even if no first attempt asked it', () => {
  seedBank(deps, 14);
  const first = take('A', (_id, position) => position <= 3);
  const second = take('A', () => true);
  take('A', () => true);
  const id = second.ids.find((other) => !first.ids.includes(other))!;
  expect(row(id)).toMatchObject({
    firstAttempt: { asked: 0, missed: 0, rate: null },
    retake: { askedAgain: 1, missedAgain: 1, rate: 1 },
  });
  expect(report().questions.at(-1)!.firstAttempt.rate).toBeNull();
});

test('active attempts and older banks are ignored', () => {
  seedBank(deps, 6, 'h1');
  take('A', () => true);
  seedBank(deps, 6, 'h2');
  startAttempt(deps, { buildingId: BUILDING, guestRef: 'B' });
  expect(report()).toEqual({ bankVersion: 2, questions: [] });
});

test('guest results are newest first, with missed questions only once submitted', () => {
  const [q1] = seedBank(deps, 6).questions;
  const done = take('A', (id) => id === q1!.id);
  startAttempt(deps, { buildingId: BUILDING, guestRef: 'B' });
  expect(guestResults(deps.db, BUILDING)).toEqual({
    attempts: [
      {
        attemptId: expect.any(String),
        guestRef: 'B',
        number: 1,
        bankVersion: 1,
        status: 'active',
        finalScore: null,
        passed: null,
        submittedAt: null,
        missed: [],
      },
      {
        attemptId: done.attemptId,
        guestRef: 'A',
        number: 1,
        bankVersion: 1,
        status: 'submitted',
        finalScore: 3.48,
        passed: true,
        submittedAt: expect.stringMatching(/^2026-01-01T/),
        missed: [{ questionId: q1!.id, text: 'Question 1?', section: 'Section 1' }],
      },
    ],
  });
});

test('both reports are staff routes', async () => {
  const app = buildApp({ ...deps, staffKey: 'k' });
  const get = async (building: string, name: string, key?: string) => {
    const headers = key ? { 'x-staff-key': key } : {};
    const response = await app.inject({ url: `/v1/buildings/${building}/${name}`, headers });
    return [response.statusCode, response.json().error?.code];
  };
  saveBuilding(deps.db, { id: 'empty', name: 'Empty', rulesUrl: 'http://x.test' });
  for (const name of ['attempts', 'most-missed']) {
    expect(await get('empty', name)).toEqual([401, 'UNAUTHORIZED']);
    expect(await get('nope', name, 'k')).toEqual([404, 'BUILDING_NOT_FOUND']);
  }
  expect(await get('empty', 'attempts', 'k')).toEqual([200, undefined]);
  expect(await get('empty', 'most-missed', 'k')).toEqual([409, 'BANK_NOT_READY']);
  seedBank(deps);
  expect(await get(BUILDING, 'most-missed', 'k')).toEqual([200, undefined]);
  await app.close();
});
