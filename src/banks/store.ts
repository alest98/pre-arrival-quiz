import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { transaction } from '../db.ts';
import type { BankQuestion, Deps, NewQuestion } from '../domain.ts';
import { AppError } from '../errors.ts';

export interface Building {
  id: string;
  name: string;
  rulesUrl: string;
  /** Hash of the rules last fetched; null until the first build for this URL. */
  currentRulesHash: string | null;
}

export interface Bank {
  id: string;
  buildingId: string;
  version: number;
  rulesHash: string;
  questions: BankQuestion[];
}

export function saveBuilding(
  db: DatabaseSync,
  building: { id: string; name: string; rulesUrl: string },
): Building {
  db.prepare(
    `INSERT INTO buildings (id, name, rules_url) VALUES (?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       name = excluded.name,
       current_rules_hash = CASE WHEN rules_url = excluded.rules_url THEN current_rules_hash END,
       rules_url = excluded.rules_url`,
  ).run(building.id, building.name, building.rulesUrl);
  return getBuilding(db, building.id);
}

export function getBuilding(db: DatabaseSync, id: string): Building {
  const row = db.prepare('SELECT * FROM buildings WHERE id = ?').get(id);
  if (!row) throw new AppError(404, 'BUILDING_NOT_FOUND', `Building "${id}" does not exist.`);
  return {
    id: row.id as string,
    name: row.name as string,
    rulesUrl: row.rules_url as string,
    currentRulesHash: row.current_rules_hash as string | null,
  };
}

export function setRulesHash(db: DatabaseSync, buildingId: string, hash: string): void {
  db.prepare('UPDATE buildings SET current_rules_hash = ? WHERE id = ?').run(hash, buildingId);
}

/** The newest bank made from the building's current rules. */
export function currentBank(db: DatabaseSync, buildingId: string): Bank | undefined {
  const { currentRulesHash } = getBuilding(db, buildingId);
  return currentRulesHash === null ? undefined : latestBank(db, buildingId, currentRulesHash);
}

export function latestBank(
  db: DatabaseSync,
  buildingId: string,
  rulesHash: string,
): Bank | undefined {
  const row = db
    .prepare(
      `SELECT id, version FROM banks WHERE building_id = ? AND rules_hash = ?
       ORDER BY version DESC LIMIT 1`,
    )
    .get(buildingId, rulesHash);
  if (!row) return undefined;
  const questions = db
    .prepare('SELECT * FROM bank_questions WHERE bank_id = ? ORDER BY rowid')
    .all(row.id as string)
    .map(
      (q): BankQuestion => ({
        id: q.id as string,
        text: q.text as string,
        type: q.type as BankQuestion['type'],
        options: JSON.parse(q.options as string),
        correct: JSON.parse(q.correct as string),
        passages: JSON.parse(q.passages as string),
        section: q.section as string,
        source: q.source as BankQuestion['source'],
      }),
    );
  return {
    id: row.id as string,
    buildingId,
    version: row.version as number,
    rulesHash,
    questions,
  };
}

/** Rebuilding a bank in use would let guests bypass the pass and attempt limits. */
export function assertRebuildAllowed(db: DatabaseSync, bankId: string): void {
  if (db.prepare('SELECT 1 FROM attempts WHERE bank_id = ? LIMIT 1').get(bankId)) {
    throw new AppError(
      409,
      'BANK_IN_USE',
      'Guests have already started this bank, so it can only be replaced when the rules change.',
    );
  }
}

export function publishBank(
  deps: Deps,
  input: {
    buildingId: string;
    rulesHash: string;
    rulesText: string;
    questions: NewQuestion[];
    force: boolean;
  },
): { bank: Bank; created: boolean } {
  const { db } = deps;
  return transaction(db, () => {
    const existing = latestBank(db, input.buildingId, input.rulesHash);
    if (existing && !input.force) return { bank: existing, created: false };
    if (existing) assertRebuildAllowed(db, existing.id);

    const bankId = randomUUID();
    db.prepare(
      `INSERT INTO banks (id, building_id, version, rules_hash, rules_text, created_at)
       SELECT ?, ?, COALESCE(MAX(version), 0) + 1, ?, ?, ? FROM banks WHERE building_id = ?`,
    ).run(
      bankId,
      input.buildingId,
      input.rulesHash,
      input.rulesText,
      deps.now().toISOString(),
      input.buildingId,
    );
    const insert = db.prepare(
      `INSERT INTO bank_questions
         (id, bank_id, text, type, options, correct, passages, section, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const q of input.questions) {
      insert.run(
        randomUUID(),
        bankId,
        q.text,
        q.type,
        JSON.stringify(q.options),
        JSON.stringify(q.correct),
        JSON.stringify(q.passages),
        q.section,
        q.source,
      );
    }
    return { bank: latestBank(db, input.buildingId, input.rulesHash)!, created: true };
  });
}
