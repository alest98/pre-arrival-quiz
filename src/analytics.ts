import type { DatabaseSync } from 'node:sqlite';
import { currentBank, getBuilding } from './banks/store.ts';
import type { Passage } from './domain.ts';
import { AppError } from './errors.ts';
import { roundTo } from './scoring.ts';

/** Every attempt in a building, newest first, for the front desk. */
export function guestResults(db: DatabaseSync, buildingId: string) {
  getBuilding(db, buildingId);
  const missedBy = Map.groupBy(
    db
      .prepare(
        `SELECT q.attempt_id AS attemptId, q.bank_question_id AS questionId, q.text, q.section
         FROM attempt_answers a
         JOIN attempt_questions q USING (attempt_id, position)
         JOIN attempts t ON t.id = q.attempt_id
         JOIN banks b ON b.id = t.bank_id
         WHERE b.building_id = ? AND a.missed = 1
         ORDER BY q.position`,
      )
      .all(buildingId),
    (row) => row.attemptId,
  );
  const attempts = db
    .prepare(
      `SELECT t.*, b.version FROM attempts t JOIN banks b ON b.id = t.bank_id
       WHERE b.building_id = ? ORDER BY t.created_at DESC, t.rowid DESC`,
    )
    .all(buildingId)
    .map((t) => ({
      attemptId: t.id as string,
      guestRef: t.guest_ref as string,
      number: t.number as number,
      bankVersion: t.version as number,
      status: t.status as 'active' | 'submitted',
      finalScore: t.final_score === null ? null : roundTo(t.final_score as number, 2),
      passed: t.passed === null ? null : t.passed === 1,
      submittedAt: t.submitted_at as string | null,
      missed: (missedBy.get(t.id!) ?? []).map(({ questionId, text, section }) => ({
        questionId: questionId as string,
        text: text as string,
        section: section as string,
      })),
    }));
  return { attempts };
}

/**
 * First attempts show which rules guests misunderstand. Retakes repeat missed questions on
 * purpose, so they are counted apart: they show which rules stay unclear after reading them.
 */
export function mostMissed(db: DatabaseSync, buildingId: string) {
  const bank = currentBank(db, buildingId);
  if (!bank) {
    throw new AppError(409, 'BANK_NOT_READY', 'This building has no bank for its current rules.');
  }
  const questions = db
    .prepare(
      `WITH results AS (
         SELECT q.bank_question_id AS id, a.missed AS is_missed, t.number,
                EXISTS (
                  SELECT 1 FROM attempts pt
                  JOIN attempt_questions pq ON pq.attempt_id = pt.id
                  WHERE pt.bank_id = t.bank_id AND pt.guest_ref = t.guest_ref
                    AND pt.number < t.number AND pq.bank_question_id = q.bank_question_id
                ) AS seen_before
         FROM attempts t
         JOIN attempt_questions q ON q.attempt_id = t.id
         JOIN attempt_answers a ON a.attempt_id = q.attempt_id AND a.position = q.position
         WHERE t.bank_id = ?
       )
       SELECT r.id, k.text, k.section, k.passages,
              SUM(r.number = 1) AS asked,
              SUM(r.number = 1 AND r.is_missed) AS missed,
              SUM(r.seen_before) AS askedAgain,
              SUM(r.seen_before AND r.is_missed) AS missedAgain
       FROM results r JOIN bank_questions k ON k.id = r.id
       GROUP BY r.id
       HAVING asked > 0 OR askedAgain > 0
       ORDER BY 1.0 * missed / asked DESC, asked DESC, k.rowid`,
    )
    .all(bank.id)
    .map((row) => ({
      questionId: row.id as string,
      text: row.text as string,
      section: row.section as string,
      rule: (JSON.parse(row.passages as string) as Passage[]).map((p) => p.text),
      firstAttempt: {
        asked: row.asked as number,
        missed: row.missed as number,
        rate: rate(row.missed as number, row.asked as number),
      },
      retake: {
        askedAgain: row.askedAgain as number,
        missedAgain: row.missedAgain as number,
        rate: rate(row.missedAgain as number, row.askedAgain as number),
      },
    }));
  return { bankVersion: bank.version, questions };
}

function rate(part: number, whole: number): number | null {
  return whole === 0 ? null : roundTo(part / whole, 2);
}
