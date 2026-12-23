import { beforeEach, expect, test } from 'vitest';
import {
  assertRebuildAllowed,
  currentBank,
  getBuilding,
  publishBank,
  saveBuilding,
  setRulesHash,
} from '../src/banks/store.ts';
import { transaction } from '../src/db.ts';
import type { Deps } from '../src/domain.ts';
import { BUILDING, newQuestions, seedBank, testDeps } from './helpers.ts';

let deps: Deps;
beforeEach(() => {
  deps = testDeps();
});

const publish = (force: boolean, rulesHash = 'h1') =>
  publishBank(deps, {
    buildingId: BUILDING,
    rulesHash,
    rulesText: rulesHash,
    questions: newQuestions(14),
    force,
  });

test('publishes and reads back a bank', () => {
  seedBank(deps);
  const bank = currentBank(deps.db, BUILDING)!;
  expect(bank.version).toBe(1);
  expect(bank.questions.map(({ id: _id, ...q }) => q)).toEqual(newQuestions(14));
  for (const q of bank.questions) expect(q.id).toMatch(/^[0-9a-f-]{36}$/);
});

test('the same rules publish once', () => {
  const first = seedBank(deps);
  const again = publish(false);
  expect(again.created).toBe(false);
  expect(again.bank.id).toBe(first.id);
});

test('force makes version 2 when the bank has no attempts', () => {
  seedBank(deps);
  const forced = publish(true);
  expect(forced).toMatchObject({ created: true, bank: { version: 2 } });
  expect(currentBank(deps.db, BUILDING)!.id).toBe(forced.bank.id);
});

test('a bank with attempts cannot be rebuilt', () => {
  const bank = seedBank(deps);
  deps.db
    .prepare(
      `INSERT INTO attempts (id, bank_id, guest_ref, number, status, created_at)
       VALUES ('a1', ?, 'BK-1', 1, 'active', '2026-01-01')`,
    )
    .run(bank.id);
  const inUse = expect.objectContaining({ status: 409, code: 'BANK_IN_USE' });
  expect(() => assertRebuildAllowed(deps.db, bank.id)).toThrow(inUse);
  expect(() => publish(true)).toThrow(inUse);
});

test('the current bank follows the rules hash', () => {
  const first = seedBank(deps, 14, 'h1');
  const second = seedBank(deps, 14, 'h2');
  expect(currentBank(deps.db, BUILDING)!.id).toBe(second.id);
  setRulesHash(deps.db, BUILDING, 'h1');
  expect(currentBank(deps.db, BUILDING)!.id).toBe(first.id);
  setRulesHash(deps.db, BUILDING, 'h3');
  expect(currentBank(deps.db, BUILDING)).toBeUndefined();
});

test('changing the rules URL clears the current bank; saving the same URL does not', () => {
  seedBank(deps);
  const { id, rulesUrl } = getBuilding(deps.db, BUILDING);
  saveBuilding(deps.db, { id, name: 'Renamed', rulesUrl });
  expect(getBuilding(deps.db, BUILDING).name).toBe('Renamed');
  expect(currentBank(deps.db, BUILDING)).toBeDefined();
  saveBuilding(deps.db, { id, name: 'Renamed', rulesUrl: 'http://rules.test/b.md' });
  expect(currentBank(deps.db, BUILDING)).toBeUndefined();
});

test('an unknown building is a 404', () => {
  expect(() => getBuilding(deps.db, 'nope')).toThrow(
    expect.objectContaining({ status: 404, code: 'BUILDING_NOT_FOUND' }),
  );
});

test('a failed transaction leaves nothing behind', () => {
  expect(() =>
    transaction(deps.db, () => {
      saveBuilding(deps.db, { id: 'x', name: 'X', rulesUrl: 'http://x.test' });
      throw new Error('boom');
    }),
  ).toThrow('boom');
  expect(() => getBuilding(deps.db, 'x')).toThrow('x');
});

test.each(['banks', 'bank_questions'])('%s rows are frozen', (table) => {
  seedBank(deps);
  expect(() => deps.db.exec(`UPDATE ${table} SET id = id`)).toThrow(/immutable/);
  expect(() => deps.db.exec(`DELETE FROM ${table}`)).toThrow(/immutable/);
});
